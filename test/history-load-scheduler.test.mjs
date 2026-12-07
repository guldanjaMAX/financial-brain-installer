import test from 'node:test';
import assert from 'node:assert/strict';
const plan={ready:true,enabled:true,identity:{id:'v1-1234567890abcdef12345678',principal:'sid:S-1-5-21-1-2-3-1001'},
 manifest_path:'C:\\Brain\\brain.json',manifest_path_hash:'fixture',manifest_content_hash:'fixture',source_plan_hash:'fixture',
 cron:'0 0 * * *',timezone:'Etc/UTC',max_runtime_minutes:2};
const options={platform:'win32',execPath:'C:\\node\\node.exe',brainPath:'C:\\Brain\\brain.mjs',runnerPath:'C:\\Brain\\operations\\history-load-run.mjs',
 nodeRealpath:x=>x,nodePathExists:()=>true,nodePathStat:()=>({isFile:()=>true}),nodePathAccess:()=>{}};
test('history task verifies owner logon, five-minute cadence and delayed wake without a password',async()=>{
 const m=await import('../operations/history-load-scheduler.mjs'),d=m.buildHistoryLoadDefinition(plan,options);
 assert.match(d.serialized,/<Interval>PT5M<\/Interval>/);assert.match(d.serialized,/<EventTrigger>/);
 assert.equal(d.native_contract.logon_trigger.user_id,plan.identity.principal.slice(4));
 assert.equal(d.native_contract.wake_trigger.delay,'PT1M');assert.equal(d.native_contract.logon_type,'InteractiveToken');
 assert.equal(d.native_contract.multiple_instances_policy,'IgnoreNew');assert.equal(d.native_contract.disallow_start_on_batteries,true);
 assert.equal(m.observeHistoryTask(plan.identity,d.serialized).native_definition_hash,d.native_definition_hash);
 for(const drift of [d.serialized.replace('PT5M','PT1M'),d.serialized.replace('Power-Troubleshooter','Other-Provider'),
   d.serialized.replace('<LogonType>InteractiveToken','<LogonType>Password'),d.serialized.replace('<EventTrigger>','<EventTrigger><Enabled>false</Enabled>')]) {
  assert.notEqual(m.observeHistoryTask(plan.identity,drift).native_definition_hash,d.native_definition_hash,'native semantic drift reached');
 }
});
test('registration is exact-readback verified; retirement needs cloud ownership and promotion receipt',async()=>{
 const m=await import('../operations/history-load-scheduler.mjs');let saved=null,installs=0,removes=0,starts=0;
 const adapter={read:()=>saved,start:()=>{starts++;},install:d=>{installs++;saved={exists:true,owned:true,enabled:true,definition:d};},remove:()=>{removes++;saved=null;}};
 const installed=m.registerHistoryLoadSchedule(plan,{...options,adapter});assert.equal(installed.verified,true);assert.equal(installs,1);assert.equal(starts,1);
 m.registerHistoryLoadSchedule(plan,{...options,adapter});assert.equal(installs,1);
 await assert.rejects(()=>m.retireHistoryLoadSchedule(plan,{...options,adapter,client:{read:async()=>({mode:'laptop'}),historyProgress:async()=>({phase:'ready'})}}));
 assert.equal(removes,0);await m.retireHistoryLoadSchedule(plan,{...options,adapter,client:{read:async()=>({mode:'cloud'}),historyProgress:async()=>({phase:'cloud'})}});
 assert.equal(removes,1);assert.equal(saved,null);
});
test('native task readback resolves the owner account alias from OS evidence',async()=>{
 const m=await import('../operations/history-load-scheduler.mjs'),d=m.buildHistoryLoadDefinition(plan,options);
 const alias=d.serialized.replaceAll('S-1-5-21-1-2-3-1001','HOST\\fixture');let calls=0;
 const observed=m.observeHistoryTask(plan.identity,alias,{resolveUserId:name=>{calls++;assert.equal(name,'HOST\\fixture');return 'S-1-5-21-1-2-3-1001';}});
 assert.equal(calls,2);assert.equal(observed.native_definition_hash,d.native_definition_hash);
});
test('Drive-only history uses the same saved Windows task and retirement waits for both enabled sources',async()=>{
 const m=await import('../operations/history-load-scheduler.mjs');
 const manifest={brain:{slug:'fixture',domain:'fixture.invalid'},operations:{cloud_google_enabled:true},corpora:{google_drive:{enabled:true,root_folder_ids:['approved']}}};
 const p=m.historySchedulePlan('C:\\Brain\\brain.json',manifest,{...options,principal:plan.identity.principal});assert.deepEqual(p.history_sources,['drive']);
 let removes=0;const adapter={read:()=>null,remove:()=>removes++};const reads=[];
 await m.retireHistoryLoadSchedule({...plan,history_sources:['gmail','drive']},{...options,adapter,client:{read:async source=>(reads.push(source),{mode:'cloud'}),historyProgress:async source=>({phase:source==='drive'?'walk':'cloud'})}}).then(()=>assert.fail('must retain task'),()=>{});
 assert.deepEqual(reads,['gmail','drive']);assert.equal(removes,0);
});
test('task repair remains available after Gmail has promoted while Drive is still loading',async()=>{
 const {historyLoadMain}=await import('../operations/history-load-run.mjs');const {reviewedDriveScope,DRIVE_HISTORY_FORMAT}=await import('../worker/src/lib/drive-history-protocol.js');
 const reviewed=reviewedDriveScope({root_folder_ids:['approved']});
 const manifest={brain:{slug:'fixture',domain:'fixture.invalid'},operations:{cloud_google_enabled:true},corpora:{gmail:{enabled:true},google_drive:{enabled:true,...reviewed}}};let stored=null,starts=0;
 const adapter={read:()=>stored,install:d=>stored={exists:true,owned:true,enabled:true,definition:d},start:()=>starts++};
 const client={read:async source=>source==='gmail'?{mode:'cloud',cursorFormat:'gmail-refresh-v1'}:{mode:'laptop',cursorFormat:DRIVE_HISTORY_FORMAT,binding:JSON.stringify({scope:reviewed})},historyProgress:async()=>({phase:'cloud'})};
 const r=await historyLoadMain(['register','C:\\Brain\\brain.json'],{readManifest:()=>manifest,clientFactory:async()=>client,write:()=>{},schedulerOptions:{...options,principal:plan.identity.principal,adapter}});
 assert.equal(r.verified,true);assert.equal(starts,1);
});
test('a legacy daily connection does not prevent retiring the other completed history job',async()=>{
 const m=await import('../operations/history-load-scheduler.mjs');let saved={exists:true,owned:true,enabled:true,definition:m.buildHistoryLoadDefinition(plan,options)},removes=0;const reads=[];
 const adapter={read:()=>saved,remove:()=>{removes++;saved=null;}};
 const client={read:async source=>(reads.push(source),{mode:source==='gmail'?'laptop':'cloud'}),historyProgress:async source=>source==='gmail'?{phase:'not_history',legacyManaged:true,mode:'laptop'}:{phase:'cloud'}};
 await m.retireHistoryLoadSchedule({...plan,history_sources:['gmail','drive']},{...options,adapter,client});
 assert.deepEqual(reads,['gmail','drive']);assert.equal(removes,1);assert.equal(saved,null);
});
