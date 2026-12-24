import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import { cashSql } from './helpers/balances-high-fixture.mjs';

test('an explicit sum warns about a linked copy even if the old file used a different bank name', async t => {
  const f = book(t);
  f.run("UPDATE fin_entities SET relationship='owned'");
  f.account('ash');
  f.connection('ash');
  f.account('file',{institution:'Former name'});
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-10-31T19:00:00Z'");
  f.snapshot('ash','2026-10-31',3900,{provenance:'owner_stated',recordedAt:'2026-10-31T21:00:00Z'});
  f.snapshot('file','2026-10-31',3400,{provenance:'extracted'});
  const pair = ['file','ash'].map(s => accountLinkIdentity(f.db.prepare('SELECT * FROM fin_accounts WHERE account_slug=?').get(s)));
  f.run(`INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
    VALUES ('primary','file','ash',?,?,?)`, JSON.stringify(pair), 'a'.repeat(64), '2026-10-30T12:00:00Z');
  const result = await f.q(cashSql('2026-10-31'));
  assert.equal(result.rows[0].cash_minor,7300);
  assert.match(result.confidence.reasons.join(' '), /linked as one account.*count the same money twice/);
});
