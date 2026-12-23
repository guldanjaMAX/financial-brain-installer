import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { claimSimpleFinAccess, assignSimpleFinAccountEntity, promoteSimpleFinWindows, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { simpleFinTransactionInventory } from '../src/lib/simplefin-reconciliation.js';

// D1 refuses a text above 2,000,000 bytes: https://developers.cloudflare.com/d1/platform/limits/
const at = day => `${day}T12:00:00.000Z`, epoch = day => Date.parse(at(day)) / 1000;

async function fixture(t) {
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: ['v2.', 'A'.repeat(43)].join('') } });
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('ambient network forbidden'));
  seedOwnedEntity(f, 'owner-business', 'Owner business');
  const access = new URL('https://bridge.invalid/access');
  access.username = 'fixture-user'; access.password = 'fixture-value';
  await claimSimpleFinAccess(f.env, { requestId: 'big-claim-request-0001', now: at('2026-11-04'),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  const book = [{ id: 'first', day: '2026-11-03', amount: '-1.00' }];
  const fetchImpl = async request => {
    const url = new URL(request.url), start = Number(url.searchParams.get('start-date')), end = Number(url.searchParams.get('end-date'));
    return Response.json({ errlist: [], accounts: [{ id: 'busy-card', name: 'Checking 1234', currency: 'USD', balance: '10.00',
      'balance-date': epoch('2026-11-05'), transactions: book.filter(x => epoch(x.day) >= start && epoch(x.day) < end)
        .map(x => ({ id: x.id, posted: epoch(x.day), ...(x.transacted_at && { transacted_at: x.transacted_at }), amount: x.amount, description: 'Fixture purchase' })) }] });
  };
  const day = now => { f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(now));
    return runSimpleFinMaintenance(f.env, { fetchImpl, now: at(now), daily: true, maxRequestsPerItem: 1 }); };
  await runSimpleFinMaintenance(f.env, { fetchImpl, now: at('2026-11-04'), maxRequestsPerItem: 1 });
  await assignSimpleFinAccountEntity(f.env, { request_id: 'big-assign-request-0001', entity_slug: 'owner-business',
    account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: at('2026-11-04') });
  return { f, book, day };
}

// Exercise the same D1 ceiling on Node versions without SQLite's limits API.
function limitInventory(f, count) {
  if (f.sqlite.limits) f.sqlite.limits.length = 2_000_000;
  const prepare = f.env.DB.prepare;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.startsWith("SELECT json_group_array(json_object('id',t.id,'txn_uid'")) return statement;
    const bind = statement.bind;
    statement.bind = (...args) => {
      const bound = bind(...args);
      const first = bound.first;
      bound.first = async () => {
        const result = await first();
        if (Buffer.byteLength(Object.values(result)[0]) > 2_000_000) throw Error('string or blob too big');
        return result;
      };
      return bound;
    };
    return statement;
  };
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions').n, count + 1);
}

/** The same account after a busy year: copies of its first payment under other references and older dates. */
function fill(f, count) {
  const own = { txn_uid: "t.txn_uid||':'||n.i", external_id: "t.external_id||'-'||n.i", locator: "t.locator||'-'||n.i",
    source_ref: "t.source_ref||'-'||n.i", posted_on: "date('2026-07-01','-'||(n.i%200)||' days')" };
  const columns = f.rows('PRAGMA table_info(fin_transactions)').map(c => c.name).filter(name => name !== 'id');
  f.raw(`INSERT INTO fin_transactions (${columns.join(',')})
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count})
    SELECT ${columns.map(name => own[name] ?? 't.' + name).join(',')} FROM fin_transactions t, n WHERE t.id=(SELECT MIN(id) FROM fin_transactions)`);
}

for (const count of [50, 6000]) test(`the daily bank read saves today's payment in an account with ${count} older payments`, async t => {
  const { f, book, day } = await fixture(t);
  fill(f, count);
  limitInventory(f, count);
  book.push({ id: 'today', day: '2026-11-05', amount: '-12.34' });
  const result = await day('2026-11-05');
  assert.equal(result.items[0].ok, true, result.items[0].code);
  assert.equal(f.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE amount_minor=1234 AND posted_on='2026-11-05' AND removed_at IS NULL").n, 1);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL').n, count + 2, 'no older payment is lost or doubled');
});

test('a payment that the bank moves to another day stays one payment', async t => {
  const { f, book, day } = await fixture(t);
  book.push({ id: 'moved', day: '2026-11-04', amount: '-55.00' });
  await day('2026-11-05');
  book.at(-1).day = '2026-11-06';
  await day('2026-11-06');
  assert.deepEqual(f.rows('SELECT posted_on FROM fin_transactions WHERE amount_minor=5500 AND removed_at IS NULL AND superseded_by_id IS NULL').map(r => r.posted_on), ['2026-11-06']);
});

test('a payment that comes back under a new reference is still offered for review', async t => {
  const { f, book, day } = await fixture(t);
  book.push({ id: 'old-reference', transacted_at: epoch('2026-11-04'), day: '2026-11-05', amount: '-77.00' });
  await day('2026-11-05');
  book.at(-1).id = 'new-reference';
  await day('2026-11-06');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM simplefin_transaction_lineage WHERE revoked_at IS NULL').n, 1);
});

test('a changed reference without an occurrence time stays out for review', async t => {
  const { f, book, day } = await fixture(t);
  book.push({ id: 'old-reference', day: '2026-11-05', amount: '-77.00' });
  await day('2026-11-05');
  book.at(-1).id = 'new-reference';
  await day('2026-11-06');
  assert.equal(f.first("SELECT COUNT(*) AS n FROM fin_exceptions WHERE exception_uid GLOB 'bank-reference:*' AND resolved_at IS NULL").n, 1);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE amount_minor=7700').n, 1);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM simplefin_transaction_lineage WHERE revoked_at IS NULL').n, 0);
});

test('a reference that the bank uses again for a later payment gives a second payment', async t => {
  const { f, book, day } = await fixture(t);
  await day('2026-11-05');
  book.length = 0; book.push({ id: 'first', day: '2026-11-07', amount: '-1.00' });
  await day('2026-11-08');
  assert.deepEqual(f.rows('SELECT posted_on FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL ORDER BY posted_on').map(r => r.posted_on), ['2026-11-03', '2026-11-07']);
});

test('a save that an older version left unfinished is finished, and reviews of older periods stay valid', async t => {
  const { f, book, day } = await fixture(t);
  fill(f, 50);
  const { account_ref } = f.first('SELECT account_ref FROM simplefin_account_assignments');
  const review = (from, to) => f.raw(`INSERT INTO simplefin_coverage_reviews (tenant_id,account_ref,covered_from,covered_to,identity_json,transactions_json,plan_hash,reviewed_at)
    SELECT tenant_id,account_ref,?,?,'{}','[]','fixture',? FROM simplefin_account_assignments`, from, to, at('2026-11-04'));
  review('2026-02-01', '2026-06-30'); review('2026-11-01', '2026-11-30');
  book.push({ id: 'today', day: '2026-11-05', amount: '-12.34' });
  // The save stops after its record is written and before the payment is in.
  f.raw("CREATE TRIGGER stopped BEFORE INSERT ON fin_transactions WHEN NEW.amount_minor=1234 BEGIN SELECT RAISE(ABORT,'stopped'); END");
  await day('2026-11-05');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE amount_minor=1234').n, 0);
  f.raw('DROP TRIGGER stopped');
  // The older version wrote the whole account into that record.
  const own = f.first('SELECT tenant_id,account_slug,source_feed FROM fin_transactions LIMIT 1');
  const whole = await simpleFinTransactionInventory(f.env, { tenantId: own.tenant_id, accountSlug: own.account_slug, sourceFeed: own.source_feed });
  assert.equal(whole.rows.length, 51);
  f.raw("UPDATE simplefin_promotion_intents SET before_json=? WHERE account_ref=? AND window_end>='2026-11-05'", whole.json, account_ref);
  await promoteSimpleFinWindows(f.env, { now: at('2026-11-05') });
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE amount_minor=1234 AND removed_at IS NULL').n, 1);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL').n, 52);
  assert.deepEqual(f.rows('SELECT covered_from,revoked_at IS NULL AS valid FROM simplefin_coverage_reviews ORDER BY covered_from').map(r => [r.covered_from, r.valid]),
    [['2026-02-01', 1], ['2026-11-01', 0]], 'only the review of the month that got a new payment ends');
});

/** Daily reads with the bank's balance. A payment is listed only from its `seen` day on, and only when its own day is asked for. */
async function lateBank(t) {
  const { f } = await fixture(t), days = [];
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const pull = async (day, balance) => {
    const today = `2026-12-${String(day).padStart(2, '0')}`;
    const report = await runSimpleFinMaintenance(f.env, { now: at(today), daily: true, scheduled: true, fetchImpl: async request => {
      const url = new URL(request.url), start = Number(url.searchParams.get('start-date')), end = Number(url.searchParams.get('end-date'));
      return Response.json({ errlist: [], accounts: [{ id: 'busy-card', name: 'Checking 1234', currency: 'USD', balance: balance.toFixed(2), 'balance-date': epoch(today),
        transactions: days.filter(x => day >= x.seen && epoch(x.day) >= start && epoch(x.day) < end).map(x => ({ id: x.id, posted: epoch(x.day), amount: x.amount, description: 'Fixture purchase' })) }] });
    } });
    assert.equal(report.items[0].ok, true, report.items[0].code);
    return f.first('SELECT state,gap_minor FROM bank_balance_checks');
  };
  return { f, days, pull };
}
for (const count of [50, 6000]) test(`a payment that the bank lists a week late is saved in an account with ${count} older payments`, async t => {
  const { f, days, pull } = await lateBank(t);
  await pull(1, 100); await pull(2, 100); await pull(3, 100);
  fill(f, count);
  limitInventory(f, count);
  days.push({ id: 'late', day: '2026-12-04', seen: 10, amount: '-12.34' });
  for (const day of [4, 5, 6, 7, 8, 9]) assert.equal((await pull(day, 87.66)).gap_minor, -1234, 'the difference is shown while the payment is missing');
  assert.equal((await pull(10, 87.66)).state, 'match');
  assert.deepEqual(f.rows('SELECT posted_on FROM fin_transactions WHERE amount_minor=1234 AND removed_at IS NULL').map(r => r.posted_on), ['2026-12-04']);
});
test('a late payment under the reference of an older saved payment is left to the owner', async t => {
  const { f, days, pull } = await lateBank(t);
  await pull(1, 100); await pull(2, 100); await pull(3, 100);
  fill(f, 50);
  days.push({ id: f.first("SELECT external_id FROM fin_transactions WHERE posted_on<'2026-07-01' ORDER BY id LIMIT 1").external_id, day: '2026-12-04', seen: 10, amount: '-12.34' });
  for (const day of [4, 5, 6, 7, 8, 9, 10]) assert.equal((await pull(day, 87.66)).gap_minor, -1234);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE amount_minor=1234').n, 0);
});
