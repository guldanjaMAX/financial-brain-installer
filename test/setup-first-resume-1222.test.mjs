import "./helpers/credential-helper-guard.cjs";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { cmdUpdate } from "../brain.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal } from "../operations/daily-refresh-plan.mjs";
import { writeDailyRefreshUpdateTransaction } from "../operations/daily-refresh-scheduler.mjs";
import { rememberInstalledManifest } from "../operations/installed-manifest.mjs";
import { installerDigest, installerManifestIdentities } from "../operations/installer-session.mjs";
import { inspectNpmArchiveBytes } from "../operations/package-bundle-verifier.mjs";
import { applySetupFirst } from "../operations/setup-first-update.mjs";
import { checkPointer, checkReceipts, locations, sha } from "../operations/setup-first-proof.mjs";
import { activateStableRuntime } from "../operations/stable-runtime.mjs";
import { deriveUpdateRuntimePayloadSha256 } from "../operations/update-preview.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";
import { CURRENT_VERSION, PREVIOUS_VERSION } from "./helpers/package-version.mjs";

// The first update of a Brain that Windows Setup 0.4.36 made. All data is made up.
// The guarded route, its journal and its files are real. The update inside it is
// a small stand-in: what counts here is how an update that stopped goes on.
const windows = { skip: process.platform !== "win32" && "Setup 0.4.36 exists on Windows only" };
const repo = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).repository.url.replace(/^git[+]/u, "").replace(/[.]git$/u, "");
const DAY = 86_400_000;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const SID = "S-1-5-21-1-2-3-1001";

function archive(version) {
  const files = {
    "package.json": JSON.stringify({ name: "brain-installer", version, type: "module", bin: { brain: "./brain.mjs" } }),
    "brain.mjs": `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("--version")) console.log("${version}");
export async function cmdUpdate(path, { setupCutover, fixture }) {
  setupCutover.beforeRemote();
  fixture.online();
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.brain.version = "${version}";
  writeFileSync(path, JSON.stringify(manifest));
  await setupCutover.finish(fixture.daily());
}
export const targetUpdateProgress = () => ({ has: () => true });
export async function windowsPublicUpdateCheckpoint(path, { receiptRoot, complete }) {
  if (complete) writeFileSync(join(receiptRoot, ".brain-update-" + "a".repeat(64)), "{}");
  return true;
}
`,
    "components/brain-mcp.mjs": "export {};\n",
    "operations/daily-refresh-run.mjs": "export {};\n",
    "operations/setup-first-update.mjs": "export {};\n",
    "scripts/run-approved-release-update.mjs": "export {};\n",
  };
  const blocks = Object.entries(files).flatMap(([path, content]) => {
    const raw = Buffer.from(content), header = Buffer.alloc(512), padded = Buffer.alloc(Math.ceil(raw.length / 512) * 512);
    const octal = (offset, length, value) => header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length, "ascii");
    header.write(`package/${path}`);
    octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, raw.length); octal(136, 12, 0);
    header.fill(32, 148, 156); header[156] = 48; header.write("ustar\0", 257); header.write("00", 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    raw.copy(padded);
    return [header, padded];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function fixture(t, { home, version = CURRENT_VERSION } = {}) {
  if (!home) {
    home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "first-resume-")));
    t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  }
  t.mock.method(Date, "now", () => Date.parse("2026-12-22T11:00:00Z"));
  if (process.platform !== "win32") {
    const realSpawn = childProcess.spawnSync;
    const stub = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
      if (!command.endsWith("powershell.exe")) return realSpawn(command, args, options);
      assert.match(Buffer.from(args.at(-1), "base64").toString("utf16le"), /GetSecurityDescriptorSddlForm/u);
      const files = JSON.parse(options.input);
      assert.equal(files.length, 2);
      return { status: 0, stdout: Buffer.from("fixture-a\nfixture-b\n") };
    });
    syncBuiltinESMExports();
    t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  }
  const settings = { home, platform: "win32", windowsSid: SID, environment: { SystemRoot: process.env.SystemRoot ?? join(home, "Windows"), USERPROFILE: home,
    LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming") } };
  const paths = locations(settings, version);
  for (const folder of [paths.run, paths.state, paths.offer]) fs.mkdirSync(folder, { recursive: true });

  // What Setup 0.4.36 left behind, as in setup-first-update.test.mjs.
  const save = (name, value) => fs.writeFileSync(join(paths.run, name), typeof value === "string" ? value : JSON.stringify(value));
  const read = () => JSON.parse(fs.readFileSync(paths.manifest, "utf8"));
  const cloudflare = { account_id: "1".repeat(32), auth_profile: `financial-brain-${"2".repeat(24)}`, storage: "d1",
    d1_database_id: "11111111-2222-4333-8444-555555555555" };
  const manifest = fs.existsSync(paths.manifest) ? read() : { client: { slug: "fixture", timezone: "UTC" },
    brain: { domain: "brain.example.invalid", worker_name: "fixture-brain" }, infrastructure: { cloudflare },
    operations: { daily_refresh: { enabled: true, timezone: "UTC" } }, corpora: {} };
  manifest.brain.version = "0.4.36";
  save("brain.manifest.json", manifest);
  rememberInstalledManifest(paths.manifest, { home, platform: "win32", environment: settings.environment });
  const ids = installerManifestIdentities({ accountId: cloudflare.account_id, database: cloudflare.d1_database_id,
    worker: manifest.brain.worker_name, slug: manifest.client.slug, hostname: manifest.brain.domain });
  const choices = { schema: 2, revision: 1, displayName: "Made up", slug: "fixture", ocr: false, answerModel: "built-in", folderSelection: { mode: "skip" } };
  const binding = { schema: 2, build: "0.4.36", choices, folderIdentity: null };
  save("CREATE-STARTED.json", { ...binding, identity: { accountId: cloudflare.account_id, manifestIdentity: ids.manifestIdentity },
    arguments: ["setup", paths.manifest, "--cloudflare-callback", "--cloudflare-account", "create"],
    choicesDigest: installerDigest({ ...binding, revision: 1 }) });
  save("SETUP-NOTE-PROOF.json", { schema: 1, ...ids, receiptId: "1".repeat(32), proof: { document_status: "created", source_status: "ready",
    vector_remaining: 0, contains_customer_data: false, stored_identifiers: false, checked_via: "deployed_authenticated_ingest" } });
  save("START-READY.txt", "Preparation completed; this is not setup or release acceptance.");
  for (const stage of ["CREATE", "NUMBER-2", "ANSWER-CHOICE", "SMOKE"]) save(`${stage}-DONE.txt`, "This stage returned exit zero; live acceptance is separate.");

  // The permission file for this one installation. It may be used for one day.
  const bytes = archive(version), rows = inspectNpmArchiveBytes(bytes).rows.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
  fs.writeFileSync(join(paths.offer, `brain-installer-${version}.tgz`), bytes);
  const principal = sha(JSON.stringify(`sid:${SID}`)), now = Date.now();
  const grant = { purpose: "setup_0436_first", from: "0.4.36", guide: "https://financialbrain.ai/update/agent.md",
    witness: "finish-normal-exit-inventory-clear", build: "0.4.36", issued: now, expires: now + DAY,
    baseRuntime: "41ac6672123d3ede04c4d84c70e599b19823afa88e3fabc7835686596fed1a96", principal,
    host: sha(manifest.brain.domain), path: sha(paths.manifest), start: sha(fs.readFileSync(join(paths.run, "CREATE-STARTED.json"))),
    manifest: sha(fs.readFileSync(paths.manifest)), manifestIdentity: ids.manifestIdentity,
    release: { version, platform: "win32-x64", entry: "brain.mjs", tag: `v${version}`,
      url: `${repo}/releases/download/v${version}/brain-installer-${version}.tgz`,
      bytes: bytes.length, sha256: sha(bytes), runtime: deriveUpdateRuntimePayloadSha256(rows) } };
  fs.writeFileSync(join(paths.offer, "grant.json"), JSON.stringify({ grant,
    signature: sign(null, Buffer.from(JSON.stringify(grant)), privateKey).toString("base64") }));

  let closed = false, closeAt = null;
  const close = () => { closed = true; throw new Error("computer closed"); };
  settings.deps = { version, setupPublicKey: publicKey, setupOwner: () => principal, setupAcl() {}, setupHealth: async () => {}, revalidate() {},
    pin(path) {
      if (closed) throw new Error("computer closed"); // nothing runs any more, so nothing is tidied up either
      const raw = fs.readFileSync(path, "utf8");
      return { target: path, manifest: JSON.parse(raw), raw, fingerprint: sha(raw) };
    } };
  settings.event = name => { if (name === closeAt) close(); };
  const machineLockRoot = join(home, "machine-locks");
  const options = { lifecycleLockOptions: isolatedLifecycleOptions(home, { platform: process.platform }),
    dailyRefreshOptions: { schedulerOptions: { machineLockRoot } },
    fixture: {
      online() { if (closeAt === "online") close(); },
      // The saved record of the paused daily import, as the real update writes it.
      daily() {
        const identity = dailyRefreshIdentity(read(), dailyRefreshPrincipal(settings));
        writeDailyRefreshUpdateTransaction({ phase: "paused", remoteMutationMayHaveStarted: true,
          plan: { identity, manifest_path: paths.manifest, manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources" },
          snapshot: { identity, exists: false, enabled: false, definition: null } },
        { home, platform: "win32", manifestPath: paths.manifest, machineLockRoot });
        return identity;
      },
    } };
  // The long read-only look at the old kit needs the real 0.4.36 files. Its answer is given here.
  const inspect = async (_explicit, deps) => {
    const pin = deps.pin(paths.manifest), stat = fs.lstatSync(paths.manifest, { bigint: true });
    const images = beforeImages(paths, settings);
    deps.captureSetup(images);
    return { verdict: "READY", evidence: { setup_0436_first: { reason: "witnessed_finish", owner: principal, identity: grant.manifestIdentity,
      source: grant.baseRuntime, target: grant.release.sha256, scope: installerDigest({ corpora: pin.manifest.corpora, daily: pin.manifest.operations.daily_refresh }),
      receipts: checkReceipts(pin, grant), pointer: checkPointer(pin, paths, settings), manifest: pin.fingerprint,
      file: sha([stat.dev, stat.ino, stat.birthtimeNs].join("/")), grant: installerDigest(grant), before: images.map(image => image && sha(image)), snapshot: "same" } } };
  };
  return { home, paths, settings, read, save,
    update: async stopAt => { closed = false; closeAt = stopAt ?? null; return applySetupFirst(paths.manifest, settings, options, inspect); },
    phase: () => fs.existsSync(paths.attempts)
      ? JSON.parse(fs.readFileSync(join(paths.attempts, fs.readdirSync(paths.attempts)[0], "journal.json"), "utf8")).phase : null,
    // What the saved recovery task does on its own after the next sign-in to Windows: it runs the ordinary update to the end.
    finishInBackground() {
      save("brain.manifest.json", { ...read(), brain: { ...read().brain, version } });
      rememberInstalledManifest(paths.manifest, { home, platform: "win32", environment: settings.environment });
      activateStableRuntime({ runtimeRoot: paths.root, home, environment: { ...process.env, ...settings.environment } });
    } };
}

// The list of files that the route keeps a copy of, plus their Windows permissions.
function beforeImages(paths, { environment }) {
  const command = "$ErrorActionPreference='Stop'\nforeach ($path in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) { " +
    "[Console]::WriteLine([IO.File]::GetAccessControl($path).GetSecurityDescriptorSddlForm('Owner,Group,Access')) }";
  const { stdout } = spawnSync(join(environment.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
    { input: JSON.stringify([paths.manifest, paths.pointer]), env: { SystemRoot: environment.SystemRoot }, windowsHide: true });
  return [...Array(10).fill(null), fs.readFileSync(paths.manifest), fs.readFileSync(paths.pointer), stdout];
}

const later = (t, milliseconds) => { const now = Date.now; t.mock.method(Date, "now", () => now() + milliseconds); };

test("a first update that stopped in its online part goes on two days later", windows, async t => {
  const f = fixture(t);
  await assert.rejects(f.update("online"), /computer closed/u);
  assert.equal(f.phase(), "remote", "the online Brain may be paused now");
  later(t, 2 * DAY);
  assert.deepEqual(await f.update(), { status: "complete" });
  assert.equal(f.phase(), "complete");
  assert.equal(f.read().brain.version, CURRENT_VERSION);
});

test("a first update that stopped while it copied the tools is tidied up two days later", async t => {
  const f = fixture(t);
  await assert.rejects(f.update("staged"), /computer closed/u);
  assert.equal(f.phase(), "staged");
  later(t, 2 * DAY);
  assert.deepEqual(await f.update(), { status: "rolled-back" });
  assert.equal(f.phase(), null, "a new permission can start again");
  assert.equal(f.read().brain.version, "0.4.36");
});

test("a permission that was never used still ends after one day", async t => {
  const f = fixture(t);
  later(t, DAY + 1);
  await assert.rejects(f.update(), { guard: "validity" });
  assert.equal(f.phase(), null, "nothing was started");
});

test("a first update that the saved recovery task finished is accepted on the next try", windows, async t => {
  const f = fixture(t);
  await assert.rejects(f.update("online"), /computer closed/u);
  f.finishInBackground();
  assert.deepEqual(await f.update(), { status: "complete" });
  assert.equal(f.phase(), "complete");
});

for (const [name, prepare] of [
  ["after the owner added a source", async f => {
    assert.deepEqual(await f.update(), { status: "complete" });
    f.save("brain.manifest.json", { ...f.read(), corpora: { notes: { enabled: false } } });
  }],
  ["after the saved recovery task finished the first one", async f => {
    await assert.rejects(f.update("online"), /computer closed/u);
    f.finishInBackground();
  }],
]) test(`the update after the first one is an ordinary update ${name}`, windows, async t => {
  // This Brain is on the previous version now. It came from Setup 0.4.36.
  const next = updateFixture(t, { installedVersion: PREVIOUS_VERSION, manifestSubdirectory: "AppData/Local/FinancialBrainClient/0436",
    acceptanceOptions: { healthyRetrieval: true } });
  const f = fixture(t, { home: next.root, version: PREVIOUS_VERSION });
  await prepare(f);
  assert.equal(f.read().brain.version, PREVIOUS_VERSION);
  fs.mkdirSync(join(f.paths.run, "package"), { recursive: true });
  fs.writeFileSync(join(f.paths.run, "package", "package.json"), JSON.stringify({ name: "brain-installer", version: "0.4.36" }));
  await cmdUpdate(next.manifestPath, { ...next.options, fromUpdateDispatch: true, updateProgressOptions: { home: next.root, windowsAcl() {} },
    compatibilityOptions: { home: next.root, environment: f.settings.environment, windowsSid: SID, spawn: () => ({ status: 1, stdout: "", stderr: "" }) },
    compatibilityReaders: { withAccess: async read => read(), readControl: async () => { throw new Error("offline in this test"); } } });
  assert.equal(next.workerVersion(), CURRENT_VERSION);
  assert.equal(next.manifest().brain.version, CURRENT_VERSION);
  assert.equal(next.state().enabled, true, "daily imports run again");
});
