// One SimpleFIN link, several banks. An account can leave the link for good. That may not widen the usual
// read of the others, because a wide read holds back a payment that has the same amount every month.
// An account that comes back still gets the days it missed, each payment once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';

const time = n => Date.UTC(2026, 9, 1 + n, 16);
const iso = n => new Date(time(n)).toISOString();
const between = (n, spans = []) => spans.some(([from, to]) => n >= from && n < to);

/** Every bank has one account, a purchase a day, and the payments of its own `repeat`. */
async function ledger(t, days, banks, notRead = []) {
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BRAIN_TIMEZONE: 'America/Phoenix', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  seedOwnedEntity(f, 'business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/access');
  access.username = access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'left-account-claim-0001', now: iso(0),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-08-01',backfill_next='2026-08-01',backfill_end='2026-08-04'");
  const books = banks.map(({ repeat = [] }, x) => [
    ...Array.from({ length: days + 1 }, (_, i) => ({ id: `shop-${x}-${i}`, posted: time(i) / 1000 - 600,
      amount: (-(9 + 100 * x + i / 100)).toFixed(2), description: 'Shop ' + i })),
    ...repeat.flatMap(({ from, every, amount }, k) => Array.from({ length: Math.floor((days - from) / every) + 1 }, (_, j) => ({
      id: `repeat-${x}-${k}-${j}`, posted: time(from + j * every) / 1000 - 300, amount, description: 'Repeated' }))),
  ]);
  const calls = [];
  for (let n = 0; n <= days; n++) {
    if (between(n, notRead)) continue;
    const report = await runSimpleFinMaintenance(f.env, { now: iso(n), daily: true, scheduled: true, fetchImpl: async request => {
      const q = new URL(request.url).searchParams, start = Number(q.get('start-date')), end = Number(q.get('end-date'));
      calls.push({ n, days: (end - start) / 86400, today: end > time(n) / 1000 });
      const accounts = [], errlist = [];
      for (const [x, bank] of banks.entries()) {
        const again = n >= bank.addedAgain ? '-again' : '', conn_id = `bank-${x}${again}`;
        if (between(n, bank.away)) { if (bank.asks) errlist.push({ conn_id, code: 'con.auth' }); continue; }
        const known = books[x].filter(p => p.posted <= time(n) / 1000);
        accounts.push({ id: `account-${x}${again}`, conn_id, name: 'Checking ' + x, currency: 'USD', 'balance-date': time(n) / 1000,
          balance: ((1e7 + known.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0)) / 100).toFixed(2),
          transactions: known.filter(p => p.posted >= start && p.posted < end && p.posted > time(n - (bank.lists ?? 90)) / 1000)
            .map(p => n >= bank.newIds ? { ...p, id: 'new-' + p.id } : p) });
      }
      return Response.json({ accounts, errlist, connections: banks.map((_, x) => ({ conn_id: 'bank-' + x, name: 'Example Bank ' + x })) });
    } });
    assert.equal(report.items[0]?.ok, true, report.items[0]?.code);
    for (const a of f.rows('SELECT account_ref FROM simplefin_account_assignments WHERE entity_slug IS NULL'))
      await assignSimpleFinAccountEntity(f.env, { request_id: 'left-account-assign-' + a.account_ref.slice(-8), account_ref: a.account_ref, entity_slug: 'business' }, { now: iso(n) });
  }
  const saved = x => f.rows(`SELECT t.posted_on,t.raw_amount_minor FROM fin_transactions t JOIN fin_accounts a
      ON a.tenant_id=t.tenant_id AND a.account_slug=t.account_slug AND a.superseded_by_id IS NULL
      WHERE a.label='Checking ${x}' AND t.removed_at IS NULL AND t.superseded_by_id IS NULL ORDER BY 1,2`).map(r => [r.posted_on, r.raw_amount_minor]);
  const real = x => books[x].map(p => [new Date(p.posted * 1000).toISOString().slice(0, 10), Math.round(Number(p.amount) * 100)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]);
  return { f, calls, saved, real,
    widest: Math.max(...calls.filter(c => c.today && c.n > 0).map(c => c.days)),
    questions: f.first("SELECT count(*) AS n FROM fin_exceptions WHERE resolved_at IS NULL AND kind='possible_duplicate'").n };
}

const rent = { from: 3, every: 30, amount: '-2000.00' }, fortnight = { from: 3, every: 14, amount: '-640.00' };

for (const [lists, repeat] of [[28, rent], [14, fortnight]])
  test(`every equal payment is saved after another bank left for good, with a list of ${lists} days`, async t => {
    const book = await ledger(t, 66, [{ lists, repeat: [repeat] }, { away: [[20, 999]] }]);
    assert.deepEqual(book.saved(0), book.real(0));
    assert.equal(book.widest, 3);
    assert.equal(book.questions, 0);
  });

test('a bank that changed its payment ids keeps every payment and asks about two days only, after another bank left for good', async t => {
  const book = await ledger(t, 66, [{ repeat: [rent], newIds: 40 }, { away: [[20, 999]] }]);
  assert.deepEqual(book.saved(0), book.real(0));
  assert.equal(book.questions, 2);
});

test('a bank that waits for its owner for good does not hold back the rent of another, and a third gets its missed days', async t => {
  const book = await ledger(t, 66, [{ lists: 28, repeat: [rent] }, { away: [[20, 999]], asks: true }, { away: [[50, 56]], repeat: [fortnight] }]);
  assert.deepEqual(book.saved(0), book.real(0));
  assert.deepEqual(book.saved(2), book.real(2));
  assert.equal(book.widest, 3);
});

test('a bank added again counts only the days of the change twice, with another account closed long ago', async t => {
  const book = await ledger(t, 50, [{ away: [[5, 999]] }, { addedAgain: 45, newIds: 45 }]);
  assert.equal(book.saved(1).length - book.real(1).length, 2);
});

for (const newIds of [undefined, 47]) test(`a bank back after 32 days has every weekly payment and a matching balance that morning, new ids ${Boolean(newIds)}`, async t => {
  const book = await ledger(t, 47, [{}, { away: [[15, 47]], newIds, repeat: [{ from: 0, every: 7, amount: '-50.00' }] }]);
  assert.deepEqual(book.saved(1), book.real(1));
  assert.deepEqual(book.f.rows('SELECT state,unresolved_gap FROM bank_balance_checks').map(r => [r.state, r.unresolved_gap]), [['match', 0], ['match', 0]]);
  assert.equal(book.widest, 3);
});

test('an account that came back once and then left does not take the turn of another', async t => {
  const book = await ledger(t, 40, [{}, { away: [[8, 12], [13, 999]] }, { away: [[20, 26]] }]);
  assert.deepEqual(book.saved(2), book.real(2));
  assert.ok(book.calls.filter(c => c.n > 27).every(c => c.today));
});

test('a bank added again gets no days from before it was added, when others miss older days too', async t => {
  const book = await ledger(t, 60, [{}, { away: [[10, 40]] }, { addedAgain: 27, newIds: 27 }, { away: [[30, 40]], asks: true }]);
  assert.deepEqual([0, 1, 3].map(x => book.saved(x)), [0, 1, 3].map(book.real));
  // Only the two days before the change, which the usual read of that day lists again.
  assert.equal(book.saved(2).length - book.real(2).length, 2);
});

test('a bank first listed after a pause of the whole link still gets the days of the pause', async t => {
  const book = await ledger(t, 48, [{}, { away: [[18, 23]], asks: true }, { away: [[0, 39]] }], [[25, 39]]);
  assert.deepEqual([0, 1].map(x => book.saved(x)), [0, 1].map(book.real));
  const pause = rows => rows.filter(([day]) => day >= '2026-10-26');
  assert.deepEqual(pause(book.saved(2)), pause(book.real(2)));
});
