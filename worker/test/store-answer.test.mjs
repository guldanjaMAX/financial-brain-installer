import assert from 'node:assert/strict';
import test from 'node:test';
import { storeFixture } from './helpers/store-fixture.mjs';

test('the six questions an owner with many stores asks are answered from the saved store figures', async t => {
  const fixture = await storeFixture(t);
  for (const [q, ...needs] of [
    ['what are all the stores you know about', /10 stores/, /Maple Hill - North Mall/, /Grove Park/, /Oak Ridge.*March 2026/],
    ['how did my stores do last week', /by month/i, /Cedar Point/, /December 2026/],
    ['which store sells the most', /Maple Hill - North Mall/, /\$3,100\.00/],
    ['compare october and november by store', /October 2026/, /November 2026/, /\$1,250\.25/, /\$1,500\.75/, /\+\$250\.50/],
    ["what is Maple Hill's labor percent", /labor/i, /\$1,500\.75/],
    ['which stores did not report', /Lake City/, /November 2026/],
  ]) {
    const body = await fixture.think(q);
    for (const need of needs) assert.match(body.answer, need, q);
  }
});

import { storeRows, storeConfig, pullStores } from './helpers/store-fixture.mjs';
import { moneyQuestionHandoff } from '../src/lib/money-handoff.js';

test('a store comparison uses cents across streams, ignores removed rows, and never guesses missing months', async t => {
  const rows = storeRows();
  const f = await storeFixture(t, { rows });
  const q = 'compare October and November by location';
  const pair = await Promise.all([f.think(q), f.think(q)]);
  assert.equal(pair[0].answer, pair[1].answer);
  assert.match(pair[0].answer, /Cedar Point.*October 2026.*missing/i);
  assert.doesNotMatch(pair[0].answer, /Cedar Point.*\$0\.00|confidence/i);
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:'])
    assert.ok(pair[0].answer.includes(label), label);
  assert.equal(pair[0].citations.length, 1);
  assert.equal(moneyQuestionHandoff('compare october and november sales by store'), null);
  assert.ok(moneyQuestionHandoff('how much did I spend at the store last week'));
  await pullStores(f, rows.filter(r => r.store !== 'Maple Hill'), '2026-12-22T13:22:00Z');
  const next = await f.think(q);
  assert.match(next.answer, /North Mall/);
  assert.doesNotMatch(next.answer, /1,250\.25/);
});

test('daily sales are never made up and filtered reads cannot get the full dashboard', async t => {
  const f = await storeFixture(t);
  const week = await f.think('how did my stores do last week');
  assert.match(week.answer, /December 14.*December 20/);
  assert.match(week.answer, /by month/);
  const scoped = await f.think('which store sells the most', {source:'gmail'});
  assert.ok(scoped.answer_contract);
  assert.doesNotMatch(scoped.answer, /North Mall|3,100\.00/);
  const unknown = await f.think("what is store Missing Plaza's labor percent");
  assert.match(unknown.answer, /could not match|no saved store/i);
  assert.doesNotMatch(unknown.answer, /1,500\.75/);
});

test('uncertain rows and unverified loads cannot turn into a confident sales ranking', async t => {
  const config = storeConfig();
  config.endpoints[0].documents[0].expected_values = { revenue_stream:['services','supplies'] };
  const rows = storeRows().filter(r => !(r.store==='Maple Hill' && r.period==='2026-11-01' && r.revenue_stream==='services'));
  const f = await storeFixture(t, {rows,config});
  const partial = await f.think('which store sells the most');
  assert.match(partial.answer, /Maple Hill.*incomplete/i);
  assert.doesNotMatch(partial.answer, /Maple Hill.*1,400\.75/);
  f.raw("UPDATE custom_api_jobs SET status='promoted' WHERE status='verified'");
  const before = f.seen.sql.length;
  const waiting = await f.think('which store sells the most');
  assert.ok(f.seen.sql.slice(before).some(sql=>sql.includes('custom_api_jobs')));
  assert.match(waiting.answer,/load|checked/i);
  assert.doesNotMatch(waiting.answer,/3,100/);
});

test('a connection without money permission never gets an unfiltered sales summary', async t => {
  const f = await storeFixture(t);
  const q = 'which store sells the most';
  const control = await f.think(q);
  assert.match(control.answer,/3,100\.00/);
  const start = f.seen.sql.length;
  const read = await f.post('/api/rag/think',{q},{'X-Admin-Key':'fixture-admin-key','X-Brain-Owner-Without-Money':'1'});
  assert.equal(read.status,200);
  const body = await read.json();
  assert.ok(body.answer_contract);
  assert.notEqual(body.answer_contract.kind,'stores');
  assert.ok(!f.seen.sql.slice(start).some(sql=>sql.includes('custom_api_row_chunks')));
});
