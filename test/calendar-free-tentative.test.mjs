// "Am I free tomorrow afternoon" needs three facts Google and Outlook both send
// and the earlier release dropped: is the entry marked free, is it only tentative, and what
// did the owner answer.
// https://developers.google.com/workspace/calendar/api/v3/reference/events
//   (`transparency`, `status`, `attendees[].self`)
// https://learn.microsoft.com/en-us/graph/api/resources/event (`showAs`, `responseStatus`)
// Every owner, guest and address here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { renderEvent } from "../connectors/google-calendar.mjs";
import { outlookCalendarInstruction } from "../worker/src/lib/microsoft-calendar-event.js";
import { parseIcs } from "../ingest/ics.mjs";

const at = dateTime => ({ dateTime, timeZone: "America/Phoenix" });
const ME = "rowan@copperfinch.invalid";
const google = (over = {}) => renderEvent({ id: "g1", status: "confirmed", summary: "Studio time",
  start: at("2026-12-23T13:00:00-07:00"), end: at("2026-12-23T15:00:00-07:00"), organizer: { email: "sol@eastdock.invalid" }, ...over });
const invite = (mine, over = {}) => google({ attendees: [{ email: "sol@eastdock.invalid", responseStatus: "accepted" }, { email: ME, self: true, responseStatus: mine }], ...over });
const outlook = (over = {}) => outlookCalendarInstruction({ id: "o1", subject: "Studio time", isAllDay: false, showAs: "busy", responseStatus: { response: "accepted" },
  start: { dateTime: "2026-12-23T20:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-23T22:00:00.0000000", timeZone: "UTC" },
  attendees: [{ type: "required", status: { response: "none" }, emailAddress: { name: "Rowan Ellery", address: ME } }], ...over }, "America/Phoenix").envelope.content;
const STANDING = /Marked |Tentative:|calendar owner/;

test("a hold that is marked free says it does not block the time", () => {
  assert.match(google({ transparency: "transparent" }), /\nMarked free: it does not block this time\.\n/);
  assert.match(outlook({ showAs: "free" }), /\nMarked free: it does not block this time\.\n/);
});

test("an all-day entry marked free promises nothing about the day, because that is how they start", () => {
  const day = { start: { date: "2027-01-05" }, end: { date: "2027-01-08" }, transparency: "transparent" };
  assert.match(google(day), /\nMarked free, as all-day entries usually are, so this does not say the owner has time\.\n/);
  assert.doesNotMatch(google(day), /does not block/);
  assert.match(outlook({ isAllDay: true, showAs: "free", start: { dateTime: "2027-01-05T00:00:00.0000000", timeZone: "UTC" },
    end: { dateTime: "2027-01-06T00:00:00.0000000", timeZone: "UTC" } }), /as all-day entries usually are/);
});

test("a tentative meeting is not told as fixed", () => {
  assert.match(google({ status: "tentative" }), /\nTentative: this is not confirmed\.\n/);
  assert.match(outlook({ showAs: "tentative" }), /\nTentative: this is not confirmed\.\n/);
});

test("the owner's own answer is told without any setting, and only the owner's", () => {
  assert.match(invite("declined"), /\nThe calendar owner declined this invitation\.\n/);
  assert.match(invite("tentative"), /\nThe calendar owner answered maybe\.\n/);
  assert.match(invite("needsAction"), /\nThe calendar owner has not answered this invitation\.\n/);
  assert.doesNotMatch(google({ attendees: [{ email: "sol@eastdock.invalid", responseStatus: "declined" }] }), /calendar owner/);
  assert.doesNotMatch(invite("needsAction", { organizer: { email: ME, self: true } }), /calendar owner/, "nobody answers their own meeting");
  assert.match(invite("declined", { organizer: { email: ME, self: true } }), /The calendar owner declined this invitation./, "but they can still skip it");
  assert.match(outlook({ responseStatus: { response: "declined" } }), /The calendar owner declined this invitation\./);
  assert.match(outlook({ responseStatus: { response: "tentativelyAccepted" } }), /The calendar owner answered maybe\./);
  assert.match(outlook({ responseStatus: { response: "notResponded" } }), /The calendar owner has not answered this invitation\./);
});

test("out of office and working elsewhere in Outlook are told", () => {
  assert.match(outlook({ showAs: "oof" }), /\nMarked out of office\.\n/);
  assert.match(outlook({ showAs: "workingElsewhere" }), /\nMarked working elsewhere\.\n/);
});

test("a normal accepted meeting reads exactly as before", () => {
  assert.doesNotMatch(invite("accepted"), STANDING);
  assert.doesNotMatch(google({ transparency: "opaque" }), STANDING);
  assert.doesNotMatch(google(), STANDING);
  for (const over of [{}, { showAs: "unknown" }, { showAs: undefined, responseStatus: undefined }, { responseStatus: { response: "none" } }, { responseStatus: { response: "organizer" } }]) {
    assert.doesNotMatch(outlook(over), STANDING, JSON.stringify(over));
  }
  const file = parseIcs("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Site call\r\nDTSTART:20261222T210000Z\r\nEND:VEVENT\r\nEND:VCALENDAR").events[0].event;
  assert.doesNotMatch(renderEvent(file), STANDING);
});
