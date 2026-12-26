// New Gmail between daily runs. Uses the real Gmail reader, lifecycle lock,
// daily runner and Worker with a fake transport, a fixed clock and scratch folders.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { csv, read } from "./helpers/gmail-attachment-fixtures.mjs";
import { fixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { cmdIngestRemote, cmdScheduleAllConfigured, credentialRefusalOf, credentialScannerFingerprint } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { batchStream, saveState } from "../ingest/run.mjs";
import { acquireBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { acquireSourceIngestLock } from "../operations/source-ingest-lock.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { dailyRefreshIdentity } from "../operations/daily-refresh-plan.mjs";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { buildDailyRefreshDefinition, statusDailyRefreshSchedule } from "../operations/daily-refresh-scheduler.mjs";
import { inventoryOwnerSourceStatus } from "../worker/src/lib/owner-source-status.js";
import { freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";

const refresh = await import("../operations/mail-refresh.mjs").catch(error => ({ missing: error }));
const RUNNER = fileURLToPath(new URL("../operations/daily-refresh-run.mjs", import.meta.url));
const MINUTE = 60_000;
// The fixture has no saved time, so the daily is at 09:00 and mail runs at :15 and :45.
const SLOT = new Date(2026, 11, 22, 14, 15, 1).getTime();
const scanner = credentialScannerFingerprint(true);
const policy = gmailPolicyFingerprint({ credentialScannerFingerprint: scanner });
const quietHistory = { ids: [], deletedIds: [], historyId: "prior", hasMore: false };

function scratch(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "mail-refresh-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** One mailbox at rest: two known messages, a saved history position, no debt. */
const atRest = (run) => fixture(async f => {
  const home = join(dirname(f.manifestPath), "home");
  const statePath = join(dirname(f.manifestPath), ".brain-ingest-gmail.json");
  const lifecycle = isolatedLifecycleOptions(home);
  mkdirSync(lifecycle.machineLockRoot, { recursive: true });
  f.setState({ ...f.state(), history_id: "prior",
    done: { "gmail:known-1": "revision", "gmail:known-2": "revision" } });
  const x = { f, home, statePath, lifecycle, clock: SLOT, newest: ["known-1", "known-2"], lists: [], sleeps: [] };
  f.history = () => quietHistory;
  f.messagePage = (_token, options) => { x.lists.push(options); return { ids: x.newest, nextPageToken: null }; };
  x.bytes = () => readFileSync(statePath, "utf8");
  x.lock = operation => acquireBrainLifecycleLock({ manifestPath: f.manifestPath, operation, ...lifecycle });
  x.free = () => { x.lock("load").release(); return true; };
  x.fileRuns = [];
  x.brainModule = { cmdIngestRemote: async (_m, path, flags, options) => {
    assert.equal(path, f.manifestPath);
    if (flags["attachments-only"] && x.older) x.fileRuns.push(options);
    else assert.deepEqual(flags, { from: "gmail" });
    f.options = { ...x.extra, ...options };
    const outcome = await f.once(flags);
    x.output = outcome.output;
    if (outcome.error) throw outcome.error;
    return outcome.result;
  } };
  x.extra = { ingestNowMs: () => x.clock };
  x.options = { home, uid: 501, now: () => x.clock, sleep: async ms => { x.sleeps.push(ms); x.clock += ms; },
    brainModule: x.brainModule, lockOptions: lifecycle };
  x.mail = (over = {}) => {
    const options = { ...x.options, ...over };
    const manifest = JSON.parse(readFileSync(f.manifestPath, "utf8"));
    return refresh.runMailRefresh(f.manifestPath, {
      expectedHash: refresh.buildMailRefreshTask(manifest, f.manifestPath, options).definition_hash, ...options });
  };
  x.id = () => dailyRefreshIdentity(JSON.parse(readFileSync(f.manifestPath, "utf8")), "uid:501").id;
  x.log = () => readFileSync(join(home, ".brain", "mail-refresh", `${x.id()}.log`), "utf8");
  x.untouched = before => {
    assert.equal(x.bytes(), before, "the saved Gmail progress is byte for byte the same");
    assert.equal(f.receipts.length, 0, "no record was opened");
    assert.equal(f.calls.length, 0);
    assert.equal(f.partProofCalls, undefined);
    assert.equal(f.inventoryCalls, undefined);
  };
  await run(x);
});

test("T1 a quiet half hour costs one mailbox list and writes nothing", async () => atRest(async x => {
  const before = x.bytes();
  const result = await x.mail();
  assert.equal(result.result, "idle");
  assert.equal(x.lists.length, 1);
  assert.equal(x.lists[0].pageSize, 50);
  assert.equal(x.f.historyReads, 0);
  assert.deepEqual(x.f.reads, []);
  x.untouched(before);
  assert.match(x.log(), /^\S+ idle\b.*\n$/u);
  assert.ok(x.free());
}));

test("T1 the first mailbox list works with the real Gmail reader, not only with the test one", async t => {
  // Every other test hands the reader a stand-in. A real mail run has none.
  const root = scratch(t);
  const manifestPath = join(root, "fixture.manifest.json");
  const manifest = { corpora: { gmail: { enabled: true } }, client: { slug: "fixture" }, brain: { domain: "fixture.invalid" },
    safety: { credential_scanner: { enabled: true }, ocr: { enabled: false } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  saveState(join(root, ".brain-ingest-gmail.json"), { version: 1, done: { "gmail:known-1": "revision" }, skipped: {}, history_id: "prior",
    credential_scanner_fingerprint: scanner, gmail_policy_fingerprint: policy });
  const asked = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    asked.push(new URL(url).pathname);
    return new Response(JSON.stringify({ messages: [{ id: "known-1", threadId: "thread-1" }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const result = await cmdIngestRemote(manifest, manifestPath, { from: "gmail" }, {
    recentOnly: true, dailyRecent: true, ingestDeadlineAt: Date.now() + 5 * MINUTE, deferGmailRemovals: true, allowPartialRefresh: true,
    withSourceIngestLock: async (_options, task) => task({ assertOwned: () => true }),
    resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "synthetic-offline-value",
    getAccessToken: async () => "synthetic-token" });
  assert.deepEqual(result, { recent_only: "idle" });
  assert.deepEqual(asked, ["/gmail/v1/users/me/messages"], "one mailbox list and nothing else");
});

test("T2 new mail is saved, and history, the saved-mail check and old attachments wait for the daily", async () => atRest(async x => {
  x.newest = ["new-2", "new-1", "known-1", "known-2"];
  const result = await x.mail();
  assert.equal(result.result, "saved");
  assert.equal(result.saved, 2);
  assert.deepEqual(x.f.calls.flat().sort(), ["new-1", "new-2"]);
  const state = x.f.state();
  assert.equal(state.history_id, "prior", "the history position did not move");
  assert.equal(state.done["gmail:new-1"], "revision");
  assert.equal(state.done["gmail:new-2"], "revision");
  assert.equal(state.gmail_recent_window, undefined);
  assert.equal(state.gmail_batch_window, undefined);
  assert.equal(state.gmail_progress_recheck, undefined);
  assert.equal(state.gmail_attachment_backfill, undefined);
  assert.equal(x.lists.length, 1, "the list was not asked twice");
  assert.equal(x.f.historyReads, 0);
  assert.equal(x.f.fullLists ?? 0, 0);
  assert.equal(x.f.profileReads ?? 0, 0);
  assert.equal(x.f.previews, 0);
  assert.deepEqual(x.f.receipts, [], "clean additions cannot supersede a daily proof");
  assert.doesNotMatch(x.log(), /new-1|Synthetic|@/u, "the log holds counts only");
  // The next start finds nothing new.
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle");
}));

/** The same mailbox with `count` older mails that hold one file each. This
 *  morning's daily stored their mail and began to read their files. */
async function withOlderFiles(x, count, begun = 2) {
  x.older = Array.from({ length: count }, (_, i) => `old-${String(i).padStart(2, "0")}`);
  x.files = () => x.f.calls.flat().filter(id => id.includes("#mime"));
  x.pass = () => x.f.state().gmail_attachment_backfill;
  x.extra.gmail = {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    listHistory: async () => { x.f.historyReads++; return quietHistory; },
    listMessagePage: async (_token, options) => {
      if (options.query.includes("has:attachment")) return { ids: x.older, nextPageToken: null };
      x.lists.push(options);
      x.onList?.();
      return { ids: x.newest, nextPageToken: null };
    },
    messagePolicy: async () => ({ allowed: true }),
    toEnvelope: async (_token, id, options) => {
      x.onMail?.(id);
      // Several mails may be asked for at once. Their files are read one after
      // the other, and that is where a run spends its time.
      const budget = options.attachmentBudget;
      return read(id.startsWith("old-") ? [csv] : [], { id, ...options, attachmentBudget: budget &&
        { ...budget, expired: () => budget.expired?.() || (x.onFile?.(id), false) } });
    },
  };
  x.f.options = { ...x.extra, ingestDeadlineAt: x.clock + 45 * MINUTE, deferGmailRemovals: true, gmailAttachmentBackfillMaxMessages: begun };
  const daily = await x.f.once();
  assert.equal(daily.error, null, daily.error?.stack);
  assert.equal(x.files().length, begun);
  assert.equal(x.pass().complete, begun === count);
  for (const list of [x.f.receipts, x.f.calls, x.lists]) list.length = 0;
  x.f.historyReads = 0;
}

test("T2 the rest of a half hour reads the older files that a daily began, after the new mail", async () => atRest(async x => {
  await withOlderFiles(x, 12);
  // A quiet half hour: one mailbox list, then the files.
  let result = await x.mail();
  assert.deepEqual([result.result, result.older_files], ["idle", 10]);
  assert.equal(x.pass().complete, true);
  assert.deepEqual(x.files().sort(), x.older.slice(2).map(id => id + "#mime1.2"), "each once");
  assert.equal(x.f.historyReads, 0, "the history position is the daily's work");
  assert.deepEqual(x.f.receipts, [], "older files cannot supersede a daily proof");
  assert.match(x.log(), /^\S+ idle saved=0 older_files=10 seconds=\d+\n$/u);
  assert.equal(x.fileRuns.length, 1);
  assert.equal(x.fileRuns[0].ingestDeadlineAt, SLOT + 5 * MINUTE, "both parts share the same five minutes");
  // Nothing waits any more: the next half hour is one mailbox list again.
  x.clock += 30 * MINUTE;
  result = await x.mail();
  assert.deepEqual([result.result, result.older_files, x.fileRuns.length], ["idle", 0, 1]);
}));

test("T2 a half hour with new mail saves it first and then goes on with older files", async () => atRest(async x => {
  await withOlderFiles(x, 5);
  x.newest = ["new-1", "known-1", "known-2"];
  const result = await x.mail();
  assert.deepEqual([result.result, result.saved, result.older_files], ["saved", 1, 3]);
  assert.deepEqual(x.f.calls[0], ["new-1"]);
  assert.equal(x.f.state().history_id, "prior");
}));

test("T2 older files end with the five minutes and give way to a waiting daily", async () => atRest(async x => {
  await withOlderFiles(x, 40);
  x.onFile = () => { x.clock += 20_000; };
  const started = x.clock;
  let result = await x.mail();
  assert.equal(result.result, "idle");
  assert.ok(result.older_files >= 12 && result.older_files < 38, `${result.older_files} files`);
  assert.ok(x.clock - started <= 5 * MINUTE + 20_000, `ran ${(x.clock - started) / 1000} s`);
  assert.ok(x.free());
  // A daily that comes in the middle waits for a moment only.
  let asked = 0;
  x.onFile = null;
  x.onMail = id => { if (id.startsWith("old-") && !asked++) assert.throws(() => x.lock("daily-refresh"), { code: "brain_lifecycle_busy" }); };
  x.clock += 30 * MINUTE;
  result = await x.mail();
  assert.equal(result.result, "idle");
  assert.equal(asked, 1, "only the request that was under way was finished");
  assert.equal(x.pass().complete, false);
  x.lock("daily-refresh").release();
  // Later half hours finish the list. No file was sent twice.
  x.onMail = null;
  x.clock += 30 * MINUTE;
  await x.mail();
  assert.equal(x.pass().complete, true);
  assert.equal(new Set(x.files()).size, 38);
  assert.equal(x.files().length, 38);
}));

test("T2 trouble with older files never turns a good half hour into a failed one", async () => atRest(async x => {
  await withOlderFiles(x, 5);
  const whole = x.brainModule.cmdIngestRemote;
  let tries = 0;
  const brainModule = { cmdIngestRemote: async (m, path, flags, options) => {
    if (!flags["attachments-only"]) return whole(m, path, flags, options);
    tries++;
    throw Object.assign(new Error("private provider words"), { needsReauth: true });
  } };
  for (let slot = 1; slot <= 2; slot++) {
    const result = await x.mail({ brainModule });
    assert.deepEqual([result.result, result.older_files, tries], ["idle", 0, slot], "and the next half hour does not wait longer");
    x.clock += 30 * MINUTE;
  }
  assert.doesNotMatch(x.log(), /private provider words/u);
  assert.ok(x.free());
}));

/** What a finished scheduled daily reports, begun 20 minutes ago. */
const finished = (x, over = {}, gmail = {}) => ({ kind: "daily_refresh", status: "complete", started_at: new Date(x.clock - 20 * MINUTE).toISOString(),
  sources: [{ source: "drive", status: "failed", issue_code: "GOOGLE_ACCESS" }, { source: "gmail", status: "complete", reason_code: null, ...gmail }], ...over });

test("T2 the minutes a scheduled daily leaves over go to older files, on every computer", async () => atRest(async x => {
  await withOlderFiles(x, 30);
  assert.equal(await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options), 28);
  assert.equal(x.pass().complete, true);
  assert.equal(x.fileRuns[0].ingestDeadlineAt, SLOT + 25 * MINUTE, "it ends when the daily's own 45 minutes are over");
  assert.deepEqual(x.f.receipts, []);
  assert.ok(x.free());
  assert.equal(await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options), 0);
  assert.equal(x.fileRuns.length, 1, "nothing waits any more");
}));

test("T2 a daily of several hours reads older files to its end, and new mail comes in every half hour", async () => atRest(async x => {
  await withOlderFiles(x, 100);
  const manifest = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  writeFileSync(x.f.manifestPath, JSON.stringify({ ...manifest, operations: { daily_refresh: { max_runtime_minutes: 180 } } }));
  const begun = x.clock, saved = new Map();
  let fileReads = 0, arrived = 0;
  x.onFile = () => {
    x.clock += 2 * MINUTE;
    fileReads++;
    // One new mail arrives with every tenth older file.
    if (fileReads % 10 === 0) x.newest = [`new-${++arrived}@${x.clock}`, ...x.newest];
  };
  x.onMail = id => { if (id.startsWith("new-")) saved.set(id, x.clock); };
  const files = await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options);
  assert.ok(files > 60 && files < 98, `${files} files`);
  assert.ok(x.clock <= begun + 162 * MINUTE, `ended ${(x.clock - begun) / MINUTE} minutes later`);
  assert.ok(x.fileRuns.length >= 5, `${x.fileRuns.length} turns`);
  assert.ok(x.fileRuns.every(run => run.ingestDeadlineAt <= SLOT + 160 * MINUTE), "none of them outlives the daily");
  assert.ok(saved.size >= arrived - 2 && saved.size >= 5, `${saved.size} of ${arrived} new mails`);
  for (const [id, at] of saved) assert.ok(at - Number(id.split("@")[1]) <= 32 * MINUTE, `${id} waited ${(at - Number(id.split("@")[1])) / MINUTE} minutes`);
  assert.equal(new Set(x.files()).size, x.files().length, "no file was stored twice");
  assert.ok(x.free());
}));

test("T2 a new-mail check that fails does not end the older files of a longer daily", async () => atRest(async x => {
  await withOlderFiles(x, 60);
  const manifest = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  writeFileSync(x.f.manifestPath, JSON.stringify({ ...manifest, operations: { daily_refresh: { max_runtime_minutes: 180 } } }));
  x.onFile = () => { x.clock += 2 * MINUTE; };
  x.onList = () => { throw new Error("synthetic trouble"); };
  assert.equal(await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options), 58);
  assert.ok(x.lists.length >= 3, "new mail was asked for every half hour");
  assert.equal(x.pass().complete, true);
}));

test("T2 a longer daily stops for a waiting run, and when Gmail wants a pause", async () => atRest(async x => {
  await withOlderFiles(x, 60);
  const manifest = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  writeFileSync(x.f.manifestPath, JSON.stringify({ ...manifest, operations: { daily_refresh: { max_runtime_minutes: 300 } } }));
  let asked = 0;
  x.onMail = () => { if (!asked++) assert.throws(() => x.lock("daily-refresh"), { code: "brain_lifecycle_busy" }); };
  await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options);
  assert.deepEqual([asked, x.fileRuns.length], [1, 1], "only the request that was under way was finished");
  x.lock("daily-refresh").release();
  x.onMail = () => { throw Object.assign(new Error("synthetic pause"), { reason: "gmailQuotaWaitExhausted" }); };
  await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options);
  assert.equal(x.fileRuns.length, 2, "it is not asked again and again");
}));

test("T2 a daily that did not reach the Brain, or a mailbox that wants a pause, gets no more work", async () => atRest(async x => {
  await withOlderFiles(x, 5);
  const none = async (what, daily, over = {}) => {
    assert.equal(await refresh.readFilesAfterDaily(x.f.manifestPath, daily, { ...x.options, ...over }), 0, what);
    assert.equal(x.fileRuns.length, 0, what);
  };
  await none("no result", undefined);
  await none("an update came first", { status: "deferred", reason_code: "daily_update_finishing", sources: [] });
  await none("a second daily", finished(x, { duplicate: true }));
  for (const reason_code of ["brain_lifecycle_busy", "daily_lock_pid_reused", "update_recovery_required", "daily_clock_rewind"]) await none(reason_code, finished(x, { reason_code }));
  for (const gmail of [{ issue_code: "GOOGLE_ACCESS" }, { cause: "INGEST_FAILED" }, { status: "failed" },
    { status: "deferred", reason_code: "source_progress_provider_cooldown" }, { status: "deferred", reason_code: "source_progress_authorization" }]) {
    await none(JSON.stringify(gmail), finished(x, {}, gmail));
  }
  await none("no time is left", finished(x, { started_at: new Date(x.clock - 44 * MINUTE).toISOString() }));
  await none("switched off for everyone", finished(x), { on: false });
  const load = x.lock("load");
  await none("the Brain is busy", finished(x));
  load.release();
  const text = readFileSync(x.f.manifestPath, "utf8");
  writeFileSync(x.f.manifestPath, "{");
  await none("unreadable settings", finished(x));
  writeFileSync(x.f.manifestPath, text);
  // The control: with none of that, it reads.
  assert.equal(await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), x.options), 3);
}));

test("T3 the owner's Gmail line after an hour with new mail", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: SLOT - 5 * 60 * MINUTE });
  const product = await createProductFixture();
  t.after(() => product.close());
  await atRest(async x => {
    product.raw(`INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready','2026-01-01',86400)`);
    for (const id of ["known-1", "known-2"]) storeReadableGmail(product, id);
    const post = async receipt => assert.equal((await product.post("/api/admin/brain/source-receipt", receipt,
      { "X-Admin-Key": product.env.ADMIN_KEY })).status, 200);
    const lines = async () => {
      const page = (await freshnessReport(product.env, { now: Date.now() })).sources.find(row => row.name === "gmail" || row.source === "gmail");
      const row = (await sourceInventory(product.env, { now: Date.now() })).rows.find(entry => entry.name === "gmail");
      return { page: page.owner_status, list: inventoryOwnerSourceStatus(row, { now: Date.now(), scheduled: true }), row };
    };
    // This morning's daily: a complete, quiet check.
    x.f.options = { ingestNowMs: Date.now, ingestDeadlineAt: Date.now() + 45 * MINUTE, deferGmailRemovals: true };
    const daily = await x.f.once();
    assert.equal(daily.error, null, daily.error?.stack);
    for (const receipt of x.f.receipts) await post(receipt);
    const morning = await lines();
    t.diagnostic("OWNER LINE after the daily: " + JSON.stringify([morning.page, morning.list]));

    t.mock.timers.setTime(SLOT);
    x.newest = ["new-1", "known-1", "known-2"];
    x.f.receipts.length = 0;
    x.f.history = () => assert.fail("the mail run must not read history");
    assert.equal((await x.mail()).result, "saved");
    storeReadableGmail(product, "new-1");
    assert.deepEqual(x.f.receipts, [], "no history result is claimed for the additions pass");
    const added = await lines();
    assert.equal(morning.page.tier, "ok");
    assert.equal(added.page.tier, "ok");
    assert.equal(added.list.tier, "ok");
    assert.match(added.page.sentence, /3 records/);
    assert.deepEqual(added.row.receipt.latest_run, morning.row.receipt.latest_run);
    const slot = SLOT - MINUTE;
    const covered = row => dailySlotCovered("gmail", { ...row.receipt, kind: row.kind, state: row.freshness?.state }, slot, Date.now());
    assert.equal(covered(added.row), false, "only the earlier daily slot is covered");

    // A real interruption must still publish both incomplete receipts.
    t.mock.timers.setTime(SLOT + MINUTE);
    x.clock = SLOT + MINUTE;
    x.newest = ["queued-1","queued-2","new-1"];
    x.f.onEnvelope = () => { x.clock += 3 * MINUTE; };
    await x.mail();
    const [opened,closed] = x.f.receipts;
    assert.equal(opened.status, "indexing");
    assert.equal(closed.walk_complete, false);
    assert.equal(closed.complete_sweep, false);
    assert.equal(closed.provider_check_complete, false);
    await post(opened); await post(closed);
    const paused = await lines();
    assert.equal(paused.page.tier,"catching_up");
    assert.equal(covered(paused.row),false);
  });
});

const recovery = { version: 1, policy_fingerprint: policy, anchor_history_id: "anchor", page_token: "2500",
  pages_completed: 5, review_stored: true, complete: false };
const parkedFirstLoad = { version: 1, from_history_id: "prior", to_history_id: "anchor",
  policy_fingerprint: policy, mode: "bootstrap", policy_all: false, continuation: null, recovery, ids: ["old-1"], deleted_ids: [],
  removal_causes: {}, has_more: true, remaining_ids: ["old-1"], completed_batches: 0, last_processed_at: null };
/** The daily's own: the half-hour check may never move, clear or finish any of it. */
const dailyOwned = state => JSON.stringify([state.history_id, state.gmail_history_continuation, state.gmail_recovery, state.gmail_batch_window,
  // An empty list of removals and no list are the same thing.
  ...[state.gmail_retry, state.gmail_retry_attempts, state.gmail_retry_review, state.gmail_owner_removals, state.removed]
    .map(list => list && Object.keys(list).length ? list : null),
  state.ingest_removal_plan, state.gmail_policy_fingerprint, state.credential_scanner_fingerprint]);
/** A very large mailbox right after the update: new mail rules, a walk under way, a parked window, a held re-read. */
const afterUpdate = { gmail_policy_fingerprint: "old-policy", gmail_recovery: recovery, gmail_batch_window: parkedFirstLoad,
  gmail_sweep_pending: { blocked: true }, gmail_owner_removals: { "gmail:gone-1": "explicit_deletion" } };
const olderMailOpen = {
  "a recovery walk is saved": { gmail_recovery: recovery },
  "a first-load window is saved": { gmail_batch_window: parkedFirstLoad },
  "one message is saved for retry": { gmail_retry: { "gmail:held-1": true } },
  "one message is in review": { gmail_retry_review: { "gmail:held-1": true } },
  "the mail rules changed": { gmail_policy_fingerprint: "old-policy" },
  "the safety scan changed": { credential_scanner_fingerprint: "old-scan" },
  "a first load is under way and has no history position yet": { history_id: undefined, gmail_recovery: recovery,
    gmail_batch_window: { ...parkedFirstLoad, from_history_id: null } },
  "all of it, as on a large mailbox after the update": afterUpdate,
};
const reread = (patch, run) => atRest(async x => {
  x.f.setState({ ...x.f.state(), ...patch });
  x.owned = dailyOwned(x.f.state());
  x.kept = () => assert.equal(dailyOwned(x.f.state()), x.owned, "the history position, walk, parked window, retries, removals and policy mark are as the daily left them");
  await run(x);
});

for (const [name, patch] of Object.entries(olderMailOpen)) test(`T4 older mail still open, ${name}: the newest mail is saved and the daily's place is untouched`, async () => reread(patch, async x => {
  x.newest = ["new-2", "new-1", "held-1", "known-1", "known-2"];
  const debt = Boolean(patch.gmail_retry || patch.gmail_retry_review);
  const result = await x.mail();
  // The message the daily holds for another try stays the daily's. Without that hold it is simply new mail.
  const fresh = debt ? ["new-1", "new-2"] : ["held-1", "new-1", "new-2"];
  // This turn saved new mail. Older retries and reviews stay visible and belong to the daily.
  assert.deepEqual([result.result, result.saved], ["saved", fresh.length], x.output);
  if (debt) {
    assert.equal(patch.gmail_retry ? result.held_for_retry : result.gmail_review_count, 1);
    assert.doesNotMatch(x.output, /Newest mail is current/u);
  }
  x.kept();
  const state = x.f.state();
  assert.equal(state.done["gmail:new-1"], "revision");
  assert.equal(state.done["gmail:new-2"], "revision");
  assert.deepEqual(x.f.calls.flat().sort(), fresh, "each new mail is written once");
  assert.equal(state.gmail_recent_window, undefined);
  assert.equal(state.gmail_recent_page, undefined);
  if (patch.gmail_sweep_pending) assert.deepEqual(state.gmail_sweep_pending, patch.gmail_sweep_pending, "the held re-read is still held");
  assert.equal(x.lists.length, 1);
  assert.deepEqual([x.f.historyReads, x.f.fullLists ?? 0, x.f.profileReads ?? 0, x.f.previews, x.f.forgotten], [0, 0, 0, 0, 0]);
  if (debt) assert.deepEqual(x.f.receipts, [], "a good pass says nothing over mail the daily still owes");
  else {
    const [opened, closed] = x.f.receipts;
    assert.equal(x.f.receipts.length, 2);
    assert.deepEqual([opened.status, closed.status], ["indexing", "ready"]);
    assert.deepEqual([closed.walk_complete, closed.complete_sweep, closed.provider_check_complete], [false, false, false],
      "the re-read is never called finished");
    assert.match(closed.detail, / catching up; .*; newest_mail=1; unreadable=0; more_history=1; withheld_for_secrets=0$/u);
    assert.match(x.output, /Newest mail is current\. Older mail is still being checked\./u);
  }
  // The next half hour finds nothing new: one list, nothing written, nothing said.
  const bytes = x.bytes(), receipts = x.f.receipts.length;
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle");
  assert.equal(x.bytes(), bytes);
  assert.equal(x.f.receipts.length, receipts);
  assert.equal(x.lists.length, 2);
  assert.ok(x.free());
}));

for (const [name, patch] of Object.entries({
  "the first load never started": { history_id: undefined },
  "the first load never started, and old rules are saved": { history_id: undefined, gmail_policy_fingerprint: "old-policy" },
})) test(`T4 not at rest, ${name}: no Google call, no record, no change`, async () => atRest(async x => {
  x.newest = ["new-1"];
  x.f.setState({ ...x.f.state(), ...patch });
  // With documents and no history position, both policy cases must list and save without starting the daily walk.
  const before = dailyOwned(x.f.state());
  const result = await x.mail();
  assert.deepEqual([result.result, result.saved, x.lists.length], ["saved", 1, 1]);
  assert.deepEqual(x.f.calls, [["new-1"]]);
  assert.equal(x.f.state().done["gmail:new-1"], "revision");
  assert.equal(dailyOwned(x.f.state()), before);
  assert.equal(x.f.historyReads, 0);
}));

test("T4 a finished but unsaved recent window never falls through to a history window", async () => atRest(async x => {
  x.f.setState({ ...x.f.state(), gmail_recent_window: { version: 1, from_history_id: "prior", to_history_id: "prior",
    policy_fingerprint: policy, mode: "history", policy_all: false, continuation: null, recovery: null, ids: ["known-1"], deleted_ids: [],
    removal_causes: {}, has_more: true, remaining_ids: ["known-1"], completed_batches: 0, last_processed_at: null } });
  const before = x.bytes();
  assert.equal((await x.mail()).result, "idle");
  assert.equal(x.f.historyReads, 0);
  x.untouched(before);
}));

test("T5 the daily's own newest-first call is unchanged", async () => atRest(async x => {
  x.newest = ["new-1", "known-1", "known-2"];
  x.f.options = { ingestNowMs: () => x.clock, dailyRecent: true, deferGmailRemovals: true, ingestDeadlineAt: x.clock + 45 * MINUTE };
  const first = await x.f.once();
  assert.equal(first.error, null, first.error?.stack);
  assert.equal(first.result.recent_pass, true);
  assert.deepEqual(x.f.calls, [["new-1"]]);
  assert.deepEqual([x.lists.length, x.f.historyReads], [1, 0]);
  assert.deepEqual(x.f.receipts.map(row => row.status), ["indexing", "ready"]);
  // With nothing unseen the daily goes on to its history window and saved-mail check.
  const second = await x.f.once();
  assert.equal(second.error, null, second.error?.stack);
  assert.equal(second.result.recent_pass, undefined);
  assert.deepEqual([x.lists.length, x.f.historyReads], [2, 1]);
  assert.equal(x.f.receipts.at(-1).walk_complete, true);
  assert.equal(x.f.receipts.length, 4);
}));

for (const waiter of ["daily-refresh", "update"]) test(`T6 a waiting ${waiter} gets the Brain after one message`, async () => atRest(async x => {
  x.newest = ["new-1", "new-2"];
  x.f.ingestOverrides = { batchStream: (files, prepare, options) => batchStream(files, prepare, { ...options, maxDocs: 1 }) };
  const respond = x.f.respond;
  let asked = 0;
  x.f.respond = docs => {
    if (!asked++) assert.throws(() => x.lock(waiter), { code: "brain_lifecycle_busy" });
    return respond(docs);
  };
  const first = await x.mail();
  assert.equal(first.result, "stepped_aside");
  assert.equal(x.f.calls.length, 1, "nothing more was sent once the other run was waiting");
  const [sent] = x.f.calls[0];
  const left = sent === "new-1" ? "new-2" : "new-1";
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids, [left]);
  assert.equal(x.f.receipts.at(-1).status, "ready");
  x.lock(waiter).release();
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "saved");
  assert.deepEqual(x.f.calls, [[sent], [left]], "nothing was sent twice");
}));

test("T6 a run asked to step aside before its first message still closes as catching up", async () => atRest(async x => {
  x.newest = ["new-1", "new-2"];
  const list = x.f.messagePage;
  x.f.messagePage = (...args) => { assert.throws(() => x.lock("update"), { code: "brain_lifecycle_busy" }); return list(...args); };
  const result = await x.mail();
  assert.equal(result.result, "stepped_aside");
  assert.equal(result.saved, 0);
  assert.equal(x.f.calls.length, 0);
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids.sort(), ["new-1", "new-2"]);
  const closed = x.f.receipts.at(-1);
  assert.equal(closed.status, "ready");
  assert.match(closed.detail, /catching up; .*; more_history=1; /u, "the owner's page reads this as catching up, not as needing help");
}));

test("T7 an update asks a Gmail run to step aside, and asks nobody else", async () => atRest(async x => {
  const note = lock => `${lock.path}.daily-waiting`;
  for (const waiter of ["update", "daily-refresh"]) {
    const mail = x.lock("ingest");
    assert.equal(mail.yieldRequested(), false);
    assert.throws(() => x.lock(waiter), { code: "brain_lifecycle_busy" });
    assert.equal(mail.yieldRequested(), true, `${waiter} left its note`);
    mail.release();
    const next = x.lock(waiter);
    assert.equal(existsSync(note(next)), false, `${waiter} cleared its note once in`);
    next.release();
    const load = x.lock("load");
    assert.throws(() => x.lock(waiter), { code: "brain_lifecycle_busy" });
    assert.equal(load.yieldRequested(), false);
    load.release();
  }
  const mail = x.lock("ingest");
  assert.throws(() => x.lock("load"), { code: "brain_lifecycle_busy" });
  assert.equal(mail.yieldRequested(), false);
  mail.release();
}));

for (const [name, seconds] of [["after some messages", 10], ["before its first message", 20]]) test(`T8 a slow mailbox ends at the limit ${name}, calmly, and lets go of the Brain`, async () => atRest(async x => {
  x.newest = Array.from({ length: 40 }, (_, i) => `slow-${i}`);
  x.f.onEnvelope = () => { x.clock += seconds * 1000; };
  const started = x.clock;
  const result = await x.mail();
  assert.equal(result.result, "saved");
  assert.ok(seconds === 10 ? result.saved > 0 && result.saved < 40 : result.saved === 0, `saved ${result.saved}`);
  assert.ok(x.clock - started <= 5 * MINUTE, `ran ${(x.clock - started) / 1000} s`);
  assert.equal(x.f.state().gmail_recent_window.remaining_ids.length, 40 - result.saved, "the rest is saved for the next start");
  // Running out of time is not a failure: the record must not turn the owner's Gmail line to "Needs you".
  const closed = x.f.receipts.at(-1);
  assert.equal(closed.status, "ready");
  assert.equal(closed.issue_code, undefined);
  assert.match(closed.detail, /catching up; .*; more_history=1; /u);
  assert.ok(x.free());
  // The next start goes on where this one stopped and sends nothing twice.
  x.f.onEnvelope = null;
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "saved");
  assert.equal(x.f.state().gmail_recent_window, undefined);
  assert.equal(new Set(x.f.calls.flat()).size, 40);
  assert.equal(x.f.calls.flat().length, 40);
}));

test("T9 every reason to stop ends quietly before the network", async t => atRest(async x => {
  x.newest = ["new-1"];
  const manifest = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  const save = change => writeFileSync(x.f.manifestPath, JSON.stringify({ ...manifest, ...change }));
  const off = join(dirname(x.f.manifestPath), ".brain-mail-refresh-off");
  const at = (hour, minute) => () => new Date(2026, 11, 22, hour, minute, 0).getTime();
  const before = x.bytes();
  const stops = async (word, over = {}) => {
    const result = await x.mail(over);
    assert.equal(result.result, word);
    assert.notEqual(result.status, "failed", "a mail run never ends as a failed command");
    assert.equal(x.lists.length, 0, word);
    x.untouched(before);
  };
  writeFileSync(off, ""); await stops("off"); rmSync(off);
  await stops("off", { on: false });
  save({ operations: { daily_refresh: { enabled: false } } }); await stops("daily_off");
  save({ corpora: { gmail: { enabled: false } } }); await stops("no_gmail");
  save({ operations: { cloud_google_enabled: true } }); await stops("cloud");
  save({});
  await stops("stale", { expectedHash: `sha256:${"0".repeat(64)}` });
  await stops("update", { readTransaction: () => ({ phase: "paused" }) });
  await stops("update", { readTransaction: () => { throw new Error("unreadable"); } });
  for (const now of [at(8, 48), at(8, 59), at(9, 0), at(9, 1)]) await stops("daily_soon", { now });
  const load = x.lock("load");
  await stops("busy");
  load.release();
  writeFileSync(x.f.manifestPath, "{");
  assert.equal((await refresh.runMailRefresh(x.f.manifestPath, x.options)).result, "failed");
}));

test("T9 a failure waits longer each time, and an offline computer simply tries again", async () => atRest(async x => {
  x.newest = ["new-1"];
  let failure = Object.assign(new Error("private provider words"), { needsReauth: true });
  x.f.messagePage = () => { x.lists.push(1); throw failure; };
  const before = x.bytes();
  assert.equal((await x.mail()).result, "failed");
  x.untouched(before);
  assert.doesNotMatch(x.log(), /private provider words/u);
  const calls = [];
  for (let slot = 1; slot <= 16; slot++) {
    x.clock += 30 * MINUTE;
    if (new Date(x.clock).getHours() === 8 || new Date(x.clock).getHours() === 9) break;
    const seen = x.lists.length;
    await x.mail();
    calls.push(x.lists.length > seen ? 1 : 0);
  }
  assert.deepEqual(calls.slice(0, 15), [1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1], "30 min, 1 h, 2 h, 4 h");
  // A finished daily clears the wait.
  refresh.clearMailRefreshWait({ id: x.id() }, x.options);
  failure = Object.assign(new Error("offline"), { code: "NETWORK_UNREACHABLE", supportCode: "NETWORK_UNREACHABLE" });
  for (let slot = 0; slot < 3; slot++) {
    const seen = x.lists.length;
    assert.equal((await x.mail()).result, "offline");
    assert.equal(x.lists.length, seen + 1);
    x.clock += 30 * MINUTE;
  }
}));

test("T9 another Google reader on this computer is a busy Brain, not a failure", async t => atRest(async x => {
  // The real lease gives the sentence; the mail run must read exactly that one as busy.
  const root = scratch(t);
  const other = join(root, "other.manifest.json");
  writeFileSync(other, "{}");
  const held = acquireSourceIngestLock({ manifestPath: other, sourceName: "gmail", home: root });
  let sentence;
  try { acquireSourceIngestLock({ manifestPath: other, sourceName: "gmail", home: root }); }
  catch (error) { sentence = error.message; }
  finally { held.release(); }
  assert.match(sentence, /already running on this computer/u);
  for (let slot = 0; slot < 3; slot++) {
    const result = await x.mail({ brainModule: { cmdIngestRemote: async () => { throw new Error(sentence); } } });
    assert.equal(result.result, "busy", "no growing wait after a busy Google reader");
    x.clock += 30 * MINUTE;
  }
  assert.ok(x.free());
}));

test("T9 a run that could not save one message says so in its log", async () => atRest(async x => {
  x.newest = ["new-2", "new-1", "known-1", "known-2"];
  x.f.respond = docs => new Response(JSON.stringify({ results: docs.map(doc => doc.source_id.startsWith("new-1")
    ? { source_id: doc.source_id, status: "failed", error: "synthetic" } : { source_id: doc.source_id, status: "created", chunks: 1 }) }), { status: 200 });
  const result = await x.mail();
  assert.equal(result.result, "held");
  assert.match(x.log(), /^\S+ held saved=1 /mu);
  // That message waits for the daily. Later starts leave it alone and still bring in newer mail.
  x.f.respond = docs => new Response(JSON.stringify({ results: docs.map(doc => ({ source_id: doc.source_id, status: "created", chunks: 1 })) }), { status: 200 });
  const held = x.f.state().gmail_retry, sent = x.f.calls.length;
  assert.deepEqual(Object.keys(held), ["gmail:new-1"]);
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle");
  assert.equal(x.f.calls.length, sent);
  x.newest = ["new-3", ...x.newest];
  x.clock += 30 * MINUTE;
  const next = await x.mail();
  // The later save succeeded while the earlier failure still waits for the daily.
  assert.deepEqual([next.result, next.saved, next.held_for_retry], ["saved", 1, 1]);
  assert.match(x.log(), /^\S+ saved saved=1 .*held_for_retry=1/mu);
  assert.doesNotMatch(x.output, /Newest mail is current/u);
  assert.deepEqual(x.f.calls.slice(sent), [["new-3"]]);
  assert.deepEqual(x.f.state().gmail_retry, held, "the retry is the daily's to clear");
}));

test("T9 a start after sleep lets a waking daily go first", async () => atRest(async x => {
  await x.mail();
  assert.deepEqual(x.sleeps, [], "an on-time start does not wait");
  x.clock = new Date(2026, 11, 22, 14, 52, 0).getTime();
  assert.equal((await x.mail()).result, "idle");
  assert.deepEqual(x.sleeps, [90_000]);
}));

test("T9 the installed command reaches the mail run and exits 0; other words are still refused", { skip: process.platform !== "darwin" }, async () => atRest(async x => {
  const start = (...args) => spawnSync(process.execPath, [RUNNER, "run", x.f.manifestPath, ...args], {
    encoding: "utf8", env: { HOME: x.home, PATH: "/usr/bin:/bin", BRAIN_NO_WRANGLER_LOGIN: "1" } });
  const stale = start("--mail-definition-hash", `sha256:${"0".repeat(64)}`);
  assert.equal(stale.status, 0, stale.stderr);
  assert.equal(stale.stdout + stale.stderr, "");
  assert.equal(existsSync(join(x.home, ".brain", "logs")), false, "no daily record was made");
  const other = start("--other-definition-hash", `sha256:${"0".repeat(64)}`);
  assert.equal(other.status, 1);
}));

/** launchd as this module sees it: files on disk, a loaded set and a disabled set. */
function launchd(home) {
  const seen = { loaded: new Set(), disabled: new Set(), running: new Set(), calls: [] };
  const answer = (status, stdout = "") => ({ status, stdout, stderr: "" });
  seen.spawn = (command, args) => {
    assert.equal(command, "/bin/launchctl");
    seen.calls.push(args[0]);
    const name = String(args[1]).split("/").at(-1);
    if (args[0] === "print-disabled") return answer(0, `disabled services = {\n${[...seen.disabled].map(label => `\t"${label}" => disabled\n`).join("")}}\n`);
    if (args[0] === "print") return seen.loaded.has(name) ? answer(0, seen.running.has(name) ? "\tstate = running\n" : "\tstate = not running\n") : answer(113);
    if (args[0] === "bootout") { seen.loaded.delete(name); return answer(0); }
    assert.equal(args[0], "bootstrap");
    assert.equal(args[1], "gui/501");
    seen.loaded.add(/<key>Label<\/key><string>([^<]+)</u.exec(readFileSync(args[2], "utf8"))[1]);
    return answer(0);
  };
  seen.path = label => join(home, "Library", "LaunchAgents", `${label}.plist`);
  return seen;
}

const taskManifest = { client: { slug: "fixture" }, brain: { domain: "fixture.invalid" }, corpora: { gmail: { enabled: true } },
  operations: { daily_refresh: { enabled: true, cron: "20 9 * * *" } } };
const gmailPlan = identity => ({ identity, sources: [{ key: "gmail", run_key: "gmail", class: "machine-pull", owner: "daily-task", status: "ready", source_names: ["gmail"] }] });

test("T10 the Mac task is its own small task and never looks like the daily one", t => {
  const home = scratch(t);
  const path = join(home, "it's & mine.json");
  writeFileSync(path, JSON.stringify(taskManifest));
  const options = { home, uid: 501, platform: "darwin" };
  const task = refresh.buildMailRefreshTask(taskManifest, path, options);
  const id = dailyRefreshIdentity(taskManifest, "uid:501").id;
  assert.equal(task.label, `com.financialbrain.mail.${id}`);
  assert.doesNotMatch(task.label, /daily/iu);
  const keys = [...task.serialized.matchAll(/<key>([^<]+)<\/key>/gu)].map(match => match[1]);
  assert.deepEqual([...new Set(keys)], ["Label", "ProgramArguments", "StartCalendarInterval", "Minute", "RunAtLoad", "ProcessType"]);
  assert.deepEqual([...task.serialized.matchAll(/<integer>(\d+)<\/integer>/gu)].map(match => Number(match[1])), [5, 35]);
  assert.match(task.serialized, /<key>RunAtLoad<\/key><false\/>/u);
  assert.deepEqual(task.program.slice(2), ["run", path, "--mail-definition-hash", task.definition_hash]);
  if (process.platform === "darwin") {
    const lint = spawnSync("/usr/bin/plutil", ["-lint", "-"], { input: task.serialized, encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  }
  // Put it where the daily's file goes: the daily's own check refuses it.
  const plan = { identity: dailyRefreshIdentity(taskManifest, "uid:501"), cron: "20 9 * * *", manifest_path: path, max_runtime_minutes: 45 };
  const daily = join(home, "Library", "LaunchAgents", `com.financialbrain.daily.${id}.plist`);
  mkdirSync(dirname(daily), { recursive: true });
  writeFileSync(daily, task.serialized);
  assert.throws(() => statusDailyRefreshSchedule(plan, { ...options, spawn: launchd(home).spawn }), /foreign schedule/u);
});

test("T10 the task is installed once, repaired, left off when the owner turned it off, and removed", t => {
  const home = scratch(t);
  const path = join(home, "brain.manifest.json");
  writeFileSync(path, JSON.stringify(taskManifest));
  const mac = launchd(home);
  const options = { home, uid: 501, platform: "darwin", spawn: mac.spawn };
  const identity = dailyRefreshIdentity(taskManifest, "uid:501");
  const plan = gmailPlan(identity);
  const label = `com.financialbrain.mail.${identity.id}`;
  const file = mac.path(label);
  const ensure = (over = {}) => refresh.ensureMailRefreshSchedule(path, plan, { ...options, ...over }).state;

  assert.equal(ensure({ platform: "win32" }), "not_on_this_computer");
  assert.deepEqual(mac.calls, []);
  assert.equal(ensure(), "installed");
  assert.ok(mac.loaded.has(label));
  const text = readFileSync(file, "utf8");
  mac.calls.length = 0;
  assert.equal(ensure(), "unchanged");
  assert.deepEqual(mac.calls.filter(call => ["bootout", "bootstrap"].includes(call)), []);
  assert.equal(readFileSync(file, "utf8"), text);

  // A new daily time moves the two minutes; a run in progress is left to finish.
  writeFileSync(path, JSON.stringify({ ...taskManifest, operations: { daily_refresh: { enabled: true, cron: "0 7 * * *" } } }));
  mac.running.add(label);
  assert.equal(ensure(), "running");
  assert.equal(readFileSync(file, "utf8"), text);
  mac.running.clear();
  assert.equal(ensure(), "installed");
  assert.match(readFileSync(file, "utf8"), /<integer>15<\/integer>[\s\S]*<integer>45<\/integer>/u);

  mac.disabled.add(label); mac.loaded.delete(label); mac.calls.length = 0;
  assert.equal(ensure(), "disabled");
  assert.equal(mac.calls.includes("bootstrap"), false);
  mac.disabled.clear();

  // Off for this Brain, off for everyone, or Gmail no longer read by the daily.
  const off = join(home, ".brain-mail-refresh-off");
  assert.equal(ensure(), "installed");
  writeFileSync(off, ""); assert.equal(ensure(), "removed"); rmSync(off);
  assert.equal(existsSync(file), false);
  assert.equal(mac.loaded.has(label), false);
  assert.equal(ensure(), "installed");
  assert.equal(ensure({ on: false }), "removed");
  assert.equal(ensure(), "installed");
  assert.equal(refresh.ensureMailRefreshSchedule(path, { ...plan, sources: [{ ...plan.sources[0], selection: "held" }] }, options).state, "removed");
  assert.equal(ensure({ on: false }), "absent");

  // Somebody else's file, or a link, is never touched.
  writeFileSync(file, "<plist>mine</plist>");
  mac.calls.length = 0;
  assert.equal(ensure(), "foreign");
  assert.equal(refresh.removeMailRefreshSchedule(identity, options).state, "foreign");
  assert.equal(readFileSync(file, "utf8"), "<plist>mine</plist>");
  rmSync(file); symlinkSync(join(home, "elsewhere"), file);
  assert.equal(ensure(), "foreign");
  assert.deepEqual(mac.calls.filter(call => ["bootout", "bootstrap"].includes(call)), []);
  rmSync(file);
  assert.equal(ensure({ spawn: () => { throw new Error("launchctl is unavailable"); } }), "failed");
});

test("T10 daily off removes the mail task", async t => {
  const home = scratch(t);
  const path = join(home, "brain.manifest.json");
  writeFileSync(path, JSON.stringify(taskManifest));
  const mac = launchd(home);
  const identity = dailyRefreshIdentity(taskManifest, "uid:501");
  const native = { home, uid: 501, spawn: mac.spawn };
  assert.equal(refresh.ensureMailRefreshSchedule(path, gmailPlan(identity), { ...native, platform: "darwin" }).state, "installed");
  await cmdScheduleAllConfigured(path, "remove", { platform: "darwin", quiet: true, lifecycleLockHeld: true, syncSourceExpectations: false,
    planDailyRefresh: async () => ({ ...gmailPlan(identity), ready: true, enabled: false, cron: "20 9 * * *", timezone: "UTC", manifest_path: path,
      max_runtime_minutes: 45, timezone_matches_machine: true, unsupported_sources: 0 }),
    schedulerAdapter: { read: () => null, remove: () => {} }, schedulerOptions: native, readSourceInventory: async () => ({ sources: [] }) });
  assert.equal(existsSync(mac.path(`com.financialbrain.mail.${identity.id}`)), false);
  assert.equal(mac.loaded.size, 0);
});

test("T10 only a scheduled daily puts the mail task in place", async t => {
  const home = scratch(t);
  const path = join(home, "brain.manifest.json");
  writeFileSync(path, JSON.stringify(taskManifest));
  const mac = launchd(home);
  const identity = dailyRefreshIdentity(taskManifest, "uid:501");
  const plan = { ...gmailPlan(identity), ready: true, enabled: true, cron: "20 9 * * *", timezone: "America/Phoenix", manifest_path: path,
    manifest_path_hash: "path", manifest_content_hash: "content", source_plan_hash: "plan", max_runtime_minutes: 45 };
  const definitionOptions = { platform: "darwin", nodePath: process.execPath, runnerPath: RUNNER, brainPath: RUNNER };
  const definition = buildDailyRefreshDefinition(plan, definitionOptions);
  const daily = over => runDailyRefreshCli(path, { home, platform: "darwin", principal: "uid:501", silent: true, definitionOptions,
    brainModule: {}, buildPlan: async () => plan, expectedDefinitionHash: definition.definition_hash,
    schedulerAdapter: { read: () => ({ exists: true, owned: true, enabled: true, loaded: true, definition }) },
    imessageRepair: { repair: async () => null }, imessageSchedulerOptions: { launchctl: () => ({ status: 113, stdout: "" }) },
    acquireLock: () => ({ assertOwned: () => true, release: () => {} }), runSource: async () => ({ status: "complete" }),
    runBankFeed: async () => null, readFreshness: async () => ({}), readUpdateTransaction: () => null, writeReceipt: () => {},
    writeFailureLog: () => {}, mailRefresh: { home, uid: 501, spawn: mac.spawn }, ...over });
  const file = mac.path(`com.financialbrain.mail.${identity.id}`);
  await daily({ expectedDefinitionHash: undefined });
  assert.equal(existsSync(file), false, "a daily run by hand does not add a task");
  await daily({ mailRefresh: undefined });
  assert.equal(existsSync(file), false);
  const result = await daily();
  assert.equal(existsSync(file), true);
  assert.ok(mac.loaded.has(`com.financialbrain.mail.${identity.id}`));
  // The pass over older files afterwards goes by exactly these words.
  assert.deepEqual([result.kind, result.sources.map(row => row.source), Number.isFinite(Date.parse(result.started_at))], ["daily_refresh", ["gmail"], true]);
});

test("T11 mail from 40 minutes ago is the newest email, with no daily run", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: SLOT });
  const product = await createProductFixture({ env: { BRAIN_TIMEZONE: "UTC" } });
  t.after(() => product.close());
  const headers = { "X-Admin-Key": product.env.ADMIN_KEY };
  const mail = (id, minutes, title) => ({ source_type: "gmail", source_id: id, title,
    content: `From: <sender@example.invalid>\nSubject: ${title}\n\nPlease see the winter schedule.`,
    occurred_at: new Date(SLOT - minutes * MINUTE).toISOString(), date_source: "gmail_internal", date_reliable: true,
    text_source: "native", text_reliable: true,
    metadata: { category: "gmail", extracted_as: "gmail", labels: ["INBOX"], evidence_lineage: { version: 1, kind: "source_record" } } });
  const ingest = docs => product.post("/api/admin/brain/ingest/batch", { docs }, headers);
  const ask = async () => {
    const response = await product.post("/api/rag/think", { q: "What is my newest email?" }, headers);
    assert.equal(response.status, 200);
    return response.json();
  };
  await atRest(async x => {
    product.raw(`INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready','2026-01-01',86400)`);
    assert.equal((await ingest([mail("known-1", 5 * 60, "This morning's note")])).status, 200);
    assert.match((await ask()).answer, /This morning's note/u);
    x.f.customEnvelope = id => ({ version: "revision", envelope: mail(id, 40, "Winter schedule moved") });
    x.f.respond = ingest;
    // This morning's finished daily, then the mail run, each with its records.
    const post = async () => { for (const receipt of x.f.receipts.splice(0)) assert.equal(
      (await product.post("/api/admin/brain/source-receipt", receipt, headers)).status, 200); };
    x.newest = ["known-1", "known-2"];
    t.mock.timers.setTime(SLOT - 5 * 60 * MINUTE);
    x.f.options = { ingestNowMs: Date.now, ingestDeadlineAt: Date.now() + 45 * MINUTE, deferGmailRemovals: true };
    assert.equal((await x.f.once()).error, null);
    await post();
    t.mock.timers.setTime(SLOT);
    x.newest = ["new-1", "known-1", "known-2"];
    x.f.history = () => assert.fail("the daily's history read is not part of a mail run");
    assert.equal((await x.mail()).result, "saved");
    await post();
    const answer = await ask();
    t.diagnostic("FULL ANSWER: " + JSON.stringify({ answer: answer.answer, gaps: answer.gaps }));
    t.diagnostic("ANSWER: " + answer.answer.split("\n")[0]);
    assert.match(answer.answer.split("\n")[0], /Winter schedule moved/u);
    assert.deepEqual(answer.citations.map(row => row.ref), ["new-1"]);
    assert.ok(Date.now() - Date.parse(answer.citations[0].ts) < 60 * MINUTE);
    assert.doesNotMatch(answer.answer, /could not|haven.t found/iu);
  });
});

test('the half-hourly pass saves 16 bodies before all 16 files without listing old attachments', async () => atRest(async x => {
  const {read,csv} = await import('./helpers/gmail-attachment-fixtures.mjs');
  const fresh = Array.from({length:16},(_,i)=>'arrival-'+i);
  x.newest = [...fresh,'known-1'];
  const pages = [];
  x.extra.gmail = {
    GMAIL_ATTACHMENT_POLICY_VERSION:1,
    listMessagePage:async (_,options) => {
      pages.push(options.query);
      return {ids:options.query.includes('has:attachment') ? ['older'] : x.newest,nextPageToken:null};
    },
    messagePolicy:async () => ({allowed:true}),
    toEnvelope:async (_,id,options) => read([csv], {id,...options}),
  };
  const result = await x.mail();
  assert.equal(result.result,'saved');
  assert.deepEqual(x.f.calls.flat().slice(0,16),fresh);
  assert.equal(result.saved,16);
  assert.equal(x.f.calls.flat().length,32);
  assert.equal(pages.length,1);
  assert.equal(x.f.state().history_id,'prior');
  assert.equal(x.f.state().gmail_attachment_backfill,undefined);
}));

// ---- T12: the half-hour check while the daily still owes older mail --------

const once = (list, message) => assert.equal(new Set(list).size, list.length, message);
/** One daily Gmail window, as the daily runs it after its newest-first pass. */
const dailyWindow = async x => {
  x.f.options = { ...x.extra, ingestDeadlineAt: x.clock + 45 * MINUTE, deferGmailRemovals: true };
  const daily = await x.f.once();
  assert.equal(daily.error, null, daily.error?.stack);
  return daily;
};

test("T12 the daily afterwards counts that mail as done under the new rules: no second read, no second write, no gap", async () => reread({ gmail_policy_fingerprint: "old-policy" }, async x => {
  x.newest = ["new-2", "new-1", "known-1", "known-2"];
  assert.equal((await x.mail()).result, "saved");
  x.kept();
  const proofs = x.f.state().gmail_accepted_parts;
  for (const id of ["new-1", "new-2"]) assert.equal(proofs[`gmail:${id}`].policy_fingerprint, policy, "saved under the rules of today");
  for (const list of [x.f.calls, x.f.reads]) list.length = 0;
  // A third mail arrives between the two. The daily's re-read finds it by itself.
  x.newest = ["new-3", ...x.newest];
  let state, turns = 0;
  do { state = (await dailyWindow(x)).state; } while (++turns < 6 && state.gmail_policy_fingerprint !== policy);
  assert.equal(state.gmail_policy_fingerprint, policy, "the re-read finished, and only the daily finished it");
  assert.ok(!state.gmail_recovery && !state.gmail_batch_window);
  assert.ok(!x.f.reads.some(id => ["new-1", "new-2"].includes(id)), "not read again");
  assert.ok(!x.f.calls.flat().some(id => ["new-1", "new-2"].includes(id)), "not written again");
  assert.deepEqual(x.f.calls.flat().filter(id => id === "new-3"), ["new-3"]);
  for (const id of x.newest) assert.ok(state.done[`gmail:${id}`] && x.f.stored.has(`gmail:${id}`), id);
  assert.equal(x.f.forgotten, 0);
}));

test("T12 a stop after any save loses nothing, doubles nothing and leaves the daily's place alone", async () => {
  const fresh = Array.from({ length: 5 }, (_, i) => `new-${i}`);
  for (let stopAfter = 1, finished = false; !finished; stopAfter++) {
    assert.ok(stopAfter < 60, "the run comes to an end");
    await reread(afterUpdate, async x => {
      x.newest = [...fresh, "known-1", "known-2"];
      let saves = 0;
      x.f.beforeSave = () => { if (++saves > stopAfter) throw Object.assign(new Error("synthetic stop"), { code: "EIO" }); };
      const stopped = await x.mail();
      finished = saves <= stopAfter;
      x.kept();
      if (!finished) assert.notEqual(stopped.result, "saved", `stop after save ${stopAfter}`);
      x.f.beforeSave = null;
      // A failed run waits one turn, then goes on where the saved state is.
      for (let turn = 0; turn < 4; turn++) { x.clock += 30 * MINUTE; await x.mail(); }
      x.kept();
      const state = x.f.state();
      for (const id of fresh) assert.ok(state.done[`gmail:${id}`] && x.f.stored.has(`gmail:${id}`), `${id} after a stop behind save ${stopAfter}`);
      // A stop behind the last mail can leave the emptied window: no mail waits in it.
      assert.deepEqual([state.gmail_recent_window?.remaining_ids ?? [], state.gmail_recent_page], [[], undefined]);
      assert.deepEqual(state.gmail_sweep_pending, { blocked: true });
      const sent = x.f.calls.flat();
      // A stop between the Brain's answer and the local save sends that one mail once more; the Brain keeps one copy.
      for (const id of fresh) assert.ok(sent.filter(sentId => sentId === id).length <= 2, id);
      assert.ok(sent.every(id => fresh.includes(id)), "nothing older was sent");
      assert.equal((await x.mail({ now: () => x.clock + 30 * MINUTE })).result, "idle");
      assert.ok(x.free());
    });
  }
});

test("T12 busy is only for this half hour: the next one saves, and nothing stays locked", async () => reread(afterUpdate, async x => {
  x.newest = ["new-1", "known-1", "known-2"];
  const before = x.bytes();
  for (const holder of ["daily-refresh", "load"]) {
    const held = x.lock(holder);
    assert.equal((await x.mail()).result, "busy");
    held.release();
    x.clock += 30 * MINUTE;
  }
  assert.equal(x.lists.length, 0);
  x.untouched(before);
  assert.equal(existsSync(join(x.home, ".brain", "mail-refresh", `${x.id()}.json`)), false, "busy never makes the next start wait");
  // Two mail tasks at once: the second finds the Brain taken while the first is inside it.
  const respond = x.f.respond;
  let second;
  x.f.respond = async docs => { second ??= await x.mail(); return respond(docs); };
  const first = await x.mail();
  assert.deepEqual([first.result, first.saved, second.result], ["saved", 1, "busy"]);
  assert.deepEqual(x.f.calls, [["new-1"]]);
  x.kept();
  assert.ok(x.free());
}));

test("T12 a daily that starts in the middle gets the Brain after one message and finds its place as it left it", async () => reread(afterUpdate, async x => {
  x.newest = ["new-1", "new-2", "known-1", "known-2"];
  x.f.ingestOverrides = { batchStream: (files, prepare, options) => batchStream(files, prepare, { ...options, maxDocs: 1 }) };
  const respond = x.f.respond;
  let asked = 0;
  x.f.respond = docs => {
    if (!asked++) assert.throws(() => x.lock("daily-refresh"), { code: "brain_lifecycle_busy" });
    return respond(docs);
  };
  const first = await x.mail();
  assert.deepEqual([first.result, first.saved], ["stepped_aside", 1]);
  x.kept();
  const [sent] = x.f.calls[0];
  const left = sent === "new-1" ? "new-2" : "new-1";
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids, [left]);
  assert.doesNotMatch(x.f.receipts.at(-1).detail ?? "", /newest_mail=1/u, "one new mail still waits");
  x.lock("daily-refresh").release();
  // The daily's own newest-first pass takes the mail that was left, once.
  x.f.options = { ...x.extra, dailyRecent: true, ingestDeadlineAt: x.clock + 45 * MINUTE, deferGmailRemovals: true };
  const daily = await x.f.once();
  assert.equal(daily.error, null, daily.error?.stack);
  assert.deepEqual(x.f.calls, [[sent], [left]], "nothing was sent twice");
  x.kept();
  assert.equal(daily.state.gmail_recent_window, undefined);
}));

test("T12 mail that is gone, mail the rules leave out and mail with a secret are settled once and hold the re-read", async () => reread({ gmail_recovery: recovery }, async x => {
  const secret = ["PRIVATE-CONTENT-SENTINEL", ["sk", "proj", "A7".repeat(20)].join("-")].join(" ");
  assert.ok(credentialRefusalOf({ content: secret }));
  x.newest = ["new-1", "gone-1", "ruled-out-1", "secret-1", "known-1", "known-2"];
  x.f.policy = id => id === "gone-1" ? { allowed: false, skip: { path: id, id, reason: "gone" }, source_deleted: true, removal_cause: "explicit_deletion", cursor_blocking: false }
    : id === "ruled-out-1" ? { allowed: false, policy_skip: true, removal_cause: "scope_or_filter_change", skip: { reason: "synthetic policy" } } : { allowed: true };
  x.f.content = id => id === "secret-1" ? secret : null;
  const result = await x.mail();
  assert.equal(result.saved, 1, x.output);
  x.kept();
  const state = x.f.state();
  assert.deepEqual([...x.f.stored], ["gmail:new-1"], "only the good mail is in the Brain");
  for (const id of ["ruled-out-1", "secret-1"]) assert.ok(state.skipped[`gmail:${id}`], id);
  assert.equal(state.done["gmail:gone-1"], undefined);
  const closed = x.f.receipts.at(-1);
  assert.deepEqual([closed.status, closed.docs_refused, closed.complete_sweep], ["ready", 1, false]);
  assert.deepEqual(state.gmail_sweep_pending, { blocked: true }, "a refusal holds the re-read; it can never finish it");
  assert.doesNotMatch(JSON.stringify([x.f.receipts, x.log()]), /PRIVATE-CONTENT-SENTINEL|sk-proj/u);
  assert.equal(x.f.forgotten, 0, "nothing was taken out of the Brain");
  // Settled: the next half hour asks for none of them again.
  const reads = x.f.policyReads.length;
  x.newest = x.newest.filter(id => id !== "gone-1");
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle");
  assert.equal(x.f.policyReads.length, reads);
}));

test("T12 a mail saved in a half hour and trashed before the daily is still taken out by the daily's own removal check", async () => reread({}, async x => {
  // At rest and during a re-read the removal has the same owner: the daily's history and its review.
  x.newest = ["new-1", "known-1", "known-2"];
  assert.equal((await x.mail()).result, "saved");
  x.newest = ["known-1", "known-2"];
  x.f.history = () => ({ ids: [], deletedIds: ["new-1"], removal_causes: { "new-1": "explicit_deletion" }, historyId: "later", hasMore: false });
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle", "the half-hour check never decides a removal");
  assert.equal(x.f.state().gmail_owner_removals, undefined);
  const daily = await dailyWindow(x);
  assert.equal(daily.state.gmail_owner_removals["gmail:new-1"], "explicit_deletion", "the removal reached the owner's review");
  assert.equal(daily.state.history_id, "later");
}));

test("T12 more than 50 new mails, and a list that changes while it is read, are all saved once", async () => reread(afterUpdate, async x => {
  const fresh = Array.from({ length: 120 }, (_, i) => `new-${String(i).padStart(3, "0")}`);
  const box = [...fresh, "known-1", "known-2"];
  let era = 0;
  x.f.messagePage = (_token, options) => {
    x.lists.push(options);
    const [at, from] = options.pageToken ? options.pageToken.split("|") : [String(era), null];
    if (Number(at) !== era) throw Object.assign(new Error("synthetic refused page mark"), { name: "DriveError", status: 400, providerStatus: 400, providerReason: "invalidArgument" });
    const start = from ? box.indexOf(from) + 1 : 0;
    const ids = box.slice(start, start + options.pageSize);
    return { ids, nextPageToken: start + options.pageSize < box.length ? `${era}|${ids.at(-1)}` : null };
  };
  // Each mail takes a while, so one half hour cannot hold them all; and two more arrive on the way.
  x.f.onEnvelope = () => { x.clock += 4000; };
  let result, turns = 0;
  do {
    result = await x.mail();
    x.kept();
    if (turns === 0) { box.unshift("late-2", "late-1"); era++; }
    x.clock = SLOT + ++turns * 30 * MINUTE;
  } while (turns < 12 && result.result !== "idle");
  assert.equal(result.result, "idle", "the list came to its end");
  assert.ok(turns > 2, "it took more than one half hour");
  const sent = x.f.calls.flat();
  once(sent, "no mail was stored twice");
  assert.deepEqual([...sent].sort(), ["late-1", "late-2", ...fresh].sort(), "nothing was lost");
  const state = x.f.state();
  assert.deepEqual([state.gmail_recent_window, state.gmail_recent_page], [undefined, undefined]);
  assert.deepEqual(state.gmail_sweep_pending, { blocked: true });
}));

test("T12 going back a version: the half-hour check adds no new kind of saved state", async () => reread(afterUpdate, async x => {
  // The prior release reads every field below already. A mail left waiting is in the same
  // window and under the same page mark that its own daily pass uses.
  const known = new Set([...Object.keys(x.f.state()), "gmail_accepted_parts", "gmail_last_batch_at", "gmail_recent_window", "gmail_recent_page",
    "gmail_attachment_messages", "unread_inputs", "ingest_pending_families"]);
  x.newest = ["new-3", "new-2", "new-1", "known-1", "known-2"];
  x.f.onEnvelope = () => { x.clock += 2 * MINUTE; };
  await x.mail();
  const paused = x.f.state();
  assert.ok(paused.gmail_recent_window?.remaining_ids.length, "some mail is left for the next run");
  assert.deepEqual(Object.keys(paused).filter(key => !known.has(key)), []);
  assert.deepEqual(Object.keys(paused.gmail_recent_window).sort(), [...Object.keys(parkedFirstLoad), "inventory", "paged", "policy_results"].sort());
  x.kept();
}));

test("T12 on Windows, where there is no half-hour task, the new-mail check inside a long daily saves during a re-read too", async () => atRest(async x => {
  await withOlderFiles(x, 100);
  x.f.setState({ ...x.f.state(), ...afterUpdate });
  // The count of waiting files is tied to the saved file it was read from.
  const file = lstatSync(x.statePath), counts = `${x.statePath}.gmail-counts`;
  writeFileSync(counts, JSON.stringify({ ...JSON.parse(readFileSync(counts, "utf8")), size: file.size, mtime: file.mtimeMs, ino: file.ino }));
  const owned = dailyOwned(x.f.state());
  const manifest = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  writeFileSync(x.f.manifestPath, JSON.stringify({ ...manifest, operations: { daily_refresh: { max_runtime_minutes: 180 } } }));
  const saved = new Map();
  let fileReads = 0, arrived = 0;
  x.onFile = () => {
    x.clock += 2 * MINUTE;
    if (++fileReads % 10 === 0) x.newest = [`new-${++arrived}@${x.clock}`, ...x.newest];
  };
  x.onMail = id => { if (id.startsWith("new-")) saved.set(id, x.clock); };
  const files = await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), { ...x.options, platform: "win32" });
  assert.ok(files > 60, `${files} older files`);
  assert.ok(saved.size >= arrived - 2 && saved.size >= 5, `${saved.size} of ${arrived} new mails`);
  for (const [id, at] of saved) assert.ok(at - Number(id.split("@")[1]) <= 32 * MINUTE, `${id} waited ${(at - Number(id.split("@")[1])) / MINUTE} minutes`);
  once(x.f.calls.flat(), "no mail and no file was stored twice");
  assert.equal(dailyOwned(x.f.state()), owned, "older files and new mail both leave the daily's place alone");
  assert.ok(x.free());
}));

for (const arrived of [true, false]) test(`T12 the daily says the same after its own newest-first pass${arrived ? "" : " that found nothing new"}, and never once the re-read is done`, async () => reread({ gmail_policy_fingerprint: "old-policy" }, async x => {
  if (arrived) x.newest = ["new-1", ...x.newest];
  const turn = {}, details = [];
  const window = async first => {
    x.f.options = { ...x.extra, dailyRecent: first, gmailAttachmentTurn: turn, ingestDeadlineAt: x.clock + 45 * MINUTE, deferGmailRemovals: true };
    const run = await x.f.once();
    assert.equal(run.error, null, run.error?.stack);
    details.push(run.receipt.detail);
    return run.state;
  };
  let state = await window(true), turns = 0;
  while (++turns < 6 && state.gmail_policy_fingerprint !== policy) state = await window(false);
  assert.equal(state.gmail_policy_fingerprint, policy);
  await window(false);
  assert.ok(details.length >= 3, details.join("\n"));
  for (const detail of details.slice(0, -1)) assert.match(detail, / catching up; .*; newest_mail=1; unreadable=0; more_history=1; /u);
  assert.match(details.at(-1), / sync completed; /u);
  assert.doesNotMatch(details.at(-1), /newest_mail/u, "at rest there is no older mail to check");
  once(x.f.calls.flat(), "no mail was stored twice");
}));

test("T12 at rest nothing new is said: a half hour that must report keeps the words it had", async () => atRest(async x => {
  const secret = ["PRIVATE-CONTENT-SENTINEL", ["sk", "proj", "A7".repeat(20)].join("-")].join(" ");
  x.newest = ["secret-1", "new-1", "known-1", "known-2"];
  x.f.content = id => id === "secret-1" ? secret : null;
  assert.equal((await x.mail()).result, "saved");
  assert.equal(x.f.receipts.length, 2);
  assert.doesNotMatch(JSON.stringify(x.f.receipts) + x.output, /newest_mail|Newest mail is current/u);
}));

test("T12 the owner's Gmail line says what is true while older mail is checked", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: SLOT - 5 * 60 * MINUTE });
  const product = await createProductFixture();
  t.after(() => product.close());
  await reread({ gmail_policy_fingerprint: "old-policy" }, async x => {
    product.raw(`INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready','2026-01-01',86400)`);
    for (const id of ["known-1", "known-2"]) storeReadableGmail(product, id);
    const post = async receipt => assert.equal((await product.post("/api/admin/brain/source-receipt", receipt,
      { "X-Admin-Key": product.env.ADMIN_KEY })).status, 200);
    const lines = async () => {
      const page = (await freshnessReport(product.env, { now: Date.now() })).sources.find(row => row.name === "gmail" || row.source === "gmail");
      const row = (await sourceInventory(product.env, { now: Date.now() })).rows.find(entry => entry.name === "gmail");
      return { page: page.owner_status, list: inventoryOwnerSourceStatus(row, { now: Date.now(), scheduled: true }), row };
    };
    // This morning's daily began the re-read and did not finish it.
    x.f.messagePage = (_token, options) => { x.lists.push(options); return { ids: x.newest, nextPageToken: options.pageToken ? null : "older" }; };
    x.f.options = { ingestNowMs: Date.now, ingestDeadlineAt: Date.now() + 45 * MINUTE, deferGmailRemovals: true };
    const daily = await x.f.once();
    assert.equal(daily.error, null, daily.error?.stack);
    for (const receipt of x.f.receipts) await post(receipt);
    const morning = await lines();
    t.diagnostic("OWNER LINE after the daily: " + JSON.stringify([morning.page, morning.list]));
    assert.equal(morning.page.tier, "catching_up");
    assert.doesNotMatch(morning.page.sentence, /Newest mail is current|newest mail was last checked/u, "nobody has looked at the newest mail since");

    t.mock.timers.setTime(SLOT);
    x.owned = dailyOwned(x.f.state());
    x.newest = ["new-1", "known-1", "known-2"];
    x.f.receipts.length = 0;
    assert.equal((await x.mail()).result, "saved");
    x.kept();
    storeReadableGmail(product, "new-1");
    for (const receipt of x.f.receipts) await post(receipt);
    const added = await lines();
    t.diagnostic("OWNER LINE after the half hour: " + JSON.stringify([added.page, added.list]));
    for (const line of [added.page, added.list]) {
      assert.equal(line.tier, "catching_up", "never OK before the daily has finished the re-read");
      // The one sentence for this state, with the start of the check that read the newest mail.
      assert.equal(line.sentence, "Gmail is still being checked. The newest mail was last checked Tue, Dec 22, 2026, 9:15 PM UTC. The full check is not finished yet, so some older emails may still be missing.");
    }
    const slot = SLOT - MINUTE;
    assert.equal(dailySlotCovered("gmail", { ...added.row.receipt, kind: added.row.kind, state: added.row.freshness?.state }, slot, Date.now()), false,
      "the half-hour check never stands in for a daily");
    // The computer was off since then: nobody knows whether newer mail came in.
    t.mock.timers.setTime(SLOT + 27 * 60 * MINUTE);
    const stale = await lines();
    for (const line of [stale.page, stale.list]) {
      assert.equal(line.tier, "catching_up");
      assert.doesNotMatch(line.sentence, /Newest mail is current/u);
      assert.match(line.sentence, /The newest mail was last checked Tue, Dec 22, 2026, 9:15 PM UTC\./u, "the day of that check, not today");
    }
  });
});

// ---- T13: what the list may not skip, and what may not be called current ---

/** A mailbox with real page marks: a mark names the last mail of its page. */
const paged = (x, box) => { x.f.messagePage = (_token, options) => {
  x.lists.push(options);
  x.onPage?.(options);
  const start = options.pageToken ? box.indexOf(options.pageToken) + 1 : 0, ids = box.slice(start, start + options.pageSize);
  return { ids, nextPageToken: start + ids.length < box.length ? ids.at(-1) : null };
}; };
const mails = (name, count) => Array.from({ length: count }, (_, i) => `${name}-${String(i).padStart(3, "0")}`);
const untilIdle = async (x, limit = 12) => {
  for (let turn = 0, result; turn < limit; turn++) {
    x.clock = SLOT + (turn + 1) * 30 * MINUTE;
    result = (await x.mail()).result;
    if (result === "idle") return;
  }
  assert.fail("the list did not come to its end");
};

test("T13 new mail that waited when the update brought new rules is still saved by the half hour", async () => atRest(async x => {
  x.newest = [...mails("new", 20), "known-1", "known-2"];
  x.f.onEnvelope = () => { x.clock += 15_000; };
  await x.mail();
  const parked = x.f.state();
  assert.ok(parked.gmail_recent_window.remaining_ids.length, "some new mail waits");
  assert.ok(parked.done["gmail:new-000"], "and saved mail stands in front of it");
  const before = "e".repeat(64);
  x.f.setState({ ...parked, gmail_policy_fingerprint: before, gmail_recent_window: { ...parked.gmail_recent_window, policy_fingerprint: before } });
  x.f.onEnvelope = null;
  await untilIdle(x);
  for (const id of mails("new", 20)) assert.ok(x.f.stored.has(`gmail:${id}`), `${id} did not wait for the end of the re-read`);
  once(x.f.calls.flat(), "no mail was stored twice");
  assert.equal(x.f.state().gmail_policy_fingerprint, before);
}));

for (const stop of [false, true]) test(`T13 more than 50 mails that came in over a parked list are all saved before anything is called current${stop ? ", also after a stop" : ""}`, async () => reread({ gmail_policy_fingerprint: "old-policy" }, async x => {
  const first = mails("first", 180), box = [...first, "known-1", "known-2"];
  paged(x, box);
  // Gmail answers slowly, so the list ends in the middle.
  x.onPage = () => { x.clock += 70_000; };
  await x.mail();
  assert.ok(x.f.state().gmail_recent_page, "a mark is parked");
  x.onPage = null;
  const second = mails("second", 70);
  box.unshift(...second);
  if (stop) {
    // The first page of the second list is saved, and then the run ends.
    let saves = 0;
    x.f.beforeSave = () => { if (++saves > 1) throw Object.assign(new Error("synthetic stop"), { code: "EIO" }); };
    x.clock += 30 * MINUTE;
    await x.mail();
    x.f.beforeSave = null;
  }
  const said = [];
  const all = () => [...first, ...second].every(id => x.f.stored.has(`gmail:${id}`));
  for (let turn = 2, result; turn < 14 && result !== "idle"; turn++) {
    x.clock = SLOT + turn * 60 * MINUTE;
    const from = x.f.receipts.length;
    result = (await x.mail()).result;
    if (x.f.receipts.slice(from).some(receipt => /newest_mail=1/u.test(receipt.detail || ""))) said.push(all());
  }
  assert.ok(all(), "no arrival waits for the end of the re-read");
  assert.ok(said.length && said.every(Boolean), "current is said only when all of them are saved");
  once(x.f.calls.flat(), "no mail was stored twice");
  x.kept();
}));

test("T13 a Brain that is too full to go on with older mail does not say that older mail is being checked", async () => reread({ gmail_policy_fingerprint: "old-policy" }, async x => {
  x.newest = ["new-1", "known-1", "known-2"];
  // The fixture's Brain answers with the record it got. This one adds how full it is.
  x.f.receipts.push = function (receipt) { receipt.storage_percent = 92; return Array.prototype.push.call(this, receipt); };
  assert.equal((await x.mail()).result, "saved");
  assert.equal(x.f.receipts.at(-1).status, "ready");
  assert.doesNotMatch(x.f.receipts.at(-1).detail, /newest_mail/u);
}));
