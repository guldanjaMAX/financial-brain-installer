import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
import {freshnessReport} from '../src/lib/store-d1.js';
import {answerSelfcheck} from '../src/lib/answer-selfcheck.js';
const NOW=Date.parse('2026-11-30T18:00:00Z');
test('stored freshness retains the source reason code alongside state',async()=>{
 const f=await createProductFixture();try{
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,stale_reason) VALUES('fixture','drive','error','2026-11-01','2026-11-20','SAFETY_REVIEW_REQUIRED')");
  const r=await freshnessReport(f.env,{now:NOW});assert.equal(r.sources.length,1);assert.ok(f.seen.sql.length>0);assert.equal(r.sources[0].reason_code,'SAFETY_REVIEW_REQUIRED');
 }finally{f.close();}
});
test('freshness reports anonymous states and bounded reason fields for each bank connection',async()=>{
 const f=await createProductFixture();try{
  for(const [ref,status] of [['a','connected'],['b','reauth_required']])f.raw("INSERT INTO bank_feed_items(tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,status_detail,connected_at) VALUES('primary',?,'private bank','c3ludGhldGljY2lwaGVy','c3ludGhldGljY2lwaGVy','production',?,'synthetic issue','2026-11-30T17:59:00Z')",ref,status);
  const response=await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness',{headers:{'X-Admin-Key':f.env.ADMIN_KEY}}),f.env,{});
  assert.equal(response.status,200);const r=await response.json();assert.ok(f.seen.sql.some(s=>/FROM bank_feed_items/u.test(s)));
  assert.deepEqual(r.help_diagnostics.bank_connections,[
   {state:'waiting',reason_code:'other',last_attempt_at:null,last_good_run_at:null},
   {state:'sign-in-required',reason_code:'other',last_attempt_at:null,last_good_run_at:null},
  ]);
  assert.equal(r.help_diagnostics.bank_connections[1].state,'sign-in-required');assert.ok(Object.hasOwn(r.help_diagnostics,'schema'));
  assert.doesNotMatch(JSON.stringify(r.help_diagnostics),/private bank|synthetic issue|ciphertext|item_ref/);
 }finally{f.close();}
});
test('answer selfcheck explains each incomplete engine outcome without changing the decision',async()=>{
 const f=await createProductFixture();try{
  let calls=0;
  const r=await answerSelfcheck(f.env,{now:()=>NOW,retrieve:async()=>false,query:async()=>{calls++;return {complete:false,confidence:{level:'Low'},rows:[]};}});
  assert.equal(calls,10,'all ten engine decisions reached');assert.equal(r.money.length,10);
  for(const row of r.money){assert.equal(row.pass,false);assert.equal(row.reason_code,'ENGINE_INCOMPLETE');assert.equal(row.coverage,'incomplete');}
 }finally{f.close();}
});
