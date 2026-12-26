import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { moneyOverlapGroups } from '../src/lib/money-query-overlap.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

// Every account, payment and amount in this file is made up.
const NOW = Date.parse('2026-12-23T19:00:00Z');
const NOVEMBER = { from: '2026-11-01', through: '2026-11-30' };
const spentSql = 'SELECT currency,SUM(expense_minor) AS cents FROM txn GROUP BY currency';
let number = 0;
function bank(f, account, days, cents, extras = {}) {
  for (const day of days) {
    const uid = 'made-up-' + ++number;
    f.row(uid, account, cents, { day, direction: 'outflow', payee: 'Sample Rent', memo: 'SAMPLE RENT', ...extras });
    f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up-bank',source_provider='simplefin',external_id=? WHERE txn_uid=?", extras.number ?? uid, uid);
  }
}
function book(t) {
  const f = fixture(t);
  f.account('checking', { mask: '4321' });
  f.coverage('checking', '2026-01-01', '2026-12-22');
  return f;
}
const ask = (f, extra = NOVEMBER) => queryMoney(f.env, { sql: spentSql, ...extra }, { now: () => NOW });
// Every way an answer can call a payment a possible repeat.
const doubted = result => JSON.stringify(result).match(/\$[\d,.]+ may be counted twice|\$[\d,.]+ may repeat postings|Possible duplicate or overlapping imports/g) ?? [];

test('one month read by itself: a bill of every month is not called a possible repeat', async t => {
  const f = book(t);
  bank(f, 'checking', ['2026-08-03', '2026-09-01', '2026-10-01', '2026-11-02', '2026-12-01'], 198000);
  const result = await ask(f);
  assert.equal(result.rows[0].cents, 198000);
  assert.deepEqual(doubted(result), []);
  // The bill of the running month has only earlier ones to show its beat.
  const december = await ask(f, { from: '2026-12-01', through: '2026-12-23' });
  assert.equal(december.rows[0].cents, 198000);
  assert.deepEqual(doubted(december), []);
});

test('the earlier bills are evidence only: no figure, date or row count takes them in', async t => {
  const f = book(t);
  bank(f, 'checking', ['2026-09-01', '2026-10-01', '2026-11-02', '2026-12-01'], 198000);
  bank(f, 'checking', ['2026-11-10'], 5000, { payee: 'Sample Shop', memo: 'SAMPLE SHOP' });
  const sql = 'SELECT posted_on,amount_minor FROM txn ORDER BY posted_on';
  const result = await queryMoney(f.env, { sql, ...NOVEMBER }, { now: () => NOW });
  const plain = await queryMoney(f.env, { sql }, { now: () => NOW });
  assert.deepEqual(result.rows.filter(r => r.posted_on.startsWith('2026-11')).map(r => [r.posted_on, r.amount_minor]), [['2026-11-02', 198000], ['2026-11-10', 5000]]);
  assert.ok(result.rows.every(r => r.posted_on >= '2026-10-26' && r.posted_on <= '2026-12-06'), 'nothing from outside the days that were read');
  assert.equal(plain.rows.length, 5);
});

for (const [what, build, amount] of [
  ['a second payment three days later', f => { bank(f, 'checking', ['2026-09-01', '2026-10-01', '2026-11-02', '2026-11-05', '2026-12-01'], 198000); }, '$1,980.00'],
  ['two equal payments a month apart and no third one', f => { bank(f, 'checking', ['2026-11-02', '2026-12-01'], 198000); }, '$1,980.00'],
  ['a third one with another amount', f => { bank(f, 'checking', ['2026-11-02', '2026-12-01'], 198000); bank(f, 'checking', ['2026-10-01', '2026-09-01'], 198100); }, '$1,980.00'],
  ['a third one to somebody else', f => { bank(f, 'checking', ['2026-11-02', '2026-12-01'], 198000); bank(f, 'checking', ['2026-10-01', '2026-09-01'], 198000, { payee: 'Sample Garage' }); }, '$1,980.00'],
  ['a third one from another account', f => { f.account('savings', { mask: '8765' }); bank(f, 'checking', ['2026-11-02', '2026-12-01'], 198000); bank(f, 'savings', ['2026-10-01', '2026-09-01'], 198000); }, '$1,980.00'],
  ['a third one the bank took back', f => { bank(f, 'checking', ['2026-10-01', '2026-11-02', '2026-12-01'], 198000); f.run("UPDATE fin_transactions SET removed_at='2026-10-03T00:00:00Z',removal_reason='provider_removed' WHERE posted_on='2026-10-01'"); }, '$1,980.00'],
  ['a third one that is still pending', f => { bank(f, 'checking', ['2026-10-01', '2026-11-02', '2026-12-01'], 198000); f.run("UPDATE fin_transactions SET pending=1 WHERE posted_on='2026-10-01'"); }, '$1,980.00'],
  ['a third one without a number of its own', f => { bank(f, 'checking', ['2026-10-01', '2026-11-02', '2026-12-01'], 198000); f.run("UPDATE fin_transactions SET external_id=NULL WHERE posted_on='2026-10-01'"); }, '$1,980.00'],
]) test(`one month read by itself: a payment that can be a repeat is still named: ${what}`, async t => {
  const f = book(t);
  build(f);
  const said = doubted(await ask(f));
  assert.ok(said.length, 'named');
  assert.ok(said.some(text => text.startsWith(amount)), said.join(' / '));
});

test('the extra look is made only when a month holds such a pair', async t => {
  const f = book(t);
  bank(f, 'checking', ['2026-10-01', '2026-11-02'], 198000);
  bank(f, 'checking', ['2026-11-10'], 5000, { payee: 'Sample Shop', memo: 'SAMPLE SHOP' });
  f.calls.length = 0;
  await ask(f);
  const without = f.calls.length;
  bank(f, 'checking', ['2026-12-01'], 198000);
  f.calls.length = 0;
  assert.deepEqual(doubted(await ask(f)), []);
  assert.equal(f.calls.length, without + 1);
});

// The rule itself, on rows as the bank sends them.
const paid = (days, extras = {}) => days.map(day => ({ id: ++number, tenant_id: 'primary', account_slug: 'solo', account_identity: 'solo', account: '4321', posted_on: day,
  amount_minor: 112000, direction: 'outflow', currency: 'USD', payee: 'Sample School', description: 'SAMPLE SCHOOL', provenance: 'feed', source_provider: 'simplefin',
  source_feed: 'made-up-bank', external_id: 'number-' + number, ...extras }));
const named = rows => moneyOverlapGroups(rows).map(group => group.map(r => r.posted_on));

test('pay on the 15th and the 28th, moved by weekends, keeps its beat', () => {
  assert.deepEqual(named(paid(['2026-06-15', '2026-06-29', '2026-07-15', '2026-07-28', '2026-08-17', '2026-08-28', '2026-09-15', '2026-09-28'])), []);
  // A copy some days after its original is still named, once.
  assert.deepEqual(named(paid(['2026-07-15', '2026-07-28', '2026-07-31', '2026-08-17', '2026-08-28'])), [['2026-07-28', '2026-07-31']]);
});

test('a monthly bill paid twice: only the second payment is in doubt, not the bill of the next month', () => {
  assert.deepEqual(named(paid(['2026-09-03', '2026-10-05', '2026-11-03', '2026-11-05', '2026-12-03'])), [['2026-11-03', '2026-11-05']]);
  assert.deepEqual(named(paid(['2026-08-03', '2026-09-03', '2026-09-08', '2026-10-05', '2026-11-03'])), [['2026-09-03', '2026-09-08']]);
  // Without a third month there is still no beat.
  assert.deepEqual(named(paid(['2026-11-03', '2026-11-05', '2026-12-03'])), [['2026-11-03', '2026-11-05', '2026-12-03']]);
});

test('another date with the same bank id cannot prove two separate payments', () => {
  const series = paid(['2026-10-01', '2026-11-02', '2026-12-01']);
  const pair = series.slice(1);
  assert.equal(moneyOverlapGroups(pair).length, 1);
  assert.equal(moneyOverlapGroups(pair, null, series).length, 0);
  for (const repeated of pair) {
    const earlier = { ...series[0], external_id: repeated.external_id };
    const groups = moneyOverlapGroups(pair, null, [earlier, ...pair]);
    assert.deepEqual(groups.map(group => group.map(r => r.id)), [pair.map(r => r.id)]);
  }
});

test('the extra scan cannot clear a duplicate warning with a reused payment id', async t => {
  const f = book(t);
  bank(f, 'checking', ['2026-10-01', '2026-11-02'], 198000, { number: 'repeat' });
  bank(f, 'checking', ['2026-12-01'], 198000);
  const result = await ask(f);
  assert.equal(result.rows[0].cents, 198000);
  assert.ok(doubted(result).length > 0, 'the adjacent month must have separate bank evidence');
});

test('a capped history cannot prove three independent bank ids', async t => {
  const f = book(t);
  bank(f, 'checking', ['2026-10-01', '2026-11-02', '2026-12-01'], 198000);
  // The optional read sees these same-amount rows too. A later record could reuse an id.
  f.db.exec(`WITH RECURSIVE more(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM more WHERE i < 5000)
    INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,
      provenance,basis_state,recorded_at,source_feed,source_provider,external_id)
    SELECT 'extra'||i,'checking','2026-10-04',198000,'outflow','USD','other','other','feed','confirmed',
      '2026-10-06T00:00:00Z','made-up-bank','simplefin','other'||i FROM more`);
  f.calls.length = 0;
  const result = await ask(f);
  assert.equal(result.rows[0].cents, 198000);
  assert.ok(f.calls.some(sql => sql.includes('t.posted_on NOT BETWEEN')), 'adjacent history was queried');
  assert.ok(doubted(result).length, 'incomplete history leaves the warning in place');
});
