/** A made-up owner calendar, saved through the real load route and read back
 * through the real Worker. Every name and address here is synthetic. */
import { createProductFixture } from '../product-contract-fixture.mjs';
import { buildEnvelope } from '../../src/lib/google-calendar-event.js';
import { outlookCalendarInstruction } from '../../src/lib/microsoft-calendar-event.js';
import { restampFirstPartySourceProvenance } from '../../src/lib/provenance-receipt.js';

export const ZONE = 'America/Phoenix';
/** 12:45 in the afternoon, Phoenix, Monday 7 December 2026. */
export const NOW = Date.parse('2026-12-07T12:45:00-07:00');

export const timed = (id, summary, start, end, extra = {}) => ({
  id, summary, status: 'confirmed', iCalUID: id + '@fixture.invalid',
  start: { dateTime: start, timeZone: extra.timeZone ?? ZONE }, end: { dateTime: end, timeZone: extra.timeZone ?? ZONE },
  updated: '2026-05-01T10:00:00Z', ...extra.event,
});
export const allDay = (id, summary, start, end, extra = {}) => ({
  id, summary, status: 'confirmed', iCalUID: id + '@fixture.invalid',
  start: { date: start }, end: { date: end }, updated: '2026-05-01T10:00:00Z', ...extra,
});
export const guest = (name, response = 'accepted') =>
  ({ email: name.toLowerCase().replace(/[^a-z]+/g, '.') + '@fixture.invalid', displayName: name, responseStatus: response });

export async function calendarBrain(t, { now = NOW, zone = ZONE, model, env = {}, connected = true } = {}) {
  const clock = { now };
  t.mock.method(Date, 'now', () => clock.now);
  const calls = { models: 0, embeddings: 0, network: 0 };
  t.mock.method(globalThis, 'fetch', async () => { calls.network++; throw new Error('no network in this test'); });
  const f = await createProductFixture({ env: {
    ...(zone ? { BRAIN_TIMEZONE: zone } : {}),
    AI: { async run(name) {
      if (String(name).includes('bge-')) { calls.embeddings++; return { data: [[0.1, 0.2, 0.3]] }; }
      calls.models++;
      if (model) return model();
      throw new Error('no model in this test');
    } },
    ...env,
  } });
  t.after(() => f.close());
  const admin = { 'X-Admin-Key': f.env.ADMIN_KEY };
  const loadedAt = new Date(now - 3 * 3600_000 - 25 * 60_000).toISOString();
  const source = (name, kind, { at = loadedAt, status = 'ready', reason = null } = {}) => f.raw(
    `INSERT INTO sources(name,kind,status,created_at,last_ingest_at,stale_reason) VALUES (?,?,?,'2026-05-01T00:00:00Z',?,?)
     ON CONFLICT(name) DO UPDATE SET status=excluded.status,last_ingest_at=excluded.last_ingest_at,stale_reason=excluded.stale_reason`,
    name, kind, status, at, reason);
  if (connected) source('calendar', 'calendar');
  async function save(docs) {
    for (let i = 0; i < docs.length; i += 20) {
      const response = await f.post('/api/admin/brain/ingest/batch', { docs: docs.slice(i, i + 20) }, admin);
      const body = await response.json();
      if (response.status !== 200 || body.results.some(row => row.status !== 'created' && row.status !== 'updated'))
        throw new Error('fixture load failed: ' + JSON.stringify(body));
    }
  }
  return {
    ...f, calls, admin, source, clock,
    google: (events, { calendar = { id: 'primary', key: 'primary', label: null }, name = 'calendar' } = {}) => save(events.map(event => {
      const built = buildEnvelope(event, { calendar, config: { calendars: [calendar] } });
      if (built.kind !== 'upsert') throw new Error('fixture event was not saved: ' + built.kind);
      return restampFirstPartySourceProvenance(built.envelope, { sourceType: name, textSource: 'native', textReliable: true });
    })),
    outlook: (events, { name = 'microsoft' } = {}) => save(events.map(event => {
      const built = outlookCalendarInstruction(event, zone, { addOnly: true, sourceType: name });
      if (built.kind !== 'upsert') throw new Error('fixture Outlook event was not saved');
      return built.envelope;
    })),
    cancel: async (sourceId, name = 'calendar') => {
      const response = await f.post('/api/admin/brain/calendar-cancellation', { source: name, source_id: sourceId }, admin);
      return { status: response.status, body: await response.json() };
    },
    think: async (q, extra = {}) => {
      const response = await f.post('/api/rag/think', { q, limit: 8, ...extra }, admin);
      return { status: response.status, ...(await response.json()) };
    },
    search: async (q, extra = {}) => (await f.post('/api/rag/unified', { q, limit: 25, ...extra }, admin)).json(),
    days: async (body, headers = admin) => {
      const response = await f.post('/api/admin/brain/calendar-days', body, headers);
      return { status: response.status, body: await response.json().catch(() => null) };
    },
  };
}
