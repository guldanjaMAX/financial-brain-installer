// "When did I last talk to Dana" can only find a meeting whose text holds her
// name. The people of a Granola meeting were kept beside the text, not in it.
// Every person and address here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeGranolaRecord } from "../connectors/granola-records.mjs";

const ownerEmail = "rowan@copperfinch.invalid";
const record = (over = {}) => ({ id: "m1", title: "Lease walk-through", meeting_at: "2026-12-17T15:00:00-07:00", exported_at: "2026-12-18T09:00:00-07:00",
  owner_email: ownerEmail, attendees: ["Dana Whitlock", "Rowan Ellery"], transcript: [{ speaker: null, source: "system", start: 1, text: "I will send clause seven." }], ...over });
const content = over => normalizeGranolaRecord(record(over), { ownerEmail }).content;

test("the people listed for the meeting are in its text, and attendance is not claimed", () => {
  assert.match(content(), /\nListed for this meeting \(attendance not confirmed\): Dana Whitlock, Rowan Ellery\n/);
  assert.match(content({ transcript: null, notes: "Clause seven" }), /Dana Whitlock/);
});

test("a meeting with nobody listed reads as before, and a crowd is cut and counted", () => {
  assert.doesNotMatch(content({ attendees: [] }), /Listed for/);
  const crowd = content({ attendees: Array.from({ length: 60 }, (_, i) => `Guest ${i + 1}`) });
  assert.match(crowd, /Guest 40, and 20 more\n/);
  assert.doesNotMatch(crowd, /Guest 41/);
});
