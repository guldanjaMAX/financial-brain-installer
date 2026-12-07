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
  assert.match(rows[0], /Needs you.*Ask your installer.*1 email couldn't be read/);
});
