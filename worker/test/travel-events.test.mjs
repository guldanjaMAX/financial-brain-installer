import test from 'node:test';
import assert from 'node:assert/strict';
import { retrievalTimeWindow, reliableDocumentTime } from '../src/lib/query-intent.js';
import { createProductFixture } from './product-contract-fixture.mjs';

const now = Date.parse('2027-02-01T02:00:00Z');
const zone = 'America/Phoenix';

test('calendar month labels respect civil days and timed event instants on both edges', async t => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('offline'); });
  t.mock.method(Date, 'now', () => now);
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: zone } });
  t.after(() => f.close());
  const headers = { 'X-Admin-Key': f.env.ADMIN_KEY };
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('events','calendar','ready',?)", new Date(now).toISOString());
  const docs = [
    ['first', '2027-01-01'], ['next', '2027-02-01'],
    ['late', '2027-01-31', '2027-01-31T23:45:00-10:00'],
    ['inside', '2027-02-01', '2027-02-01T08:00:00+09:00'],
  ].map(([id, day, start]) => ({
    source_type:'events', source_id:id, title:'Linden '+id, content:'Linden trip schedule for '+id+'.',
    occurred_at:day, date_source:start ? 'calendar:event_start' : 'calendar:all_day_start',
    date_reliable:true, text_source:'native', text_reliable:true,
    metadata:{ start:start || day, updated:'2026-12-01T00:00:00Z' },
  }));
  const response = await f.post('/api/admin/brain/ingest/batch', { docs }, headers);
  assert.deepEqual((await response.json()).results.map(r => r.status), docs.map(() => 'created'));
  f.env.VECTORIZE.query = async () => ({ matches: f.rows('SELECT chunk_uid AS id FROM chunks') });
  const found = await (await f.post('/api/rag/unified', { q:'Linden this month' }, headers)).json();
  assert.equal(found.time_window.time_zone, zone);
  assert.equal(found.results.length, 4);
  assert.ok(found.answer.includes('event inside requested period'));
  const inside = found.results.filter(r => r.question_time === 'inside requested period');
  assert.deepEqual(inside.map(r => r.source_id).sort(), ['first', 'inside']);
  assert.ok(found.results.every(r => r.record_observation.ts.startsWith('2026-12-01')));
});

test('a timed event uses the scheduled instant for period comparison only', () => {
  const row = { date_reliable:true, date_source:'calendar:event_start', ts:'2027-01-31T00:00:00.000Z',
    occurred_at:'2027-01-31T23:45:00-10:00' };
  const month = retrievalTimeWindow('this month', { now, timeZone:zone });
  assert.equal(reliableDocumentTime(row), Date.parse(row.ts));
  assert.equal(reliableDocumentTime(row, zone), Date.parse(row.occurred_at));
  assert.ok(reliableDocumentTime(row, zone) >= month.end);
  assert.equal(reliableDocumentTime({ ...row, date_reliable:false }, zone), null);
});

test('a malformed start stays unverified and true midnight mail stays an instant', () => {
  const row = { date_reliable:true, ts:'2027-02-01T00:00:00Z' };
  const month = retrievalTimeWindow('this month', { now, timeZone:zone });
  for (const occurred_at of ['2027-02-29T10:00:00Z', '2027-02-01T00:30:00', '2027-02-01']) {
    assert.equal(reliableDocumentTime({ ...row, date_source:'calendar:event_start', occurred_at }, zone), null);
  }
  assert.ok(reliableDocumentTime({ ...row, date_source:'gmail_internal' }, zone) < month.end);
  assert.equal(reliableDocumentTime({ ...row, date_source:'calendar:all_day_start' }, zone), month.end);
  assert.equal(reliableDocumentTime({ ...row, date_source:'custom_api:period' }, zone), month.end);
});
