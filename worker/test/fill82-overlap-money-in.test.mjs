// A bank file and the live link show the same deposits and refunds under other words. After "Yes" each counts once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { decideFeedReplacement } from '../src/lib/feed-replaces-import.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

const from = '2026-08-01', through = '2026-10-31';
function setup(t, entries) {
  const f = fixture(t);
  f.account('file', { mode: 'manual', mask: null }); f.account('live', { mask: null });
  entries.forEach(([slug, day, cents, memo], i) => {
    f.row(`p${i}`, slug, Math.abs(cents), { day, direction: cents < 0 ? 'outflow' : 'inflow', memo });
    if (slug === 'live') f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up' WHERE txn_uid=?", `p${i}`);
  });
  for (const slug of ['file', 'live']) f.coverage(slug, '2026-01-01', '2026-12-31');
  f.link('file', 'live');
  return f;
}
async function months(f) {
  const { rows } = await queryMoney(f.env, { from, through, sql: "SELECT substr(posted_on,1,7) AS month,direction,count(*) AS n,sum(amount_minor) AS cents FROM txn GROUP BY month,direction ORDER BY month,direction" },
    { now: () => Date.parse('2026-12-29T12:00:00Z') });
  const got = rows.map(r => [r.month, r.direction, r.n, r.cents]), read = new Map();
  for (const r of await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from, to: through })) {
    const key = `${r.posted_on.slice(0, 7)}|${r.direction}`, slot = read.get(key) ?? [0, 0]; read.set(key, [slot[0] + 1, slot[1] + r.amount_minor]);
  }
  assert.deepEqual([...read].sort(([a], [b]) => a.localeCompare(b)).map(([k, [n, cents]]) => [...k.split('|'), n, cents]), got, 'both readers agree');
  return got;
}
const yes = (f, undo = false) => decideFeedReplacement(f.env, { selector: 'live', undo });

test('after Yes a payroll, a refund and a purchase in both sources each count once', async t => {
  const f = setup(t, [['file', '2026-08-03', 250000, 'NORTHWIND PAYROLL PPD ID 1'], ['live', '2026-08-04', 250000, 'Northwind'],
    ['file', '2026-08-10', -4000, 'PAPERLEAF 0042 TEMPE AZ'], ['live', '2026-08-10', -4000, 'Paperleaf'],
    ['file', '2026-08-12', 4000, 'PAPERLEAF REFUND'], ['live', '2026-08-13', 4000, 'Paperleaf return'],
    ['file', '2026-07-31', 900, 'before the link']]);
  assert.deepEqual(await months(f), [['2026-08', 'inflow', 4, 508000], ['2026-08', 'outflow', 2, 8000]], 'before the choice both copies count');
  await yes(f);
  assert.deepEqual(await months(f), [['2026-08', 'inflow', 2, 254000], ['2026-08', 'outflow', 1, 4000]]);
  await yes(f, true);
  assert.deepEqual(await months(f), [['2026-08', 'inflow', 4, 508000], ['2026-08', 'outflow', 2, 8000]], 'undo brings both copies back');
});

test('a deposit that only one source has stays, and money in never pairs with money out', async t => {
  const f = setup(t, [['file', '2026-09-02', 7000, 'only in the file'], ['live', '2026-09-20', 8100, 'only live'],
    ['file', '2026-09-10', 5000, 'REFUND A'], ['live', '2026-09-11', -5000, 'purchase of the same size'],
    ['live', '2026-09-01', 100, 'first'], ['live', '2026-09-30', 100, 'last']]);
  await yes(f);
  assert.deepEqual(await months(f), [['2026-09', 'inflow', 5, 20300], ['2026-09', 'outflow', 1, 5000]]);
});

test('an account with deposits only can be answered too', async t => {
  const f = setup(t, [['file', '2026-08-05', 25000, 'ONLINE DEPOSIT 8'], ['live', '2026-08-05', 25000, 'Deposit']]);
  await yes(f);
  assert.deepEqual(await months(f), [['2026-08', 'inflow', 1, 25000]]);
});

test('two same-day payments and a later pair survive one bounded read per direction', async t => {
  const entries = [];
  for (const amount of [3125, -3125]) {
    for (const source of ['file', 'live']) {
      entries.push([source, '2026-09-03', amount, source + ' first'], [source, '2026-09-03', amount, source + ' second'],
        [source, source === 'file' ? '2026-09-04' : '2026-09-05', amount, source + ' third']);
    }
  }
  const f = setup(t, entries);
  await decideFeedReplacement(f.env, { selector: 'live', undo: false, now: '2026-10-31T12:00:00Z' });
  assert.deepEqual(await months(f), [['2026-09', 'inflow', 3, 9375], ['2026-09', 'outflow', 3, 9375]]);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fin_transactions').get().n, 12);
});
