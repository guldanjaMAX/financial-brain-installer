import assert from "node:assert/strict";
import test from "node:test";
import { credentialScannerFingerprint } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { fixture } from "./helpers/gmail-batch-fixture.mjs";

for (const trigger of ["fingerprint mismatch", "expired history"]) {
  test(`Gmail loads new mail during recovery after ${trigger}`, async () => fixture(async f => {
    f.captureSaves = true;
    f.stored.add("gmail:gone-1");
    const scanner = credentialScannerFingerprint(true);
    const policy = gmailPolicyFingerprint({ credentialScannerFingerprint: scanner });
    f.setState({
      ...f.state(),
      history_id: "prior",
      gmail_policy_fingerprint: trigger === "fingerprint mismatch" ? "old-policy" : policy,
      done: { "gmail:seen-0": "revision" },
      skipped: { "gmail:skipped-0": "excluded by policy" },
      gmail_retry: { "gmail:held-1": true },
      gmail_owner_removals: { "gmail:gone-1": "blank_or_quality" },
      gmail_sweep_pending: { blocked: true },
      gmail_recovery: { version: 1, policy_fingerprint: policy, anchor_history_id: "anchor",
        page_token: "2500", pages_completed: 5, review_stored: true, complete: false },
    });
    f.history = () => ({ ids: [], deletedIds: [], expired: true, historyId: null });
    const pageTokens = [];
    f.messagePage = (_token, opts) => {
      pageTokens.push(opts.pageToken);
      return opts.pageToken === null
        ? { ids: ["new-1", "seen-0", "skipped-0", "held-1", "old-0"], nextPageToken: "500" }
        : { ids: ["old-0", "old-1"], nextPageToken: "3000" };
    };

    const run = await f.once();

    assert.equal(run.error, null);
    assert.equal(f.historyReads, trigger === "expired history" ? 1 : 0);
    assert.deepEqual(pageTokens, ["2500", null]);
    const opened = f.saves.find(saved => saved.gmail_batch_window)?.gmail_batch_window;
    assert.deepEqual(opened?.ids, ["held-1", "old-0", "old-1", "new-1"], "the window admits the held retry first");
    assert.deepEqual([...f.reads].sort(), ["held-1", "new-1", "old-0", "old-1"], "no duplicate or previously seen newest mail is fetched");
    assert.ok(f.stored.has("gmail:new-1"));
    assert.equal(run.state.history_id, "prior");
    assert.equal(run.state.gmail_recovery.page_token, "3000");
    assert.equal(run.state.gmail_recovery.pages_completed, 6);
    assert.deepEqual(run.state.gmail_owner_removals, { "gmail:gone-1": "blank_or_quality" });
    assert.equal(f.forgotten, 0);
    assert.equal(run.output.split("\n").filter(line =>
      line.includes("Gmail is catching up on older mail. New mail is still being added.")).length, 1);
  }));
}
