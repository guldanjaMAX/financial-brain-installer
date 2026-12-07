import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { HISTORY_BRIDGE_VERSION, HISTORY_CURSOR_FORMAT, initialHistoryCursor } from '../worker/src/lib/gmail-history-protocol.js';
const mod=await import(process.env.HISTORY_RETRY_PROBE_MODULE??'../worker/src/lib/refresh-store.js');
test('the actual source claim remains eligible after five failed attempts',async t=>{
 let now=Date.parse('2026-12-03T12:00:00Z');t.mock.method(Date,'now',()=>now);
 const f=await createProductFixture();t.after(()=>f.close());f.sqlite.function('unixepoch',{varargs:true},()=>now/1000);
 await mod.enrollRefreshSource(f.env,{source:'gmail',kind:'gmail',binding:'synthetic',cursorFormat:HISTORY_CURSOR_FORMAT,
  bridgeVersion:HISTORY_BRIDGE_VERSION,cursor:initialHistoryCursor()});
 let decisions=0;
 for(let i=0;i<5;i++) {
  const row=await mod.sourceState(f.env,'gmail');decisions++;
  const owned=await mod.acquireSource(f.env,row,'laptop');assert.ok(owned,`claim ${i+1} is still retryable after the durable delay`);
  await mod.releaseSource(f.env,owned,{failed:true});now+=300001;
 }
 assert.equal(decisions,5);assert.ok(f.seen.sql.filter(sql=>sql.includes('AS refresh_guard')).length>=5);
});
