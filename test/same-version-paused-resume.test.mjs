import { isolateUpdateSchedulers, isolatedLifecycleOptions, isolatedUpdateSchedulerOptions } from "./fixtures/isolated-update-schedulers.mjs";
/**
 * A Worker paused on the SAME version the manifest records is a resumable
 * paused generation, not a foreign one.
 *
 * Two ordinary paths leave that state: `brain rollback --yes` redeploys this
 * CLI's Worker paused and tells the owner to run `brain update`, and any
 * same-version `brain update` that stops inside its pause window leaves the
 * Worker paused on the version the manifest already records. Both must resume
 * through `brain update` and `brain doctor --repair --yes`.
 *
 * Every run below drives the real cmdRollback, cmdUpdate, cmdUpgrade,
 * cmdMigrate, cmdDoctorRepair and readUpdateBacklog. The backlog and /health
 * reads are answered by the real Worker router over a real sqlite database at
 * the head schema; only the HTTP transport, the Cloudflare control plane, the
 * Worker upload and the provider-side bootstrap are stand-ins, and each of
 * those mutates the same simulated Worker the router reads from.
 */
import { createUpgradeBookmarkWriter } from "./fixtures/upgrade-bookmark-writer.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  cmdDoctorRepair,
  cmdHealth as realCmdHealth,
  cmdMigrate,
  cmdRollback,
  cmdUpdate as cmdUpdateWithNativeSchedulers,
  commitManifestVersion,
  readUpdateBacklog,
  splitStatements,
} from "../brain.mjs";
const cmdUpdate = isolateUpdateSchedulers(cmdUpdateWithNativeSchedulers);
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { activeRuntimeStatePath, readApprovedUpdateOwner } from "../operations/installed-active-runtime.mjs";
import { rememberInstalledManifest } from "../operations/installed-manifest.mjs";
import { installerManifestIdentities } from "../operations/installer-session.mjs";
import { stableEntries } from "../operations/stable-launcher.mjs";
import { deriveUpdateRuntimePayloadSha256 } from "../operations/update-preview.mjs";
import worker from "../worker/src/index.js";
import { drainOutbox } from "../worker/src/lib/store-d1.js";

const PRODUCT_VERSION = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
).version;
const ACCOUNT_ID = "4".repeat(32);
const DATABASE_ID = "44444444-2222-4333-8444-555555555555";
const ADMIN_KEY = "rehearsal-admin-key";
const BOOKMARK = "00000085-00000002-00004e1e-aaaaaaaabbbbccccddddeeeeffff0000";

const migrationDir = fileURLToPath(new URL("../migrations/d1/", import.meta.url));
const migrations = readdirSync(migrationDir)
  .filter((name) => /^\d+_.*\.sql$/u.test(name))
  .sort()
  .map((name) => {
    const sql = readFileSync(join(migrationDir, name), "utf8");
    return {
      version: Number.parseInt(name.split("_")[0], 10),
      name: name.replace(/\.sql$/u, ""),
      sql,
      checksum: createHash("sha256").update(sql).digest("hex").slice(0, 16),
    };
  });
const HEAD_SCHEMA = migrations.at(-1).version;

/** A Brain already on this release: head schema, one chunk, verified projection. */
function currentBrainDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL,
    applied_at TEXT NOT NULL, checksum TEXT NOT NULL)`);
  for (const migration of migrations) {
    for (const statement of splitStatements(migration.sql)) db.exec(statement);
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES (?,?,?,?)")
      .run(migration.version, migration.name, "2026-09-01T00:00:00Z", migration.checksum);
  }
  db.prepare(
    `INSERT INTO install_state
       (id, client_slug, product_version, schema_version, gate_version, installed_at, ring,
        vector_drain_lease_owner, vector_drain_lease_expires_at, vector_projection_status,
        vector_projection_bootstrap_base_count)
     VALUES (1, 'harbor', ?, ?, 4, '2026-09-01T00:00:00Z', 'stable', NULL, NULL, 'verified', 1)`,
  ).run(PRODUCT_VERSION, HEAD_SCHEMA);
  db.prepare(
    `INSERT INTO documents (doc_uid, source, source_id, title, ingested_at, content_hash)
     VALUES ('drive:doc-1', 'drive', 'doc-1', 'Synthetic operating agreement', ?, 'hash:doc-1')`,
  ).run(Date.now());
  db.prepare(
    `INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, vector_id)
     VALUES ('drive:doc-1#0', 'drive:doc-1', 0, 'the owner holds the brain', 'drive', 'drive:doc-1#0')`,
  ).run();
  // Ingest enqueues projection work; this Brain has already drained it.
  db.prepare("DELETE FROM vector_outbox").run();
  return db;
}

function queueVectorWork(db, count) {
  for (let index = 0; index < count; index += 1) {
    db.prepare(
      `INSERT INTO vector_outbox (chunk_uid, op, queued_at, attempts, vector_id, generation)
       VALUES (?, 'upsert', ?, 0, ?, 1)`,
    ).run(`drive:doc-1#q${index}`, 1_750_000_000_000 + index, `drive:doc-1#q${index}`);
  }
}

function manifestFor(version) {
  return {
    manifest_version: 1,
    client: { slug: "harbor", display_name: "Harbor Fixture", primary_contact: "", timezone: "UTC" },
    brain: { version, domain: "harbor-brain.fixture.invalid", worker_name: "harbor-brain" },
    infrastructure: {
      cloudflare: {
        account_id: ACCOUNT_ID,
        storage: "d1",
        d1_database_name: "harbor-brain",
        d1_database_id: DATABASE_ID,
        vectorize_index: "harbor-brain",
        drain_cron: "* * * * *",
      },
    },
    corpora: { upload: { enabled: true } },
  };
}

/** D1 as the Worker sees it, over the same sqlite handle the CLI migrates. */
function workerD1(db) {
  const prepared = (sql, params = []) => ({
    bind: (...next) => prepared(sql, next),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => {
      const result = db.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(result.changes || 0) } };
    },
  });
  return { prepare: (sql) => prepared(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

/**
 * One owner's installation: the database, the live Worker (its drain mode and
 * the provider vector count) and the manifest on disk.
 */
function installation({ manifestVersion = PRODUCT_VERSION, setup = false } = {}) {
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "same-version-paused-")));
  const local = join(sandbox, "Local");
  const manifestRoot = setup ? join(local, "FinancialBrainClient", "0445") : sandbox;
  mkdirSync(manifestRoot, { recursive: true });
  const manifestPath = join(manifestRoot, "brain.manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifestFor(manifestVersion), null, 2)}\n`);
  const db = currentBrainDatabase();
  // The fixture starts after a confirmed provider write, not just equal counts.
  db.prepare("UPDATE install_state SET vector_projection_mutation_id=?, vector_projection_submitted_at=? WHERE id=1")
    .run("fixture-settled-mutation", 1_750_000_000_000);
  const live = { mode: "active", vectors: 1 };
  const events = [];
  const restore = { beforeFirstIngest: false };
  // backlog: update's queue gates; probe: doctor's paused-state /health read.
  const reads = { backlog: 0, probe: 0 };
  const env = () => ({
    STORAGE: "d1",
    ADMIN_KEY,
    DB: workerD1(db),
    ...(live.rollbackFence ? { VECTOR_ROLLBACK_FENCE: "1" } : {}),
    VECTORIZE: live.provider ?? { describe: async () => ({ vectorCount: live.vectors,
      processedUpToMutation: db.prepare("SELECT vector_projection_mutation_id AS id FROM install_state WHERE id=1").get().id }) },
    ...(live.mode === "paused-for-upgrade" ? { VECTOR_DRAIN_MODE: "paused-for-upgrade" } : {}),
  });
  // The transport: every request reaches the real Worker router.
  const http = async (url, init = {}, requestOptions = {}) => {
    const target = new URL(url);
    if (requestOptions?.what === "the update backlog check") reads.backlog += 1;
    if (target.pathname === "/health" && !target.search) reads.probe += 1;
    return worker.fetch(new Request(url, init), env(), { waitUntil() {} });
  };
  const d1Query = async (account, database, sql, params = []) => {
    assert.equal(account, ACCOUNT_ID);
    assert.equal(database, DATABASE_ID);
    const statement = db.prepare(sql);
    // D1 returns the rows of a write's RETURNING clause; the paused exact-count
    // rebase reads its persisted count back through it.
    if (/^\s*(SELECT|PRAGMA|WITH)/iu.test(sql) || /\bRETURNING\b/iu.test(sql)) {
      return { results: statement.all(...params), success: true };
    }
    const result = statement.run(...params);
    return { results: [], success: true, meta: { changes: Number(result.changes || 0) } };
  };
  const cf = async (path) => {
    if (path.endsWith("/info")) {
      events.push("provider-proof");
      return { vectorCount: live.vectors, processedUpToMutation: "fixture-settled-mutation" };
    }
    if (path.endsWith("/time_travel/bookmark")) return { bookmark: BOOKMARK };
    if (path.includes("/time_travel/restore")) {
      events.push("d1-restore");
      if (restore.beforeFirstIngest) {
        // The bookmark predates the first ingest, and supervised recovery
        // rebinds a clean, empty index.
        db.prepare("DELETE FROM chunks").run();
        db.prepare("DELETE FROM documents").run();
        db.prepare("DELETE FROM vector_outbox").run();
        live.vectors = 0;
      }
      return { bookmark: BOOKMARK };
    }
    throw new Error(`unexpected Cloudflare call ${path}`);
  };
  const cmdDeploy = async (_path, options = {}) => {
    // Reviewed sync rollback requires the deployed fence in the actual health reply.
    live.rollbackFence = options.rollbackWriteFence === true;
    live.mode = options.pauseVectorDrainForUpgrade === true ? "paused-for-upgrade" : "active";
    events.push(`deploy:${live.mode}`);
    return { ok: true };
  };
  // The real health check, answered by the real Worker router, so every
  // paused and active gate (exact version, drain mode, projection readiness)
  // is judged by the production code.
  const cmdHealth = async (path, options = {}) => {
    events.push(`health:${options.expectDrainMode || "none"}`);
    return realCmdHealth(path, { ...options, request: http, resolveKey: () => ADMIN_KEY, wait: async () => {} });
  };
  const failures = { bootstrap: false };
  const cmdBootstrap = async () => {
    events.push("bootstrap");
    if (failures.bootstrap) throw new Error("synthetic: the provider stopped answering mid-bootstrap");
    const chunks = db.prepare("SELECT count(*) AS n FROM chunks").get().n;
    db.prepare(
      `UPDATE install_state SET vector_projection_status = 'verified',
         vector_projection_bootstrap_base_count = ?, vector_projection_bootstrap_cursor = NULL
       WHERE id = 1`,
    ).run(chunks);
    live.vectors = chunks;
    return { epoch: 1, total: chunks, confirmed: chunks, remaining: 0, rounds: 1, complete: true, vector_ready: true };
  };
  const bookmarkWriter = createUpgradeBookmarkWriter();
  const upgradeOptions = {
    saveUpgradeBookmark: bookmarkWriter.saveUpgradeBookmark,
    corpusGuardOptions: { directory: join(sandbox, "corpus-history"), windowsAcl() {}, macAcl() {} },
    resolveAccount: async () => ({ id: ACCOUNT_ID, name: "Harbor Fixture" }),
    d1Query,
    cf,
    cmdMigrate: async (path, migrateOptions = {}) => {
      events.push("migrate");
      return cmdMigrate(path, {
        ...migrateOptions,
        silent: true,
        resolveAccount: async () => ({ id: ACCOUNT_ID }),
        d1Query,
      });
    },
    cmdDeploy,
    cmdHealth,
    cmdBootstrap,
    reconcileWorkerProviderSecrets: async () => ({ reconciled: 0 }),
    cmdDrain: async () => { events.push("drain"); return { remaining: 0 }; },
    cmdTest: async () => { events.push("acceptance"); return { ok: true }; },
    commitManifestVersion,
    waitForVectorDrainQuiescence: async () => {},
    readUpdateBacklog,
    updateBacklogOptions: {
      resolveAdminKey: () => ADMIN_KEY,
      http,
      sleep: async () => { throw new Error("a readable receipt must not be retried"); },
    },
  };
  return {
    sandbox, local, manifestPath, db, live, events, reads, failures, restore, http, d1Query, cf, cmdDeploy, cmdHealth,
    workerEnvironment: env,
    bookmarkWriter,
    upgradeOptions,
    manifestVersion: () => JSON.parse(readFileSync(manifestPath, "utf8")).brain.version,
    close() {
      db.close();
      rmSync(sandbox, { recursive: true, force: true });
    },
  };
}

async function quietly(run) {
  const output = [];
  const priorLog = console.log;
  console.log = (...values) => output.push(values.map(String).join(" ").replace(/\x1b\[[0-9;]*m/gu, ""));
  let error = null;
  let result;
  try {
    result = await run();
  } catch (caught) {
    error = caught;
  } finally {
    console.log = priorLog;
  }
  return { error, result, output };
}

async function update(brain) {
  return quietly(() => cmdUpdate(brain.manifestPath, {
    lifecycleLockOptions: { machineLockRoot: join(brain.sandbox, 'machine-locks') },
    discoverInstalledManifest: () => ({ path: brain.manifestPath, source: "remembered" }),
    readUpdateBacklog,
    updateBacklogOptions: brain.upgradeOptions.updateBacklogOptions,
    adoptCloudflareAuthProfile: async () => {},
    withCloudflareControl: async (action) => action(),
    cmdVerify: async () => {},
    upgradeOptions: brain.upgradeOptions,
    reconcileExistingOwnerAgents: null,
    writeClaudeWorkspaceGuideAfterUpdate: null,
    claudeSkillOptions: { home: brain.sandbox },
  }));
}

async function rollback(brain) {
  return quietly(() => cmdRollback(brain.manifestPath, BOOKMARK, {
    confirmed: true,
    lifecycleLockOptions: { machineLockRoot: join(brain.sandbox, 'machine-locks') },
    resolveAccount: brain.upgradeOptions.resolveAccount,
    cf: brain.cf,
    d1Query: brain.d1Query,
    cmdDeploy: brain.cmdDeploy,
    cmdHealth: brain.cmdHealth,
    waitForVectorDrainQuiescence: async () => {},
  }));
}

function projectionStatus(brain) {
  return brain.db.prepare("SELECT vector_projection_status AS status FROM install_state WHERE id = 1").get().status;
}


function upgradeStages(brain) {
  return brain.events.filter((event) => /^deploy:|^bootstrap$|^migrate$/u.test(event));
}

async function stagedSetupDispatcher(brain) {
  const manifestRoot = dirname(brain.manifestPath);
  const baseRoot = join(manifestRoot, "package");
  const runtime = join(brain.local, `FinancialBrain-v${PRODUCT_VERSION}`, "node_modules", "brain-installer");
  const source = fileURLToPath(new URL("../", import.meta.url));
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  for (const item of [...new Set(["package.json", ...pkg.files])]) {
    if (existsSync(join(source, item))) cpSync(join(source, item), join(runtime, item), { recursive: true });
  }
  const baseFiles = ["package.json", ...Object.values(stableEntries)];
  for (const name of baseFiles) {
    const target = join(baseRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(source, name), target);
  }
  const base = {
    layout: "setup", runDirectory: "0445", version: PRODUCT_VERSION,
    runtimeSha256: deriveUpdateRuntimePayloadSha256(baseFiles.map(path => {
      const bytes = readFileSync(join(baseRoot, path));
      return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    })),
  };
  const { brain: identity, client, infrastructure } = manifestFor(PRODUCT_VERSION);
  const accountId = infrastructure.cloudflare.account_id;
  const { manifestIdentity } = installerManifestIdentities({
    accountId, hostname: identity.domain, worker: identity.worker_name, database: DATABASE_ID, slug: client.slug,
  });
  writeFileSync(join(manifestRoot, "SETUP-OWNED.txt"), `Financial Brain Setup ${PRODUCT_VERSION}`);
  writeFileSync(join(manifestRoot, "CREATE-STARTED.json"), JSON.stringify({ schema: 2, identity: { accountId, manifestIdentity } }));
  const options = { platform: "win32", environment: { LOCALAPPDATA: brain.local }, manifestPath: brain.manifestPath };
  rememberInstalledManifest(brain.manifestPath, options);
  writeFileSync(activeRuntimeStatePath(options), JSON.stringify({
    schemaVersion: 1, owner: readApprovedUpdateOwner(options).identity, base, active: base,
    pending: { phase: "applying", target: { release: PRODUCT_VERSION, eligibility: { windows_setup_update_contract: 1 } } },
  }));
  const cli = await import(pathToFileURL(join(runtime, "brain.mjs")).href);
  return (argv, options) => {
    const boundaryCommand = cli.classifyCliCredentialBoundary("update", argv);
    assert.equal(boundaryCommand, "update");
    return cli.dispatchUpdateCli(argv, { ...options, boundaryCommand });
  };
}

test("Windows Setup allows a fresh active queue six minutes to finish before applying the update", async (t) => {
  const brain = installation({ setup: true });
  t.after(() => brain.close());
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = brain.local;
  t.after(() => {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
  });
  const dispatch = await stagedSetupDispatcher(brain);
  const db = brain.db;
  const outbox = () => db.prepare("SELECT chunk_uid, op FROM vector_outbox ORDER BY chunk_uid").all();
  const chunks = () => db.prepare("SELECT chunk_uid FROM chunks ORDER BY chunk_uid").all();
  const sample = () => db.prepare("SELECT vector_projection_bootstrap_protocol AS protocol FROM install_state WHERE id=1").get();
  assert.equal(sample().protocol, null, "fresh install_state has no bootstrap-v2 receipt");

  const visible = new Map([["drive:doc-1#0", { id: "drive:doc-1#0" }], ["drive:doc-1#gone", { id: "drive:doc-1#gone" }]]);
  let providerMutation = "fixture-settled-mutation";
  let sequence = 0;
  const accept = () => ({ mutationId: providerMutation = `fixture-mutation-${++sequence}` });
  brain.live.provider = {
    describe: async () => ({ vectorCount: visible.size, processedUpToMutation: providerMutation }),
    getByIds: async ids => ids.map(id => visible.get(id)).filter(Boolean),
    upsert: async vectors => { for (const vector of vectors) visible.set(vector.id, vector); return accept(); },
    deleteByIds: async ids => { for (const id of ids) visible.delete(id); return accept(); },
  };
  const addChunk = db.prepare("INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, vector_id) VALUES (?, 'drive:doc-1', ?, 'fixture', 'drive', ?)");
  const queue = db.prepare("INSERT INTO vector_outbox (chunk_uid, op, queued_at, vector_id) VALUES (?, ?, ?, ?)");
  const now = 1_750_000_000_000;
  for (const index of [1, 2]) {
    const id = `drive:doc-1#q${index - 1}`;
    addChunk.run(id, index, id);
    queue.run(id, "upsert", now, id);
  }
  queue.run("drive:doc-1#gone", "delete", now, "drive:doc-1#gone");
  const original = outbox();
  const originalChunks = chunks();
  assert.equal(original.length, 3);
  let elapsed = 0;
  let beforeMigration;
  const updateOptions = {
    lifecycleLockOptions: isolatedLifecycleOptions(brain.sandbox, platform.value === "win32" ? {} : {
      // The staged CLI sees win32. Only its native ACL operation needs a host double.
      restrictWindowsDirectory(path) { assert.ok(path.startsWith(brain.sandbox + sep)); },
    }),
    dailyRefreshOptions: isolatedUpdateSchedulerOptions(brain.sandbox, { principal: "sid:S-1-0-0" }),
    readUpdateBacklog,
    updateBacklogOptions: brain.upgradeOptions.updateBacklogOptions,
    updateWaitOptions: { now: () => elapsed, sleep: async ms => {
      elapsed += ms;
      if (elapsed === 360_000) {
        const drain = { now: () => now + elapsed, embed: async () => [0.1] };
        for (let round = 0; round < 6 && outbox().length; round += 1) {
          await drainOutbox(brain.workerEnvironment(), drain);
        }
      }
    } },
    adoptCloudflareAuthProfile: async () => {},
    withCloudflareControl: async action => action(),
    cmdVerify: async () => {},
    upgradeOptions: { ...brain.upgradeOptions, cmdMigrate: async (...args) => {
      beforeMigration = outbox();
      return brain.upgradeOptions.cmdMigrate(...args);
    } },
    reconcileExistingOwnerAgents: null,
    writeClaudeWorkspaceGuideAfterUpdate: null,
    claudeSkillOptions: { home: brain.sandbox },
    finishedBrainReaders: {
      claude: async () => ({ reachable: true }), daily: async () => ({ plan: [], schedule: null }),
    },
  };
  const refused = await quietly(() => dispatch([brain.manifestPath], { updateOptions }));
  assert.equal(brain.reads.backlog, 5);
  assert.equal(refused.error?.supportCode, "UPDATE_WAITING_FOR_INDEXING");
  assert.equal(elapsed, 240_000);
  assert.deepEqual(upgradeStages(brain), []);
  assert.deepEqual(outbox(), original);

  for (const [kind, receipt, supportCode, expectedReads] of [
    ["legacy", { paused_for_upgrade: true, legacy_worker_version: "0.4.6" }, "UPGRADE_FAILED", 1],
    ["recovery", { projection_recovery: { cause: "bootstrap_required" } }, "UPGRADE_FAILED", 1],
    ["database", { paused_for_upgrade: true, queue_read_from_database: true }, "UPGRADE_FAILED", 1],
    ["capped", { pending: 10_001, pending_is_capped: true }, "UPDATE_WAITING_FOR_INDEXING", 2],
    ["unknown", { drain_mode_unknown: true }, "UPGRADE_FAILED", 1],
  ]) {
    elapsed = 0;
    let reads = 0;
    const rejected = await quietly(() => dispatch([brain.manifestPath, "--setup-before-first-load"], {
      updateOptions: { ...updateOptions, readUpdateBacklog: async () => {
        reads += 1;
        return { pending: original.length, ...receipt };
      } },
    }));
    assert.equal(reads, expectedReads, kind);
    assert.equal(rejected.error?.supportCode, supportCode, kind);
    assert.deepEqual(upgradeStages(brain), [], kind);
    assert.deepEqual(outbox(), original, kind);
  }

  elapsed = 0;
  brain.reads.backlog = 0;
  const applied = await quietly(() => dispatch([brain.manifestPath, "--setup-before-first-load"], { updateOptions }));
  assert.ok(brain.reads.backlog >= 5, "the approved CLI reached the authenticated active queue");
  assert.equal(applied.error, null, applied.error && `${applied.error.supportCode}: ${applied.error.message}`);
  assert.equal(elapsed, 360_000);
  assert.equal(brain.reads.backlog, 8, "the closing gate also read the queue");
  assert.deepEqual(beforeMigration, []);
  assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade", "migrate", "bootstrap", "deploy:active"]);
  assert.ok(brain.events.includes("acceptance"));
  assert.equal(brain.live.mode, "active");
  assert.deepEqual(chunks(), originalChunks);
  const completed = original.filter(({ chunk_uid: id, op }) => op === "delete" ? !visible.has(id) : visible.has(id));
  assert.equal(original.length, completed.length + outbox().length);
  assert.deepEqual(outbox(), []);
});

test("rollback then update: the paused same-version Worker resumes and the update completes", async () => {
  const brain = installation();
  try {
    brain.restore.beforeFirstIngest = true;
    const rolledBack = await rollback(brain);
    assert.equal(rolledBack.error, null, rolledBack.error?.message);
    assert.equal(rolledBack.result?.restored, true);
    // The state rollback promises `brain update` will fix.
    assert.equal(brain.live.mode, "paused-for-upgrade");
    // Rendered as the product renders it: on Windows the command names the
    // node executable and this CLI's own brain.mjs rather than a bare `brain`.
    assert.ok(rolledBack.output.some((line) => line.includes(renderCliCommands("then run `brain update <manifest>`"))),
      rolledBack.output.join("\n"));
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);

    brain.events.length = 0;
    const run = await update(brain);
    assert.equal(run.error, null, run.error?.message);
    brain.bookmarkWriter.assertCalled();
    // Both backlog gates read the real receipt of the paused Worker once each.
    assert.equal(brain.reads.backlog, 2);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade", "migrate", "bootstrap", "deploy:active"]);
    assert.ok(brain.events.includes("acceptance"), JSON.stringify(brain.events));
    assert.equal(brain.live.mode, "active");
    assert.equal(projectionStatus(brain), "verified");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);
  } finally {
    brain.close();
  }
});

/*
 * RECORDED FINDING, not desired behaviour. With a corpus, rollback leaves the
 * projection `bootstrap_required`. Both backlog gates now resume that paused
 * Worker, but the separate paused pre-migration readiness gate in cmdHealth
 * (requireProjectionReady) still refuses a not-ready projection before this
 * update's own bootstrap stage can rebuild it. That gate is unchanged here and
 * behaves the same on main. If it learns to hand a bootstrap_required
 * projection to the bootstrap stage, update this test deliberately.
 */
test("rollback with a corpus: both backlog gates resume, then the pre-migration readiness gate stops", async () => {
  const brain = installation();
  try {
    const rolledBack = await rollback(brain);
    assert.equal(rolledBack.error, null, rolledBack.error?.message);
    assert.equal(projectionStatus(brain), "bootstrap_required");

    brain.events.length = 0;
    const run = await update(brain);
    assert.equal(brain.reads.backlog, 2);
    assert.doesNotMatch(run.error?.message || "", /not an earlier update|install that release/u);
    // Command functions throw raw Fatal messages; the terminal boundary renders
    // them. Compare that same boundary on both platforms, including on macOS CI.
    for (const platform of ["darwin", "win32"]) {
      const rendering = { platform, env: {} };
      assert.ok(renderCliCommands(String(run.error?.message || ""), rendering).startsWith(renderCliCommands(
        "The update stopped partway with a confirmed pause upload. Document writes may still be paused; retrieval and acceptance have not been fully verified. Keep the recovery bookmark and run brain update once more.\n" +
        "If it stops again at the same step, run brain support --preview and send us that note.\n\nFor your installer:\n" +
        "      update stopped during paused vector-drain health verification: Vectorize has accepted work that is not query-visible yet while this Brain is paused for an update.",
        rendering)));
    }
    assert.doesNotMatch(run.error.message, /Nothing was lost|working normally/u);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade"]);
    assert.equal(brain.live.mode, "paused-for-upgrade");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);
  } finally {
    brain.close();
  }
});

test("a same-version update that stopped inside its pause window resumes on the rerun", async () => {
  const brain = installation();
  try {
    brain.failures.bootstrap = true;
    const stopped = await update(brain);
    assert.match(String(stopped.error?.message || ""), /CANNOT ACCEPT DOCUMENTS RIGHT NOW/u);
    assert.equal(brain.live.mode, "paused-for-upgrade");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);

    brain.failures.bootstrap = false;
    brain.events.length = 0;
    brain.reads.backlog = 0;
    const rerun = await update(brain);
    assert.equal(rerun.error, null, rerun.error?.message);
    assert.equal(brain.reads.backlog, 2);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade", "migrate", "bootstrap", "deploy:active"]);
    assert.ok(brain.events.includes("acceptance"), JSON.stringify(brain.events));
    assert.equal(brain.live.mode, "active");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);
  } finally {
    brain.close();
  }
});

async function doctorRepair(brain) {
  return quietly(() => cmdDoctorRepair(brain.manifestPath, {
    lifecycleLockOptions: { machineLockRoot: join(brain.sandbox, 'machine-locks') },
    confirmed: true,
    diagnoseOptions: {
      http: brain.http,
      resolveAccount: brain.upgradeOptions.resolveAccount,
      d1Query: brain.d1Query,
    },
    upgradeOptions: brain.upgradeOptions,
  }));
}

test("doctor --repair --yes resumes a same-version update that stopped paused", async () => {
  const brain = installation();
  try {
    brain.failures.bootstrap = true;
    await update(brain);
    assert.equal(brain.live.mode, "paused-for-upgrade");
    brain.failures.bootstrap = false;
    brain.events.length = 0;
    brain.reads.backlog = 0;
    const repaired = await doctorRepair(brain);
    assert.equal(repaired.error, null, repaired.error?.message);
    // The diagnosis really read the paused Worker's /health before resuming,
    // and the pre-pause gate read its real backlog receipt.
    assert.equal(brain.reads.probe, 1);
    assert.equal(brain.reads.backlog, 1);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade", "migrate", "bootstrap", "deploy:active"]);
    assert.equal(brain.live.mode, "active");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);
  } finally {
    brain.close();
  }
});

test("doctor --repair --yes resumes a Brain rollback left paused on this version", async () => {
  const brain = installation();
  try {
    brain.restore.beforeFirstIngest = true;
    const rolledBack = await rollback(brain);
    assert.equal(rolledBack.error, null, rolledBack.error?.message);
    brain.events.length = 0;
    const repaired = await doctorRepair(brain);
    assert.equal(repaired.error, null, repaired.error?.message);
    assert.equal(brain.reads.probe, 1);
    assert.equal(brain.reads.backlog, 1);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade", "migrate", "bootstrap", "deploy:active"]);
    assert.equal(brain.live.mode, "active");
    assert.equal(projectionStatus(brain), "verified");
  } finally {
    brain.close();
  }
});

test("a paused same-version queue without bootstrap-v2 proof reaches custody and retains every row", async () => {
  const brain = installation();
  try {
    brain.live.mode = "paused-for-upgrade";
    queueVectorWork(brain.db, 3);
    const run = await update(brain);
    assert.match(run.error?.message || "", /the paused queue cannot be completed from this unverified projection state/u);
    assert.doesNotMatch(run.error?.message || "", /not an earlier update|install that release|few minutes/u);
    // Both real receipts and the paused upload precede the protocol refusal.
    assert.equal(brain.reads.backlog, 2);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade"]);
    assert.equal(brain.db.prepare("SELECT count(*) AS n FROM vector_outbox").get().n, 3);

    brain.reads.backlog = 0;
    brain.events.length = 0;
    const forced = await quietly(() => cmdUpdate(brain.manifestPath, {
      lifecycleLockOptions: { machineLockRoot: join(brain.sandbox, 'machine-locks') },
      discoverInstalledManifest: () => ({ path: brain.manifestPath, source: "remembered" }),
      readUpdateBacklog,
      updateBacklogOptions: brain.upgradeOptions.updateBacklogOptions,
      forceQueuedUpdate: true,
      adoptCloudflareAuthProfile: async () => {},
      withCloudflareControl: async (action) => action(),
      cmdVerify: async () => {},
      upgradeOptions: brain.upgradeOptions,
      reconcileExistingOwnerAgents: null,
      writeClaudeWorkspaceGuideAfterUpdate: null,
    }));
    assert.match(forced.error?.message || "", /the paused queue cannot be completed from this unverified projection state/u);
    assert.equal(brain.reads.backlog, 2);
    assert.deepEqual(upgradeStages(brain), ["deploy:paused-for-upgrade"]);
    assert.equal(brain.db.prepare("SELECT count(*) AS n FROM vector_outbox").get().n, 3);
    assert.equal(brain.live.mode, "paused-for-upgrade");
    assert.equal(brain.manifestVersion(), PRODUCT_VERSION);
  } finally {
    brain.close();
  }
});

test("a paused Worker newer than this CLI is not resumed, even when the manifest records it", async () => {
  const newer = "9.9.9";
  const brain = installation({ manifestVersion: newer });
  try {
    brain.live.mode = "paused-for-upgrade";
    const body = await (await brain.http("https://harbor-brain.fixture.invalid/api/admin/brain/documents", {
      headers: { "X-Admin-Key": ADMIN_KEY },
    })).json();
    let reads = 0;
    // Present the same live receipt as a newer Worker generation.
    const newerHttp = async () => {
      reads += 1;
      return new Response(JSON.stringify({ ...body, version: newer }), { status: 200 });
    };
    const run = await quietly(() => cmdUpdate(brain.manifestPath, {
      lifecycleLockOptions: { machineLockRoot: join(brain.sandbox, 'machine-locks') },
      discoverInstalledManifest: () => ({ path: brain.manifestPath, source: "remembered" }),
      readUpdateBacklog,
      updateBacklogOptions: { ...brain.upgradeOptions.updateBacklogOptions, http: newerHttp },
      adoptCloudflareAuthProfile: async () => {},
      withCloudflareControl: async (action) => action(),
      cmdVerify: async () => {},
      upgradeOptions: brain.upgradeOptions,
      reconcileExistingOwnerAgents: null,
      writeClaudeWorkspaceGuideAfterUpdate: null,
    }));
    assert.match(run.error?.message || "", new RegExp(
      `reports version 9\\.9\\.9 \\(paused-for-upgrade\\), but this manifest records 9\\.9\\.9 and this CLI is ${
        PRODUCT_VERSION.replaceAll(".", "\\.")}`, "u"));
    // The generation decision was reached on one real read, with no retry.
    assert.equal(reads, 1);
    assert.deepEqual(brain.events, []);
  } finally {
    brain.close();
  }
});
