import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinFeedStatus } from '../src/lib/simplefin-bank-feed.js';

import { bankWords } from '../src/lib/bank-words.js';
import { ask, phone } from './owner-status-fixture.mjs';

const time = n => Date.UTC(2026, 10, 1 + n, 16);
const iso = n => new Date(time(n)).toISOString();
const cents = n => n % 2 ? 2500 : 900 + n;

async function link(t, count, history, stale, evening = false) {
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BRAIN_TIMEZONE: 'America/Phoenix', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  seedOwnedEntity(f, 'business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/access');
  access.username = access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'outage-claim-0001', now: iso(0),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  if (!history) f.raw("UPDATE simplefin_connections SET backfill_start='2026-08-01',backfill_next='2026-08-01',backfill_end='2026-08-04'");
  const day = async (n, missing = [], issue = null, historyAnswers = false) => {
    const calls = [], payments = Array.from({ length: n + 1 }, (_, i) => ({ id: 'payment-' + i,
      posted: time(i) / 1000 - 600, amount: (-cents(i) / 100).toFixed(2), description: 'Synthetic purchase' }));
    if (evening && n >= 3) payments.push({ id: 'evening', posted: time(2) / 1000 + 3600, amount: '-1.37', description: 'Later purchase' });
    const report = await runSimpleFinMaintenance(f.env, { now: iso(n), daily: true, scheduled: true, fetchImpl: async request => {
      const q = new URL(request.url).searchParams, start = Number(q.get('start-date')), end = Number(q.get('end-date'));
      calls.push({ start, end });
      const accounts = Array.from({ length: count }, (_, i) => ({
        id: 'account-' + i, conn_id: 'bank-' + i % 3, name: 'Checking ' + i, currency: 'USD',
        balance: ((100000 + payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0)) / 100).toFixed(2),
        'balance-date': time(n) / 1000 - (stale ? 7200 : 0),
        transactions: payments.filter(p => p.posted >= start && p.posted < end),
      })).filter(a => !missing.includes(a.conn_id) || (historyAnswers && end < time(n) / 1000 && a.conn_id === 'bank-1'));
      return Response.json({ accounts, connections: [0, 1, 2].map(i => ({ conn_id: 'bank-' + i, name: 'Example Bank ' + i })),
        errlist: issue ? [{ conn_id: 'bank-0', code: issue }] : [] });
    } });
    assert.equal(report.items[0]?.ok, true, report.items[0]?.code);
    assert.ok(calls.length > 0 && calls.length <= 24);
    assert.ok(calls.every(c => c.end > c.start && c.end - c.start <= 45 * 86400));
    return calls;
  };
  await day(0);
  const accounts = f.rows('SELECT account_ref FROM simplefin_account_assignments');
  assert.equal(accounts.length, count);
  for (const [i, a] of accounts.entries()) await assignSimpleFinAccountEntity(f.env, {
    request_id: 'outage-assign-000' + i, account_ref: a.account_ref, entity_slug: 'business',
  }, { now: iso(0) });
  await day(1);
  return { f, day };
}

for (const [days, count, history, stale, silent] of [
  [3, 14, true, false, false], [7, 2, false, true, false], [30, 2, true, true, false], [5, 2, false, false, true],
]) test('the first good morning restores every payment once after ' + days + ' missed days on ' + count + ' accounts', async t => {
  const { f, day } = await link(t, count, history, stale);
  assert.equal(Boolean(f.first('SELECT backfill_next<=backfill_end AS loading FROM simplefin_connections').loading), history);
  for (let n = 2; n < days + 2; n++) await day(n, ['bank-0'], silent ? null : 'con.auth');
  const saved = () => f.rows(`SELECT posted_on,amount_minor,count(*) AS n FROM fin_transactions
    WHERE removed_at IS NULL AND superseded_by_id IS NULL AND pending=0 GROUP BY posted_on,amount_minor ORDER BY posted_on`)
    .map(row => [row.posted_on, row.amount_minor, row.n]);
  assert.ok(saved().at(-1)[2] < count);
  const expected = n => Array.from({ length: n + 1 }, (_, i) => [iso(i).slice(0, 10), cents(i), count]);
  const calls = await day(days + 2);
  assert.deepEqual(saved(), expected(days + 2));
  // The usual days first, then a second request for the missed days, the same morning.
  assert.ok(calls[0].end - calls[0].start === 3 * 86400 && calls[0].end > time(days + 2) / 1000);
  assert.ok(calls[1].start <= time(2) / 1000 - 600 && calls[1].end === calls[0].start);
  await day(days + 3);
  assert.deepEqual(saved(), expected(days + 3));
});

for (const history of [false, true]) test('only a current answer from every other saved bank permits reassurance, history ' + history, async t => {
  const { f, day } = await link(t, 3, history, false);
  const line = async n => {
    const [row] = (await simpleFinFeedStatus(f.env, { now: iso(n) })).connections;
    assert.deepEqual(row.silent_banks, [{ bank: 'Example Bank 0', sign_in: true }]);
    assert.match(row.provider_issues[0].text, /Example Bank 0/);
    return bankWords(row, { now: time(n), timeZone: 'America/Phoenix', provider: 'simplefin' }).line2;
  };
  await day(2, ['bank-0'], 'con.auth');
  assert.match(await line(2), /Example Bank 0 asks.*The other banks on this link answered/);
  await day(3, ['bank-0', 'bank-1'], 'con.auth', history);
  const shown = await line(3);
  assert.match(shown, /Example Bank 0 asks you to sign in/);
  assert.doesNotMatch(shown, /other banks on this link/);
  t.mock.method(Date, 'now', () => time(3));
  assert.match((await ask(f, 'is all my bank stuff up to date')).answer, /sign in to Example Bank 0 again/);
  const call = await phone(f)('tools/call', { name: 'brain_status', arguments: { about: 'status', name: 'bank' } });
  assert.match(call.content[0].text, /Example Bank 0 needs you to sign in again/);
});

test('the ordinary healthy read stays short, but a missed evening is inside the recovery overlap', async t => {
  const { f, day } = await link(t, 2, false, true, true);
  const healthy = await day(2);
  assert.equal(healthy.length, 1);
  assert.equal(healthy[0].end - healthy[0].start, 3 * 86400);
  await day(3, ['bank-0']);
  await day(4, ['bank-0']);
  const recovery = await day(5);
  assert.ok(recovery[1].start <= time(2) / 1000 && recovery[1].end === recovery[0].start);
  assert.equal(f.first('SELECT requests_today FROM simplefin_connections').requests_today, recovery.length);
  assert.equal(f.first('SELECT count(*) AS n FROM fin_transactions WHERE amount_minor=137 AND removed_at IS NULL').n, 2);
});

test('a silent outage longer than one provider window leaves no hole behind the latest day', async t => {
  const { f, day } = await link(t, 2, false, true, true);
  // One bank remains healthy while the other disappears without a warning.
  for (let n = 2; n <= 48; n++) await day(n, ['bank-0']);
  const recovery = await day(49);
  assert.ok(recovery.some(c => c.end > time(49) / 1000));
  const daily = () => f.rows('SELECT posted_on,count(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL GROUP BY posted_on ORDER BY posted_on').map(r => r.n);
  // Two requests cover the hole. Nothing has to wait for a second morning.
  assert.deepEqual(daily(), Array.from({ length: 50 }, (_, i) => i === 2 ? 4 : 2));
  await day(50);
  assert.deepEqual(daily(), Array.from({ length: 51 }, (_, i) => i === 2 ? 4 : 2));
});
