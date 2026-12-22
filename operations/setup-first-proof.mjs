// The 0436 visual kit wrote its pointer before Finish. Only a separate,
// installation-specific signed witness can close that gap.
import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { createHash, verify } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import { inspectInstalledManifestForPreflight, installedManifestPointerPath } from "./installed-manifest.mjs";
import { installerDigest, installerManifestIdentities, installerText, parseFrame } from "./installer-session.mjs";
import { inspectNpmArchiveBytes, readStableRegularFile } from "./package-bundle-verifier.mjs";
import { PRIVATE_OFFER_PUBLIC_KEY } from "./private-update-offer.mjs";
import { deriveUpdateRuntimePayloadSha256 } from "./update-preview.mjs";
import { brainIdentityFromManifest } from "./brain-lifecycle-lock.mjs";
import { brainLockRootsReadOnly } from "./brain-lock-root.mjs";

const base = "0.4.36";
const baseRuntime = "41ac6672123d3ede04c4d84c70e599b19823afa88e3fabc7835686596fed1a96";
const pins = {
  SHA256SUMS: "ff9d980aa7e200a9e6d0a42a9e8798bfc2189c02cdc20470263872020d53f0b5",
  "start.ps1": "5a54fdb14bb00a35d9778cc11897814d27bc5144ff8aaed7549ec706c3c61c2b",
  "steps.ps1": "56a3c793aff99e4d13581c4247cd3f0097da9361cdf3b16f46ec2fe487ea9a33",
  "brain-installer-0.4.36-runtime-identity.json": "55772ddcb6f12e886b29af26aaef5ccca7a1d7c7fc2998c2904f2981f8318be1",
  "brain-installer-0.4.36.tgz": "91ed871f020feb40dc76572e3b04db9e0f6737d07b151251bf5523f04e54f009",
};
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export const exists = path => Boolean(lstatSync(path, { throwIfNoEntry: false }));
export function requireProof(ok, guard) {
  if (!ok) throw Object.assign(new Error("Setup first update requires review."), { guard });
}
export function physical(path) {
  requireProof(isAbsolute(path) && realpathSync.native(path) === path, "physical_path");
  for (let p = path; dirname(p) !== p; p = dirname(p)) {
    const s = lstatSync(p);
    requireProof(!s.isSymbolicLink() && (s.isDirectory() || (p === path && s.isFile() && s.nlink === 1)), "link");
  }
  return path;
}
export function read(path, maxBytes = 32768) {
  return readStableRegularFile(physical(path), { maxBytes });
}
export const record = path => parseFrame(read(path));
export function locations({ home, environment, platform }, version) {
  const local = environment.LOCALAPPDATA;
  const run = join(local, "FinancialBrainClient", "0436");
  const pointer = installedManifestPointerPath({ home, environment, platform });
  const state = dirname(pointer), prefix = join(local, "FinancialBrain-v" + version);
  return { home, local, run, pointer, state, prefix, manifest: join(run, "brain.manifest.json"),
    bin: join(home, ".brain", "bin"), attempts: join(state, "setup-first-update"),
    offer: join(state, "setup-first-offer"), root: join(prefix, "node_modules", "brain-installer") };
}

// Unlike npm installs, the old kit and the new side-by-side copy are raw
// archive trees. Even a generated .bin shim or extra empty directory is drift.
export function treeDigest(root) {
  const rows = [];
  function visit(dir, rel) {
    const before = lstatSync(dir, { bigint: true });
    requireProof(before.isDirectory() && realpathSync.native(dir) === dir, "package_path");
    const names = readdirSync(dir);
    requireProof(names.length && rel.length < 1024, "package_directory");
    for (const name of names) {
      const path = join(dir, name), stat = lstatSync(path);
      if (stat.isDirectory()) visit(path, rel + name + "/");
      else {
        requireProof(stat.isFile() && stat.nlink === 1 && rows.length < 10000, "package_file");
        const bytes = readStableRegularFile(path);
        rows.push({ path: rel + name, bytes: bytes.length, sha256: sha(bytes) });
      }
    }
    const after = lstatSync(dir, { bigint: true });
    requireProof(before.ino === after.ino && before.ctimeNs === after.ctimeNs, "package_changed");
  }
  visit(physical(root), "");
  return deriveUpdateRuntimePayloadSha256(rows);
}

export function checkVersion(cli, version, { home, environment }) {
  const result = runLocalCheck(spawnSync, process.execPath, [physical(cli), "--version"], {
    cwd: dirname(cli), windowsHide: true, encoding: "utf8", timeout: LOCAL_CHECK_MS, maxBuffer: 4096,
    env: { SystemRoot: environment.SystemRoot, USERPROFILE: home, HOME: home,
      LOCALAPPDATA: environment.LOCALAPPDATA, APPDATA: environment.APPDATA, BRAIN_NO_WRANGLER_LOGIN: "1" },
  });
  requireProof(result.status === 0 && result.stdout.trim() === version, "cli_version");
}

export function checkBase(run, settings) {
  requireProof(read(join(run, "SETUP-OWNED.txt")).equals(Buffer.from("Financial Brain Setup 0.4.36")), "marker");
  for (const [name, expected] of Object.entries(pins)) {
    const bytes = read(join(run, name), 8577766);
    requireProof(sha(bytes) === expected && (!name.endsWith(".tgz") || bytes.length === 8577766), "base_kit");
  }
  const root = join(run, "package");
  const pkg = record(join(root, "package.json"));
  requireProof(pkg.name === "brain-installer" && pkg.version === base, "base_package");
  requireProof(!exists(join(root, "scripts", "run-approved-release-update.mjs")), "adapter");
  requireProof(treeDigest(root) === baseRuntime, "base_runtime");
  checkVersion(join(root, "brain.mjs"), base, settings);
}

export function verifyGrant(envelope, key, version, now, completed = false) {
  const { grant, signature } = envelope;
  requireProof(typeof signature === "string" && /^[A-Za-z0-9+/]{86}==$/u.test(signature) &&
    verify(null, Buffer.from(JSON.stringify(grant)), key, Buffer.from(signature, "base64")), "signature");
  const { issued, expires, release } = grant;
  requireProof(grant.purpose === "setup_0436_first" && grant.from === base && grant.baseRuntime === baseRuntime &&
    grant.guide === "https://financialbrain.ai/update/agent.md" &&
    grant.witness === "finish-normal-exit-inventory-clear" && hex(grant.host) && hex(grant.principal) &&
    hex(grant.manifestIdentity) && hex(grant.path) && hex(grant.start) && hex(grant.manifest), "witness");
  requireProof(Number.isSafeInteger(issued) && Number.isSafeInteger(expires) && issued <= now &&
    expires > issued && expires - issued <= 86400000 && (completed || now < expires), "validity");
  requireProof(/^0\.4\.(?:7[1-9]|[89]\d|\d{3,})$/u.test(version) && release.version === version &&
    release.tag === "v" + version && release.entry === "brain.mjs" && release.platform === "win32-x64" &&
    release.url === "https://github.com/guldanjaMAX/financial-brain-installer/releases/download/v" + version +
      "/brain-installer-" + version + ".tgz" && Number.isSafeInteger(release.bytes) && release.bytes > 0 &&
    hex(release.sha256) && hex(release.runtime), "release");
  return grant;
}

export function verifiedArchive(paths, release, includeContent = false) {
  const bytes = read(join(paths.offer, "brain-installer-" + release.version + ".tgz"), 128 * 1024 * 1024);
  requireProof(bytes.length === release.bytes && sha(bytes) === release.sha256, "archive");
  const { rows, packageJson: pkg } = inspectNpmArchiveBytes(bytes, { includeContent });
  requireProof(pkg.name === "brain-installer" && pkg.version === release.version && pkg.bin?.brain === "./brain.mjs" &&
    ["brain.mjs", "components/brain-mcp.mjs", "operations/daily-refresh-run.mjs",
      "scripts/run-approved-release-update.mjs", "operations/setup-first-update.mjs"].every(path =>
      rows.some(row => row.path === path && row.bytes > 0)) &&
    deriveUpdateRuntimePayloadSha256(rows.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))) === release.runtime,
  "target_runtime");
  return rows;
}

// KitSetupFolder.Identity encodes the volume serial and both file index
// words in lower-case hex. Keep 64-bit NTFS indices out of Number.
function folderId(path) {
  const stat = lstatSync(path, { bigint: true });
  requireProof(stat.isDirectory(), "folder");
  return stat.dev.toString(16).padStart(8, "0") + stat.ino.toString(16).padStart(16, "0");
}

export function checkReceipts(pin, grant, readFolderId = folderId) {
  const { client, brain, infrastructure } = pin.manifest;
  const { account_id: accountId, d1_database_id: database, auth_profile: profile } = infrastructure.cloudflare;
  const { domain: hostname, worker_name: worker } = brain, slug = client.slug;
  requireProof(/^[a-z0-9][a-z0-9-]{1,40}$/u.test(slug) && worker === slug + "-brain" &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(hostname) &&
    /^[a-f0-9]{32}$/u.test(accountId) && /^financial-brain-[a-f0-9]{24}$/u.test(profile), "provisioned");
  const identities = installerManifestIdentities({ accountId, hostname, worker, database, slug });
  requireProof(grant.host === sha(hostname) && grant.path === sha(pin.target) &&
    grant.manifestIdentity === identities.manifestIdentity, "owner");
  const run = dirname(pin.target), hashes = {};
  function receipt(name, limit) {
    const bytes = read(join(run, name), limit);
    hashes[name] = sha(bytes);
    return bytes;
  }
  requireProof(!exists(join(run, "SETUP-FINISHED.json")) && !exists(join(run, "FIRST-FILES-LEASE.json")), "mixed_or_loading");
  requireProof(receipt("START-READY.txt").toString() === "Preparation completed; this is not setup or release acceptance.", "start_ready");
  for (const name of ["CREATE", "NUMBER-2", "ANSWER-CHOICE", "SMOKE"]) {
    requireProof(receipt(name + "-DONE.txt").toString() === "This stage returned exit zero; live acceptance is separate.", "stage");
  }
  const start = parseFrame(receipt("CREATE-STARTED.json"));
  const { build, choices, folderIdentity, choicesDigest, identity, arguments: args } = start;
  const selected = choices.folderSelection.mode === "selected";
  requireProof(start.schema === 2 && Object.keys(start).length === 7 && build === grant.build &&
    /^[\x20-\x7e]{1,80}$/u.test(build) && identity.accountId === accountId &&
    identity.manifestIdentity === identities.manifestIdentity && Object.keys(identity).length === 2 &&
    Array.isArray(args) && args.length === (selected ? 7 : 5) &&
    ["setup", pin.target, "--cloudflare-callback", "--cloudflare-account", "create"].every((v, i) => args[i] === v), "start");
  requireProof(choices.schema === 2 && Object.keys(choices).length === 7 &&
    Number.isSafeInteger(choices.revision) && choices.revision > 0 && choices.revision <= 0x7fffffff &&
    choices.slug === slug && installerText(choices.displayName).trim() &&
    Object.keys(choices.folderSelection).length === (selected ? 2 : 1) &&
    (!selected || /^[a-f0-9]{32}$/u.test(choices.folderSelection.selectionId)) &&
    typeof choices.ocr === "boolean" && ["built-in", "paid-requested"].includes(choices.answerModel) &&
    choicesDigest === installerDigest({ schema: 2, build, revision: choices.revision, choices, folderIdentity }) &&
    hashes["CREATE-STARTED.json"] === grant.start, "choices");
  function proof(kind) {
    const r = parseFrame(receipt("SETUP-" + kind + "-PROOF.json", 4096));
    requireProof(r.schema === 1 && r.manifestIdentity === identities.manifestIdentity &&
      r.brainIdentity === identities.brainIdentity && /^[a-f0-9]{32}$/u.test(r.receiptId), "proof_identity");
    return r.proof;
  }
  const note = proof("NOTE");
  requireProof(["created", "updated", "unchanged"].includes(note.document_status) && note.source_status === "ready" &&
    [null, 0].includes(note.vector_remaining) && note.contains_customer_data === false &&
    note.stored_identifiers === false && note.checked_via === "deployed_authenticated_ingest", "note");
  if (selected) {
    requireProof(args[5] === "--path" && hex(folderIdentity) && hex(grant.costRevision) &&
      folderIdentity === installerDigest({ path: physical(args[6]), fileId: readFolderId(args[6]) }), "folder");
    const files = proof("FILES");
    requireProof(files.scopeDigest === installerDigest({ ...identities, folderIdentity, choicesDigest, costRevision: grant.costRevision }) &&
      Number.isSafeInteger(files.accepted) && files.accepted >= 0 && files.skipped === 0 &&
      files.refused === 0 && files.complete === true && files.remaining === 0, "files");
  } else requireProof(choices.folderSelection.mode === "skip" && folderIdentity === null &&
    !exists(join(run, "SETUP-FILES-PROOF.json")), "folder");
  return installerDigest(hashes);
}

export function checkPointer(pin, paths, settings, explicit) {
  const pointer = inspectInstalledManifestForPreflight(settings);
  requireProof(pointer.status === "selected" && pointer.manifestPath === paths.manifest &&
    pin.target === paths.manifest && (!explicit || explicit === paths.manifest), "pointer");
  const bytes = read(paths.pointer);
  const parsed = parseFrame(bytes);
  requireProof(parsed.schema_version === 1 && parsed.manifest_path === paths.manifest && Object.keys(parsed).length === 2 &&
    sha(read(pin.target, 4 * 1024 * 1024)) === pin.fingerprint, "pin");
  parseFrame(Buffer.from(pin.raw));
  return sha(bytes);
}

export function readGrant(paths, deps, version, completed = false) {
  const file = join(paths.offer, "grant.json");
  requireProof(exists(file), "no_witness");
  const envelope = record(file);
  return verifyGrant(envelope, deps.setupPublicKey ?? PRIVATE_OFFER_PUBLIC_KEY, version, Date.now(), completed);
}

export function checkIdle(paths, settings, locked) {
  const { run, state, bin, home, local, manifest } = paths;
  const { environment } = settings;
  for (const dir of [join(home, ".brain"), bin, join(bin, "releases"), join(home, ".brain", "schedule-mutations")]) {
    if (exists(dir)) requireProof(lstatSync(physical(dir)).isDirectory(), "launcher_path");
  }
  requireProof(!environment.CLAUDE_CONFIG_DIR || environment.CLAUDE_CONFIG_DIR === home, "assistant_location");
  for (const path of [join(home, "Financial Brain", "brain.manifest.json"),
    join(state, "installed-active-runtime.json"), join(bin, "current-version.json"), join(bin, "brain.mjs"),
    join(local, "FinancialBrainSetup", "interrupted-setup-v1.txt"),
    join(environment.APPDATA, "FinancialBrainSetup", "interrupted-setup-v1.txt"),
    ...["brain", "brain.cmd", "brain.ps1"].map(name => join(dirname(state), name))]) {
    requireProof(!exists(path), "conflict");
  }
  requireProof(!environment.BRAIN_SETUP_SESSION && !environment.BRAIN_LIFECYCLE_LOCK_ROOT, "session");
  const working = join(settings.cwd ?? process.cwd(), "brain.manifest.json");
  requireProof(working === manifest || !exists(working), "discovery");
  for (const name of readdirSync(dirname(run))) {
    requireProof(name === "0436" || !exists(join(dirname(run), name, "brain.manifest.json")), "discovery");
  }
  if (!locked) {
    const id = brainIdentityFromManifest(manifest);
    for (const root of [...brainLockRootsReadOnly({ environment, platform: "win32" }), join(dirname(state), "account-locks")]) {
      requireProof(!exists(join(root, "brain-lifecycle-" + id + ".lock")), "lifecycle");
    }
  }
}

// Preview logs are optional. If present, a witness must bind their exact
// current bytes. A new start, failure or unreadable log invalidates it.
export function checkLogs(paths, { environment }, grant) {
  const roots = [join(paths.local, "FinancialBrainSetup")];
  if (environment.ProgramData) roots.push(join(environment.ProgramData, "FinancialBrain"));
  const logs = [];
  for (const root of roots) {
    const parent = join(root, "test-logs");
    if (!exists(parent)) continue;
    requireProof(/^[^\\/:*?"<>|]+$/u.test(environment.USERNAME ?? "") &&
      !/[. ]$/u.test(environment.USERNAME), "log_owner");
    const dir = join(physical(parent), environment.USERNAME);
    if (!exists(dir)) continue;
    for (const name of readdirSync(physical(dir)).sort()) {
      if (!/^launcher-.+\.log$/iu.test(name)) continue;
      const path = join(dir, name);
      const data = read(path, 1024 * 1024);
      requireProof(lstatSync(path).mtimeMs <= grant.issued, "setup_changed");
      logs.push([sha(path), sha(data)]);
    }
  }
  requireProof((!logs.length && !grant.logs) || grant.logs === installerDigest(logs), "setup_logs");
}

// Resolve profile locations from Windows itself. Neither LOCALAPPDATA nor
// SESSIONNAME can vouch for the interactive owner.
export function nativeOwner(paths, { environment }) {
  const script = String.raw`
$ErrorActionPreference='Stop'
$p = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ([Environment]::GetFolderPath('UserProfile') -cne $p.home -or
    [Environment]::GetFolderPath('LocalApplicationData') -cne $p.local -or
    [Environment]::GetFolderPath('ApplicationData') -cne $p.roaming -or
    [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or
    [IO.DriveInfo]::new([IO.Path]::GetPathRoot($p.local)).DriveType -ne 'Fixed') {exit 1}
Add-Type -AssemblyName System.Windows.Forms
if ([Windows.Forms.SystemInformation]::TerminalServerSession) {exit 1}
if (Get-Process -Name FinancialBrainSetup -ErrorAction SilentlyContinue) {exit 1}
foreach ($path in $p.dirs) {
  $item = [IO.DirectoryInfo]::new($path)
  if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {exit 1}
  $acl = $item.GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) {exit 1}
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid,'S-1-5-18','S-1-5-32-544')) {exit 1}
  }
}
[Console]::Write($sid)
`;
  const { home, local, state, offer, run } = paths;
  const result = runLocalCheck(spawnSync, join(environment.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      input: JSON.stringify({ home, local, roaming: environment.APPDATA, dirs: [state, offer, run] }),
      env: { SystemRoot: environment.SystemRoot }, timeout: LOCAL_CHECK_MS, windowsHide: true, encoding: "utf8" });
  requireProof(result.status === 0 && /^S-1-[\d-]+$/u.test(result.stdout), "session");
  return sha(JSON.stringify("sid:" + result.stdout));
}
