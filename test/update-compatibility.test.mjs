import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import childProcess from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { dispatchUpdateCli, mcpRegistrationDescriptor, workerBindings } from "../brain.mjs";
import { answerSetupJournalPath } from "../operations/answer-setup.mjs";
import { dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { buildDailyRefreshDefinition, escapeTaskXml } from "../operations/daily-refresh-scheduler.mjs";
import { installedManifestPointerPath } from "../operations/installed-manifest.mjs";
import { expectedWindowsNodeLauncherBytes } from "../operations/update-preview.mjs";
import { windowsBrainCmd } from "../operations/windows-current-launchers.mjs";

function snapshot(root) {
  const rows = [];
  function visit(path) {
    const s = lstatSync(path);
    rows.push([path, s.mode, s.mtimeMs, s.isSymbolicLink() ? readlinkSync(path) : s.isFile() ?
      createHash("sha256").update(readFileSync(path)).digest("hex") : null]);
    if (s.isDirectory()) readdirSync(path).sort().forEach(name => visit(join(path, name)));
  }
  visit(root);
  return rows;
}

function save(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, value, { mode: 0o600 });
}

// Net-zero temporary writes would escape a before/after hash. Trip on the
// operation as well, including failures the production reader catches.
async function withoutSideEffects(t, action) {
  const attempts = [], mocks = [];
  const block = name => {
    attempts.push(name);
    throw Error("unapproved side effect");
  };
  for (const name of ["writeFile", "write", "appendFile", "rename", "mkdir", "mkdtemp", "unlink", "rmdir", "rm",
    "chmod", "truncate", "symlink", "link", "copyFile", "cp", "utimes"]) {
    for (const [api, method] of [[fs, name], [fs, name + "Sync"], [fs.promises, name]]) {
      if (typeof api[method] === "function") mocks.push(t.mock.method(api, method, () => block(method)));
    }
  }
  for (const [api, name] of [[fs, "openSync"], [fs, "open"], [fs.promises, "open"]]) {
    const original = api[name];
    mocks.push(t.mock.method(api, name, function(path, flags, ...rest) {
      const write = typeof flags === "number" ? flags & (fs.constants.O_RDWR | fs.constants.O_WRONLY |
        fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND) : /[wa+]/u.test(flags);
      if (write) block("writable file");
      return original.call(this, path, flags, ...rest);
    }));
  }
  for (const name of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"]) {
    mocks.push(t.mock.method(childProcess, name, () => block("unexpected process")));
  }
  mocks.push(t.mock.method(globalThis, "fetch", () => block("live network")));
  syncBuiltinESMExports();
  try { return await action(); } finally {
    for (const mock of mocks.reverse()) mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(attempts, []);
  }
}

function fixture(t, platform, version, setupRun, { windowless = false } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "read-only-brain-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const local = join(home, "AppData", "Local");
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: join(home, "AppData", "Roaming"),
    SystemRoot: "C:\\Windows", BRAIN_LIFECYCLE_LOCK_ROOT: join(home, "locks") };
  const folder = setupRun ? join(local, "FinancialBrainClient", setupRun) : join(home, "Financial Brain");
  const manifestPath = join(folder, "brain.manifest.json");
  const cfg = { account_id: "1".repeat(32), d1_database_id: "11111111-2222-4333-8444-555555555555", storage: "d1" };
  const manifest = { client: { slug: "synthetic-client", timezone: "UTC" },
    brain: { domain: "sample.example.invalid", version, worker_name: "sample-worker" },
    infrastructure: { cloudflare: cfg }, operations: { daily_refresh: { enabled: true } },
    corpora: { bank_feed: { enabled: true, provider: "plaid" } } };
  const mac = platform === "darwin";
  if (mac) manifest.operations.admin_key_secret = "keychain://fixture-service/fixture-item";
  else save(join(folder, ".brain-admin-key"), "BRAIN-ADMIN-KEY-DPAPI-V1\nZml4dHVyZQ==\n");
  save(manifestPath, JSON.stringify(manifest));
  const prefix = mac ? join(home, ".financial-brain-v" + version) : join(local, "FinancialBrain");
  const root = setupRun ? join(folder, "package") : join(prefix, mac ? "lib" : "", "node_modules", "brain-installer");
  if (setupRun) save(join(folder, "SETUP-OWNED.txt"), "Financial Brain Setup " + version);
  else save(installedManifestPointerPath({ environment, home, platform }),
    JSON.stringify({ schema_version: 1, manifest_path: manifestPath }));
  const runtime = join(root, "components", "brain-mcp.mjs"), cli = join(root, "brain.mjs");
  const runner = join(root, "operations", "daily-refresh-run.mjs");
  save(runtime, "throw Error('must never execute prior MCP');");
  save(runner, "throw Error('must never run imports');");
  const targetBytes = Buffer.from("#!/usr/bin/env node\nthrow Error('must never run prior CLI');\n");
  save(cli, targetBytes);
  save(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version, bin: { brain: "./brain.mjs" } }));
  if (mac) {
    mkdirSync(join(prefix, "bin"));
    symlinkSync(cli, join(prefix, "bin", "brain"), "file");
  } else if (!setupRun) {
    const shims = expectedWindowsNodeLauncherBytes({ launcherDirectory: ".", payloadTarget: "node_modules/brain-installer/brain.mjs", targetBytes });
    for (const [name, key] of [["brain", "plain"], ["brain.cmd", "cmd"], ["brain.ps1", "powershell"]]) save(join(prefix, name), shims[key]);
  }
  const descriptor = mcpRegistrationDescriptor(manifest, manifestPath, { platform, environment, baseUrl: "https://sample.example.invalid" });
  const entry = { type: "stdio", command: descriptor.command, args: [runtime], env: descriptor.env };
  save(join(home, ".claude.json"), JSON.stringify({ mcpServers: { [descriptor.name]: entry } }));

  const windowsSid = "S-1-5-21-101", uid = process.getuid?.() ?? 501;
  const principal = mac ? "uid:" + uid : "sid:" + windowsSid;
  const identity = dailyRefreshIdentity(manifest, principal);
  const name = mac ? "com.financialbrain.daily." + identity.id : "\\Financial Brain\\Daily " + identity.id;
  const plan = { identity, manifest_path: manifestPath, enabled: true, ready: true, cron: "0 9 * * *", max_runtime_minutes: 45 };
  const definition = buildDailyRefreshDefinition(plan, { platform, nodePath: process.execPath,
    runnerPath: runner, brainPath: cli, windowsLegacyDirectRunner: !windowless });
  // Use the host's fixture paths when simulating the other native scheduler.
  const args = [process.execPath, runner, "run", manifestPath, "--definition-hash", definition.definition_hash];
  let serialized = definition.serialized;
  if (mac) {
    serialized = serialized.replace(/<key>ProgramArguments<\/key><array>.*?<\/array>/u,
      "<key>ProgramArguments</key><array>" + args.map(a => "<string>" + escapeTaskXml(a) + "</string>").join("") + "</array>");
    save(join(home, "Library", "LaunchAgents", name + ".plist"), serialized);
  } else if (windowless) {
    // The installed copy registered this task, so it names the host of its own folder.
    const here = fileURLToPath(new URL("../operations/daily-refresh-host.js", import.meta.url));
    save(join(root, "operations", "daily-refresh-host.js"), "throw Error('must never start the daily host');");
    const action = [[here, join(root, "operations", "daily-refresh-host.js")],
      [win32.resolve(process.execPath), process.execPath], [win32.resolve(runner), runner]]
      .reduce((text, [from, to]) => text.replaceAll(from, () => to), definition.native_contract.arguments);
    serialized = serialized.replace(/<Arguments>.*?<\/Arguments>/u, () => "<Arguments>" + escapeTaskXml(action) + "</Arguments>");
  } else {
    serialized = serialized.replace(/<Command>.*?<\/Command>/u, "<Command>" + escapeTaskXml(args[0]) + "</Command>")
      .replace(/<Arguments>.*?<\/Arguments>/u, "<Arguments>" + escapeTaskXml(args.slice(1).map(a => '"' + a + '"').join(" ")) + "</Arguments>");
  }
  const tasks = [name], calls = [], unexpected = [], retryReads = [];
  const retryName = "\\Financial Brain\\Catch up " + identity.id;
  const spawn = (exe, argv) => {
    if (mac && exe === "/bin/launchctl") {
      if (argv.join(" ") === "list") return { status: 0, stdout: "PID\tStatus\tLabel\n" + tasks.map(n => "-\t0\t" + n).join("\n") };
      if (argv[0] === "print" && argv[1] === "gui/" + uid + "/" + name) return { status: 0,
        stdout: "program = " + args[0] + "\narguments = {\n" + args.join("\n") + "\n}" };
      if (argv[0] === "print-disabled") return { status: 0, stdout: "{}" };
    }
    if (!mac && exe.endsWith("\\whoami.exe") && argv[0] === "/user") return { status: 0, stdout: '"fixture","' + windowsSid + '"' };
    if (!mac && exe.endsWith("\\schtasks.exe")) {
      if (argv.join(" ") === "/Query /FO CSV /NH") return { status: 0, stdout: tasks.map(n => '"' + n + '","",""').join("\r\n") };
      // These old installations only registered a morning task. The paired
      // reader requires both the named lookup and the independent inventory.
      if (argv.length === 4 && argv[0] === "/Query" && argv[1] === "/TN" && argv[2] === retryName && argv[3] === "/XML") {
        retryReads.push(argv[2]);
        return { status: 1, stderr: "ERROR: The system cannot find the file specified." };
      }
      if (argv[0] === "/Query" && tasks.includes(argv[2]) && argv[3] === "/XML") return { status: 0, stdout: Buffer.from(serialized) };
    }
    unexpected.push("native operation");
    throw Error("unexpected native operation");
  };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,checksum TEXT)");
  const insert = db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)");
  const migrations = new URL("../migrations/d1/", import.meta.url);
  for (const file of readdirSync(migrations).filter(f => /^\d+_.+\.sql$/u.test(f) && parseInt(f) <= (setupRun ? 72 : 70))) {
    insert.run(parseInt(file), file.slice(0, -4), createHash("sha256").update(readFileSync(new URL(file, migrations))).digest("hex").slice(0, 16));
  }
  if (setupRun) insert.run(73, "0073_installer_attempts", "7de7b01371711747");
  db.exec("CREATE TABLE install_state(id INTEGER PRIMARY KEY,product_version TEXT,schema_version INTEGER,client_slug TEXT)");
  db.prepare("INSERT INTO install_state VALUES(1,?,?,?)").run(version, setupRun ? 73 : 70, manifest.client.slug);
  db.exec("PRAGMA query_only=ON");
  const actualBindings = workerBindings(manifest, cfg).map(b => b.name === "BRAIN_VERSION" ? { ...b, text: version } : b);
  const options = { compatibilityOptions: { platform, environment, home, cwd: home, uid, username: "fixture", spawn },
    compatibilityReaders: { checkWindowsRuntime: () => "verified", withAccess: action => action(), readControl(path, init) {
      calls.push(init.method);
      if (path === "/accounts/" + cfg.account_id + "/workers/scripts/sample-worker/settings" && init.method === "GET")
        return { bindings: actualBindings };
      if (path === "/accounts/" + cfg.account_id + "/d1/database/" + cfg.d1_database_id + "/query" &&
          init.method === "POST" && init.body.sql === "SELECT m.version, m.name, m.checksum, s.product_version, s.schema_version, s.client_slug " +
            "FROM schema_migrations AS m CROSS JOIN install_state AS s WHERE s.id = 1 ORDER BY m.version" &&
          !init.body.params.length) return [{ success: true, results: db.prepare(init.body.sql).all() }];
      if (path === "/accounts/" + cfg.account_id + "/d1/database/" + cfg.d1_database_id + "/query" &&
          init.method === "POST" && init.body.sql === "SELECT source, mode FROM refresh_sources ORDER BY source LIMIT 257" &&
          !init.body.params.length) return [{ success: true, results: db.prepare(init.body.sql).all() }];
      unexpected.push("network operation");
      throw Error("unexpected network operation");
    } } };
  const run = async () => {
    const before = snapshot(home), lines = [];
    const receipt = await withoutSideEffects(t, () => dispatchUpdateCli(["--dry-run"], { ...options, write: line => lines.push(line) }));
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(JSON.parse(lines[1]), receipt);
    assert.equal(lines[0], receipt.owner);
    assert.doesNotMatch(receipt.owner, /example\.invalid|synthetic-client|fixture|[\\/:]/iu);
    assert.doesNotMatch(lines[1], /sample-worker|example\.invalid|synthetic-client|brain-mcp\.mjs/u);
    return receipt;
  };
  return { run, db, tasks, prefix, home, manifestPath, manifest, options, calls, actualBindings, retryReads, retryName };
}

for (const [label, platform, version, setup, broken, verdict, step, renewed] of [
  ["npm Mac", "darwin", "0.4.39", null, false, "READY", null],
  ["npm Windows", "win32", "0.4.34", null, false, "READY", null],
  ["Setup 0436", "win32", "0.4.36", "0436", false, "NEEDS-HELP", "setup_hold"],
  ["edited Windows launcher", "win32", "0.4.34", null, true, "NEEDS-HELP", "launcher"],
  ["renewed Windows launcher", "win32", "0.4.34", null, false, "READY", null, true],
  ["renewed and edited Windows launcher", "win32", "0.4.34", null, true, "NEEDS-HELP", "launcher", true],
]) test(label + " is inspected without writes or live services", async t => {
  const f = fixture(t, platform, version, setup);
  if (renewed) save(join(f.prefix, "brain.cmd"), windowsBrainCmd("node_modules\\brain-installer\\brain.mjs"));
  if (broken) save(join(f.prefix, "brain.cmd"), Buffer.concat([readFileSync(join(f.prefix, "brain.cmd")), Buffer.from("rem edited\r\n")]));
  const result = await f.run();
  assert.equal(result.verdict, verdict, JSON.stringify(result.evidence));
  assert.equal(result.step, step);
  assert.deepEqual(f.calls, ["GET", "POST"]);
  assert.equal(result.evidence.d1_ledger.position, setup ? "known_exception" : "exact_prefix");
  assert.equal(result.evidence.assistant_recognised, true);
  assert.deepEqual(result.evidence.launcher_bytes, { stable: setup ? "not_applicable" : "absent",
    command: setup ? "setup_handoff" : broken ? "mismatch" : platform === "darwin" ? "npm_link_matches" : "npm_bytes_match" });
  assert.equal(result.evidence.installed_version, version);
  assert.equal(result.evidence.manifest_pointer, setup ? "absent" : "selected");
  assert.equal(result.evidence.daily_tasks.count, 1);
  assert.equal(result.evidence.daily_tasks.tasks[0].enabled, true);
  assert.deepEqual(f.retryReads, platform === "win32" ? [f.retryName] : []);
});

test("finished Setup pilot requires the remembered 0436 owner and matching Finish and optional Start receipts", async t => {
  const f = fixture(t, "win32", "0.4.48", "0436");
  const folder = dirname(f.manifestPath);
  const adapter = join(folder, "package", "scripts", "run-approved-release-update.mjs");
  save(join(folder, "SETUP-OWNED.txt"), "Financial Brain Setup 0.4.36");
  save(adapter, "throw Error('the dry run must never execute the installed reader');");
  // This synthetic identity was calculated with the carried 0.4.48 Setup kit.
  const identity = { accountId: "1".repeat(32), manifestIdentity: "f25b29e5f00a68d0adc580253e08a753804969712d7dacb54148f0451b43e9e4" };
  const finished = { schema: 1, hostname: f.manifest.brain.domain, identity };
  const finish = join(folder, "SETUP-FINISHED.json"), start = join(folder, "CREATE-STARTED.json");
  const check = async (verdict, step) => {
    const result = await f.run();
    assert.equal(result.verdict, verdict, JSON.stringify(result.evidence));
    assert.equal(result.step, step);
  };
  const hold = () => check("NEEDS-HELP", "setup_hold");
  save(finish, JSON.stringify(finished));
  await hold();
  save(installedManifestPointerPath(f.options.compatibilityOptions),
    JSON.stringify({ schema_version: 1, manifest_path: f.manifestPath }));
  await check("READY", null);
  save(start, JSON.stringify({ schema: 2, identity }));
  await check("READY", null);
  rmSync(finish);
  await hold();
  for (const bad of ["{", { ...finished, schema: 2 }, { ...finished, hostname: "other.example.invalid" },
    { ...finished, identity: { ...identity, accountId: "2".repeat(32) } },
    { ...finished, identity: { ...identity, manifestIdentity: "a".repeat(64) } }]) {
    save(finish, typeof bad === "string" ? bad : JSON.stringify(bad));
    await hold();
  }
  save(finish, JSON.stringify(finished));
  linkSync(finish, finish + ".linked");
  await hold();
  rmSync(finish + ".linked");
  for (const bad of ["{", { schema: 1, identity }, { schema: 2, identity: { ...identity, accountId: "2".repeat(32) } }]) {
    save(start, typeof bad === "string" ? bad : JSON.stringify(bad));
    await hold();
  }
  rmSync(start);
  rmSync(adapter);
  await hold();
  save(adapter, "throw Error('must not execute');");
  save(answerSetupJournalPath(f.manifestPath), "{}");
  await check("NEEDS-HELP", "recovery");
});

test("a finished 0.4.36 Setup takes the ordinary update without a signed adapter, an unproven one stays on hold", async t => {
  const f = fixture(t, "win32", "0.4.36", "0436");
  const finish = join(dirname(f.manifestPath), "SETUP-FINISHED.json");
  const identity = { accountId: "1".repeat(32), manifestIdentity: "f25b29e5f00a68d0adc580253e08a753804969712d7dacb54148f0451b43e9e4" };
  const finished = { schema: 1, hostname: f.manifest.brain.domain, identity };
  const check = async (verdict, step) => {
    const result = await f.run();
    assert.equal(result.verdict, verdict, JSON.stringify(result.evidence));
    assert.equal(result.step, step);
    return result;
  };
  save(finish, JSON.stringify(finished));
  await check("NEEDS-HELP", "setup_hold");
  save(installedManifestPointerPath(f.options.compatibilityOptions),
    JSON.stringify({ schema_version: 1, manifest_path: f.manifestPath }));
  const ready = await check("READY", null);
  assert.equal(ready.evidence.setup_0436_first, undefined, "no witness was needed");
  assert.notEqual(ready.evidence.launcher_bytes.setup_adapter, "present");
  for (const bad of ["{", { ...finished, hostname: "other.example.invalid" },
    { ...finished, identity: { ...identity, accountId: "2".repeat(32) } },
    { ...finished, identity: { ...identity, manifestIdentity: "a".repeat(64) } }]) {
    save(finish, typeof bad === "string" ? bad : JSON.stringify(bad));
    await check("NEEDS-HELP", "setup_hold");
  }
  rmSync(finish);
  await check("NEEDS-HELP", "setup_hold");
  // Proof of Finish is not proof of anything else: a stopped setup still comes first.
  save(finish, JSON.stringify(finished));
  save(answerSetupJournalPath(f.manifestPath), "{}");
  await check("NEEDS-HELP", "recovery");
});

test("the window-free daily of the installed release is recognized from the folder of a newer one", async t => {
  const f = fixture(t, "win32", "0.4.34", null, { windowless: true });
  const result = await f.run();
  assert.equal(result.verdict, "READY", JSON.stringify(result.evidence));
  assert.equal(result.evidence.daily_tasks.tasks[0].matches, true);
  rmSync(join(f.prefix, "node_modules", "brain-installer", "operations", "daily-refresh-host.js"));
  assert.equal((await f.run()).step, "daily", "a task whose host file is gone cannot start");
});

test("drift, interrupted work and proposed binding loss stop the dry run", async t => {
  const f = fixture(t, "win32", "0.4.34");
  f.db.exec("PRAGMA query_only=OFF; UPDATE schema_migrations SET checksum='drift' WHERE version=4; PRAGMA query_only=ON");
  assert.equal((await f.run()).verdict, "UNKNOWN");
  const g = fixture(t, "win32", "0.4.34");
  delete g.manifest.corpora.bank_feed;
  save(g.manifestPath, JSON.stringify(g.manifest));
  g.actualBindings.push({ type: "secret_text", name: "PRIVATE_SYNTHETIC_BINDING" });
  const missingBank = await g.run();
  assert.equal(missingBank.step, "bindings");
  assert.ok(missingBank.evidence.bindings.proposed_removals > 0);
  assert.ok(missingBank.evidence.bindings.inventory.some(b => b.name === "BANK_FEED_PROVIDER" && b.change === "remove"));
  assert.ok(missingBank.evidence.bindings.inventory.some(b => b.type === "secret_text" && b.change === "retain_binding"));
  g.manifest.corpora.bank_feed = { enabled: true, provider: "plaid" };
  save(g.manifestPath, JSON.stringify(g.manifest));
  save(answerSetupJournalPath(g.manifestPath), "{}");
  assert.equal((await g.run()).step, "recovery");
  g.options.compatibilityReaders.withAccess = () => { throw Error("unreadable saved sign-in"); };
  const unsupported = await g.run();
  assert.equal(unsupported.verdict, "UNKNOWN");
  assert.equal(unsupported.evidence.cloudflare_signin, "unknown");
});

test("an inaccessible named profile cannot refresh or fall back to a browser or another credential", async t => {
  const f = fixture(t, "win32", "0.4.34");
  f.manifest.infrastructure.cloudflare.auth_profile = "financial-brain-" + "a".repeat(24);
  save(f.manifestPath, JSON.stringify(f.manifest));
  delete f.options.compatibilityReaders.withAccess;
  const receipt = await f.run();
  assert.deepEqual(f.calls, []);
  assert.equal(receipt.evidence.cloudflare_signin, "unknown");
  assert.equal(receipt.verdict, "UNKNOWN");
});

test("only the published 95 and 96 exceptions pass, with observed refresh ownership", async t => {
  const f = fixture(t, "win32", "0.4.34");
  f.db.exec("PRAGMA query_only=OFF");
  const insert = f.db.prepare("INSERT INTO schema_migrations VALUES(?,?,?)");
  const migrations = new URL("../migrations/d1/", import.meta.url);
  for (const file of readdirSync(migrations).filter(f => /^\d+_.+\.sql$/u.test(f))) {
    const version = parseInt(file);
    if (version > 70 && version <= 96) insert.run(version, file.slice(0, -4),
      ({ 95: "12c8854557fec522", 96: "364d43fe6a6edece" })[version] ??
      createHash("sha256").update(readFileSync(new URL(file, migrations))).digest("hex").slice(0, 16));
  }
  f.db.exec("UPDATE install_state SET schema_version=96; CREATE TABLE refresh_sources(source TEXT, mode TEXT);" +
    "INSERT INTO refresh_sources VALUES ('private-fixture-source','laptop'); PRAGMA query_only=ON");
  const receipt = await f.run();
  assert.equal(receipt.verdict, "READY");
  assert.equal(receipt.evidence.d1_ledger.position, "known_exception");
  assert.equal(receipt.evidence.d1_ledger.applied, 96);
  assert.deepEqual(receipt.evidence.source_ownership.enrolled.map(e => e.owner), ["laptop"]);
  assert.doesNotMatch(JSON.stringify(receipt), /private-fixture-source/u);
  f.db.exec("PRAGMA query_only=OFF; UPDATE schema_migrations SET checksum='12c8854557fec523' WHERE version=95; PRAGMA query_only=ON");
  assert.equal((await f.run()).verdict, "UNKNOWN");
});

test("a listed catch-up task with a missing XML reply cannot prove a legacy schedule", async t => {
  const f = fixture(t, "win32", "0.4.34");
  f.tasks.push(f.retryName);
  const result = await f.run();
  assert.deepEqual(f.retryReads, [f.retryName]);
  assert.equal(result.verdict, "UNKNOWN");
  assert.equal(result.evidence.daily_tasks.tasks[0].matches, "unknown");
});

test("enumeration finds a second enabled task outside the expected identity", async t => {
  const f = fixture(t, "win32", "0.4.34");
  f.tasks.push("\\Financial Brain\\Daily v1-" + "a".repeat(24));
  const result = await f.run();
  assert.equal(result.step, "daily");
  assert.deepEqual(result.evidence.daily_tasks.tasks.map(({ name, enabled }) => [name, enabled]),
    [...f.tasks].sort().map(name => [name, true]));
});

test("an existing stable launcher must match the shipped bytes", async t => {
  const f = fixture(t, "win32", "0.4.34");
  const launcher = join(f.home, ".brain", "bin", "brain.mjs");
  const bytes = readFileSync(new URL("../operations/stable-launcher.mjs", import.meta.url));
  save(launcher, bytes);
  assert.equal((await f.run()).evidence.launcher_bytes.stable, "match");
  bytes[0] ^= 1;
  save(launcher, bytes);
  const result = await f.run();
  assert.equal(result.evidence.launcher_bytes.stable, "mismatch");
  assert.equal(result.step, "launcher");
});

test("later Setup layouts require observed marker bytes and report the actual assistant recognition", async t => {
  for (const [version, run, layout, recognised] of [
    ["0.4.45", "0445", "Setup 0445", true], ["0.4.48", "0448.2", "Setup 0.4.48.x", false],
  ]) {
    const f = fixture(t, "win32", version, run);
    const receipt = await f.run();
    assert.equal(receipt.evidence.layout, layout);
    assert.equal(receipt.evidence.assistant_recognised, recognised);
    assert.equal(receipt.verdict, "NEEDS-HELP");
    save(join(dirname(f.manifestPath), "SETUP-OWNED.txt"), "foreign marker");
    const invalid = await f.run();
    assert.equal(invalid.evidence.layout, "unknown");
    assert.equal(invalid.verdict, "UNKNOWN");
  }
});

test("ordinary CLI refuses an absent installation with a sentence, JSON and a nonzero exit", t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "absent-brain-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const before = snapshot(home);
  const cli = fileURLToPath(new URL("../brain.mjs", import.meta.url));
  const result = childProcess.spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", cli, "update", "--dry-run"], {
    cwd: home, windowsHide: true, timeout: 15000, encoding: "utf8", env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      APPDATA: home, BRAIN_NO_WRANGLER_LOGIN: "1", BRAIN_TEST_CHAIN: "1" },
  });
  assert.equal(result.status, 1);
  const [sentence, ...json] = result.stdout.trim().split(/\r?\n/u);
  const receipt = JSON.parse(json.join("\n"));
  assert.equal(receipt.owner, sentence);
  assert.equal(receipt.verdict, "UNKNOWN");
  assert.deepEqual(snapshot(home), before);
});
