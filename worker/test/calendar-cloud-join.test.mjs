import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { readUpdateStatus } from '../src/lib/update-status.js';
import { createRefreshClient, laptopOwnershipRunner } from '../../operations/refresh-ownership.mjs';
import { configuredCalendarLaptopBridge } from '../../operations/calendar-refresh-bridge.mjs';

const base = 'https://brain.invalid';
const consent = '/api/oauth/google';
const known = 'fixture@example.invalid';
const scopes = ['gmail.readonly', 'drive.readonly', 'calendar.events.readonly']
  .map(scope => 'https://www.googleapis.com/auth/' + scope);
const scope = { id: 'primary', key: 'primary', account: known, since: '2026-01-01T00:00:00.000Z' };
const clock = Date.parse('2026-12-04T12:00:00Z');
const event = {
  id: 'fixtureevent', status: 'confirmed', summary: 'Synthetic planning',
  start: { date: '2026-12-06' }, end: { date: '2026-12-08' },
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'],
  updated: '2026-12-04T10:00:00Z',
};
async function fixture(t, { legacy = false } = {}) {
  let dbClock = clock;
  t.mock.method(Date, 'now', () => dbClock);
  const f = await createProductFixture({ env: {
    CLOUD_GOOGLE_ENABLED: '1', GOOGLE_OAUTH_OBSERVABILITY_REVIEWED: '1',
    GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-client-secret',
    GOOGLE_TOKEN_SEAL_KEY: Buffer.alloc(32, 7).toString('base64'),
    GOOGLE_OAUTH_REDIRECT_URI: base + consent + '/callback',
    ...(legacy ? {} : { GOOGLE_CLOUD_SOURCES: JSON.stringify({ calendar: { scope, writers_quiescent: true } }) }),
  } });
  t.after(() => f.close());
  f.sqlite.function('unixepoch', { varargs: true }, () => dbClock / 1000);
  const owner = { ...await f.ownerHeaders(), Origin: base };
  const calls = [], pages = [], provider = { scope: scopes.join(' '), account: known, access: 'fixture-access' };
  const transport = async (input, opts) => {
    const url = new URL(input);
    calls.push([url, opts?.redirect]);
    if (url.origin === 'https://oauth2.googleapis.com') {
      if (provider.redirect) return Response.redirect('https://wrong.invalid/', 307);
      return Response.json({ token_type: 'Bearer', access_token: provider.access,
        refresh_token: 'fixture-refresh', expires_in: 3600, scope: provider.scope });
    }
    if (url.pathname === '/gmail/v1/users/me/profile') return Response.json({
      emailAddress: opts.headers.Authorization === 'Bearer fixture-other-account' ? 'other@example.invalid' : provider.account,
      historyId: '123',
    });
    assert.equal(url.origin, 'https://www.googleapis.com');
    if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: 'fixture-drive-user' } });
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    assert.equal(url.searchParams.get('showDeleted'), 'true');
    assert.ok(pages.length, 'scheduled read reached provider fixture');
    const page = pages.shift();
    return page instanceof Response ? page : Response.json(page);
  };
  t.mock.method(globalThis, 'fetch', transport);
  const request = (path, { method = 'GET', headers = owner } = {}) =>
    f.worker.fetch(new Request(base + path, { method, headers }), f.env, {});
  async function connect() {
    const start = await request(consent + '/start', { method: 'POST' });
    assert.equal(start.status, 200);
    const auth = new URL((await start.json()).authorization_url);
    const params = new URLSearchParams({ state: auth.searchParams.get('state'), code: 'fixture-code' });
    const reply = await request(consent + '/callback?' + params, {
      headers: { Cookie: start.headers.get('Set-Cookie').split(';')[0] },
    });
    assert.equal(reply.status, 303);
    return auth.searchParams.get('scope').split(' ');
  }
  return { ...f, connect, request, provider, calls, pages, transport,
    tick: async () => {
      const work = [];
      await f.worker.scheduled({}, f.env, { waitUntil(promise) { work.push(promise); } });
      await Promise.all(work);
    },
    due: () => { dbClock += 900_001; },
    getCursor: () => f.first("SELECT cursor FROM refresh_sources WHERE source='calendar'")?.cursor,
    getDoc: () => f.first(`SELECT *, (SELECT group_concat(text, ' ') FROM chunks c WHERE c.doc_uid=d.doc_uid) AS content
      FROM documents d WHERE doc_uid='calendar:gcal:primary:fixtureevent'`),
    enroll: () => request(consent + '/enroll', { method: 'POST' }),
  };
}

test('Calendar requires the exact three reviewed scopes and refuses redirected exchanges', async t => {
  const f = await fixture(t);
  f.provider.scope = scopes.slice(0, 2).join(' ');
  assert.deepEqual(await f.connect(), scopes);
  assert.equal(f.calls[0][1], 'manual');
  assert.equal((await f.enroll()).status, 503);
  for (const scope of [[...scopes, scopes[2]].join(' '), [...scopes, 'surplus'].join(' ')]) {
    f.provider.scope = scope;
    await f.connect();
    assert.equal((await (await f.request(consent + '/status')).json()).connected, false);
  }
  f.provider.scope = scopes.join(' ');
  f.provider.redirect = true;
  await f.connect();
  assert.equal((await (await f.request(consent + '/status')).json()).connected, false);
  assert.ok(f.calls.every(([url]) => url.origin !== 'https://wrong.invalid'));
  f.provider.redirect = false;
  f.provider.account = 'other@example.invalid';
  await f.connect();
  assert.equal((await f.enroll()).status, 503);
  f.provider.account = known;
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
});

test('the scheduled Worker covers pages, renders civil dates and retains ID-only cancellations', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  f.pages.push({ items: [event], nextPageToken: 'page-two' }, { items: [], nextSyncToken: 'baseline' });
  await f.tick();
  const baseline = f.getDoc();
  assert.ok(baseline);
  assert.equal(baseline.date_source, 'calendar:all_day_start');
  assert.match(baseline.content, /Synthetic planning/);
  assert.match(baseline.content, /weekly/i);
  const calendarCalls = () => f.calls.filter(([url]) => url.pathname.endsWith('/events')).map(([url]) => url.searchParams);
  assert.equal(calendarCalls()[0].get('timeMin'), scope.since);
  assert.equal(calendarCalls()[1].get('pageToken'), 'page-two');
  assert.match(f.getCursor(), /baseline/);
  f.due();
  f.pages.push({ items: [{ id: event.id, status: 'cancelled' }], nextSyncToken: 'cancelled' });
  await f.tick();
  const cancelled = f.getDoc();
  assert.equal(calendarCalls().length, 3, 'next due tick reached the Calendar provider');
  assert.equal(calendarCalls()[2].get('syncToken'), 'baseline');
  assert.equal(calendarCalls()[2].has('timeMin'), false);
  assert.equal(cancelled.content, baseline.content);
  assert.equal(cancelled.deleted_at, null);
  assert.equal(JSON.parse(cancelled.meta).status, 'cancelled');
  assert.match(f.getCursor(), /cancelled/);
  f.due();
  f.pages.push({ items: [{ ...event, summary: 'Synthetic revision', updated: '2026-12-04T11:00:00Z',
    start: { dateTime: '2026-12-06T19:00:00-07:00', timeZone: 'America/Phoenix' },
    end: { dateTime: '2026-12-06T20:00:00-07:00', timeZone: 'America/Phoenix' } }], nextSyncToken: 'edited' });
  await f.tick();
  assert.match(f.getDoc().content, /Synthetic revision/);
  assert.equal(JSON.parse(f.getDoc().meta).start_date, '2026-12-06');
  assert.equal(JSON.parse(f.getDoc().meta).time_zone, 'America/Phoenix');
  assert.equal(JSON.parse(f.getDoc().meta).status, 'confirmed');
});

test('the scheduled Worker keeps one called-off date on its repeating event, also after an edit', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  f.pages.push({ items: [event], nextSyncToken: 'baseline' });
  await f.tick();
  const saved = () => { const { status, cancelled_dates } = JSON.parse(f.getDoc().meta); return [status, cancelled_dates]; };
  assert.deepEqual(saved(), ['confirmed', undefined]);
  f.due();
  f.pages.push({ items: [{ id: event.id + '_20261213', status: 'cancelled', recurringEventId: event.id }], nextSyncToken: 'called-off' });
  await f.tick();
  assert.match(f.getCursor(), /called-off/);
  assert.deepEqual(saved(), ['confirmed', ['20261213']]);
  f.due();
  f.pages.push({ items: [{ ...event, summary: 'Synthetic revision', updated: '2026-12-04T11:00:00Z' }], nextSyncToken: 'edited' });
  await f.tick();
  assert.match(f.getDoc().content, /Synthetic revision/);
  assert.deepEqual(saved(), ['confirmed', ['20261213']]);
});

test('wrong scope cannot reach the provider or change the cursor or retained event', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  f.pages.push({ items: [event], nextSyncToken: 'baseline' });
  await f.tick();
  const previous = f.getDoc(), cursor = f.getCursor(), calls = f.calls.length;
  assert.ok(previous);
  f.due();
  f.env.GOOGLE_CLOUD_SOURCES = JSON.stringify({ calendar: { scope: { ...scope, id: 'other@example.invalid' }, writers_quiescent: true } });
  await f.tick();
  assert.equal(f.calls.length, calls);
  assert.equal(f.getCursor(), cursor);
  assert.deepEqual(f.getDoc(), previous);
});

test('a same-account scope upgrade preserves progressed Gmail and joins the reviewed Calendar', async t => {
  const f = await fixture(t, { legacy: true });
  const gmail = { mailbox: known, history_id: '123', baseline_reviewed: true, writers_quiescent: true };
  const drive = { scope: { root_folder_ids: ['reviewed-folder'] }, writers_quiescent: true };
  f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor) VALUES('gmail','gmail','ready','2026-12-03','123')");
  f.env.GOOGLE_CLOUD_SOURCES = JSON.stringify({ gmail, drive });
  f.provider.scope = scopes.slice(0, 2).join(' ');
  assert.deepEqual(await f.connect(), scopes.slice(0, 2));
  assert.equal((await f.enroll()).status, 200);
  f.raw("UPDATE refresh_sources SET cursor='progressed-fixture',generation=3 WHERE source='gmail'");
  f.raw("UPDATE refresh_sources SET cursor='progressed-drive',generation=2 WHERE source='drive'");
  const readProgress = () => f.rows("SELECT source,binding,cursor,generation FROM refresh_sources WHERE source IN ('gmail','drive') ORDER BY source");
  const progressed = readProgress();
  f.env.GOOGLE_CLOUD_SOURCES = JSON.stringify({ gmail, drive, calendar: { scope, writers_quiescent: true } });
  assert.equal((await (await f.request(consent + '/status')).json()).calendar_access_update, true);
  f.provider.scope = scopes.join(' ');
  f.provider.access = 'fixture-other-account';
  await f.connect();
  assert.equal((await f.enroll()).status, 503);
  assert.deepEqual(readProgress(), progressed);
  f.provider.access = 'fixture-same-account';
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  assert.deepEqual(readProgress(), progressed);
  assert.equal((await (await f.request(consent + '/status')).json()).calendar_access_update, false);
});

test('an expired sync token restarts the same reviewed window and keeps retained evidence', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  f.pages.push({ items: [event], nextSyncToken: 'expired-token' });
  await f.tick();
  const prior = f.getDoc();
  f.due();
  f.pages.push(new Response(null, { status: 410 }), { items: [], nextSyncToken: 'replacement-token' });
  await f.tick();
  const last = f.calls.slice(-2).map(([url]) => url.searchParams);
  assert.equal(last[0].get('syncToken'), 'expired-token');
  assert.equal(last[1].has('syncToken'), false);
  assert.equal(last[1].get('timeMin'), scope.since);
  assert.deepEqual(f.getDoc(), prior);
  assert.match(f.getCursor(), /replacement-token/);
});

test('a managed Calendar never falls through to the legacy daily writer', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  const client = createRefreshClient({ base, adminKey: f.env.ADMIN_KEY,
    request: (url, init) => f.worker.fetch(new Request(url, init), f.env, {}) });
  const source = { run_key: 'calendar', source_names: ['calendar'] };
  let legacyCalls = 0;
  const run = laptopOwnershipRunner({ client, legacy: () => legacyCalls++ });
  assert.deepEqual(await run(source, { assertOwned() {} }), {
    refresh_owner_deferred: true, owner_code: 'cloud_owner',
  });
  assert.equal(legacyCalls, 0);
});

test('Calendar return resumes the same cursor through the owner lease and a local same-account grant', async t => {
  const f = await fixture(t);
  await f.connect();
  assert.equal((await f.enroll()).status, 200);
  f.pages.push({ items: [event], nextSyncToken: 'cloud-covered' });
  await f.tick();
  const before = f.getDoc();
  const client = createRefreshClient({ base, adminKey: f.env.ADMIN_KEY,
    request: (url, init) => f.worker.fetch(new Request(url, init), f.env, {}) });
  const returned = await client.returnToLaptop('calendar');
  assert.match(returned.cursor, /cloud-covered/);
  f.env.CLOUD_GOOGLE_ENABLED = '0';
  const source = { run_key: 'calendar', source_names: ['calendar'] };
  const run = laptopOwnershipRunner({ client, bridges: {
    calendar: configuredCalendarLaptopBridge({ client,
      manifest: { operations: { cloud_google_sources: { calendar: { scope, writers_quiescent: true } } } },
      access: { tokenProvider: async () => 'fixture-local', transport: f.transport },
    }),
  }, legacy: () => assert.fail('managed Calendar reached the legacy writer') });
  f.pages.push({ items: [{ id: event.id, status: 'cancelled' }], nextSyncToken: 'laptop-covered' });
  const result = await run(source, { assertOwned() {} });
  assert.equal(result.status, 'complete');
  assert.match(f.getCursor(), /laptop-covered/);
  assert.equal(f.calls.at(-1)[0].searchParams.get('syncToken'), 'cloud-covered');
  assert.equal(f.getDoc().content, before.content);
  assert.equal(JSON.parse(f.getDoc().meta).status, 'cancelled');
});

test('update status uses manual redirect and rejects followed successful-looking responses', async () => {
  let mode;
  const result = await readUpdateStatus({ installedVersion: '0.1.0',
    fetchImpl: async (_url, options) => {
      mode = options.redirect;
      return Object.defineProperty(Response.json({}), 'redirected', { value: true });
    } });
  assert.equal(mode, 'manual');
  assert.equal(result.status, 'unavailable');
});
