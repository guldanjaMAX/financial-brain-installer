// Equal daily payments around the first day of a live link: none may go missing and none may move to another month.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { decideFeedReplacement } from '../src/lib/feed-replaces-import.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

const add = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
async function count(t, { fileFrom, fileTo, liveFrom, liveTo, skip = () => false, shift = 0 }) {
  const f = fixture(t); let i = 0;
  f.account('file', { mode: 'manual', mask: null }); f.account('live', { mask: null });
  for (const [slug, first, last] of [['file', fileFrom, fileTo], ['live', liveFrom, liveTo]]) for (let day = first; day <= last; day = add(day, 1)) {
    if (skip(day, slug)) continue;
    f.row(`p${i}`, slug, 290, { day: slug === 'live' ? add(day, shift) : day, direction: 'outflow', memo: slug === 'live' ? 'Transit' : 'TRANSIT FARE' });
    if (slug === 'live') f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up' WHERE txn_uid=?", `p${i}`);
    i++;
  }
  for (const slug of ['file', 'live']) f.coverage(slug, '2026-01-01', '2026-12-31');
  f.link('file', 'live'); await decideFeedReplacement(f.env, { selector: 'live', undo: false });
  const { rows } = await queryMoney(f.env, { from: '2026-08-01', through: '2026-12-31', sql: 'SELECT substr(posted_on,1,7) AS month,count(*) AS n FROM txn GROUP BY month ORDER BY month' },
    { now: () => Date.parse('2026-12-29T12:00:00Z') });
  const read = {}; for (const r of await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from: '2026-08-01', to: '2026-12-31' })) read[r.posted_on.slice(0, 7)] = (read[r.posted_on.slice(0, 7)] ?? 0) + 1;
  const got = Object.fromEntries(rows.map(r => [r.month, r.n])); assert.deepEqual(read, got, 'both readers agree');
  return got;
}

test('a daily fare that goes on after the file ends loses no payment before the link began', async t => {
  assert.deepEqual(await count(t, { fileFrom: '2026-08-20', fileTo: '2026-09-30', liveFrom: '2026-09-01', liveTo: '2026-10-20' }),
    { '2026-08': 12, '2026-09': 30, '2026-10': 20 });
});
test('a daily fare that stops inside the overlap stays in its own month', async t => {
  assert.deepEqual(await count(t, { fileFrom: '2026-08-20', fileTo: '2026-09-12', liveFrom: '2026-09-01', liveTo: '2026-09-12' }),
    { '2026-08': 12, '2026-09': 12 });
});
test('a fare that the live link missed stays counted on its own day', async t => {
  assert.deepEqual(await count(t, { fileFrom: '2026-09-01', fileTo: '2026-10-05', liveFrom: '2026-09-01', liveTo: '2026-10-20', skip: (day, slug) => slug === 'live' && day === '2026-09-29' }),
    { '2026-09': 30, '2026-10': 20 });
});
test('working-day fares that the live link dates one day later still count once', async t => {
  const weekend = day => [0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay());
  const got = await count(t, { fileFrom: '2026-09-07', fileTo: '2026-10-16', liveFrom: '2026-09-07', liveTo: '2026-10-16', skip: weekend, shift: 1 });
  assert.equal(got['2026-09'] + got['2026-10'], 30);
});
