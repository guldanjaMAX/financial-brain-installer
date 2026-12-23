/** One called-off date of a repeating event, from Google to the answer.
 *
 * Google reports such a date once, as a bare "cancelled" with nothing in it.
 * The real laptop load runs against a made-up Google and the real Worker. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdIngestCalendar, postSourceReceipt } from '../brain.mjs';
import { ingestEnvelopes, listEvents, syncAll } from '../connectors/google-calendar.mjs';
import { readSingleDatesOnce } from '../operations/calendar-single-dates.mjs';
import { SINGLE_DATES_READ } from '../worker/src/lib/calendar-single-dates.js';
import { calendarBrain, timed } from '../worker/test/helpers/calendar-brain.mjs';

const WEEKLY = timed('teamsync', 'Team sync', '2026-06-01T09:00:00-07:00', '2026-06-01T09:30:00-07:00',
  { event: { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] } });
const calledOff = (series, date) => ({ id: `${series}_${date}`, status: 'cancelled', recurringEventId: series,
  originalStartTime: { dateTime: '2026-12-14T09:00:00-07:00' } });
const HONEST = /If you called off only one date of a repeating event a while ago/;
const CANCEL = '/api/admin/brain/calendar-cancellation';

/** The laptop load, a made-up Google account and the real Worker behind it. */
async function laptop(t, items) {
  const brain = await calendarBrain(t, { connected: false });
  const home = mkdtempSync(join(tmpdir(), 'calendar-single-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifest = join(home, 'brain.manifest.json'), statePath = join(home, '.brain-ingest-calendar.json');
  writeFileSync(manifest, '{}\n');
  const google = { items, changes: [], lists: [], refuse: false }, marks = [], notes = [];
  const transport = async (url, init = {}) => {
    const target = new URL(url);
    if (target.hostname === 'www.googleapis.com') {
      const fields = target.searchParams.get('fields'), since = target.searchParams.get('syncToken');
      google.lists.push({ fields, since });
      if (fields && google.refuse) return Response.json({ error: { code: 403, message: 'made-up refusal' } }, { status: 403 });
      const names = /^items\(([^)]*)\)/.exec(fields ?? '')?.[1].split(',');
      const found = since ? google.changes.splice(0) : google.items;
      return Response.json({ nextSyncToken: 'token-' + google.lists.length,
        items: found.map(item => names ? Object.fromEntries(names.filter(name => name in item).map(name => [name, item[name]])) : item) });
    }
    assert.equal(target.hostname, 'brain.invalid');
    if (target.pathname === CANCEL) marks.push(JSON.parse(init.body));
    return brain.worker.fetch(new Request(url, init), brain.env, { waitUntil() {} });
  };
  const load = () => cmdIngestCalendar({ brain: { domain: 'brain.invalid' } }, manifest, { source: 'calendar' }, {
    sourceIngestLockOptions: { home }, resolveAccount: async () => ({}), resolveBaseUrl: async () => 'https://brain.invalid',
    resolveAdminKey: () => brain.env.ADMIN_KEY, getAccessToken: async () => 'fixture-access', fetchImpl: transport,
    postSourceReceipt: (base, key, receipt) => {
      if (receipt.status !== 'indexing') notes.push(receipt);
      return postSourceReceipt(base, key, receipt, transport);
    },
    googleCalendar: { syncAll, listEvents, ingestEnvelopes: args => ingestEnvelopes({ ...args, fetchImpl: transport }) },
    listStoredSourceFamilies: async () => new Set(),
  });
  const day = async date => (await brain.think('What is on my calendar on ' + date + '?')).answer;
  return { brain, google, marks, notes, load, day, statePath, state: () => JSON.parse(readFileSync(statePath, 'utf8')) };
}
/** As an older version left it: loaded in full, the called-off dates dropped. */
async function loadedByAnOlderVersion(x) {
  await x.load();
  const { calendar_single_dates_read, ...older } = x.state();
  assert.equal(calendar_single_dates_read, true);
  writeFileSync(x.statePath, JSON.stringify(older));
  x.brain.raw('DELETE FROM source_events');
  x.marks.length = x.google.lists.length = x.notes.length = 0;
}

test('a calendar loaded by an older version learns its called-off dates once, from ids only', async t => {
  const x = await laptop(t, [WEEKLY]);
  await loadedByAnOlderVersion(x);
  // Google told the older version about this date long ago and will not repeat it.
  x.google.items = [WEEKLY, calledOff('teamsync', '20261214T160000Z'), calledOff('teamsync', '20261228T160000Z')];

  const before = await x.day('December 14');
  assert.match(before, /9:00 AM to 9:30 AM: Team sync/, 'nothing saved says that it was called off');
  assert.match(before, HONEST, 'so the answer says that this can happen');

  await x.load();
  assert.deepEqual(x.google.lists.map(list => [list.since === null, list.fields !== null]), [[false, false], [true, true]],
    'the usual small load, then one list');
  assert.equal(x.google.lists[1].fields, 'items(id,status,recurringEventId),nextPageToken,nextSyncToken', 'no titles and no people are asked for');
  assert.deepEqual(x.marks, [{ source: 'calendar', source_id: 'gcal:primary:teamsync', dates: ['20261214T160000Z', '20261228T160000Z'] }]);
  assert.equal(x.notes.at(-1).status, 'ready');
  assert.ok(x.notes.at(-1).detail.endsWith('; ' + SINGLE_DATES_READ));
  assert.ok(x.notes.at(-1).detail.length < 400, 'the note fits in what the Brain keeps of it');

  const after = await x.day('December 14');
  assert.match(after, /You have nothing on your calendar on Monday, December 14\./);
  assert.match(after, /Called off: "Team sync" at 9:00 AM\./);
  assert.doesNotMatch(after, HONEST);
  assert.match(await x.day('December 21'), /9:00 AM to 9:30 AM: Team sync/, 'the other dates stay on');

  x.google.lists.length = x.marks.length = 0;
  await x.load();
  assert.deepEqual(x.google.lists.map(list => list.since === null), [false], 'the list is asked for once');
  assert.deepEqual(x.marks, []);
  assert.ok(x.notes.at(-1).detail.endsWith('; ' + SINGLE_DATES_READ), 'the newest note still says so');
});

test('a first complete load already knows them and asks for nothing more', async t => {
  const x = await laptop(t, [calledOff('teamsync', '20261214T160000Z'), WEEKLY]);
  await x.load();
  assert.equal(x.google.lists.length, 1);
  assert.equal(x.state().calendar_single_dates_read, true);
  const answer = await x.day('December 14');
  assert.match(answer, /Called off: "Team sync" at 9:00 AM\./, 'also when Google names the date before its series');
  assert.doesNotMatch(answer, HONEST);
});

test('a date that is called off later is kept by the next ordinary load', async t => {
  const x = await laptop(t, [WEEKLY]);
  await x.load();
  assert.match(await x.day('December 14'), /9:00 AM to 9:30 AM: Team sync/);
  x.google.changes = [calledOff('teamsync', '20261214T160000Z')];
  await x.load();
  assert.match(await x.day('December 14'), /Called off: "Team sync" at 9:00 AM\./);
  // Back on again: Google sends the date as an event of its own.
  x.google.changes = [timed('teamsync_20261214T160000Z', 'Team sync', '2026-12-14T09:00:00-07:00', '2026-12-14T09:30:00-07:00',
    { event: { recurringEventId: 'teamsync', updated: '2026-12-05T10:00:00Z' } })];
  await x.load();
  const again = await x.day('December 14');
  assert.match(again, /9:00 AM to 9:30 AM: Team sync/);
  assert.doesNotMatch(again, /Called off/);
});

test('when the list cannot be read, the load is still good, the answer stays honest and the next load tries again', async t => {
  const x = await laptop(t, [WEEKLY]);
  await loadedByAnOlderVersion(x);
  x.google.items = [WEEKLY, calledOff('teamsync', '20261214T160000Z')];
  x.google.refuse = true;
  await x.load();
  assert.equal(x.notes.at(-1).status, 'ready');
  assert.equal(x.notes.at(-1).detail.includes(SINGLE_DATES_READ), false);
  assert.equal(x.state().calendar_single_dates_read, undefined);
  assert.match(await x.day('December 14'), HONEST);
  x.google.refuse = false;
  await x.load();
  assert.match(await x.day('December 14'), /Called off: "Team sync" at 9:00 AM\./);
});

test('the one-time list: many dates go in parts, other cancelled events stay out, a lost lock is never hidden', async () => {
  const stamp = i => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10).replaceAll('-', '');
  const events = [
    ...Array.from({ length: 230 }, (_, i) => ({ id: 'daily_one_' + stamp(i), status: 'cancelled', recurringEventId: 'daily_one' })),
    { id: 'gone', status: 'cancelled' }, { id: 'series_20260105', status: 'confirmed', recurringEventId: 'series' },
    { id: 'series_R20260201', status: 'cancelled' }, { id: 'odd_name', status: 'cancelled', recurringEventId: 'odd' },
  ];
  const run = async (over = {}) => {
    const sent = [], state = {}, asked = [];
    let saved = 0;
    const read = await readSingleDatesOnce({ config: { calendars: ['primary', 'Work@fixture.invalid'] }, list: async options => { asked.push(options.calendar.id); return { events }; },
      result: { ok: true, bounded: false, state, calendars: [{ calendar_key: 'primary', mode: 'full', authoritative_snapshot: true }] },
      mark: async items => { sent.push(...items); }, save: () => { saved++; }, context: {}, ...over });
    return { read, sent, saved, asked, state };
  };
  const done = await run();
  assert.deepEqual([done.read, done.saved, done.asked], [true, 1, ['Work@fixture.invalid']], 'a calendar that was just loaded in full is not asked again');
  assert.deepEqual(done.sent.map(item => [item.source_id, item.dates.length]),
    [100, 100, 30].map(count => ['gcal:work@fixture.invalid:daily_one', count]));
  assert.equal(new Set(done.sent.flatMap(item => item.dates)).size, 230);

  for (const over of [{ result: { ok: false, state: {}, calendars: [] } }, { result: { ok: true, bounded: true, state: {}, calendars: [] } },
    { list: undefined }, { list: async () => { throw new Error('made-up refusal'); } }, { mark: async () => { throw new Error('made-up refusal'); } }]) {
    const missed = await run(over);
    assert.deepEqual([missed.read, missed.saved], [false, 0]);
  }
  await assert.rejects(run({ mark: async () => { throw Object.assign(new Error('another load took over'), { code: 'source_ingest_lock_lost' }); } }),
    { code: 'source_ingest_lock_lost' });
});
