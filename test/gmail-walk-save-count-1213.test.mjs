import assert from "node:assert/strict";
import test from "node:test";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { credentialScannerFingerprint } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { fixture } from "./helpers/gmail-batch-fixture.mjs";

// The older-mail walk settles one message at a time, and every save rewrites
// the whole checkpoint. On a large mailbox that rewrite is the cost of a
// message, so a one-part message may reach the disk once, not four times.
const walk = (run, { messages = 6 } = {}) => fixture(async f => {
  const scanner = credentialScannerFingerprint(true);
  const policy = gmailPolicyFingerprint({ credentialScannerFingerprint: scanner });
  const ids = Array.from({ length: messages }, (_, i) => `old-${i}`);
  // Accepted by an earlier build: stored, marked done, no part receipt yet.
  for (const id of ids) f.stored.add(`gmail:${id}`);
  f.setState({
    ...f.state(), history_id: "prior", gmail_policy_fingerprint: policy,
    done: Object.fromEntries(ids.map(id => [`gmail:${id}`, "revision"])),
    gmail_recovery: { version: 1, policy_fingerprint: policy, anchor_history_id: "anchor",
      page_token: "2500", pages_completed: 5, review_stored: true, complete: false },
  });
  f.history = () => ({ ids: [], deletedIds: [], expired: true, historyId: null });
  f.messagePage = (_token, opts) => opts.pageToken === null
    ? { ids: [], nextPageToken: "500" } : { ids, nextPageToken: "3000" };
  f.respond = docs => new Response(JSON.stringify({
    results: docs.map(doc => ({ source_id: doc.source_id, status: "unchanged", chunks: 1 })) }));
  await run(f, ids);
});

test("a one-part Gmail message is written to the checkpoint once while older mail is walked", () => walk(async (f, ids) => {
  // Saves seen after message N was sent and before message N+1 was sent.
  const savesAfterSend = [];
  f.captureSaves = false;
  f.beforeSave = () => { if (f.calls.length) savesAfterSend[f.calls.length - 1] = (savesAfterSend[f.calls.length - 1] || 0) + 1; };
  const run = await f.once();
  assert.equal(run.error, null);
  assert.equal(f.calls.length, ids.length, "each message is sent once");
  assert.equal(run.state.gmail_recovery.pages_completed, 6, "the walk still moves to the next page");
  for (const id of ids) {
    assert.equal(run.state.done[`gmail:${id}`], "revision");
    assert.equal(run.state.gmail_accepted_parts[`gmail:${id}`].parts.length, 1, "each message gains its part receipt");
  }
  // The last message shares its slot with the end-of-window saves.
  assert.deepEqual(savesAfterSend.slice(0, -1), ids.slice(0, -1).map(() => 1));
}));

test("each settled Gmail message is on disk before the next message is sent", () => walk(async (f, ids) => {
  const onDiskAtSend = [];
  const respond = f.respond;
  f.respond = docs => {
    const saved = f.state();
    onDiskAtSend.push(ids.filter(id => saved.gmail_accepted_parts?.[`gmail:${id}`] &&
      saved.done?.[`gmail:${id}`] === "revision" && !saved.gmail_batch_window.remaining_ids.includes(id)).length);
    return respond(docs);
  };
  const run = await f.once();
  assert.equal(run.error, null);
  assert.deepEqual(onDiskAtSend, ids.map((_, index) => index));
}));

test("a failed read-back after a one-part Gmail send keeps the accepted part and the walk position on disk", () => walk(async (f, ids) => {
  let proofs = 0;
  f.partProof = () => {
    if (++proofs !== 1) return undefined;
    throw Object.assign(new Error("synthetic read-back interruption"), { code: "ECONNRESET" });
  };
  const run = await f.once();
  const state = run.state;
  assert.equal(Object.keys(state.gmail_part_progress?.["gmail:old-0"]?.parts || {}).length, 1, "the accepted part is saved for the retry");
  assert.equal(state.gmail_accepted_parts?.["gmail:old-0"], undefined, "an unread-back message gains no receipt");
  assert.equal(state.gmail_recovery.pages_completed, 5, "the walk does not move past an unsettled message");
  assert.deepEqual(state.gmail_batch_window.remaining_ids, ids, "every message stays queued in the saved window");
  assert.deepEqual(state.done, {}, "no message is marked done without its read-back");
}));

const messages = (page, count) => Array.from({ length: count }, (_, i) => page + "-" + i);
const timeout = () => new DOMException("synthetic private transport detail", "TimeoutError");

test("daily Gmail resumes a bootstrap page and survives one lost D1 confirmation in the next", t => fixture(async f => {
  const first = messages("older", 500), second = messages("oldest", 500), fresh = messages("new", 3);
  const state = f.state();
  delete state.history_id;
  f.setState(state);
  f.messagePage = (_token, { pageToken }) => pageToken
    ? { ids: second, nextPageToken: "more" }
    : { ids: f.calls.length ? fresh : first, nextPageToken: "older" };
  const skips = new Set([...first.slice(138, 164), ...second.slice(0, 2), ...second.slice(-16)]);
  f.customEnvelope = id => skips.has(id)
    ? { skip: { reason: "synthetic quality omission" }, unreadable_content: "quality", retain_existing: true }
    : { version: "revision", envelope: { source_id: id, source_type: "gmail",
        title: "Synthetic mail", content: "Ordinary invented correspondence for the offline daily refresh." } };
  f.options = { ingestNowMs: () => f.calls.length, ingestDeadlineAt: 138 };
  const seed = await f.once();
  assert.ifError(seed.error);
  assert.equal(seed.state.gmail_batch_window.remaining_ids.length, 362);
  // Opt in for the physical rewrite stress run. The normal suite uses the
  // same writer and window sizes without writing tens of GB per run.
  if (process.env.BRAIN_TEST_GMAIL_73MB === "1") {
    const pad = "x".repeat(1024);
    for (let i = 0; i < 72000; i++) seed.state.skipped["gmail:historical-" + i] = pad;
    f.setState(seed.state);
  }
  const path = join(dirname(f.manifestPath), ".brain-ingest-gmail.json");
  let now = Date.parse("2026-01-01T12:00:00Z"), confirmations = 0;
  const windows = [];
  const target = second[142];
  f.calls.length = 0;
  f.options = { ingestNowMs: () => now };
  f.respond = docs => {
    now += 960;
    return Response.json({ results: docs.map(({ source_id }) => {
      f.stored.add("gmail:" + source_id);
      return { source_id, status: fresh.includes(source_id) ? "created" : "updated", chunks: 1 };
    }) });
  };
  f.partProof = (_url, options) => {
    const { source_ids } = JSON.parse(options.body);
    if (source_ids.length !== 1 || source_ids[0] !== target) return;
    const saved = f.state();
    if (++confirmations === 1) {
      const pending = saved.gmail_batch_window;
      t.diagnostic(JSON.stringify({ bytes: statSync(path).size, sent: f.calls.length,
        window: pending.ids.length, pending: pending.remaining_ids.length }));
      assert.equal(pending.remaining_ids.length, 361);
      assert.equal(pending.remaining_ids[0], target);
      assert.equal(f.calls.length, 336 + 140 + 1);
      now += 60_000;
      throw timeout();
    }
    assert.ok(saved.gmail_part_progress["gmail:" + target]);
    assert.equal(saved.done["gmail:" + target], undefined);
  };
  const plan = { ready: true, enabled: true, identity: { id: "fixture-daily" },
    manifest_path: f.manifestPath, max_runtime_minutes: 10,
    sources: [{ key: "gmail", run_key: "gmail", source_names: ["gmail"],
      class: "machine-pull", owner: "daily-task", status: "ready" }] };
  const daily = await runDailyRefresh({ plan, now: () => new Date(now),
    acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: () => ({}),
    runSource: async (_source, lease) => {
      const run = await f.once({ only: "gmail" }, { allowPartialRefresh: true, deferGmailRemovals: true,
        ingestDeadlineAt: lease.deadlineAt, gmailReadAttempts: lease.gmailReadAttempts });
      windows.push(run);
      if (run.error) throw run.error;
      return run.result;
    },
  });
  assert.equal(windows.length, 2);
  assert.match(windows[0].output, /window=500; pending=362/);
  assert.equal(windows[0].receipt.docs_updated, 336);
  assert.match(windows[1].output, /window=503; pending=503/);
  assert.equal(f.calls.filter(([id]) => id === target).length, 1);
  assert.equal(confirmations, 2, windows[1].output.match(/Gmail refresh did not finish[^\n]+/)?.[0]);
  assert.ifError(windows[1].error);
  assert.equal(daily.sources[0].reason_code, "gmail_continuation_budget");
  assert.equal(daily.sources[0].freshness_advanced, false);
  const saved = windows[1].state;
  assert.ok(saved.gmail_accepted_parts["gmail:" + target]);
  assert.equal(saved.gmail_recovery.pages_completed, 1);
  assert.ok(saved.gmail_batch_window.remaining_ids.length < 361);
  f.partProof = undefined;
  const resume = await f.once();
  assert.ifError(resume.error);
  assert.equal(resume.state.gmail_recovery.pages_completed, 2);
  assert.equal(resume.state.gmail_batch_window, undefined);
  assert.equal(resume.receipt.docs_added, 3);
  assert.equal(windows[1].receipt.docs_updated + resume.receipt.docs_updated, 500 - 18);
  assert.equal(new Set(f.calls.flat()).size, f.calls.length);
  assert.equal(f.forgotten, 0);
}));

for (const budget of [false, true]) test("Gmail keeps an unconfirmed part on " +
  (budget ? "insufficient retry time" : "repeated timeout"), () => fixture(async f => {
  f.ids = ["pending", "later"];
  let attempts = 0;
  let clock = 0;
  f.options = { ingestNowMs: () => clock, ingestDeadlineAt: budget ? 90_000 : 180_000 };
  f.partProof = () => { attempts++; clock += 60_000; throw timeout(); };
  const stopped = await f.once();
  assert.equal(attempts, budget ? 1 : 2);
  assert.match(stopped.error.message, /checking saved mail.*timed out.*INGEST_FAILED/);
  assert.doesNotMatch(stopped.error.message, /synthetic private/);
  assert.equal(stopped.receipt.failure_evidence.operation_class, "gmail_saved_mail_check");
  assert.equal(stopped.state.history_id, "prior");
  assert.deepEqual(stopped.state.gmail_batch_window.remaining_ids, f.ids);
  assert.ok(stopped.state.gmail_part_progress["gmail:pending"]);
  assert.deepEqual(stopped.state.done, {});
  f.partProof = undefined;
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.equal(resumed.state.history_id, f.marker);
  assert.deepEqual(f.calls.flat(), f.ids);
}));

test("Gmail stops before retrying a confirmation if the checkpoint cannot be replaced", () => fixture(async f => {
  f.ids = ["pending", "later"];
  let attempts = 0;
  f.partProof = () => {
    attempts++;
    f.stateSaveOptions = { rename() { throw Object.assign(new Error("synthetic private failure"), {code:"EIO"}); } };
    throw timeout();
  };
  const stopped = await f.once();
  assert.equal(attempts, 1);
  assert.match(stopped.error.message, /saving local progress.*INGEST_FAILED/);
  assert.doesNotMatch(stopped.error.message, /synthetic private/);
  assert.equal(stopped.state.history_id, "prior");
  assert.deepEqual(stopped.state.gmail_batch_window.remaining_ids, f.ids);
  assert.deepEqual(stopped.state.done, {});
}));
