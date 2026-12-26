import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
test('before removal and through removal use different owner days', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  const read = async where => (await f.q(`SELECT SUM(current_minor) AS cents FROM
    (SELECT *,ROW_NUMBER() OVER (PARTITION BY account_slug ORDER BY as_of_date DESC) AS rn
      FROM fin_balance_snapshots WHERE ${where}) WHERE rn=1`)).rows[0].cents;
  assert.equal(await read("as_of_date<='2026-10-31'"), 13000);
  for (const where of ["as_of_date<'2026-10-31'","as_of_date<date('2026-10-31')","'2026-10-31'>as_of_date"])
    assert.equal(await read(where), 14000);
});
