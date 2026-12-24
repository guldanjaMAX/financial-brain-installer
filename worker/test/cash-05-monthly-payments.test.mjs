import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
test('grouping payments by month does not convert current cash to a history read', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.row('ash', 299);
  const result = await f.q(`SELECT (SELECT SUM(current_minor) FROM
    (SELECT *,ROW_NUMBER() OVER (PARTITION BY account_slug ORDER BY as_of_date DESC) AS rn
      FROM fin_balance_snapshots) WHERE rn=1) AS cash, SUM(amount_minor) AS paid
    FROM txn GROUP BY substr(posted_on,1,7)`);
  assert.deepEqual([result.rows[0].cash,result.rows[0].paid], [13000,299]);
});
