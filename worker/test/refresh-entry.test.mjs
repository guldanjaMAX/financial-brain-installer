import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { enrollRefreshSource, runCloudRefresh, runRefreshSource } from '../src/lib/refresh-runner.js';
import { enrollRefreshSources, sourceState } from '../src/lib/refresh-store.js';
import { initialDriveCursor, DRIVE_CURSOR_FORMAT } from '../src/lib/drive-refresh.js';
import { initialCalendarCursor, CALENDAR_REFRESH_FORMAT } from '../src/lib/calendar-refresh-protocol.js';
import { gmailRefreshCursor, GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION } from '../src/lib/gmail-refresh-protocol.js';

test('an old unfenced laptop cannot change a managed source document',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  const now=Date.parse('2026-12-01T00:00:00Z');t.mock.method(Date,'now',()=>now);
  f.sqlite.function('unixepoch',{varargs:true},()=>now/1000);
  f.raw("INSERT INTO documents(doc_uid,source,source_id,ingested_at,content_hash) VALUES('fixture-doc','fixture','fixture-item',1,'fixture-hash')");
  await enrollRefreshSource(f.env,{source:'fixture',kind:'fake',binding:'fixture',cursorFormat:'fixture-v1',cursor:'0',bridgeVersion:'fixture-v1',mode:'cloud'});
  let attempted=0;
  assert.throws(()=>{attempted++;f.raw("UPDATE documents SET content_hash='changed' WHERE doc_uid='fixture-doc'");},/REFRESH_LEASE_REQUIRED/);
  assert.equal(attempted,1);
  assert.equal(f.first("SELECT content_hash FROM documents WHERE doc_uid='fixture-doc'").content_hash,'fixture-hash');
});

import { createWorker } from '../src/index.js';
import { prepare } from '../src/lib/commit-boundary.js';
import { createRefreshClient } from '../../operations/refresh-ownership.mjs';
const binding='synthetic-bound-installation';
function documentAdapter(counter,{failDebt=false}={}) {
  return {binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor,budget}) {
    counter.reads++;budget.page();
    const n=Number(cursor)+1;
    if(n>2)return {complete:true,nextCursor:cursor};
    return {complete:true,nextCursor:String(n),item:{id:'fixture-'+n,revision:'1',order:1,payloadHash:'fixture-hash-'+n,textBytes:64,chunks:1,
      statements:[prepare(`INSERT INTO documents(doc_uid,source,source_id,ingested_at,content_hash)
        VALUES(?,'fixture',?,1,?)`).bind('fixture-doc-'+n,'fixture-'+n,'fixture-hash-'+n)],
      debt:[prepare(failDebt?'INSERT INTO missing_fixture_table VALUES(?)':"INSERT INTO vector_outbox(chunk_uid,op,queued_at) VALUES(?,'upsert',1)").bind('fixture-chunk-'+n)]}};
  }};
}
async function setup(t,adapter,clock=()=>Date.parse('2026-12-01T00:00:00Z')) {
  const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1'}});t.after(()=>f.close());
  t.mock.method(Date,'now',clock);f.sqlite.function('unixepoch',{varargs:true},()=>clock()/1000);
  await enrollRefreshSource(f.env,{source:'fixture',kind:'fake',binding,cursorFormat:'fixture-v1',cursor:'0',bridgeVersion:'fixture-v1',mode:'cloud'});
  const worker=createWorker({refreshAdapters:{fake:adapter}});
  return {...f,worker};
}
async function scheduled(f) {
  const pending=[];
  await f.worker.scheduled({cron:'*/15 * * * *'},f.env,{waitUntil(p){pending.push(p);}});
  assert.equal(pending.length,1,'actual deployed scheduled entry registered the work');await Promise.all(pending);
}
test('real scheduled entry commits document, debt and cursor; a second scheduled delta persists',async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('network prohibited'));
  let clock=Date.parse('2026-12-01T00:00:00Z');
  const counter={reads:0},f=await setup(t,documentAdapter(counter),()=>clock);
  // Disable only the independent derived provider so pending debt remains observable.
  f.env.AI={run(){throw Error('synthetic index unavailable');}};
  await scheduled(f);
  assert.equal(counter.reads,1);assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,1);
  assert.equal(f.first("SELECT count(*) n FROM vector_outbox").n,1);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'1');
  clock+=900000;await scheduled(f);assert.equal(counter.reads,2);
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,2);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'2');
  assert.equal(f.first('SELECT count(*) n FROM refresh_commit_guard').n,0);
});
test('item debt failure atomically rolls back document, marker and covered cursor',async t=>{
  const counter={reads:0},f=await setup(t,documentAdapter(counter,{failDebt:true}));await scheduled(f);
  assert.equal(counter.reads,1);assert.ok(f.seen.sql.some(sql=>/missing_fixture_table/.test(sql)));
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,0);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'0');
  assert.equal(f.first('SELECT count(*) n FROM refresh_commit_guard').n,0);
});
test('actual private owner route returns ownership with independent read-back, after switch is off',async t=>{
  const counter={reads:0},f=await setup(t,documentAdapter(counter));await scheduled(f);
  delete f.env.CLOUD_GOOGLE_ENABLED;
  const pending=[];
  const request=(url,options)=>f.worker.fetch(new Request(url,options),f.env,{waitUntil:p=>pending.push(p)});
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request});
  const before=f.seen.sql.length;
  const state=await client.returnToLaptop('fixture');
  assert.equal(state.mode,'laptop');assert.equal(state.cursor,'1');assert.equal(state.leased,false);
  assert.ok(f.seen.sql.slice(before).filter(sql=>/SELECT \* FROM refresh_sources/.test(sql)).length>=2);
  const unauthorized=await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/refresh-owner?source=fixture'),f.env,{});
  assert.equal(unauthorized.status,401);assert.match(unauthorized.headers.get('Cache-Control'),/no-store/);
});

import { laptopOwnershipRunner } from '../../operations/refresh-ownership.mjs';
import { runDailyRefresh } from '../../operations/daily-refresh-run.mjs';
test('return followed by the actual laptop daily path preserves cursor and exact document set',async t=>{
  let clock=Date.parse('2026-12-01T00:00:00Z');
  const counter={reads:0},adapter=documentAdapter(counter),f=await setup(t,adapter,()=>clock);
  await scheduled(f);assert.equal(counter.reads,1);
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,
    request:(url,options)=>f.worker.fetch(new Request(url,options),f.env,{waitUntil(){}})});
  const saved=await client.returnToLaptop('fixture');
  assert.equal(saved.cursor,'1');clock+=1;
  let laptop=0,legacy=0;
  const runSource=laptopOwnershipRunner({client,bridges:{fake:{...adapter,async run({state}){
    laptop++;assert.equal(state.cursor,'1');return runRefreshSource(f.env,'fixture','laptop',adapter);
  }}},legacy:()=>{legacy++;throw Error('old loader must remain fenced');}});
  const plan={ready:true,enabled:true,identity:{id:'v1-fixture'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:45,
    sources:[{key:'gmail',run_key:'gmail',source_names:['fixture'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const result=await runDailyRefresh({plan,runSource,now:()=>new Date(clock),lockNow:()=>0,
    acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:async()=>({fixture:{last_successful_run_at:new Date(f.first("SELECT last_success_at FROM refresh_sources WHERE source='fixture'").last_success_at).toISOString()}})});
  assert.equal(result.sources[0].status,'complete');assert.equal(laptop,1);assert.equal(legacy,0);assert.equal(counter.reads,2);
  assert.deepEqual(f.rows("SELECT source_id FROM documents WHERE source='fixture' ORDER BY source_id").map(x=>x.source_id),['fixture-1','fixture-2']);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'2');
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
});

import { recoveryExportTables,RECOVERY_DURABLE_TABLES,V048_RECOVERY_DURABLE_TABLES } from '../../operations/cloudflare-recovery-adapter.mjs';
test('portable recovery never resurrects ownership or a live commit capability',()=>{
  const inventory=RECOVERY_DURABLE_TABLES,exported=recoveryExportTables([{version:85}]);
  assert.ok(inventory.includes('documents'));assert.ok(exported.includes('documents'));
  for(const table of ['refresh_sources','refresh_items','refresh_run_lock','refresh_commit_guard','refresh_progress']){
    assert.ok(inventory.includes(table));assert.ok(!exported.includes(table));
    assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes(table));
  }
});

import { createLaptopRefreshBridge } from '../../operations/laptop-refresh-bridge.mjs';
test('the laptop daily reader resumes through private Worker RPC without a D1 handle',async t=>{
  const counter={reads:0},adapter=documentAdapter(counter);let builds=0,localReads=0;
  adapter.fromLaptop=async(proposal,state)=>{
    builds++;assert.equal(proposal.from,state.cursor);
    return documentAdapter({reads:0}).next({cursor:state.cursor,budget:{page(){}}});
  };
  let clock=Date.parse('2026-12-01T00:00:00Z');const f=await setup(t,adapter,()=>clock);await scheduled(f);
  const calls=[];
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request:async(url,options)=>{
    calls.push({path:new URL(url).pathname,action:options.body?JSON.parse(options.body).action:'read'});
    return f.worker.fetch(new Request(url,options),f.env,{waitUntil(){}});
  }});
  const returned=await client.returnToLaptop('fixture');assert.equal(returned.cursor,'1');clock++;
  const localAdapter={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor,budget}){
    localReads++;budget.page();assert.equal(cursor,'1');
    return {proposal:{from:cursor},nextCursor:'2',complete:true,textBytes:64,chunks:1};
  }};
  const bridge=createLaptopRefreshBridge({client,adapter:localAdapter,now:()=>0});
  const runSource=laptopOwnershipRunner({client,bridges:{fake:bridge},now:()=>clock,legacy:()=>assert.fail('unfenced loader')});
  const plan={ready:true,enabled:true,identity:{id:'v1-rpc-fixture'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:45,
    sources:[{key:'gmail',run_key:'gmail',source_names:['fixture'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const result=await runDailyRefresh({plan,runSource,now:()=>new Date(clock),lockNow:()=>0,acquireLock:()=>({assertOwned(){},release(){}}),
    readFreshness:async()=>({fixture:{last_successful_run_at:new Date(f.first("SELECT last_success_at FROM refresh_sources WHERE source='fixture'").last_success_at).toISOString()}})});
  assert.equal(result.sources[0].status,'complete');assert.equal(localReads,1);assert.equal(builds,1);
  assert.deepEqual(calls.filter(x=>x.path.endsWith('refresh-laptop')).map(x=>x.action),['claim','unit','finish']);
  assert.deepEqual(f.rows("SELECT source_id FROM documents WHERE source='fixture' ORDER BY source_id").map(x=>x.source_id),['fixture-1','fixture-2']);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
  assert.equal(f.first("SELECT lease_id FROM refresh_sources WHERE source='fixture'").lease_id,null);
});

async function rpcFixture(t,clock=()=>Date.parse('2026-12-01T00:00:00Z')) {
  const counter={reads:0,builds:0},adapter=documentAdapter(counter);
  adapter.fromLaptop=async(proposal,state)=>{
    counter.builds++;assert.equal(proposal.from,state.cursor);
    return documentAdapter({reads:0}).next({cursor:state.cursor,budget:{page(){}}});
  };
  const f=await setup(t,adapter,clock);
  let drop=false,lost=0;
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request:async(url,options)=>{
    const response=await f.worker.fetch(new Request(url,options),f.env,{waitUntil(){}});
    if(drop && JSON.parse(options.body||'{}').action==='unit' && !lost++){return Response.json({code:'unavailable'},{status:503});}
    return response;
  }});
  await client.returnToLaptop('fixture');
  return {...f,client,counter,dropReply(){drop=true;}};
}
test('RPC source lease excludes a second laptop claim and fences a late unit after return',async t=>{
  const f=await rpcFixture(t),state=await f.client.read('fixture');
  const owned=await f.client.claimLaptop('fixture',state);const before=f.seen.sql.length;
  await assert.rejects(f.client.claimLaptop('fixture',state));
  assert.ok(f.seen.sql.slice(before).some(sql=>/SELECT \* FROM refresh_sources/.test(sql)));
  assert.equal(f.first("SELECT lease_id FROM refresh_sources WHERE source='fixture'").lease_id,owned.leaseId);
  await f.client.returnToLaptop('fixture');const reads=f.seen.sql.length;
  await assert.rejects(f.client.coverLaptop('fixture',owned,{from:'0'}));
  assert.ok(f.seen.sql.length>reads);assert.equal(f.counter.builds,0);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
  const next=await f.client.claimLaptop('fixture',await f.client.read('fixture'));
  assert.equal((await f.client.coverLaptop('fixture',next,{from:'0'})).outcome,'committed');
  await f.client.finishLaptop('fixture',next,{failed:false});assert.equal(f.counter.builds,1);
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,1);
});
test('RPC response loss preserves the covered cursor and the next local bridge run has no duplicate',async t=>{
  let clock=Date.parse('2026-12-01T00:00:00Z');const f=await rpcFixture(t,()=>clock);f.dropReply();let reads=0;
  const adapter={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor,budget}){
    reads++;budget.page();return {proposal:{from:cursor},nextCursor:String(Number(cursor)+1),complete:true,textBytes:64,chunks:1};
  }};
  const bridge=createLaptopRefreshBridge({client:f.client,adapter,now:()=>0}),lease={assertOwned(){}};
  await assert.rejects(bridge.run({state:await f.client.read('fixture'),lease}));
  assert.equal(reads,1);assert.equal(f.counter.builds,1);assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'1');
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,1);
  clock+=2000;
  assert.equal((await bridge.run({state:await f.client.read('fixture'),lease})).status,'complete');
  assert.equal(reads,2);assert.equal(f.counter.builds,2);
  assert.deepEqual(f.rows("SELECT source_id FROM documents WHERE source='fixture' ORDER BY source_id").map(x=>x.source_id),['fixture-1','fixture-2']);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
});
test('RPC rejects oversized or SQL-bearing proposals before its builder; healthy control commits',async t=>{
  const f=await rpcFixture(t),owned=await f.client.claimLaptop('fixture',await f.client.read('fixture'));
  const send=body=>f.post('/api/admin/brain/refresh-laptop',body,{'X-Admin-Key':f.env.ADMIN_KEY});
  const body={source:'fixture',action:'unit',leaseId:owned.leaseId,generation:owned.generation,proposal:{from:'0'}};
  assert.equal((await send({...body,sql:'DELETE FROM write_barrier'})).status,400);
  assert.equal((await send({...body,proposal:'x'.repeat(1024*1024+1)})).status,413);
  assert.equal(f.counter.builds,0);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
  assert.equal(f.first('SELECT state FROM write_barrier WHERE id=1').state,'open');
  assert.equal((await f.client.coverLaptop('fixture',owned,{from:'0'})).outcome,'committed');assert.equal(f.counter.builds,1);
  await f.client.finishLaptop('fixture',owned,{failed:false});
});
test('RPC requires the owner key and a registered reviewed bridge builder',async t=>{
  const counter={reads:0},f=await setup(t,documentAdapter(counter));
  const noKey=await f.post('/api/admin/brain/refresh-laptop',{source:'fixture',action:'claim'});
  assert.equal(noKey.status,401);
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request:(url,options)=>f.worker.fetch(new Request(url,options),f.env,{waitUntil(){}})});
  await client.returnToLaptop('fixture');const before=f.seen.sql.length;
  await assert.rejects(client.claimLaptop('fixture',await client.read('fixture')));
  assert.ok(f.seen.sql.length>before);assert.equal(f.first("SELECT lease_id FROM refresh_sources WHERE source='fixture'").lease_id,null);
});
test('paused Worker laptop admission performs no D1 work; active control can claim and commit',async t=>{
  const f=await rpcFixture(t),state=await f.client.read('fixture');
  f.env.VECTOR_DRAIN_MODE='paused-for-upgrade';const before=f.seen.sql.length;
  const response=await f.post('/api/admin/brain/refresh-laptop',{source:'fixture',action:'claim',expected:state},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status,503);assert.equal((await response.json()).code,'paused');assert.equal(f.seen.sql.length,before);
  delete f.env.VECTOR_DRAIN_MODE;
  const owned=await f.client.claimLaptop('fixture',state);
  assert.equal((await f.client.coverLaptop('fixture',owned,{from:'0'})).outcome,'committed');
  await f.client.finishLaptop('fixture',owned,{failed:false});assert.equal(f.counter.builds,1);
});
test('in-flight scheduled cloud work loses its fence before the RPC laptop can resume',async t=>{
  const counter={reads:0},adapter=documentAdapter(counter);let entered,release,localReads=0,builds=0;
  const entry=new Promise(ok=>entered=ok),pause=new Promise(ok=>release=ok),cloudNext=adapter.next;
  adapter.next=async args=>{entered();await pause;return cloudNext(args);};
  adapter.fromLaptop=async(proposal,state)=>{builds++;assert.equal(proposal.from,state.cursor);return documentAdapter({reads:0}).next({cursor:state.cursor,budget:{page(){}}});};
  const f=await setup(t,adapter);const pending=[];
  await f.worker.scheduled({},f.env,{waitUntil:p=>pending.push(p)});await entry;
  const client=createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,
    request:(url,options)=>f.worker.fetch(new Request(url,options),f.env,{waitUntil(){}})});
  const local={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor,budget}){
    localReads++;budget.page();return {proposal:{from:cursor},nextCursor:'1',complete:true,textBytes:64,chunks:1};
  }};
  const bridge=createLaptopRefreshBridge({client,adapter:local,now:()=>0}),lease={assertOwned(){}};
  try {
    const before=f.seen.sql.length;
    await assert.rejects(bridge.run({state:await client.read('fixture'),lease}));
    assert.ok(f.seen.sql.length>before);assert.equal(localReads,0);assert.equal(builds,0);
    await client.returnToLaptop('fixture');
    assert.equal((await bridge.run({state:await client.read('fixture'),lease})).status,'complete');
    assert.equal(localReads,1);assert.equal(builds,1);
  } finally {release();await Promise.all(pending);}
  assert.equal(counter.reads,1,'late cloud reader completed and reached its fenced commit');
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='fixture'").n,1);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,1);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'1');
  assert.ok(f.seen.sql.some(sql=>/AS refresh_guard/.test(sql)));
});
test('a completed cloud window waits fifteen database-clock minutes before another provider poll',async t=>{
  let clock=Date.parse('2026-12-01T00:00:00Z');const counter={reads:0},f=await setup(t,documentAdapter(counter),()=>clock);
  await scheduled(f);const before=f.seen.sql.length;await scheduled(f);assert.equal(counter.reads,1);
  assert.ok(f.seen.sql.slice(before).some(sql=>/refresh_sources.*next_cloud_at/s.test(sql)));
  clock+=900000;await scheduled(f);assert.equal(counter.reads,2);
  assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='fixture'").cursor,'2');
});

async function googleRefreshQueue(t,progressHold) {
  const f = await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1'}});
  t.after(() => f.close());
  const clock = {now:Date.parse('2026-12-01T00:00:00Z')};
  t.mock.method(Date,'now',() => clock.now);
  f.sqlite.function('unixepoch',{varargs:true},() => clock.now / 1000);
  const config = (kind,cursor,cursorFormat,bridgeVersion=cursorFormat) =>
    ({source:kind,kind,binding:'synthetic-'+kind,cursor,cursorFormat,bridgeVersion,mode:'cloud'});
  const inputs = [
    config('drive',initialDriveCursor(),DRIVE_CURSOR_FORMAT),
    config('calendar',initialCalendarCursor(),CALENDAR_REFRESH_FORMAT),
    config('gmail',gmailRefreshCursor('101'),GMAIL_CURSOR_FORMAT,GMAIL_BRIDGE_VERSION),
  ];
  const calls = [];
  let failing = true;
  const adapters = Object.fromEntries(inputs.map(input => [input.kind,{...input,async next({cursor}) {
    calls.push(input.kind);
    if (failing && input.kind !== 'gmail') throw Object.assign(new Error('synthetic provider failure'),{progressHold});
    return {complete:true,nextCursor:cursor};
  }}]));
  await enrollRefreshSources(f.env,inputs,[]);
  const providers = ['drive','calendar'];
  for (let i=0; i<3; i++) {
    clock.now += 60_000;
    for (const kind of providers)
      assert.equal((await runRefreshSource(f.env,kind,'cloud',adapters[kind])).failed,1);
  }
  const held = await Promise.all(providers.map(kind => sourceState(f.env,kind)));
  for (const row of held) {
    assert.equal(row.outcome,'held');
    assert.equal(row.attempts,3);
    if (!progressHold) assert.equal(row.next_attempt_at,clock.now + 6*60*60_000);
  }
  clock.now += 60_000;
  assert.equal((await runRefreshSource(f.env,'gmail','cloud',adapters.gmail)).code,'complete');
  const due = (await sourceState(f.env,'gmail')).next_cloud_at;
  assert.equal(due,clock.now + 15*60_000);
  failing = false;
  calls.length = 0;
  return {clock,calls,due,held,env:f.env,run:() => runCloudRefresh(f.env,{adapters})};
}

test('due Gmail gets the first cloud turn after two stalled sources are re-enrolled',async t => {
  const {clock,calls,due,held,env,run} = await googleRefreshQueue(t);
  await enrollRefreshSources(env,[],[],held.map(row => ({...row,nextBinding:row.binding})));
  for (const prior of held) {
    const row = await sourceState(env,prior.source);
    assert.equal(row.outcome,'ready');
    assert.equal(row.attempts,0);
    assert.equal(row.next_attempt_at,0);
    assert.equal(row.next_cloud_at,0);
    const progress = JSON.parse(row.progress_receipt);
    assert.equal(progress.reason_code,'stalled');
    assert.equal(progress.next_retry_at - clock.now,359*60_000);
  }
  clock.now = due;
  const turns = [];
  for (let i=0; i<3; i++) {
    clock.now += 60_000;
    const result = await run();
    turns.push([result.sources,result.code,result.failed]);
  }
  assert.deepEqual(calls,['gmail'],JSON.stringify(turns));
  assert.equal((await sourceState(env,'gmail')).last_success_at,due + 60_000);
  assert.deepEqual(turns,[[1,'complete',0],[0,'unmanaged',0],[0,'unmanaged',0]]);
});

test('held sources with three attempts recover at the progress deadline and never earlier',async t => {
  const {clock,calls,held,run} = await googleRefreshQueue(t);
  const retry = JSON.parse(held[0].progress_receipt).next_retry_at;
  assert.equal(retry,held[1].next_attempt_at);
  clock.now = retry - 1;
  assert.equal((await run()).sources,1);
  assert.deepEqual(calls,['gmail']);
  clock.now = retry;
  const result = await run();
  assert.equal(result.sources,2);
  assert.equal(result.code,'complete');
  assert.deepEqual(calls,['gmail','calendar','drive']);
});

test('Gmail gets all three due turns ahead of two exhausted sources without scheduled recovery',async t => {
  const {clock,calls,due,held,run} = await googleRefreshQueue(t,'unreadable');
  for (const row of held) {
    assert.ok(row.next_attempt_at <= clock.now);
    assert.equal(JSON.parse(row.progress_receipt).next_retry_at,null);
  }
  clock.now = due - 1;
  assert.equal((await run()).sources,0);
  for (let i=0; i<3; i++) {
    clock.now = due + i*15*60_000;
    const result = await run();
    assert.equal(result.sources,1);
    assert.equal(result.code,'complete');
  }
  assert.deepEqual(calls,['gmail','gmail','gmail']);
});
