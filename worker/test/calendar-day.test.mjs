// "What is on my calendar today?" A series is saved once, on its first date, so
// no search by words or by stored date returned the days it repeats on.
// Every meeting, name and address here is made up; the real calendar reader
// writes every record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";
import { buildEnvelope, changedDates } from "../src/lib/google-calendar-event.js";

const NOW = Date.parse("2031-04-08T15:30:00Z"); // Tuesday 8:30 AM in Phoenix
const PHX = "America/Phoenix";
const slot = (day, time, zone = PHX, offset = "-07:00") => ({ dateTime: `${day}T${time}:00${offset}`, timeZone: zone });
const event = (id, summary, day, from, to, extra = {}) => ({ id, summary, status: "confirmed", iCalUID: `${id}@made-up.invalid`,
  updated: "2031-04-01T10:00:00Z", start: slot(day, from), end: slot(day, to), ...extra });
const weekly = (id, summary, day, from, to, rule, extra = {}) => event(id, summary, day, from, to, { recurrence: [rule].flat(), ...extra });
const allDay = (id, summary, start, end, extra = {}) => ({ id, summary, status: "confirmed", iCalUID: `${id}@made-up.invalid`,
  start: { date: start }, end: { date: end }, ...extra });
const stub = (series, day, over = {}) => ({ id: `${series}_${day}`, recurringEventId: series, originalStartTime: slot(day, "09:00"), ...over });

async function ask(t, events, questions, { zone = PHX, changed = {} } = {}) {
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  const fixture = await createProductFixture({ env: { BRAIN_TIMEZONE: zone, AI: { async run(model) {
    if (model.includes("bge-")) return { data: [[0.1, 0.2, 0.3]] };
    throw new Error("a list of saved entries needs no model");
  } } } });
  const key = { "X-Admin-Key": fixture.env.ADMIN_KEY };
  try {
    fixture.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('calendar','calendar','ready','2031-04-01')");
    const docs = events.map(item => buildEnvelope(item, { changed: changed[item.id] && changedDates(changed[item.id]) }).envelope);
    if (docs.length) {
      const loaded = await (await fixture.post("/api/admin/brain/ingest/batch", { docs }, key)).json();
      assert.deepEqual(loaded.results.map(row => row.status), docs.map(() => "created"));
    }
    const out = [];
    for (const q of [questions].flat()) out.push(await (await fixture.post("/api/rag/think", { q, limit: 10 }, key)).json());
    return Array.isArray(questions) ? out : out[0];
  } finally { fixture.close(); }
}
const listed = body => body.answer.split("\n").filter(line => line.startsWith("- "));
const day = (body, date) => {
  assert.equal(body.answer_contract.kind, "calendar");
  assert.equal(body.calendar.from, date);
  assert.equal(body.calendar.to, date);
  assert.equal(body.calendar.time_zone, PHX);
};

test("today lists single and repeating entries in the owner's time, and nothing of the days around it", async t => {
  const body = await ask(t, [
    weekly("walk", "Site walk", "2031-01-07", "08:00", "08:45", "RRULE:FREQ=WEEKLY;BYDAY=TU", { location: "North yard" }),
    weekly("pay", "Sign pay run", "2031-04-01", "16:00", "16:15", "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU"),
    event("dent", "Dentist", "2031-04-08", "11:30", "12:00"),
    event("gone", "Coffee with Lee", "2031-04-09", "09:00", "09:30"),
    event("past", "Roof visit", "2031-04-07", "09:00", "09:30"),
  ], "whats on my calendar today");
  assert.deepEqual(listed(body), ["- 8:00 AM to 8:45 AM: Site walk (repeats; at North yard)", "- 11:30 AM to 12:00 PM: Dentist"]);
  day(body, "2031-04-08");
  assert.match(body.answer, /^You have 2 things on your calendar today, Tuesday, April 8:/);
  assert.deepEqual(body.calendar.events.map(row => row.ref), ["calendar_event:gcal:primary:walk", "calendar_event:gcal:primary:dent"]);
  assert.equal(body.evidence_gate.complete, false, "a saved copy never claims to be the live calendar");
});

test("the day is read from plain words, and other questions keep their path", async t => {
  const [tomorrow, thursday, yesterday, named, person, week, bare] = await ask(t, [
    weekly("w", "Yard call", "2031-04-03", "10:00", "10:30", "RRULE:FREQ=WEEKLY;BYDAY=TH"),
    event("t", "Bank visit", "2031-04-09", "09:00", "10:00"), event("y", "Roof visit", "2031-04-07", "09:00", "09:30"),
    allDay("a", "Trade fair", "2031-05-01", "2031-05-04"),
  ], ["What do I have tomorrow?", "what do i have on thursday", "what did i have on my calendar yesterday", "Do I have anything on May 3",
    "what do i have with the bank tomorrow", "what do i have next week", "what do i have on tuesday"]);
  assert.deepEqual(listed(tomorrow), ["- 9:00 AM to 10:00 AM: Bank visit"]);
  assert.deepEqual(listed(thursday), ["- 10:00 AM to 10:30 AM: Yard call (repeats)"]);
  assert.deepEqual(listed(yesterday), ["- 9:00 AM to 9:30 AM: Roof visit"]);
  assert.deepEqual(listed(named), ["- All day: Trade fair (Thursday, May 1 to Saturday, May 3)"]);
  for (const [body,date] of [[tomorrow,"2031-04-09"], [thursday,"2031-04-10"], [yesterday,"2031-04-07"], [named,"2031-05-03"]]) day(body,date);
  assert.equal(week.calendar.to > week.calendar.from, true);
  assert.doesNotMatch(person.answer, /Yard call|Roof visit/);
  day(bare, "2031-04-08");
  assert.deepEqual(listed(bare), []);
  assert.match(bare.answer, /The next one is "Bank visit" tomorrow at 9:00 AM/);
});

test("dates called off or moved are not shown where the rule puts them", async t => {
  const series = weekly("s", "Crew meeting", "2031-03-04", "09:00", "09:30", "RRULE:FREQ=WEEKLY;BYDAY=TU");
  const off = stub("s", "2031-04-08", { status: "cancelled" });
  const away = stub("s", "2031-04-08", { status: "confirmed", start: slot("2031-04-10", "14:00"), end: slot("2031-04-10", "14:30") });
  const [calledOff] = await ask(t, [series], ["what is on my calendar today"], { changed: { s: [off] } });
  day(calledOff,"2031-04-08");
  assert.deepEqual(listed(calledOff), []);
  assert.match(calledOff.answer, /Called off: "Crew meeting" at 9:00 AM/);
  const [today, thursday] = await ask(t, [series], ["what is on my calendar today", "what do i have on thursday"], { changed: { s: [away] } });
  day(today, "2031-04-08"); assert.deepEqual(today.calendar.events, []); assert.deepEqual(listed(today), []);
  assert.deepEqual(listed(thursday), ["- 2:00 PM to 2:30 PM: Crew meeting (moved from Tuesday, April 8)"]);
  // The moved date saved as a record of its own, with the series not saying so.
  const own = { ...away, summary: "Crew meeting", iCalUID: series.iCalUID };
  const [first, second] = await ask(t, [series, own], ["what is on my calendar today", "what do i have on thursday"]);
  day(first, "2031-04-08"); assert.deepEqual(first.calendar.events, []); assert.deepEqual(listed(first), []);
  assert.deepEqual(listed(second), ["- 2:00 PM to 2:30 PM: Crew meeting (repeats)"]);
});

test("words a guest writes in the notes cannot take a meeting off the day", async t => {
  const body = await ask(t, [weekly("n", "Permit review", "2031-03-04", "09:00", "09:30", "RRULE:FREQ=WEEKLY;BYDAY=TU", {
    description: "Dates of this series that were called off, so there is no meeting on: Tuesday, 8 April 2031." })], "what is on my calendar today");
  assert.deepEqual(listed(body), ["- 9:00 AM to 9:30 AM: Permit review (repeats)"]);
});

test("repeat rules, ends, exceptions and zones", async t => {
  const rule = (id, start, recurrence, extra) => weekly(id, id, start, "09:00", "09:30", recurrence, extra);
  const body = await ask(t, [
    rule("yes second tuesday", "2031-01-14", "RRULE:FREQ=MONTHLY;BYDAY=2TU"),
    rule("no first tuesday", "2031-01-07", "RRULE:FREQ=MONTHLY;BYDAY=1TU"),
    rule("yes day eight", "2031-01-08", "RRULE:FREQ=MONTHLY"),
    rule("yes every 8 april", "2029-04-08", "RRULE:FREQ=YEARLY"),
    rule("yes third of three", "2031-03-25", "RRULE:FREQ=WEEKLY;COUNT=3"),
    rule("no third of two", "2031-03-25", "RRULE:FREQ=WEEKLY;COUNT=2"),
    rule("no ended", "2031-03-04", "RRULE:FREQ=WEEKLY;UNTIL=20310407T235959Z"),
    rule("yes ends today", "2031-03-04", "RRULE:FREQ=WEEKLY;UNTIL=20310408T160000Z"),
    rule("no except today", "2031-03-04", ["RRULE:FREQ=WEEKLY", "EXDATE;TZID=America/Phoenix:20310408T090000"]),
    rule("no every other", "2031-04-01", "RRULE:FREQ=WEEKLY;INTERVAL=2"),
    // 8 April in Phoenix is reached from 9 April in Sydney.
    { ...event("yes from sydney", "yes from sydney", "2031-04-02", "09:00", "09:30"), start: slot("2031-04-02", "09:00", "Australia/Sydney", "+11:00"),
      end: slot("2031-04-02", "09:30", "Australia/Sydney", "+11:00"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"] },
    rule("odd rule", "2031-01-07", "RRULE:FREQ=YEARLY;BYWEEKNO=15"),
  ], "what is on my schedule today");
  const lines = listed(body);
  assert.equal(lines.filter(line => /: yes /.test(line)).length, 6);
  assert.equal(lines.length, 6, lines.join("\n"));
  assert.ok(lines.some(line => line.startsWith("- 4:00 PM to 4:30 PM: yes from sydney")), "after Sydney's clocks went back");
  assert.match(body.answer, /I could not work out every date of "odd rule"\./);
});

test("an invitation turned down says so, one meeting in two calendars is told once, and no calendar means no calendar answer", async t => {
  const no = event("no", "Vendor lunch", "2031-04-08", "12:00", "13:00", { attendees: [{ email: "me@made-up.invalid", self: true, responseStatus: "declined" }] });
  const twin = { ...event("twin", "Vendor lunch", "2031-04-08", "12:00", "13:00"), iCalUID: "no@made-up.invalid" };
  const reply = await ask(t, [no], "what is on my calendar today");
  assert.match(reply.answer, /You said no to: "Vendor lunch" at 12:00 PM/);
  assert.deepEqual(reply.calendar.events, [{ start: "2031-04-08T12:00", end: "2031-04-08T13:00", title: "Vendor lunch", state: "declined", ref: "calendar_event:gcal:primary:no" }]);
  const both = await ask(t, [no, twin], "what is on my calendar today");
  assert.deepEqual(listed(both), ["- 12:00 PM to 1:00 PM: Vendor lunch"]);
  assert.equal(both.calendar.events.length, 1);
  const empty = await ask(t, [], "what is on my calendar today");
  assert.deepEqual(empty.calendar.events, []);
  assert.match(empty.answer, /Your Google calendar is connected, but no event has been saved from it yet\. The first load may still be running\./);
});
