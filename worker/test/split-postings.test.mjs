import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { queryMoney } from '../src/lib/money-query.js';

for (const missing of ['account', 'list', 'neither']) test('first read keeps returned postings when older part lacks ' + missing, async t => {
  const now = '2026-12-22T12:00:00.000Z';
  const epoch = Date.parse(now) / 1000;
  const f = await createProductFixture({env: {BANK_FEED_PROVIDER:'simplefin', BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.' + randomBytes(32).toString('base64url')}});
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  seedOwnedEntity(f, 'shop', 'Shop');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex');
  access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId:'split-postings-claim-001', now,
    setupToken:btoa('https://bridge.invalid/claim'), fetchImpl:async () => new Response(access.href) });
  let calls = 0;
  const fetchImpl = async req => {
    calls++;
    const recent = Number(new URL(req.url).searchParams.get('end-date')) > epoch;
    const account = {id:'checking',name:'Checking',currency:'USD',balance:'80.00','balance-date':epoch};
    if (recent) account.transactions = [{id:'fee', posted:epoch-86400, amount:'-20.00',description:'Postage'}];
    else if (missing === 'neither') account.transactions = [];
    return Response.json({accounts: !recent && missing === 'account' ? [] : [account]});
  };
  const result = await runSimpleFinMaintenance(f.env,{now,fetchImpl});
  assert.equal(result.items[0].ok,true);
  assert.equal(calls,2);
  const {account_ref} = f.first('SELECT account_ref FROM simplefin_account_assignments');
  await assignSimpleFinAccountEntity(f.env,{request_id:'split-postings-assign-001',account_ref,entity_slug:'shop'},{now});
  assert.equal(f.first('SELECT complete FROM simplefin_account_windows').complete,Number(missing === 'neither'));
  const answer = await queryMoney(f.env,{sql:'SELECT SUM(amount_minor) AS total FROM txn',from:'2026-12-01',through:'2026-12-22'},
    {now:() => Date.parse(now)});
  assert.equal(answer.rows[0].total,2000);
});
