import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { ownerBankCloudChecks } from '../src/lib/bank-feed-health.js';

const stamp = day => '2026-12-' + String(day).padStart(2,'0') + 'T12:00:00.000Z';
const epoch = day => Date.parse(stamp(day))/1000;
for (const status of [402,503]) test('latest successful bank update retires scheduled '+status, async t => {
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:'simplefin', BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.' + randomBytes(32).toString('base64url')}});
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  seedOwnedEntity(f,'shop','Shop');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex');
  access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, {requestId:'payment-claim-request-001',now:stamp(1),
    setupToken:btoa('https://bridge.invalid/claim'),fetchImpl:async () => new Response(access.href)});
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const calls=[];
  const pull=(day,scheduled,code)=>runSimpleFinMaintenance(f.env,{
    now:stamp(day),scheduled,daily:true,fetchImpl:async ()=>{
      calls.push([day,code]);
      return code===200 ? Response.json({accounts:[{id:'a',name:'Checking',currency:'USD',balance:'70.00',
        'balance-date':epoch(day),transactions:[]}]}) : new Response(null,{status:code});
    },
  });
  const report=async day=>(await ownerBankCloudChecks(f.env,Date.parse(stamp(day))))[0];
  assert.equal((await pull(1,true,200)).items[0]?.ok,true);
  const {account_ref}=f.first('SELECT account_ref FROM simplefin_account_assignments');
  await assignSimpleFinAccountEntity(f.env,{request_id:'payment-assign-shop-001',account_ref,entity_slug:'shop'},{now:stamp(1)});
  assert.equal((await pull(2,true,status)).items[0]?.ok,false);
  const failed=await report(2);
  assert.equal(failed.check.http_status,status);
  assert.equal(failed.line.includes('payment'),status===402);
  assert.equal((await pull(3,false,200)).items[0]?.ok,true);
  assert.ok(calls.some(([day])=>day===3));
  assert.equal(f.first('SELECT last_successful_sync_at FROM bank_feed_health').last_successful_sync_at,stamp(3));
  const recovered=await report(3);
  t.diagnostic('After a good daily read, remaining cloud error = '+recovered.check.code);
  assert.equal(recovered.check.code,null);
  assert.doesNotMatch(recovered.line ?? '',/payment|didn't answer/);
  assert.equal((await pull(4,true,402)).items[0]?.ok,false);
  assert.match((await report(4)).line,/payment/);
});
