import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planLoad} from '../brain.mjs';
import {planDailyRefresh} from '../operations/daily-refresh-plan.mjs';
import {buildDailyRefreshDefinition} from '../operations/daily-refresh-scheduler.mjs';
import {runDailyRefreshCli} from '../operations/daily-refresh-run.mjs';
const NOW=Date.parse('2026-12-03T12:00:00Z');
function setup(){
 const home=mkdtempSync(join(tmpdir(),'daily-google-')),folder=join(home,'records');mkdirSync(folder);
 const path=join(home,'brain.json'),keys=['gmail','google_drive','calendar','upload'];
 const m={brain:{domain:'daily.invalid'},operations:{cloud_google_enabled:true,daily_refresh:{enabled:true,timezone:'UTC',
  sources:Object.fromEntries(keys.map(key=>[key,{state:'selected'}]))}},corpora:{gmail:{enabled:true},google_drive:{enabled:true,root_folder_ids:['approved']},
  calendar:{enabled:true},upload:{enabled:true,folders:[{path:folder,source:'records'}]}}};
 writeFileSync(path,JSON.stringify(m));let connected=false;const probes=[];
 const build=(manifest=m,p=path)=>planDailyRefresh({m:manifest,manifestPath:p,platform:'darwin',principal:'fixture',localTimezone:'UTC',
  existingSchedulerOwners:[],planLoadFn:planLoad,planLoadOptions:{probes:Object.fromEntries(keys.slice(0,3).map(key=>[key,()=>{probes.push(key);return {connected};}]))}});
 return {home,path,m,build,probes,connect:()=>connected=true};
}
test('absent local Google grant skips only Google and keeps an approved daily definition usable',async()=>{
 const h=setup();h.connect();const approved=await h.build();
 // A fresh harness starts disconnected without changing the manifest or task.
 const originalProbes=[];
 const build=(m=h.m,p=h.path)=>planDailyRefresh({m,manifestPath:p,platform:'darwin',principal:'fixture',localTimezone:'UTC',existingSchedulerOwners:[],
  planLoadFn:planLoad,planLoadOptions:{probes:Object.fromEntries(['gmail','google_drive','calendar'].map(key=>[key,()=>{originalProbes.push(key);return {connected:false};}]))}});
 const missing=await build();assert.deepEqual(originalProbes,['gmail','google_drive','calendar'],'local readiness decisions reached');
 assert.equal(missing.ready,true,'one missing grant cannot veto unrelated daily work');
 assert.equal(missing.source_plan_hash,approved.source_plan_hash,'connection observation cannot obsolete the approved source selection');
 const definitionOptions={platform:'darwin',nodePath:process.execPath,brainPath:join(h.home,'brain.mjs'),runnerPath:join(h.home,'daily.mjs')};
 const definition=buildDailyRefreshDefinition(approved,definitionOptions),runs=[];let touched=false;
 const result=await runDailyRefreshCli(h.path,{home:h.home,platform:'darwin',principal:'fixture',silent:true,buildPlan:build,
  expectedDefinitionHash:definition.definition_hash,definitionOptions,
  inspectSchedule:()=>({installed:true,enabled:true,plan_matches_registered_definition:true,state:{owned:true,definition}}),
  brainModule:{cmdLoad(_p,{flags}){runs.push(flags.only);touched=true;return {status:'complete'};}},
  refreshClient:{read(){assert.fail('sources without a local grant must not open a managed bridge');}},
  readFreshness:async()=>({records:{last_successful_run_at:new Date(NOW+(touched?1000:-1000)).toISOString()}}),
  readUpdateTransaction:()=>null,acquireLock:()=>({assertOwned(){},release(){}}),now:()=>new Date(NOW+1000),lockNow:()=>0,writeReceipt(){},writeFailureLog(){}});
 assert.deepEqual(runs,['upload'],'other selected source actually executed');
 assert.equal(result.sources.find(s=>s.source==='records').status,'complete');
 for(const name of ['gmail','drive','calendar']){
  const row=result.sources.find(s=>s.source===name);assert.equal(row.status,'skipped');assert.equal(row.freshness_advanced,false);
  assert.ok(result.schedule_attention.some(line=>line.startsWith(name+':')&&/reconnect.*Google/i.test(line)),'named reconnect attention');
 }
});
test('nonconnection Google configuration failures still block the plan',async()=>{
 const h=setup();h.connect();h.m.corpora.upload.enabled=false;delete h.m.operations.daily_refresh.sources;
 const plan=await planDailyRefresh({m:h.m,manifestPath:h.path,platform:'darwin',principal:'fixture',localTimezone:'UTC',
  existingSchedulerOwners:[],planLoadFn:async()=>['gmail','google_drive','calendar'].map(key=>({key,status:key==='gmail'?'unavailable':'ready',daily_class:'machine-pull',reason:key==='gmail'?'invalid corpus scope':null}))});
 assert.ok(plan.sources.some(s=>s.key==='gmail'&&s.status==='unavailable'),'unavailable decision reached');assert.equal(plan.ready,false);
 assert.equal(plan.unsupported_sources,0,'no unrelated unsupported source can cause the rejection');
 const control=await planDailyRefresh({m:h.m,manifestPath:h.path,platform:'darwin',principal:'fixture',localTimezone:'UTC',existingSchedulerOwners:[],
  planLoadFn:async()=>['gmail','google_drive','calendar'].map(key=>({key,status:'ready',daily_class:'machine-pull'}))});
 assert.equal(control.ready,true,'the same plan proceeds when its Google configuration is valid');
});

test('ordinary computer-only planning keeps its existing connection prerequisite',async()=>{
 const h=setup();h.m.operations.cloud_google_enabled=false;
 const plan=await h.build();assert.ok(h.probes.includes('gmail'),'connection probe reached');assert.equal(plan.ready,false);
});
