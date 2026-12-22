import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture} from './helpers/clean-money-fixture.mjs';
import {handleMoneyQuery} from '../src/lib/money-query.js';

const now = Date.parse('2026-12-21T20:00:00Z');
const body = {sql:"SELECT currency,SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-21' GROUP BY currency"};
const turn = () => new Promise(resolve => setImmediate(resolve));

function stall(t, delay, reject = false) {
  t.mock.timers.enable({apis:['Date','setTimeout'], now});
  const f = fixture(t);
  f.account('a');
  f.row('credit','a',4321,{day:'2026-12-20'});
  const prepare = f.env.DB.prepare;
  const seen = {calls:0, pending:0, overlaps:0};
  f.env.DB.prepare = sql => {
    const wrap = stmt => ({...stmt, bind:(...args)=>wrap(stmt.bind(...args)), all:async () => {
      if (seen.pending) seen.overlaps++;
      if (++seen.calls === 1) {
        seen.pending++;
        await new Promise(resolve=>setTimeout(resolve, delay));
        seen.pending--;
        if (reject) throw Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
      }
      return stmt.all();
    }});
    return wrap(prepare(sql));
  };
  const read = async (query = body) => {
    const response = await handleMoneyQuery(f.env, new Request('https://fixture.invalid/api/admin/brain/money-query',
      {method:'POST',body:JSON.stringify(query)}));
    assert.equal(response.status, 200);
    return response.json();
  };
  const tick = async ms => { t.mock.timers.tick(ms); await turn(); };
  return {read,seen,tick};
}

for (const delay of [10_000, 12_000, 14_000]) test('a slow read still returns the exact cents at '+delay, async t => {
  const {read,seen,tick} = stall(t, delay);
  const pending = read();
  await turn();
  assert.equal(seen.pending, 1);
  await tick(delay);
  assert.equal((await pending).rows?.[0].total_minor, 4321);
  assert.equal(seen.overlaps, 0);
});

test('two simultaneous requests read the same amount just once', async t => {
  const {read,seen,tick} = stall(t, 12_000);
  const first = read();
  await turn();
  assert.equal(seen.pending, 1);
  const second = read();
  await turn();
  assert.equal(seen.calls, 1);
  await tick(12_000);
  for (const answer of await Promise.all([first,second])) assert.equal(answer.rows?.[0].total_minor,4321);
  assert.equal(seen.overlaps,0);
  const calls = seen.calls;
  await read();
  assert.ok(seen.calls > calls, 'no reuse once the question has finished');
});

test('one late rejection recovers inside the same budget', async t => {
  const {read,seen,tick} = stall(t, 14_000, true);
  const pending = read();
  await turn();
  assert.equal(seen.pending, 1);
  await tick(14_000);
  await tick(100);
  assert.equal((await pending).rows?.[0].total_minor, 4321);
  assert.equal(seen.overlaps, 0);
});

test('at twenty seconds a stuck read names the gap and still protects the pending operation', async t => {
  const {read,seen,tick} = stall(t, 22_000);
  let answer;
  const pending = read().then(result=>{ answer = result; });
  await turn();
  assert.equal(seen.pending, 1);
  await tick(19_999);
  assert.equal(answer, undefined);
  await tick(1);
  await pending;
  assert.equal(answer.code,'MONEY_QUERY_TIMEOUT');
  const repeat = await read();
  assert.equal(repeat.code,'MONEY_QUERY_BUSY');
  assert.equal(seen.calls, 1);
  for (const result of [answer,repeat]) {
    assert.equal(result.rows,null);
    assert.equal(result.confidence.percent,0);
    assert.match(result.answer,/^.*bank records.*amount.*\nCoverage:.*\nMissing or counted twice:.*\nEstimates:.*\nHow to check:/i);
    assert.doesNotMatch(result.answer,/\bbusy\b|\$0|Confidence:/i);
  }
  await tick(2000);
  assert.equal((await read()).rows[0].total_minor,4321);
});
