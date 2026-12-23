// A clock time and a zone name are two facts. Google writes the clock in the
// CALENDAR's zone and names the zone the EVENT was made in
// (https://developers.google.com/workspace/calendar/api/v3/reference/events/list,
// `timeZone`). Printed side by side they moved a 2 PM call by two hours.
// Every owner, guest and address here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { describeWhen, buildEnvelope } from "../connectors/google-calendar.mjs";
import { parseIcs } from "../ingest/ics.mjs";

const CAL = { id: "primary", key: "primary", label: null };
const slot = (dateTime, timeZone) => ({ dateTime, ...(timeZone ? { timeZone } : {}) });
const when = (start, end, extra = {}) => describeWhen({ start, end, ...extra });

test("a call made in New York keeps the Phoenix owner's clock and says whose clock it is", () => {
  const text = when(slot("2026-12-22T14:00:00-07:00", "America/New_York"), slot("2026-12-22T14:45:00-07:00", "America/New_York"));
  assert.match(text, /2:00 PM to 2:45 PM \(UTC-07:00; starts 4:00 PM in America\/New_York\)$/);
  assert.doesNotMatch(text, /\(America\/New_York\)/, "2 PM must never read as New York time");
});

test("a meeting in the owner's own zone reads exactly as before", () => {
  assert.equal(when(slot("2026-06-12T09:00:00-07:00", "America/Phoenix"), slot("2026-06-12T10:30:00-07:00", "America/Phoenix")),
    "When: Friday, 12 June 2026 (2026-06-12), 9:00 AM to 10:30 AM (America/Phoenix)");
  assert.match(when(slot("2026-06-12T18:00:00-07:00"), slot("2026-06-12T19:00:00-07:00")), /7:00 PM \(UTC-07:00\)$/);
  // Denver and Phoenix show the same clock in winter: the name alone is true.
  assert.match(when(slot("2026-01-05T10:00:00-07:00", "America/Denver")), /10:00 AM \(America\/Denver\)$/);
  // One zone, two offsets: the night the clocks change is not a second zone.
  assert.match(when(slot("2026-10-31T22:00:00-07:00", "America/Los_Angeles"), slot("2026-11-01T06:00:00-08:00", "America/Los_Angeles")),
    /10:00 PM to Sunday, 1 November 2026 \(2026-11-01\), 6:00 AM \(America\/Los_Angeles\)$/);
});

test("when it is already another day there, the day is named", () => {
  assert.match(when(slot("2026-12-22T18:00:00-07:00", "Europe/London")), /6:00 PM \(UTC-07:00; starts 1:00 AM on 2026-12-23 in Europe\/London\)$/);
});

test("a series names the clock that stays the same, because the owner's hour moves with the seasons", () => {
  // Every Monday 10 AM in New York: 7 AM in Phoenix in October, 8 AM from November.
  const text = when(slot("2026-10-05T07:00:00-07:00", "America/New_York"), slot("2026-10-05T07:45:00-07:00", "America/New_York"),
    { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] });
  assert.match(text, /7:00 AM to 7:45 AM \(UTC-07:00 on this first date; the series follows America\/New_York, where this starts 10:00 AM, so work out later dates and weekdays from there\)$/);
  // "Every Tuesday 9 AM" in Sydney is a Monday afternoon in Phoenix: the weekday is Sydney's too.
  assert.match(when(slot("2026-10-05T15:00:00-07:00", "Australia/Sydney"), slot("2026-10-05T15:30:00-07:00", "Australia/Sydney"),
    { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU"] }), /the series follows Australia\/Sydney, where this starts 9:00 AM on 2026-10-06, so work out later dates and weekdays from there\)$/);
  // Made in the owner's own zone: nothing to work out.
  assert.match(when(slot("2026-10-05T07:00:00-07:00", "America/Phoenix"), slot("2026-10-05T07:45:00-07:00", "America/Phoenix"),
    { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }), /7:00 AM to 7:45 AM \(America\/Phoenix\)$/);
});

test("a trip that starts and ends in different zones labels each end", () => {
  assert.match(when(slot("2026-12-28T06:00:00-07:00", "America/Phoenix"), slot("2026-12-28T10:30:00-07:00", "America/New_York")),
    /6:00 AM \(America\/Phoenix\) to 10:30 AM \(UTC-07:00; ends 12:30 PM in America\/New_York\)$/);
  // The same trip as an airline sends it, each clock in its own zone and no offsets.
  assert.match(when(slot("2026-12-28T06:00:00", "America/Phoenix"), slot("2026-12-28T12:30:00", "America/New_York")),
    /6:00 AM \(America\/Phoenix\) to 12:30 PM \(America\/New_York\)$/);
});

test("a zone name this computer does not know never replaces the offset, and never stops the load", () => {
  assert.match(when(slot("2026-12-22T14:00:00-07:00", "Made/Up")), /2:00 PM \(UTC-07:00\)$/);
  assert.match(when(slot("2026-12-22T14:00:00", "Made/Up")), /2:00 PM \(Made\/Up\)$/);
});

test("a mailed invite in UTC says so, one with a named zone reads as before", () => {
  const invite = lines => parseIcs(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a1", "SUMMARY:Site call", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n")).events[0].event;
  assert.match(describeWhen(invite(["DTSTART:20261222T210000Z", "DTEND:20261222T214500Z"])), /9:00 PM to 9:45 PM \(UTC\)$/);
  assert.match(describeWhen(invite(["DTSTART;TZID=America/New_York:20261222T160000"])), /4:00 PM \(America\/New_York\)$/);
});

test("the stored text carries it, and the filing day stays the owner's day", () => {
  const { envelope } = buildEnvelope({ id: "e1", status: "confirmed", summary: "Harbor call",
    start: slot("2026-12-22T22:30:00-07:00", "Europe/Berlin"), end: slot("2026-12-22T23:00:00-07:00", "Europe/Berlin") }, { calendar: CAL });
  assert.match(envelope.content, /10:30 PM to 11:00 PM \(UTC-07:00; starts 6:30 AM on 2026-12-23 in Europe\/Berlin\)/);
  assert.equal(envelope.occurred_at, "2026-12-22");
  assert.equal(envelope.metadata.time_zone, "Europe/Berlin");
});
