import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeBrain } from '../../test/helpers/clean-brain-fixture.mjs';
import { mintSessionCookie } from '../src/lib/sessions.js';
import worker from '../src/index.js';

const epoch = Date.parse('2026-12-10T16:00:00Z');
const source = 'outlook-calendar';
const base = 'https://fixture.workers.dev';
const prefix = '/api/oauth/microsoft';
const tenant = '11111111-1111-4111-8111-111111111111';
const client = '22222222-2222-4222-8222-222222222222';
const event = (id = 'fixture-event', extra = {}) => ({ id, subject: 'Synthetic planning meeting',
  body: { contentType: 'text', content: 'Synthetic agenda for a planning meeting.' },
  start: { dateTime: '2026-12-15T16:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-12-15T17:00:00.0000000', timeZone: 'UTC' },
  originalStartTimeZone: 'US Mountain Standard Time', originalEndTimeZone: 'US Mountain Standard Time',
  lastModifiedDateTime: '2026-12-10T15:00:00Z', iCalUId: 'fixture-ical',
  organizer: { emailAddress: { address: 'organizer@example.invalid' } },
  attendees: [{ emailAddress: { address: 'guest@example.invalid' }, status: { response: 'declined' } }],
  webLink: 'https://outlook.office.com/calendar/item/fixture', ...extra });
const delta = token => `https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=${token}`;

async function fixture(t, { scopes = 'User.Read Mail.Read Calendars.Read' } = {}) {
  t.mock.method(Date, 'now', () => epoch);
  const f = makeBrain({ schema: 104 });
  t.after(() => f.db.close());
  f.db.function('unixepoch', { varargs: true }, () => epoch / 1000);
  Object.assign(f.env, { CLOUD_MICROSOFT_ENABLED: '1', MICROSOFT_OAUTH_OBSERVABILITY_REVIEWED: '1',
    MICROSOFT_TENANT_ID: tenant, MICROSOFT_CLIENT_ID: client, MICROSOFT_CLIENT_SECRET: 'fixture-secret',
    MICROSOFT_TOKEN_SEAL_KEY: Buffer.alloc(32, 7).toString('base64'),
    MICROSOFT_OAUTH_REDIRECT_URI: base + prefix + '/callback', SESSION_SIGNING_KEY: 'fixture-signing-key-01234567890123456789',
    BRAIN_TIMEZONE: 'America/Phoenix', AI: { async run() { return { data: [[0.1, 0.2]] }; } } });
  const raw = (sql, ...args) => f.db.prepare(sql).run(...args);
  const first = (sql, ...args) => f.db.prepare(sql).get(...args) ?? null;
  const rows = (sql, ...args) => f.db.prepare(sql).all(...args);
  raw("INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at) VALUES('fixture-owner','{}',-7,0,'Fixture',1)");
  const cookie = (await mintSessionCookie(f.env, 1, { grantId: null, credentialId: 'fixture-owner' })).split(';')[0];
  const owner = { Cookie: cookie, Origin: base, 'X-Brain-App': '1' };
  const calls = [];
  let grantScopes = scopes;
  const transport = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/oauth2/v2.0/token')) return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh',
      token_type: 'Bearer', scope: grantScopes, expires_in: 3600 });
    if (new URL(url).pathname === '/v1.0/me') return Response.json({ id: 'fixture-account' });
    return f.graph(url, options);
  };
  t.mock.method(globalThis, 'fetch', transport);
  const call = (path, method = 'GET', headers = owner) => worker.fetch(new Request(base + prefix + path, { method, headers }), f.env, {});
  const start = await call('/start', 'POST');
  assert.equal(start.status, 200, 'real owner consent start reached');
  const auth = new URL((await start.json()).authorization_url);
  await call('/callback?state=' + auth.searchParams.get('state') + '&code=fixture-code', 'GET',
    { Cookie: start.headers.get('Set-Cookie').split(';')[0] });
  assert.equal(calls.length, 2, 'exchange and authenticated profile read reached');
  f.graph = async url => new URL(url).pathname.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('saved') })
    : Response.json(event());
  const { runRefreshSource } = await import('../src/lib/refresh-runner.js');
  const mod = await import('../src/lib/outlook-calendar-refresh.js');
  const adapter = options => mod.createOutlookCalendarRefreshAdapter(options);
  const run = limits => runRefreshSource(f.env, source, 'cloud', adapter, { now: () => 0, limits });
  const enroll = () => call('/enroll', 'POST');
  const reconnect = async nextScopes => {
    grantScopes = nextScopes;
    const started = await call('/start', 'POST');
    assert.equal(started.status, 200);
    const authorization = new URL((await started.json()).authorization_url);
    return call('/callback?state=' + authorization.searchParams.get('state') + '&code=fixture-reconnect', 'GET',
      { Cookie: started.headers.get('Set-Cookie').split(';')[0] });
  };
  const cursor = () => JSON.parse(first('SELECT cursor FROM refresh_sources WHERE source=?', source).cursor);
  return Object.assign(f, { raw, first, rows, calls, call, auth, run, enroll, cursor, owner, reconnect });
}

test('consent and setup request only the additional delegated calendar read scope', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.auth.searchParams.get('scope').split(' '), ['User.Read', 'offline_access', 'Mail.Read', 'Calendars.Read']);
  const { configureCloudMicrosoft } = await import('../../operations/cloud-microsoft-connect.mjs');
  let effects = 0;
  const plan = await configureCloudMicrosoft({ brain: { domain: 'fixture.workers.dev' },
    operations: { cloud_microsoft_enabled: true, cloud_microsoft_observability_reviewed: true, cloud_microsoft_tenant_id: tenant } },
    { dryRun: true, signIn: () => effects++ });
  assert.deepEqual(plan.scopes, f.auth.searchParams.get('scope').split(' '));
  assert.equal(effects, 0);
});

test('native event text, date, provenance and vector debt commit with an independent cursor', async t => {
  const f = await fixture(t);
  assert.equal((await f.enroll()).status, 200);
  const mail = f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
  assert.equal((await f.run()).failed, 0);
  const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
  assert.ok(doc, 'canonical event commit reached');
  assert.equal(doc.date_source, 'calendar:event_start');
  assert.equal(doc.date_reliable, 1);
  const meta = JSON.parse(doc.meta);
  assert.equal(meta.start, '2026-12-15T09:00:00-07:00');
  assert.equal(meta.status, 'confirmed');
  assert.match(meta.attendees, /declined/);
  assert.ok(f.rows('SELECT * FROM vector_outbox').length > 0);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor, mail);
  const { search } = await import('../src/lib/store-d1.js');
  const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results.find(r => r.source === source);
  assert.ok(found, 'real keyword retrieval sees calendar evidence');
  assert.equal(found.source_kind, 'microsoft');
  assert.equal(found.microsoft_provider_status, 'active');
});

test('resumes an exact opaque next link and never advances past a failed canonical write', async t => {
  const f = await fixture(t); await f.enroll();
  const next = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=opaque%2Bfixture';
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json(url === next ? { value: [{ id: 'fixture-second' }], '@odata.deltaLink': delta('terminal') }
      : { value: [{ id: 'fixture-event' }], '@odata.nextLink': next })
    : Response.json(event(decodeURIComponent(new URL(url).pathname.split('/').at(-1))));
  assert.equal((await f.run({ items: 1 })).committed, 1);
  const before = f.cursor(); assert.equal(before.pending.index, 1);
  f.hooks.failAlways = /INSERT INTO documents/;
  const failed = await f.run(); assert.equal(failed.failed, 1);
  assert.ok(f.calls.some(c => c.url === next), 'real resume decision reached');
  assert.equal(f.cursor().pending.index, 0);
  assert.equal(f.rows('SELECT * FROM documents WHERE source=?', source).length, 1);
  f.hooks.failAlways = null; f.raw('UPDATE refresh_sources SET next_attempt_at=0 WHERE source=?', source);
  assert.equal((await f.run()).failed, 0);
  assert.equal(f.rows('SELECT * FROM documents WHERE source=?', source).length, 2);
  assert.equal(f.cursor().link, delta('terminal'));
});

for (const change of [{ id: 'fixture-event', isCancelled: true }, { id: 'fixture-event', '@removed': { reason: 'changed' } }]) {
  test(change.isCancelled ? 'explicit cancellation keeps original text and is not upcoming in retrieval' : 'a tombstone marks view removal without inventing cancellation or deleting history', async t => {
    const f = await fixture(t); await f.enroll(); await f.run();
    const original = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
    const chunks = f.rows('SELECT * FROM chunks WHERE doc_uid=?', original.doc_uid);
    f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
    f.graph = async () => Response.json({ value: [change], '@odata.deltaLink': delta('cancelled') });
    assert.equal((await f.run()).failed, 0);
    assert.deepEqual(f.first('SELECT * FROM documents WHERE doc_uid=?', original.doc_uid), original);
    assert.deepEqual(f.rows('SELECT * FROM chunks WHERE doc_uid=?', original.doc_uid), chunks);
    const { search } = await import('../src/lib/store-d1.js');
    const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results.find(r => r.doc_uid === original.doc_uid);
    assert.ok(found, 'retained original still retrieved');
    assert.equal(found.microsoft_provider_status, change.isCancelled ? 'cancelled' : 'removed_from_view');
    assert.match(found.text, /historical|not upcoming/);
    const { computeAnswerConfidence } = await import('../src/lib/confidence.js');
    const score = computeAnswerConfidence({ approvedDocs: [{ ...found, snippet: found.text }], claim: 'The meeting is upcoming.' });
    assert.ok(score.percent < 90, 'retained schedule cannot score High as an upcoming appointment');
    assert.ok(score.missing.some(line => /current Microsoft provider record/.test(line)));
  });
}

test('a mail-only grant remains usable and asks for calendar reconnect in one plain line', async t => {
  const f = await fixture(t, { scopes: 'User.Read Mail.Read' });
  const status = await (await f.call('/status')).json();
  assert.equal(status.connected, true);
  assert.equal(status.message, 'Reconnect Microsoft to add calendar access. Existing records remain available.');
  assert.equal(status.message.split('\n').length, 1);
  assert.ok(!/confidence|\d+%/i.test(status.message));
  assert.equal((await f.enroll()).status, 200, 'existing mail enrollment remains reachable');
  assert.ok(f.first("SELECT * FROM refresh_sources WHERE source='outlook'"));
  assert.equal(f.first('SELECT * FROM refresh_sources WHERE source=?', source), null);
  assert.equal(f.calls.length, 2, 'no Graph calendar read with a mail-only grant');
});

test('scheduled entry dispatches mail and calendar under the existing switch; off makes zero reads', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async url => {
    const u = new URL(url);
    if (u.pathname.includes('/calendarView/delta')) return Response.json({ value: [], '@odata.deltaLink': delta('cron') });
    const folder = u.pathname.split('/')[4];
    if (u.pathname.endsWith('/messages/delta')) return Response.json({ value: [], '@odata.deltaLink': `https://graph.microsoft.com${u.pathname}?$deltatoken=mail` });
    return Response.json({ id: folder });
  };
  const tick = async () => { const work = []; await worker.scheduled({ cron: '* * * * *' }, f.env, { waitUntil: p => work.push(p) }); await Promise.all(work); };
  await tick();
  assert.ok(f.calls.some(c => c.url.includes('/calendarView/delta')), 'real scheduled calendar dispatch reached');
  const before = f.calls.length;
  f.env.CLOUD_MICROSOFT_ENABLED = '0';
  f.raw('UPDATE refresh_sources SET next_cloud_at=0,next_attempt_at=0');
  await tick(); assert.equal(f.calls.length, before);
  const { cloudMicrosoftBindings } = await import('../../operations/cloud-microsoft-connect.mjs');
  assert.throws(() => cloudMicrosoftBindings({ operations: {} }));
});

test('unauthorized continuation and redirects retain the last covered cursor', async t => {
  for (const kind of ['hostile', 'redirect']) {
    const f = await fixture(t); await f.enroll();
    const before = f.first('SELECT cursor FROM refresh_sources WHERE source=?', source).cursor;
    f.graph = async () => kind === 'redirect' ? new Response(null, { status: 302, headers: { Location: 'https://other.invalid' } })
      : Response.json({ value: [], '@odata.nextLink': 'https://other.invalid/steal' });
    assert.equal((await f.run()).failed, 1);
    assert.equal(f.calls.length, 3, 'one real Graph decision reached');
    assert.equal(f.first('SELECT cursor FROM refresh_sources WHERE source=?', source).cursor, before);
  }
});

test('410 recovery retains documents and marks unseen prior active times unverified', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  let expired = false;
  f.graph = async () => { if (!expired) { expired = true; return new Response('{}', { status: 410 }); }
    return Response.json({ value: [], '@odata.deltaLink': delta('rebased') }); };
  assert.equal((await f.run()).failed, 0);
  assert.equal(expired, true);
  assert.equal(f.cursor().rebaselines, 1);
  const { search } = await import('../src/lib/store-d1.js');
  const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results.find(r => r.source === source);
  assert.ok(found); assert.equal(found.microsoft_provider_status, 'unavailable');
  const { computeAnswerConfidence } = await import('../src/lib/confidence.js');
  assert.ok(computeAnswerConfidence({ approvedDocs: [{ ...found, snippet: found.text }], claim: 'The meeting is upcoming.' }).percent < 90);
});

test('all-day civil recovery and recurring occurrences keep the local event contract', async t => {
  const f = await fixture(t); await f.enroll();
  const zones = [];
  f.graph = async (url, options) => {
    if (url.includes('/calendarView/delta')) return Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('allday') });
    zones.push(options.headers.Prefer);
    const civil = options.headers.Prefer.includes('outlook.timezone="America/Phoenix"');
    return Response.json(event('fixture-event', { isAllDay: true, seriesMasterId: 'fixture-series',
      start: { dateTime: civil ? '2026-12-15T00:00:00' : '2026-12-15T07:00:00', timeZone: civil ? 'America/Phoenix' : 'UTC' },
      end: { dateTime: civil ? '2026-12-16T00:00:00' : '2026-12-16T07:00:00', timeZone: civil ? 'America/Phoenix' : 'UTC' } }));
  };
  assert.equal((await f.run()).failed, 0);
  assert.equal(zones.length, 2, 'UTC event plus exact original-zone read reached');
  const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
  assert.equal(doc.date_source, 'calendar:all_day_start');
  assert.equal(JSON.parse(doc.meta).start_date, '2026-12-15');
  assert.equal(JSON.parse(doc.meta).recurring_event_id, 'fixture-series');
});

test('read-only consumer exclusion and owner page disclose the calendar window', async t => {
  const f = await fixture(t);
  const page = await worker.fetch(new Request(base + '/app/connect/microsoft', { headers: f.owner }), f.env, {});
  const text = await page.text(); assert.match(text, /30 days.*90 days/);
  f.env.MICROSOFT_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
  assert.equal((await f.call('/start', 'POST')).status, 503);
  assert.equal(f.calls.length, 2, 'consumer rejected before any new provider call');
  assert.ok(!readFileSync(new URL('../src/lib/microsoft-cloud-page.js', import.meta.url), 'utf8').includes('\u2014'));
});

test('an unreadable all-day civil zone advances with an undated status instead of a guessed date', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('unknown-zone') })
    : Response.json(event('fixture-event', { isAllDay: true, originalStartTimeZone: 'Customized Time Zone',
      start: { dateTime: '2026-12-15T07:00:00', timeZone: 'UTC' } }));
  assert.equal((await f.run()).failed, 0);
  assert.equal(f.calls.length, 5, 'delta, event and fallback civil-date decision reached');
  const docs = f.rows('SELECT * FROM documents WHERE source=?', source);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].date_reliable, 0);
  assert.equal(JSON.parse(docs[0].meta).microsoft_status, 'unavailable');
  assert.equal(f.cursor().pending, null);
  assert.equal(f.cursor().complete, true);
});

test('a terminal token may be reused without looping or duplicating an event', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  const before = f.calls.length;
  assert.equal((await f.run()).failed, 0);
  assert.ok(f.calls.length > before, 'same delta boundary was read');
  assert.equal(f.rows('SELECT * FROM documents WHERE source=?', source).length, 1);
});

test('a refresh response cannot preserve a removed calendar scope in the durable row', async t => {
  const f = await fixture(t); await f.enroll();
  const { microsoftCloudAccessToken } = await import('../src/lib/microsoft-consent.js');
  let exchanges = 0;
  const result = await microsoftCloudAccessToken(f.env, { rejectedToken: 'fixture-access', requiredScope: 'Calendars.Read',
    transport: async () => { exchanges++; return Response.json({ access_token: 'fixture-renewed', token_type: 'Bearer',
      scope: 'User.Read Mail.Read', expires_in: 3600 }); } });
  assert.equal(exchanges, 1, 'real token refresh decision reached');
  assert.equal(result.reason, 'needs_reconnect');
  assert.equal(f.first('SELECT scopes FROM microsoft_cloud_connections').scopes, 'Mail.Read User.Read');
  assert.equal((await (await f.call('/status')).json()).message,
    'Reconnect Microsoft to add calendar access. Existing records remain available.');
});

test('owner removals and a disconnect race never allow calendar records to be recreated', async t => {
  for (const variant of ['owner-removal', 'disconnect']) {
    const f = await fixture(t); await f.enroll();
    if (variant === 'owner-removal') f.raw(`INSERT INTO owner_removals(family_uid,source,provider_id,removed_at)
      VALUES(?,?,?,?)`, source + ':outlook:event:fixture-event', source, 'outlook:event:fixture-event', epoch);
    const graph = f.graph;
    f.graph = async (url, options) => { const response = await graph(url, options);
      if (variant === 'disconnect' && url.includes('/me/events/')) f.raw('UPDATE microsoft_cloud_connections SET token_sealed=NULL');
      return response; };
    const result = await f.run();
    assert.ok(f.calls.length >= 3, 'provider decision reached');
    assert.equal(f.rows('SELECT * FROM documents WHERE source=?', source).length, 0);
    if (variant === 'disconnect') { assert.equal(result.failed, 1); assert.equal(f.cursor().pending.index, 0); }
  }
});

test('cancellation and later reactivation stay visible through the real document-reading path', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  const { search } = await import('../src/lib/store-d1.js');
  const { readDocumentEvidence } = await import('../src/lib/document-answer.js');
  const read = async () => {
    const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results
      .find(r => r.source === source && r.source_id === 'outlook:event:fixture-event');
    assert.ok(found); return (await readDocumentEvidence(f.env, [found]))[0];
  };
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  f.graph = async () => Response.json({ value: [{ id: 'fixture-event', isCancelled: true }], '@odata.deltaLink': delta('cancellation') });
  await f.run(); assert.equal((await read()).microsoft_provider_status, 'cancelled');
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('reactivation') })
    : Response.json(event('fixture-event', { lastModifiedDateTime: '2026-12-10T15:30:00Z' }));
  assert.equal((await f.run()).failed, 0);
  const active = await read(); assert.equal(active.microsoft_provider_status, 'active');
  assert.ok(!active.snippet.includes('not upcoming'));
});

test('provider Retry-After survives release and blocks further reads until due', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async () => new Response('{}', { status: 429, headers: { 'Retry-After': '172800' } });
  assert.equal((await f.run()).failed, 1); assert.equal(f.calls.length, 3);
  assert.equal(f.first('SELECT next_attempt_at FROM refresh_sources WHERE source=?', source).next_attempt_at, epoch + 172800000);
  const before = f.calls.length;
  assert.equal((await f.run()).code, 'provider_cooldown'); assert.equal(f.calls.length, before);
});

test('a completed window rolls only after its saved pending page has committed', async t => {
  const f = await fixture(t); await f.enroll();
  assert.equal((await f.run({ items: 1 })).committed, 1);
  const original = f.cursor().window;
  t.mock.method(Date, 'now', () => epoch + 7 * 86400000);
  f.db.function('unixepoch', { varargs: true }, () => (epoch + 7 * 86400000) / 1000);
  assert.equal((await f.run()).failed, 0);
  assert.deepEqual(f.cursor().window, original, 'saved pending window finished before rolling');
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  const seen = [];
  f.graph = async url => { seen.push(new URL(url)); return Response.json({ value: [], '@odata.deltaLink': delta('new-window') }); };
  await f.run();
  assert.notDeepEqual(f.cursor().window, original);
  assert.equal(seen[0].searchParams.get('startDateTime'), f.cursor().window.start);
  assert.equal(seen[0].searchParams.get('endDateTime'), f.cursor().window.end);
});

for (const cancelled of [false, true]) test(`owner calendar answer keeps five parts, citations and internal confidence (${cancelled ? 'cancelled' : 'active'})`, async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  if (cancelled) {
    f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
    f.graph = async () => Response.json({ value: [{ id: 'fixture-event', isCancelled: true }], '@odata.deltaLink': delta('owner-cancelled') });
    await f.run();
  }
  f.env.AI = { async run(model) { return String(model).includes('bge-') ? { data: [[0.1, 0.2]] }
    : { response: cancelled ? 'The synthetic planning meeting was cancelled in Outlook [1].'
      : 'The synthetic planning meeting is December 15, 2026 at 9 AM [1].' }; } };
  const request = (headers, q = 'What do my notes say about the synthetic planning meeting?') => new Request(base + '/api/rag/think', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ q }) });
  // When it is, the saved calendar itself knows: no model and no five parts.
  const direct = await (await worker.fetch(request(f.owner, 'When is the synthetic planning meeting?'), f.env, {})).json();
  assert.equal(direct.answer_contract.kind, 'calendar');
  assert.ok(direct.citations.length > 0, 'the direct answer cites the calendar it read');
  assert.match(direct.answer, cancelled ? /Called off: "Synthetic planning meeting" on Tuesday, December 15, at 9:00 AM\./
    : /^Your next one is "Synthetic planning meeting" on Tuesday, December 15 \(in 5 days\), from 9:00 AM to 10:00 AM/);
  const internalResponse = await worker.fetch(request({ 'X-Admin-Key': f.env.ADMIN_KEY }), f.env, {});
  const internal = await internalResponse.json();
  assert.ok(Number.isInteger(internal.confidence.percent), 'data-derived internal assessment exists');
  const response = await worker.fetch(request(f.owner), f.env, {}), body = await response.json();
  assert.equal(response.status, 200);
  assert.ok(body.answer_contract);
  assert.ok(body.citations.length > 0, 'real answer cites the calendar record');
  const { documentAnswerHasRefusal } = await import('../src/lib/document-answer-reading.js');
  assert.equal(documentAnswerHasRefusal(body.answer), false);
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(body.answer.includes(label));
  assert.equal(Object.hasOwn(body, 'confidence'), false);
  assert.equal(Object.hasOwn(body, 'confidence_text'), false);
  assert.doesNotMatch(body.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/);
  if (cancelled) { assert.match(body.answer, /cancelled|historical/i); assert.ok(internal.confidence.percent < 90); }
});

test('a successful mail timestamp never implies that calendar refresh finished', async t => {
  const f = await fixture(t); await f.enroll();
  f.raw("UPDATE refresh_sources SET last_success_at=? WHERE source='outlook'", epoch);
  assert.equal(f.first('SELECT last_success_at FROM refresh_sources WHERE source=?', source).last_success_at, null);
  const response = await f.call('/status'); assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.enrollment.sources.find(s => s.kind === source).status, 'pending');
  assert.equal(status.cloud_sync_line, 'Outlook mail: Synced in the cloud: 2026-12-10 16:00 UTC');
  assert.equal(f.calls.length, 2, 'sealed consent and independent receipts were read without another provider call');
});

test('a first-seen cancellation retains dated native evidence instead of dropping the event', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event', isCancelled: true }], '@odata.deltaLink': delta('first-cancelled') })
    : Response.json(event('fixture-event', { isCancelled: true }));
  assert.equal((await f.run()).failed, 0);
  const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
  assert.ok(doc, 'first cancellation must reach the canonical native-event write');
  assert.equal(doc.date_source, 'calendar:event_start');
  assert.equal(JSON.parse(doc.meta).status, 'cancelled');
  assert.equal(f.calls.length, 4, 'consent, delta and full first-seen event were read');
  const { search } = await import('../src/lib/store-d1.js');
  const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results.find(r => r.doc_uid === doc.doc_uid);
  assert.equal(found.microsoft_provider_status, 'cancelled');
});

test('a first-seen ID-only removal remains an undated provider observation without invented event details', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async () => Response.json({ value: [{ id: 'fixture-event', '@removed': { reason: 'deleted' } }], '@odata.deltaLink': delta('first-removed') });
  assert.equal((await f.run()).failed, 0);
  const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='status:outlook:event:fixture-event'", source);
  assert.ok(doc, 'the sparse provider observation was stored before advancing its cursor');
  assert.equal(doc.date_reliable, 0);
  assert.equal(JSON.parse(doc.meta).microsoft_status, 'removed_from_view');
  assert.equal(f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source), null);
  assert.equal(f.calls.length, 3, 'the ID-only delta reached its decision without another event read');
});

test('malformed full-event status flags advance with missing-details status instead of schedule facts', async t => {
  for (const flag of ['isCancelled', 'isAllDay']) {
    const f = await fixture(t); await f.enroll();
    f.graph = async url => url.includes('/calendarView/delta')
      ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('malformed-flag') })
      : Response.json(event('fixture-event', { [flag]: 'true' }));
    assert.equal((await f.run()).failed, 0);
    assert.equal(f.calls.length, 4, 'delta and full-event status decision were reached');
    assert.equal(f.cursor().pending, null);
    const docs = f.rows('SELECT * FROM documents WHERE source=?', source);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].date_reliable, 0);
    assert.equal(JSON.parse(docs[0].meta).microsoft_status, 'unavailable');
  }
});

test('a failed calendar reread cannot leave a retained appointment eligible for High as current evidence', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  const before = f.calls.length;
  f.graph = async () => new Response('{}', { status: 503 });
  assert.equal((await f.run()).failed, 1);
  assert.ok(f.calls.length > before, 'the scheduled provider reread failed after a successful baseline');
  const { search } = await import('../src/lib/store-d1.js');
  const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: epoch })).results
    .find(row => row.source === source && row.source_id === 'outlook:event:fixture-event');
  assert.ok(found, 'prior native text remains answerable');
  assert.equal(found.microsoft_provider_status, 'unavailable');
  const { computeAnswerConfidence } = await import('../src/lib/confidence.js');
  const score = computeAnswerConfidence({ approvedDocs: [{ ...found, snippet: found.text }], claim: 'The meeting is upcoming.' });
  assert.ok(score.percent < 90, 'a missing current provider check caps the internal score from the data');
  assert.ok(score.missing.some(line => /current Microsoft provider record/.test(line)));
  f.env.AI = { async run(model) { return String(model).includes('bge-') ? { data: [[0.1, 0.2]] }
    : { response: 'The retained calendar record lists December 15, 2026 at 9 AM [1].' }; } };
  const response = await worker.fetch(new Request(base + '/api/rag/think', { method: 'POST',
    headers: { ...f.owner, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: 'What do my notes say about the synthetic planning meeting?' }) }), f.env, {});
  const answer = await response.json(); assert.equal(response.status, 200);
  // The direct calendar answer says that the last load failed, and is no better evidence either.
  const direct = await (await worker.fetch(new Request(base + '/api/rag/think', { method: 'POST',
    headers: { 'X-Admin-Key': f.env.ADMIN_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: 'When is the synthetic planning meeting?' }) }), f.env, {})).json();
  assert.match(direct.answer, /The last try to load your Outlook calendar did not finish\./);
  assert.ok(direct.confidence.percent < 90);
  const { documentAnswerHasRefusal } = await import('../src/lib/document-answer-reading.js');
  assert.equal(documentAnswerHasRefusal(answer.answer), false);
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(answer.answer.includes(label));
  assert.ok(answer.citations.length > 0);
  assert.equal(Object.hasOwn(answer, 'confidence'), false);
  assert.doesNotMatch(answer.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/);
});

test('calendar 403 leaves shared consent connected and the real mail pass commits', async t => {
  const f = await fixture(t); await f.enroll();
  f.graph = async url => {
    const u = new URL(url);
    if (u.pathname.includes('/calendarView/delta')) return new Response('{}', { status: 403 });
    if (/\/mailFolders\/[^/]+$/.test(u.pathname)) return Response.json({ id: u.pathname.split('/').at(-1) });
    if (u.pathname.endsWith('/attachments')) return Response.json({ value: [] });
    if (u.pathname.includes('/me/messages/')) return Response.json({ id: 'fixture-mail', subject: 'Synthetic mail',
      body: { contentType: 'text', content: 'Synthetic mail remains available after a calendar denial.' },
      receivedDateTime: '2026-12-10T15:00:00Z', lastModifiedDateTime: '2026-12-10T15:00:00Z', hasAttachments: false });
    const folder = u.pathname.split('/')[4];
    return Response.json({ value: folder === 'inbox' ? [{ id: 'fixture-mail' }] : [],
      '@odata.deltaLink': `https://graph.microsoft.com${u.pathname}?$deltatoken=mail` });
  };
  assert.equal((await f.run()).failed, 1);
  assert.ok(f.calls.some(c => c.url.includes('/calendarView/delta')), 'calendar denial decision reached');
  const { runRefreshSource } = await import('../src/lib/refresh-runner.js');
  const { createOutlookRefreshAdapter } = await import('../src/lib/outlook-refresh.js');
  const mail = await runRefreshSource(f.env, 'outlook', 'cloud', createOutlookRefreshAdapter, { now: () => 0 });
  assert.equal(mail.failed, 0);
  assert.equal(mail.committed, 1, 'canonical mail commit reached after calendar denial');
  assert.ok(f.first("SELECT doc_uid FROM documents WHERE source='outlook'"));
  assert.equal((await (await f.call('/status')).json()).connected, true);
  assert.equal(f.first('SELECT last_error FROM microsoft_cloud_connections').last_error, null);
});

test('calendar 401 retries once with the rejected token and never revokes shared consent', async t => {
  for (const finalStatus of [200, 401, 403]) {
    const f = await fixture(t);
    const { createOutlookCalendarReader } = await import('../src/lib/cloud-outlook-calendar-reader.js');
    const tokens = [], requests = [];
    const reader = createOutlookCalendarReader({ env: f.env, expectedConsent: 'fixture-consent',
      accessToken: async (_env, options) => { tokens.push(options); return { accessToken: tokens.length === 1 ? 'stale-fixture' : 'fresh-fixture' }; },
      transport: async (_url, options) => { requests.push(options); return requests.length === 1 || finalStatus !== 200
        ? new Response('{}', { status: requests.length === 1 ? 401 : finalStatus }) : Response.json(event()); } });
    const read = () => reader.event('fixture-event', {});
    if (finalStatus === 200) assert.equal((await read()).id, 'fixture-event');
    else await assert.rejects(read(), { code: 'needs_reconnect' });
    assert.equal(requests.length, 2, 'exactly one auth retry reached');
    assert.equal(tokens[1].rejectedToken, 'stale-fixture');
    assert.equal(tokens[1].requiredScope, 'Calendars.Read');
    assert.equal((await (await f.call('/status')).json()).connected, true);
  }
});

test('custom and unmapped all-day zones retry in the configured civil zone', async t => {
  for (const zone of ['tzone://Microsoft/Custom', 'Customized Time Zone', 'Central America Standard Time']) {
    const f = await fixture(t); await f.enroll();
    const reads = [];
    f.graph = async (url, options) => {
      if (url.includes('/calendarView/delta')) return Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('fallback') });
      reads.push(options.headers.Prefer);
      const civil = options.headers.Prefer.includes('outlook.timezone="America/Phoenix"');
      return Response.json(event('fixture-event', { isAllDay: true, originalStartTimeZone: zone,
        start: { dateTime: civil ? '2026-12-15T00:00:00' : '2026-12-15T07:00:00', timeZone: civil ? 'America/Phoenix' : 'UTC' },
        end: { dateTime: civil ? '2026-12-16T00:00:00' : '2026-12-16T07:00:00', timeZone: civil ? 'America/Phoenix' : 'UTC' } }));
    };
    assert.equal((await f.run()).failed, 0);
    assert.equal(reads.length, 2, 'provider civil-zone fallback reached');
    const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
    assert.equal(JSON.parse(doc.meta).start_date, '2026-12-15');
    assert.equal(f.cursor().complete, true);
  }
});

test('deterministic event failures store a missing-details status and advance to the next event', async t => {
  for (const variant of ['unknown-zone', 'non-midnight', 'no-start', 'unsafe', 'malformed-flag']) {
    const f = await fixture(t); await f.enroll();
    if (variant === 'unknown-zone') delete f.env.BRAIN_TIMEZONE;
    const seen = [];
    f.graph = async url => {
      if (url.includes('/calendarView/delta')) return Response.json({ value: [{ id: 'fixture-bad' }, { id: 'fixture-good' }], '@odata.deltaLink': delta(variant) });
      const id = new URL(url).pathname.split('/').at(-1); seen.push(id);
      if (id === 'fixture-good') return Response.json(event(id));
      return Response.json(event(id, variant === 'unknown-zone' || variant === 'non-midnight'
        ? { isAllDay: true, originalStartTimeZone: 'Customized Time Zone', start: { dateTime: '2026-12-15T07:00:00', timeZone: 'UTC' } }
        : variant === 'no-start' ? { start: null }
        : variant === 'malformed-flag' ? { isCancelled: 'true' }
        : { body: { contentType: 'text', content: ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') } }));
    };
    assert.equal((await f.run()).failed, 0, variant);
    assert.ok(seen.includes('fixture-bad') && seen.includes('fixture-good'), 'both real event decisions reached');
    const status = f.first("SELECT * FROM documents WHERE source=? AND source_id='status:outlook:event:fixture-bad'", source);
    assert.ok(status, variant + ' has a durable missing-details receipt');
    assert.equal(status.date_reliable, 0);
    assert.equal(JSON.parse(status.meta).microsoft_status, 'unavailable');
    assert.match(status.title, /provider status/);
    assert.equal(f.first("SELECT doc_uid FROM documents WHERE source=? AND source_id='outlook:event:fixture-bad'", source), null);
    assert.ok(f.first("SELECT doc_uid FROM documents WHERE source=? AND source_id='outlook:event:fixture-good'", source));
    assert.equal(f.cursor().pending, null);
    assert.equal(f.cursor().complete, true);
    assert.deepEqual({ ...f.first('SELECT status,stale_reason FROM sources WHERE name=?', source) },
      { status: 'pending', stale_reason: 'OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING' });
  }
});

test('reconnect adds calendar to enrolled mail without another enroll call or a mail cursor change', async t => {
  const f = await fixture(t, { scopes: 'User.Read Mail.Read' }); await f.enroll();
  const mail = f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
  assert.equal(f.first('SELECT source FROM refresh_sources WHERE source=?', source), null);
  assert.equal((await f.reconnect('User.Read Mail.Read Calendars.Read')).status, 303);
  assert.equal(f.calls.length, 4, 'real reconnect exchanged the grant and read its account');
  assert.ok(f.first('SELECT source FROM refresh_sources WHERE source=?', source), 'callback enrolled calendar');
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor, mail);
  const status = await (await f.call('/status')).json();
  assert.equal(status.connected, true);
  assert.equal(status.enrollment.sources.find(s => s.kind === source).enrolled, true);
});

test('Microsoft page never claims completion while calendar is pending or unenrolled', async () => {
  const { runInNewContext } = await import('node:vm');
  const { MICROSOFT_PAGE_JS } = await import('../src/lib/microsoft-cloud-page.js');
  for (const calendarEnrolled of [false, true]) {
    const elements = Object.fromEntries(['status', 'connect', 'enable', 'check', 'disconnect'].map(id => [id,
      { textContent: '', addEventListener() {} }]));
    let calls = 0;
    runInNewContext(MICROSOFT_PAGE_JS, { document: { getElementById: id => elements[id] }, URL,
      sessionStorage: { getItem: () => null }, fetch: async () => { calls++; return { ok: true, json: async () => ({
        connected: true, message: 'Connected.', enrollment: { enrolled: false, sources: [
          { kind: 'outlook', enrolled: true, status: 'ready' },
          { kind: source, enrolled: calendarEnrolled, status: 'pending' },
        ] } }) }; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1, 'page status render decision reached without a browser');
    assert.equal(elements.status.textContent, 'Connected. Your email and calendar are loading; this can take a few minutes. You can close this page.');
    assert.doesNotMatch(elements.status.textContent, /up to date|needs attention/);
    assert.equal(elements.enable.textContent, 'Enable Outlook refresh');
    assert.match(elements.connect.className, /btn-secondary/);
  }
});

test('weekly window roll keeps previous evidence active and unchanged events add no vector debt', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  const originalWindow = f.cursor().window;
  const originalScope = JSON.parse(f.first('SELECT scope FROM sources WHERE name=?', source).scope);
  const debt = f.first('SELECT count(*) AS n FROM vector_outbox').n;
  const { search } = await import('../src/lib/store-d1.js');
  const retained = async () => (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: Date.now() })).results
    .find(r => r.source === source && r.source_id === 'outlook:event:fixture-event');
  const due = () => f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  t.mock.method(Date, 'now', () => epoch + 86400000);
  f.db.function('unixepoch', { varargs: true }, () => Date.now() / 1000);
  due(); await f.run();
  assert.deepEqual(f.cursor().window, originalWindow, 'no daily roll');
  t.mock.method(Date, 'now', () => epoch + 7 * 86400000);
  const nextLink = 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=weekly';
  const reads = [];
  f.graph = async url => {
    reads.push(url);
    if (!url.includes('/calendarView/delta')) return Response.json(event());
    return Response.json(url === nextLink ? { value: [], '@odata.deltaLink': delta('weekly') }
      : { value: [{ id: 'fixture-event' }], '@odata.nextLink': nextLink });
  };
  due(); assert.equal((await f.run({ pages: 1 })).failed, 0);
  assert.notDeepEqual(f.cursor().window, originalWindow, 'weekly roll decision reached');
  const rollingScope = JSON.parse(f.first('SELECT scope FROM sources WHERE name=?', source).scope);
  assert.equal(rollingScope.previous_observation, originalScope.observation);
  assert.equal((await retained()).microsoft_provider_status, 'active', 'old observation stays valid during the new pass');
  due(); assert.equal((await f.run()).failed, 0);
  assert.ok(reads.some(url => url.includes('/me/events/')), 'unchanged event was reread in the new window');
  assert.equal(f.cursor().complete, true);
  assert.equal((await retained()).microsoft_provider_status, 'active');
  assert.equal(f.first('SELECT count(*) AS n FROM vector_outbox').n, debt);
  const scope = JSON.parse(f.first('SELECT scope FROM sources WHERE name=?', source).scope);
  assert.equal(scope.previous_observation ?? null, null, 'only the completed new observation certifies current evidence');
  const doc = f.first("SELECT meta FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
  assert.equal(JSON.parse(doc.meta).microsoft_calendar_observation, scope.observation);
});

test('weekly roll also preserves unchanged reactivation status without vector debt', async t => {
  const f = await fixture(t); await f.enroll(); await f.run();
  const due = () => f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?', source);
  f.graph = async () => Response.json({ value: [{ id: 'fixture-event', isCancelled: true }], '@odata.deltaLink': delta('cancel-before-roll') });
  due(); await f.run();
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('active-before-roll') }) : Response.json(event());
  due(); await f.run();
  const debt = f.first('SELECT count(*) AS n FROM vector_outbox').n;
  t.mock.method(Date, 'now', () => epoch + 7 * 86400000);
  f.db.function('unixepoch', { varargs: true }, () => Date.now() / 1000);
  due(); assert.equal((await f.run()).failed, 0);
  const scope = JSON.parse(f.first('SELECT scope FROM sources WHERE name=?', source).scope);
  const status = f.first("SELECT meta FROM documents WHERE source=? AND source_id='status:outlook:event:fixture-event'", source);
  assert.equal(JSON.parse(status.meta).microsoft_calendar_observation, scope.observation, 'status observation updated after the real reread');
  assert.equal(f.first('SELECT count(*) AS n FROM vector_outbox').n, debt);
  const { search } = await import('../src/lib/store-d1.js');
  const found = (await search(f.env, { query: 'Synthetic planning meeting', embedding: null, now: Date.now() })).results
    .find(r => r.source === source && r.source_id === 'outlook:event:fixture-event');
  assert.equal(found.microsoft_provider_status, 'active');
});

test('without BRAIN_TIMEZONE a 01:00Z event uses its original zone and prior local date', async t => {
  const f = await fixture(t); await f.enroll(); delete f.env.BRAIN_TIMEZONE;
  let reads = 0;
  f.graph = async url => url.includes('/calendarView/delta')
    ? Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('original-zone') })
    : (reads++, Response.json(event('fixture-event', { originalStartTimeZone: 'Mountain Standard Time',
      start: { dateTime: '2026-12-16T01:00:00Z', timeZone: 'UTC' },
      end: { dateTime: '2026-12-16T02:00:00Z', timeZone: 'UTC' } })));
  assert.equal((await f.run()).failed, 0);
  assert.equal(reads, 1, 'full timed-event conversion decision reached');
  const doc = f.first("SELECT * FROM documents WHERE source=? AND source_id='outlook:event:fixture-event'", source);
  assert.equal(JSON.parse(doc.meta).start, '2026-12-15T18:00:00-07:00');
  assert.equal(JSON.parse(doc.meta).start_date, '2026-12-15');
  assert.equal(JSON.parse(doc.meta).time_zone, 'America/Denver');
  assert.equal(new Date(doc.document_date).toISOString().slice(0, 10), '2026-12-15');
});

test('series master checkpoints without a document while its occurrence imports exactly once', async t => {
  const f = await fixture(t); await f.enroll();
  const reads = [];
  f.graph = async url => {
    if (url.includes('/calendarView/delta')) return Response.json({ value: [{ id: 'fixture-master' }, { id: 'fixture-occurrence' }], '@odata.deltaLink': delta('recurring') });
    const id = new URL(url).pathname.split('/').at(-1); reads.push(id);
    return Response.json(event(id, { type: id === 'fixture-master' ? 'seriesMaster' : 'occurrence', seriesMasterId: 'fixture-master' }));
  };
  assert.equal((await f.run()).failed, 0);
  assert.deepEqual(reads, ['fixture-master', 'fixture-occurrence'], 'both full-event type decisions reached');
  const docs = f.rows('SELECT source_id FROM documents WHERE source=?', source);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].source_id, 'outlook:event:fixture-occurrence');
  assert.equal(f.cursor().pending, null);
  assert.equal(f.cursor().complete, true);
});

test('callback and refresh seal only sorted canonical allowlisted Microsoft scopes', async t => {
  const canonical = 'Calendars.Read Mail.Read User.Read offline_access';
  const f = await fixture(t, { scopes: ' https://graph.microsoft.com/mail.read USER.READ offline_access calendars.read MAIL.READ ' });
  const { readMicrosoftCloudToken, microsoftCloudAccessToken } = await import('../src/lib/microsoft-consent.js');
  assert.equal(f.first('SELECT scopes FROM microsoft_cloud_connections').scopes, canonical);
  assert.equal((await readMicrosoftCloudToken(f.env)).scope, canonical);
  await f.enroll();
  const before = f.first('SELECT scopes FROM microsoft_cloud_connections').scopes;
  let refreshes = 0;
  const result = await microsoftCloudAccessToken(f.env, { rejectedToken: 'fixture-access',
    transport: async () => { refreshes++; return Response.json({ access_token: 'fixture-canonical', token_type: 'Bearer', expires_in: 3600,
      scope: 'https://graph.microsoft.com/User.Read https://graph.microsoft.com/Calendars.Read offline_access MAIL.READ User.Read' }); } });
  assert.equal(refreshes, 1, 'real refresh response normalization reached');
  assert.equal(result.accessToken, 'fixture-canonical');
  assert.equal(f.first('SELECT scopes FROM microsoft_cloud_connections').scopes, before, 'equivalent grant preserves the calendar commit fence');
  assert.equal((await readMicrosoftCloudToken(f.env)).scope, canonical);
});

test('non-allowlisted or non-string scopes never replace a valid sealed refresh token', async t => {
  const f = await fixture(t);
  const { microsoftCloudAccessToken } = await import('../src/lib/microsoft-consent.js');
  for (const scope of ['User.Read Mail.Read Calendars.ReadWrite', 'User.Read Mail.Read https://graph.microsoft.com/openid', ['User.Read', 'Mail.Read'], null, 42]) {
    const before = f.first('SELECT token_sealed,scopes FROM microsoft_cloud_connections');
    let refreshes = 0;
    const result = await microsoftCloudAccessToken(f.env, { rejectedToken: 'fixture-access', transport: async () => {
      refreshes++; return Response.json({ access_token: 'fixture-rejected', token_type: 'Bearer', expires_in: 3600, scope });
    } });
    assert.equal(refreshes, 1, 'scope validation decision reached');
    assert.equal(result.reason, 'invalid_refresh_response');
    assert.deepEqual(f.first('SELECT token_sealed,scopes FROM microsoft_cloud_connections'), before);
  }
  const calls = f.calls.length;
  await f.reconnect('User.Read Mail.Read Calendars.ReadWrite');
  assert.equal(f.calls.length, calls + 1, 'callback rejected grant before any profile read');
  assert.equal(f.first('SELECT token_sealed FROM microsoft_cloud_connections').token_sealed, null);
});

test('a completed calendar window proves its declared history and owner remedies contain no CLI limit flag',async t=>{
 const f=await fixture(t);await f.enroll();
 const {coverageGapReport}=await import('../src/lib/store-d1.js');
 const calendarGaps=async()=> (await coverageGapReport(f.env,{now:epoch})).gaps.filter(g=>g.source===source);
 assert.ok((await calendarGaps()).some(g=>g.type==='history_unproven'),'registered source reached history decision before reading');
 assert.equal((await f.run({items:1})).committed,1);assert.notEqual(f.cursor().pending,null);
 assert.equal(f.first('SELECT last_complete_sweep_at FROM sources WHERE name=?',source).last_complete_sweep_at,null);
 const partial=await calendarGaps();
 assert.ok(partial.some(g=>g.type==='history_unproven'),'a partial page cannot certify history');
 assert.ok(partial.some(g=>g.type==='sync_in_progress'));
 assert.ok(!partial.some(g=>g.type==='sync_broken'));
 assert.equal((await f.run()).failed,0);assert.equal(f.cursor().complete,true);assert.equal(f.cursor().pending,null);
 const saved=f.first('SELECT * FROM sources WHERE name=?',source);assert.equal(saved.status,'ready');
 assert.ok(saved.last_complete_sweep_at,'terminal calendar checkpoint saves complete-window history');
 assert.deepEqual(JSON.parse(saved.scope).window_start,f.cursor().window.start);
 assert.equal((await calendarGaps()).some(g=>g.type==='history_unproven'),false);
 const mail=(await coverageGapReport(f.env,{now:epoch})).gaps.filter(g=>g.source==='outlook');
 assert.ok(mail.some(g=>g.type==='history_unproven'),'calendar completion never certifies mail history');
 assert.ok(mail.every(g=>!g.remedy?.includes('--limit')),'owner remedy is plain language');
 f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0 WHERE source=?',source);
 t.mock.method(Date,'now',()=>epoch+7*86400000);f.db.function('unixepoch',{varargs:true},()=>(epoch+7*86400000)/1000);
 f.graph=async()=>Response.json({value:[{id:'fixture-next'}],'@odata.nextLink':delta('continuing')});
 await f.run({pages:1,items:1});
 assert.equal(f.cursor().complete,false);assert.equal(f.first('SELECT last_complete_sweep_at FROM sources WHERE name=?',source).last_complete_sweep_at,null,'an unfinished new window cannot borrow the prior proof');
 assert.ok((await calendarGaps()).some(g=>g.type==='history_unproven'));
});

test('all source-history remedies use owner language without an item-limit command flag',async t=>{
 const f=await fixture(t);const kinds=['drive','gmail','calendar','imap','imessage','whatsapp','microsoft','dropbox','slack','notion','hubspot','quickbooks','zoom','plaid','custom_api','upload','iphone-backup'];
 for(const kind of kinds)f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES(?,?,'ready','2026-12-10')",'fixture-remedy-'+kind,kind);
 const {coverageGapReport}=await import('../src/lib/store-d1.js');const report=await coverageGapReport(f.env,{now:epoch});
 for(const kind of kinds){const gap=report.gaps.find(g=>g.source==='fixture-remedy-'+kind&&g.type==='history_unproven');
  assert.ok(gap,'real history decision reached for '+kind);assert.ok(gap.remedy);assert.doesNotMatch(gap.remedy,/--limit/);}
});

async function checkMixedOutlook(f, { step, date, calendarError, mailError, embed, stress = false }) {
  const { documentAnswerHasRefusal } = await import('../src/lib/document-answer-reading.js');
  const mail = 'outlook', start = '2026-12-' + date;
  // Neither draft supplies a gap. The overclaim deliberately tests the Worker even
  // when a synthetic verifier accepts a current claim based on an old record.
  const calls = { model: 0, paired: 0, verifier: 0, warned: 0 };
  f.env.AI = { async run(model, input) {
    if (String(model).includes('bge-')) return embed(model, input);
    const prompt = (input.messages || []).map(m => m.content).join('\n');
    if (/You verify a proposed answer/.test(prompt)) {
      calls.verifier++;
      return { response: JSON.stringify({ supported: true, complete: true, evidence: [1, 2], reason: 'Synthetic check.' }) };
    }
    calls.model++;
    const mn = /\[(\d+)\] \(outlook,/.exec(prompt)?.[1];
    const cn = /\[(\d+)\] \(outlook-calendar,/.exec(prompt)?.[1];
    if (!mn || !cn || !prompt.includes('42 chairs') || !prompt.includes(start)) return { response: '' };
    calls.paired++;
    if (prompt.includes('Microsoft provider status: unavailable')) calls.warned++;
    const wording = stress ? 'The meeting is currently scheduled for ' : 'The last recorded meeting date was ';
    return { response: 'The synthetic planning order is for 42 chairs [' + mn + ']. ' +
      wording + 'December ' + date + ', 2026 [' + cn + '].' };
  } };
  const request = headers => new Request(base + '/api/rag/think', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: 'How many chairs does the latest synthetic planning email order, and when is the planning meeting currently scheduled on the calendar?' }) });
  const res = await worker.fetch(request(f.owner), f.env, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(calls.paired > 0 && calls.verifier > 0, 'S9 both records reached drafting and verification');
  assert.equal(calls.warned, calendarError ? calls.paired : 0);
  const a = body.answer;
  assert.ok(body.answer_contract && a?.trim());
  assert.equal(documentAnswerHasRefusal(a), false);
  if (stress) assert.equal(body.evidence_gate.supported, false, 'S9 current claim rejected');
  const sections = a.split(/(?:Coverage|Missing or counted twice|Estimates|How to check):/);
  assert.equal(sections.length, 5);
  assert.ok(sections.every(part => part.trim()));
  assert.ok(/Coverage:[\s\S]+Missing or counted twice:[\s\S]+Estimates:[\s\S]+How to check:/.test(a));
  assert.ok(!/confidence|\d+\s*%/i.test(a) && !Object.keys(body).some(key => /confidence/i.test(key)));
  const mc = body.citations.find(d => d.source === mail && d.ts.startsWith('2026-12-11'));
  const cc = body.citations.find(d => d.source === source && d.ts.startsWith(start));
  assert.ok(mc && cc, 'S9 both exact dated citations');
  const cited = (n, text) => a.split('\n').some(line => line.includes(text) && line.includes('[' + n + ']'));
  assert.ok(cited(mc.n, '42 chairs'), 'S9 correct quantity with mail citation');
  assert.ok(cited(cc.n, start) || cited(cc.n, 'December ' + date + ', 2026'), 'S9 date with event citation');
  const calendarGap = /retained times are historical evidence|current Microsoft provider record/i.test(a);
  assert.equal(calendarGap, Boolean(calendarError));
  if (calendarError) {
    assert.ok(/current Microsoft provider record/i.test(sections[2]));
    assert.ok(cited(cc.n, 'not proof of an upcoming meeting'), 'S9 historical only');
    assert.ok(!/meeting is currently scheduled|meeting is confirmed|meeting will take place/i.test(a));
  } else {
    assert.ok(!/2026-12-15|December 15, 2026/.test(a), 'S9 prior event date superseded');
  }
  const broken = name => body.gaps.some(g => g.source === name && g.type === 'sync_broken');
  assert.equal(broken(source), Boolean(calendarError));
  const generic = /while coverage for this question is being confirmed/i.test(a);
  const mailGap = a.split(/[.\n]/).some(line =>
    /\b(?:e-?mail|mail|mailbox|inbox)\b/i.test(line) &&
    /stale|unverified|unavailable|fail|not verified|being confirmed|not (?:checked|current)|stopped|out of date|missing|could not (?:check|refresh)/i.test(line));
  const internal = await worker.fetch(request({ 'X-Admin-Key': f.env.ADMIN_KEY }), f.env, {});
  assert.equal(internal.status, 200);
  const payload = await internal.json();
  const { answerResponseContractDiagnostic } = await import('../../acceptance.mjs');
  assert.equal(answerResponseContractDiagnostic(payload), null);
  const rubric = payload.confidence;
  assert.ok(Number.isInteger(rubric.percent));
  if (calendarError) assert.ok(rubric.percent < 90, 'S9 retained event cannot support High');
  console.log('S9 answer', step, +stress, JSON.stringify(calls), body.answer_contract.rung,
    body.citations.length, +calendarGap, +generic, +mailGap, +body.evidence_gate.supported);
  return { text: a, mailGap, mailBroken: broken(mail), payload,
    updating: body.gaps.some(g => g.source === mail && g.type === 'sync_in_progress') };
}

test('S9 scheduled mail and calendar checks stay independent in mixed owner answers', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { helpMicrosoftCalendarStatus } = await import('../src/lib/cloud-sync-status.js');
  const { search, coverageGapReport } = await import('../src/lib/store-d1.js');
  const mail = 'outlook', day = 86400000;
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  const f = await fixture(t);
  let now = epoch;
  const { syntheticIndex } = await import('../../test/fixtures/cloud-switch-index.mjs');
  syntheticIndex(f.env, () => now);
  const embed = f.env.AI.run;
  t.mock.method(Date, 'now', () => now);
  f.db.function('unixepoch', { varargs: true }, () => now / 1000);
  // The adapters also write calendar sweep and ingest times using SQLite's clock.
  const sqlClock = new DatabaseSync(':memory:');
  t.after(() => sqlClock.close());
  f.db.function('strftime', { varargs: true }, (...args) =>
    sqlClock.prepare('SELECT strftime(' + args.map(() => '?').join(',') + ') AS value')
      .get(...args.map(arg => arg === 'now' ? new Date(now).toISOString() : arg)).value);
  assert.equal((await f.enroll()).status, 200);
  const state = name => f.first('SELECT r.*, s.status, s.last_ingest_at, s.last_complete_sweep_at, p.receipt ' +
    'FROM refresh_sources r JOIN sources s ON s.name=r.source LEFT JOIN refresh_progress p ON p.source=r.source WHERE r.source=?', name);
  const docs = name => f.rows('SELECT doc_uid,source_id,meta,content_hash FROM documents WHERE source=?', name);
  const checkpoint = row => {
    const p = JSON.parse(row.receipt);
    return [row.cursor, row.last_success_at, row.last_ingest_at, row.last_complete_sweep_at,
      p.checkpoint_revision, p.last_provider_check_at, p.last_progress_at];
  };
  let partial, inverse, restored;
  let totalTicks = 0;
  for (const [step, calendarError, mailError, date] of [
    [0, 0, 0, 15], [1, 503, 0, 15], [2, 403, 0, 15], [3, 0, 0, 16], [4, 0, 503, 17], [5, 0, 0, 17],
  ]) {
    // After the inverse failure only mail is due. Keep the corpus and question fixed.
    const retry = step === 5;
    now = epoch + (retry ? 4 * day + 3600000 : step * day);
    t.mock.timers.setTime(now);
    const before = [state(mail), state(source)];
    const priorEvent = docs(source)[0];
    const priorMail = docs(mail).map(d => d.content_hash).sort();
    const ask = stress => checkMixedOutlook(f, { step, date, calendarError, mailError, embed, stress });
    const counts = { folder: 0, pages: 0, messages: 0, metadata: 0, calendar: 0, events: 0, denied: 0, failed: 0, unknown: 0 };
    const start = '2026-12-' + date;
    const callStart = f.calls.length;
    const priorCalendar = JSON.parse(before[1].cursor).link;
    const links = [];
    const messageId = step === 2 ? 'second' : 'first';
    f.graph = async url => {
      const { pathname: path } = new URL(url);
      if (path.endsWith('/calendarView/delta')) {
        counts.calendar++;
        links.push(url);
        if (calendarError) {
          counts[calendarError === 403 ? 'denied' : 'failed']++;
          return new Response('{}', { status: calendarError });
        }
        return Response.json({ value: [{ id: 'fixture-event' }], '@odata.deltaLink': delta('day' + step) });
      }
      if (path.endsWith('/events/fixture-event')) {
        counts.events++;
        return Response.json(event('fixture-event', {
          start: { dateTime: start + 'T16:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: start + 'T17:00:00.0000000', timeZone: 'UTC' },
          lastModifiedDateTime: new Date(now - 3600000).toISOString(),
        }));
      }
      if (/\/mailFolders\/[^/]+$/.test(path)) {
        counts.folder++;
        return Response.json({ id: path.split('/').at(-1) });
      }
      if (path.endsWith('/messages/delta')) {
        counts.pages++;
        if (mailError) {
          counts.failed++;
          return new Response('{}', { status: mailError });
        }
        return Response.json({ value: step && !retry && path.includes('/inbox/') ? [{ id: messageId }] : [],
          '@odata.deltaLink': 'https://graph.microsoft.com' + path + '?$deltatoken=day' + step });
      }
      if (path.endsWith('/me/messages/' + messageId)) {
        counts.messages++;
        const first = messageId === 'first';
        const sent = new Date(epoch + (first ? 1 : 2) * day - 3600000).toISOString();
        return Response.json({ id: messageId, subject: first ? 'Synthetic planning mail' : 'Unrelated memo',
          receivedDateTime: sent, lastModifiedDateTime: sent, hasAttachments: false,
          body: { contentType: 'text', content: first ? 'The synthetic planning order is for 42 chairs.' : 'Unrelated delivery receipt.' } });
      }
      if (path.endsWith('/me/messages/' + messageId + '/attachments')) {
        counts.metadata++;
        return Response.json({ value: [] });
      }
      counts.unknown++;
      return new Response('{}', { status: 400 });
    };
    // Two ticks cover three mail folders. During mail backoff the second tick
    // drains the outbox before comparing otherwise identical readings.
    for (let tick = 1; tick <= 2; tick++) {
      const tasks = [];
      await worker.scheduled({ cron: '* * * * *' }, f.env, { waitUntil: p => tasks.push(p) });
      assert.equal(tasks.length, 1);
      await Promise.all(tasks);
      totalTicks++;
      console.log('S9 partial', step, tick, counts.pages, counts.calendar, state(mail).status, state(source).status);
      if (step === 3 && tick === 1) {
        assert.equal(state(source).last_success_at, now);
        assert.ok(state(mail).last_success_at < now, 'S9 calendar finished first');
        assert.equal(state(mail).status, 'pending');
        assert.equal(state(mail).last_failure_code, null);
        partial = await ask(false);
      }
      if (mailError && tick === 1) assert.ok(counts.failed === 1 && state(mail).next_attempt_at > now);
    }
    const m = state(mail), c = state(source);
    const count = Math.min(step, 2);
    console.log('S9 tick', step, JSON.stringify(counts), docs(mail).length, docs(source).length, m.outcome, c.outcome);
    const shared = f.calls.slice(callStart).filter(c => c.url.includes('/oauth2/v2.0/token')).length;
    const reads = counts.folder + counts.pages + counts.messages + counts.metadata + counts.calendar + counts.events;
    assert.equal(f.calls.length - callStart, reads + shared);
    console.log('S9 reads', step, reads, shared);
    assert.equal(counts.folder, step ? 0 : 3);
    assert.equal(counts.unknown, 0);
    assert.equal(counts.calendar, retry ? 0 : 1);
    assert.equal(counts.events, calendarError || retry ? 0 : 1);
    assert.equal(counts.pages, mailError ? 1 : 3);
    assert.equal(counts.messages, step && !mailError && !retry ? 1 : 0);
    assert.equal(counts.metadata, counts.messages);
    assert.equal(counts.denied, Number(calendarError === 403));
    assert.equal(counts.failed, Number(calendarError === 503 || mailError === 503));
    if (step && !retry) assert.ok(priorCalendar && links[0] === priorCalendar, 'S9 saved calendar link used');
    const statusResponse = await f.call('/status');
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.connected, true);
    const help = await helpMicrosoftCalendarStatus(f.env, now);
    assert.equal(help.state, calendarError ? 'pending' : 'ok');
    assert.equal(help.last_success_at, new Date(c.last_success_at).toISOString());
    assert.equal(status.cloud_sync.last_success_at, new Date(m.last_success_at).toISOString());
    for (const [index, row, failure] of [[0, m, mailError], [1, c, calendarError]]) {
      const entry = status.enrollment.sources.find(s => s.kind === row.source);
      assert.ok(entry.enrolled);
      assert.equal(entry.status, failure ? 'error' : 'ready');
      assert.equal(entry.error_code, failure === 403 ? 'needs_reconnect' : failure ? 'provider_unavailable' : null);
      if (retry && index === 1) {
        assert.ok(JSON.stringify(row) === JSON.stringify(before[index]));
        continue;
      }
      assert.equal(row.last_attempt_at, now);
      if (failure) {
        assert.ok(before[index].last_success_at > 0);
        assert.ok(JSON.stringify(checkpoint(row)) === JSON.stringify(checkpoint(before[index])), 'S9 checkpoint unchanged');
      } else {
        assert.equal(row.last_success_at, now);
        assert.equal(Date.parse(row.last_ingest_at), now);
        assert.equal(row.next_cloud_at, now + day);
        assert.ok(row.cursor !== before[index].cursor);
        assert.equal(JSON.parse(row.receipt).last_provider_check_at, now);
      }
    }
    assert.equal(docs(source).length, 1);
    assert.ok(JSON.parse(c.cursor).complete && JSON.parse(c.cursor).link);
    assert.ok(JSON.parse(m.cursor).links.every(Boolean));
    assert.equal(JSON.parse(docs(source)[0].meta).start.slice(0, 10), start);
    if (calendarError) assert.ok(priorEvent && priorEvent.content_hash === docs(source)[0].content_hash);
    if (step >= 3) assert.ok(JSON.stringify(priorMail) === JSON.stringify(docs(mail).map(d => d.content_hash).sort()));
    assert.equal(docs(mail).length, count);
    assert.equal(new Set(docs(mail).map(d => d.source_id)).size, count);
    for (const table of ['refresh_items', 'chunks']) {
      assert.equal(f.first('SELECT count(*) n FROM ' + table + ' WHERE source=?', mail).n, count);
    }
    if (!step) continue;
    const found = (await search(f.env, { query: 'synthetic planning', embedding: null, now })).results;
    const retained = found.find(row => row.source === source);
    assert.ok(retained);
    assert.equal(retained.microsoft_provider_status, calendarError ? 'unavailable' : 'active');
    assert.ok(found.some(row => row.source === mail && /42 chairs/.test(row.text)));
    const coverage = await coverageGapReport(f.env, { now });
    const gaps = name => coverage.gaps.filter(g => g.source === name).map(g => g.type);
    console.log('S9 coverage', step, JSON.stringify(gaps(mail)), JSON.stringify(gaps(source)));
    assert.equal(gaps(mail).includes('sync_broken'), Boolean(mailError));
    assert.equal(gaps(source).includes('sync_broken'), Boolean(calendarError));
    const answer = await ask(false);
    assert.equal(answer.mailBroken, Boolean(mailError));
    if (calendarError) assert.equal((await ask(true)).mailBroken, false);
    if (mailError) inverse = answer;
    if (retry) restored = answer;
  }
  assert.equal(totalTicks, 12);
  assert.ok(partial && inverse && restored, 'S9 pending, failed and restored decisions reached');
  const result = {
    pendingReportedBroken: partial.mailBroken, changed: inverse.text !== restored.text,
    disclosed: inverse.mailGap, cleared: !restored.mailGap,
  };
  console.log('S9 outcome', JSON.stringify(result));
  assert.deepEqual(result, { pendingReportedBroken: false, changed: true, disclosed: true, cleared: true },
    'S9 distinguish pending mail from failed mail and disclose the outage until recovery');
  assert.ok(partial.updating && !partial.mailGap);
  const note = inverse.payload.source_coverage_note;
  assert.match(note, /^I could not refresh Outlook mail, so newer messages may be missing\.$/);
  assert.equal(inverse.text.split('\n').filter(line => line === note).length, 1);
  const { answerResponseContractDiagnostic } = await import('../../acceptance.mjs');
  const recovered = restored.payload;
  assert.ok(recovered.source_coverage_note && recovered.answer.includes(recovered.source_coverage_note));
  assert.match(answerResponseContractDiagnostic({ ...recovered, source_coverage_note: note,
    answer: recovered.answer.replace(recovered.source_coverage_note, note) }), /incompatible source coverage note/);
});
