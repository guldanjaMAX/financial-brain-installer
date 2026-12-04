// Offline integration: real planner, whole-manifest hashes, definition and status.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {saveBankKeys} from '../source/setup-exe/bank-key-runner.mjs';
const root = process.env.BANK_RUNTIME_ROOT || fileURLToPath(new URL('../../../../', import.meta.url));
const runtimeURL = pathToFileURL(join(root, 'brain.mjs'));
const productRuntime = await import(runtimeURL);
const scheduler = await import(new URL('./operations/daily-refresh-scheduler.mjs', runtimeURL));
const now = () => new Date('2026-12-03T17:00:00.000Z');
const input = () => ({clientId:'TESTONLY-client',secret:'TESTONLY-secret',environment:'sandbox',registered:true});
async function fixture({feed={enabled:false}, state='on', platform='darwin', dailyEnabled=true}={}) {
  const dir=mkdtempSync(join(tmpdir(),'setup-bank-daily-')), manifest=join(dir,'manifest.json'), calls=[];
  const original={brain:{domain:'brain.example.invalid'},client:{slug:'fixture',timezone:'UTC'},
    operations:{daily_refresh:{enabled:dailyEnabled,timezone:'UTC'}},corpora:{gmail:{enabled:true},bank_feed:feed}};
  writeFileSync(manifest,JSON.stringify(original));
  const planOptions={platform,principal:platform==='win32'?'sid:S-1-5-21-1000':'uid:501',localTimezone:'UTC',existingSchedulerOwners:[],
    planLoad:async({m})=>Object.keys(m.corpora).map(key=>({key,status:'ready',
      ...(key==='bank_feed'?{daily_class:'server-managed',daily_owner:'worker-cron'}:{})}))};
  const schedulerOptions={platform,includeOwnerLogon:true,nodePath:process.execPath,brainPath:join(root,'brain.mjs'),
    runnerPath:join(root,'operations/daily-refresh-run.mjs'),localTimezone:'UTC',now,
    runnerPathUsable:()=>true,nodePathExists:()=>true,nodeRealpath:p=>p,nodePathStat:()=>({isFile:()=>true}),nodePathAccess:()=>{},
    ...(platform==='win32'?{nodePath:'C:\\Fixture\\node.exe',brainPath:'C:\\Fixture\\brain.mjs',runnerPath:'C:\\Fixture\\daily-refresh-run.mjs',
      nodePathExists:()=>true,nodeRealpath:p=>p,nodePathStat:()=>({isFile:()=>true}),nodePathAccess:()=>{}}:{})};
  const plan=m=>productRuntime.buildConfiguredDailyPlan(m,manifest,planOptions);
  const before=await plan(original),definition=scheduler.buildDailyRefreshDefinition(before,schedulerOptions);
  let native=state==='absent'?{exists:false}:{exists:true,owned:true,enabled:state!=='paused',definition:structuredClone(definition)};
  const adapter={read(){calls.push('read');return structuredClone(native);},
    runtime(){return {known:true,next_run_at:'2026-12-04T09:00:00.000Z'};},
    install(next,options){calls.push('install');assert.deepEqual(native,options.expected,'exact compare before write');native={exists:true,owned:true,enabled:true,definition:next};},
    setEnabled(){calls.push('enable');throw Error('unexpected enable');},remove(){calls.push('remove');throw Error('unexpected remove');}};
  const options={runtimeURL,expectedHost:'brain.example.invalid',planOptions,schedulerOptions:{...schedulerOptions,adapter},now,
    lifecycleLockOptions:{home:dir,machineLockRoot:join(dir,'locks'),lockRootOptions:{windowsAccountHome:dir,environment:{HOME:dir,USERPROFILE:dir,LOCALAPPDATA:join(dir,'local'),ProgramData:join(dir,'shared')}}}};
  const product={...productRuntime,
    validatePlaidReturnAddress:pair=>productRuntime.validatePlaidReturnAddress({...pair,fetchImpl:async(url,request)=>{
      calls.push('check');assert.equal(url,'https://sandbox.plaid.com/link/token/create');
      assert.equal(JSON.parse(request.body).redirect_uri,'https://brain.example.invalid/app/connect/bank');
      return Response.json({link_token:'TESTONLY-link-token'});}}),
    writeManifestAtomically(p,m,opts){calls.push('write');productRuntime.writeManifestAtomically(p,m,{...opts,now});},
    async withManifestCloudflareControl(p,fn){calls.push('control');return fn();},
    async cmdDeploy(){calls.push('deploy');},
    async cmdConnectBank(){calls.push('save');return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};}};
  const f={manifest,original,calls,product,options,adapter,before,plan,schedulerOptions,
    get native(){return native;},set native(value){native=value;},clean:()=>rmSync(dir,{recursive:true,force:true})};
  f.save=()=>saveBankKeys(product,manifest,'brain.example.invalid',input(),()=>{},options);
  f.status=async()=>scheduler.statusDailyRefreshSchedule(await plan(JSON.parse(readFileSync(manifest))),{...schedulerOptions,adapter});
  return f;
}
test('bank save rebinds exact daily definition and status matches this manifest',async()=>{
  const f=await fixture();try {
    const receipt=await f.save(),status=await f.status();
    assert.equal(receipt.outcome,'saved');assert.equal(f.calls.filter(x=>x==='write').length,1);
    assert.equal(f.calls.filter(x=>x==='check').length,1,'Plaid request builder reached');
    assert.ok(f.calls.indexOf('check')<f.calls.indexOf('read'),'Plaid precedes daily baseline capture');
    assert.ok(f.calls.indexOf('read')<f.calls.indexOf('write'),'baseline precedes manifest mutation');
    assert.ok(f.calls.indexOf('save')<f.calls.indexOf('install'),'custody precedes daily rebind');
    assert.equal(f.calls.filter(x=>x==='save').length,1);assert.ok(f.calls.includes('read'),'native decision reached');
    assert.equal(status.verified,true,'bank save must not leave definition mismatch');
    assert.equal(status.definition_matches_plan,true);assert.equal(status.plan_matches_registered_definition,true);
    assert.equal(f.calls.filter(x=>x==='install').length,1);
    assert.deepEqual(receipt.daily,{state:'on',nextRun:'2026-12-04T09:00:00.000Z'});
    assert.notEqual(f.before.source_plan_hash,(await f.plan(JSON.parse(readFileSync(f.manifest)))).source_plan_hash);
  }finally{f.clean();}
});
const enabledFeed={enabled:true,provider:'plaid',environment:'sandbox',registered_redirect_uris:['https://brain.example.invalid/app/connect/bank']};
for(const kind of ['redirect','rotation'])test(`already enabled bank ${kind} preserves source scope`,async()=>{
 const f=await fixture({feed:{...enabledFeed,registered_redirect_uris:kind==='redirect'?[]:enabledFeed.registered_redirect_uris}});
 try{const receipt=await f.save();assert.equal(receipt.outcome,'saved');assert.ok(f.calls.includes('save'));
 assert.equal((await f.status()).verified,true);assert.equal(f.calls.filter(x=>x==='install').length,kind==='redirect'?1:0);
 assert.equal((await f.plan(JSON.parse(readFileSync(f.manifest)))).source_plan_hash,f.before.source_plan_hash);
 }finally{f.clean();}
});
for(const state of ['paused','absent'])test(`${state} task stays untouched after reached bank save`,async()=>{
 const f=await fixture({state});try{const before=structuredClone(f.native),receipt=await f.save();
 assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));assert.deepEqual(f.native,before);
 assert.equal(f.calls.filter(x=>['install','enable','remove'].includes(x)).length,0);
 assert.deepEqual(receipt.daily,{state,nextRun:null});}finally{f.clean();}
});
for(const drift of ['stale','foreign','uninspectable'])test(`preexisting ${drift} task requires explicit daily repair`,async()=>{
 const f=await fixture();try{
 if(drift==='stale')f.native.definition.definition_hash='sha256:obsolete';
 if(drift==='foreign')f.native.owned=false;
 if(drift==='uninspectable')f.adapter.read=()=>{f.calls.push('read');throw Error('fixture-uninspectable');};
 const before=structuredClone(f.native),receipt=await f.save();
 assert.ok(f.calls.includes('read'));assert.ok(f.calls.includes('save'));assert.deepEqual(f.native,before);
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.deepEqual(receipt.daily,{state:'attention',nextRun:null});
 }finally{f.clean();}
});
for(const drift of ['pause','delete','sid','action','trigger'])test(`concurrent ${drift} survives automatic rebind and rollback`,async()=>{
 const f=await fixture();let external;try{f.product.cmdConnectBank=async()=>{
 f.calls.push('save');external=structuredClone(f.native);
 if(drift==='pause')external.enabled=false;
 else if(drift==='delete')external={exists:false};
 else external.definition.native_definition_hash='sha256:external-'+drift;
 f.native=structuredClone(external);return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};};
 const receipt=await f.save();assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));
 assert.deepEqual(f.native,external);assert.equal(f.calls.filter(x=>x==='install').length,0);
 assert.deepEqual(receipt.daily,{state:'attention',nextRun:null});
 }finally{f.clean();}
});
for(const outcome of ['invalid-keys','save-failed'])test(`retained bank edit after ${outcome} still rebinds daily independently`,async()=>{
 const f=await fixture();try{f.product.cmdConnectBank=async()=>{f.calls.push('save');throw Object.assign(Error('fixture'),{code:outcome==='invalid-keys'?'INVALID_API_KEYS':'PARTIAL'});};
 const receipt=await f.save();assert.equal(receipt.outcome,outcome);assert.ok(f.calls.includes('save'));
 assert.equal(JSON.parse(readFileSync(f.manifest)).corpora.bank_feed.enabled,true);
 assert.equal(f.calls.filter(x=>x==='install').length,1);assert.equal((await f.status()).verified,true);assert.equal(receipt.daily.state,'on');
 }finally{f.clean();}
});
test('exact deploy rollback retains original daily binding without replacing it',async()=>{
 const f=await fixture();try{f.product.cmdDeploy=async()=>{f.calls.push('deploy');throw Error('fixture');};
 const receipt=await f.save();assert.equal(receipt.outcome,'deploy-failed');assert.ok(f.calls.includes('deploy'));
 assert.equal(f.calls.filter(x=>x==='write').length,2);assert.deepEqual(JSON.parse(readFileSync(f.manifest)),f.original);
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(receipt.daily.state,'on');
 }finally{f.clean();}
});
for(const failure of ['rollback-conflict','unrelated-manifest','source-readiness'])test(`${failure} cannot authorize a new task`,async()=>{
 const f=await fixture();try{f.product.cmdDeploy=async()=>{f.calls.push('deploy');
 if(failure==='source-readiness')f.options.planOptions.planLoad=async()=>[{key:'gmail',status:'unavailable'},{key:'bank_feed',status:'ready',daily_class:'server-managed',daily_owner:'worker-cron'}];
 else {const m=JSON.parse(readFileSync(f.manifest));m.client.slug='fixture-edited';writeFileSync(f.manifest,JSON.stringify(m));}
 if(failure==='rollback-conflict')throw Error('fixture');};
 const receipt=await f.save();assert.ok(f.calls.includes('deploy'));assert.ok(f.calls.includes('read'));
 assert.equal(receipt.outcome,failure==='rollback-conflict'?'deploy-uncertain':'saved');
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(receipt.daily.state,'attention');
 if(failure!=='source-readiness')assert.equal(JSON.parse(readFileSync(f.manifest)).client.slug,'fixture-edited');
 }finally{f.clean();}
});
test('failed readback never overwrites a concurrently replaced task or claims daily on',async()=>{
 const f=await fixture();let external;try{f.adapter.install=(definition,opts)=>{
 f.calls.push('install');assert.deepEqual(opts.expected,f.native);external={...structuredClone(f.native),enabled:false};
 external.definition.native_definition_hash='sha256:external';f.native=structuredClone(external);};
 const receipt=await f.save();assert.equal(receipt.outcome,'saved');assert.equal(f.calls.filter(x=>x==='install').length,1);
 assert.deepEqual(f.native,external);assert.deepEqual(receipt.daily,{state:'attention',nextRun:null});
 }finally{f.clean();}
});
test('changed=false retry after interrupted edit does not invent an approved baseline',async()=>{
 const f=await fixture({feed:enabledFeed});try{f.native.definition.definition_hash='sha256:earlier-manifest';
 const receipt=await f.save();assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));
 assert.equal(f.calls.filter(x=>x==='write').length,0);assert.equal(f.calls.filter(x=>x==='install').length,0);
 assert.equal(receipt.daily.state,'attention');}finally{f.clean();}
});
test('future planned time without native observation cannot turn the daily receipt green',async()=>{
 const f=await fixture();try{f.adapter.runtime=()=>({known:false});const receipt=await f.save();
 assert.equal(f.calls.filter(x=>x==='install').length,1);assert.equal((await f.status()).verified,true);
 assert.deepEqual(receipt.daily,{state:'attention',nextRun:null});}finally{f.clean();}
});
test('registered new arguments reach scheduled source work and daily status prints current binding',async()=>{
 const f=await fixture();try{
 await f.save();const lines=[],log=console.log;console.log=value=>lines.push(String(value));
 try{await productRuntime.cmdScheduleAllConfigured(f.manifest,'status',{
  ...f.options.planOptions,schedulerOptions:f.options.schedulerOptions,
  readSourceInventory:async()=>({sources:[]})});}
 finally{console.log=log;}
 assert.match(lines.join('\n'),/Daily imports are on and match this manifest/);
 const {runDailyRefreshCli}=await import(new URL('./operations/daily-refresh-run.mjs',runtimeURL));
 let sources=0,inspections=0;
 const run=await runDailyRefreshCli(f.manifest,{
  home:join(f.manifest,'..'),...f.options.planOptions,now,
  machineLockRoot:join(f.manifest,'..','locks'),brainModule:{buildConfiguredDailyPlan:productRuntime.buildConfiguredDailyPlan},
  expectedDefinitionHash:f.native.definition.definition_hash,
  definitionOptions:f.schedulerOptions,schedulerAdapter:f.adapter,
  inspectSchedule:(plan,options)=>{inspections++;return scheduler.statusDailyRefreshSchedule(plan,options);},
  readFreshness:async()=>sources ? {gmail:{last_successful_run_at:now().toISOString()}} : {},readUpdateTransaction:()=>null,writeReceipt:()=>{},
  acquireLock:()=>({assertOwned(){},release(){}}),
  runSource:async()=>{sources++;return {status:'complete'};},
  runBankFeed:async()=>({complete:true}),silent:true,
 });
 assert.ok(inspections>0,'runner inspected new registered arguments');assert.equal(sources,1);assert.equal(run.status,'complete');
 }finally{f.clean();}
});
for(const state of ['on','paused','absent'])test(`explicit daily-only retry repairs ${state} without bank custody`,async()=>{
 const f=await fixture({feed:enabledFeed,state});try{
 if(state==='on')f.native.definition.definition_hash='sha256:prior';
 f.adapter.setEnabled=(identity,enabled,options)=>{f.calls.push('enable');assert.deepEqual(f.native,options.expected);f.native={...f.native,enabled};};
 const {repairSetupDaily}=await import('../source/setup-exe/bank-daily.mjs');
 const receipt=await repairSetupDaily(f.product,f.manifest,f.options);
 assert.ok(f.calls.includes('read'));assert.equal(receipt.state,'on');
 assert.equal(f.calls.filter(x=>['save','deploy','control','write'].includes(x)).length,0);
 assert.equal((await f.status()).verified,true);
 }finally{f.clean();}
});
test('lost lifecycle lease stops manifest mutation and cannot claim daily on',async()=>{
 const f=await fixture();let checks=0;try{
 f.options.lifecycle={withBrainLifecycleLock:async(options,task)=>task({assertOwned(){checks++;throw Error('fixture-lost');}})};
 const receipt=await f.save();assert.ok(checks>0);assert.equal(f.calls.filter(x=>x==='write').length,0);
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(receipt.daily.state,'attention');
 }finally{f.clean();}
});
for(const drift of [null,'pause','sid','action','trigger'])test(`Windows native adapter preserves exact binding through ${drift || 'bank save'}`,async()=>{
 const f=await fixture({platform:'win32'});let xml=f.native.definition.serialized,creates=0,queries=0,bankSaves=0;
 try{
 const adapter=scheduler.createNativeDailyRefreshAdapter({platform:'win32',home:join(f.manifest,'..'),environment:{SystemRoot:'C:\\Windows'},
  spawn:(command,args)=>{
   if(command.endsWith('whoami.exe'))return {status:0,stdout:'"fixture","S-1-5-21-1000"'};
   if(command.endsWith('powershell.exe'))return {status:0,stdout:JSON.stringify({known:true,running:false,exit_code:0,last_run_at:null,next_run_at:'2026-12-04T09:00:00.000Z'})};
   if(args[0]==='/Query'){queries++;return {status:0,stdout:xml};}
   assert.equal(args[0],'/Create');creates++;
   xml=readFileSync(args[args.indexOf('/XML')+1],'utf16le').replace(/^\ufeff/,'');return {status:0};
  }});
 f.options.schedulerOptions.adapter=adapter;
 const save=f.product.cmdConnectBank;
 f.product.cmdConnectBank=async()=>{bankSaves++;
  if(drift==='pause')xml=xml.replace('<AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled>','<AllowStartOnDemand>true</AllowStartOnDemand><Enabled>false</Enabled>');
  if(drift==='sid')xml=xml.replaceAll('S-1-5-21-1000','S-1-5-21-2000');
  if(drift==='action')xml=xml.replace('<Command>','<Command>C:\\Other\\');
  if(drift==='trigger')xml=xml.replace('<StartBoundary>','<StartBoundary>changed-');
  return save();
 };
 const receipt=await f.save();assert.equal(receipt.outcome,'saved');assert.equal(bankSaves,1);assert.ok(queries>=2,'real native inspection reached');
 assert.equal(creates,drift?0:1);
 if(drift)assert.equal(receipt.daily.state,'attention');
 else {
  assert.equal(receipt.daily.state,'on');
  const status=scheduler.statusDailyRefreshSchedule(await f.plan(JSON.parse(readFileSync(f.manifest))),{...f.options.schedulerOptions,adapter});
  assert.equal(status.verified,true);assert.equal(status.definition_matches_plan,true);assert.equal(status.plan_matches_registered_definition,true);
 }
 }finally{f.clean();}
});
test('captured native baseline cannot change through an adapter-owned object reference',async()=>{
 const f=await fixture();try{
 f.adapter.read=()=>{f.calls.push('read');return f.native;};
 f.product.cmdConnectBank=async()=>{f.calls.push('save');f.native.enabled=false;
 return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};};
 const receipt=await f.save();assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));
 assert.equal(f.native.enabled,false);assert.equal(f.calls.filter(x=>x==='install').length,0);
 assert.equal(receipt.daily.state,'attention');
 }finally{f.clean();}
});
test('one real lifecycle lease covers capture, bank mutation, custody and final readback',async()=>{
 const f=await fixture();let held=null,captures=0,contention=0;
 try{
 const lifecycle=await import(new URL('./operations/brain-lifecycle-lock.mjs',runtimeURL));
 f.options.lifecycle={withBrainLifecycleLock:(options,task)=>lifecycle.withBrainLifecycleLock(options,async lease=>{
  held=lease;try{return await task(lease);}finally{held=null;}
 })};
 const check=f.product.validatePlaidReturnAddress;let checks=0;
 f.product.validatePlaidReturnAddress=async pair=>{
  assert.equal(held.assertOwned(),true);checks++;
  assert.throws(()=>lifecycle.acquireBrainLifecycleLock({...f.options.lifecycleLockOptions,manifestPath:f.manifest,operation:'fixture-preflight-contender'}),
   error=>error.code==='brain_lifecycle_busy');
  return check(pair);
 };
 const read=f.adapter.read;
 f.adapter.read=identity=>{assert.equal(held.assertOwned(),true);captures++;return read(identity);};
 const deploy=f.product.cmdDeploy;
 f.product.cmdDeploy=async()=>{
  assert.equal(held.assertOwned(),true);
  assert.throws(()=>lifecycle.acquireBrainLifecycleLock({...f.options.lifecycleLockOptions,manifestPath:f.manifest,operation:'fixture-contender'}),error=>{
   contention++;return error.code==='brain_lifecycle_busy';
  });return deploy();
 };
 const receipt=await f.save();assert.equal(receipt.daily.state,'on',JSON.stringify({receipt,captures,contention,calls:f.calls}));assert.equal(contention,1);
 assert.ok(captures>=4);assert.equal(checks,1);assert.equal(held,null);assert.ok(f.calls.includes('save'));
 }finally{f.clean();}
});
for(const recorded of [false,true])for(const outcome of ['return-address-not-registered','invalid-keys','plaid-unreachable','plaid-check-failed'])
test(`Plaid ${outcome} preserves manifest and daily task before capture, recorded=${recorded}`,async()=>{
 const f=await fixture({feed:recorded?enabledFeed:undefined});let checks=0;
 try{
  const bytes=readFileSync(f.manifest),native=structuredClone(f.native);
  f.product.validatePlaidReturnAddress=pair=>productRuntime.validatePlaidReturnAddress({...pair,fetchImpl:async(url,request)=>{
   checks++;assert.equal(url,'https://sandbox.plaid.com/link/token/create');
   assert.equal(JSON.parse(request.body).redirect_uri,'https://brain.example.invalid/app/connect/bank');
   if(outcome==='plaid-unreachable')throw Error('TESTONLY-network-failure');
   if(outcome==='plaid-check-failed')return Response.json({});
   return Response.json({error_code:outcome==='invalid-keys'?'INVALID_API_KEYS':'INVALID_FIELD',error_message:'redirect_uri is not registered'},{status:400});
  }});
  const receipt=await f.save();assert.equal(checks,1,'real provider decision reached');
  assert.deepEqual(receipt,{outcome,daily:{state:'attention',nextRun:null}});
  assert.deepEqual(f.calls,[],'no control, bank writes, daily capture or task writes');
  assert.deepEqual(readFileSync(f.manifest),bytes);assert.deepEqual(f.native,native);
 }finally{f.clean();}
});
test('partial keys plus daily failure preserves both outcomes and requires only daily repair',async()=>{
 const f=await fixture();let registrations=0;try{
 f.product.cmdConnectBank=async()=>{f.calls.push('save');throw Object.assign(Error('fixture'),{code:'INVALID_API_KEYS'});};
 f.adapter.install=()=>{registrations++;throw Error('fixture-registration');};
 const receipt=await f.save();assert.equal(receipt.outcome,'invalid-keys');assert.ok(registrations>0);
 assert.ok(f.calls.includes('save'));assert.equal(JSON.parse(readFileSync(f.manifest)).corpora.bank_feed.enabled,true);
 assert.deepEqual(receipt.daily,{state:'attention',nextRun:null});
 }finally{f.clean();}
});
test('native pause during next-time observation cannot produce an on receipt',async()=>{
 const f=await fixture();let observations=0;
 try{
 f.adapter.runtime=()=>{observations++;if(observations===3)f.native={...f.native,enabled:false};
 return {known:true,next_run_at:'2026-12-04T09:00:00.000Z'};};
 const receipt=await f.save();assert.equal(receipt.outcome,'saved');assert.equal(observations,3);
 assert.equal(f.calls.filter(x=>x==='install').length,1);assert.equal(f.native.enabled,false);
 assert.equal(receipt.daily.state,'attention');
 }finally{f.clean();}
});
test('native null absence stays absent and is reported without creating a task',async()=>{
 const f=await fixture({state:'absent'});try{f.native=null;
 const receipt=await f.save();assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(f.native,null);
 assert.deepEqual(receipt.daily,{state:'absent',nextRun:null});
 }finally{f.clean();}
});
test('paused final readback cannot hide a concurrent non-bank manifest edit',async()=>{
 const f=await fixture({state:'paused'});let reads=0;try{
 const read=f.adapter.read;f.adapter.read=identity=>{reads++;if(reads===3){const m=JSON.parse(readFileSync(f.manifest));m.client.slug='fixture-external';writeFileSync(f.manifest,JSON.stringify(m));}return read(identity);};
 const receipt=await f.save();assert.ok(reads>=3);assert.ok(f.calls.includes('save'));
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(JSON.parse(readFileSync(f.manifest)).client.slug,'fixture-external');
 assert.equal(receipt.daily.state,'attention');
 }finally{f.clean();}
});
test('an intentional off preference and paused definition survive bank save exactly',async()=>{
 const f=await fixture({state:'paused',dailyEnabled:false});try{const before=structuredClone(f.native),receipt=await f.save();
 assert.ok(f.calls.includes('save'));assert.ok(f.calls.includes('read'));assert.equal(receipt.daily.state,'paused');
 assert.deepEqual(f.native,before);assert.equal(JSON.parse(readFileSync(f.manifest)).operations.daily_refresh.enabled,false);
 assert.equal(f.calls.filter(x=>['install','enable','remove'].includes(x)).length,0);
 }finally{f.clean();}
});
test('daily-only repair rechecks the checked Finish host after acquiring its lease',async()=>{
 const f=await fixture();let admitted=0;try{
 f.options.expectedHost='brain.example.invalid';
 f.options.lifecycle={withBrainLifecycleLock:async(options,task)=>{
  admitted++;const m=JSON.parse(readFileSync(f.manifest));m.brain.domain='other.example.invalid';writeFileSync(f.manifest,JSON.stringify(m));
  return task({assertOwned:()=>true});
 }};
 const {repairSetupDaily}=await import('../source/setup-exe/bank-daily.mjs');
 const receipt=await repairSetupDaily(f.product,f.manifest,f.options);assert.equal(admitted,1,'lease boundary reached');
 assert.equal(f.calls.filter(x=>x==='install').length,0);assert.equal(receipt.state,'attention');
 assert.equal(JSON.parse(readFileSync(f.manifest)).brain.domain,'other.example.invalid');
 }finally{f.clean();}
});
