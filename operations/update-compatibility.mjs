import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { checkNode } from "../doctor.mjs";
import { inspectAdminKeyFileStore } from "./admin-key-file.mjs";
import { answerSetupNeedsRecovery } from "./answer-setup.mjs";
import { readBrainRecoveryFenceReadOnly } from "./brain-lifecycle-lock.mjs";
import { dailyRefreshIdentity, dailyRefreshPrincipal } from "./daily-refresh-plan.mjs";
import {
  createNativeDailyRefreshAdapter, dailyRefreshUpdateTransactionPath, dailyTaskInvokesRuntime,
  readWindowsTaskInventory,
} from "./daily-refresh-scheduler.mjs";
import { discoverInstalledManifest, inspectInstalledManifestForPreflight, installedManifestPointerPath } from "./installed-manifest.mjs";
import { installerManifestIdentities } from "./installer-session.mjs";
import { validateMigrationLedger } from "./migration-ledger.mjs";
import { readStableRegularFile } from "./package-bundle-verifier.mjs";
import { checkStableRuntimeLauncher } from "./stable-runtime.mjs";
import { expectedWindowsNodeLauncherBytes } from "./update-preview.mjs";
import { committedSetup, inspectSetupFirst } from "./setup-first-update.mjs";
import { windowsBrainCmd } from "./windows-current-launchers.mjs";

const unknown = "unknown";
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const bytes = (path, maxBytes) => readStableRegularFile(path, { maxBytes });
const samePath = (a, b, platform) => platform === "win32"
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function observed(read) {
  try { return read(); } catch { return unknown; }
}

function setupCandidates({ platform, environment }) {
  if (platform !== "win32" || !isAbsolute(environment.LOCALAPPDATA || "")) return [];
  const dir = join(environment.LOCALAPPDATA, "FinancialBrainClient");
  if (!stat(dir)) return [];
  if (!stat(dir).isDirectory()) throw new Error("unsafe Setup directory");
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => join(dir, entry.name, "brain.manifest.json")).filter(path => stat(path));
}

function selectedManifest(explicit, options, evidence) {
  let pointer;
  try { pointer = inspectInstalledManifestForPreflight(options); } catch (error) {
    evidence.manifest_pointer = error.code === "INSTALLED_MANIFEST_TARGET_MISSING" ? "stale" : "unreadable";
    throw error;
  }
  evidence.manifest_pointer = pointer.status === "selected" ? "selected" : "absent";
  const installed = discoverInstalledManifest(explicit, options);
  if (explicit || pointer.manifestPath) {
    if (pointer.manifestPath && !samePath(pointer.manifestPath, installed.path, options.platform)) {
      evidence.manifest_pointer = "conflict";
      throw new Error("manifest conflicts with saved pointer");
    }
    return installed.path;
  }
  const candidates = setupCandidates(options);
  if (installed) candidates.push(installed.path);
  if (new Set(candidates.map(path => realpathSync(path))).size !== 1) throw new Error("ambiguous installation");
  return candidates[0];
}

function installedLayout(pin, runtime, options) {
  const { platform, environment, home } = options;
  const folder = dirname(pin.target), run = basename(folder);
  const setup = platform === "win32" && isAbsolute(environment.LOCALAPPDATA || "") &&
    samePath(dirname(folder), join(environment.LOCALAPPDATA, "FinancialBrainClient"), platform);
  if (setup && run === "0436" && !["0.4.36", "0.4.48"].includes(pin.manifest.brain.version)) {
    return committedSetup(pin, runtime, options);
  }
  const root = setup ? join(folder, "package") : runtime && dirname(dirname(runtime));
  if (!root || !samePath(realpathSync(root), root, platform)) throw new Error("unbound runtime");
  const pkg = JSON.parse(bytes(join(root, "package.json"), 65536));
  if (pkg.name !== "brain-installer" || pkg.version !== pin.manifest.brain.version ||
      !stat(join(root, "brain.mjs"))?.isFile()) throw new Error("package identity mismatch");
  if (setup) {
    const marker = bytes(join(folder, "SETUP-OWNED.txt"), 96).toString();
    const expected = run === "0436" ? "0.4.36" : run === "0445" ? "0.4.45" : null;
    if (basename(pin.target) !== "brain.manifest.json" || (expected
      ? marker !== "Financial Brain Setup " + expected
      : !/^Financial Brain Setup 0\.4\.48(?:[.-]\d+)?$/u.test(marker) ||
        !/^0\.4\.48(?:[.-]\d+)?$/u.test(pkg.version))) throw new Error("unrecognized Setup marker");
    return { layout: "Setup " + (expected ? run : "0.4.48.x"), root };
  }
  if (pkg.bin?.brain !== "./brain.mjs" || !samePath(runtime, join(root, "components", "brain-mcp.mjs"), platform) ||
      basename(root) !== "brain-installer" || basename(dirname(root)) !== "node_modules") throw new Error("unrecognized package layout");
  const container = dirname(dirname(root));
  if (platform === "win32" && isAbsolute(environment.LOCALAPPDATA || "") &&
      samePath(dirname(container), environment.LOCALAPPDATA, platform) &&
      ["financialbrain", "financialbrain-v" + pkg.version].includes(basename(container).toLowerCase())) {
    return { layout: "npm Windows", root, prefix: container };
  }
  if (platform === "darwin" && basename(container) === "lib" && samePath(dirname(dirname(container)), home, platform) &&
      /^\.financial-brain(?:$|-)/u.test(basename(dirname(container)))) {
    return { layout: "npm Mac", root, prefix: dirname(container) };
  }
  throw new Error("unrecognized installation");
}

function setupReceiptsMatch(pin) {
  const { brain, client, infrastructure } = pin.manifest;
  const { account_id: accountId, d1_database_id: database } = infrastructure.cloudflare;
  const hostname = brain.domain, worker = brain.worker_name, slug = client.slug;
  if (!/^[a-f0-9]{32}$/u.test(accountId) || typeof hostname !== "string" ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(hostname) ||
      ![worker, database, slug].every(value => typeof value === "string" && value.length > 0 &&
        value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value))) return false;
  const { manifestIdentity } = installerManifestIdentities({ accountId, hostname, worker, database, slug });
  const folder = dirname(pin.target);
  if (!samePath(realpathSync.native(folder), folder, "win32")) return false;
  for (const [file, schema] of [["SETUP-FINISHED.json", 1], ["CREATE-STARTED.json", 2]]) {
    const path = join(folder, file);
    if (schema === 2 && !stat(path)) continue;
    const receipt = JSON.parse(bytes(path, 32 * 1024));
    if (receipt?.schema !== schema || receipt.identity?.accountId !== accountId ||
        receipt.identity.manifestIdentity !== manifestIdentity || (schema === 1 && receipt.hostname !== hostname)) return false;
  }
  return true;
}

function npmLauncherMatches(install, options) {
  const cli = join(install.root, "brain.mjs");
  if (install.layout === "npm Mac") {
    const command = join(install.prefix, "bin", "brain");
    return stat(command)?.isSymbolicLink() === true && resolve(dirname(command), readlinkSync(command)) === cli;
  }
  // Compare the complete npm template. A valid-looking path inside an edited
  // batch file is insufficient. The public prefix may point at a versioned kit.
  const current = join(options.environment.LOCALAPPDATA, "FinancialBrain");
  if (!samePath(realpathSync(current), current, "win32")) return false;
  const expected = expectedWindowsNodeLauncherBytes({
    launcherDirectory: "FinancialBrain",
    payloadTarget: basename(install.prefix) + "/node_modules/brain-installer/brain.mjs",
    targetBytes: bytes(cli, 4 * 1024 * 1024),
  });
  // An update since this one leaves our own complete brain.cmd there (windows-current-launchers.mjs).
  const renewed = windowsBrainCmd((samePath(current, install.prefix, "win32") ? "" : "..\\" + basename(install.prefix) + "\\") +
    "node_modules\\brain-installer\\brain.mjs");
  return [["brain", "plain"], ["brain.cmd", "cmd"], ["brain.ps1", "powershell"]].every(([name, type]) => {
    const actual = bytes(join(current, name), 16 * 1024);
    return actual.equals(expected[type]) || (type === "cmd" && actual.equals(renewed));
  });
}

function launcherEvidence(install, settings) {
  let stable;
  try { stable = checkStableRuntimeLauncher({ ...settings, runtimeRoot: install.root }); }
  catch (error) { stable = error.code === "STABLE_LAUNCHER_MISMATCH" ? "mismatch" : unknown; }
  const command = install.committed ? "stable_verified" : install.layout.startsWith("Setup ") ? "setup_handoff" : observed(() => {
    if (!npmLauncherMatches(install, settings)) return "mismatch";
    return install.layout === "npm Mac" ? "npm_link_matches" : "npm_bytes_match";
  });
  return { stable, command };
}

function dailyNames(options) {
  const { platform, home, environment, spawn } = options;
  if (platform === "win32") {
    const system = environment.SystemRoot || environment.WINDIR;
    if (!win32.isAbsolute(system || "")) throw new Error("scheduler unavailable");
    return readWindowsTaskInventory(runLocalCheck(spawn, win32.join(system, "System32", "schtasks.exe"), ["/Query", "/FO", "CSV", "/NH"],
      { env: { SystemRoot: system }, windowsHide: true, encoding: "utf8", timeout: LOCAL_CHECK_MS, maxBuffer: 4 * 1024 * 1024 }))
      .filter(name => /^\\Financial Brain\\daily/iu.test(name));
  }
  if (platform !== "darwin") throw new Error("unsupported scheduler");
  const dir = join(home, "Library", "LaunchAgents");
  const names = new Set((stat(dir) ? readdirSync(dir) : [])
    .filter(name => /^com\.financialbrain\.daily.*\.plist$/iu.test(name)).map(name => name.slice(0, -6)));
  const live = runLocalCheck(spawn, "/bin/launchctl", ["list"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: LOCAL_CHECK_MS });
  if (live.status !== 0 || !/^PID\s+Status\s+Label\s*$/mu.test(live.stdout)) throw new Error("scheduler unavailable");
  for (const line of live.stdout.trim().split(/\r?\n/u).slice(1)) {
    const row = /^(?:-|\d+)\s+-?\d+\s+(\S+)$/u.exec(line.trim());
    if (!row) throw new Error("incomplete scheduler list");
    if (/^com\.financialbrain\.daily/iu.test(row[1])) names.add(row[1]);
  }
  return [...names];
}

function dailyInventory(identity, pin, install, options) {
  const { platform } = options;
  const adapter = createNativeDailyRefreshAdapter(options);
  const tasks = dailyNames(options).sort().map(name => {
    const match = (platform === "win32" ? /^\\Financial Brain\\Daily (v1-[0-9a-f]{24})$/iu
      : /^com\.financialbrain\.daily\.(v1-[0-9a-f]{24})$/u).exec(name);
    const task = { name, enabled: unknown, matches: false };
    try {
      const id = match?.[1].toLowerCase();
      if (!id && platform !== "win32") return task;
      const reader = id ? adapter : createNativeDailyRefreshAdapter({ ...options, taskSpec: { name: () => name } });
      const state = reader.read({ ...identity, id: id || identity.id });
      if (typeof state?.definition?.native_contract?.task_enabled === "boolean" ||
          (platform === "darwin" && state?.exists)) task.enabled = state.enabled;
      if (id === identity.id && state?.owned && install) {
        if (install.layout === "Setup 0436" && pin.manifest.brain.version === "0.4.36") {
          options.setupTask = state.definition;
        }
        task.matches = dailyTaskInvokesRuntime(state, { platform, manifestPath: pin.target, root: install.root, identity, name,
          schedule: pin.manifest.operations?.daily_refresh });
      }
    } catch { task.matches = unknown; }
    return task;
  });
  return { count: tasks.length, tasks };
}

const steps = {
  setup_hold: "Keep this installation on its current version until its Setup update is reviewed.",
  node: "Install the supported Node version before updating.",
  pointer: "Verify the saved Brain location before updating.",
  daily: "Review the daily import schedule before updating.",
  assistant: "Repair the assistant connection before updating.",
  launcher: "Repair the Brain launcher before updating.",
  recovery: "Finish the interrupted setup or update before updating again.",
  bindings: "Review the deployed settings that the update would replace.",
  signin: "Restore account sign-in before updating.",
  credential: "Restore the saved Brain access before updating.",
  version: "Verify the installed and target versions before updating.",
};

function decision(e, targetCompatible) {
  if (e.layout.startsWith("Setup ") && (e.layout !== "Setup 0436" || !["0.4.36", "0.4.48"].includes(e.installed_version) ||
      e.manifest_pointer !== "selected" || e.receipts.setup_finished !== true ||
      (e.installed_version === "0.4.48" && e.launcher_bytes.setup_adapter !== "present"))) return ["NEEDS-HELP", "setup_hold"];
  return commonDecision(e, targetCompatible);
}

function commonDecision(e, targetCompatible) {
  const missing = Object.keys(e).filter(key => e[key] === unknown);
  if (e.node.runtime === unknown) missing.push("node");
  if (Object.values(e.launcher_bytes).includes(unknown)) missing.push("launcher_bytes");
  if (e.d1_ledger?.position === unknown) missing.push("d1_ledger");
  if (e.daily_tasks?.tasks?.some(task => task.enabled === unknown || task.matches === unknown)) missing.push("daily_tasks");
  if (e.receipts && Object.values(e.receipts).includes(unknown)) missing.push("receipts");
  if (missing.length) return ["UNKNOWN", missing[0]];
  if (!targetCompatible) return ["NEEDS-HELP", "version"];
  if (!e.node.supported || e.node.runtime !== "verified") return ["NEEDS-HELP", "node"];
  if (e.credential_store === "missing") return ["NEEDS-HELP", "credential"];
  if (e.manifest_pointer === "conflict") return ["NEEDS-HELP", "pointer"];
  const { setup_finished, ...pending } = e.receipts;
  if (Object.values(pending).some(Boolean)) return ["NEEDS-HELP", "recovery"];
  if (e.cloudflare_signin === "no") return ["NEEDS-HELP", "signin"];
  if (!e.bindings.compatible) return ["NEEDS-HELP", "bindings"];
  if (e.launcher_bytes.stable === "mismatch" || e.launcher_bytes.command === "mismatch") return ["NEEDS-HELP", "launcher"];
  if (!e.assistant_recognised) return ["NEEDS-HELP", "assistant"];
  if (e.daily_tasks.count !== 1 || !e.daily_tasks.tasks.every(task => task.enabled && task.matches)) return ["NEEDS-HELP", "daily"];
  return ["READY", null];
}

// Cloudflare's D1 read API uses POST even for a SELECT. Keep the single
// statement fixed and never pass a query, account or script from CLI flags.
const ledgerSQL = "SELECT m.version, m.name, m.checksum, s.product_version, s.schema_version, s.client_slug " +
  "FROM schema_migrations AS m CROSS JOIN install_state AS s WHERE s.id = 1 ORDER BY m.version";

async function readRemote(pin, deps, evidence) {
  const m = pin.manifest, cfg = m.infrastructure.cloudflare;
  const script = m.brain.worker_name || (m.client?.slug || "client") + "-brain";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(script)) return;
  const base = "/accounts/" + cfg.account_id;
  evidence.resource = { type: "worker_and_d1", fingerprint: digest([cfg.account_id, script, cfg.d1_database_id]) };
  const migrations = deps.loadMigrations();
  evidence.d1_ledger = { position: unknown, applied: null, target: migrations.at(-1)?.version ?? null };
  try {
    await deps.withAccess(async () => {
      deps.revalidate(pin, "compatibility inventory");
      const settings = await deps.readControl(base + "/workers/scripts/" + script + "/settings", { method: "GET" });
      const actual = settings?.bindings;
      if (!Array.isArray(actual) || actual.some(b => !b || typeof b.name !== "string" || typeof b.type !== "string") ||
          new Set(actual.map(b => b.name)).size !== actual.length) return;
      const db = actual.find(b => b.name === "DB");
      if (db?.type !== "d1" || db.id !== cfg.d1_database_id) return;
      evidence.cloudflare_signin = "yes";
      evidence.bindings = observed(() => {
        const desired = deps.desiredBindings(m, pin.target);
        const publicNames = new Set([...desired.map(b => b.name), "BANK_FEED_PROVIDER", "BANK_FEED_ENV",
          "BANK_FEED_API_BASE", "BANK_FEED_LINK_SDK_URL", "BANK_FEED_LINK_GLOBAL"]);
        const removed = actual.filter(b => b.type !== "secret_text" && !desired.some(p => p.name === b.name));
        const replaced = actual.filter(b => {
          const next = desired.find(p => p.name === b.name);
          return next && (next.type !== b.type || (b.type === "vectorize" && b.index_name !== next.index_name) ||
            (["BANK_FEED_PROVIDER", "CLOUD_GOOGLE_ENABLED", "CLOUD_MICROSOFT_ENABLED"].includes(b.name) && b.text !== next.text));
        });
        const identity = (name, value) => actual.some(b => b.type === "plain_text" && b.name === name && b.text === value);
        const inventory = actual.map(b => ({
          name: publicNames.has(b.name) ? b.name : digest(b.name),
          type: ["plain_text", "secret_text", "d1", "vectorize", "ai", "json", "version_metadata"].includes(b.type) ? b.type : "other",
          change: removed.includes(b) ? "remove" : replaced.includes(b) ? "replace_resource" : "retain_binding",
        }));
        return { actual_count: actual.length, inventory,
          proposed_removals: removed.length, replaced_resources: replaced.length,
          compatible: !removed.length && !replaced.length && identity("BRAIN_VERSION", m.brain.version) &&
            identity("BRAIN_NAME", m.client?.slug || "brain") };
      });
      deps.revalidate(pin, "compatibility ledger");
      const response = await deps.readControl(base + "/d1/database/" + cfg.d1_database_id + "/query",
        { method: "POST", body: { sql: ledgerSQL, params: [] } });
      if (!Array.isArray(response) || response.length !== 1 || response[0]?.success !== true) return;
      const rows = response[0].results;
      if (!Array.isArray(rows) || rows.length > migrations.length + 1 || rows.some(r => !Number.isSafeInteger(r?.version)) ||
          new Set(rows.map(r => r.version)).size !== rows.length) return;
      const ledger = validateMigrationLedger(migrations, rows);
      if (!ledger.applied.length || ledger.checksumMismatches.length) return;
      const schema = Math.max(ledger.maxAppliedVersion, Number(ledger.installerMigration?.version ?? 0));
      if (!rows.every(row => row.product_version === m.brain.version && row.client_slug === m.client?.slug &&
          row.schema_version === schema)) return;
      const exception = ledger.installerMigration || ledger.applied.some((row, i) => row.checksum !== migrations[i].checksum);
      evidence.d1_ledger = { position: exception ? "known_exception" : "exact_prefix",
        applied: ledger.maxAppliedVersion, target: ledger.maxLocalVersion };
      // Enrollment in the refresh ledger starts at schema 85. Its binding and
      // cursor can contain private data. Only collect the source and its owner.
      let enrolled = [];
      if (ledger.maxAppliedVersion >= 85) {
        deps.revalidate(pin, "compatibility source ownership");
        const ownership = await deps.readControl(base + "/d1/database/" + cfg.d1_database_id + "/query",
          { method: "POST", body: { sql: "SELECT source, mode FROM refresh_sources ORDER BY source LIMIT 257", params: [] } });
        if (ownership?.length !== 1 || ownership[0].success !== true || !Array.isArray(ownership[0].results)) return;
        enrolled = ownership[0].results;
        if (enrolled.length > 256 || enrolled.some(row => typeof row?.source !== "string" || !row.source ||
            !["laptop", "cloud"].includes(row.mode)) || new Set(enrolled.map(row => row.source)).size !== enrolled.length) return;
      }
      evidence.source_ownership = { refresh_ledger: ledger.maxAppliedVersion >= 85 ? "observed" : "predates_enrollment",
        enrolled: enrolled.map(row => ({ source_fingerprint: digest(row.source), owner: row.mode })),
        worker_bank_feed: actual.some(b => b.name === "BANK_FEED_PROVIDER" && b.type === "plain_text") };
    }, { manifest: m });
  } catch (error) {
    if (error.status === 401 || error.status === 403) evidence.cloudflare_signin = "no";
  }
}

export async function inspectUpdateCompatibility(explicit, deps, options = {}) {
  const platform = options.platform ?? process.platform, environment = options.environment ?? process.env;
  const home = options.home ?? homedir(), node = options.nodeVersion ?? process.versions.node;
  const settings = { ...options, environment, platform, home, spawn: options.spawn ?? spawnSync, deps };
  const evidence = {
    installed_version: unknown, layout: unknown, node: { version: node, platform, supported: checkNode(node).status === "ok",
      runtime: platform === "win32" ? observed(() => deps.checkWindowsRuntime(environment)) : platform === "darwin" ? "verified" : unknown },
    manifest_pointer: unknown, d1_ledger: unknown, daily_tasks: unknown, assistant_recognised: unknown,
    launcher_bytes: unknown, cloudflare_signin: unknown, receipts: unknown, resource: unknown,
    credential_store: unknown, native_principal: unknown, bindings: unknown, source_ownership: unknown,
  };
  let compatible = false;
  let first;
  try {
    const path = selectedManifest(explicit, settings, evidence);
    const pin = deps.pin(path), m = pin.manifest;
    if (typeof m.brain?.version === "string" && m.brain.version.length <= 80 &&
        /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z.-]+)?$/u.test(m.brain.version)) evidence.installed_version = m.brain.version;
    let runtime, install, identity;
    try {
      const assistant = deps.readAssistant(pin, settings);
      evidence.assistant_recognised = assistant.recognised;
      runtime = assistant.runtime;
    } catch { /* Ambiguous config remains unknown. */ }
    try {
      install = installedLayout(pin, runtime, settings);
      evidence.layout = install.layout;
      evidence.launcher_bytes = launcherEvidence(install, settings);
    } catch {
      // A damaged old kit remains a Setup hold even with an explicit path.
      if (platform === "win32" && evidence.installed_version === "0.4.36" &&
          isAbsolute(environment.LOCALAPPDATA || "") && samePath(pin.target,
            join(environment.LOCALAPPDATA, "FinancialBrainClient", "0436", "brain.manifest.json"), platform)) {
        evidence.layout = "Setup 0436";
        evidence.setup_guard = "base_layout";
      }
    }
    try {
      const principal = dailyRefreshPrincipal(settings);
      evidence.native_principal = digest(principal);
      identity = dailyRefreshIdentity(m, principal);
      evidence.daily_tasks = dailyInventory(identity, pin, install, settings);
    } catch { /* No guessed task count on inspection failure. */ }
    evidence.receipts = {
      answer_setup: observed(() => answerSetupNeedsRecovery(pin.target)),
      deferred_update: observed(() => Boolean(stat(pin.target + ".update-after-indexing.json"))),
      daily_update: identity ? observed(() => Boolean(stat(dailyRefreshUpdateTransactionPath(identity, settings)))) : unknown,
      shared_update: observed(() => Boolean(readBrainRecoveryFenceReadOnly({ ...settings, manifestPath: pin.target,
        lockRootOptions: { environment } }))),
    };
    const local = deps.validate(m, { platform });
    compatible = deps.versionCompatible(local.recordedVersion);
    evidence.credential_store = local.credential_reference === "keychain" ? "keychain"
      : observed(() => inspectAdminKeyFileStore(join(dirname(pin.target), ".brain-admin-key"), platform));
    if (install || evidence.manifest_pointer === "selected") await readRemote(pin, deps, evidence);
    deps.revalidate(pin, "compatibility result");
    const originalPointer = evidence.manifest_pointer;
    if (!samePath(selectedManifest(explicit, settings, evidence), path, platform) ||
        evidence.manifest_pointer !== originalPointer) throw new Error("selection changed");
    if (install?.layout.startsWith("Setup ")) {
      // The installed reader requires Finish and agreement from every surviving
      // receipt. Read this after the remote probes, against the closing pin.
      evidence.receipts.setup_finished = observed(() => setupReceiptsMatch(pin)) === true;
      if (install.layout === "Setup 0436" && evidence.installed_version === "0.4.36" &&
          evidence.manifest_pointer === "selected") {
        try {
          const proof = await inspectSetupFirst(pin, runtime, settings, evidence, explicit);
          deps.revalidate(pin, "Setup first update");
          evidence.launcher_bytes.setup_adapter = "absent";
          first = proof;
        } catch (error) { evidence.setup_guard = error.guard ?? "unverified"; }
      }
      if (install.layout === "Setup 0436" && evidence.installed_version === "0.4.48") {
        const pointer = installedManifestPointerPath(settings);
        const adapter = join(install.root, "scripts", "run-approved-release-update.mjs");
        const present = observed(() => samePath(realpathSync.native(pointer), pointer, platform) &&
          installedLayout(pin, runtime, settings).layout === install.layout &&
          samePath(realpathSync.native(adapter), adapter, platform) && bytes(adapter, 1024 * 1024).length > 0);
        evidence.launcher_bytes.setup_adapter = present === true ? "present" : "unverified";
      }
    }
    if (install?.committed) {
      await deps.setupHealth(pin);
      deps.revalidate(pin, "committed Setup update");
      evidence.setup_current = true;
    }
  } catch {
    // A failed closing pin or pointer invalidates collected evidence for a READY verdict.
    compatible = false;
    evidence.resource = unknown;
  }
  const [verdict, step] = first ? commonDecision(evidence, compatible) : decision(evidence, compatible);
  if (first && verdict === "READY") evidence.setup_0436_first = first;
  const owner = verdict === "READY" ? (evidence.layout.startsWith("Setup ")
    ? "This Brain meets the installation checks for the finished Setup pilot. Follow the approved update guide."
    : "Your Brain is ready for the update.")
    : verdict === "NEEDS-HELP" ? steps[step] : "Keep your current version while the unverified update checks are reviewed.";
  return { dry_run: true, read_only: true, target_version: deps.version, verdict, step, owner, evidence };
}
