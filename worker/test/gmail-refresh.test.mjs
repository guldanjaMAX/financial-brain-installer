import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductFixture } from './product-contract-fixture.mjs';
import { createWorker } from '../src/index.js';
import { handleGoogleConsent } from '../src/lib/google-consent.js';
import { enrollRefreshSource } from '../src/lib/refresh-runner.js';
import { createRefreshClient, laptopOwnershipRunner, cmdCloudRefresh } from '../../operations/refresh-ownership.mjs';
import { runDailyRefresh } from '../../operations/daily-refresh-run.mjs';

const START=Date.parse('2026-12-01T00:00:00Z'), BASE='https://brain.invalid';
const adapterModule=()=>import('../src/lib/gmail-refresh.js');
const message=id=>({id,labelIds:['INBOX'],internalDate:String(START),payload:{mimeType:'text/plain',
  headers:[{name:'Subject',value:'Synthetic evidence'}],body:{data:Buffer.from('Synthetic service cost is USD 42 for December 2026.').toString('base64url')}}});
async function setup(t,{count=3,off=false,beforeEnroll}={}) {
  let clock=START;
  t.mock.method(Date,'now',()=>clock);
  const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',
    GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:randomBytes(24).toString('hex'),
    GOOGLE_TOKEN_SEAL_KEY:randomBytes(32).toString('base64'),GOOGLE_OAUTH_REDIRECT_URI:BASE+'/api/oauth/google/callback'}});
  t.after(()=>f.close()); f.sqlite.function('unixepoch',{varargs:true},()=>clock/1000);
  f.raw("INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at) VALUES('fixture-owner','{}',-7,0,'Owner',1)");
  const cookie=(await f.mintSessionCookie(f.env,1,{grantId:null,credentialId:'fixture-owner'})).split(';')[0];
  const consent=async(path,options={},fetchImpl)=>{
    const req=new Request(BASE+'/api/oauth/google'+path,options),url=new URL(req.url);
    return handleGoogleConsent(f.env,req,url,url.pathname,{fetchImpl});
  };
  const started=await consent('/start',{method:'POST',headers:{Cookie:cookie,'X-Brain-App':'1'}});
  assert.equal(started.status,200);
  const state=new URL((await started.json()).authorization_url).searchParams.get('state');
  let exchanges=0;const access=randomBytes(24).toString('hex');
  const response=await consent('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:started.headers.get('set-cookie').split(';')[0]}},async url=>{
    if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
    exchanges++; return Response.json({access_token:access,refresh_token:randomBytes(24).toString('hex'),
      token_type:'Bearer',expires_in:3600,scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly'});
  });
  assert.equal(response.status,303);assert.equal(exchanges,1,'real sealed consent path reached');
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_complete_sweep_at) VALUES('gmail','gmail','ready','2026-12-01','2026-12-01')");
  await beforeEnroll?.(f);
  const mod=await adapterModule();
  const binding=await mod.gmailRefreshBinding(f.env,{source:'gmail',mailbox:'fixture@example.invalid'});
  await enrollRefreshSource(f.env,{source:'gmail',kind:'gmail',binding,cursorFormat:mod.GMAIL_CURSOR_FORMAT,
    bridgeVersion:mod.GMAIL_BRIDGE_VERSION,cursor:mod.gmailRefreshCursor('100'),mode:'cloud'});
  const calls=[];let fail=null,beforeMessage=null,responseOverride=null;
  const transport=async(url,options)=>{
    const u=new URL(url);calls.push(u.pathname);
    assert.equal(u.origin,'https://gmail.googleapis.com');assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');
    assert.ok([`Bearer ${access}`,'Bearer fixture-local-token'].includes(options.headers.Authorization),
      'fake Google requires the expected sealed-cloud or independent local credential');
    if(responseOverride){const override=await responseOverride(u,options);if(override)return override;}
    if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'200'});
    if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[{messagesAdded:Array.from({length:count},(_,i)=>({message:{id:'m'+(i+1)}}))}]});
    const id=u.pathname.split('/').at(-1);await beforeMessage?.(id);
    if(fail===id)return new Response(null,{status:503});
    return Response.json(message(id));
  };
  t.mock.method(globalThis,'fetch',transport);
  const worker=createWorker();
  const client=createRefreshClient({base:BASE,adminKey:f.env.ADMIN_KEY,request:(url,options)=>worker.fetch(new Request(url,options),f.env,{waitUntil(){}})});
  if(off)delete f.env.CLOUD_GOOGLE_ENABLED;
  const scheduled=async()=>{const pending=[];await worker.scheduled({cron:'*/15 * * * *'},f.env,{waitUntil:p=>pending.push(p)});
    assert.equal(pending.length,1,'real scheduled entry reached');await Promise.all(pending);};
  const saved=()=>f.first("SELECT * FROM refresh_sources WHERE source='gmail'");
  const docs=()=>f.rows("SELECT source_id,content_hash FROM documents WHERE source='gmail' ORDER BY source_id");
  return {...f,mod,binding,worker,client,calls,transport,scheduled,saved,docs,advance:ms=>clock+=ms,
    fail:id=>{fail=id;},beforeMessage:fn=>{beforeMessage=fn;},respond:fn=>{responseOverride=fn;},clock:()=>clock};
}

test('production scheduled registry imports Gmail text, canonical chunks, debt and a durable cursor',async t=>{
  const f=await setup(t);f.env.AI={run(){throw Error('synthetic index unavailable');}};
  await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,1);
  assert.equal(f.docs().length,3);assert.equal(f.first("SELECT count(*) n FROM chunks WHERE source='gmail'").n,3);
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,3);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.saved().outcome,'complete');assert.ok(f.seen.sql.some(x=>/AS refresh_guard/.test(x)));
  assert.equal(f.first("SELECT status FROM sources WHERE name='gmail'").status,'ready');
});
test('a failed message retains covered progress; a fresh invocation resumes with no duplicate documents',async t=>{
  const f=await setup(t);f.fail('m2');await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m2')).length,1);assert.equal(f.docs().length,1);
  const cursor=JSON.parse(f.saved().cursor);assert.equal(cursor.history,'100');assert.equal(cursor.pending.ids[0],'m2');
  assert.equal(f.first("SELECT status FROM sources WHERE name='gmail'").status,'error');
  f.fail(null);f.advance(5000);await f.scheduled();
  assert.equal(f.docs().length,3);assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,3);
});
test('two real scheduled runners race and only the leased runner contacts Gmail',async t=>{
  const f=await setup(t);let entered,release;
  const entry=new Promise(ok=>entered=ok),pause=new Promise(ok=>release=ok);
  f.beforeMessage(async id=>{if(id==='m1'){entered();await pause;}});
  const first=f.scheduled();t.after(()=>release());await Promise.race([entry,first.then(()=>{throw Error('runner ended before the message decision');})]);const calls=f.calls.length,guards=f.seen.sql.filter(x=>/AS refresh_guard/.test(x)).length;
  await f.scheduled();assert.equal(f.calls.length,calls);
  assert.ok(f.seen.sql.filter(x=>/AS refresh_guard/.test(x)).length>guards);
  release();await first;assert.equal(f.docs().length,3);
});
test('switch off reaches the scheduled entry without any Gmail or refresh SQL',async t=>{
  const f=await setup(t,{off:true}),before=f.seen.sql.length;
  let decisions=0;Object.defineProperty(f.env,'CLOUD_GOOGLE_ENABLED',{configurable:true,get(){decisions++;return undefined;}});
  await f.scheduled();assert.equal(f.calls.length,0);assert.equal(f.docs().length,0);
  assert.ok(decisions>0,'the actual switch decision was reached');
  assert.equal(f.seen.sql.slice(before).filter(x=>/refresh_sources|refresh_run_lock/.test(x)).length,0);
});
test('the real return command and laptop daily bridge continue from the exact cloud page checkpoint',async t=>{
  const f=await setup(t,{count:15});await f.scheduled();assert.ok(f.docs().length>0 && f.docs().length<15);
  const cursor=f.saved().cursor;f.advance(1);let returned=0;
  assert.equal(await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>f.client,write(){returned++;}}),0);
  assert.equal(returned,1);assert.equal(f.saved().cursor,cursor);delete f.env.CLOUD_GOOGLE_ENABLED;
  const {createGmailLaptopBridge}=await import('../../operations/gmail-refresh-bridge.mjs');
  const bridge=await createGmailLaptopBridge({client:f.client,state:await f.client.read('gmail'),transport:f.transport,
    tokenProvider:async()=> 'fixture-local-token',now:()=>0});
  let legacy=0;
  const runSource=laptopOwnershipRunner({client:f.client,bridges:{gmail:bridge},legacy:()=>{legacy++;assert.fail('unfenced loader');}});
  const plan={ready:true,enabled:true,identity:{id:'v1-gmail'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:45,
    sources:[{key:'gmail',run_key:'gmail',source_names:['gmail'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const result=await runDailyRefresh({plan,runSource,now:()=>new Date(f.clock()),lockNow:()=>0,
    acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:async()=>{const {sourceInventory}=await import('../src/lib/store-d1.js');const rows=(await sourceInventory(f.env,{now:f.clock()})).rows;return Object.fromEntries(rows.map(r=>[r.name,{kind:r.kind,last_successful_run_at:r.receipt.last_successful_run_at,latest_run:r.receipt.latest_run}]));}});
  assert.equal(result.sources[0].status,'complete',JSON.stringify(result.sources));assert.equal(legacy,0);assert.equal(f.docs().length,15);
  assert.equal(new Set(f.docs().map(x=>x.source_id)).size,15);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1,'covered cloud message is never reread');
});

test('atomic preparation cannot cover a revision whose canonical finalizer made no verified write',async t=>{
  const f=await setup(t,{count:1,beforeEnroll:f=>f.raw(`INSERT INTO documents(doc_uid,source,source_id,ingested_at,content_hash,deleted_at)
    VALUES('gmail:m1','gmail','m1',1,'synthetic-old',1)`)});
  await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1,'real reader reached the candidate revision');
  assert.ok(f.seen.sql.some(x=>/UPDATE documents SET content_hash/.test(x)),'canonical finalization decision reached');
  assert.equal(JSON.parse(f.saved().cursor).history,'100');
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
  assert.equal(f.first("SELECT content_hash FROM documents WHERE doc_uid='gmail:m1'").content_hash,'synthetic-old');
});

test('response loss after the committed document resumes from D1 without repeating the message',async t=>{
  const f=await setup(t),batch=f.env.DB.batch;let lost=0;
  f.env.DB.batch=async statements=>{
    const result=await batch(statements);
    if(!lost && statements.some(s=>/INSERT INTO documents/.test(s.sql))){lost++;throw Error('synthetic receipt loss');}
    return result;
  };
  await f.scheduled();assert.equal(lost,1);assert.equal(f.docs().length,1);
  assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m2');
  f.advance(5000);await f.scheduled();assert.equal(f.docs().length,3);
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,3);
});

test('a failed record/debt transaction keeps its message and covered history pending',async t=>{
  const f=await setup(t);f.control.failOn=/INSERT INTO vector_outbox/;
  await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);assert.equal(f.docs().length,0);
  assert.ok(f.seen.sql.some(x=>/INSERT INTO vector_outbox/.test(x)));
  assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m1');
  f.control.failOn=null;f.advance(5000);await f.scheduled();assert.equal(f.docs().length,3);
});

for(const change of ['consent','scope','installation','owner-removal'])test(`${change} changes between preparation and commit roll the entire unit back`,async t=>{
  const f=await setup(t),batch=f.env.DB.batch;let reached=0;
  f.env.DB.batch=async statements=>{
    if(!reached && statements.some(s=>/INSERT INTO documents/.test(s.sql))) {
      reached++;
      if(change==='consent')f.raw("UPDATE google_cloud_connections SET state_hash='synthetic-new-consent'");
      if(change==='scope')f.raw("UPDATE google_cloud_connections SET scopes='https://mail.google.com/'");
      if(change==='installation')f.raw("UPDATE install_state SET installed_at='2026-12-02'");
      if(change==='owner-removal')f.raw("INSERT INTO owner_removals(family_uid,source,provider_id,removed_at,run_id,reason) VALUES('gmail:m1','gmail','m1',1,'fixture-run','owner_removal')");
    }
    return batch(statements);
  };
  await f.scheduled();assert.equal(reached,1);assert.equal(f.docs().length,0);
  assert.equal(JSON.parse(f.saved().cursor).history,'100');assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m1');
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
});

test('durable page continuation stops after two pages and completes the next invocation',async t=>{
  const f=await setup(t,{count:1});
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'300',history:[{messagesAdded:[{message:{id:'p'+(u.searchParams.get('pageToken')??'1')}}]}],
    ...(u.searchParams.get('pageToken')==='3'?{}:{nextPageToken:u.searchParams.get('pageToken')==='2'?'3':'2'})}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,2);
  assert.equal(f.docs().length,2);assert.equal(JSON.parse(f.saved().cursor).history,'100');
  assert.equal(JSON.parse(f.saved().cursor).pageToken,'3');
  f.advance(1);await f.scheduled();assert.equal(f.docs().length,3);
  assert.equal(JSON.parse(f.saved().cursor).history,'300');assert.equal(f.calls.filter(x=>x.endsWith('/p1')).length,1);
});

for(const failure of ['expired-history','quota','missing-labels','wrong-mailbox'])test(`${failure} reaches the provider decision, retains history and leaves a visible source gap`,async t=>{
  const f=await setup(t,{count:1});
  f.respond(u=>{
    if(failure==='wrong-mailbox' && u.pathname.endsWith('/profile'))return Response.json({emailAddress:'other@example.invalid',historyId:'200'});
    if(u.pathname.endsWith('/history')) {
      if(failure==='expired-history')return new Response(null,{status:404});
      if(failure==='quota')return new Response(null,{status:429});
    }
    if(u.pathname.endsWith('/m1')) {
      const m=message('m1');
      if(failure==='attachments')m.payload={parts:[{filename:'synthetic.bin',body:{attachmentId:'synthetic',size:1}}]};
      if(failure==='missing-labels')delete m.labelIds;
      return Response.json(m);
    }
  });
  await f.scheduled();assert.ok(f.calls.length>0);assert.equal(f.docs().length,0);
  const decision=failure==='wrong-mailbox'?'/profile':['expired-history','quota'].includes(failure)?'/history':'/m1';
  assert.equal(f.calls.filter(x=>x.endsWith(decision)).length,1,'the specified provider decision was reached');
  assert.equal(JSON.parse(f.saved().cursor).history,'100');
  const {freshnessReport}=await import('../src/lib/store-d1.js');
  const source=(await freshnessReport(f.env,{now:f.clock()})).sources.find(x=>x.name==='gmail');
  const expected={
    'expired-history':/history checkpoint is no longer available.*reviewed history reconciliation/i,
    quota:/source asked the brain to wait/i,
    'missing-labels':/unfinished messages or pages/i,
    'wrong-mailbox':/source needs to be connected/i,
  };
  assert.equal(source.state,'broken');assert.match(source.reason,expected[failure]);
});

test('a duplicate history replay preserves the document and chunk identities without extra debt',async t=>{
  const f=await setup(t);await f.scheduled();const original=f.docs();
  const chunks=f.rows("SELECT chunk_uid FROM chunks WHERE source='gmail' ORDER BY chunk_uid");
  f.advance(900000);await f.scheduled();
  assert.deepEqual(f.docs(),original);assert.deepEqual(f.rows("SELECT chunk_uid FROM chunks WHERE source='gmail' ORDER BY chunk_uid"),chunks);
  assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,3);
  assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,2);
});

test('the next scheduled delta adds only the new document and a quiet check preserves the set',async t=>{
  const f=await setup(t);await f.scheduled();assert.equal(f.docs().length,3);
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'201',history:u.searchParams.get('startHistoryId')==='200'
    ?[{messagesAdded:[{message:{id:'m4'}}]}]:[]}):null);
  f.advance(900000);await f.scheduled();assert.equal(f.docs().length,4);
  assert.equal(f.calls.filter(x=>x.endsWith('/m4')).length,1);assert.equal(JSON.parse(f.saved().cursor).history,'201');
  f.advance(900000);await f.scheduled();assert.equal(f.docs().length,4);
  assert.equal(f.calls.filter(x=>x.endsWith('/m4')).length,1);
  const {sourceInventory}=await import('../src/lib/store-d1.js');
  const row=(await sourceInventory(f.env,{now:f.clock()})).rows.find(x=>x.name==='gmail');
  assert.equal(row.receipt.latest_run.provider_check_complete,true);assert.equal(row.receipt.latest_run.outcome,'empty');
  assert.equal(row.receipt.latest_run.files_seen,0);assert.equal(row.receipt.last_check_at,new Date(f.clock()).toISOString());
});

test('switch-back fences an in-flight Gmail read while the actual local bridge completes it once',async t=>{
  const f=await setup(t);let entered,release,reached=0;
  const entry=new Promise(ok=>entered=ok),pause=new Promise(ok=>release=ok);
  f.beforeMessage(async id=>{if(id==='m1' && !reached++){entered();await pause;}});
  const cloud=f.scheduled();t.after(()=>release());
  await Promise.race([entry,cloud.then(()=>{throw Error('cloud ended before read decision');})]);
  const before=f.saved().cursor;await f.client.returnToLaptop('gmail');assert.equal(f.saved().cursor,before);
  const {createGmailLaptopBridge}=await import('../../operations/gmail-refresh-bridge.mjs');
  const local=await createGmailLaptopBridge({client:f.client,state:await f.client.read('gmail'),transport:f.transport,tokenProvider:async()=> 'fixture-local-token',now:()=>0});
  assert.equal((await local.run({state:await f.client.read('gmail'),lease:{assertOwned(){}}})).status,'complete');
  release();await cloud;assert.ok(reached>=2,'both real readers reached the interrupted item');
  assert.equal(f.docs().length,3);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,3);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');assert.equal(f.saved().mode,'laptop');
});

test('revoked consent before a new run leaves a missing-mail notice without provider calls',async t=>{
  const f=await setup(t);f.raw('UPDATE google_cloud_connections SET token_sealed=NULL');
  const before=f.seen.sql.length;await f.scheduled();
  assert.ok(f.seen.sql.slice(before).some(x=>/google_cloud_connections/.test(x)),'authorization decision reached');
  assert.equal(f.calls.length,0);assert.equal(f.docs().length,0);assert.equal(JSON.parse(f.saved().cursor).history,'100');
  assert.equal(f.first("SELECT stale_reason FROM sources WHERE name='gmail'").stale_reason,'GMAIL_REFRESH_PENDING');
});

test('the production daily CLI selects its Gmail bridge without an injected bridge or source runner',async t=>{
  const f=await setup(t,{count:1});await f.client.returnToLaptop('gmail');
  const home=mkdtempSync(join(tmpdir(),'gmail-daily-cli-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const path=join(home,'brain.json'),manifest={brain:{domain:'fixture.invalid'},operations:{cloud_google_enabled:true},corpora:{gmail:{enabled:true}}};
  writeFileSync(path,JSON.stringify(manifest));
  const {dailyRefreshIdentity}=await import('../../operations/daily-refresh-plan.mjs');
  const {runDailyRefreshCli}=await import('../../operations/daily-refresh-run.mjs');
  const {sourceInventory}=await import('../src/lib/store-d1.js');
  let legacy=0,credentials=0;
  const plan={ready:true,enabled:true,identity:dailyRefreshIdentity(manifest,'fixture'),manifest_path:path,max_runtime_minutes:45,
    sources:[{key:'gmail',run_key:'gmail',source_names:['gmail'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const result=await runDailyRefreshCli(path,{home,platform:'linux',principal:'fixture',silent:true,
    buildPlan:()=>plan,brainModule:{cmdLoad(){legacy++;assert.fail('unfenced legacy ingest');}},
    refreshClient:f.client,gmailRefreshAccess:{transport:f.transport,tokenProvider:async()=>{credentials++;return 'fixture-local-token';},
      loadStore:()=>assert.fail('host credential lookup forbidden'),now:()=>0},
    readUpdateTransaction:()=>null,acquireLock:()=>({assertOwned(){},release(){}}),
    now:()=>new Date(f.clock()),lockNow:()=>0,writeReceipt(){},writeFailureLog(){},
    readFreshness:async()=>Object.fromEntries((await sourceInventory(f.env,{now:f.clock()})).rows.map(r=>[r.name,
      {kind:r.kind,last_successful_run_at:r.receipt.last_successful_run_at,latest_run:r.receipt.latest_run}]))});
  assert.equal(result.sources[0].status,'complete',JSON.stringify(result.sources));
  assert.ok(credentials>0);assert.equal(legacy,0);assert.equal(f.docs().length,1);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

test('a Gmail binding cannot be transplanted onto another source name',async t=>{
  const f=await setup(t);await f.client.returnToLaptop('gmail');
  await enrollRefreshSource(f.env,{source:'other',kind:'gmail',binding:f.binding,cursorFormat:f.mod.GMAIL_CURSOR_FORMAT,
    bridgeVersion:f.mod.GMAIL_BRIDGE_VERSION,cursor:f.mod.gmailRefreshCursor('100'),mode:'cloud'});
  const before=f.seen.sql.length;await f.scheduled();
  assert.ok(f.seen.sql.slice(before).some(x=>/SELECT \* FROM refresh_sources/.test(x)),'source-specific adapter decision reached');
  assert.equal(f.first("SELECT attempts FROM refresh_sources WHERE source='other'").attempts,1,'the production factory was admitted under the source lease');
  assert.equal(f.calls.length,0);assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='other'").n,0);
});

test('new enrollment cannot borrow run counters retained from an earlier recovery',async t=>{
  const f=await setup(t,{beforeEnroll:f=>f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,
    files_seen,docs_added,docs_refused,docs_failed,metrics_version,provider_check_complete)
    VALUES('gmail-v1:gmail:1','gmail','incremental',1,2,1,100,100,0,0,1,1)`)});
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'200',history:[]}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,1);
  const {sourceInventory}=await import('../src/lib/store-d1.js');
  const latest=(await sourceInventory(f.env,{now:f.clock()})).rows.find(x=>x.name==='gmail').receipt.latest_run;
  assert.equal(latest.files_seen,0);assert.equal(latest.docs_added,0);assert.equal(latest.outcome,'empty');
});

test('an unchanged but soft-deleted record cannot be treated as a covered live document',async t=>{
  const f=await setup(t,{count:1,beforeEnroll:async f=>{
    const {readMessage}=await import('../src/lib/cloud-gmail-reader.js'),{storeFor}=await import('../src/lib/store.js');
    const read=await readMessage('m1',{sourceName:'gmail',accessToken:'fixture-token',transport:async()=>Response.json(message('m1'))});
    await storeFor(f.env).ingest(f.env,read.envelope);f.raw("UPDATE documents SET deleted_at=1 WHERE doc_uid='gmail:m1'");
  }});
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.ok(f.seen.sql.some(x=>/refresh_document_readback/.test(x)),'the canonical covered-revision decision was reached');
  assert.equal(JSON.parse(f.saved().cursor).history,'100');assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
});

test('returned laptop reading survives a real cloud disconnect and removal of cloud OAuth settings',async t=>{
  const f=await setup(t);f.fail('m2');await f.scheduled();assert.equal(f.docs().length,1);
  const cursor=f.saved().cursor;await f.client.returnToLaptop('gmail');
  const disconnected=await f.worker.fetch(new Request(BASE+'/api/oauth/google/disconnect',{
    method:'POST',headers:await f.ownerHeaders()}),f.env,{waitUntil(){}});
  assert.equal(disconnected.status,200,'real owner disconnect reached');
  assert.equal(f.first('SELECT count(*) n FROM google_cloud_connections').n,0);
  for(const key of ['CLOUD_GOOGLE_ENABLED','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_TOKEN_SEAL_KEY','GOOGLE_OAUTH_REDIRECT_URI'])delete f.env[key];
  f.fail(null);f.advance(5000);assert.equal(f.saved().cursor,cursor);
  const {createGmailLaptopBridge}=await import('../../operations/gmail-refresh-bridge.mjs');
  const bridge=await createGmailLaptopBridge({client:f.client,state:await f.client.read('gmail'),transport:f.transport,
    tokenProvider:async()=> 'fixture-local-token',loadStore:()=>assert.fail('credential lookup forbidden'),now:()=>0});
  const result=await bridge.run({state:await f.client.read('gmail'),lease:{assertOwned(){}}});
  assert.equal(result.status,'complete');assert.equal(f.docs().length,3);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
});

test('the returned laptop rejects a different local mailbox before reading messages, with a healthy retry',async t=>{
  const f=await setup(t,{count:1});await f.client.returnToLaptop('gmail');delete f.env.CLOUD_GOOGLE_ENABLED;
  f.respond(u=>u.pathname.endsWith('/profile')?Response.json({emailAddress:'other@example.invalid',historyId:'200'}):null);
  const {createGmailLaptopBridge}=await import('../../operations/gmail-refresh-bridge.mjs');
  const make=async()=>createGmailLaptopBridge({client:f.client,state:await f.client.read('gmail'),transport:f.transport,
    tokenProvider:async()=> 'fixture-local-token',loadStore:()=>assert.fail('credential lookup forbidden'),now:()=>0});
  await assert.rejects((await make()).run({state:await f.client.read('gmail'),lease:{assertOwned(){}}}));
  assert.equal(f.calls.filter(x=>x.endsWith('/profile')).length,1);assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,0);
  assert.equal(f.docs().length,0);assert.equal(JSON.parse(f.saved().cursor).history,'100');
  f.respond(null);f.advance(5000);
  assert.equal((await(await make()).run({state:await f.client.read('gmail'),lease:{assertOwned(){}}})).status,'complete');
  assert.equal(f.docs().length,1);assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

test('a consent change between source admission and cached-token lookup stops the next provider read',async t=>{
  const f=await setup(t),original=f.env.DB.prepare,consent=f.first('SELECT state_hash FROM google_cloud_connections').state_hash;
  let changed=0;
  f.env.DB.prepare=sql=>{
    function wrap(statement) {
      return {...statement,bind:(...args)=>wrap(statement.bind(...args)),first:async()=>{
        if(!changed && /SELECT token_sealed, state_hash FROM google_cloud_connections/.test(sql) && f.calls.some(x=>x.endsWith('/history'))) {
          changed++;f.raw('UPDATE google_cloud_connections SET state_hash=?','x'.repeat(43));
        }
        return statement.first();
      }};
    }
    return wrap(original(sql));
  };
  await f.scheduled();assert.equal(changed,1,'the real token-lookup decision was reached after history admission');
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,0,'a changed grant must not be used for the bound source');
  assert.equal(f.docs().length,0);assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m1');
  f.raw('UPDATE google_cloud_connections SET state_hash=?',consent);f.advance(5000);
  await f.scheduled();assert.equal(f.docs().length,3);assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

test('cloud Gmail accounts for attachment and unsupported debt while body-only and later mail continue',async t=>{
  const f=await setup(t);
  f.respond(u=>{
    if(u.pathname.endsWith('/m1')){const m=message('m1');m.payload={mimeType:'multipart/mixed',parts:[m.payload,
      {filename:'fixture.bin',mimeType:'application/octet-stream',body:{attachmentId:'part1',size:12}}]};return Response.json(m);}
    if(u.pathname.endsWith('/m2')){const m=message('m2');m.payload={mimeType:'application/octet-stream',body:{}};return Response.json(m);}
  });
  await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1,'attachment decision reached');
  assert.equal(f.calls.filter(x=>x.endsWith('/m2')).length,1,'unsupported decision reached');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m3']);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.deepEqual(f.rows("SELECT item_id,obligation FROM refresh_history_items WHERE source='gmail' AND state='blocked' ORDER BY item_id").map(x=>({...x})),[
    {item_id:'m1',obligation:'GMAIL_CLOUD_ATTACHMENTS_PENDING'},{item_id:'m2',obligation:'GMAIL_CLOUD_BODY_PENDING'}]);
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'201',history:[{messagesAdded:[{message:{id:'m4'}}]}]}):null);
  f.advance(900000);await f.scheduled();
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m3','m4']);
  const {sourceInventory,freshnessReport,coverageGapReport}=await import('../src/lib/store-d1.js');
  const row=(await sourceInventory(f.env,{now:f.clock()})).rows.find(x=>x.name==='gmail');
  assert.equal(row.receipt.latest_run.docs_failed,2);assert.equal(row.receipt.latest_run.walk_complete,false);
  assert.equal(row.receipt.latest_run.provider_check_complete,true);assert.equal(row.receipt.content_pending_count,2);
  assert.equal(row.freshness.state,'indexing');assert.match(row.freshness.reason,/Catching up.*2 messages/i);
  assert.equal(row.freshness.coverage.live_updates.state,'catching_up');
  assert.notEqual(row.freshness.coverage.history.state,'complete');
  const status=(await freshnessReport(f.env,{now:f.clock()})).sources.find(x=>x.name==='gmail');
  assert.equal(status.content_pending_count,2);assert.notEqual(status.state,'broken');
  const {ownerSystemStatus}=await import('../src/lib/system-status.js');
  const owner=await ownerSystemStatus(f.env,{health:async()=>({status:'ok'}),diagnose:async()=>null,
    freshness:env=>freshnessReport(env,{now:f.clock()}),vectorReadiness:async()=>null});
  assert.equal(owner.sources.find(x=>x.kind==='gmail').content_pending_count,2);
  const gaps=(await coverageGapReport(f.env)).gaps;
  assert.ok(gaps.some(x=>x.type==='cloud_content_pending' && /attachment|body/i.test(x.detail)));
  assert.ok(!gaps.some(x=>x.type==='sync_broken'),'one unread item must not mark the mailbox broken');
});

test('a provider removal keeps Gmail evidence historical and does not block healthy siblings',async t=>{
  const f=await setup(t);await f.scheduled();const before=f.docs()[0];
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'201',history:[{messagesDeleted:[{message:{id:'m1'}}],messagesAdded:[{message:{id:'m4'}}]}]})
    :u.pathname.endsWith('/m1')?new Response(null,{status:404}):null);
  f.advance(900000);await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,2,'provider removal decision reached');
  assert.equal(f.docs().length,4);assert.deepEqual(f.docs()[0],before);
  assert.equal(JSON.parse(f.saved().cursor).history,'201');
  assert.equal(f.first("SELECT obligation FROM refresh_history_items WHERE source='gmail' AND item_id='m1'").obligation,'GMAIL_CLOUD_CURRENT_STATE_PENDING');
  const {search,coverageGapReport}=await import('../src/lib/store-d1.js');
  const result=await search(f.env,{query:'Synthetic service cost',limit:10});
  const retained=result.results.find(x=>x.source_id==='m1');
  assert.ok(retained,'real search returned retained evidence');
  assert.match(retained.text,/historical.*current.*unverified/i);
  const {computeAnswerConfidence}=await import('../src/lib/confidence.js');
  const score=computeAnswerConfidence({approvedDocs:[retained]});assert.ok(score.percent<90);
  assert.match(score.missing.join(' '),/current/i);
  assert.ok((await coverageGapReport(f.env)).gaps.some(x=>x.type==='cloud_content_pending'));
  const {finalizeDocumentAnswer,documentAnswerHasRefusal}=await import('../src/lib/document-answer-reading.js');
  const reading=finalizeDocumentAnswer({question:'What service cost is recorded?',docs:result.results.map((x,i)=>({...x,n:i+1,snippet:x.text})),
    gaps:(await coverageGapReport(f.env)).gaps,searchComplete:true});
  assert.equal(documentAnswerHasRefusal(reading.answer),false);assert.match(reading.answer,/42/);
  for(const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:'])assert.ok(reading.answer.includes(label));
  assert.ok(reading.confidence.percent<90);assert.ok(!/Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/.test(reading.answer));
  const bearer=randomBytes(24).toString('hex');
  f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
    VALUES(?,'fixture-client','librarian',1,?,?)`,createHash('sha256').update(bearer).digest('hex'),f.clock(),f.clock()+60000);
  const response=await f.worker.fetch(new Request(BASE+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+bearer,
    'Content-Type':'application/json','MCP-Protocol-Version':'2025-06-18'},body:JSON.stringify({jsonrpc:'2.0',id:1,
      method:'tools/call',params:{name:'fetch',arguments:{id:'gmail:m1'}}})}),f.env,{waitUntil(){}});
  assert.equal(response.status,200);const fetched=JSON.parse((await response.json()).result.content[0].text);
  assert.match(fetched.text,/historical.*current.*unverified/i);
  assert.ok(fetched.confidence.percent<90);
});

test('Gmail debt and covered cursor roll back together when the obligation write fails',async t=>{
  const f=await setup(t,{count:1});
  f.respond(u=>u.pathname.endsWith('/m1')?new Response(null,{status:404}):null);
  f.control.failOn=/INSERT INTO refresh_history_items/;
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.ok(f.seen.sql.some(x=>/INSERT INTO refresh_history_items/.test(x)),'durable decision reached');
  assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m1');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='gmail'").n,0);
  f.control.failOn=null;f.advance(5000);await f.scheduled();
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='gmail' AND state='blocked'").n,1);
});

test('a later verified Gmail body clears only that exact obligation, including after a quiet window',async t=>{
  const f=await setup(t,{count:2});
  f.respond(u=>/\/m[12]$/.test(u.pathname)?Response.json({...message(u.pathname.split('/').at(-1)),payload:{}}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>/\/m[12]$/.test(x)).length,2);
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'201',history:[]}):null);
  f.advance(900000);await f.scheduled();
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='gmail' AND state='blocked'").n,2);
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'202',history:[{messagesAdded:[{message:{id:'m2'}}]}]}):null);
  f.advance(900000);await f.scheduled();
  assert.deepEqual(f.docs().map(x=>x.source_id),['m2']);
  assert.deepEqual(f.rows("SELECT item_id FROM refresh_history_items WHERE source='gmail' AND state='blocked'").map(x=>({...x})),[{item_id:'m1'}]);
});

test('a partial cloud Gmail reading preserves the richer retained revision and a later healthy message',async t=>{
  const f=await setup(t,{count:1});await f.scheduled();const original=f.docs()[0];
  f.respond(u=>{
    if(u.pathname.endsWith('/history'))return Response.json({historyId:'201',history:[{messagesAdded:[{message:{id:'m1'}},{message:{id:'m2'}}]}]});
    if(u.pathname.endsWith('/m1')){const m=message('m1');m.payload={parts:[{...m.payload,body:{data:Buffer.from('Only a partial replacement reading.').toString('base64url')}},
      {filename:'fixture.bin',body:{attachmentId:'part1'}}]};return Response.json(m);}
  });
  f.advance(900000);await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,2);assert.equal(f.docs().length,2);
  assert.deepEqual(f.docs()[0],original,'partial cloud content cannot erase a richer historical reading');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='gmail' AND state='blocked'").n,1);
});

test('oversized Gmail extraction is an item obligation while a later healthy message is delivered',async t=>{
  const f=await setup(t,{count:2});
  f.respond(u=>u.pathname.endsWith('/m1')?Response.json({...message('m1'),payload:{mimeType:'text/plain',
    body:{data:Buffer.from('Synthetic readable content. '.repeat(2000)).toString('base64url')}}}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.deepEqual(f.docs().map(x=>x.source_id),['m2']);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.first("SELECT state FROM refresh_history_items WHERE source='gmail' AND item_id='m1'").state,'blocked');
});

test('an unavailable cloud content count stays unknown without discarding source coverage or usable evidence',async t=>{
  const f=await setup(t,{count:1});f.respond(u=>u.pathname.endsWith('/m1')?Response.json({...message('m1'),payload:{}}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  f.control.failOn=/SELECT count\(\*\) n FROM refresh_history_items/;
  const {freshnessReport,coverageGapReport}=await import('../src/lib/store-d1.js');
  const before=f.seen.sql.length;
  const status=(await freshnessReport(f.env,{now:f.clock()})).sources.find(s=>s.name==='gmail');
  assert.ok(f.seen.sql.slice(before).some(s=>f.control.failOn.test(s)),'the failing metadata decision was reached');
  assert.equal(status.content_pending_count,null);assert.equal(status.state,'indexing');
  assert.ok((await coverageGapReport(f.env)).gaps.some(g=>g.type==='cloud_content_pending'));
});

test('a bounded Gmail page shows calm item debt before its unread tail is finished',async t=>{
  const f=await setup(t,{count:15});f.respond(u=>u.pathname.endsWith('/m1')?Response.json({...message('m1'),payload:{}}):null);
  await f.scheduled();assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.ok(f.docs().length>0 && f.docs().length<14,'healthy siblings reached the bounded canonical path');
  assert.equal(JSON.parse(f.saved().cursor).history,'100');assert.ok(JSON.parse(f.saved().cursor).pending.ids.length>0);
  const {freshnessReport}=await import('../src/lib/store-d1.js');
  const row=(await freshnessReport(f.env,{now:f.clock()})).sources.find(s=>s.name==='gmail');
  assert.equal(row.state,'indexing');assert.equal(row.content_pending_count,1);assert.match(row.reason,/Catching up/);
});

test('cloud Gmail: mostly unreadable HTTP 200 mail keeps exact debt and accepts the next delta',async t=>{
  const f=await setup(t,{count:20});
  f.respond(u=>/\/m\d+$/.test(u.pathname) && !/\/m(1|20)$/.test(u.pathname)
    ?Response.json({...message(u.pathname.split('/').at(-1)),payload:{}}):null);
  for(let i=0;i<20;i++) {
    await f.scheduled();
    if(JSON.parse(f.saved().cursor).history==='200')break;
    f.advance(150001);
  }
  assert.equal(new Set(f.calls.filter(x=>/\/m\d+$/.test(x))).size,20,'all 20 real MIME decisions reached across bounded continuations');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m20'],JSON.stringify({cursor:JSON.parse(f.saved().cursor),outcome:f.saved().outcome,attempts:f.saved().attempts,
    reads:f.calls.filter(x=>/\/m\d+$/.test(x)).map(x=>x.split('/').at(-1))}));
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  const pending=f.rows("SELECT item_id,obligation FROM refresh_history_items WHERE source='gmail' AND state='blocked' ORDER BY item_id");
  assert.equal(pending.length,18);assert.ok(pending.every(x=>x.obligation==='GMAIL_CLOUD_BODY_PENDING'));
  const run=f.first("SELECT * FROM sync_runs WHERE source='gmail' ORDER BY started_at DESC LIMIT 1");
  assert.equal(run.docs_failed,18);assert.equal(run.docs_added,2);
  assert.equal(run.provider_check_complete,1);assert.equal(run.walk_complete,0);assert.equal(run.error,'GOOGLE_CONTENT_PENDING');
  const calls=f.calls.filter(x=>/\/m\d+$/.test(x)).length;
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'201',history:[{messagesAdded:[{message:{id:'m21'}}]}]}):null);
  f.advance(900000);await f.scheduled();
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m20','m21']);
  assert.equal(f.calls.filter(x=>/\/m\d+$/.test(x)).length,calls+1,'old obligations are retained, not automatically reread');
  f.respond(u=>u.pathname.endsWith('/history')?Response.json({historyId:'202',history:[]}):null);
  f.advance(900000);await f.scheduled();
  assert.deepEqual(f.rows("SELECT item_id,obligation FROM refresh_history_items WHERE source='gmail' AND state='blocked' ORDER BY item_id"),pending);
  const {freshnessReport}=await import('../src/lib/store-d1.js');
  const source=(await freshnessReport(f.env,{now:f.clock()})).sources.find(s=>s.name==='gmail');
  assert.equal(source.content_pending_count,18);assert.equal(source.state,'indexing');
});

test('cloud Gmail: a failed atomic write has a typed receipt and retries only uncovered mail',async t=>{
  const f=await setup(t);let failedWrites=0;
  const batch=f.env.DB.batch.bind(f.env.DB);
  f.env.DB.batch=async statements=>{
    if(!failedWrites && statements.some(s=>/INSERT INTO documents/.test(s.sql)) &&
        f.calls.at(-1)?.endsWith('/m2')) {failedWrites++;throw Error('synthetic write failure');}
    return batch(statements);
  };
  await f.scheduled();
  assert.equal(failedWrites,1,'real record/debt commit decision reached');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1']);
  assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m2');
  const run=f.first("SELECT * FROM sync_runs WHERE source='gmail'");
  assert.equal(f.saved().last_failure_code,'GMAIL_REFRESH_WRITE_PENDING');
  assert.equal(run.error,'GMAIL_REFRESH_WRITE_PENDING');
  assert.equal(run.files_seen,1);assert.equal(run.docs_added,1);assert.equal(run.docs_failed,0,
    'uncovered writes are not invented content-obligation counts');
  assert.equal(run.provider_check_complete,0);assert.equal(run.walk_complete,0);
  f.advance(5000);await f.scheduled();
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m2','m3']);
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);
  assert.equal(f.calls.filter(x=>x.endsWith('/m2')).length,2);
  assert.equal(f.first("SELECT count(*) n FROM sync_runs WHERE source='gmail'").n,1,'logical run resumes without empty superseded rows');
  assert.equal(f.saved().last_failure_code,null);
  assert.equal(f.first("SELECT docs_failed FROM sync_runs WHERE source='gmail'").docs_failed,0);
});

test('cloud Gmail: retry exhaustion after committed progress still schedules automatic recovery',async t=>{
  const f=await setup(t);f.fail('m2');
  let renewals=0;
  t.mock.method(globalThis,'fetch',(url,options)=>{
    if(new URL(url).origin==='https://oauth2.googleapis.com') {
      renewals++;return Response.json({access_token:'fixture-local-token',token_type:'Bearer',expires_in:3600});
    }
    return f.transport(url,options);
  });
  for(let i=0;i<3;i++){await f.scheduled();f.advance(5000);}
  assert.equal(f.calls.filter(x=>x.endsWith('/m2')).length,3,'all three failed provider decisions reached');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1']);
  assert.equal(f.saved().attempts,3);assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m2');
  const progress=JSON.parse(f.first("SELECT receipt FROM refresh_progress WHERE source='gmail'").receipt);
  assert.equal(progress.reason_code,'stalled');assert.equal(progress.no_progress_count,3);
  assert.ok(progress.next_retry_at>f.clock());
  const calls=f.calls.length;await f.scheduled();assert.equal(f.calls.length,calls,'cooldown decision reached with no provider retry');
  f.fail(null);f.advance(progress.next_retry_at-f.clock());await f.scheduled();
  assert.equal(renewals,1,'six-hour recovery also reached real sealed-token renewal with a synthetic exchange');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1','m2','m3']);
  assert.equal(f.calls.filter(x=>x.endsWith('/m1')).length,1);assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

for(const [kind,code,reason] of [
  ['provider','REMOTE_UNAVAILABLE',/temporarily unavailable/i],
  ['quota','RATE_LIMITED',/asked.*wait/i],
  ['history','GMAIL_HISTORY_RECONCILIATION_REQUIRED',/history.*checkpoint.*no longer|checkpoint.*expired/i],
])test(`cloud Gmail: ${kind} failure keeps a typed owner status without raw provider text`,async t=>{
  const f=await setup(t);
  f.respond(u=>u.pathname.endsWith('/history')?new Response(null,{status:kind==='provider'?503:kind==='quota'?429:404}):null);
  await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/history')).length,1,'actual provider failure decision reached');
  assert.equal(f.saved().last_failure_code,code);
  assert.equal(f.first("SELECT error FROM sync_runs WHERE source='gmail'").error,code);
  const {freshnessReport}=await import('../src/lib/store-d1.js');
  const source=(await freshnessReport(f.env,{now:f.clock()})).sources.find(s=>s.name==='gmail');
  assert.match(source.reason,reason);assert.equal(JSON.parse(f.saved().cursor).history,'100');
});

test('cloud Gmail: a mostly unreadable page reserves enough D1 budget to release both leases',async t=>{
  const f=await setup(t,{count:20});
  f.respond(u=>/\/m\d+$/.test(u.pathname) && !u.pathname.endsWith('/m1')
    ?Response.json({...message(u.pathname.split('/').at(-1)),payload:{}}):null);
  const {runCloudRefresh}=await import('../src/lib/refresh-runner.js');
  const {GMAIL_REFRESH_ADAPTERS}=await adapterModule();
  const before=f.seen.sql.length;
  await runCloudRefresh(f.env,{adapters:GMAIL_REFRESH_ADAPTERS,transport:f.transport,now:()=>0,limits:{statements:120}});
  assert.ok(f.calls.filter(x=>/\/m\d+$/.test(x)).length>1,'real bounded page reached several item decisions');
  assert.ok(f.seen.sql.length-before<=120,'the complete invocation stays within its D1 ceiling');
  assert.equal(f.first('SELECT lease_id FROM refresh_run_lock WHERE id=1').lease_id,null);
  assert.equal(f.saved().lease_id,null);
  const covered=JSON.parse(f.saved().cursor).pending.ids.length;
  f.advance(1);
  await runCloudRefresh(f.env,{adapters:GMAIL_REFRESH_ADAPTERS,transport:f.transport,now:()=>0,limits:{statements:120}});
  assert.ok(JSON.parse(f.saved().cursor).history==='200' || JSON.parse(f.saved().cursor).pending.ids.length<covered,
    'next invocation resumes without waiting for an abandoned lease to expire');
});

test('cloud Gmail: an old failure finalizer cannot replace a successor receipt or lease',async t=>{
  const f=await setup(t);f.fail('m2');let reached=0;
  const batch=f.env.DB.batch.bind(f.env.DB);
  f.env.DB.batch=async statements=>{
    if(!reached && statements.some(s=>/UPDATE sync_runs SET error=/.test(s.sql))) {
      reached++;
      f.raw("UPDATE refresh_sources SET generation=generation+1,lease_id='fixture-successor',last_failure_code=NULL WHERE source='gmail'");
    }
    return batch(statements);
  };
  await f.scheduled();
  assert.equal(reached,1,'the actual failure finalizer was intercepted at commit');
  assert.equal(f.saved().lease_id,'fixture-successor');assert.equal(f.saved().last_failure_code,null);
  assert.equal(f.first("SELECT error FROM sync_runs WHERE source='gmail'").error,'GMAIL_REFRESH_PENDING');
  assert.equal(JSON.parse(f.saved().cursor).pending.ids[0],'m2');
  assert.deepEqual(f.docs().map(x=>x.source_id),['m1']);
});
