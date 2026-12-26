import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { ledgerCashPosition } from '../src/lib/fin-d1.js';

test('the exact legacy assignment still identifies a disconnected deposit', async t => {
  const f = book(t);
  for (const slug of ['oak','ash']) {
    f.account(slug, { mask: slug === 'oak' ? '1111' : '2222' });
    f.connection(slug);
    f.coverage(slug);
    f.snapshot(slug, '2026-10-30', slug === 'oak' ? 11000 : 3000);
    f.snapshot(slug, '2026-10-31', slug === 'oak' ? 13000 : 4200);
  }
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-11-01T04:00:00Z' WHERE item_ref='ash'");
  f.run(`UPDATE fin_accounts SET provenance='owner_stated',source_feed=NULL,
    external_ref=(SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='ash') WHERE account_slug='ash'`);
  const sql = "SELECT SUM(current_minor) AS cents FROM fin_balance_snapshots WHERE as_of_date='2026-10-31'";
  assert.equal((await f.q(sql)).rows[0].cents, 13000);
  assert.equal((await ledgerCashPosition(f.env)).total_minor, 13000);
  f.run("UPDATE fin_accounts SET external_ref=NULL WHERE account_slug='ash'");
  assert.equal((await f.q(sql)).rows[0].cents, 17200);
});
