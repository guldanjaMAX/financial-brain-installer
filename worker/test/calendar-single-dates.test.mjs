/** One called-off date of a repeating event, on the Worker's side: the route
 * that keeps it on the saved series, and what an answer then says. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { keepSingleDates, singleDateOf } from '../src/lib/calendar-single-dates.js';
import { allDay, calendarBrain, guest, timed } from './helpers/calendar-brain.mjs';

const ROUTE = '/api/admin/brain/calendar-cancellation';
const weekly = (id, extra = {}) => timed(id, 'Team sync', '2026-06-01T09:00:00-07:00', '2026-06-01T09:30:00-07:00',
  { event: { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'], ...extra } });
const kept = (brain, id, source = 'calendar') =>
  JSON.parse(brain.first('SELECT meta FROM documents WHERE doc_uid=?', `${source}:gcal:primary:${id}`).meta).cancelled_dates;
const day = async (brain, date) => (await brain.think(`What is on my calendar on ${date}?`)).answer;
async function mark(brain, body, headers = brain.admin) {
  const response = await brain.post(ROUTE, body, headers);
  return { status: response.status, body: await response.json() };
}

test('an id with a date and no saved record of its own is kept on the series, once', async t => {
  const brain = await calendarBrain(t);
  await brain.google([weekly('team_sync'), weekly('teamsync'), timed('dentist', 'Dentist', '2026-12-14T15:00:00-07:00', '2026-12-14T16:00:00-07:00')]);
  await brain.google([weekly('team_sync')], { name: 'second-calendar' });
  const other = brain.first("SELECT meta FROM documents WHERE doc_uid='calendar:gcal:primary:teamsync'").meta;
  for (let i = 0; i < 2; i++) assert.deepEqual(await brain.cancel('gcal:primary:team_sync_20261214T160000Z'), { status: 200,
    body: { source: 'calendar', source_id: 'gcal:primary:team_sync_20261214T160000Z', action: 'kept_cancelled', verified: true } });
  assert.deepEqual(kept(brain, 'team_sync'), ['20261214T160000Z']);
  assert.equal(brain.first("SELECT meta FROM documents WHERE doc_uid='calendar:gcal:primary:teamsync'").meta, other, 'a name that only looks alike is left alone');
  assert.equal(kept(brain, 'team_sync', 'second-calendar'), undefined, 'and so is another calendar');
  assert.equal(brain.first('SELECT COUNT(*) AS n FROM documents').n, 4, 'nothing new is stored');

  // Saving the series again (a new title) keeps what was called off.
  await brain.google([{ ...weekly('team_sync'), summary: 'Team sync, new title', updated: '2026-12-06T10:00:00Z' }]);
  assert.deepEqual(kept(brain, 'team_sync'), ['20261214T160000Z']);
  assert.match(await day(brain, 'December 14'), /Called off: "Team sync, new title" at 9:00 AM\./);
});

test('nothing is made up for a date whose series is not saved, or for an ordinary event', async t => {
  const brain = await calendarBrain(t);
  await brain.google([timed('dentist', 'Dentist', '2026-12-14T15:00:00-07:00', '2026-12-14T16:00:00-07:00')]);
  const before = brain.rows('SELECT * FROM documents');
  for (const id of ['gcal:primary:unknown_20261214T160000Z', 'gcal:primary:dentist_20261214', 'gcal:primary:unknown'])
    assert.deepEqual((await brain.cancel(id)).body, { source: 'calendar', source_id: id, action: 'not_stored', verified: true });
  assert.deepEqual(brain.rows('SELECT * FROM documents'), before);
});

test('many dates of one series at once: whole days, and the part after "all following events"', async t => {
  const brain = await calendarBrain(t);
  await brain.google([
    allDay('payday', 'Payday', '2026-01-04', '2026-01-05', { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=FR'] }),
    weekly('teamsync', { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261213T235959Z'] }),
    timed('teamsync_R20261214T160000', 'Team sync', '2026-12-14T10:00:00-07:00', '2026-12-14T10:30:00-07:00', { event: { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] } }),
  ]);
  const dates = ['20261225', '20261211'];
  assert.deepEqual(await mark(brain, { source: 'calendar', source_id: 'gcal:primary:payday', dates }),
    { status: 200, body: { source: 'calendar', source_id: 'gcal:primary:payday', dates, action: 'kept_cancelled', verified: true } });
  assert.deepEqual(kept(brain, 'payday'), ['20261211', '20261225']);
  assert.match(await day(brain, 'December 25'), /You have nothing on your calendar on Friday, December 25\.\n\nCalled off: "Payday" \(all day\)\./);
  assert.match(await day(brain, 'December 18'), /- All day: Payday/);

  // Google keeps the first name for a single date, also after the series was split.
  assert.equal((await brain.cancel('gcal:primary:teamsync_20261221T170000Z')).body.action, 'kept_cancelled');
  const answer = await day(brain, 'December 21');
  assert.match(answer, /You have nothing on your calendar on Monday, December 21\./);
  assert.match(answer, /Called off: "Team sync" at 10:00 AM\./);
  assert.match(await day(brain, 'December 28'), /- 10:00 AM to 10:30 AM: Team sync/);
});

test('a date with a record of its own is decided by that record, not by an older list', async t => {
  const brain = await calendarBrain(t);
  await brain.google([weekly('teamsync'),
    timed('teamsync_20261214T160000Z', 'Team sync', '2026-12-15T10:00:00-07:00', '2026-12-15T10:30:00-07:00', { event: { recurringEventId: 'teamsync' } }),
    timed('teamsync_20261221T160000Z', 'Team sync', '2026-12-21T09:00:00-07:00', '2026-12-21T09:30:00-07:00', { event: { recurringEventId: 'teamsync' } })]);
  await mark(brain, { source: 'calendar', source_id: 'gcal:primary:teamsync', dates: ['20261214T160000Z', '20261221T160000Z'] });
  assert.doesNotMatch(await day(brain, 'December 14'), /Team sync/);
  assert.match(await day(brain, 'December 15'), /- 10:00 AM to 10:30 AM: Team sync/);
  assert.match(await day(brain, 'December 21'), /- 9:00 AM to 9:30 AM: Team sync/);
  // Called off itself, the saved record is marked and stays readable.
  assert.equal((await brain.cancel('gcal:primary:teamsync_20261214T160000Z')).body.action, 'kept_cancelled');
  assert.match(await day(brain, 'December 15'), /Called off: "Team sync" at 10:00 AM\./);
});

test('the route takes only exact, small requests from the owner key', async t => {
  const brain = await calendarBrain(t);
  await brain.google([weekly('teamsync')]);
  const good = { source: 'calendar', source_id: 'gcal:primary:teamsync', dates: ['20261214T160000Z'] };
  for (const body of [{ ...good, dates: [] }, { ...good, dates: '20261214' }, { ...good, dates: ['2026-12-14'] }, { ...good, dates: [20261214] },
    { ...good, dates: ['20261214T160000Z\' OR 1'] }, { ...good, dates: null }, { ...good, more: 1 }, { ...good, source: 'Calendar' }, { ...good, source_id: 'outlook:event:1' },
    { source: 'calendar', dates: good.dates }, { ...good, dates: Array.from({ length: 300 }, () => '20261214T160000Z') }])
    assert.equal((await mark(brain, body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await mark(brain, good, {})).status, 401);
  assert.equal(kept(brain, 'teamsync'), undefined);
  assert.equal((await mark(brain, good)).status, 200);
});

test('ids are read exactly, and the statements stay on one series', () => {
  assert.deepEqual(singleDateOf('gcal:primary:a_b_20261214T160000Z'), { series: 'gcal:primary:a_b', dates: ['20261214T160000Z'] });
  assert.deepEqual(singleDateOf('gcal:primary:a_20261214'), { series: 'gcal:primary:a', dates: ['20261214'] });
  for (const id of ['gcal:primary:abc', 'gcal:primary:a_R20261214T160000', 'gcal:primary:a_2026121', 'gcal:primary:a_20261214T1600Z', '_20261214']) assert.equal(singleDateOf(id), null, id);
  const { write } = keepSingleDates('calendar', { series: 'gcal:primary:a', dates: ['20261214', '20261214'] });
  assert.deepEqual(write.binds, ['calendar', 'calendar:gcal:primary:a', 'calendar:gcal:primary:a_R', 'calendar:gcal:primary:a_S', '["20261214"]']);
});

test('the owner said no: known from Google\'s own mark, also in a very long guest list, and from Outlook', async t => {
  const brain = await calendarBrain(t);
  const crowd = Array.from({ length: 60 }, (_, i) => guest('Guest ' + 'abcdefghij'[i % 10] + 'klmnop'[i % 6]));
  const invite = (id, answer, start) => timed(id, 'All hands ' + id, start, start.replace(':00:00', ':30:00'),
    { event: { organizer: { email: 'pat@fixture.invalid' }, attendees: [...crowd, { email: 'someone@fixture.invalid', self: true, responseStatus: answer }] } });
  await brain.google([invite('one', 'declined', '2026-12-07T14:00:00-07:00'), invite('two', 'accepted', '2026-12-07T16:00:00-07:00')]);
  await brain.outlook([{ id: 'three', subject: 'Vendor call', isCancelled: false, isAllDay: false, responseStatus: { response: 'declined' },
    originalStartTimeZone: 'UTC', originalEndTimeZone: 'UTC', start: { dateTime: '2026-12-08T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-08T00:30:00.0000000', timeZone: 'UTC' },
    attendees: [], lastModifiedDateTime: '2026-05-01T10:00:00Z' }]);
  const answer = (await brain.think('What is on my calendar today?')).answer;
  assert.match(answer, /You have 1 thing on your calendar today/);
  assert.match(answer, /You said no to: "All hands one" at 2:00 PM and "Vendor call" at 5:00 PM\./);
  // Yes after all: the older "no" does not stay behind.
  await brain.google([{ ...invite('one', 'accepted', '2026-12-07T14:00:00-07:00'), updated: '2026-12-06T10:00:00Z' }]);
  assert.match((await brain.think('What is on my calendar today?')).answer, /You have 2 things on your calendar today/);
});

test('an event saved before this version is not written again only because the owner said nothing', async t => {
  const brain = await calendarBrain(t);
  const { buildEnvelope } = await import('../src/lib/google-calendar-event.js');
  const { restampFirstPartySourceProvenance } = await import('../src/lib/provenance-receipt.js');
  const built = restampFirstPartySourceProvenance(buildEnvelope(weekly('teamsync')).envelope, { sourceType: 'calendar', textSource: 'native', textReliable: true });
  const { owner_declined, ...older } = built.metadata;
  assert.equal(owner_declined, null);
  const save = async doc => (await (await brain.post('/api/admin/brain/ingest/batch', { docs: [doc] }, brain.admin)).json()).results[0].status;
  assert.equal(await save({ ...built, metadata: older }), 'created');
  assert.equal(await save(built), 'unchanged');
});
