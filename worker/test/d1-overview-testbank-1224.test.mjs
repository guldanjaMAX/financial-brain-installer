import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { overviewMoney } from '../src/lib/money-overview.js';

// Until Plaid approves an owner for production, the Brain runs with Plaid's test
// environment. Its check nests deeper than the production one. D1 stops at 100
// and Node's SQLite at 1,000, so only workerd's own D1 can say that it runs.
const STAMP = '2025-12-31T18:00:00Z';
const settings = { BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: 'sandbox', BRAIN_TIMEZONE: 'America/Los_Angeles' };
const view = result => ({ status: result.status, limits: result.limitations.map(l => [l.scope, l.code]), months: result.months,
  accounts: result.accounts.map(({ account_slug, connected, last_sync, kind, provider_kind, history, row_count, gaps }) =>
    ({ account_slug, connected, last_sync, kind, provider_kind, history, row_count, gaps })) });

function seed(f) {
  Object.assign(f.env, settings);
  // A test bank, a real bank through SimpleFIN, the owner's own statements, a
  // removed bank, and a production Item that this environment must not count.
  for (const [slug, provider, status, environment] of [['test-bank', 'plaid', 'connected', 'sandbox'], ['simplefin-bank', 'simplefin', 'connected', 'production'],
    ['removed-bank', 'plaid', 'removed', 'sandbox'], ['production-bank', 'plaid', 'connected', 'production']]) {
    f.account(slug, 'live', slug === 'test-bank' ? 'card' : 'checking');
    f.connection(slug, provider, status, environment);
  }
  f.account('statements'); f.account('empty');
  for (const slug of ['test-bank', 'simplefin-bank', 'removed-bank', 'production-bank', 'statements']) {
    f.coverage(slug, '2025-10-01', '2025-12-30');
    for (let i = 0; i < 12; i++) {
      const day = `2025-${10 + i % 3}-${String(1 + i * 2).padStart(2, '0')}`;
      // Every fourth payment is saved twice on one day, and every third has no description.
      for (let copy = 0; copy < (i % 4 ? 1 : 2); copy++) f.row(`${slug}-${i}-${copy}`, slug, day, 1001 + i * 37, i % 2 ? 'inflow' : 'outflow',
        { description: i === 0 && slug === 'statements' ? 'Opening deposit' : i % 3 ? `Synthetic shop ${i}` : null });
    }
    if (slug !== 'statements') f.run('UPDATE fin_transactions SET source_feed=? WHERE account_slug=?', 'bank-feed:' + slug, slug);
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-12-30T18:00:00Z');
}

test('the money overview reads its accounts on workerd D1 while Plaid is still in its test environment', async t => {
  const f = overviewFixture(t);
  seed(f);
  const node = JSON.parse(JSON.stringify(view(await overviewMoney(f.env, { now: () => Date.parse(STAMP), timeoutMs: 60_000 }))));
  const run = nativeD1Fixture(t, f.db, `
    import { overviewMoney } from './worker/src/lib/money-overview.js';
    const view = ${view};
    export default { async test(_, env) {
      await seedDatabase(env);
      const result = await overviewMoney(env, { now: () => Date.parse('${STAMP}'), timeoutMs: 60_000 });
      console.log('DONE' + JSON.stringify(view(result)) + 'END');
    } };`, { STORAGE: 'd1', ...settings });
  assert.equal(run.status, 0, run.output.slice(-1500));
  const native = JSON.parse(/DONE(\{.*\})END/s.exec(run.output)[1]);
  assert.deepEqual(native.limits, []);
  assert.deepEqual(native, node);
  assert.deepEqual(native.accounts.map(a => [a.account_slug, a.connected]),
    [['empty', false], ['removed-bank', false], ['simplefin-bank', true], ['statements', false], ['test-bank', true]]);
  assert.ok(native.accounts.every(a => a.kind !== null && a.history), 'every account keeps its kind and history');
});
