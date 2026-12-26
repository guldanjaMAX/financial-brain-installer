// New Gmail between daily runs. Uses the real Gmail reader, lifecycle lock,
// daily runner and Worker with a fake transport, a fixed clock and scratch folders.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { csv, read } from "./helpers/gmail-attachment-fixtures.mjs";
import { fixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { cmdIngestRemote, cmdScheduleAllConfigured, credentialScannerFingerprint } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { DriveError } from "../connectors/google-drive.mjs";
import { batchStream, saveState } from "../ingest/run.mjs";
import { openGmailBatchWindow } from "../operations/gmail-batch-window.mjs";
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
for (const [name, patch] of Object.entries({
  "the first load never started": { history_id: undefined },
  "a recovery walk is saved": { gmail_recovery: recovery },
  "a first-load window is saved": { gmail_batch_window: { version: 1, from_history_id: "prior", to_history_id: "anchor",
    policy_fingerprint: policy, mode: "bootstrap", policy_all: false, continuation: null, recovery, ids: ["old-1"], deleted_ids: [],
    removal_causes: {}, has_more: true, remaining_ids: ["old-1"], completed_batches: 0, last_processed_at: null } },
  "one message is saved for retry": { gmail_retry: { "gmail:held-1": true } },
  "one message is in review": { gmail_retry_review: { "gmail:held-1": true } },
  "the mail rules changed": { gmail_policy_fingerprint: "old-policy" },
  "the safety scan changed": { credential_scanner_fingerprint: "old-scan" },
})) test(`T4 ${name}: only the new body is added, with a current proof`, async () => atRest(async x => {
  x.newest = ["new-1", "known-1"];
  x.f.setState({ ...x.f.state(), ...patch });
  const before = x.f.state();
  x.f.captureSaves = true;
  const run = await x.mail();
  assert.equal(x.lists.length, 1);
  assert.deepEqual([run.result, run.saved], ["saved", 1]);
  assert.deepEqual(x.f.calls, [["new-1"]]);
  assert.ok(x.f.partProofCalls.length);
  assert.equal(x.f.state().gmail_accepted_parts["gmail:new-1"].policy_fingerprint, policy);
  assert.ok(x.f.saves.length);
  for (const saved of x.f.saves) for (const field of protectedFields) assert.deepEqual(saved[field], before[field], field);
  assert.equal(x.f.historyReads + x.f.previews + x.f.forgotten, 0);
  assert.ok(x.free());
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "idle");
  assert.equal(x.f.calls.length, 1);
}));

const protectedFields = ["history_id", "gmail_history_continuation", "gmail_policy_fingerprint",
  "credential_scanner_fingerprint", "gmail_recovery", "gmail_batch_window", "gmail_sweep_pending",
  "gmail_retry", "gmail_retry_attempts", "gmail_retry_review", "gmail_owner_removals",
  "removed", "ingest_pending_families", "ingest_removal_plan", "gmail_progress_recheck"];

function duringWalk(x) {
  const state = x.f.state();
  state.gmail_policy_fingerprint = "prior-policy";
  state.gmail_recovery = recovery;
  state.gmail_sweep_pending = { blocked: true };
  openGmailBatchWindow(state, { ids: ["older"], deletedIds: [], mode: "bootstrap",
    historyId: "anchor", hasMore: true, recovery: { ...recovery, page_token: "3000", pages_completed: 6 } }, policy);
  x.f.setState(state);
  x.newest = ["arrival", "known-1"];
}

test("T4 a parked walk and its decisions survive every save, even with the same IDs in the newest list", () => atRest(async x => {
  duringWalk(x);
  const state = { ...x.f.state(), gmail_retry: { "gmail:retry": "old-revision" },
    gmail_retry_attempts: { "gmail:retry": 3 }, gmail_retry_review: { "gmail:review": true },
    removed: { "gmail:kept": "2026-12-01" }, gmail_owner_removals: { "gmail:gone": "explicit_deletion" },
    ingest_removal_plan: { targets: ["gmail:gone"] },
    ingest_pending_families: { "gmail:known-2": { stateKey: "gmail:known-2", hash: "revision",
      family: { family_kind: "structural", base_doc_uid: "gmail:known-2", keep_doc_uids: ["gmail:known-2"] } } } };
  x.f.setState(state);
  x.newest.unshift("retry", "review", "gone", "kept");
  x.f.captureSaves = true;
  const result = await x.mail();
  assert.deepEqual(x.f.policyReads, ["arrival"]);
  assert.deepEqual(x.f.calls, [["arrival"]]);
  assert.equal(result.result, "saved");
  assert.ok(x.f.saves.length > 1);
  for (const saved of x.f.saves) for (const field of protectedFields) assert.deepEqual(saved[field], state[field], field);
  assert.equal(x.f.previews + x.f.historyReads + x.f.forgotten, 0);
  assert.deepEqual(x.f.receipts, [], "old retries do not create another failure");
}));

test("T4 the daily verifies current parts and resumes the exact parked page without sending again", () => atRest(async x => {
  duringWalk(x);
  const state = x.f.state();
  state.gmail_batch_window.ids.push("arrival");
  state.gmail_batch_window.remaining_ids.push("arrival");
  x.f.setState(state);
  assert.equal((await x.mail()).saved, 1);
  const proofs = x.f.partProofCalls.length;
  x.f.options = { ...x.extra, ingestDeadlineAt: x.clock + 45 * MINUTE, deferGmailRemovals: true };
  const daily = await x.f.once();
  assert.ifError(daily.error);
  assert.equal(daily.state.gmail_recovery.page_token, "3000");
  assert.equal(daily.state.history_id, "prior");
  assert.equal(daily.state.gmail_policy_fingerprint, "prior-policy");
  assert.ok(x.f.partProofCalls.slice(proofs).flat().includes("arrival"));
  assert.deepEqual(x.f.calls.flat(), ["arrival", "older"]);
  assert.equal(daily.receipt.complete_sweep, false);
}));

test("T4 first use keeps the daily's first anchor and stored-mail review independent", () => atRest(async x => {
  x.f.setState({ version: 1, done: {}, skipped: {} });
  x.newest = ["first"];
  assert.equal((await x.mail()).saved, 1);
  const state = x.f.state();
  for (const field of ["history_id", "gmail_policy_fingerprint", "credential_scanner_fingerprint", "gmail_recovery"])
    assert.equal(state[field], undefined);
  assert.equal(state.credential_scanner_progress.accepted["gmail:first"], "revision");
  x.f.marker = "later";
  x.f.options = { ...x.extra, deferGmailRemovals: true };
  const daily = await x.f.once();
  assert.ifError(daily.error);
  assert.equal(daily.state.gmail_recovery.anchor_history_id, "later");
  assert.equal(daily.state.gmail_recovery.stage, "stored");
  assert.deepEqual(x.f.calls.flat(), ["first"]);
}));

test("T4 a later deletion and a move to trash still need removal review", () => atRest(async x => {
  const old = { ...x.f.state(), gmail_retry: { "gmail:retry": true } };
  x.f.setState(old);
  x.newest = ["deleted", "trash", "kept", "known-1"];
  assert.equal((await x.mail()).saved, 3);
  x.f.history = () => ({ ids: ["trash", "kept"], deletedIds: ["deleted"], historyId: "later", hasMore: false,
    removal_causes: { deleted: "explicit_deletion" } });
  x.f.policy = id => id === "trash" ? { allowed: false, policy_skip: true, removal_cause: "scope_or_filter_change",
    skip: { id, reason: "excluded label" } } : { allowed: true };
  x.f.options = { ...x.extra, deferGmailRemovals: true };
  const daily = await x.f.once();
  assert.ifError(daily.error);
  assert.equal(x.f.historyReads, 1);
  assert.equal(daily.state.history_id, "later");
  assert.deepEqual(daily.state.gmail_owner_removals, { "gmail:deleted": "explicit_deletion", "gmail:trash": "scope_or_filter_change" });
  assert.equal(x.f.calls.flat().filter(id => id === "kept").length, 1);
  assert.equal(x.f.forgotten, 0);
}));

test("T4 the usual owner, label and password checks run on a busy mailbox", () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("excluded", "trash", "withheld");
  const asked = [];
  x.extra.listOwnerRemovedFamilies = async ({ uids }) => { asked.push(...uids); return new Set(["gmail:excluded"]); };
  x.f.policy = id => id === "trash" ? { allowed: false, policy_skip: true, skip: { id, reason: "excluded label" } } : { allowed: true };
  x.f.content = id => id === "withheld" ? "Your bank account one-time passcode is 482913" : null;
  assert.equal((await x.mail()).saved, 1);
  assert.ok(asked.includes("gmail:excluded"));
  assert.ok(x.f.policyReads.includes("trash"));
  assert.deepEqual(x.f.reads, ["withheld", "arrival"]);
  assert.deepEqual(x.f.calls.flat(), ["arrival"]);
  assert.equal(x.f.state().gmail_refusals["gmail:withheld"].policy_fingerprint, policy);
  assert.equal(x.f.receipts.at(-1).docs_refused, 1);
  assert.doesNotMatch(x.f.receipts.at(-1).detail || "", /newest_mail=1/);
  assert.equal(x.f.previews + x.f.forgotten, 0);
}));

test("T4 an interrupted recent send resumes from exact storage readback after every save", () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("second");
  const start = x.f.state();
  const cuts = [];
  x.f.beforeSave = state => cuts.push([structuredClone(state), new Map(x.f.remoteParts)]);
  const result = await x.mail();
  assert.equal(result.saved, 2);
  assert.ok(cuts.length >= 3);
  // Also lose the local receipt just after the first remote commit.
  const first = cuts.findIndex(([, parts]) => parts.size > 0);
  assert.ok(first > 0);
  cuts.push([cuts[first - 1][0], cuts[first][1]]);
  x.f.beforeSave = null;
  for (const [state, parts] of cuts) {
    x.f.setState(state);
    x.f.remoteParts = new Map(parts);
    x.f.stored = new Set([...parts.keys()].map(id => "gmail:" + id));
    x.f.calls.length = 0;
    x.clock += 30 * MINUTE;
    const resumed = await x.mail();
    assert.ok(["idle", "saved"].includes(resumed.result));
    assert.deepEqual([...parts.keys(), ...x.f.calls.flat()].sort(), ["arrival", "second"]);
    assert.equal(x.f.state().done["gmail:arrival"], "revision");
    for (const field of protectedFields) assert.deepEqual(x.f.state()[field], start[field], field);
    assert.ok(x.free());
  }
}));

test("T4 a page shifts while listing more than fifty arrivals", () => atRest(async x => {
  duringWalk(x);
  const ids = Array.from({ length: 115 }, (_, i) => "new-" + i);
  x.newest = [...ids, "known-1"];
  x.f.messagePage = (_, { pageToken, pageSize }) => {
    x.lists.push(pageToken);
    if (x.lists.length === 2) x.newest.shift();
    const from = Number(pageToken);
    return { ids: x.newest.slice(from, from + pageSize), nextPageToken: from + pageSize < x.newest.length ? String(from + pageSize) : null };
  };
  x.f.policy = id => id === ids[0] ? { allowed: false, source_deleted: true, skip: { id, reason: "gone" } } : { allowed: true };
  await x.mail();
  assert.ok(x.lists.includes("50"));
  x.clock += 30 * MINUTE;
  await x.mail();
  assert.deepEqual(x.f.calls.flat().sort(), ids.slice(1).sort());
  assert.equal(x.f.state().gmail_recovery.page_token, "2500");
}));

test("T4 two mail turns and a daily contend, release, and retry on the next slot", () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("second");
  const send = x.f.respond;
  let busy;
  x.f.respond = async docs => {
    busy = await x.mail();
    assert.throws(() => x.lock("daily-refresh"), { code: "brain_lifecycle_busy" });
    return send(docs);
  };
  const first = await x.mail();
  assert.equal(busy?.result, "busy");
  assert.equal(first.result, "stepped_aside");
  assert.equal(first.saved, 1);
  x.lock("daily-refresh").release();
  x.f.respond = send;
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).saved, 1);
  assert.deepEqual(x.f.calls.flat(), ["second", "arrival"]);
  assert.ok(x.free());
}));

for (const [name, failure] of Object.entries({
  "sign-in": { needsReauth: true, providerStatus: 401 },
  permission: { providerStatus: 403, providerReason: "insufficientPermissions" },
  storage: { code: "storage_full" },
})) test(`T4 ${name} still stops the recent turn`, () => atRest(async x => {
  duringWalk(x);
  const before = x.f.state();
  let reached = 0;
  const stop = () => { reached++; throw Object.assign(new Error("synthetic stop"), failure); };
  if (name === "storage") x.f.inventory = stop;
  else x.f.policy = stop;
  const run = await x.mail();
  assert.ok(reached);
  assert.equal(run.result, "failed");
  assert.deepEqual(x.f.calls, []);
  assert.deepEqual(x.f.state().gmail_batch_window, before.gmail_batch_window);
  assert.ok(x.free());
}));

test("T4 only a finished newest check can make the two-part source line", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: SLOT });
  const product = await createProductFixture();
  t.after(() => product.close());
  await atRest(async x => {
    duringWalk(x);
    product.raw("INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready','2026-01-01',86400)");
    assert.equal((await x.mail()).saved, 1);
    storeReadableGmail(product, "arrival");
    assert.equal(x.f.receipts.length, 2);
    for (const receipt of x.f.receipts) assert.equal((await product.post("/api/admin/brain/source-receipt", receipt,
      { "X-Admin-Key": product.env.ADMIN_KEY })).status, 200);
    const lines = async now => {
      const report = (await freshnessReport(product.env, { now })).sources.find(s => s.name === "gmail");
      const row = (await sourceInventory(product.env, { now })).rows.find(s => s.name === "gmail");
      const latest = row.receipt.latest_run;
      assert.equal(latest.walk_complete, false);
      assert.equal(latest.provider_check_complete, false);
      assert.equal(report.last_complete_sweep_at, null);
      assert.equal(dailySlotCovered("gmail", { ...row.receipt, kind: row.kind, state: row.freshness.state }, SLOT - MINUTE, now), false);
      return [report.owner_status, inventoryOwnerSourceStatus(row, { now, scheduled: true })];
    };
    // It says up to when the newest mail was read. That stays true, "is current" ran out after half an hour.
    for (const now of [SLOT, SLOT + 31 * MINUTE]) for (const status of await lines(now)) {
      assert.equal(status.tier, "catching_up");
      assert.equal(status.sentence, "Gmail is still being checked. The newest mail was last checked Tue, Dec 22, 2026, 9:15 PM UTC. The full check is not finished yet, so some older emails may still be missing.");
    }
  });
});

test("T4 Windows uses the daily's spare time for new mail while a walk is parked", () => atRest(async x => {
  await withOlderFiles(x, 24);
  duringWalk(x);
  // The saved counts must describe the parked checkpoint on disk.
  const refreshCounts = await x.f.once({ "attachments-only": true });
  assert.ifError(refreshCounts.error);
  const original = x.f.state();
  const m = JSON.parse(readFileSync(x.f.manifestPath, "utf8"));
  writeFileSync(x.f.manifestPath, JSON.stringify({ ...m, operations: { daily_refresh: { max_runtime_minutes: 90 } } }));
  x.onFile = () => { x.clock += 2 * MINUTE; };
  const files = await refresh.readFilesAfterDaily(x.f.manifestPath, finished(x), { ...x.options, platform: "win32" });
  assert.ok(files > 0 && x.fileRuns.length > 1, JSON.stringify([files, x.fileRuns.length, x.lists.length, x.clock - SLOT, x.f.calls.length]));
  assert.deepEqual(x.f.calls.flat().filter(id => !id.includes("#mime")), ["arrival"]);
  assert.deepEqual(x.f.state().gmail_batch_window, original.gmail_batch_window);
  assert.ok(x.free());
}));

test("T4 a reader with a different policy cannot reuse the newer policy's proof", () => atRest(async x => {
  duringWalk(x);
  assert.equal((await x.mail()).saved, 1);
  const old = x.f.state();
  assert.equal(old.gmail_accepted_parts["gmail:arrival"].policy_fingerprint, policy);
  x.f.setSince("2026-12-01");
  x.f.options = { ...x.extra, deferGmailRemovals: true };
  x.newest = ["arrival"];
  x.f.content = () => "Your bank account one-time passcode is 482913";
  const daily = await x.f.once();
  assert.ifError(daily.error);
  assert.equal(x.f.reads.filter(id => id === "arrival").length, 2, "the changed policy read the body again");
  assert.equal(daily.state.gmail_owner_removals["gmail:arrival"], "blank_or_quality");
  assert.equal(x.f.calls.length, 1);
  assert.equal(x.f.forgotten, 0);
}));

test("T4 a damaged checkpoint cannot be mistaken for a first load", () => atRest(async x => {
  duringWalk(x);
  writeFileSync(x.statePath, "{");
  const run = await x.mail();
  assert.equal(run.result, "failed");
  assert.ok(x.f.leases > 0);
  assert.equal(x.bytes(), "{");
  assert.equal(x.f.calls.length + x.lists.length, 0);
  assert.ok(x.free());
}));

test("T4 more than a page arrives ahead of a saved recent page", () => atRest(async x => {
  duringWalk(x);
  const fresh = Array.from({ length: 93 }, (_, i) => "new-" + i);
  const prior = Array.from({ length: 50 }, (_, i) => "saved-" + i);
  const state = x.f.state();
  for (const id of prior) state.done["gmail:" + id] = "revision";
  state.gmail_recent_page = { policy, anchor: "anchor", token: "saved", listed: prior.length };
  x.f.setState(state);
  x.newest = [...fresh, ...prior, "gap", "known-1"];
  x.f.messagePage = (_, { pageToken, pageSize }) => {
    x.lists.push(pageToken);
    const from = pageToken === "saved" ? fresh.length + prior.length : Number(pageToken);
    return { ids: x.newest.slice(from, from + pageSize), nextPageToken: from + pageSize < x.newest.length ? String(from + pageSize) : null };
  };
  await x.mail();
  assert.ok(x.lists.length >= 2);
  x.clock += 30 * MINUTE;
  await x.mail();
  assert.deepEqual(x.f.calls.flat().sort(), [...fresh, "gap"].sort());
  assert.equal(x.f.state().gmail_recent_page, undefined);
}));

test("T4 a storage refusal on the first write stops all later sends", () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("first");
  x.f.respond = () => Response.json({ error: "storage_full", code: "storage_full" }, { status: 507 });
  assert.equal((await x.mail()).result, "failed");
  assert.deepEqual(x.f.calls.flat(), ["first"]);
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids, ["first", "arrival"]);
  assert.equal(x.f.state().gmail_recovery.page_token, "2500");
  assert.ok(x.free());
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
  // The next turn leaves the retry for the daily and admits only later mail.
  const held = x.f.state().gmail_retry;
  const lists = x.lists.length;
  x.newest.unshift("new-3");
  x.clock += 30 * MINUTE;
  assert.equal((await x.mail()).result, "saved");
  assert.equal(x.lists.length, lists + 1);
  assert.deepEqual(x.f.state().gmail_retry, held);
  assert.deepEqual(x.f.calls.flat(), ["new-2", "new-1", "new-3"]);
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

test("T4 adding a failed body to the daily retry list preserves earlier values and order", () => atRest(async x => {
  duringWalk(x);
  const prior = { "gmail:retry": "prior-revision", "gmail:later": true };
  x.f.setState({ ...x.f.state(), gmail_retry: prior });
  x.f.respond = docs => Response.json({ results: docs.map(doc => ({ source_id: doc.source_id, status: "failed", error: "synthetic" })) });
  assert.equal((await x.mail()).result, "held");
  assert.deepEqual(x.f.calls.flat(), ["arrival"]);
  assert.deepEqual(Object.entries(x.f.state().gmail_retry), [...Object.entries(prior), ["gmail:arrival", true]]);
}));

test("T4 a refused write does not propose removing a body that never existed", () => atRest(async x => {
  duringWalk(x);
  x.f.respond = docs => Response.json({ results: docs.map(doc => ({ source_id: doc.source_id, status: "refused", chunks: 0 })) });
  await x.mail();
  assert.deepEqual(x.f.calls.flat(), ["arrival"]);
  assert.equal(x.f.state().gmail_refusals["gmail:arrival"].policy_fingerprint, policy);
  assert.equal(x.f.state().gmail_owner_removals, undefined);
  assert.equal(x.f.previews + x.f.forgotten, 0);
}));

test("T4 a denied body read stops the turn with both IDs still waiting", () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("first");
  x.f.onEnvelope = () => { throw Object.assign(new Error("denied"), { status: 403 }); };
  assert.equal((await x.mail()).result, "failed");
  assert.ok(x.f.reads.length);
  assert.deepEqual(x.f.calls, []);
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids, ["first", "arrival"]);
  assert.equal(x.f.state().gmail_retry, undefined);
  assert.ok(x.free());
}));

for (const status of [403, 507]) test(`T4 a provider ${status} stops before the next body even with a good control`, () => atRest(async x => {
  duringWalk(x);
  x.newest.unshift("first");
  x.f.onEnvelope = id => {
    if (id === "first") throw Object.assign(new DriveError("denied", status, "synthetic",
      { providerStatus: status, providerReason: status === 403 ? "forbidden" : "storageFull" }),
      { operationClass: "gmail_message_read" });
  };
  const result = await x.mail();
  assert.ok(x.f.reads.includes("first"));
  assert.deepEqual(x.f.calls, []);
  assert.equal(result.result, "failed");
  assert.deepEqual(x.f.state().gmail_recent_window.remaining_ids, ["first", "arrival"]);
  assert.ok(x.free());
}));
