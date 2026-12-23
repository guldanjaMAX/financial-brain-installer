import assert from "node:assert/strict";
import test from "node:test";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";

test("mixed Drive run keeps accepted work and identifies remaining failures", () => {
  const rows = ownerSourceRows([{ kind: "drive", state: "review", source_status: "error", drive_partial_failed_count: 2 }]);
  assert.equal(rows.length, 1, "real owner projection reached");
  assert.match(rows[0], /saved some files; 2 files still need attention/);
});

test("a later Gmail failure distinguishes saved omissions from its operational failure", () => {
  const rows = ownerSourceRows([{ kind: "gmail", state: "broken", gmail_unreadable_count: 1 }]);
  assert.equal(rows.length, 1, "one owner sentence contains both the refresh action and the omission");
  assert.match(rows[0], /Needs you.*Help with my Brain.*1 email couldn't be read/);
});

test("every Drive file-attention reason has words on the owner row", () => {
  const reasons = {
    no_text_layer: /image-only/, oversize: /size limit/, parse: /unreadable format/, credential_hold: /held for safety/,
    removal_hold: /awaiting removal review/, removal_kept: /saved copy kept/, family_review: /related files/,
    identity_review: /could not be identified/, item_retry: /waiting to be tried again/,
  };
  for (const [reason, words] of Object.entries(reasons)) {
    const rows = ownerSourceRows([{ kind: "drive", state: "review", last_failure: {
      version: 2, operation_class: "drive_changes_check", error_class: "file_attention", retry_state: "owner_action",
      reason_counts: { [reason]: 1 }, feed_caught_up: true, retained_old_count: reason === "removal_kept" ? 1 : 0,
    } }]);
    assert.equal(rows.length, 1);
    assert.match(rows[0], /1 file was set aside/, reason);
    assert.doesNotMatch(rows[0], /undefined/, reason);
    assert.match(rows[0], words, reason);
  }
});

test("a kept removal on a checked Drive receipt is separate from unreadable files", () => {
  const checked = "2026-12-01T12:00:00Z";
  const source = { kind: "drive", state: "review", checked_at: checked, failed_documents: 1,
    documents_with_searchable_text: 1, last_failure: {
      version: 2, operation_class: "drive_changes_check", error_class: "file_attention", retry_state: "owner_action",
      reason_counts: { removal_kept: 1, parse: 1 }, feed_caught_up: true, retained_old_count: 1,
    } };
  const options = { now: Date.parse(checked) };
  const [row] = ownerSourceRows([source], options);
  assert.match(row, /unreadable format/);
  assert.match(row, /saved copy kept/);
  assert.match(row, /OK.*up to date/);
  const [retry] = ownerSourceRows([{ ...source, last_failure: {
    ...source.last_failure, reason_counts: { removal_kept: 1, item_retry: 1 },
  } }], options);
  assert.match(retry, /Needs you.*waiting to be tried again/);
  const [unexplained] = ownerSourceRows([{ ...source, failed_documents: 2 }], options);
  assert.match(unexplained, /Needs you.*The last update did not finish/);
});
