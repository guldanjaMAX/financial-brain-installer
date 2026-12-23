import assert from 'node:assert/strict';
import test from 'node:test';
import { dayNumber, dayText, repeatDates, zoneClock } from '../src/lib/calendar-repeat.js';

/** Dates of a made-up series, as "2026-12-07 09:00", in the event's own zone. */
function dates(recurrence, first, from, to, zone = 'America/New_York') {
  const [day, clock] = first.split(' ');
  const time = clock ? (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))) * 60_000 : null;
  const read = repeatDates({ recurrence: [recurrence].flat(), start: { day: dayNumber(day), time },
    clock: clock ? zoneClock(zone) : null, from: dayNumber(from), to: dayNumber(to) });
  const shown = read.dates.map(at => dayText(at.day) + (at.time === null ? ''
    : ' ' + new Date(at.time).toISOString().slice(11, 16)));
  return read.unread ? { unread: true, shown } : shown;
}

test('a weekly meeting that began years ago is found on its weekday, and only there', () => {
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;BYDAY=MO', '2019-06-03 09:00', '2026-12-07', '2026-12-13'), ['2026-12-07 09:00']);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;BYDAY=MO', '2019-06-03 09:00', '2026-12-08', '2026-12-13'), []);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;BYDAY=TU,TH', '2026-12-01 14:30', '2026-12-07', '2026-12-20'),
    ['2026-12-08 14:30', '2026-12-10 14:30', '2026-12-15 14:30', '2026-12-17 14:30']);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY', '2026-12-02 08:00', '2026-12-01', '2026-12-16'),
    ['2026-12-02 08:00', '2026-12-09 08:00', '2026-12-16 08:00'], 'without named days the first date decides');
});

test('every second week counts from the week of the first date', () => {
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=WE', '2026-01-07 10:00', '2026-12-01', '2026-12-31'),
    ['2026-12-09 10:00', '2026-12-23 10:00']);
  // The two examples from RFC 5545 whose answer depends on the first day of the week.
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO', '1997-08-05 09:00', '1997-08-01', '1997-09-30'),
    ['1997-08-05 09:00', '1997-08-10 09:00', '1997-08-19 09:00', '1997-08-24 09:00']);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU', '1997-08-05 09:00', '1997-08-01', '1997-09-30'),
    ['1997-08-05 09:00', '1997-08-17 09:00', '1997-08-19 09:00', '1997-08-31 09:00']);
});

test('monthly rules: the second Tuesday, the last Friday, the last workday, the 31st', () => {
  assert.deepEqual(dates('RRULE:FREQ=MONTHLY;BYDAY=2TU', '2026-01-13 18:00', '2026-11-01', '2027-01-31'),
    ['2026-11-10 18:00', '2026-12-08 18:00', '2027-01-12 18:00']);
  assert.deepEqual(dates('RRULE:FREQ=MONTHLY;BYDAY=-1FR', '2026-01-30 12:00', '2026-11-01', '2026-12-31'),
    ['2026-11-27 12:00', '2026-12-25 12:00']);
  assert.deepEqual(dates('RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2026-01-30 12:00', '2026-10-01', '2026-12-31'),
    ['2026-10-30 12:00', '2026-11-30 12:00', '2026-12-31 12:00']);
  assert.deepEqual(dates('RRULE:FREQ=MONTHLY', '2026-01-31 12:00', '2026-02-01', '2026-05-31'),
    ['2026-03-31 12:00', '2026-05-31 12:00'], 'a month without a 31st has no such date');
  assert.deepEqual(dates('RRULE:FREQ=MONTHLY;BYMONTHDAY=-1', '2026-01-31 12:00', '2026-02-01', '2026-03-31'),
    ['2026-02-28 12:00', '2026-03-31 12:00']);
});

test('yearly rules, including the 29th of February', () => {
  assert.deepEqual(dates('RRULE:FREQ=YEARLY', '2015-12-07', '2026-12-01', '2026-12-31'), ['2026-12-07']);
  assert.deepEqual(dates('RRULE:FREQ=YEARLY', '2024-02-29', '2026-01-01', '2029-12-31'), ['2028-02-29']);
  assert.deepEqual(dates('RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2020-11-26', '2026-01-01', '2026-12-31'), ['2026-11-26']);
});

test('a series stops at its count and at its last day, to the minute', () => {
  assert.deepEqual(dates('RRULE:FREQ=DAILY;COUNT=3', '2026-12-05 09:00', '2026-12-06', '2026-12-31'),
    ['2026-12-06 09:00', '2026-12-07 09:00']);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;COUNT=5;BYDAY=MO', '2026-01-05 09:00', '2026-12-01', '2026-12-31'), []);
  // 14:00Z is 9:00 in New York in December: that last meeting still takes place.
  assert.deepEqual(dates('RRULE:FREQ=DAILY;UNTIL=20261208T140000Z', '2026-12-01 09:00', '2026-12-07', '2026-12-31'),
    ['2026-12-07 09:00', '2026-12-08 09:00']);
  assert.deepEqual(dates('RRULE:FREQ=DAILY;UNTIL=20261208T135959Z', '2026-12-01 09:00', '2026-12-07', '2026-12-31'), ['2026-12-07 09:00']);
  assert.deepEqual(dates('RRULE:FREQ=DAILY;UNTIL=20261208', '2026-12-01 09:00', '2026-12-07', '2026-12-31'),
    ['2026-12-07 09:00', '2026-12-08 09:00'], 'a last day without a time includes that day');
  assert.deepEqual(dates('RRULE:FREQ=DAILY;UNTIL=20261208', '2026-12-01', '2026-12-07', '2026-12-31'), ['2026-12-07', '2026-12-08']);
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;UNTIL=20261130T000000Z', '2026-12-07 09:00', '2026-12-01', '2026-12-31'), [],
    'a series that ended before it began has no dates');
});

test('the first date always counts, also when the rule would not name it', () => {
  assert.deepEqual(dates('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=2', '2026-12-07 09:00', '2026-12-01', '2026-12-31'),
    ['2026-12-07 09:00', '2026-12-08 09:00']);
});

test('single dates taken out and added, in every way they are written', () => {
  assert.deepEqual(dates(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE;TZID=America/New_York:20261207T090000,20261221T090000'],
    '2026-06-01 09:00', '2026-12-01', '2026-12-31'), ['2026-12-14 09:00', '2026-12-28 09:00']);
  assert.deepEqual(dates(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE:20261207T140000Z'], '2026-06-01 09:00', '2026-12-01', '2026-12-14'), ['2026-12-14 09:00']);
  assert.deepEqual(dates(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE;VALUE=DATE:20261207'], '2026-06-01', '2026-12-01', '2026-12-14'), ['2026-12-14']);
  assert.deepEqual(dates(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;TZID=Europe/Berlin:20261209T200000'], '2026-06-01 09:00', '2026-12-07', '2026-12-13'),
    ['2026-12-07 09:00', '2026-12-09 14:00'], 'an extra date keeps its own zone');
  assert.deepEqual(dates(['RDATE;VALUE=DATE:20261224,20261231'], '2026-12-17', '2026-12-01', '2026-12-31'), ['2026-12-17', '2026-12-24', '2026-12-31']);
});

test('nine in the morning stays nine in the morning when the clocks change', () => {
  const clock = zoneClock('America/New_York');
  const at = text => { const [day, time] = text.split(' '); return new Date(clock.instant(dayNumber(day),
    (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * 60_000)).toISOString(); };
  assert.equal(at('2026-03-07 09:00'), '2026-03-07T14:00:00.000Z');
  assert.equal(at('2026-03-08 09:00'), '2026-03-08T13:00:00.000Z', 'the morning after the change');
  assert.equal(at('2026-11-01 09:00'), '2026-11-01T14:00:00.000Z');
  assert.equal(at('2026-03-08 02:30'), '2026-03-08T07:30:00.000Z', 'an hour that does not exist');
  assert.equal(at('2026-11-01 01:30'), '2026-11-01T05:30:00.000Z', 'an hour that comes twice: the first one');
  assert.deepEqual(clock.local(Date.parse('2026-11-01T05:30:00Z')), { day: dayNumber('2026-11-01'), time: 90 * 60_000 });
  assert.deepEqual(clock.local(Date.parse('2026-11-01T06:30:00Z')), { day: dayNumber('2026-11-01'), time: 90 * 60_000 });
  assert.throws(() => zoneClock('Not/AZone'), RangeError);
});

test('a rule that cannot be worked out is reported, with the first date kept', () => {
  for (const rule of ['RRULE:FREQ=HOURLY', 'RRULE:FREQ=YEARLY;BYWEEKNO=20', 'RRULE:FREQ=DAILY;BYHOUR=9,17', 'RRULE:FREQ=WEEKLY;INTERVAL=0',
    'RRULE:FREQ=WEEKLY;BYDAY=XX', 'RRULE:', 'EXRULE:FREQ=WEEKLY', 'not a rule', 'RRULE:FREQ=DAILY;UNTIL=soon'])
    assert.deepEqual(dates(rule, '2026-12-07 09:00', '2026-12-07', '2026-12-09'), { unread: true, shown: ['2026-12-07 09:00'] }, rule);
  assert.deepEqual(dates('RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', '2026-12-07 09:00', '2026-12-08', '2026-12-08'), ['2026-12-08 09:00'],
    'the same time written twice is fine');
});

test('a very old daily series and an impossible one both answer at once', () => {
  const began = performance.now();
  assert.equal(dates('RRULE:FREQ=DAILY;COUNT=99999', '1975-01-01 09:00', '2026-12-01', '2026-12-31').length, 31);
  assert.deepEqual(dates('RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30', '2020-02-28 09:00', '2026-01-01', '2026-12-31'), []);
  assert.ok(performance.now() - began < 1500);
});
