import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { createProductFixture } from './product-contract-fixture.mjs';
import { retrievalTimeWindow } from '../src/lib/query-intent.js';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';

const zone = 'America/Phoenix';
const now = Date.parse('2027-02-01T02:00:00Z');

async function mailbox(t) {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('offline'); });
  t.mock.method(Date, 'now', () => now);
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE:zone } });
  t.after(() => f.close());
  const headers = { 'X-Admin-Key': f.env.ADMIN_KEY };
  const at = new Date(now).toISOString();
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('notes','gmail','ready',?,?,?,86400)", at, at, at);
  const docs = [['early','2027-01-31T05:00:00Z'], ['late','2027-02-01T01:30:00Z']].map(([id, occurred_at]) => ({
    source_type:'notes', source_id:id, title:'Linden '+id, content:'Linden status '+id+'.',
    occurred_at, date_source:'gmail_internal', date_reliable:true, text_source:'native', text_reliable:true,
    metadata:{ evidence_lineage:{ version:1, kind:'source_record' } },
  }));
  const response = await f.post('/api/admin/brain/ingest/batch', { docs }, headers);
  assert.deepEqual((await response.json()).results.map(r => r.status), ['created','created']);
  f.env.VECTORIZE.query = async () => ({ matches:f.rows('SELECT chunk_uid AS id FROM chunks') });
  const read = async (body, path = 'unified') => (await f.post('/api/rag/' + path, body, headers)).json();
  return { read, unconfirm: () => f.raw("UPDATE sources SET last_complete_sweep_at=NULL WHERE name='notes'"), phone: async (query, name) => {
    const url = new URL('https://travel.invalid/mcp');
    const params = { name, arguments:name === 'search' ? { query } : { question:query } };
    const reply = await (await handleMcp(f.env, new Request(url, { method:'POST',
      body:JSON.stringify({ id:1, method:'tools/call', params }) }), url, {
      grant:{ profile:'librarian' }, search:body => read(body), think:body => read(body, 'think'),
    })).json();
    assert.ok(!reply.result.isError);
    const text = reply.result.content[0].text;
    return name === 'search' ? JSON.parse(text).answer : text;
  } };
}

for (const [period, id, day] of [['today','late','2027-01-31'], ['yesterday','early','2027-01-30']]) {
  test('phone search and reading date the ' + period + ' message in the Brain zone', async t => {
    const f = await mailbox(t);
    const q = 'Linden ' + period;
    const answer = await f.phone(q, 'search');
    assert.ok(answer.includes('Linden ' + id));
    assert.ok(answer.includes('As of ' + day + '; inside requested period'), 'wrong day or missing period in the reading');
    assert.doesNotMatch(answer, /As of 2027-02-01|Confidence:|\d+%/);
    const result = await f.read({ q }, 'think');
    assert.equal(result.results.length, 2);
    assert.equal(result.time_window.time_zone, zone);
    assert.deepEqual(result.results.filter(r => r.question_time === 'inside requested period').map(r => r.source_id), [id]);
    assert.equal(result.results.find(r => r.source_id === 'late').ts, '2027-02-01T01:30:00.000Z');
    assert.equal(answerResponseContractDiagnostic(result), null);
    const ask = await f.phone(q, 'ask');
    assert.ok(ask.includes('Linden ' + id));
    assert.doesNotMatch(ask, /2027-02-01|Confidence:|\d+%/);
  });
}

for (const [month, day, hours] of [['03','14',23], ['11','07',25]]) {
  test('New York ' + hours + '-hour day and the next morning agree', () => {
    const timeZone = 'America/New_York';
    const noon = Date.parse('2027-' + month + '-' + day + 'T16:00:00Z');
    const today = retrievalTimeWindow('today', { now:noon, timeZone });
    assert.ok(today);
    assert.equal(today.end - today.start, hours * 3600000);
    assert.deepEqual(retrievalTimeWindow('yesterday', { now:noon + 86400000, timeZone }), today);
  });
}

test('a caller range wins over relative wording and unconfirmed history remains visible', async t => {
  const f = await mailbox(t);
  const explicit = await f.read({ q:'Linden today', from:'2027-01-30T07:00:00Z', to:'2027-01-31T06:59:59Z' });
  assert.deepEqual(explicit.results.map(r => r.source_id), ['early']);
  assert.equal(explicit.time_window, undefined);
  f.unconfirm();
  const reading = await f.read({ q:'Linden today' }, 'think');
  assert.ok(reading.gaps.some(gap => gap.type === 'history_unproven'));
  assert.match(reading.answer, /coverage is being confirmed/);
  assert.match(reading.answer, /2027-01-31; inside requested period/);
  assert.equal(reading.results.length, 2);
});

test('a note about events before today does not claim a single day', () => {
  assert.ok(retrievalTimeWindow('today', { now, timeZone:zone }));
  for (const q of ['before today','yesterday versus today','since yesterday','until today']) {
    assert.equal(retrievalTimeWindow(q, { now, timeZone:zone }), null);
  }
});
