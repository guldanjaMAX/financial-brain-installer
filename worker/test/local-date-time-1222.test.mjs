// A chat app often writes a time without saying where it applies, such as
// "2026-01-05T23:59:59". It means the owner's own clock, never an error.
// All records, names and amounts here are made up. No network, no real Brain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { book, TZ, NOW } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));

// The local server reads the computer's clock. Pin it, then put it back.
function inPhoenix(t) {
  const before = process.env.TZ;
  process.env.TZ = 'America/Phoenix';
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
}

async function records(t) {
  inPhoenix(t);
  t.mock.method(Date, 'now', () => Date.parse('2026-01-08T18:00:00Z'));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/Phoenix' } });
  t.after(() => f.close());
  const admin = { 'X-Admin-Key': f.env.ADMIN_KEY };
  const doc = (id, occurred_at, content) => ({ source_type: 'journal', source_id: id, title: `Harbor note ${id}`,
    content: `Harbor note. ${content}`, occurred_at, date_source: 'document', date_reliable: true,
    text_source: 'native', text_reliable: true, metadata: { category: 'journal' } });
  // 18:00 on January 4 in Phoenix is already January 5 in London time.
  const docs = [
    doc('evening-before', '2026-01-05T01:00:00Z', 'Written the evening before.'),
    doc('morning', '2026-01-05T16:00:00Z', 'Written at nine in the morning.'),
    doc('appointment', '2026-01-05', 'Dentist at two in the afternoon. Saved with a day only.'),
    doc('late', '2026-01-06T05:30:00Z', 'Written at half past ten at night.'),
    doc('next-day', '2026-01-06T18:00:00Z', 'Written the next morning.'),
  ];
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs }, admin);
  assert.deepEqual((await saved.json()).results.map(r => r.status), docs.map(() => 'created'));
  const sent = [];
  const { result: run } = harness({ PROFILE: 'owner-assistant', call: async (path, { body }) => {
    sent.push(body);
    const response = await f.post(path, body, admin);
    if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    return response.json();
  } }, 'runTool');
  const ids = reply => reply.results.map(row => row.source_id).sort();
  return { f, admin, run, sent, ids };
}

test('C5c: a day that ends at 23:59:59 with no zone is the owner\'s day, not an error', async t => {
  const { run, sent, ids } = await records(t);
  const plain = await run('brain_search', { q: 'harbor note', from: '2026-01-05', to: '2026-01-05' });
  const day = ids(plain);
  for (const id of ['morning', 'appointment', 'late']) assert.ok(day.includes(id), `${id} is part of that day`);
  assert.ok(!day.includes('next-day'));
  for (const [from, to] of [
    ['2026-01-05', '2026-01-05T23:59:59'],
    ['2026-01-05T00:00:00', '2026-01-05T23:59:59'],
    ['2026-01-05T00:00', '2026-01-05T23:59'],
    ['2026-01-05 00:00:00', '2026-01-05 23:59:59.999'],
    ['2026-01-05t00:00:00.000', '2026-01-05t23:59:59.999999'],
  ]) {
    const reply = await run('brain_search', { q: 'harbor note', from, to });
    assert.deepEqual(ids(reply), day, `${from} to ${to}`);
    assert.deepEqual([sent.at(-1).from, sent.at(-1).to], [sent[0].from, sent[0].to]);
  }
});

test('C5c: a time inside the day is the owner\'s clock, and appointments saved with a day only stay', async t => {
  const { run, sent, ids } = await records(t);
  // Noon to 11 pm in Phoenix is 19:00 to 06:00 in London time.
  const afternoon = await run('brain_search', { q: 'harbor note', from: '2026-01-05T12:00:00', to: '2026-01-05T23:00:00' });
  assert.deepEqual(ids(afternoon), ['appointment', 'late']);
  assert.ok(Date.parse(sent[0].from) <= Date.parse('2026-01-05T00:00:00Z'), 'the day-only appointment is inside the search');
  assert.equal(sent[0].to, '2026-01-06T06:00:00.999Z');
  const early = await run('brain_search', { q: 'harbor note', from: '2026-01-05T08:00', to: '2026-01-05T09:00' });
  assert.deepEqual(ids(early), ['appointment', 'morning']);
  // A bound that says where it applies keeps its exact meaning.
  await run('brain_search', { q: 'harbor note', from: '2026-01-05T12:00:00-07:00', to: '2026-01-06T06:00:00Z' });
  assert.deepEqual([sent.at(-1).from, sent.at(-1).to], ['2026-01-05T12:00:00-07:00', '2026-01-06T06:00:00Z']);
});

test('C5c: records outside the asked hours are named, never reported as nothing recorded', async t => {
  const { f, run, ids } = await records(t);
  f.raw("DELETE FROM chunks WHERE doc_uid='journal:appointment'");
  f.raw("DELETE FROM documents WHERE doc_uid='journal:appointment'");
  const reply = await run('brain_search', { q: 'harbor note', from: '2026-01-05T03:00:00', to: '2026-01-05T04:00:00' });
  assert.deepEqual(ids(reply), []);
  assert.match(reply.note, /The Brain found \d records? for this search/);
  assert.match(reply.note, /hours you asked for/i);
  assert.doesNotMatch(reply.note, /offset/);
});

test('C5c: an impossible or unclear date is refused as before, never guessed', async t => {
  const { run } = await records(t);
  for (const to of ['2026-02-30T10:00:00', '2026-01-05T25:00:00', '01/05/2026', 'tomorrow'])
    await assert.rejects(run('brain_search', { q: 'harbor note', to }), /invalid_date_filter.*"to"/, to);
});

test('C5c: the Worker itself reads a time without a zone as the owner\'s time', async t => {
  const { f, admin } = await records(t);
  const search = async body => {
    const response = await f.post('/api/rag/unified', { q: 'harbor note', limit: 50, ...body }, admin);
    return { status: response.status, body: await response.json() };
  };
  const day = await search({ from: '2026-01-05T00:00:00', to: '2026-01-05T23:59:59' });
  assert.equal(day.status, 200, JSON.stringify(day.body));
  const ids = day.body.results.map(row => row.source_id);
  for (const id of ['morning', 'appointment', 'late']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('next-day'));
  assert.equal((await search({ to: '2026-02-30T10:00:00' })).status, 400);
  assert.equal((await search({ from: '2026-01-06T10:00:00', to: '2026-01-05T10:00:00' })).status, 400);
});

test('C5c: clock changes, half-hour zones and unknown zones', async () => {
  const { localBound, askedDay } = await import('../src/lib/local-date-time.js');
  const at = (value, edge, zone) => localBound(value, edge, zone);
  // A time that the clocks show twice covers both; one that they skip still gives a moment.
  assert.equal(at('2026-11-01T01:30:00', 'from', 'America/New_York'), '2026-11-01T00:00:00.000Z');
  assert.equal(at('2026-11-01T01:30:00', 'to', 'America/New_York'), '2026-11-01T06:30:00.999Z');
  assert.equal(at('2026-03-08T02:30:00', 'to', 'America/New_York'), '2026-03-08T07:30:00.999Z');
  assert.equal(at('2026-06-10T09:15', 'to', 'America/New_York'), '2026-06-10T13:15:59.999Z');
  assert.equal(at('2026-01-05T09:00:00', 'from', 'Asia/Kolkata'), '2026-01-05T00:00:00.000Z');
  assert.equal(at('2026-01-05T04:00:00', 'from', 'Asia/Kolkata'), '2026-01-04T22:30:00.000Z');
  // East of London the day-only record sits later than the local morning.
  assert.equal(at('2026-01-05T09:00:00', 'to', 'Australia/Sydney'), '2026-01-05T00:00:00.000Z');
  for (const zone of [undefined, null, '', 'Not/AZone'])
    assert.equal(at('2026-01-05T09:00:00', 'to', zone), '2026-01-05T09:00:00.999Z');
  for (const value of ['2026-01-05', '2026-01-05T09:00:00Z', '2026-01-05T09:00:00-07:00', '2026-02-30T09:00:00', 'soon', '', null, undefined, 7, {}])
    assert.equal(at(value, 'from', 'America/Phoenix'), value);
  assert.equal(askedDay('2026-01-05T23:59:59', 'to'), '2026-01-05');
  assert.equal(askedDay('2026-01-05T23:59:59', 'from'), '2026-01-05T23:59:59');
  assert.equal(askedDay('2026-01-05T00:00:00', 'to'), '2026-01-05T00:00:00');
  assert.equal(askedDay('2026-02-30T23:59:59', 'to'), '2026-02-30T23:59:59');
});

test('C5c: money questions accept a day that came with a time, on the computer and on the phone', async t => {
  const f = book(t);
  t.mock.method(Date, 'now', () => NOW);
  f.env.ADMIN_KEY = 'synthetic-only-key';
  f.env.SESSION_SIGNING_KEY = 'synthetic-session-key-0123456789';
  f.account('shop', { mask: '4321' });
  f.coverage('shop');
  f.row('shop', 120000, { day: '2026-10-01', direction: 'inflow', memo: 'Synthetic sale' });
  f.row('shop', 5000, { day: '2026-10-31', memo: 'Synthetic supplies' });
  f.row('shop', 999900, { day: '2026-11-01', direction: 'inflow', memo: 'Synthetic later sale' });
  const sql = "SELECT currency,SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) AS in_minor FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31' GROUP BY currency";
  const plain = await queryMoney(f.env, { sql, period_from: '2026-10-01', period_to: '2026-10-31', time_zone: TZ }, { now: () => NOW });
  assert.equal(plain.rows[0].in_minor, 120000);
  for (const [period_from, period_to] of [
    ['2026-10-01T00:00:00', '2026-10-31T23:59:59'],
    ['2026-10-01 00:00', '2026-10-31 23:59'],
    // The same two days, written with a zone: the owner's day, not London's.
    ['2026-10-01T00:00:00-07:00', '2026-11-01T06:59:59Z'],
  ]) {
    const reply = await queryMoney(f.env, { sql, period_from, period_to, time_zone: TZ }, { now: () => NOW });
    assert.deepEqual(reply.rows.map(row => ({ ...row })), plain.rows.map(row => ({ ...row })), `${period_from} to ${period_to}`);
    assert.deepEqual([reply.period?.from, reply.period?.to], [plain.period?.from, plain.period?.to]);
  }
  const summary = await queryMoney(f.env, { preset: 'summary', measure: 'deposits', period_from: '2026-10-01T00:00:00', period_to: '2026-10-31T23:59:59' }, { now: () => NOW });
  assert.deepEqual(summary.period, { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(summary.rows[0].cents, 120000);
  const args = { sql, period_from: '2026-10-01T00:00:00', period_to: '2026-10-31T23:59:59' };
  for (const [where, ask] of SURFACES) assert.equal((await ask(f.env, 'brain_money_query', args)).payload.rows[0].in_minor, 120000, where);
});
