import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { ledgerCashPosition } from '../src/lib/fin-d1.js';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { queryMoney } from '../src/lib/money-query.js';
import { NOW } from './helpers/balances-high-fixture.mjs';

test('only one independent balance from an approved pair survives into Home and the cash check', async t => {
  const f = book(t);
  f.run("UPDATE fin_entities SET relationship='owned'");
  f.account('ash');
  f.connection('ash');
  f.account('file');
  f.run("UPDATE bank_feed_items SET status='removed',removed_at='2026-10-31T19:00:00Z'");
  f.snapshot('ash','2026-10-31',3900,{provenance:'owner_stated',recordedAt:'2026-10-31T21:00:00Z'});
  f.snapshot('file','2026-10-31',3400,{provenance:'extracted'});
  const pair = ['file','ash'].map(s => accountLinkIdentity(f.db.prepare('SELECT * FROM fin_accounts WHERE account_slug=?').get(s)));
  f.run(`INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
    VALUES ('primary','file','ash',?,?,?)`, JSON.stringify(pair), 'a'.repeat(64), '2026-10-30T12:00:00Z');
  let figure;
  const check = await answerSelfcheck(f.env,{now:()=>NOW,question:10,query:async (...args) => {
    const result = await queryMoney(...args);
    figure = result.rows[0].figure;
    return result;
  }});
  assert.deepEqual([(await ledgerCashPosition(f.env)).total_minor,figure,check.money[0].pass],[3900,3900,true]);
});
