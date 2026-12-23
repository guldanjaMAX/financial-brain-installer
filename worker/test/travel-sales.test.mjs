import test from 'node:test';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';

async function sales(t, zone, instant, omit = '', verify = false, finish = instant, route = 'think') {
  let clock = Date.parse(instant);
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('offline'); });
  const f = await createProductFixture({ env:{ BRAIN_TIMEZONE:zone } });
  t.after(() => f.close());
  const headers = { 'X-Admin-Key': f.env.ADMIN_KEY };
  const fetched = instant.slice(0, 10);
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('stores','upload','ready','2026-12-01')");
  if (verify) f.raw("UPDATE sources SET last_ingest_at=?,last_complete_sweep_at=?,expected_refresh_seconds=86400 WHERE name='stores'", instant, instant);
  const rows = [['2026-12-01','$90.00'], ['2027-01-01','$430.00'], ['2027-02-01','$500.00']]
    .filter(([day]) => day !== omit).map(([day, value]) => '| '+day+' | '+value+' | 12 | 30 |').join(' ');
  const docs = ['South','North'].map(store => ({
    source_type:'stores', source_id:'sales-'+store, title:store+' sales by month',
    date_source:'custom_api:fetched_date', occurred_at:fetched, date_reliable:true,
    text_source:'native', text_reliable:true, metadata:{ evidence_lineage:{ version:1, kind:'source_record' } },
    content:store+' monthly sales history through '+fetched+'. | period | net_sales | transactions | units | | --- | --- | --- | --- | '+rows,
  }));
  const response = await f.post('/api/admin/brain/ingest/batch', { docs }, headers);
  assert.deepEqual((await response.json()).results.map(r => r.status), ['created','created']);
  f.env.VECTORIZE.query = async () => {
    clock = Date.parse(finish);
    return { matches:f.rows('SELECT chunk_uid AS id FROM chunks') };
  };
  const q = 'Compare net sales this month vs last month by store.';
  const result = await (await f.post('/api/rag/'+route, { q }, headers)).json();
  assert.equal(clock, Date.parse(finish));
  assert.equal(result.results.length, 2);
  assert.equal(result.time_window.time_zone, zone);
  if (route === 'unified') return result.time_window;
  assert.equal(result.citations.length, 2);
  assert.match(result.answer, /Coverage:[\s\S]*Missing or counted twice:[\s\S]*Estimates:[\s\S]*How to check:/);
  assert.doesNotMatch(result.answer, /Confidence:|\d+%/);
  if (verify) {
    assert.equal(answerResponseContractDiagnostic(result), null);
    const altered = result.answer.replace('$430.00', '$999.99');
    assert.notEqual(altered, result.answer);
    assert.ok(answerResponseContractDiagnostic({ ...result, answer:altered }));
    assert.ok(answerResponseContractDiagnostic({ ...result, time_window:{ ...result.time_window, time_zone:'UTC' } }));
  }
  return result.answer.split('\n\n')[0];
}

for (const [zone, at, expected] of [
  ['America/Phoenix', '2027-02-01T02:00:00Z', '2026-12-01 $90.00, 2027-01-01 $430.00'],
  ['Asia/Tokyo', '2027-01-31T23:00:00Z', '2027-01-01 $430.00, 2027-02-01 $500.00'],
  ['UTC', '2027-02-01T02:00:00Z', '2027-01-01 $430.00, 2027-02-01 $500.00'],
]) {
  test('monthly store comparison in ' + zone + ' selects the two owner months', async t => {
    const lead = await sales(t, zone, at);
    assert.match(lead, /This month is partial/);
    for (const store of ['South', 'North']) assert.ok(lead.includes(store+' '+expected), lead);
  });
}

test('a missing owner month cannot silently substitute the adjacent UTC month', async t => {
  const lead = await sales(t, 'America/Phoenix', '2027-02-01T02:00:00Z', '2026-12-01');
  assert.doesNotMatch(lead, /2027-02-01 \$500/);
  assert.ok(lead.length > 0);
  assert.match(lead, /2026-12 missing, 2027-01-01 \$430/);
});

for (const missing of ['', '2026-12-01']) {
  test('the comparison is verifiable with ' + (missing ? 'a missing row' : 'both months'), async t => {
    const lead = await sales(t, 'America/Phoenix', '2027-02-01T02:00:00Z', missing, true);
    assert.match(lead, /South .*2027-01-01 \$430/);
    assert.doesNotMatch(lead, /2027-02-01 \$500/);
  });
}

test('midnight during retrieval does not switch the requested months', async t => {
  const lead = await sales(t, 'America/Phoenix', '2027-02-01T06:59:59Z', '', false, '2027-02-01T07:00:01Z');
  assert.match(lead, /2026-12-01 \$90.00, 2027-01-01 \$430/);
});

test('search keeps the same owner months when retrieval crosses local midnight', async t => {
  const start = '2027-02-01T06:59:59Z';
  const search = end => sales(t, 'America/Phoenix', start, '', false, end, 'unified');
  const initial = await search(start);
  assert.equal(initial.from, '2026-12-01T07:00:00.000Z');
  assert.deepEqual(await search('2027-02-01T07:00:01Z'), initial);
});
