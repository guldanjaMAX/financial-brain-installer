import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

test("cloud gate closure is available to update and rollback", async () => {
  const gate = await import("../operations/cloud-commit-gate.mjs");
  assert.equal(typeof gate.closeCloudCommitGate, "function");
  assert.equal(typeof gate.resumeCloudCommitGate, "function");
});

test("the pinned lifecycle already supports probe-aware quiet readings", () => {
  const source = readFileSync(new URL("../brain.mjs", import.meta.url), "utf8");
  assert.match(source, /quietReadings >= 2/u);
  assert.match(source, /probe: leaseAware \? async/u);
});

import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { cmdRollback } from "../brain.mjs";

const START = Date.parse("2026-12-02T08:00:00.000Z");
function gateFixture() {
  const db = new DatabaseSync(":memory:");
  let clock = START;
  db.function("unixepoch", _precision => clock / 1000);
  db.exec("CREATE TABLE write_barrier(id INTEGER PRIMARY KEY,state TEXT,epoch INTEGER,reason TEXT,changed_at TEXT)");
  db.exec("INSERT INTO write_barrier VALUES(1,'open',7,'install','2026-12-02T08:00:00Z')");
  const queries = [];
  const context = { accountId: "fixture-account", databaseId: "fixture-database", schemaVersion: 73,
    queryDatabase: async (_account, _database, sql, params = []) => {
      queries.push({ sql, params });
      return { results: db.prepare(sql).all(...params) };
    } };
  return { db, queries, context, get clock() { return clock; },
    advance(ms) { clock += ms; }, row() { return db.prepare("SELECT state,epoch,reason FROM write_barrier").get(); } };
}

async function rollbackFixture({ schema = 73, assertGate = true, microsoft = false } = {}) {
  const f = gateFixture(); const events = []; let restores = 0;
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "cloud-gate-lifecycle-")));
  const keyPath = join(home, "admin-key.fixture");
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ client: { slug: "fixture" },
    brain: { worker_name: "fixture-brain", version: "0.4.36" },
    infrastructure: { cloudflare: { account_id: "fixture-account", d1_database_id: "fixture-database", storage: "d1", vectorize_index: "fixture-index" } },
    operations: { admin_key_secret: keyPath, [microsoft ? "cloud_microsoft_enabled" : "cloud_google_enabled"]: true },
  }));
  const options = { confirmed: true, lifecycleLockHeld: true,
    resolveAccount: async () => ({ id: "fixture-account" }),
    dailyRefreshOptions: { platform: "linux", legacySchedulerOptions: { launchctl() { throw new Error("unexpected host service"); } } },
    cmdDeploy: async () => { events.push("deploy-paused"); },
    cmdHealth: async () => { events.push("health-paused"); },
    now: () => f.clock,
    waitForVectorDrainQuiescence: async ms => { events.push("wait"); f.advance(ms); },
    cf: async path => {
      if (path.endsWith("/fixture-index/info")) return { vectorCount: 0, processedUpToMutation: null };
      events.push("restore"); restores++;
      if (assertGate) assert.equal(f.row().state, "paused", "real restore dispatch reached with cloud gate closed");
      // Simulate a schema-73 bookmark restoring an earlier OPEN epoch. The
      // generation must stay paused and post-restore closure must exceed 7.
      f.db.exec("UPDATE write_barrier SET state='open',epoch=7,reason='install'");
      return {};
    },
    d1Query: async (...args) => {
      const sql = args[2];
      if (sql.includes("write_barrier")) { events.push("cloud-gate"); return f.context.queryDatabase(...args); }
      if (/SELECT schema_version, vector_drain_lease_owner/u.test(sql)) {
        events.push("writer-proof");
        return { results: [{ schema_version: schema, owner: null, expires_at: null, in_flight: 0,
          pending: 0, ambiguous: 0, bootstrap_pending: 0, projection_status: "verified", mutation_id: null, submitted_at: null }] };
      }
      if (/SELECT schema_version FROM install_state/u.test(sql)) return { results: [{ schema_version: schema }] };
      if (/SELECT vector_projection_status/u.test(sql)) return { results: [{ status: "verified", lease_owner: null,
        lease_expires_at: null, mutation_id: null, mutation_submitted_at: null, cursor: null,
        high_water: null, chunk_high_water: null, submitted_rows: 0, bootstrap_protocol: null,
        bootstrap_base_count: 0, bootstrap_batch_count: 0, tagged_rows: 0 }] };
      return { results: [], meta: { changes: 1 } };
    },
  };
  return { ...f, f, options, events, manifestPath, get restores() { return restores; } };
}

test("real rollback closes the cloud gate before restore and fences restored epochs", async () => {
  const f = await rollbackFixture();
  try {
    const result = await cmdRollback(f.manifestPath, "fixture-bookmark", f.options);
    assert.equal(f.restores, 1); assert.equal(result.restored, true);
    assert.equal(f.f.row().state, "paused"); assert.ok(f.f.row().epoch > 8);
    assert.ok(f.f.clock - START >= 20 * 60_000, "cloud writers receive a separate full expiry grace");
    assert.ok(f.events.indexOf("cloud-gate") < f.events.indexOf("restore"));
  } finally { f.db.close(); }
});

test("legacy rollback reaches restore without inventing a cloud schema", async () => {
  const f = await rollbackFixture({ schema: 72, assertGate: false });
  try {
    assert.equal((await cmdRollback(f.manifestPath, "fixture-bookmark", f.options)).restored, true);
    assert.equal(f.restores, 1); assert.equal(f.events.filter(x => x === "writer-proof").length, 2);
    assert.equal(f.events.includes("cloud-gate"), false);
  } finally { f.db.close(); }
});

test("an unreadable cloud gate cannot be forgotten on a later quiet probe", async () => {
  const f = await rollbackFixture(); const query = f.options.d1Query; let gateDecisions = 0;
  f.options.d1Query = async (...args) => {
    if (args[2].includes("write_barrier")) { gateDecisions++; throw new Error("fixture gate unavailable"); }
    return query(...args);
  };
  try {
    await assert.rejects(cmdRollback(f.manifestPath, "fixture-bookmark", f.options));
    assert.ok(gateDecisions > 0, "cloud close decision reached");
    assert.equal(f.restores, 0, "failed cloud proof cannot authorize time travel");
  } finally { f.db.close(); }
});

import { closeCloudCommitGate, resumeCloudCommitGate, requireCloudCommitExpiry } from "../operations/cloud-commit-gate.mjs";
import { readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { cmdUpgrade, commitManifestVersion } from "../brain.mjs";

for (const reason of ["update", "rollback"]) test(`${reason}: SQL closes and reads back a fresh epoch`, async () => {
  const f = gateFixture();
  try {
    const pause = await closeCloudCommitGate(f.context, { reason });
    assert.equal(f.queries.length, 2); assert.equal(pause.epoch, 8);
    assert.equal(pause.closedAtMs, START); assert.equal(f.row().state, "paused");
    if (reason === "update") {
      await resumeCloudCommitGate(f.context, pause);
      assert.equal(f.row().state, "open"); assert.equal(f.row().epoch, 9);
    } else await assert.rejects(resumeCloudCommitGate(f.context, pause));
  } finally { f.db.close(); }
});

test("another pause wins over a stale update resume", async () => {
  const f = gateFixture();
  try {
    const old = await closeCloudCommitGate(f.context, { reason: "update" });
    const current = await closeCloudCommitGate(f.context, { reason: "rollback" });
    const before = f.row();
    await assert.rejects(resumeCloudCommitGate(f.context, old));
    assert.deepEqual(f.row(), before); assert.equal(before.epoch, current.epoch);
    assert.ok(f.queries.length >= 5, "nonempty conditional resume executed");
  } finally { f.db.close(); }
});

test("restore floor cannot recycle an earlier saved writer epoch", async () => {
  const f = gateFixture();
  try {
    const pause = await closeCloudCommitGate(f.context, { reason: "rollback", epochFloor: 90 });
    assert.equal(pause.epoch, 91); assert.equal(f.row().state, "paused");
  } finally { f.db.close(); }
});

for (const bad of ["missing", "ambiguous", "changed"]) test(`bad gate readback (${bad}) stops the boundary`, async () => {
  const f = gateFixture(); const query = f.context.queryDatabase;
  f.context.queryDatabase = async (...args) => {
    const result = await query(...args);
    if (args[2].startsWith("SELECT")) {
      if (bad === "missing") result.results = [];
      if (bad === "ambiguous") result.results.push(result.results[0]);
      if (bad === "changed") result.results[0].epoch++;
    }
    return result;
  };
  try {
    await assert.rejects(closeCloudCommitGate(f.context, { reason: "update" }));
    assert.equal(f.queries.length, 2); assert.equal(f.row().state, "paused");
  } finally { f.db.close(); }
});

test("a lost close reply leaves the actual SQL gate paused", async () => {
  const f = gateFixture(); const query = f.context.queryDatabase;
  f.context.queryDatabase = async (...args) => { await query(...args); throw new Error("fixture reply lost"); };
  try {
    await assert.rejects(closeCloudCommitGate(f.context, { reason: "update" }));
    assert.equal(f.queries.length, 1); assert.equal(f.row().state, "paused");
  } finally { f.db.close(); }
});

test("database time, rather than a resolved wait callback, proves expiry", async () => {
  const f = gateFixture(); let waits = 0;
  try {
    const pause = await closeCloudCommitGate(f.context, { reason: "rollback" });
    await assert.rejects(requireCloudCommitExpiry(f.context, pause, { minimumMs: 1_200_000, wait: async () => { waits++; } }));
    assert.equal(waits, 1); assert.equal(f.row().state, "paused");
    await requireCloudCommitExpiry(f.context, pause, { minimumMs: 1_200_000, wait: async ms => { waits++; f.advance(ms); } });
    assert.equal(waits, 2); assert.equal(f.clock - START, 1_200_000);
  } finally { f.db.close(); }
});

test("rollback cannot restore after a short cloud-expiry wait", async () => {
  const f = await rollbackFixture(); let waits = 0;
  f.options.waitForVectorDrainQuiescence = async ms => { waits++; if (ms < 1_000_000) f.f.advance(ms); };
  try {
    await assert.rejects(cmdRollback(f.manifestPath, "fixture-bookmark", f.options));
    assert.ok(waits >= 2); assert.ok(f.f.queries.length >= 4);
    assert.equal(f.restores, 0); assert.equal(f.f.row().state, "paused");
  } finally { f.db.close(); }
});

function candidateMigrations() {
  const folder = new URL("../migrations/d1/", import.meta.url);
  const result = readdirSync(folder).filter(name => /^\d{4}_.+\.sql$/u.test(name)).sort().map(name => ({
    name, version: Number.parseInt(name, 10), checksum: createHash("sha256").update(readFileSync(new URL(name, folder))).digest("hex"),
  }));
  // The prerequisite owns the real append-only DDL. This injected sealed
  // inventory exercises lifecycle ordering without changing shipped SQL.
  if (!result.some(row => row.version === 73)) result.push({ version: 73,
    name: "0073_commit_boundary.sql", checksum: createHash("sha256").update("synthetic boundary schema").digest("hex") });
  return result;
}

async function updateFixture({ priorSchema = 73, failure = null } = {}) {
  const f = await rollbackFixture(); const events = [];
  const manifest = JSON.parse(readFileSync(f.manifestPath));
  manifest.brain.domain = "fixture.invalid";
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
  const baseQuery = f.f.context.queryDatabase;
  let migrations = 0;
  const options = {
    loadMigrations: candidateMigrations,
    answerSetupNeedsRecovery: () => false,
    resolveAccount: async () => ({ id: "fixture-account" }),
    cf: async () => ({ bookmark: "fixture-bookmark" }),
    saveUpgradeBookmark: () => "fixture-bookmark-receipt",
    corpusGuardOptions: { directory: join(dirname(f.manifestPath), "corpus-history"), windowsAcl() {}, macAcl() {} },
    readUpdateBacklog: async () => ({ pending: 0 }),
    waitForVectorDrainQuiescence: async ms => { f.f.advance(ms); events.push("vector-wait"); },
    d1Query: async (_account, _database, sql, params = []) => {
      if (/AS has_documents/u.test(sql)) { events.push("corpus-read"); return { results: [{ has_documents: 0, had_documents: 0 }] }; }
      if (sql.includes("write_barrier")) { events.push(sql.startsWith("UPDATE") ? (sql.includes("state = 'open'") ? "gate-open" : "gate-close") : "gate-read");
        return baseQuery(_account, _database, sql, params); }
      if (sql.includes("sqlite_master")) return { results: [{ name: "install_state" }] };
      if (/SELECT \* FROM install_state/u.test(sql)) return { results: [{ client_slug: "fixture", product_version: version, schema_version: priorSchema }] };
      if (sql.includes("schema_migrations")) return { results: [] };
      if (/SELECT vector_drain_lease_owner/u.test(sql)) return { results: [{ owner: null, expires_at: null, in_flight: 0 }] };
      if (/SELECT product_version FROM install_state/u.test(sql)) return { results: [{ product_version: version }] };
      if (/INSERT INTO upgrade_runs/u.test(sql)) events.push(`history-${params[4]}`);
      return { results: [] };
    },
    cmdMigrate: async () => { events.push("migrate"); migrations++; if (priorSchema >= 73) assert.equal(f.f.row().state, "paused"); if (failure === "migration") throw new Error("fixture migration failure"); },
    cmdDeploy: async (_path, options) => { events.push(options.pauseVectorDrainForUpgrade ? "deploy-paused" : "deploy-active"); },
    cmdHealth: async (_path, options) => { events.push(options.expectDrainMode === "paused-for-upgrade" ? "health-paused" : "health-active"); },
    cmdBootstrap: async () => ({ epoch: 1, total: 0, confirmed: 0, remaining: 0, rounds: 1, complete: true, vector_ready: true }),
    cmdDrain: async () => {}, reconcileWorkerProviderSecrets: async () => {},
    cmdTest: async () => { events.push("acceptance"); assert.equal(f.f.row().state, "paused"); if (failure === "acceptance") throw new Error("fixture acceptance failure"); },
    commitManifestVersion,
  };
  return { ...f, events, options, get migrations() { return migrations; } };
}

for (const priorSchema of [72, 73]) test(`real update closes schema ${priorSchema} at the right boundary and resumes after acceptance`, async () => {
  const f = await updateFixture({ priorSchema });
  try {
    await cmdUpgrade(f.manifestPath, f.options);
    assert.equal(f.migrations, 1); assert.equal(f.f.row().state, "open");
    const close = f.events.indexOf("gate-close");
    assert.ok(close >= 0);
    assert.ok(priorSchema === 73 ? close < f.events.indexOf("deploy-paused") : close > f.events.indexOf("migrate"));
    assert.ok(f.events.indexOf("gate-open") > f.events.indexOf("history-verified"));
    assert.ok(f.events.indexOf("gate-open") > f.events.indexOf("acceptance"));
    assert.ok(f.events.includes("vector-wait"));
  } finally { f.db.close(); }
});

for (const failure of ["migration", "acceptance"]) test(`failed update ${failure} preserves a closed cloud gate`, async () => {
  const f = await updateFixture({ failure });
  try {
    await assert.rejects(cmdUpgrade(f.manifestPath, f.options));
    assert.equal(f.migrations, 1); assert.equal(f.f.row().state, "paused");
    assert.equal(f.events.includes("gate-open"), false);
    assert.ok(f.events.includes(failure === "migration" ? "migrate" : "acceptance"));
  } finally { f.db.close(); }
});

for (const unconfirmed of [true, false]) test(`a paused cloud gate is ${unconfirmed ? "kept off the screen after an unconfirmed change" : "named once after a failed change"}`, async t => {
  const printed = [];
  for (const name of ["log", "warn", "error"]) t.mock.method(console, name, (...args) => printed.push(args.join(" ")));
  const f = await updateFixture();
  f.options.cmdMigrate = async () => {
    throw Object.assign(new Error("fixture migration failure"), unconfirmed ? { supportCode: "MIGRATION_STILL_APPLYING" } : {});
  };
  try {
    await assert.rejects(cmdUpgrade(f.manifestPath, f.options), error => {
      assert.equal(/Cloud sync may remain paused until this update is finished/u.test(error.message), unconfirmed);
      return true;
    });
    assert.equal(f.f.row().state, "paused");
    assert.equal(/Cloud sync may remain paused until the update finishes/u.test(printed.join("\n")), !unconfirmed);
    assert.doesNotMatch(printed.join("\n"), /Run the verified update again/u);
  } finally { f.db.close(); }
});

test("unconfigured rollback has identical output and operations before and after cloud schema", async t => {
  const lines = [];
  t.mock.method(console, "log", (...args) => lines.push(args.join(" ")));
  async function run(schema) {
    const f = await rollbackFixture({ schema, assertGate: false });
    try {
      const manifest = JSON.parse(readFileSync(f.manifestPath));
      delete manifest.operations.cloud_google_enabled;
      writeFileSync(f.manifestPath, JSON.stringify(manifest));
      const result = await cmdRollback(f.manifestPath, "fixture-bookmark", f.options);
      assert.equal(result.restored, true);
      return { output: lines.splice(0), operations: f.events };
    } finally { f.db.close(); }
  }
  const base = await run(72);
  assert.ok(base.operations.includes("restore"));
  assert.deepEqual(await run(75), base);
});

test("Microsoft-only rollback closes the shared cloud epoch before restore", async () => {
  const f=await rollbackFixture({microsoft:true});
  try {
    const result=await cmdRollback(f.manifestPath,"fixture-bookmark",f.options);
    assert.equal(result.restored,true);assert.equal(f.restores,1);
    assert.ok(f.events.indexOf("cloud-gate")<f.events.indexOf("restore"));
    assert.equal(f.f.row().state,"paused");assert.ok(f.f.clock-START>=20*60_000);
  } finally {f.db.close();}
});
