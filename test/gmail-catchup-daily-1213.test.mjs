// Gmail catch-up outside the daily, and the daily that arrives while it runs.
// Uses the repo's real Gmail harness: test/helpers/gmail-batch-fixture.mjs
// (real cmdLoad, cmdIngestRemote, runDailyRefresh, lifecycle lock and Worker
// receipt route; fake transport, fixed clock, scratch directories).
//
//   BRAIN_NO_WRANGLER_LOGIN=1 HOME=<scratch> USERPROFILE=<scratch> \
//     node --test test/gmail-catchup-daily-1213.test.mjs
//
// Set GMAILCATCH_TRACE=<file> to write the trace of test 1.
//
// A catch-up window here is what `brain ingest --from gmail` does: take the
// lifecycle lock as "ingest", hand the Gmail leg that lease's yield probe, and
// release when the leg returns. The daily is started while a send is in flight
// and runs beside the window, as a second process would; the fixed clock still
// moves only on sends and on the daily's own lock wait.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

assert.equal(process.env.BRAIN_NO_WRANGLER_LOGIN, "1", "run with BRAIN_NO_WRANGLER_LOGIN=1");
const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, process.env.GMAILCATCH_REPO || "..");
const load = path => import(pathToFileURL(join(REPO, path)).href);

const { fixture } = await load("test/helpers/gmail-batch-fixture.mjs");
const { cmdIngest, credentialScannerFingerprint, dailyFreshnessRows } = await load("brain.mjs");
const { gmailPolicyFingerprint } = await load("connectors/gmail.mjs");
const { splitOversized, batchStream } = await load("ingest/run.mjs");
const { runDailyRefresh } = await load("operations/daily-refresh-run.mjs");
const { acquireBrainLifecycleLock } = await load("operations/brain-lifecycle-lock.mjs");
const { GMAIL_YIELD_NOTE } = await load("operations/gmail-entry.mjs");
const { isolatedLifecycleOptions } = await load("test/fixtures/isolated-update-schedulers.mjs");
const { createProductFixture } = await load("worker/test/product-contract-fixture.mjs");
const { sourceInventory } = await load("worker/src/lib/store-d1.js");

// ---- synthetic mailbox -----------------------------------------------------
// Six list pages of 24 messages. Per page:
//   14 old one-part   stored + marked done by an older build, no part receipt
//    4 new one-part   never stored
//    3 old multipart  4 parts, stored + done, no part receipts
//    3 new multipart  3 parts, never stored
const PAGES = 6, PART = 128;
const KINDS = [["o1", 14, 1, true], ["n1", 4, 1, false], ["oN", 3, 4, true], ["nN", 3, 3, false]];
const mailbox = [];
for (let p = 0; p < PAGES; p++) for (const [kind, count, parts, old] of KINDS)
  for (let i = 0; i < count; i++) mailbox.push({ id: `p${p}-${kind}-${i}`, page: p, parts, old });
const byId = new Map(mailbox.map(m => [m.id, m]));
const partIds = m => m.parts === 1 ? [m.id] : Array.from({ length: m.parts }, (_, i) => `${m.id}#part${i + 1}of${m.parts}`);
const TOTAL_PARTS = mailbox.reduce((sum, m) => sum + m.parts, 0);
const body = (id, parts) => (`Ordinary synthetic correspondence ${id}. `.repeat(40)).slice(0, PART * parts);
const family = sourceId => sourceId.split("#part")[0];

const SEND_MS = 60_000;            // one fake Worker send costs one minute of the fixed clock
const DAILY_MINUTES = 45;          // operations/daily-refresh-plan.mjs default
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-13T16:00:00Z"); // 09:00 MST daily slot

async function scenario(t, run) {
  const product = await createProductFixture();
  t.after(() => product.close());
  return fixture(async f => {
    const home = dirname(f.manifestPath);
    const statePath = join(home, ".brain-ingest-gmail.json");
    // One fixed clock for everything: the product's Date, the daily and the fake Worker.
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const clock = { get now() { return Date.now(); }, set now(value) { t.mock.timers.setTime(value); } };
    const lines = [];
    const note = (...parts) => lines.push(parts.join(" "));
    const scanner = credentialScannerFingerprint(true);
    const policy = gmailPolicyFingerprint({ credentialScannerFingerprint: scanner });

    // Checkpoint as an older build left it: accepted, no receipts, walk at page 0.
    for (const m of mailbox) if (m.old) f.stored.add(`gmail:${m.id}`);
    f.setState({ ...f.state(), history_id: "prior", gmail_policy_fingerprint: policy,
      done: Object.fromEntries(mailbox.filter(m => m.old).map(m => [`gmail:${m.id}`, "revision"])),
      gmail_recovery: { version: 1, policy_fingerprint: policy, anchor_history_id: "anchor",
        page_token: "0", pages_completed: 0, review_stored: true, complete: false } });
    // History is expired until the walk lands its anchor; after that it is quiet.
    f.history = () => f.state().history_id === "prior"
      ? { ids: [], deletedIds: [], expired: true, historyId: null }
      : { ids: [], deletedIds: [], historyId: "anchor", hasMore: false };
    f.marker = "anchor";
    f.messagePage = (_token, opts) => {
      if (opts.pageToken === null) return { ids: [], nextPageToken: "0" };
      const page = Number(opts.pageToken);
      return { ids: mailbox.filter(m => m.page === page).map(m => m.id),
        nextPageToken: page + 1 < PAGES ? String(page + 1) : null };
    };
    f.content = id => body(id, byId.get(id)?.parts ?? 1);
    f.ingestOverrides = {
      splitOversized: envelope => splitOversized(envelope, PART),
      batchStream: (files, prepare, options) => batchStream(files, prepare, { ...options, maxDocs: 1 }),
    };
    f.captureSaves = false;

    // ---- counters at the two seams: fake Worker and checkpoint file ----------
    const c = { deliveries: 0, perPart: new Map(), resendLog: [], saves: 0, savesByPhase: {},
      savesAfterSend: [], sendKind: [], workers: 0, maxWorkers: 0, overlapSends: 0, phase: "setup",
      holders: 0, sendsBy: {} };
    let worker = null;               // label of the run that holds the lifecycle lock
    let killAt = null;               // hard-stop hook, consulted on every delivery
    let midSend = null;              // hook that fires while a send is in flight
    let dead = null;                 // { disk, receipts, at } once the process has been hard-stopped
    const deadError = () => Object.assign(new Error("synthetic hard stop: process is gone"), { hardStop: true });
    f.partProof = () => { if (dead) throw deadError(); return undefined; };
    f.beforeSave = () => {
      if (dead) return;
      c.saves++; c.savesByPhase[c.phase] = (c.savesByPhase[c.phase] || 0) + 1;
      if (c.sendKind.length) c.savesAfterSend[c.sendKind.length - 1] = (c.savesAfterSend[c.sendKind.length - 1] || 0) + 1;
    };
    f.respond = async docs => {
      if (dead) throw deadError();
      clock.now += SEND_MS;
      // A send belongs to whoever holds the lifecycle lock. A daily that is
      // only waiting for the lock is not a second sender.
      if (c.holders !== 1) c.overlapSends++;
      c.sendsBy[worker] = (c.sendsBy[worker] || 0) + docs.length;
      const resent = [];
      for (const doc of docs) {
        c.deliveries++;
        const seen = c.perPart.get(doc.source_id) || 0;
        c.perPart.set(doc.source_id, seen + 1);
        if (seen) { resent.push(doc.source_id); c.resendLog.push({ part: doc.source_id, phase: c.phase, worker }); }
        f.stored.add(`gmail:${family(doc.source_id)}`);
      }
      c.sendKind.push(byId.get(family(docs[0].source_id)).parts === 1 ? "one-part" : "multipart");
      if (midSend) { const hook = midSend; midSend = null; await hook(docs); }
      if (killAt?.(docs)) {
        // The Worker has accepted this part; the process dies before it can save.
        for (const doc of docs) f.remoteParts.set(doc.source_id, doc);
        killAt = null;
        dead = { disk: readFileSync(statePath), receipts: f.receipts.length, at: docs[0].source_id };
        throw deadError();
      }
      return new Response(JSON.stringify({ results: docs.map(doc =>
        ({ source_id: doc.source_id, status: resent.includes(doc.source_id) ? "unchanged" : "created", chunks: 1 })) }));
    };
    // Whatever the dying run did after the stop never happened: put back the
    // disk and the receipt list exactly as they were at the instant of the stop.
    const bury = () => {
      assert.ok(dead, "the hard stop fired");
      const at = dead.at;
      writeFileSync(statePath, dead.disk); f.receipts.length = dead.receipts; dead = null;
      return at;
    };

    const inside = async (label, task) => {
      c.workers++; c.maxWorkers = Math.max(c.maxWorkers, c.workers);
      try { return await task(); } finally { c.workers--; }
    };
    const receipted = () => {
      const state = f.state();
      return mailbox.filter(m => state.gmail_accepted_parts?.[`gmail:${m.id}`]?.parts?.length === m.parts &&
        state.done?.[`gmail:${m.id}`] === "revision");
    };
    const walkDone = () => { const s = f.state(); return s.history_id !== "prior" && !s.gmail_recovery && !s.gmail_batch_window; };

    // Every run receipt goes to the real Worker receipt route; "current" is
    // read back the way `brain status` reads it.
    const plan = { ready: true, enabled: true, identity: { id: "fixture-catchup" }, manifest_path: f.manifestPath,
      max_runtime_minutes: DAILY_MINUTES,
      sources: [{ key: "gmail", run_key: "gmail", source_names: ["gmail"], class: "machine-pull", owner: "daily-task", status: "ready" }] };
    let posted = 0;
    const postReceipts = async () => {
      for (const receipt of f.receipts.slice(posted)) {
        const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
        assert.equal(response.status, 200, "the Worker accepts the run receipt");
      }
      posted = f.receipts.length;
    };
    const reported = async () => {
      await postReceipts();
      const inventory = await sourceInventory(product.env, { now: Date.now() });
      const row = inventory.rows.find(entry => entry.name === "gmail");
      const daily = dailyFreshnessRows(plan, { sources: inventory.rows, as_of: new Date().toISOString() })[0];
      return { worker_state: row?.freshness?.state ?? null, complete_sweep: row?.receipt?.latest_run?.complete_sweep ?? null,
        walk_complete: row?.receipt?.latest_run?.walk_complete ?? null,
        provider_check_complete: row?.receipt?.latest_run?.provider_check_complete ?? null,
        last_complete_sweep_at: row?.receipt?.last_complete_sweep_at ?? row?.last_complete_sweep_at ?? null,
        daily_row: daily?.current_state ?? null, last_run_outcome: daily?.last_run_outcome ?? null,
        last_receipt: f.receipts.at(-1)?.status ?? null, issue_code: f.receipts.at(-1)?.issue_code ?? null,
        detail: f.receipts.at(-1)?.detail?.split(";")[0] ?? null };
    };
    const snapshot = async label => {
      const state = f.state(), done = receipted();
      const row = { label, clock: new Date(clock.now).toISOString(),
        pages: `${state.gmail_recovery ? state.gmail_recovery.pages_completed : walkDone() ? "done" : "?"}/${PAGES}`,
        stage: state.gmail_recovery?.stage || (state.gmail_recovery ? "list" : "-"), walk_done: walkDone(),
        window_left: state.gmail_batch_window?.remaining_ids?.length ?? 0,
        messages_done: done.length, parts_done: done.reduce((sum, m) => sum + m.parts, 0),
        deliveries: c.deliveries, resends: c.resendLog.length, saves: c.saves, reported: await reported() };
      note(JSON.stringify(row));
      if (!row.walk_done) {
        // Never current while mail is owed, whatever else the row says.
        assert.ok(!["fresh", "checked", "current", "ready"].includes(row.reported.daily_row), `${label}: reported ${row.reported.daily_row}`);
        assert.notEqual(row.reported.complete_sweep, true);
        assert.notEqual(row.reported.walk_complete, true);
        assert.equal(row.reported.last_complete_sweep_at, null);
      }
      return row;
    };

    // The real lifecycle lock in a scratch root. In production both
    // `brain ingest` (brain.mjs cmdIngest) and the daily take it first.
    const lifecycle = isolatedLifecycleOptions(join(home, "lock-home"));
    mkdirSync(lifecycle.machineLockRoot, { recursive: true });
    const lease = operation => acquireBrainLifecycleLock({ manifestPath: f.manifestPath, operation, ...lifecycle, platform: process.platform });
    // The same lease, counted: who holds the lock, and whether two ever do.
    const held = (label, operation) => {
      const lock = lease(operation);
      c.holders++; worker = label;
      return { ...lock, release: () => { c.holders--; worker = null; return lock.release(); } };
    };

    const dailyReceipts = [];
    const daily = label => inside(label, () => runDailyRefresh({ plan, now: () => new Date(clock.now),
      // The Mac daily waits up to 55 s for the lock; keep that wait, on the fixed clock.
      // The wait also gives the event loop a turn, so a catch-up window that is
      // mid-message can finish it, as it would in its own process.
      platform: "darwin", sleep: async ms => { clock.now += ms; await new Promise(resolve => setImmediate(resolve)); },
      lockNow: () => clock.now,
      acquireLock: options => held(label, options.operation),
      runSource: async (_source, lock) => {
        f.options = { ingestNowMs: () => clock.now };
        const result = await f.once({ only: "gmail" }, { allowPartialRefresh: true, deferGmailRemovals: true,
          ingestDeadlineAt: lock.deadlineAt, gmailReadAttempts: lock.gmailReadAttempts });
        await postReceipts();
        if (result.error) throw result.error;
        return result.result;
      },
      readFreshness: async () => {
        const inventory = await sourceInventory(product.env, { now: Date.now() });
        return Object.fromEntries(inventory.rows.map(row => [row.name, { ...row.receipt, kind: row.kind }]));
      },
      writeReceipt: receipt => { dailyReceipts.push(receipt); } }));
    // One window of the Gmail-only loop: `brain ingest --from gmail`, no
    // deadline. cmdIngest hands its lease's yield probe to the Gmail leg the
    // same way (brain.mjs cmdIngest -> cmdIngestUnlocked -> cmdIngestRemote).
    const catchupWindow = label => inside(label, async () => {
      const lock = held(label, "ingest");
      try {
        f.options = { ingestNowMs: () => clock.now, lifecycleYieldRequested: () => lock.yieldRequested() === true };
        return await f.once();
      } finally { lock.release(); }
    });

    await run({ f, c, clock, note, lines, daily, catchupWindow, snapshot, reported, bury, receipted, walkDone, dailyReceipts, lease, lifecycle,
      kill: hook => { killAt = hook; }, duringSend: hook => { midSend = hook; }, phase: name => { c.phase = name; } });
  });
}

const sourceLine = result => JSON.stringify({ status: result.status, reason_code: result.reason_code,
  lock_wait_ms: result.lock_wait_ms, sources: result.sources.map(s => ({ status: s.status, reason_code: s.reason_code,
    more_history: s.more_history, freshness_advanced: s.freshness_advanced, check_verified: s.check_verified, windows: s.windows_completed })) });

test("TRACE: backlog across the 45-minute daily, hard stop after a confirmed save, resume, next daily", t => scenario(t, async x => {
  const { f, c, clock, note } = x;

  // ===== 1. first daily: 45 minutes over a backlog that needs hours ==========
  x.phase("daily-1");
  const first = await x.daily("daily-1");
  const s1 = await x.snapshot("after daily-1");
  note("daily-1:", sourceLine(first));
  const src1 = first.sources[0];
  assert.ok(s1.deliveries > 0 && s1.messages_done > 0, "work started");
  assert.ok(s1.messages_done < mailbox.length && !s1.walk_done, "work remains");
  assert.ok(clock.now - T0 >= DAILY_MINUTES * 60_000, "the 45-minute limit was reached");
  assert.ok(clock.now - T0 <= DAILY_MINUTES * 60_000 + 5 * SEND_MS, "and the daily stopped at it");
  assert.equal(src1.status, "deferred");
  assert.equal(src1.more_history, true);
  assert.equal(src1.freshness_advanced, false, "incomplete mail is not reported current by the daily");
  assert.equal(f.receipts.at(-1).walk_complete, false);
  assert.equal(f.receipts.at(-1).complete_sweep, false);
  assert.equal(c.resendLog.length, 0);

  // ===== 2. catch-up outside the daily; hard stop after a confirmed save ======
  // Stop A: three more one-part messages are settled on disk; the next one has
  // been accepted by the Worker and nothing about it is saved.
  x.phase("catchup-A");
  let oneParts = 0;
  x.kill(docs => byId.get(family(docs[0].source_id)).parts === 1 && ++oneParts === 4);
  const beforeA = x.receipted().length;
  await x.catchupWindow("catchup-A");
  note("hard stop A: Worker accepted", x.bury(), "then the process died before saving it");
  const afterA = await x.snapshot("hard stop A (one-part), disk as left");
  assert.equal(afterA.messages_done - beforeA, 3, "the three confirmed saves before the stop are on disk");
  assert.equal(c.resendLog.length, 0);

  // Stop B: inside a multipart message; one part saved, the next accepted unsaved.
  x.phase("catchup-B");
  let multiParts = 0;
  x.kill(docs => byId.get(family(docs[0].source_id)).parts > 1 && ++multiParts === 2);
  await x.catchupWindow("catchup-B");
  const resendsAfterA = c.resendLog.length;
  note("hard stop B: Worker accepted", x.bury(), "then the process died before saving it");
  await x.snapshot("hard stop B (multipart), disk as left");
  assert.equal(resendsAfterA, 1, "stop A cost exactly one resend");

  // ===== 3. resume; the next daily starts while a catch-up window is sending ==
  x.phase("catchup-resume");
  clock.now = Math.max(clock.now, T0 + DAY - 6 * SEND_MS); // the next 09:00 falls inside this window
  let starting = null, sends = 0, sentBeforeDaily = 0, receiptsBeforeDaily = 0;
  const arm = () => x.duringSend(async docs => {
    // The last part of a message is in flight: one send on the fixed clock,
    // its save, then the boundary. (Each fake send costs 60 s, so an earlier
    // part would outlast the daily's 55 s wait here; real sends do not.)
    const message = family(docs[0].source_id);
    const delivered = [...c.perPart.keys()].filter(id => family(id) === message).length;
    if (++sends < 6 || delivered < byId.get(message).parts) return arm();
    clock.now = Math.max(clock.now, T0 + DAY);
    sentBeforeDaily = c.deliveries; receiptsBeforeDaily = f.receipts.length;
    x.phase("daily-2");
    starting = x.daily("daily-2");                    // starts with a catch-up send in flight
  });
  arm();
  const previewsBefore = f.previews;
  const resumed = await x.catchupWindow("catchup-resume");
  assert.equal(resumed.error, null, resumed.error?.stack);
  assert.ok(starting, "the next daily started while catch-up was sending");
  assert.equal(c.deliveries, sentBeforeDaily, "the window sent nothing more once the daily was waiting");
  assert.equal(c.resendLog.length, 2, "stop B cost exactly one resend");
  // The window closed calmly, as catching up, and claimed nothing.
  assert.equal(resumed.result.gmail_yielded_to_daily, true);
  assert.equal(resumed.result.more_history, true);
  assert.ok(resumed.output.includes(GMAIL_YIELD_NOTE), "the owner is told it will continue");
  assert.doesNotMatch(resumed.output, /NOT advanced|could not|[1-9]d* failed|error/iu);
  const closed = f.receipts[receiptsBeforeDaily];
  assert.ok(f.previews > previewsBefore, "the manual handoff checked multipart replacements");
  assert.equal(resumed.result.gmail_budget_state, "progress", "cleared replacements do not hide saved work");
  assert.equal(closed.status, "ready");
  assert.match(closed.detail, /^gmail \S+ catching up; .*more_history=1/u);
  assert.equal(closed.walk_complete, false);
  assert.equal(closed.complete_sweep, false);
  assert.equal(closed.provider_check_complete, false);
  assert.equal(closed.issue_code, undefined);
  note("catch-up stepped aside:", JSON.stringify({ status: closed.status, detail: closed.detail.split(";")[0],
    walk_complete: closed.walk_complete, complete_sweep: closed.complete_sweep }));

  const overlap = await starting;
  const s4 = await x.snapshot("after daily-2 (started during the catch-up window)");
  note("daily-2, started during the catch-up window:", sourceLine(overlap));
  assert.equal(c.overlapSends, 0, "no send happened without exactly one lock holder");
  assert.notEqual(overlap.reason_code, "brain_lifecycle_busy");
  assert.ok(overlap.lock_wait_ms <= 55_000, `the daily waited ${overlap.lock_wait_ms} ms`);
  assert.equal(overlap.sources.length, 1, "the daily ran its Gmail leg in its own slot");
  assert.ok(c.sendsBy["daily-2"] > 0, "and that leg carried the walk on");
  assert.equal(c.resendLog.length, 2, "stepping aside resent nothing");
  assert.equal(s4.walk_done, false);
  assert.equal(overlap.sources[0].freshness_advanced, false, "still incomplete, still not current");
  assert.equal(f.receipts.at(-1).complete_sweep, false);

  // ===== 4. run the loop out and count =====================================
  x.phase("catchup-finish");
  let windows = 0;
  while (!x.walkDone() && windows++ < 20) {
    const next = await x.catchupWindow("catchup-finish");
    assert.equal(next.error, null, next.error?.stack);
    const r = f.state().gmail_recovery;
    note("  catch-up window", windows, JSON.stringify({ pages: r?.pages_completed ?? "done", stage: r?.stage || (r ? "list" : "-"),
      history_id: f.state().history_id, more_history: next.result?.more_history, deliveries: c.deliveries, saves: c.saves,
      receipt: { walk_complete: next.receipt.walk_complete, complete_sweep: next.receipt.complete_sweep } }));
    if (!x.walkDone()) assert.notEqual(next.receipt.complete_sweep, true, "no complete-sweep stamp before the walk is complete");
  }
  const end = await x.snapshot("walk complete");
  const sendsAtWalkEnd = c.deliveries, savesAtWalkEnd = c.saves;

  // ===== 5. the daily after the walk is complete ============================
  x.phase("daily-3");
  clock.now = Math.max(clock.now, T0 + 2 * DAY);
  const third = await x.daily("daily-3");
  await x.snapshot("after daily-3");
  note("daily-3:", sourceLine(third));

  const state = f.state();
  const done = x.receipted();
  const partsDone = done.reduce((sum, m) => sum + m.parts, 0);
  const lost = mailbox.filter(m => !done.includes(m));
  const neverDelivered = mailbox.flatMap(partIds).filter(id => !c.perPart.has(id));
  const unknownParts = [...c.perPart.keys()].filter(id => !mailbox.flatMap(partIds).includes(id));
  const skipped = Object.keys(state.skipped || {}).length;
  const perKind = kind => {
    // Saves between one send and the next. The last send of a window also
    // carries the end-of-window saves, so report the most common value too.
    const values = c.sendKind.map((k, i) => k === kind ? (c.savesAfterSend[i] || 0) : null).filter(v => v !== null);
    const tally = {}; for (const v of values) tally[v] = (tally[v] || 0) + 1;
    return { sends: values.length, mean: +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(2),
      most_common: Number(Object.entries(tally).sort((a, b) => b[1] - a[1])[0][0]), tally };
  };
  const counts = {
    messages: mailbox.length, parts: TOTAL_PARTS,
    unique_parts_done: partsDone, unique_parts_delivered: c.perPart.size,
    stored_before_walk_sent_once_for_receipt: mailbox.filter(m => m.old).reduce((sum, m) => sum + m.parts, 0),
    deliveries: sendsAtWalkEnd, deliveries_after_walk: c.deliveries - sendsAtWalkEnd,
    resends: c.resendLog.length, resend_detail: c.resendLog,
    lost_messages: lost.length, parts_never_delivered: neverDelivered.length, skipped,
    body_reads: f.reads.length, body_rereads: f.reads.length - new Set(f.reads).size,
    max_workers_inside: c.maxWorkers, sends_with_two_workers: c.overlapSends,
    checkpoint_writes_to_walk_end: savesAtWalkEnd, writes_by_phase: c.savesByPhase,
    writes_per_message_overall: +(savesAtWalkEnd / mailbox.length).toFixed(2),
    writes_per_one_part_send: perKind("one-part"), writes_per_multipart_send: perKind("multipart"),
    retry_debt_left: Object.keys(state.gmail_retry || {}).length,
    part_progress_left: Object.keys(state.gmail_part_progress || {}).length,
  };
  note("COUNTS", JSON.stringify(counts, null, 1));
  if (process.env.GMAILCATCH_TRACE) writeFileSync(process.env.GMAILCATCH_TRACE, x.lines.join("\n") + "\n");

  assert.equal(end.walk_done, true, "the walk finishes");
  assert.equal(lost.length, 0, "no message is lost");
  assert.equal(neverDelivered.length, 0, "every part reached the Worker");
  assert.deepEqual(unknownParts, []);
  assert.equal(partsDone, TOTAL_PARTS);
  assert.equal(skipped, 0);
  assert.equal(c.resendLog.length, 2, "one resend per hard stop and none otherwise");
  assert.equal(c.deliveries - sendsAtWalkEnd, 0, "nothing is sent again once the walk is complete");
  assert.equal(c.overlapSends, 0);
  assert.equal(counts.writes_per_one_part_send.most_common, 1, "one checkpoint write per settled one-part message");
  assert.equal(counts.retry_debt_left, 0);
  assert.equal(counts.part_progress_left, 0);
}));

// A Gmail run outside the daily gives way when the daily's slot arrives: it
// finishes the message in hand, saves, closes as catching up and releases the
// lifecycle lock, so the daily runs its sources. The walk resumes afterwards.
test("GAP: a daily that starts during a catch-up window still runs in its slot", t => scenario(t, async x => {
  const { f, c, clock } = x;
  x.phase("catchup");
  clock.now = T0 - 3 * SEND_MS;                      // catch-up began just before 09:00
  let starting = null, sends = 0;
  const arm = () => x.duringSend(async () => {
    if (++sends < 3) return arm();
    starting = x.daily("daily");                      // 09:00, a catch-up send is in flight
  });
  arm();
  const savedBefore = x.receipted().length;
  const window = await x.catchupWindow("catchup");
  assert.equal(window.error, null, window.error?.stack);
  assert.ok(starting, "the daily started during the catch-up window");
  // What stepping aside cost: the message in flight was saved, nothing after it was sent.
  assert.equal(c.deliveries, 3, "the window stopped at the message boundary");
  assert.equal(x.receipted().length - savedBefore, 3, "all three messages are saved with their receipts");
  const dailyResult = await starting;
  assert.equal(c.overlapSends, 0, "never two workers sending");
  assert.notEqual(dailyResult.reason_code, "brain_lifecycle_busy",
    `the daily was turned away after ${dailyResult.lock_wait_ms} ms with ${dailyResult.sources.length} sources checked`);
  assert.equal(dailyResult.sources.length, 1, "the daily ran its Gmail leg in its own slot");

  assert.equal(c.sendsBy.catchup, 3);
  assert.equal(window.result.gmail_yielded_to_daily, true);
  assert.ok(window.output.includes(GMAIL_YIELD_NOTE));
  assert.ok(c.sendsBy.daily > 0, "the daily carried the walk on from the saved window");
  assert.equal(c.resendLog.length, 0, "and resent nothing");
  await x.snapshot("after the daily that the catch-up gave way to");

  // The walk resumes later. One hard stop on the way: at most one part again.
  x.phase("resume");
  let seen = 0;
  x.kill(() => ++seen === 5);
  await x.catchupWindow("resume-killed");
  x.bury();
  await x.snapshot("hard stop after the resume, disk as left");
  let windows = 0;
  while (!x.walkDone() && windows++ < 20) {
    const next = await x.catchupWindow("resume");
    assert.equal(next.error, null, next.error?.stack);
    if (!x.walkDone()) assert.notEqual(next.receipt.complete_sweep, true);
  }
  await x.snapshot("walk complete");
  assert.equal(x.walkDone(), true, "the walk finishes");
  const done = x.receipted();
  assert.equal(mailbox.filter(m => !done.includes(m)).length, 0, "no message is lost");
  assert.equal(mailbox.flatMap(partIds).filter(id => !c.perPart.has(id)).length, 0, "every part reached the Worker");
  assert.equal(Object.keys(f.state().skipped || {}).length, 0);
  assert.equal(c.resendLog.length, 1, "the hard stop resent one part; stepping aside resent none");
  assert.equal(c.overlapSends, 0);

  x.phase("daily-after");
  clock.now = Math.max(clock.now, T0 + DAY);
  const after = await x.daily("daily-after");
  assert.equal(after.status, "complete");
  assert.equal(after.sources[0].check_verified, true, "only the daily after the finished walk reports Gmail checked");
}));

// The note the daily leaves is narrow: only for an ordinary ingest holder, only
// while the daily keeps asking, and gone once the daily is in.
test("NOTE: who is asked to step aside, for how long, and a window that starts while the daily waits", t => scenario(t, async x => {
  const { f, c, clock } = x;
  const busy = () => { try { x.lease("daily-refresh").release(); return null; } catch (error) { return error.code; } };

  // Another lifecycle operation is never asked; the daily is turned away as before.
  const update = x.lease("update");
  assert.equal(busy(), "brain_lifecycle_busy");
  assert.equal(update.yieldRequested(), false);
  update.release();

  // An ingest holder is asked, for one minute after the daily last tried.
  const first = x.lease("ingest");
  assert.equal(first.yieldRequested(), false, "nobody is waiting yet");
  assert.equal(busy(), "brain_lifecycle_busy");
  assert.equal(first.yieldRequested(), true);
  clock.now += 61_000;
  assert.equal(first.yieldRequested(), false, "a daily that stopped asking is no longer waited on");
  assert.equal(busy(), "brain_lifecycle_busy");
  first.release();

  // A window that slips in before the daily's next try sends nothing and closes calmly.
  const slipped = await x.catchupWindow("slipped-in");
  assert.equal(slipped.error, null, slipped.error?.stack);
  assert.equal(c.deliveries, 0, "it sent nothing");
  assert.equal(slipped.result.gmail_yielded_to_daily, true);
  assert.equal(slipped.receipt.status, "ready");
  assert.equal(slipped.receipt.walk_complete, false);
  assert.equal(slipped.receipt.complete_sweep, false);
  await x.snapshot("after a window that slipped in");

  // `brain ingest --from gmail` itself hands its own lease's probe to the Gmail
  // leg, and no other source gets one.
  const seen = {};
  clock.now += 61_000;                              // the earlier note has lapsed
  const viaCommand = from => cmdIngest(f.manifestPath, { flags: { from }, lifecycleLockOptions: x.lifecycle,
    ingestRemote: async (_m, _path, _flags, legOptions) => {
      const probe = legOptions?.lifecycleYieldRequested;
      seen[from] = probe ? [probe(), busy(), probe()] : null;
      return {};
    } });
  await viaCommand("gmail");
  await viaCommand("drive");
  assert.deepEqual(seen, { gmail: [false, "brain_lifecycle_busy", true], drive: null });
  clock.now += 61_000;

  // Once the daily holds the lock the note is gone, so the next window works.
  x.lease("daily-refresh").release();
  let sent = 0;
  x.kill(() => ++sent === 3);                       // stop the window early; two sends are enough
  await x.catchupWindow("after-daily");
  x.bury();
  assert.equal(c.deliveries, 3, "the walk resumed once the daily was done");
}));
