// Later starts on the same day, one failing source, and stale locks.
import { CURRENT_VERSION } from "./helpers/package-version.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { acquireBrainLifecycleLock, processStartedAfter } from "../operations/brain-lifecycle-lock.mjs";
import { appendDailyObservation, dailyLogPaths } from "../operations/daily-refresh-observation.mjs";
import { rollbackStableRuntime } from "../operations/stable-runtime.mjs";
import { privateRuntimeInventory } from "../operations/private-update-runtime.mjs";

const digest = letter => `sha256:${letter.repeat(64)}`;
const HASH = digest("d");
const temp = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "daily-win-run-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const source = (key, kind = key) => ({ key, run_key: key, kind, source_names: [key], class: "machine-pull", owner: "daily-task", status: "ready", enabled: true });
const planOf = (...keys) => ({ identity: { id: "v1-0123456789abcdef01234567", principal: "sid:S-1-5-21-1-2-3-1001" }, ready: true, enabled: true,
  cron: "1 8 * * *", timezone: "UTC", max_runtime_minutes: 45, manifest_path: "/synthetic/manifest.json",
  manifest_content_hash: digest("b"), source_plan_hash: digest("c"), sources: keys.map(key => source(key)) });

/** A small Brain: a source is current after its load reported success. */
function world(keys, { at = "2026-12-23T08:01:05.000Z" } = {}) {
  const w = { clock: Date.parse(at), loads: [], receipts: [], saved: null, attempt: null, failing: new Set(), held: null, running: 0, most: 0,
    rows: Object.fromEntries(keys.map(key => [key, { kind: key, status: "ready", state: "ok", last_successful_run_at: "2026-12-22T08:05:00.000Z",
      latest_run: null }])) };
  w.now = () => new Date(w.clock);
  w.deps = (over = {}) => ({
    plan: planOf(...keys), platform: "win32", home: "/synthetic", now: w.now, sleep: async ms => { w.clock += ms; }, lockNow: () => w.clock,
    acquireLock: () => {
      if (w.held) throw Object.assign(new Error("busy"), { code: "brain_lifecycle_busy" });
      w.held = "daily"; w.most = Math.max(w.most, ++w.running);
      return { assertOwned() { if (w.held !== "daily") throw Object.assign(new Error("lost"), { code: "brain_lifecycle_lost" }); },
        release() { if (w.held === "daily") w.held = null; w.running--; } };
    },
    runSource: async s => {
      w.loads.push(s.key);
      const started = w.now().toISOString();
      w.clock += 60_000;
      if (w.failing.has(s.key)) throw new Error("synthetic failure");
      const finished = w.now().toISOString();
      w.rows[s.key] = { ...w.rows[s.key], last_check_at: finished, last_successful_run_at: finished,
        latest_run: { run_id: `sync_${"1".repeat(32)}`, outcome: "completed", walk_complete: true, started_at: started, finished_at: finished,
          docs_failed: 0, docs_refused: 0, docs_added: 1, docs_updated: 0, docs_unchanged: 0, metrics_version: 1 } };
      return { status: "complete", loaded: 1, entries: [{ key: s.key, manifestKey: s.key, status: "loaded" }] };
    },
    readFreshness: async () => structuredClone(w.rows),
    writeReceipt: r => { w.receipts.push(r); },
    readCheckpoint: () => ({ checkpoint_revision: null }),
    scheduledInvocation: true,
    scheduledCatchup: { definitionHash: HASH, attemptStore: { read: () => w.attempt, write: v => { w.attempt = v; } } },
    ...over,
  });
  w.start = (time, over) => { w.clock = Date.parse(time); return runDailyRefresh(w.deps(over)); };
  return w;
}

test("a later start the same day loads only what is still missing, then does nothing more", async () => {
  const w = world(["calendar", "zoom"]);
  w.failing.add("zoom");
  const first = await w.start("2026-12-23T08:01:05.000Z");
  assert.equal(first.status, "partial");
  assert.deepEqual([...w.loads].sort(), ["calendar", "zoom"]);
  w.failing.clear(); w.loads.length = 0;
  const second = await w.start("2026-12-23T10:01:05.000Z");
  assert.deepEqual(w.loads, ["zoom"]);
  assert.notEqual(second.status, "failed");
  w.loads.length = 0;
  for (const time of ["12:01:05", "14:01:05", "16:01:05"]) {
    const later = await w.start(`2026-12-23T${time}.000Z`);
    assert.equal(later.reason_code, "daily_slot_already_checked");
  }
  assert.deepEqual(w.loads, []);
  assert.equal(w.most, 1);
});

test("a slot missed at 8:01 is loaded at the next start", async () => {
  const w = world(["calendar"]);
  const late = await w.start("2026-12-23T12:01:05.000Z");
  assert.equal(late.status, "complete");
  assert.deepEqual(w.loads, ["calendar"]);
});

test("a start while another task holds the Brain loads nothing, and the next start does", async () => {
  const w = world(["calendar"]);
  w.held = "ingest";
  const busy = await w.start("2026-12-23T08:01:05.000Z");
  assert.equal(busy.status, "deferred");
  assert.deepEqual(w.loads, []);
  w.held = null;
  assert.equal((await w.start("2026-12-23T10:01:05.000Z")).status, "complete");
});

test("one failing source and unwritable local notes never end the others", async () => {
  const w = world(["calendar", "zoom", "imap"]);
  w.failing.add("calendar");
  const broken = { read: () => null, write: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } };
  const result = await w.start("2026-12-23T08:01:05.000Z", { turnStore: broken, progressStore: broken,
    writeFailureLog: () => { throw new Error("log unavailable"); },
    scheduledCatchup: { definitionHash: HASH, attemptStore: broken } });
  assert.deepEqual([...w.loads].sort(), ["calendar", "imap", "zoom"]);
  assert.equal(result.status, "partial");
  assert.equal(result.sources.find(s => s.source === "calendar").status, "failed");
  assert.equal(result.sources.filter(s => s.status === "complete").length, 2);
});

test("a lost lock still ends the run at once", async () => {
  const w = world(["calendar", "zoom"]);
  const steal = { read: () => null, write: () => { w.held = "other"; throw new Error("EPERM"); } };
  await assert.rejects(w.start("2026-12-23T08:01:05.000Z", { turnStore: steal }), { code: "brain_lifecycle_lost" });
  assert.deepEqual(w.loads, []);
});

const LOCK_NOW = Date.parse("2026-12-23T08:00:00.000Z");
const ticks = ms => `win32:${BigInt(Math.round(ms)) * 10_000n + 621_355_968_000_000_000n}`;
test("a process start proves reuse only when it is clearly later", () => {
  const at = Date.parse("2026-12-23T08:00:00.000Z");
  assert.equal(processStartedAfter(ticks(at + 60_000), at), true);
  for (const start of [ticks(at + 1_000), ticks(at - 60_000), null, "posix:1", "win32:1", undefined]) assert.equal(processStartedAfter(start, at), false);
  assert.equal(processStartedAfter(ticks(at + 60_000), NaN), false);
});

function lockWorld(t) {
  const root = temp(t), manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ client: { slug: "synthetic" }, brain: { worker_name: "synthetic-brain" } }));
  const locks = join(root, "locks"), account = join(root, "account");
  mkdirSync(locks, { mode: 0o700 }); mkdirSync(account, { mode: 0o700 });
  // POSIX layout of the same lock; the Windows rule is chosen by the platform argument.
  const id = createHash("sha256").update(JSON.stringify({ kind: "worker", account_id: null, worker_name: "synthetic-brain" })).digest("hex").slice(0, 32);
  return { root, manifestPath, locks, path: dir => join(dir, `brain-lifecycle-${id}.lock`) };
}
function leaveLock(path, { operation, minutes, pid = 4242 }) {
  mkdirSync(path, { mode: 0o700 });
  const at = new Date(LOCK_NOW - minutes * 60_000), file = join(path, "owner.json");
  writeFileSync(file, JSON.stringify({ schema_version: 2, pid, token: "a".repeat(32), operation, process_instance: "process-lifetime:old", created_at: at.toISOString() }), { mode: 0o600 });
  utimesSync(file, at, at);
  return at.getTime();
}
const lockRootOptions = locks => ({ lockRootOptions: { environment: { LOCALAPPDATA: join(locks, "..", "account"), ProgramData: locks }, restrictWindowsDirectory: () => {} } });

for (const operation of ["ingest", "update"]) test(`a lock left by a stopped ${operation} clears itself although Windows reused its number`, t => {
  const w = lockWorld(t);
  const take = identifyProcess => acquireBrainLifecycleLock({ manifestPath: w.manifestPath, operation: "daily-refresh", platform: "win32", home: w.root,
    now: () => new Date(LOCK_NOW), machineLockRoot: w.locks, ...lockRootOptions(w.locks), isOwnerAlive: () => true, identifyProcess, log: () => {}, restrictWindowsDirectory: () => {} });
  const path = w.path(w.locks);
  let beat = leaveLock(path, { operation, minutes: 45 });
  for (const start of [() => null, () => ticks(beat - 60_000), () => ticks(beat + 1_000)]) {
    assert.throws(() => take(start), { code: "brain_lifecycle_busy" });
    assert.ok(existsSync(join(path, "owner.json")), "an unproven holder keeps its lock");
  }
  const lease = take(() => ticks(beat + 600_000));
  assert.equal(lease.assertOwned(), true);
  lease.release();
  assert.equal(existsSync(path), false);
  // A holder that still beats is never questioned, whatever its start time.
  beat = leaveLock(path, { operation, minutes: 5 });
  assert.throws(() => take(() => ticks(beat + 60_000)), { code: "brain_lifecycle_busy" });
});

test("a daily log lock left behind with a reused number clears itself; a live one is respected", t => {
  const home = temp(t), identity = { id: "v1-0123456789abcdef01234567" };
  const record = { started_at: "2026-12-23T08:01:05.000Z", completed_at: null, result: "running", error: null };
  appendDailyObservation(identity, record, { home, platform: "darwin" });
  const lock = join(dailyLogPaths(identity, { home }).directory, "daily.lock");
  const leave = minutes => { writeFileSync(lock, "4242\n", { mode: 0o600 }); const at = new Date(LOCK_NOW - minutes * 60_000); utimesSync(lock, at, at); return statSync(lock).mtimeMs; };
  // The file permissions of Windows cannot be set here, so give the tool a stand-in.
  const write = identifyProcess => appendDailyObservation(identity, record, { home, platform: "win32", lockNow: () => LOCK_NOW, processAlive: () => true, identifyProcess,
    environment: { SystemRoot: "C:\\Windows" }, username: "owner", runAcl: () => ({ status: 0 }) });
  let at = leave(30);
  assert.throws(() => write(() => null), /another writer owns/u);
  assert.throws(() => write(() => ticks(at - 5_000)), /another writer owns/u);
  at = leave(0);
  assert.throws(() => write(() => ticks(at + 60_000)), /another writer owns/u, "a fresh lock is a live writer");
  at = leave(30);
  write(() => ticks(at + 60_000));
  assert.equal(existsSync(lock), false);
});

test("going back asks for a task the earlier version can read, and only then", t => {
  const release = (bin, version, files) => {
    const staged = join(bin, "releases", "staged");
    mkdirSync(join(staged, "operations"), { recursive: true });
    writeFileSync(join(staged, "package.json"), JSON.stringify({ name: "brain-installer", version }));
    writeFileSync(join(staged, "brain.mjs"), `console.log(${JSON.stringify(version)});\n`);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(staged, "operations", name), text);
    const revision = `${version}-${createHash("sha256").update(privateRuntimeInventory(staged)).digest("hex")}`;
    mkdirSync(join(bin, "releases", revision, "operations"), { recursive: true });
    for (const name of ["package.json", "brain.mjs", ...Object.keys(files).map(f => join("operations", f))]) writeFileSync(join(bin, "releases", revision, name), readFileSync(join(staged, name)));
    rmSync(staged, { recursive: true });
    return revision;
  };
  for (const [files, expected] of [
    [{}, [[]]],
    [{ "daily-refresh-host.js": "// host", "windows-task-contract.mjs": "// older" }, [[{ keepHost: true }]]],
    [{ "daily-refresh-host.js": "// host", "windows-task-contract.mjs": "DAILY_CATCHUP_REPETITION" }, []],
  ]) {
    const home = temp(t), bin = join(home, ".brain", "bin");
    const previous = release(bin, "0.4.80", files), current = release(bin, CURRENT_VERSION, { "x.mjs": "// now" });
    writeFileSync(join(bin, "current-version.json"), JSON.stringify({ current, previous }));
    const calls = [];
    rollbackStableRuntime(bin, undefined, { platform: "win32", adapter: { prepareLegacyDailyRollback: (path, ...rest) => {
      assert.equal(path, join(bin, "brain.mjs")); calls.push(rest);
    } } });
    assert.deepEqual(calls, expected);
    assert.equal(JSON.parse(readFileSync(join(bin, "current-version.json"))).current, previous);
  }
});

for (const platform of ["win32", "darwin"]) test(platform + " counts one stalled day per source across restarts and a UTC midnight", async () => {
  const w = world(["calendar"]);
  w.failing.add("calendar");
  const plan = { ...planOf("calendar"), timezone: "America/Phoenix" };
  let state;
  const run = at => w.start(at, { plan, platform, progressStore: {
    read: () => structuredClone(state), write: next => { state = structuredClone(next); },
  } });
  for (const at of ["2026-12-22T16:01Z","2026-12-22T18:01Z","2026-12-22T20:01Z","2026-12-23T00:01Z"]) {
    const row = (await run(at)).sources[0];
    assert.equal(row.progress.no_progress_count, 1);
    assert.equal(row.progress.next_retry_at, null);
  }
  assert.equal(w.loads.length, 4);
  assert.equal((await run("2026-12-23T07:01Z")).sources[0].progress.no_progress_count, 2);
  assert.equal((await run("2026-12-23T17:01Z")).sources[0].progress.no_progress_count, 2);
  const third = (await run("2026-12-24T16:01Z")).sources[0];
  assert.equal(third.progress.no_progress_count, 3);
  assert.equal(third.progress.next_retry_at, w.clock + 6 * 3600000);
  assert.equal((await run("2026-12-24T18:01Z")).sources[0].status, "deferred");
  assert.equal(w.loads.length, 7);
  w.failing.clear();
  assert.equal((await run("2026-12-24T22:03Z")).sources[0].progress.no_progress_count, 0);
  assert.equal(w.loads.length, 8);
});
