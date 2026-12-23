// The rule of a repeating meeting, told in words an owner can check.
// Rules follow RFC 5545 (https://www.rfc-editor.org/rfc/rfc5545, 3.3.10, 3.8.5.1
// and 3.8.5.2). Every meeting, name and address here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { buildEnvelope, describeRecurrence, readEventTime } from "../connectors/google-calendar.mjs";

const PHX = "America/Phoenix";
const at = (dateTime, timeZone = PHX) => ({ dateTime, timeZone });
const words = (recurrence, start = at("2026-10-06T18:00:00-07:00")) => {
  const info = readEventTime(start);
  return describeRecurrence(recurrence, info.date, info);
};

test("the second Tuesday is not every Tuesday", () => {
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=2TU"], at("2026-02-10T15:00:00-07:00")),
    /^repeats monthly on the second Tuesday of the month, from Tuesday, 10 February 2026, with no end date$/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=-1FR"]), /on the last Friday of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=1MO,3MO"]), /on the first Monday and the third Monday of the month,/);
  // Outlook and Apple write the same rule another way.
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2"]), /on the second Tuesday of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=TU;BYMONTHDAY=8,9,10,11,12,13,14"]),
    /on every Tuesday of the month that falls on day 8, 9, 10, 11, 12, 13 or 14,/);
});

test("the last working day and the last day of the month keep the word last", () => {
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"], at("2026-01-30T11:00:00-07:00")),
    /^repeats monthly on the last weekday \(Monday to Friday\) of the month, from Friday, 30 January 2026/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=SU,MO,TU,WE,TH,FR,SA;BYSETPOS=-1"]), /on the last day of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=SA,SU;BYSETPOS=1"]), /on the first weekend day of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYDAY=MO,TH;BYSETPOS=1,-1"]), /on the first and last day that is a Monday or Thursday of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYMONTHDAY=-1"]), /on the last day of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15"]), /on day 1 and day 15 of the month,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"]), /on day 15 of the month,/);
});

test("a yearly or quarterly rule names its months", () => {
  assert.match(words(["RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH"]), /^repeats yearly on the fourth Thursday of November,/);
  assert.match(words(["RRULE:FREQ=YEARLY;BYMONTH=6;BYMONTHDAY=12"]), /on day 12 of June,/);
  assert.match(words(["RRULE:FREQ=MONTHLY;BYMONTH=1,4,7,10;BYMONTHDAY=15"]), /on day 15 of the month, only in January, April, July and October,/);
  assert.match(words(["RRULE:FREQ=YEARLY;BYMONTH=6"]), /^repeats yearly in June,/);
});

test("weekly rules read exactly as before", () => {
  assert.equal(words(["RRULE:FREQ=WEEKLY;BYDAY=TU,TH"]), "repeats weekly on Tuesday and Thursday, from Tuesday, 6 October 2026, with no end date");
  assert.equal(describeRecurrence(["RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"]), "repeats every 2 weeks on Monday and Wednesday, with no end date");
  assert.equal(describeRecurrence(["RRULE:FREQ=DAILY;COUNT=10"]), "repeats daily, 10 times");
  assert.equal(describeRecurrence(["EXDATE;TZID=America/Phoenix:20260616T140000"]), null);
});

test("the last day is the owner's day, not the day in UTC", () => {
  // "Ends 29 December" in Phoenix is written as one second before 07:00 UTC on the 30th.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261230T065959Z;BYDAY=MO,TU,WE,TH,FR"], at("2026-09-01T08:30:00-07:00")), /until Tuesday, 29 December 2026$/);
  // Los Angeles: the first date is in summer time, the last one is not.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261230T075959Z"], at("2026-09-01T08:30:00-07:00", "America/Los_Angeles")), /until Tuesday, 29 December 2026$/);
  // East of UTC the UTC day is one too early.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261228T145959Z"], at("2026-09-01T09:00:00+09:00", "Asia/Tokyo")), /until Monday, 28 December 2026$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261228T150000Z"], at("2026-09-01T00:00:00+09:00", "Asia/Tokyo")), /until Tuesday, 29 December 2026$/);
  // Other calendars write the start of the last meeting itself, or a plain day.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261230T010000Z"]), /until Tuesday, 29 December 2026$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261229"]), /until Tuesday, 29 December 2026$/);
  // Ends at 5 PM on the 29th, the class starts at 6 PM: the 29th has none.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261230T000000Z"]), /until Monday, 28 December 2026$/);
  // An all-day series has days, not moments.
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261229T000000Z"], { date: "2026-10-06" }), /until Tuesday, 29 December 2026$/);
});

test("dates taken out and dates added are told", () => {
  assert.match(words(["EXDATE;TZID=America/Phoenix:20261222T180000", "RRULE:FREQ=WEEKLY;BYDAY=TU,TH"]),
    /with no end date, except on Tuesday, 22 December 2026$/);
  // 01:00 UTC on the 23rd is 6 PM on the 22nd in Phoenix. Two lines, one list, in order.
  assert.match(words(["RRULE:FREQ=WEEKLY;BYDAY=TU,TH", "EXDATE:20261230T010000Z,20261223T010000Z", "EXDATE;VALUE=DATE:20261224"]),
    /, except on Tuesday, 22 December 2026, Thursday, 24 December 2026 and Tuesday, 29 December 2026$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;BYDAY=TU,TH", "RDATE;TZID=America/Phoenix:20261226T180000"]), /, and also on Saturday, 26 December 2026$/);
  assert.match(words(["RDATE;VALUE=DATE:20270105,20270210"], { date: "2026-12-01" }),
    /^repeats on dates picked one by one, from Tuesday, 1 December 2026, and also on Tuesday, 5 January 2027 and Wednesday, 10 February 2027$/);
});

test("a long list keeps the latest dates and counts the rest", () => {
  const days = Array.from({ length: 30 }, (_, i) => `202611${String(i + 1).padStart(2, "0")}T180000`);
  const text = words(["RRULE:FREQ=DAILY", `EXDATE;TZID=America/Phoenix:${days.join(",")}`]);
  assert.match(text, /, except on 18 earlier dates, Thursday, 19 November 2026, /);
  assert.match(text, / and Monday, 30 November 2026$/);
  assert.ok(text.length < 700, String(text.length));
});

test("a series made far away keeps its own days, and says so", () => {
  // Tuesday 9 AM in Sydney is Monday 3 PM in Phoenix.
  assert.equal(words(["RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20261221T220000Z", "EXDATE;TZID=Australia/Sydney:20261110T090000"], at("2026-10-05T15:00:00-07:00", "Australia/Sydney")),
    "repeats weekly on Tuesday, from Tuesday, 6 October 2026 until Tuesday, 22 December 2026, except on Tuesday, 10 November 2026 (days as they fall in Australia/Sydney)");
});

test("a rule that is only partly told says so, and a broken one never stops the load", () => {
  assert.match(words(["RRULE:FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO"]), /, with extra rules that are not told here$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;BYDAY=TU", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1"]), /, with extra rules that are not told here$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=soon", "EXDATE:never"]), /^repeats weekly on Tuesday, from Tuesday, 6 October 2026, with an end date that could not be read$/);
  assert.match(words(["RRULE:FREQ=WEEKLY;UNTIL=20261230T065959Z"], at("2026-09-01T08:30:00-07:00", "Made/Up")), /until Tuesday, 29 December 2026$/);
  assert.equal(words(["RRULE:FREQ=HOURLY"]), "repeats on a recurring schedule, from Tuesday, 6 October 2026, with no end date");
});

test("the stored text of a real event carries it", () => {
  const { envelope } = buildEnvelope({ id: "y1", status: "confirmed", summary: "Yoga", start: at("2026-10-06T18:00:00-07:00"), end: at("2026-10-06T19:00:00-07:00"),
    recurrence: ["EXDATE;TZID=America/Phoenix:20261222T180000", "RRULE:FREQ=WEEKLY;BYDAY=TU,TH"] }, { calendar: { id: "primary", key: "primary", label: null } });
  assert.match(envelope.content, /Recurring: this is a series that repeats weekly on Tuesday and Thursday, from Tuesday, 6 October 2026, with no end date, except on Tuesday, 22 December 2026\./);
});
