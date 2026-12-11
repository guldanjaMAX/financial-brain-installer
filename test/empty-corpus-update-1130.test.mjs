import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Acceptance } from "../acceptance.mjs";
import { cmdIngest, cmdMigrate, cmdTest, cmdUpdate, splitStatements } from "../brain.mjs";
import { buildDailyRefreshDefinition, readDailyRefreshUpdateTransaction } from "../operations/daily-refresh-scheduler.mjs";
import { isolatedLifecycleOptions, isolatedUpdateSchedulerOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { createUpgradeBookmarkWriter } from "./fixtures/upgrade-bookmark-writer.mjs";
import { ownerAcceptanceRows } from "../operations/owner-checklist.mjs";
import { rememberUpdateCorpus } from "../operations/update-corpus-guard.mjs";
import { collectReportData } from "../report-html.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const migrations = readdirSync(new URL("../migrations/d1/", import.meta.url)).filter(name => /^\d+.*\.sql$/u.test(name)).sort().map(name => {
  const sql = readFileSync(new URL(`../migrations/d1/${name}`, import.meta.url), "utf8");
  return { version: Number(name.split("_")[0]), name: name.slice(0, -4), sql,
    checksum: createHash("sha256").update(sql).digest("hex").slice(0, 16) };
});
const schema = migrations.at(-1).version;
const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
function inventory(count, overrides = {}) {
  return { backend: "d1", rows: count ? [{ source_type: "upload", total: count, embedded: count }] : [],
    vector_readiness: { ready: true, expected_vectors: count, actual_vectors: count, pending: 0, submitted: 0 }, ...overrides };
}
function acceptance(body, options = {}) {
  const calls = [];
  const suite = new Acceptance({ base: "https://brain.example.invalid", adminKey: ["fixture", "key"].join("-"),
    retrievalRetry: { attempts: 0 },
    manifest: { infrastructure: { cloudflare: { storage: "d1" } } },
    ...options, fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      return response(String(url).includes("/freshness") ? { sources: [] } : body);
    } });
  return { suite, calls };
}

test("empty and one-document acceptance are valid; historical document loss fails", async () => {
  for (const [count, priorCorpusHadDocuments, expected] of [[0, false, "warn"], [1, false, "pass"], [0, true, "fail"]]) {
    const { suite, calls } = acceptance(inventory(count), { priorCorpusHadDocuments });
    await suite.tierData();
    assert.ok(calls.includes("/api/admin/brain/documents"), "the corpus decision was reached");
    assert.ok(calls.includes("/api/admin/brain/freshness"), "independent source checks still ran");
    assert.equal(suite.results.find(row => row.name === "corpus is not empty")?.status, expected);
    assert.equal(suite.summary().passed, expected !== "fail");
  }
});

test("saved optional questions on an empty corpus wait for documents without blocking acceptance", async () => {
  const { suite, calls } = acceptance(inventory(0));
  await suite.tierData();
  await suite.tierRetrieval(["What do the saved documents say?"]);
  assert.ok(calls.includes("/api/admin/brain/documents"), "the empty corpus was actually observed");
  assert.ok(!calls.some(path => path.startsWith("/api/rag/")), "empty data cannot exercise saved document questions yet");
  assert.equal(suite.summary().passed, true);
  assert.ok(suite.results.some(row => row.status === "skip" && /nothing to check yet/iu.test(row.detail)));
  const control = acceptance(inventory(1));
  await control.suite.tierData();
  assert.equal(control.suite.results.find(row => row.name === "corpus is not empty").status, "pass");
});

test("HTML acceptance preserves prior-document evidence as well as the terminal path", async () => {
  for (const priorCorpusHadDocuments of [false, true]) {
    const key = ["fixture", "admin", "label", "offline", "only"].join("-");
    let documentReads = 0, safetyChecks = 0;
    const data = await collectReportData({ base: "https://brain.example.invalid", adminKey: key,
      priorCorpusHadDocuments, fetchImpl: async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === "/health") return response({ ok: true, version: VERSION });
        if (new Headers(init.headers).get("X-Admin-Key") !== key) return response({}, 401);
        if (path === "/api/admin/brain/documents") { documentReads++; return response(inventory(0)); }
        if (path === "/api/admin/brain/freshness") return response({ sources: [] });
        if (path === "/api/admin/brain/ingest") {
          safetyChecks++;
          return response({ error: "refused: content carries live credential(s)", labels: ["cloudflare_token_new"],
            detail: "Rotate them, strip them from the source, then re-ingest. Nothing was written." }, 422);
        }
        return response({}, 404);
      } });
    assert.ok(documentReads > 0 && safetyChecks > 0, "both report arms reached independent acceptance decisions");
    assert.equal(data.acceptance.passed, !priorCorpusHadDocuments);
  }
});

test("empty corpus never excuses an unavailable inventory or unready index", async t => {
  for (const [label, body] of [
    ["missing inventory", { backend: "d1" }],
    ["invalid count", inventory(0, { rows: [{ total: false, embedded: 0 }] })],
    ["orphan projection", inventory(0, { vector_readiness: { ready: true, expected_vectors: 4, actual_vectors: 4, pending: 0, submitted: 0 } })],
    ["queued projection", inventory(0, { vector_readiness: { ready: false, expected_vectors: 0, actual_vectors: 0, pending: 1, submitted: 0 } })],
  ]) await t.test(label, async () => {
    const { suite, calls } = acceptance(body);
    await suite.tierData();
    assert.ok(calls.length >= 1, "the malformed or queued receipt was examined");
    assert.equal(suite.summary().passed, false);
  });
  const { suite } = acceptance(inventory(1));
  await suite.tierData();
  assert.equal(suite.summary().passed, true, "populated healthy control");
});

function fixture(t, { savedQuestions = [], beforePause = null, afterMigrate = null, unverifiedWriter = false, writerReceipt = null, writerResults = null, inventoryFailureOn = 0 } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "empty-update-")));
  const manifestPath = join(root, "brain.manifest.json");
  const manifest = { client: { slug: "fixture", timezone: "UTC" },
    brain: { version: VERSION, domain: "brain.example.invalid", worker_name: "fixture-brain" },
    infrastructure: { cloudflare: { account_id: "1".repeat(32), storage: "d1",
      auth_profile: `financial-brain-${"2".repeat(24)}`, d1_database_id: "11111111-2222-4333-8444-555555555555" } },
    operations: { daily_refresh: { enabled: true, timezone: "UTC" } }, corpora: {}, testing: { probe_questions: savedQuestions } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(root, ".brain-admin-key"), ["fixture", "admin", "label", "offline", "only"].join("-"), { mode: 0o600 });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT,checksum TEXT)");
  for (const migration of migrations) {
    for (const statement of splitStatements(migration.sql)) db.exec(statement);
    db.prepare("INSERT INTO schema_migrations VALUES(?,?,?,?)").run(migration.version, migration.name, "2026-11-01T00:00:00Z", migration.checksum);
  }
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,vector_projection_status) VALUES(1,'fixture',?,?,4,'2026-11-01T00:00:00Z','verified')").run(VERSION, schema);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const events = [];
  const plan = { schema_version: 1, identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-fixture" },
    manifest_path: manifestPath, manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content",
    source_plan_hash: "sha256:sources", platform: "win32", enabled: true, ready: true,
    timezone_matches_machine: true, unsupported_sources: 0, cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45, sources: [] };
  const native = { platform: "win32", home: root, machineLockRoot: join(root, "machine-locks"),
    nodePath: String.raw`C:\Runtime\node.exe`, brainPath: String.raw`C:\Runtime\brain.mjs`, runnerPath: String.raw`C:\Runtime\daily-refresh-run.mjs` };
  let state = { exists: true, owned: true, enabled: true, definition: buildDailyRefreshDefinition(plan, native) };
  let scheduleReads = 0;
  const adapter = {
    read: () => { scheduleReads++; return structuredClone(state); },
    setEnabled: (_identity, enabled) => { events.push(`schedule:${enabled}`); state.enabled = enabled; },
    install: definition => { events.push("schedule:install"); state = { exists: true, owned: true, enabled: true, definition }; },
  };
  let corpusReads = 0;
  const query = async (_account, _database, sql, params = []) => {
    events.push(/\bAS has_documents\b/u.test(sql) ? "corpus:read" : "database");
    if (/AS has_documents/u.test(sql) && ++corpusReads === inventoryFailureOn) throw new Error("fixture inventory read unavailable");
    if (unverifiedWriter && /AS in_flight/u.test(sql)) { events.push("writer-proof:unavailable"); return { results: [] }; }
    if (writerReceipt && /AS in_flight/u.test(sql)) { events.push("writer-proof:malformed"); return { results: [writerReceipt] }; }
    if (writerResults !== null && /AS in_flight/u.test(sql)) { events.push("writer-proof:malformed"); return { results: writerResults }; }
    const statement = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA)/iu.test(sql)) return { results: statement.all(...params) };
    const result = statement.run(...params);
    return { results: [], meta: { changes: Number(result.changes) } };
  };
  let loseOnDeploy = false, rejectAcceptance = false;
  const reports = [];
  const fixtureKey = readFileSync(join(root, ".brain-admin-key"), "utf8");
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    assert.equal(new URL(url).origin, "https://brain.example.invalid", "only synthetic transport is admitted");
    const path = new URL(url).pathname;
    events.push(`request:${path}`);
    if (path === "/health") return response({ ok: true, version: VERSION });
    if (new Headers(init.headers).get("X-Admin-Key") !== fixtureKey) return response({}, 401);
    if (path === "/api/admin/brain/documents") return response(inventory(db.prepare("SELECT COUNT(*) AS n FROM documents").get().n));
    if (path === "/api/admin/brain/freshness") return response({ sources: [] });
    assert.equal(path, "/api/admin/brain/ingest");
    return response({ error: "refused: content carries live credential(s)", labels: ["cloudflare_token_new"],
      detail: "Rotate them, strip them from the source, then re-ingest. Nothing was written." }, 422);
  });
  const upgradeOptions = {
    resolveAccount: async () => ({ id: manifest.infrastructure.cloudflare.account_id }), d1Query: query,
    cf: async () => ({ bookmark: "fixture-before-update" }), saveUpgradeBookmark: createUpgradeBookmarkWriter().saveUpgradeBookmark,
    corpusGuardOptions: { home: root, directory: join(root, "corpus-history"), windowsAcl() {}, macAcl() {} },
    readUpdateBacklog: async () => ({ pending: 0 }), waitForVectorDrainQuiescence: async () => {},
    cmdDeploy: async (_path, options) => { if (options.pauseVectorDrainForUpgrade) beforePause?.(); events.push("deploy"); if (loseOnDeploy) db.exec("DELETE FROM documents"); },
    cmdHealth: async () => { events.push("health"); },
    cmdMigrate: async (path, options) => { const result = await cmdMigrate(path, { ...options, silent: true, d1Query: query, resolveAccount: async () => ({ id: manifest.infrastructure.cloudflare.account_id }) }); afterMigrate?.(); return result; },
    cmdBootstrap: async () => ({ epoch: 1, total: 0, confirmed: 0, remaining: 0, rounds: 1, complete: true, vector_ready: true }),
    reconcileWorkerProviderSecrets: async () => {}, cmdDrain: async () => {},
    cmdTest: async (_path, options) => {
      events.push("acceptance");
      await cmdTest(_path, { ...options, onOwnerAcceptance: summary => {
        reports.push(summary); options.onOwnerAcceptance?.(summary);
      } });
      if (rejectAcceptance) throw new Error("fixture acceptance failed");
    },
  };
  const options = { home: root, discoverInstalledManifest: () => ({ path: manifestPath, source: "remembered" }),
    readUpdateBacklog: async () => ({ pending: 0 }), adoptCloudflareAuthProfile: async () => {},
    withCloudflareControl: async action => action(), cmdVerify: async () => {}, upgradeOptions,
    lifecycleLockOptions: isolatedLifecycleOptions(root, { platform: "win32", machineLockRoot: native.machineLockRoot }),
    dailyRefreshOptions: isolatedUpdateSchedulerOptions(root, { platform: "win32", existingSchedulerOwners: [],
      planDailyRefresh: async () => plan, schedulerAdapter: adapter, schedulerOptions: native, syncSourceExpectations: false }),
    reconcileExistingOwnerAgents: null, writeClaudeWorkspaceGuideAfterUpdate: null,
    installTechnicianSkills: () => [], reportSkillRefreshOk() {}, reportSkillRefreshWarning() {}, reportUpdateFinish() {} };
  const transaction = () => readDailyRefreshUpdateTransaction(plan.identity, { home: root, manifestPath, machineLockRoot: native.machineLockRoot, platform: "win32" });
  const ingest = () => cmdIngest(manifestPath, {
    lifecycleLockOptions: options.lifecycleLockOptions, flags: { from: "quickbooks-desktop" },
    // The public ingest dispatcher and writer gate are real; only the producer
    // is a fixture. It cannot access a desktop application or remote service.
    ingestQuickBooksDesktop: async () => {
      events.push("ingest:reached");
      db.exec("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('upload:after-update','upload','after-update','fixture',1793491200000,'fixture-hash')");
      return { accepted: 1 };
    },
  });
  return { root, db, events, reports, options, schedule: () => ({ ...state, reads: scheduleReads }), run: () => cmdUpdate(manifestPath, options), transaction, ingest,
    lose: () => { loseOnDeploy = true; }, reject: value => { rejectAcceptance = value; },
    populate: () => db.exec("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('upload:one','upload','one','fixture',1793491200000,'fixture-hash')") };
}

test("fresh empty update succeeds, clears its fence, and admits ingest", async t => {
  const f = fixture(t);
  await f.run();
  assert.ok(f.events.includes("acceptance"), "real update reached real data acceptance");
  assert.ok(f.events.includes("schedule:false") && f.schedule().reads >= 2, "scheduler pause and final readback were reached");
  assert.equal(f.schedule().enabled, false, "an empty source plan reconciles to no runnable imports");
  assert.ok(f.events.includes("request:/api/admin/brain/ingest"), "real CLI acceptance also exercised the independent safety tier");
  assert.equal(f.transaction(), null);
  await f.ingest();
  assert.ok(f.events.includes("ingest:reached"), "real ingest lifecycle gate admits new work");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM documents").get().n, 1);
});

test("an empty update with saved optional questions still runs safety and clears recovery", async t => {
  const f = fixture(t, { savedQuestions: ["What do the saved documents say?"] });
  await f.run();
  assert.ok(f.events.includes("request:/api/admin/brain/ingest"), "independent safety decision was reached");
  assert.ok(f.reports.at(-1).results.some(row => row.name === "optional owner-question checks" && row.status === "skip"));
  assert.equal(f.transaction(), null);
  await f.ingest();
});

test("historical ingest proof blocks a corpus already empty before the first patched update", async t => {
  const f = fixture(t);
  f.db.exec("INSERT INTO source_events(source_name,event,at,documents) VALUES('upload','ingest','2026-11-01T00:00:00Z',1)");
  await assert.rejects(f.run(), /previously had documents.*now reports none/iu);
  assert.ok(f.events.includes("corpus:read"), "the historical-loss decision was reached");
  assert.ok(!f.events.includes("deploy"), "known loss stops before deployment");
  const control = fixture(t);
  await control.run();
  assert.ok(control.events.includes("acceptance"), "fresh empty control completes");
});

test("a database-bound positive corpus witness is durable and never replaced with zero", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "corpus-witness-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let current = 1, reads = 0;
  const context = { accountId: "fixture-account", databaseId: "fixture-db", schemaVersion: 4,
    queryDatabase: async () => { reads++; return { results: [{ has_documents: current, had_documents: 0 }] }; } };
  const settings = { directory: join(root, "history"), macAcl() {}, windowsAcl() {} };
  assert.equal(await rememberUpdateCorpus(context, settings), true);
  const file = join(settings.directory, readdirSync(settings.directory)[0]);
  const original = readFileSync(file, "utf8");
  current = 0;
  await assert.rejects(rememberUpdateCorpus(context, settings), /previously had documents/iu);
  assert.equal(readFileSync(file, "utf8"), original, "loss never replaces the positive witness");
  assert.equal(reads, 2, "both corpus decisions read their database");
  assert.equal(await rememberUpdateCorpus({ ...context, databaseId: "other-fixture-db" }, settings), false,
    "another database's healthy empty control is independent");
  writeFileSync(file, "{}\n");
  current = 1;
  await assert.rejects(rememberUpdateCorpus(context, settings), /prior document inventory could not be verified/iu);
  assert.equal(reads, 3, "a corrupt witness stops before a database read could erase its meaning");
});

test("an unreadable corpus receipt fails before mutation and a valid empty control works", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "corpus-unreadable-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let reads = 0;
  const context = { accountId: "fixture-account", databaseId: "fixture-db", schemaVersion: 4,
    queryDatabase: async () => { reads++; return { results: [] }; } };
  const settings = { directory: join(root, "history"), macAcl() {}, windowsAcl() {} };
  await assert.rejects(rememberUpdateCorpus(context, settings), /document inventory.*could not be read/iu);
  assert.equal(reads, 1, "the unreadable-inventory decision was reached");
  assert.equal(await rememberUpdateCorpus({ ...context, queryDatabase: async () => ({ results: [{ has_documents: 0, had_documents: 0 }] }) }, settings), false);
});

test("a populated corpus proves presence without scanning retained ingest history", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "corpus-presence-")));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  let historyReads = 0, historyMustStayUnread = true;
  db.function("history_probe", () => {
    historyReads++;
    if (historyMustStayUnread) throw new Error("history scan was unnecessary for known present documents");
    return "ingest";
  });
  db.exec("CREATE TABLE documents(id INTEGER); INSERT INTO documents VALUES(1); CREATE VIEW source_events AS SELECT history_probe() AS event, 1 AS documents");
  const context = { accountId: "fixture-account", databaseId: "fixture-db", schemaVersion: 4,
    queryDatabase: async (_account, _database, sql) => ({ results: db.prepare(sql).all() }) };
  const settings = { directory: join(root, "history"), macAcl() {}, windowsAcl() {} };
  assert.equal(await rememberUpdateCorpus(context, settings), true);
  assert.equal(historyReads, 0, "the present-document decision must not scan history");
  historyMustStayUnread = false;
  db.exec("DELETE FROM documents");
  await assert.rejects(rememberUpdateCorpus({ ...context, databaseId: "other-fixture-db" }, settings), /previously had documents/iu);
  assert.ok(historyReads > 0, "empty control still reaches retained ingest-history evidence");
});

test("an object shaped like inventory rows cannot certify an empty corpus", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "corpus-row-shape-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let reads = 0;
  const row = { has_documents: 0, had_documents: 0 };
  const context = { accountId: "fixture-account", databaseId: "fixture-db", schemaVersion: 4,
    queryDatabase: async () => { reads++; return { results: { 0: row, length: 1 } }; } };
  const settings = { directory: join(root, "history"), macAcl() {}, windowsAcl() {} };
  await assert.rejects(rememberUpdateCorpus(context, settings), /document inventory.*could not be read/iu);
  assert.equal(reads, 1, "the malformed inventory decision was reached");
  assert.equal(await rememberUpdateCorpus({ ...context, queryDatabase: async () => ({ results: [row] }) }, settings), false);
});

test("empty acceptance gives the owner a concrete next step", async () => {
  const { suite } = acceptance(inventory(0));
  await suite.tierData();
  const rows = ownerAcceptanceRows(suite.summary());
  assert.ok(rows.some(row => /no documents.*yet|no records.*yet/iu.test(row)), "owner sees the empty state");
  assert.ok(rows.some(row => /load|add/iu.test(row)), "owner sees how to start");
  assert.ok(!rows.some(row => /saved records needs attention/iu.test(row)), "empty state does not masquerade as a broken inventory");
});

test("populated update losing all documents fails and retry preserves that evidence", async t => {
  const f = fixture(t); f.populate();
  await f.run();
  assert.equal(f.transaction(), null, "populated green control completes");
  f.lose();
  const previousReads = f.events.filter(value => value === "corpus:read").length;
  const accepted = f.reports.length;
  await assert.rejects(f.run(), /acceptance|documents|corpus/iu);
  assert.ok(f.events.filter(value => value === "corpus:read").length > previousReads, "loss reached the durable corpus decision");
  assert.equal(f.reports.length, accepted, "data loss stops before advisory answer acceptance");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM documents").get().n, 0);
  assert.ok(f.transaction(), "failed update retains the recovery transaction");
  await assert.rejects(f.ingest(), error => error.code === "brain_lifecycle_recovery_required");
  const corpusReads = f.events.filter(value => value === "corpus:read").length;
  await assert.rejects(f.run(), /documents|corpus|acceptance/iu);
  assert.equal(f.events.filter(value => value === "corpus:read").length, corpusReads + 1, "retry reached the corpus-preservation decision");
  assert.ok(f.transaction(), "retry cannot rebaseline known document loss as a new empty install");
});

test("a failed acceptance on an empty update completes local recovery, then a healthy retry admits ingest", async t => {
  const f = fixture(t); f.reject(true);
  const completed = [];
  f.options.reportUpdateCompletion = value => completed.push(value);
  await f.run();
  assert.equal(completed[0].updateComplete, true);
  assert.match(completed[0].message, /^Done\./u);
  assert.doesNotMatch(completed[0].message, /passed its checks/u);
  assert.ok(f.events.includes("acceptance"), "failed attempt reached the acceptance decision");
  assert.equal(f.transaction(), null, `a non-corpus acceptance failure cannot abandon the local completion (${PREVIOUS_VERSION})`);
  f.reject(false);
  await f.run();
  assert.equal(f.transaction(), null);
  await f.ingest();
  assert.ok(f.events.includes("ingest:reached"), "recovered control admits ingest");
});

test("an empty legacy backend is not certified by the D1 empty-install exception", async () => {
  const { suite, calls } = acceptance(inventory(0, { backend: "supabase" }), {
    manifest: { infrastructure: { cloudflare: { storage: "supabase" } } },
  });
  await suite.tierData();
  assert.ok(calls.includes("/api/admin/brain/documents"), "the backend and corpus decision was reached");
  assert.equal(suite.results.find(row => row.name === "storage backend matches manifest").status, "pass");
  assert.equal(suite.results.find(row => row.name === "corpus is not empty").status, "fail");
  assert.equal(suite.summary().passed, false, "D1 history is not authority for legacy corpus emptiness");
  const control = acceptance(inventory(0));
  await control.suite.tierData();
  assert.equal(control.suite.summary().passed, true, "the supported D1 empty control remains healthy");
});

test("a first document accepted at cutover cannot disappear as a healthy empty install", async t => {
  for (const lost of [false, true]) await t.test(lost ? "lost during migration" : "retained green control", async t => {
    const f = fixture(t, {
      beforePause: () => { f.populate(); f.events.push("first-document:accepted"); },
      afterMigrate: () => { if (lost) f.db.exec("DELETE FROM documents"); },
    });
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM documents").get().n, 0, "the update starts empty");
    if (lost) {
      await assert.rejects(f.run(), /acceptance|documents|corpus/iu);
      assert.ok(f.transaction(), "unexpected loss retains the recovery transaction");
      assert.equal(f.reports.length, 0, "the durable loss guard stops before advisory answer acceptance");
    } else {
      await f.run();
      assert.equal(f.transaction(), null);
      assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM documents").get().n, 1);
    }
    assert.ok(f.events.includes("first-document:accepted"), "the concurrent accepted write was reached");
    assert.equal(f.events.includes("acceptance"), !lost, "only preserved data can reach advisory answer acceptance");
    assert.ok(f.events.filter(value => value === "corpus:read").length >= 3, "both inventory boundaries and the durable loss decision were reached");
    assert.ok(f.events.indexOf("first-document:accepted") > f.events.indexOf("corpus:read"), "the fixture actually starts with an empty preflight inventory");
  });
});

test("empty update with unverified writers retains recovery instead of certifying emptiness", async t => {
  const f = fixture(t, { unverifiedWriter: true });
  f.options.updateProgressOptions = {home: f.root, platform: process.platform, windowsAcl() {}, macAcl() {}};
  let migrations = 0;
  const migrate = f.options.upgradeOptions.cmdMigrate;
  f.options.upgradeOptions.cmdMigrate = (...args) => {migrations++; return migrate(...args);};
  await assert.rejects(f.run(), /acceptance|documents|corpus/iu);
  assert.ok(f.events.includes("writer-proof:unavailable") && f.events.includes("corpus:read"), "the writer and corpus safety decisions were reached");
  assert.equal(migrations, 0, "unverified emptiness cannot publish a migrated/active recovery checkpoint");
  assert.equal(f.events.includes("acceptance"), false, "unverified writers stop before advisory answer acceptance");
  assert.ok(f.transaction(), "unknown writer state cannot clear recovery for an empty inventory");
  assert.equal(f.reports.length, 0, "unverified emptiness cannot reach advisory answer acceptance");
  const reads = f.events.filter(event => event === "writer-proof:unavailable").length;
  await assert.rejects(f.run(), /acceptance|documents|corpus/iu);
  assert.ok(f.events.filter(event => event === "writer-proof:unavailable").length > reads, "retry reaches the writer decision again");
  assert.ok(f.transaction(), "retry cannot certify the unproven empty boundary");
  assert.equal(migrations, 0);
  assert.equal(f.events.includes("acceptance"), false);
  const control = fixture(t);
  control.options.updateProgressOptions = {home: control.root, platform: process.platform, windowsAcl() {}, macAcl() {}};
  await control.run();
  assert.equal(control.transaction(), null, "verified empty control still completes");
  const deployments = control.events.filter(event => event === "deploy").length;
  await control.run();
  assert.equal(control.events.filter(event => event === "deploy").length, deployments, "a proven empty checkpoint still resumes without redeployment");
  assert.equal(control.transaction(), null);
});

test("HTML acceptance retains an unverified empty inventory as failure", async () => {
  let reads = 0, safety = 0;
  const key = ["fixture", "admin", "label", "offline", "only"].join("-");
  const data = await collectReportData({ base: "https://brain.example.invalid", adminKey: key,
    emptyCorpusVerified: false, fetchImpl: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === "/health") return response({ ok: true, version: VERSION });
      if (new Headers(init.headers).get("X-Admin-Key") !== key) return response({}, 401);
      if (path === "/api/admin/brain/documents") { reads++; return response(inventory(0)); }
      if (path === "/api/admin/brain/freshness") return response({ sources: [] });
      if (path === "/api/admin/brain/ingest") {
        safety++;
        return response({ error: "refused: content carries live credential(s)", labels: ["cloudflare_token_new"],
          detail: "Rotate them, strip them from the source, then re-ingest. Nothing was written." }, 422);
      }
      return response({}, 404);
    } });
  assert.ok(reads > 0 && safety > 0, "data and independent safety decisions were reached");
  assert.equal(data.acceptance.passed, false);
  assert.equal(data.acceptance.results.find(row => row.name === "corpus is not empty").status, "fail");
});

test("malformed writer receipts do not certify an empty corpus", async t => {
  for (const [label, writerReceipt, writerResults] of [
    ["missing fields", {}],
    ["null count", { owner: null, expires_at: null, in_flight: null }],
    ["empty count", { owner: null, expires_at: null, in_flight: "" }],
    ["non-array rows", null, { 0: { owner: null, expires_at: null, in_flight: 0 }, length: 1 }],
  ]) await t.test(label, async t => {
    const f = fixture(t, { writerReceipt, writerResults });
    await assert.rejects(f.run(), /acceptance|documents|corpus/iu);
    assert.ok(f.events.filter(event => event === "writer-proof:malformed").length >= 2, "both apparent quiet readings reached the malformed-proof decision");
    assert.ok(f.events.includes("corpus:read"), "the durable empty-corpus guard was reached");
    assert.equal(f.events.includes("acceptance"), false, "malformed writer proof stops before advisory answer acceptance");
    assert.ok(f.transaction());
  });
});

test("a failed post-pause inventory read reports its real pause and retains recovery", async t => {
  let migrationReached = false, failure;
  const f = fixture(t, { inventoryFailureOn: 2, afterMigrate: () => { migrationReached = true; } });
  await assert.rejects(f.run(), error => { failure = error; return /paused document inventory verification/iu.test(error.message); });
  assert.equal(f.events.filter(event => event === "corpus:read").length, 2, "the guarded post-pause inventory read was reached");
  assert.ok(f.events.includes("deploy"));
  assert.equal(migrationReached, false, "failed inventory proof stops before schema changes");
  assert.match(failure.message, /The Worker remains paused/u);
  assert.doesNotMatch(failure.message, /Nothing was changed by this update|No deployment or migration was started/u);
  assert.ok(f.transaction());
});
