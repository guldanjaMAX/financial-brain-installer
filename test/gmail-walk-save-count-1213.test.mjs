import assert from "node:assert/strict";
import test from "node:test";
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
