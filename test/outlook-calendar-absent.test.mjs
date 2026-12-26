/** An Outlook event that was there yesterday and is not in today's window.
 *
 * The window moves every day and a new one never says what was deleted, so a
 * deleted meeting used to stay on the calendar until its date was over. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OUTLOOK_CALENDAR_ABSENT_EVENT_CHECKS as CHECKS, syncMicrosoftGraph } from '../connectors/microsoft-graph.mjs';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { calendarBrain, NOW, ZONE } from '../worker/test/helpers/calendar-brain.mjs';

const DAY = 86_400_000;
const event = (id, subject, start, extra = {}) => ({ id, subject, isAllDay: false, isCancelled: false,
  start: { dateTime: start + '.0000000', timeZone: 'UTC' }, end: { dateTime: start.replace(/T(\d\d)/, (_, hour) => 'T' + String(Number(hour) + 1).padStart(2, '0')) + '.0000000', timeZone: 'UTC' },
  originalStartTimeZone: 'UTC', originalEndTimeZone: 'UTC', attendees: [], lastModifiedDateTime: '2026-12-01T10:00:00Z', ...extra });

/** A made-up mailbox: what its window lists, and what one event says by its id. */
function mailbox(events) {
  const box = { events, known: new Map(events.map(item => [item.id, item])), asked: [], cursor: null };
  box.load = async now => {
    box.asked = [];
    const result = await syncMicrosoftGraph({ accessToken: 'fixture', mailFolderIds: [], driveIds: [], siteIds: [], includePersonalDrive: false,
      ownerTimeZone: ZONE, now: () => now, cursor: box.cursor && { mail: {}, drives: {}, calendar: box.cursor },
      fetchImpl: async url => {
        const target = new URL(url);
        if (target.pathname.endsWith('/calendarView/delta')) return box.expired && target.searchParams.has('$deltatoken')
          ? Response.json({ error: { code: 'SyncStateNotFound' } }, { status: 410 })
          : Response.json({ value: box.events, '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=next' });
        const id = decodeURIComponent(target.pathname.split('/').at(-1)), saved = box.known.get(id);
        box.asked.push(id);
        return typeof saved === 'number' ? Response.json({ error: { code: 'made-up' } }, { status: saved }) : Response.json(saved);
      } });
    box.cursor = result.proposed_cursor.calendar;
    return result;
  };
  return box;
}
const status = (result, id) => result.documents.find(doc => doc.source_id === 'status:outlook:event:' + id)?.metadata.microsoft_status ?? null;

test('each event that left the window is looked up once: deleted, called off, aged out or moved away', async () => {
  const box = mailbox([event('gone', 'Gone', '2026-12-10T16:00:00'), event('bin', 'In the bin', '2026-12-11T16:00:00'), event('off', 'Called off', '2026-12-12T16:00:00'),
    event('old', 'Aged out', '2026-11-07T16:00:00'), event('moved', 'Moved', '2026-12-13T16:00:00'), event('stays', 'Stays', '2026-12-14T16:00:00')]);
  await box.load(NOW);
  assert.deepEqual(box.asked, []);
  box.events = box.events.filter(item => item.id === 'stays');
  box.known.set('gone', 404).set('off', event('off', 'Called off', '2026-12-12T16:00:00', { isCancelled: true })).set('moved', event('moved', 'Moved', '2027-06-01T16:00:00'));
  const next = await box.load(NOW + DAY);
  assert.deepEqual(box.asked.toSorted(), ['bin', 'gone', 'moved', 'off', 'old']);
  assert.deepEqual(['gone', 'bin', 'off', 'old', 'moved', 'stays'].map(id => status(next, id)), ['removed_from_view', 'removed_from_view', 'cancelled', null, null, null]);
  assert.equal(next.documents.find(doc => doc.source_id === 'outlook:event:moved').occurred_at, '2027-06-01', 'its saved time is corrected');
  assert.deepEqual(next.deletions, [], 'nothing saved is removed');
  assert.deepEqual(box.cursor.event_ids, ['stays'], 'and none of them is asked for again');
  await box.load(NOW + 2 * DAY);
  assert.deepEqual(box.asked, []);
});

test('an unclear reply never stops the load and is asked again; a long list goes in parts', async () => {
  const many = Array.from({ length: CHECKS + 20 }, (_, i) => event('n' + String(i).padStart(3, '0'), 'Slot', '2026-12-10T16:00:00'));
  const box = mailbox([event('odd', 'Odd', '2026-12-10T16:00:00'), event('busy', 'Busy', '2026-12-10T16:00:00'), event('stays', 'Stays', '2026-12-14T16:00:00')]);
  await box.load(NOW);
  box.events = box.events.filter(item => item.id === 'stays');
  box.known.set('odd', 400).set('busy', 503);
  const next = await box.load(NOW + DAY);
  assert.deepEqual([status(next, 'odd'), status(next, 'busy'), next.cursor_can_advance], [null, null, true]);
  assert.deepEqual(box.cursor.event_ids, ['busy', 'odd', 'stays']);

  const full = mailbox(many);
  await full.load(NOW);
  full.events = [];
  for (const { id } of many) full.known.set(id, 404);
  await full.load(NOW + DAY);
  assert.equal(full.asked.length, CHECKS);
  assert.equal(full.cursor.event_ids.length, 20);
  await full.load(NOW + 2 * DAY);
  assert.deepEqual([full.asked.length, full.cursor.event_ids.length], [20, 0]);
});

test('long-lived lookup failures cannot keep a later deleted meeting on the calendar', async () => {
  const ids = Array.from({length: CHECKS}, (_, i) => 'A' + i).concat('Zgone');
  const box = mailbox(ids.map(id => event(id, id, '2026-12-10T16:00:00')));
  await box.load(NOW);
  box.events = [];
  for (const id of ids) box.known.set(id, id === 'Zgone' ? 404 : 403);
  await box.load(NOW + DAY);
  assert.equal(box.asked.length, CHECKS);
  const next = await box.load(NOW + 2 * DAY);
  assert.ok(box.asked.length <= CHECKS);
  assert.equal(status(next, 'Zgone'), 'removed_from_view');
  assert.equal(box.cursor.event_ids.length, CHECKS);
});

test('a window that says nothing new asks nothing: the same day, a lost place, older ids', async () => {
  for (const change of [box => { box.expired = true; }, box => { box.cursor.id_type = null; box.later = DAY; }, () => {}]) {
    const box = mailbox([event('gone', 'Gone', '2026-12-10T16:00:00')]);
    await box.load(NOW);
    change(box);
    box.events = [];
    const next = await box.load(NOW + (box.later ?? 0));
    assert.deepEqual(box.asked, []);
    assert.equal(status(next, 'gone'), null);
  }
});

test('the owner sees that a meeting is no longer on the Outlook calendar', async t => {
  const brain = await calendarBrain(t, { connected: false });
  const box = mailbox([event('vendor', 'Vendor call', '2026-12-10T21:00:00'), event('stays', 'Budget review', '2026-12-10T17:00:00')]);
  const load = async now => runProviderConnector({ provider: 'microsoft', source: 'microsoft', now: () => new Date(now), base: 'https://brain.invalid', adminKey: 'offline',
    resolveAccess: async () => ({ accessToken: 'fixture' }), loadState: () => ({}), saveState() {}, sync: () => box.load(now),
    postReceipt: async (_base, _key, receipt) => assert.equal((await brain.post('/api/admin/brain/source-receipt', receipt, brain.admin)).status, 200),
    listStoredFamilies: async () => new Set(brain.rows('SELECT doc_uid FROM documents').map(row => row.doc_uid)),
    sendBatch: async ({ docs }) => ({ body: await (await brain.post('/api/admin/brain/ingest/batch', { docs }, brain.admin)).json() }) });
  const thursday = async () => (await brain.think('What is on my calendar on Thursday?')).answer;
  await load(NOW - DAY);
  assert.match(await thursday(), /You have 2 things on your calendar on Thursday, December 10:/);
  box.events = box.events.filter(item => item.id === 'stays');
  box.known.set('vendor', 404);
  await load(NOW);
  const answer = await thursday();
  assert.match(answer, /You have 1 thing on your calendar on Thursday, December 10:/);
  assert.match(answer, /No longer on your Outlook calendar: "Vendor call" at 2:00 PM\./);
  // What was deleted before the first load that asks can only be told apart later.
  const older = /If you deleted or moved an event in Outlook a while ago, it can still be listed here\./;
  assert.match(answer, older);
  assert.doesNotMatch((await brain.think('What was on my calendar on December 3?')).answer, older, 'the past is not in doubt');
  brain.clock.now += 91 * DAY;
  box.events = [event('spring', 'Spring review', '2027-03-11T17:00:00')];
  await load(brain.clock.now);
  const spring = (await brain.think('What is on my calendar on March 11?')).answer;
  assert.match(spring, /10:00 AM to 11:00 AM: Spring review/);
  assert.doesNotMatch(spring, older, 'by then every such date is over');
});

test('a mailbox that was connected anew shows each meeting once', async t => {
  const brain = await calendarBrain(t, { connected: false });
  brain.source('microsoft', 'microsoft');
  const id = 'a'.repeat(32), print = 'b'.repeat(64);
  const connection = { provider_metadata: { microsoft_account_fingerprint: print },
    microsoft_binding: { schema_version: 1, active_binding_id: id, bindings: { [id]: { state: 'active', account_fingerprint: print } } } };
  for (const used of [null, connection]) {
    const { documents } = await syncMicrosoftGraph({ accessToken: 'fixture', connection: used, mailFolderIds: [], includePersonalDrive: false, ownerTimeZone: ZONE, now: () => NOW,
      fetchImpl: async () => Response.json({ value: [event('review', 'Budget review', '2026-12-10T17:00:00')], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=next' }) });
    assert.equal((await brain.post('/api/admin/brain/ingest/batch', { docs: documents }, brain.admin)).status, 200);
  }
  assert.equal(brain.first('SELECT COUNT(*) AS n FROM documents').n, 2);
  assert.match((await brain.think('What is on my calendar on Thursday?')).answer, /You have 1 thing on your calendar on Thursday, December 10:/);
});
