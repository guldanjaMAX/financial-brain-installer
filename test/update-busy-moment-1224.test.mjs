import "./helpers/credential-helper-guard.cjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cmdDeploy, cmdHealth, cmdMigrate, cmdUpdate } from "../brain.mjs";
import { createNativeDailyRefreshAdapter, installDailyRefreshSchedule } from "../operations/daily-refresh-scheduler.mjs";
import { createPatientReads, isBusyRead, mayRunUpdateAgain, onlyReads } from "../operations/patient-update-reads.mjs";
import { runPendingUpdateRecovery, updateRecoveryIdentity } from "../operations/pending-update-recovery.mjs";
import { inventory, KEY, VERSION } from "./fixtures/update-acceptance-1202.mjs";
import { memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

// Seen on a real Brain: the update had closed it for new documents, one check
// got a single "database busy", and the update ended there. The Brain stayed
// closed until a person ran the update again. Here the real update, migration
// and health code run; only the network and the clock are made up.
const LINE = "Your Brain is busy right now. The update keeps checking for up to 5 minutes. Keep this window open.";
const MINUTE = 60_000;
const json = (body, status = 200) => Response.json(body, { status });
const cloudflareError = (status, code, message) => json({ success: false, errors: [{ code, message }], result: null }, status);
const documentsBusy = () => json({ error: "Your Brain database is busy. Try again shortly.", code: "D1_BUSY" }, 503);
const timedOut = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
const lostConnection = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); };
const readsOnly = request => request.method === "GET" || /^\s*(?:SELECT|PRAGMA)\b/iu.test(request.sql ?? "");
const documents = request => request.path === "/api/admin/brain/documents";

function online(t, { resume = false, realUpload = false } = {}) {
  const f = updateFixture(t, { resume, throughSchema: 104, installedVersion: resume ? "0.4.36" : "0.4.80",
    acceptanceOptions: { healthyRetrieval: true } });
  const manifest = JSON.parse(readFileSync(f.manifestPath, "utf8"));
  manifest.infrastructure.cloudflare.vectorize_index = "fixture-index";
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const upgrade = f.options.upgradeOptions, database = upgrade.d1Query, brain = globalThis.fetch;
  const account = manifest.infrastructure.cloudflare.account_id;
  const lines = [], waits = [], requests = [], starts = [];
  let clock = Date.parse("2026-12-24T10:00:00Z"), schedules = [];
  // `updating` is true from the upload that closes the Brain until the end is recorded.
  const net = { mode: "active", version: "0.4.80", updating: false, fault: () => null };
  const uploaded = pausing => {
    Object.assign(net, { mode: pausing ? "paused-for-upgrade" : "active", version: VERSION }, pausing ? { updating: true } : {});
    f.events.push(`upload:${pausing ? "paused" : "active"}`);
  };
  const answer = async request => {
    if (request.host === "brain.example.invalid") {
      if (request.path === "/health") return json({ ok: net.mode === "active", version: net.version, vector_writer_protocol: "lease-v1",
        status: net.mode === "active" ? "ok" : net.mode, vector_drain_mode: net.mode, accepting_documents: net.mode === "active" });
      if (!documents(request)) return null;
      const saved = inventory();
      return json({ ...saved, version: net.version, vector_drain_mode: net.mode,
        vector_backlog: { pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null },
        vector_readiness: { ...saved.vector_readiness, ready: true, reason: null, pending: 0, submitted: 0, oldest_queued_at: null } });
    }
    const result = value => json({ success: true, errors: [], result: value });
    if (request.path.endsWith("/accounts")) return result([{ id: account, name: "Synthetic account" }]);
    if (request.path.endsWith("/time_travel/bookmark")) return result({ bookmark: "fixture-before-update" });
    if (request.path.endsWith("/query")) return result([await database(account, "fixture", request.sql, request.params)]);
    if (request.path.endsWith("/secrets")) return result([{ name: "ADMIN_KEY", type: "secret_text" }]);
    if (request.path.endsWith("/schedules")) {
      if (request.method === "PUT") schedules = JSON.parse(request.body);
      return result({ schedules });
    }
    if (request.path.endsWith("/subdomain")) return result({ enabled: true, subdomain: "fixture" });
    if (request.method === "PUT" && /\/workers\/scripts\/[^/]+$/u.test(request.path)) {
      uploaded(request.pausing);
      return result({ id: "fixture-brain" });
    }
    throw new Error(`Unexpected fixture request ${request.method} ${request.path}`);
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input?.url ?? input));
    const body = typeof init.body === "string" && url.pathname.endsWith("/query") ? JSON.parse(init.body) : {};
    const request = { host: url.host, path: url.pathname, method: init.method ?? "GET", sql: body.sql, params: body.params,
      ...(typeof init.body === "string" && !body.sql ? { body: init.body } : {}) };
    if (init.body instanceof FormData) request.pausing = JSON.parse(await init.body.get("metadata").text()).bindings
      .some(binding => binding.name === "VECTOR_DRAIN_MODE" && binding.text === "paused-for-upgrade");
    if (net.updating) {
      requests.push(request);
      const busy = net.fault(request);
      if (busy) return busy;
    }
    const reply = await answer(request);
    if (/INSERT INTO upgrade_runs/u.test(request.sql ?? "")) net.updating = false;
    return reply ?? brain(input, init);
  };
  const token = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "synthetic-offline-token";
  t.after(() => { if (token === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = token; });
  t.mock.method(console, "log", line => lines.push(String(line)));
  const noWait = async () => {};
  for (const name of ["resolveAccount", "d1Query", "cf", "reconcileWorkerProviderSecrets"]) delete upgrade[name];
  Object.assign(upgrade, {
    cmdDeploy: realUpload ? (path, settings) => cmdDeploy(path, { ...settings, nextSteps: false })
      : async (_path, settings) => uploaded(settings.pauseVectorDrainForUpgrade === true),
    cmdHealth: (path, settings) => cmdHealth(path, { ...settings, resolveKey: () => KEY, wait: noWait }),
    cmdMigrate: (path, settings) => cmdMigrate(path, { ...settings, silent: true, migrationPoll: { sleep: noWait } }),
    d1VersionRetrySleep: noWait,
    patientReadOptions: { now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } },
  });
  f.options.dailyRefreshOptions.recoverySchedulerOptions.adapter.start = identity => starts.push(identity.id);
  return Object.assign(f, { net, waits, requests, starts, upgrade,
    said: () => lines.filter(line => line.includes(LINE)).length,
    uploads: () => f.events.filter(event => event.startsWith("upload:")),
    writes: () => requests.filter(request => !readsOnly(request)).map(request => request.sql ?? `${request.method} ${request.path}`) });
}

test("one database-busy answer from the documents check does not leave the Brain closed", async t => {
  const f = online(t);
  let busy = 1;
  f.net.fault = request => documents(request) && busy-- > 0 ? documentsBusy() : null;
  await f.run();
  assert.deepEqual(f.uploads(), ["upload:paused", "upload:active"], "the update opened the Brain again by itself");
  assert.equal(f.net.mode, "active");
  assert.equal(f.recordedVersion(), VERSION);
  assert.equal(f.history().at(-1).status, "verified");
  assert.equal(f.transaction(), null);
  assert.deepEqual(f.waits, [5_000]);
  assert.equal(f.said(), 1, "one plain line");
});

test("every check that only reads may be busy once until the update is finished, and nothing is written twice", async t => {
  const quiet = online(t, { realUpload: true });
  await quiet.run();
  const f = online(t, { realUpload: true });
  const cloudflareFaults = [documentsBusy, () => cloudflareError(503, 10000, "Service unavailable"),
    () => cloudflareError(429, 7429, "D1 DB is overloaded. Requests queued for too long."),
    () => cloudflareError(400, 7500, "D1_ERROR: D1 DB exceeded its CPU time limit and was reset."),
    () => new Response("upstream error", { status: 500 }), timedOut, lostConnection];
  const brainFaults = [documentsBusy, () => json({ error: "Too many requests" }, 429), timedOut,
    () => new Response("<html>bad gateway</html>", { status: 502 }), lostConnection];
  const asked = new Set(), made = { cloudflare: 0, brain: 0 };
  f.net.fault = request => {
    if (!readsOnly(request)) return null;
    const key = JSON.stringify(request);
    if (asked.delete(key)) return null;
    asked.add(key);
    return request.host === "brain.example.invalid" ? brainFaults[made.brain++ % brainFaults.length]()
      : cloudflareFaults[made.cloudflare++ % cloudflareFaults.length]();
  };
  await f.run();
  assert.equal(f.net.mode, "active");
  assert.equal(f.history().at(-1).status, "verified");
  assert.ok(made.cloudflare >= 30 && made.brain >= 5, JSON.stringify(made));
  assert.deepEqual(f.writes(), quiet.writes(), "the same changes, each sent once");
  assert.ok(f.waits.every(ms => ms === 5_000), "an answer ends the waiting");
});

test("a Brain that stays busy ends the update after five minutes, still closed and never half open", async t => {
  const f = online(t);
  f.net.fault = request => documents(request) ? documentsBusy() : null;
  await assert.rejects(f.run(), /couldn't check its documents just now/u);
  assert.equal(f.waits.reduce((sum, ms) => sum + ms, 0), 5 * MINUTE);
  assert.equal(f.said(), 1);
  assert.deepEqual(f.uploads(), ["upload:paused"], "nothing opened the Brain by hand");
  assert.equal(f.net.mode, "paused-for-upgrade");
  assert.equal(f.transaction().remote_mutation_may_have_started, true, "the pending update is kept");
  assert.equal(f.requests.some(request => /ALTER TABLE|CREATE TABLE/u.test(request.sql ?? "")), false, "no database change began");
  assert.deepEqual(f.starts, [updateRecoveryIdentity({ id: "v1-0123456789abcdef" }).id], "the recovery job starts now, not tomorrow");
  assert.match(readFileSync(f.transaction().recovery.entry, "utf8"), /"triesAgain":true/u, "and it is the one that tries again");
});

test("a refused documents check still stops the update at once", async t => {
  const f = online(t);
  let asked = 0;
  f.net.fault = request => documents(request) ? (asked++, json({ error: "forbidden" }, 403)) : null;
  await assert.rejects(f.run());
  assert.equal(asked, 1);
  assert.deepEqual(f.waits, []);
  assert.equal(f.said(), 0);
  assert.equal(f.net.mode, "paused-for-upgrade");
  assert.deepEqual(f.starts, [], "running it again would not help");
});

test("a change of the database that got a busy answer is not sent again from here", async t => {
  const f = online(t);
  const change = request => /SET vector_projection_bootstrap_base_count = \?/u.test(request.sql ?? "");
  f.net.fault = request => change(request) ? cloudflareError(503, 10000, "Service unavailable") : null;
  await assert.rejects(f.run());
  assert.equal(f.requests.filter(change).length, 1);
  assert.deepEqual(f.waits, []);
  assert.equal(f.starts.length, 1, "the recovery job runs the whole update again instead");
});

test("only a busy or missing answer counts as busy", async () => {
  const failure = (fields, message = "request failed") => Object.assign(new Error(message), fields);
  for (const error of [failure({ status: 408 }), failure({ status: 429 }), failure({ status: 500 }), failure({ status: 503 }), failure({ status: 524 }),
    failure({ retryable: true }), failure({ name: "TimeoutError" }), failure({ status: 400, cloudflareErrorCodes: [7429] }),
    failure({ status: 400 }, "D1_ERROR: D1 DB is overloaded. Requests queued for too long.")]) assert.equal(isBusyRead(error), true, error.message);
  for (const error of [failure({ status: 400 }), failure({ status: 401 }), failure({ status: 403, cloudflareErrorCodes: [7403] }), failure({ status: 404 }),
    failure({}), new SyntaxError("Unexpected token"), failure({ status: 400 }, "D1_ERROR: no such table: vector_outbox"),
    // It stays spent until midnight UTC, so waiting five minutes would not help.
    failure({ status: 429 }, "D1_ERROR: Exceeded D1's free tier daily row read limit")]) assert.equal(isBusyRead(error), false, error.message);

  const answers = [json({ status: "storage-unavailable" }), new Response("busy", { status: 503 }), json({ status: "ok" }), json({}, 401)];
  const waits = [], reads = createPatientReads({ closed: true, now: () => 0, say() {}, sleep: async ms => { waits.push(ms); } });
  const ask = reads.request(async () => answers.shift());
  assert.equal((await (await ask("https://brain.example.invalid/health")).json()).status, "ok");
  assert.deepEqual(waits, [5_000, 10_000], "the health page can name a busy database in an ordinary answer");
  assert.equal((await ask("https://brain.example.invalid/health")).status, 401);
  assert.equal(waits.length, 2);
});

test("only a single reading statement is ever asked again", () => {
  const query = sql => onlyReads("/accounts/a/d1/database/b/query", { method: "POST", body: { sql } });
  assert.equal(onlyReads("/accounts"), true);
  assert.equal(query("\n SELECT version FROM schema_migrations;\n"), true);
  assert.equal(query("PRAGMA table_info(documents)"), true);
  for (const sql of ["UPDATE install_state SET gate_version = 1", "DELETE FROM documents", "SELECT 1; DELETE FROM documents",
    "WITH old AS (SELECT 1) DELETE FROM documents", "PRAGMA foreign_keys = OFF", undefined]) assert.equal(query(sql), false, sql);
  for (const method of ["PUT", "PATCH", "DELETE", "POST"]) assert.equal(onlyReads("/accounts/a/workers/scripts/b", { method, body: {} }), false);
});

test("the waits grow, end after five minutes, and start only once the Brain is closed", async () => {
  let clock = 0, asked = 0;
  const waits = [], said = [], busy = async () => { asked++; throw Object.assign(new Error("busy"), { status: 503 }); };
  const reads = createPatientReads({ now: () => clock, say: line => said.push(line), sleep: async ms => { waits.push(ms); clock += ms; } });
  await assert.rejects(reads.read(busy), /busy/u);
  assert.equal(asked, 1, "before the first change a busy answer still stops the update, with nothing to repair");
  reads.brainIsClosed();
  await assert.rejects(reads.read(busy), /busy/u);
  assert.deepEqual(waits, [5, 10, 20, 40, 60, 60, 60, 45].map(seconds => seconds * 1_000));
  assert.deepEqual(said, [LINE]);
  assert.equal(reads.gaveUp(), true);
  asked = 0;
  await assert.rejects(reads.read(busy), /busy/u);
  assert.equal(asked, 1, "a check with its own repeats does not get five more minutes for each of them");
  assert.equal(await reads.read(async () => "answer"), "answer");
  assert.equal(reads.gaveUp(), false);
});

// The recovery job had one try a day. It met the same busy moment and ended.
const identity = { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-fixture" };

test("the recovery job tries a busy update again by itself in the same run", async t => {
  const f = online(t, { resume: true });
  const pauses = [];
  let busyFor = 7 * MINUTE;
  f.net.fault = request => documents(request) && busyFor > 0 ? documentsBusy() : null;
  const sleep = f.upgrade.patientReadOptions.sleep;
  f.upgrade.patientReadOptions.sleep = ms => { busyFor -= ms; return sleep(ms); };
  const result = await runPendingUpdateRecovery(f.manifestPath, { identity, platform: "win32", home: f.root,
    machineLockRoot: join(f.root, "machine-locks"), lifecycleLockOptions: f.options.lifecycleLockOptions,
    triesAgain: true, brainModule: { cmdUpdate }, updateOptions: f.options, retrySleep: async ms => { pauses.push(ms); busyFor -= ms; } });
  assert.equal(result.recovered, true);
  assert.deepEqual(pauses, [2 * MINUTE], "five minutes inside the first try, then one pause");
  assert.equal(f.net.mode, "active");
  assert.equal(f.recordedVersion(), VERSION);
  assert.equal(f.transaction(), null);
  assert.deepEqual(f.starts, [], "a running recovery never starts itself");
});

function recoveryJob(run, { pause = () => {}, ...options } = {}) {
  const job = { pauses: [], updates: 0, clock: 0, held: false, pending: { snapshot: { definition: {} }, remote_mutation_may_have_started: true } };
  job.done = runPendingUpdateRecovery("synthetic.manifest.json", { identity, platform: "win32", home: tmpdir(), triesAgain: true,
    readTransaction: () => job.pending,
    withLock: async (_settings, task) => { job.held = true; try { return await task({ assertOwned() {} }); } finally { job.held = false; } },
    brainModule: { cmdUpdate: async (_path, settings) => { job.updates++; job.startsRecovery = settings.startsRecovery; return run(job); } },
    retryNow: () => job.clock,
    retrySleep: async ms => { assert.equal(job.held, false, "a person can run the update meanwhile"); job.pauses.push(ms); job.clock += ms; await pause(job); },
    ...options });
  return job;
}
const busyUpdate = () => { throw new Error("update stopped", { cause: Object.assign(new Error("busy"), { updateWasBusy: true }) }); };

test("the recovery job ends after its tries, and at once when trying again would not help", async () => {
  const busy = recoveryJob(busyUpdate);
  await assert.rejects(busy.done, /update stopped/u);
  assert.deepEqual(busy.pauses, [2, 5, 10].map(minutes => minutes * MINUTE));
  assert.equal(busy.updates, 4);
  assert.equal(busy.startsRecovery, false);

  // The daily run also finishes a pending update, but it needs its hour for the sources.
  const daily = recoveryJob(busyUpdate, { triesAgain: undefined, scheduledDaily: true });
  await assert.rejects(daily.done, /update stopped/u);
  assert.deepEqual([daily.updates, daily.pauses, daily.startsRecovery], [1, [], true]);

  const slow = recoveryJob(job => { job.clock += 20 * MINUTE; busyUpdate(); });
  await assert.rejects(slow.done, /update stopped/u);
  assert.equal(slow.updates, 2, "no new try begins after 40 minutes");

  assert.equal(mayRunUpdateAgain(Object.assign(new Error("no answer"), { code: "NETWORK_UNREACHABLE", retryable: true })), true);
  for (const error of [new Error("a check failed"), Object.assign(new Error("certificate refused"), { code: "NETWORK_UNREACHABLE", retryable: false }),
    Object.assign(new Error("still applying"), { supportCode: "MIGRATION_STILL_APPLYING", updateWasBusy: true })]) {
    assert.equal(mayRunUpdateAgain(error), false);
    const stopped = recoveryJob(() => { throw error; });
    await assert.rejects(stopped.done, error);
    assert.deepEqual([stopped.updates, stopped.pauses], [1, []]);
  }
});

test("a person can finish the update, or install another version, between two tries", async t => {
  const finished = recoveryJob(busyUpdate, { pause: job => { job.pending = null; } });
  assert.deepEqual(await finished.done, { recovered: false }, "nothing is left to do");
  assert.equal(finished.updates, 1);

  const folder = mkdtempSync(join(tmpdir(), "recovery-program-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const program = join(folder, "brain.mjs");
  const version = number => `export function cmdUpdate() { globalThis.syntheticUpdates.push(${number}); throw Object.assign(new Error("busy"), { updateWasBusy: true }); }\n`;
  writeFileSync(program, version(1));
  globalThis.syntheticUpdates = [];
  t.after(() => { delete globalThis.syntheticUpdates; });
  const replaced = recoveryJob(null, { brainModule: undefined, brainPath: program,
    pause: job => { if (job.pauses.length === 2) writeFileSync(program, version(2)); } });
  await assert.rejects(replaced.done, /busy/u);
  assert.deepEqual(globalThis.syntheticUpdates, [1, 1], "this process still holds the first version and must not use it any more");
});

test("a Mac starts exactly its own recovery job, and only while it is on", t => {
  const home = mkdtempSync(join(tmpdir(), "recovery-start-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = { ...identity, principal: "uid:501" }, calls = [];
  let disabled = "", arguments_ = [];
  const spawn = (_program, args) => {
    calls.push(args);
    if (args[0] === "print-disabled") return { status: 0, stdout: disabled };
    if (args[0] === "print") return { status: 0, stdout: `state = not running\narguments = {\n${arguments_.map(value => `\t${value}`).join("\n")}\n}\n` };
    return { status: 0, stdout: "" };
  };
  const adapter = createNativeDailyRefreshAdapter({ platform: "darwin", home, uid: 501, spawn });
  const plan = { identity: owner, manifest_path: "/synthetic/brain.manifest.json", manifest_path_hash: "sha256:path", manifest_content_hash: "sha256:content",
    source_plan_hash: "sha256:sources", enabled: true, ready: true, cron: "0 9 * * *", timezone: "UTC", max_runtime_minutes: 45, sources: [] };
  const { definition } = installDailyRefreshSchedule(plan, { ...memoryRecoveryScheduler(), platform: "darwin", home,
    runnerPath: "/synthetic/run.mjs", brainPath: "/synthetic/brain.mjs" });
  arguments_ = definition.native_contract.arguments;
  adapter.install(definition);
  calls.length = 0;
  adapter.start(owner, { expected: adapter.read(owner) });
  assert.deepEqual(calls.filter(args => !args[0].startsWith("print")), [["kickstart", "gui/501/com.financialbrain.daily.v1-0123456789abcdef"]]);
  disabled = `"com.financialbrain.daily.${owner.id}" => disabled`;
  assert.throws(() => adapter.start(owner, { expected: adapter.read(owner) }), /changed before its first start/u);
});
