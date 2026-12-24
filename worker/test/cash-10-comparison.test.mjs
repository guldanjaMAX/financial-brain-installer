import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
test('each ranked comparison operand uses its own cutoff even with no new reading', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.snapshot('oak','2026-11-14',15000);
  const at = date => `SELECT SUM(current_minor) FROM
    (SELECT *,ROW_NUMBER() OVER (PARTITION BY account_slug ORDER BY as_of_date DESC) AS rn
      FROM fin_balance_snapshots WHERE as_of_date<='${date}') WHERE rn=1`;
  const result = await f.q(`SELECT (${at('2026-10-30')}) AS prior, (${at('2026-11-14')}) AS latest`);
  assert.deepEqual([result.rows[0].prior,result.rows[0].latest],[14000,15000]);
  const one = date => `coalesce((SELECT current_minor FROM fin_balance_snapshots WHERE account_slug='ash'
    AND as_of_date<='${date}' ORDER BY as_of_date DESC LIMIT 1),0)`;
  const pair = await f.q(`SELECT ${one('2026-10-30')} AS prior, ${one('2026-11-14')} AS latest`);
  assert.deepEqual([pair.rows[0].prior,pair.rows[0].latest],[3000,0]);
});
