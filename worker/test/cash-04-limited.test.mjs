import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { connectorScopedEnvironment } from '../src/lib/connector-read-boundary.js';

test('a moved account keeps its approved postings, only for an approved prior source', async t => {
  const f = book(t);
  if (f.db.limits) f.db.limits.exprDepth = 100;
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.row('ash', 299);
  f.run("UPDATE fin_transactions SET source_feed='bank-feed:ash'");
  f.run("UPDATE fin_accounts SET source_feed='bank-feed:oak' WHERE account_slug='ash'");
  const total = async sources => {
    const { env } = await connectorScopedEnvironment(f.env, { dataBoundary: { sources, categories:[null],
      accounts:[{ tenant_id:'primary', account_slug:'ash' }] } });
    const raw = (await queryMoney(env, { sql: "SELECT SUM(amount_minor) AS paid FROM fin_transactions" })).rows[0].paid;
    const monthly = await queryMoney(env, { sql: "SELECT SUM(amount_minor) AS paid FROM txn GROUP BY substr(posted_on,1,7)" });
    assert.equal(monthly.rows[0]?.paid ?? null, raw);
    return raw;
  };
  assert.equal(await total(['bank-feed:oak']), null);
  assert.equal(await total(['bank-feed:ash','bank-feed:oak']), 299);
});
