import test from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshClient,laptopOwnershipRunner,cmdCloudRefresh } from '../operations/refresh-ownership.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { renderCliCommands } from '../operations/cli-guidance.mjs';
const state={code:'verified',source:'gmail',kind:'fake',mode:'laptop',generation:2,cursor:'1',cursorFormat:'fake-v1',bridgeVersion:'fake-v1',binding:'synthetic',leased:false};
test('single command reaches return and exact readback, never exposes cursor/binding',async()=>{
  const calls=[],lines=[];
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:'synthetic-key',request:async(url,options)=>{
    calls.push(options.method);return Response.json(state);
  }});
  assert.equal(await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>client,write:x=>lines.push(x)}),0);
  assert.deepEqual(calls,['POST','GET']);assert.ok(lines.length);assert.ok(!/next.*will continue/i.test(lines.join(' ')));assert.ok(!lines.join('').includes(state.binding));
});
test('readback disagreement fails after actual return dispatch',async()=>{
  let calls=0;const client=createRefreshClient({base:'https://brain.invalid',adminKey:'synthetic-key',request:async()=>Response.json({...state,cursor:++calls===1?'1':'2'})});
  await assert.rejects(client.returnToLaptop('gmail'));assert.equal(calls,2);
});
test('command validates exact shape before reading manifest',async()=>{
  const lines=[];let reads=0;
  assert.equal(await cmdCloudRefresh([],{readManifest:()=>{reads++;},write:x=>lines.push(x)}),1);
  assert.equal(reads,0);assert.equal(lines[0],renderCliCommands('Usage: brain cloud-refresh return <manifest> --source <source>'));
});
test('real daily decision skips cloud and incompatible bridge; unmanaged stays on existing loader',async()=>{
  let reads=0,legacy=0,bridged=0,mode='cloud';
  const bridge={...state,run:async({state:current})=>{bridged++;assert.equal(current.cursor,'1');return {status:'complete'};}};
  const runSource=laptopOwnershipRunner({now:()=>Date.parse('2026-12-01T00:00:00Z'),client:{read:async()=>{reads++;return mode==='unmanaged'?{code:'unmanaged'}:{...state,mode};}},
    bridges:{fake:bridge},legacy:async()=>{legacy++;return {status:'complete'};}});
  const plan={ready:true,enabled:true,identity:{id:'v1-synthetic'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:45,
    sources:[{key:'gmail',run_key:'gmail',source_names:['gmail'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const run=()=>runDailyRefresh({plan,runSource,readFreshness:async()=>({gmail:{last_successful_run_at:'2026-12-01T00:00:00Z'}}),
    now:()=>new Date('2026-12-01T00:00:00Z'),lockNow:()=>0,acquireLock:()=>({assertOwned(){},release(){}})});
  const cloud=await run();assert.equal(cloud.sources[0].reason_code,'refresh_owner_held');assert.equal(legacy,0);assert.equal(bridged,0);assert.equal(reads,1);
  mode='laptop';await run();assert.equal(bridged,1);assert.equal(legacy,0);
  bridge.bridgeVersion='incompatible';const held=await run();assert.equal(held.sources[0].reason_code,'refresh_owner_held');assert.equal(legacy,0);
  mode='unmanaged';await run();assert.equal(legacy,1);
});
test('unmanaged grouped Drive sources preserve the existing single loader call',async()=>{
  const seen=[];let loads=0;
  const run=laptopOwnershipRunner({client:{read:async name=>{seen.push(name);return {code:'unmanaged'};}},legacy:async()=>{loads++;return {status:'complete'};}});
  await run({run_key:'google_drive',source_names:['drive-one','drive-two']},{assertOwned(){}});
  assert.deepEqual(seen,['drive-one','drive-two']);assert.equal(loads,1);
});
test('a mixed grouped Drive loader cannot bypass one managed cloud member',async()=>{
  const seen=[];let loads=0;
  const run=laptopOwnershipRunner({client:{read:async name=>{seen.push(name);return name==='drive-one'?{code:'unmanaged'}:{...state,mode:'cloud'};}},legacy:async()=>{loads++;}});
  const result=await run({run_key:'google_drive',source_names:['drive-one','drive-two']},{assertOwned(){}});
  assert.deepEqual(seen,['drive-one','drive-two']);assert.equal(loads,0);assert.equal(result.refresh_owner_deferred,true);
});
