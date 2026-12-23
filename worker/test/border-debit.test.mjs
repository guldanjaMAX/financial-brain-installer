import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { queryMoney } from '../src/lib/money-query.js';

for (const mode of ['same','reordered','changed','within']) test('shared boundary debit, ' + mode, async t => {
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
  await claimSimpleFinAccess(f.env, { requestId:'border-debit-claim-001', now,
    setupToken:btoa('https://bridge.invalid/claim'), fetchImpl:async () => new Response(access.href) });
  const calls=[];
  const fetchImpl=async req=>{
    const p=new URL(req.url).searchParams;
    calls.push([Number(p.get('start-date')),Number(p.get('end-date'))]);
    const posted=calls[0][1];
    const debit={id:'fee',posted,amount:'-20.00',description:'Postage'};
    const transactions=calls.length===1 || mode==='same' ? [debit]
      : mode==='within' ? [debit,debit]
      : [{description:'Postage',amount:mode==='changed'?'-24.00':'-20.00',posted,id:'fee'}];
    return Response.json({accounts:[{id:'checking',name:'Checking',currency:'USD',balance:'80.00',
      'balance-date':epoch,transactions}]});
  };
  const result=await runSimpleFinMaintenance(f.env,{now,fetchImpl});
  assert.equal(calls.length,2);
  assert.equal(calls[0][1],calls[1][0]);
  const item=result.items[0];
  t.diagnostic('Bank load result = '+(item.code ?? 'ok'));
  if (mode==='changed'||mode==='within') {
    assert.equal(item.ok,false);
    assert.equal(item.code,'simplefin_response_invalid');
    assert.equal(f.first('SELECT COUNT(*) n FROM simplefin_stage_transactions').n,0);
    return;
  }
  assert.equal(item.ok,true);
  const {account_ref}=f.first('SELECT account_ref FROM simplefin_account_assignments');
  await assignSimpleFinAccountEntity(f.env,{request_id:'border-debit-assign-001',account_ref,entity_slug:'shop'},{now});
  const answer=await queryMoney(f.env,{sql:'SELECT SUM(amount_minor) AS total FROM txn',from:'2026-11-01',through:'2026-12-22'},
    {now:()=>Date.parse(now)});
  assert.equal(answer.rows[0].total,2000);
});
