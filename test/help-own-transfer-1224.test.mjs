import assert from "node:assert/strict";
import test from "node:test";
import { buildHelpEvidence, validHelpEvidence } from "../help-evidence.mjs";
import * as contract from "../help-intake-contract.mjs";
import * as workerContract from "../worker/src/lib/help-intake-contract.js";

// All data is made up.
const NOW = Date.parse("2026-12-13T21:50:00Z");
const row = (question, reason, over = {}) => ({ question, status: "not-checked", reason_code: "FIGURE_UNAVAILABLE",
  coverage: "incomplete", difference: "unknown", ...(reason ? { reason } : {}), ...over });
const note = questions => buildHelpEvidence({ diagnostics: { answers: { questions } } }, NOW);
const reasons = text => text.split("\n").filter(line => line.includes("answer_reason"));

test("the help note says why an income check is open, without a name or an amount", () => {
  const text = note([row(1, "own_transfer_unproved"), row(2, "movement_unsettled"), row(4),
    row(9, "own_transfer_unproved", { payee: "Synthetic client", amount: 90000 })]);
  assert.deepEqual(reasons(text), [
    "Source 1 answer_reason: Question 1, 9: income may include a move between own accounts that is not proved.",
    "Source 1 answer_reason: Question 2: the two readings differ only by moves between accounts that are not proved.",
  ]);
  assert.match(text, /^Question 1: not-checked \(FIGURE_UNAVAILABLE\); coverage: incomplete; difference: unknown$/mu,
    "the older line keeps the code that every website knows");
  assert.doesNotMatch(text, /Synthetic|90000/u);
  for (const valid of [validHelpEvidence, contract.validHelpEvidence, workerContract.validHelpEvidence]) assert.equal(valid(text), true);
});

test("a note with no open transfer has no such line, and an unknown or private reason never enters", () => {
  assert.deepEqual(reasons(note([row(1, undefined, { status: "pass", reason_code: "CHECK_OK", coverage: "limited", difference: "none" })])), []);
  assert.deepEqual(reasons(note([row(1, "Synthetic client paid 900"), row(77, "own_transfer_unproved"),
    row(2, "own_transfer_unproved", { status: "pass" })])), []);
  assert.deepEqual(reasons(note(undefined)), []);
});

test("only the exact fixed line is accepted, and an older website can skip it", () => {
  const [line] = contract.helpAnswerReasonLines(Array.from({ length: 10 }, (_, i) => row(i + 1, "own_transfer_unproved")));
  assert.equal(contract.validHelpEvidence(line), true);
  // What the website asks of a line that it does not know.
  assert.match(line, /^[A-Za-z][A-Za-z _-]{0,60}(?: [1-9]\d{0,5})?(?: [a-z_]+)?: /u);
  assert.doesNotMatch(line, /\d(?:[\s().-]*\d){4,}|[\p{L}\p{N}_+/-]{24,}|[$€£¥]|\b(?:balance|account|routing|iban|amount)\b[^\n]{0,30}\d/iu);
  for (const forged of [line.replace("own accounts", "Example Bank"), line.replace("1, 2", "2, 1"), line.replace("1, 2", "1, 1"),
    line.replace("Question 1", "Question 11"), line + " 900", line.replace("Source 1", "Source 2")])
    assert.equal(contract.validHelpEvidence(forged), false, forged);
});
