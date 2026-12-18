import assert from "node:assert/strict";
import test from "node:test";
import { googleTestingReminder } from "../operations/google-connection.mjs";

test("the pre-import reminder cannot infer an expired Google grant from old Testing settings", () => {
  const connected = Date.UTC(2026, 0, 10);
  const deadline = connected + 7 * 86_400_000;
  const record = { oauth_testing: true, connected_at: new Date(connected).toISOString() };

  // The actual preflight call has no exchange result. Exercise the same
  // record on both sides of the deadline, including the exact boundary.
  assert.match(googleTestingReminder(record, deadline - 1), /expected to expire/);
  assert.equal(googleTestingReminder(record, deadline), null);
  assert.equal(googleTestingReminder(record, deadline + 86_400_000), null);
  assert.match(googleTestingReminder(record, deadline, { rejected: true }), /check.*Testing/i);
});
