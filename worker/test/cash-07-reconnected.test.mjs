import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { NOW } from './helpers/balances-high-fixture.mjs';

test('a later reconnection must not fill in the gap after a removal', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,connected_at)
    SELECT 'new',access_ciphertext,access_iv,environment,'2026-11-07T16:00:00Z' FROM bank_feed_items WHERE item_ref='oak'`);
  f.run("UPDATE fin_accounts SET source_feed='bank-feed:new' WHERE account_slug='ash'");
  f.snapshot('ash','2026-11-10',5000,{sourceFeed:'bank-feed:new'});
  const read = async period_to => (await queryMoney(f.env, { preset:'balances', period_to }, { now:()=>NOW })).cash[0].total_minor;
  assert.equal(await read('2026-10-30'), 14000);
  assert.equal(await read('2026-10-31'), 13000);
  assert.equal(await read('2026-11-14'), 18000);
});
