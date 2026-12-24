import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
test('a past removal affects that day and the whole closing month without rolling back to an older balance', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.snapshot('oak','2026-09-30',10000);
  f.snapshot('ash','2026-09-30',2000);
  for (const group of ['as_of_date', 'substr(as_of_date,1,7)']) {
    const result = await f.q(`SELECT ${group},SUM(current_minor) AS cash FROM
      (SELECT *,ROW_NUMBER() OVER (PARTITION BY account_slug,${group} ORDER BY as_of_date DESC) AS rn
       FROM fin_balance_snapshots) WHERE rn=1 GROUP BY 1 ORDER BY 1`);
    assert.deepEqual(result.rows.map(x => x.cash), group==='as_of_date' ? [12000,14000,13000] : [12000,13000]);
  }
});
