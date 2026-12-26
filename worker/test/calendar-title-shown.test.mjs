// A calendar entry is a plan, not the paper its title names. "Passport renewal,
// 1:00 PM" was withheld as a passport, so the owner heard that day was free.
// Every entry, name and number here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { filterThinkCandidates } from "../src/lib/think-candidate-policy.js";

const row = (title, extra = {}) => ({ doc_uid: "calendar:gcal:primary:e1", source: "calendar", title: `${title} — 2026-12-30`,
  date_source: "calendar:event_start", snippet: `[${title} — 2026-12-30]\n\nMeeting: ${title}\nWhen: Wednesday, 30 December 2026 (2026-12-30), 9:00 AM`, ...extra });
const shown = (candidate, question = "what is on my calendar on december 30") =>
  filterThinkCandidates([candidate], { question }).rows.length === 1;

test("a meeting about a tax return, a passport or a W-2 is shown", () => {
  for (const title of ["2025 tax return review with Tova", "Passport renewal appointment", "Pick up driver's license", "Credit report call", "W-2 questions with payroll", "Form 1099 Deadline", "Renew Passport", "Passport", "TAX RETURN"]) {
    assert.equal(shown(row(title)), true, title);
  }
  assert.equal(shown(row("Passport renewal", { date_source: "calendar:all_day_start" })), true, "all day");
});

test("meeting notes, letters and clocks survive while only identity digits are masked", () => {
  const original = row("Passport number: X1234567", {
    snippet: "Meeting: Passport number: X1234567\nWhen: 9:00 AM\nNotes:\nSSN 123-45-6789. Bring 2 photos at 10:45.\nCONSUMER CREDIT REPORT",
    metadata: { passport_number: "X1234567", dob: "1990-03-20" },
    source_excerpts: ["National ID # A829876. Room 23", "Driver's license no. B654321"]
  });
  const [masked] = filterThinkCandidates([original], {}).rows;
  assert.equal(masked.title, "Passport number: X••••••• — 2026-12-30");
  assert.match(masked.snippet, /SSN •••-••-••••. Bring 2 photos at 10:45/);
  assert.equal(masked.metadata.passport_number, "X•••••••");
  assert.doesNotMatch(JSON.stringify(masked), /1234567|123-45|829876|654321|1990/);
  assert.match(masked.source_excerpts[0], /Room 23/);
  assert.equal(original.metadata.passport_number, "X1234567");
});

test("papers keep the previous solicitation rules", () => {
  assert.equal(shown(row("Passport scan", { source_kind: "drive" })), false);
  for (const source of [undefined, "drive:modified", "gmail_internal"]) {
    assert.equal(shown(row("2025 tax return", { date_source: source, snippet: "text" })), false, String(source));
    assert.equal(shown(row("W-2 from payroll", { date_source: source, snippet: "text" })), false, String(source));
  }
});

import { calendarBrain, timed } from "./helpers/calendar-brain.mjs";
test("the day, search and saved citations keep the event and mask its ID numbers", async t => {
  const b = await calendarBrain(t);
  await b.google([timed("renew", "Passport renewal X-ray, SSN 123-45-6789",
    "2026-12-07T15:00:00-07:00", "2026-12-07T16:00:00-07:00",
    { event: { description: "Passport number: P7654321. Bring 2 photos to room 28." } })]);
  const answer = await b.think("whats on my calendar today");
  assert.match(answer.answer, /3:00 PM to 4:00 PM: Passport renewal X-ray, SSN •••-••-••••/);
  assert.match(answer.answer, /Passport number: P•••••••. Bring 2 photos to room 28/);
  const hits = await b.search("renewal");
  assert.match(hits.results[0].title, /SSN •••/);
  assert.doesNotMatch(JSON.stringify([answer, hits]), /123-45|7654321/);
});

test("a calendar title does not exempt sensitive attendee labels from screening", () => {
  for (const extra of [
    { snippet: "Meeting: Review\nAttendees: Person One, SSN 123-45-6789\nWhen: 9:00 AM" },
    { snippet: "Meeting: Review\nDeclined: SSN •••-••-••••" },
    { metadata: { attendees: ["Person One", "SSN 123-45-6789"] } },
  ]) {
    const decision = filterThinkCandidates([row("Review", extra)], { question: "When is the review?" });
    assert.deepEqual(decision.withheld, { count: 1, examined_count: 1, reasons: ["unsolicited_sensitive_record"] });
    assert.deepEqual(decision.rows, []);
  }
});
