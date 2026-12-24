import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
test('joining payment history to accounts beside cash retains the other bank', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.row('oak', 501);
  f.row('ash', 299);
  const r = await f.q(`SELECT (SELECT SUM(current_minor) FROM fin_balance_snapshots
    WHERE as_of_date='2026-10-31') AS cash, SUM(t.amount_minor) AS paid
    FROM txn t JOIN fin_accounts a USING (tenant_id,account_slug) WHERE t.direction='outflow'`);
  assert.deepEqual([r.rows[0].cash, r.rows[0].paid], [13000,800]);
});
