import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW, TZ } from './helpers/balances-high-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { connectorScopedEnvironment } from '../src/lib/connector-read-boundary.js';

// Cloudflare refuses a statement longer than 100,000 characters.
test('a limited connection with many accounts keeps its payments and cash under the statement limit', async t => {
  const f = book(t), slugs = Array.from({ length: 24 }, (_, i) => `${i}-business-checking`);
  slugs.forEach((slug, i) => {
    f.account(slug, { mask: String(1000 + i) }); f.connection(slug); f.coverage(slug);
    f.snapshot(slug, '2026-10-31', 100); f.row(slug, 10, { category: 'supplies' });
  });
  f.account('other', { mask: '9999' }); f.connection('other'); f.coverage('other');
  f.snapshot('other', '2026-10-31', 5000); f.row('other', 700, { category: 'supplies' });
  let longest = 0;
  const DB = { ...f.env.DB, prepare: sql => { longest = Math.max(longest, sql.length); return f.env.DB.prepare(sql); } };
  const { env } = await connectorScopedEnvironment({ ...f.env, DB }, { dataBoundary: { categories: [null, 'supplies'],
    sources: slugs.map(slug => `bank-feed:${slug}`), accounts: slugs.map(account_slug => ({ tenant_id: 'primary', account_slug })) } });
  const result = await queryMoney(env, { time_zone: TZ, sql:
    "SELECT (SELECT SUM(current_minor) FROM fin_balance_snapshots WHERE as_of_date='2026-10-31') AS cash,(SELECT COUNT(*) FROM fin_accounts) AS accounts,(SELECT COUNT(*) FROM txn) AS payments" }, { now: () => NOW });
  assert.equal(result.rows[0].cash, 2400);
  assert.equal(result.rows[0].accounts, 24);
  assert.ok(longest < 100_000, `longest statement ${longest}`);
});
