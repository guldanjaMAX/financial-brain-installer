import test from 'node:test';
import assert from 'node:assert/strict';
import { bank, at } from './helpers/simplefin-morning-fixture.mjs';

const first = '2026-09-01', last = '2026-09-05';
async function backfill(t, issue) {
  const { f, good, watch } = await bank(t);
  f.raw('UPDATE simplefin_connections SET backfill_start=?,backfill_next=?,backfill_end=?', first, first, last);
  const now = at('09:01:17');
  const answer = when => async request => {
    const data = await good(when)(request).json();
    const start = new URL(request.url).searchParams.get('start-date');
    if (+start === Date.parse(first) / 1000) data.accounts[0].transactions.push({
      id:'september', posted:Date.parse('2026-09-03T12:00Z') / 1000, amount:'-13.99', description:'Synthetic cake'
    });
    if (when === now) data.errlist.push(issue);
    return Response.json(data);
  };
  await watch(now, now, answer);
  return { f, next:f.first('SELECT backfill_next FROM simplefin_connections').backfill_next,
    retry:() => watch(now+86400000, now+86400000, answer) };
}

test('one named bank waiting for sign-in lets the other save history, keeping the warning until retry', async t => {
  const { f, next, retry } = await backfill(t, { code:'login-required', conn_id:'other-bank', msg:'Please sign in again' });
  const rows = () => f.rows("SELECT amount_minor FROM fin_transactions WHERE posted_on='2026-09-03'").map(r => r.amount_minor);
  assert.deepEqual(rows(), [1399]);
  assert.equal(next, '2026-09-06');
  const warning = () => f.first('SELECT errlist_json FROM simplefin_sync_windows WHERE window_start=?', first).errlist_json;
  assert.notEqual(warning(), '[]');
  assert.equal(f.first('SELECT last_pull_partial FROM simplefin_connections').last_pull_partial, 1);
  await retry();
  assert.equal(warning(), '[]');
  assert.deepEqual(rows(), [1399]);
});
test('an unnamed problem or the only answering account in error cannot advance history', async t => {
  for (const issue of [{ msg:'Incomplete listing' }, { msg:'Please sign in again', account_id:'main' }]) {
    assert.equal((await backfill(t, issue)).next, first);
  }
});
