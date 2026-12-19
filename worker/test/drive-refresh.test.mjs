import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
import {createWorker} from '../src/index.js';
import {driveRefreshBinding,initialDriveCursor,DRIVE_CURSOR_FORMAT,sameDriveProgress} from '../src/lib/drive-refresh.js';
import {enrollRefreshSource} from '../src/lib/refresh-store.js';
import {createRefreshClient,laptopOwnershipRunner,cmdCloudRefresh} from '../../operations/refresh-ownership.mjs';
import {createConfiguredDriveBridge,localDriveTokenReader} from '../../operations/drive-refresh-bridge.mjs';
import {runDailyRefresh} from '../../operations/daily-refresh-run.mjs';
const epoch=Date.parse('2026-12-01T00:00:00Z');
const scope={root_folder_ids:['allowed'],exclude_file_ids:['excluded']};
const folder=(id,parents=[])=>({id,name:'Fixture folder',mimeType:'application/vnd.google-apps.folder',parents,version:'1',trashed:false});
const doc=(id,parents=['allowed'])=>({id,name:'Fixture document',mimeType:'text/plain',parents,version:'1',trashed:false,createdTime:'2026-11-01T00:00:00Z'});
const text='Synthetic source evidence with enough readable words for quality checks.';
const token=(grant_generation=1)=>({drive_account_id:'00000000000000000001',grant_generation,access_token:'fixture-token',refresh_token:'fixture-refresh',scope:'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly',expires_at:epoch+9000000});
async function fixture(t,{many=false,realToken=false,sourceScope=scope}={}){
 let clock=epoch;const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_CLIENT_ID:'fixture-client',
   GOOGLE_OAUTH_REDIRECT_URI:'https://brain.invalid/api/oauth/google/callback',GOOGLE_CLIENT_SECRET:'fixture-secret',
   GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',GOOGLE_TOKEN_SEAL_KEY:btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}});t.after(()=>f.close());
 t.mock.method(Date,'now',()=>clock);f.sqlite.function('unixepoch',{varargs:true},()=>clock/1000);
 f.raw("UPDATE document_family_index_state SET complete=1 WHERE id=1");
 f.raw("INSERT INTO sources(name,kind,created_at,scope) VALUES('drive','drive','2026-12-01',?)",JSON.stringify(sourceScope));
 let sealed='fixture-seal';
 if(realToken){
   const key=await crypto.subtle.importKey('raw',new Uint8Array(32).fill(7),'AES-GCM',false,['encrypt']);const iv=new Uint8Array(12).fill(8);
   const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(JSON.stringify(['brain-google-cloud-v1','primary','token',f.env.GOOGLE_OAUTH_REDIRECT_URI,f.env.GOOGLE_CLIENT_ID]))},key,new TextEncoder().encode(JSON.stringify(token())));
   sealed=JSON.stringify({version:1,iv:btoa(String.fromCharCode(...iv)),ciphertext:btoa(String.fromCharCode(...new Uint8Array(ciphertext)))});
 }
 f.raw("INSERT INTO google_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,redirect_uri,client_id,token_sealed) VALUES('primary','fixture-state','fixture-browser',0,?,?,?)",f.env.GOOGLE_OAUTH_REDIRECT_URI,f.env.GOOGLE_CLIENT_ID,sealed);
 f.raw("UPDATE google_cloud_connections SET drive_account_id='00000000000000000001',grant_generation=1");
 f.raw("INSERT INTO drive_source_accounts VALUES('drive','00000000000000000001',1)");
 const files=new Map([folder('allowed'),folder('excluded',['allowed']),folder('outside'),folder('other_approved'),doc('item1'),doc('item2'),doc('hidden',['excluded'])].map(v=>[v.id,v]));
 const lists={allowed:many?['item1','excluded','item2']:['item1'],excluded:['hidden']};
 const feeds={delta0:{changes:[],newStartPageToken:'delta1'},delta1:{changes:[],newStartPageToken:'delta2'}};
 const bodies=new Map();const calls=[];const control={};
 const transport=async value=>{
  const u=new URL(value),id=u.pathname.split('/').at(-1);calls.push({path:u.pathname,query:Object.fromEntries(u.searchParams)});
  await control.before?.(u);
  if(control.denied?.has(id))return Response.json({error:{}},{status:403});
  const override=await control.respond?.(u);if(override)return override;
  let body;
  if(u.origin==='https://oauth2.googleapis.com')body={access_token:'fixture-renewed',token_type:'Bearer',expires_in:3600};
  else if(u.pathname==='/drive/v3/about')body={user:{permissionId:control.account??'00000000000000000001'}};
  else if(u.pathname.endsWith('startPageToken'))body={startPageToken:'delta0'};
  else if(u.pathname.endsWith('/files')){
    const root=u.searchParams.get('q').match(/^'([^']+)'/)[1],items=lists[root]??[];
    const n=Number((u.searchParams.get('pageToken')??'p0').slice(1));
    body={files:items[n]?[files.get(items[n])]:[],...(n+1<items.length?{nextPageToken:'p'+(n+1)}:{})};
  } else if(u.pathname.endsWith('/changes'))body=feeds[u.searchParams.get('pageToken')];
  else if(u.searchParams.get('alt')==='media'){
    if(control.crash===id)throw Error('synthetic interruption');
    return new Response(bodies.get(id)??text);
  } else body=files.get(id);
  if(!body)return Response.json({error:{}},{status:404});
  return Response.json(body);
 };
 const driveOptions={transport,...(realToken?{}:{readToken:async()=>token(control.grantGeneration)})};
 const makeWorker=()=>createWorker({driveRefresh:driveOptions});const worker=makeWorker();
 await enrollRefreshSource(f.env,{source:'drive',kind:'drive',binding:await driveRefreshBinding(f.env,'drive',JSON.stringify(sourceScope)),cursorFormat:DRIVE_CURSOR_FORMAT,bridgeVersion:DRIVE_CURSOR_FORMAT,cursor:initialDriveCursor(),mode:'cloud'});
 const state=()=>f.first("SELECT * FROM refresh_sources WHERE source='drive'");
 const count=()=>f.first("SELECT count(*) n FROM documents WHERE source='drive'").n;
 return {...f,worker,makeWorker,files,lists,feeds,bodies,calls,control,state,count,transport,advance:ms=>clock+=ms,clock:()=>clock};
}
async function scheduled(f,worker=f.worker){const work=[];await worker.scheduled({},f.env,{waitUntil:p=>work.push(p)});assert.equal(work.length,1);await Promise.all(work);}
async function settled(f){for(let n=0;n<10;n++){await scheduled(f);if(f.state().outcome==='complete')return;f.advance(2000);}assert.fail('bounded fixture did not finish');}
function clientFor(f){return createRefreshClient({base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,request:(u,o)=>f.worker.fetch(new Request(u,o),f.env,{waitUntil(){}})});}
const docs=f=>f.rows("SELECT source_id FROM documents WHERE source='drive' ORDER BY source_id").map(x=>x.source_id);
function editScope(f,raw) {
 // Simulate another authorized source writer; enrollment fences unfenced edits.
 const row=f.state();
 f.raw("UPDATE refresh_sources SET lease_id='fixture-config',lease_actor=mode,expires_at=? WHERE source='drive'",f.clock()+150000);
 f.raw("INSERT INTO refresh_commit_guard SELECT source,generation,lease_id FROM refresh_sources WHERE source='drive'");
 try{f.raw("UPDATE sources SET scope=? WHERE name='drive'",raw);}
 finally{f.raw("DELETE FROM refresh_commit_guard WHERE source='drive'");f.raw("UPDATE refresh_sources SET lease_id=?,lease_actor=?,expires_at=? WHERE source='drive'",row.lease_id,row.lease_actor,row.expires_at);}
}
const downloads=f=>f.calls.filter(c=>c.query.alt==='media');
const folderJobs=f=>f.rows('SELECT * FROM drive_folder_work ORDER BY kind,item_id');
const progress=f=>JSON.parse(f.first("SELECT receipt FROM refresh_progress WHERE source='drive'").receipt);

for(const loss of ['grant','settings'])test(`returned Drive continues with its verified local grant after cloud ${loss} is removed`,async t=>{
 const f=await fixture(t,{realToken:true});await settled(f);
 const client=clientFor(f),before=f.state().cursor;
 await client.returnToLaptop('drive');assert.equal(f.state().cursor,before);
 if(loss==='grant')f.raw('DELETE FROM google_cloud_connections');
 else for(const key of ['CLOUD_GOOGLE_ENABLED','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_OAUTH_REDIRECT_URI','GOOGLE_TOKEN_SEAL_KEY','GOOGLE_OAUTH_OBSERVABILITY_REVIEWED'])delete f.env[key];
 f.feeds.delta1={changes:[{fileId:'item2',file:f.files.get('item2')}],newStartPageToken:'delta2'};
 const state=await client.read('drive');let tokens=0;
 const bridge=createConfiguredDriveBridge({manifest:{corpora:{google_drive:{root_folder_ids:scope.root_folder_ids,exclude_file_ids:scope.exclude_file_ids}}},
  client,state,readToken:async()=>{tokens++;assert.ok(f.state().lease_id,'local grant opens only after the laptop claim');return token();},transport:f.transport,now:f.clock});
 const reads=f.calls.length;
 const result=await bridge.run({state,lease:{assertOwned(){}}});
 assert.equal(result.status,'complete');assert.ok(tokens>0,'local grant decision reached');
 assert.ok(f.calls.slice(reads).some(c=>c.path==='/drive/v3/about'),'actual local account verification reached');
 assert.deepEqual(docs(f),['item1','item2']);assert.equal(f.first('SELECT count(DISTINCT doc_uid) n FROM documents').n,2);
 f.feeds.delta2={changes:[],newStartPageToken:'delta3'};
 assert.equal((await bridge.run({state:await client.read('drive'),lease:{assertOwned(){}}})).status,'complete');
 assert.equal(f.count(),2);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
 const calls=f.calls.length;await scheduled(f);assert.equal(f.calls.length,calls,'returned source cannot be selected by cron');
});

for(const change of ['account_generation','installation'])test(`returned Drive still fences a changed ${change} without cloud consent`,async t=>{
 const f=await fixture(t,{realToken:true});await settled(f);
 const client=clientFor(f);await client.returnToLaptop('drive');f.raw('DELETE FROM google_cloud_connections');
 f.feeds.delta1={changes:[{fileId:'item2',file:f.files.get('item2')}],newStartPageToken:'delta2'};
 const state=await client.read('drive'),batch=f.env.DB.batch.bind(f.env.DB);let reached=0;
 f.env.DB.batch=async statements=>{
  if(statements.some(s=>s.sql.includes('drive_laptop_authorization_guard'))) {
   reached++;
   if(change==='account_generation')f.raw("UPDATE drive_source_accounts SET grant_generation=grant_generation+1 WHERE source='drive'");
   else f.raw("UPDATE install_state SET installed_at='2026-12-02' WHERE id=1");
  }
  return batch(statements);
 };
 const bridge=createConfiguredDriveBridge({manifest:{corpora:{google_drive:{root_folder_ids:scope.root_folder_ids,exclude_file_ids:scope.exclude_file_ids}}},
  client,state,readToken:async()=>token(),transport:f.transport,now:f.clock});
 await assert.rejects(()=>bridge.run({state,lease:{assertOwned(){}}}));
 assert.equal(reached,1,'the laptop commit authorization decision was reached');
 assert.ok(downloads(f).some(c=>c.path.endsWith('/item2')),'new local content was read before the commit race');
 assert.equal(f.state().cursor,state.cursor);assert.deepEqual(docs(f),['item1']);
});

test('cloud Drive refresh twice and its laptop bridge do not reuse a fixed order-one account identity',async t=>{
  const f=await fixture(t);
  const {openWriter,commit,prepare}=await import('../src/lib/commit-boundary.js');
  const id=crypto.randomUUID(),writer=await openWriter(f.env,{family:'ingest',writeClass:'record'});
  await commit(f.env,writer,{writeClass:'record',identity:{kind:'drive-account',id:'drive'},
    revision:{id,order:1},idempotencyKey:id,statements:[prepare("INSERT INTO drive_source_accounts VALUES('drive','00000000000000000001',1) ON CONFLICT(source) DO NOTHING")]});
  const receipt=f.first('SELECT * FROM commit_receipts ORDER BY rowid DESC LIMIT 1');
  assert.equal(receipt.revision_order,1,'same fixed account identity/order as the local handler has an existing receipt');
  await settled(f);assert.equal(f.count(),1);
  f.advance(900000);await settled(f);
  assert.ok(f.calls.filter(c=>c.path.endsWith('/changes')).length>=2,'two actual cloud refresh windows reached Drive');
  f.feeds.delta2={changes:[],newStartPageToken:'delta3'};
  const client=clientFor(f);await cmdCloudRefresh(['return','synthetic-manifest','--source','drive'],{readManifest:()=>({}),clientFactory:()=>client,write(){}});
  const bridge=createConfiguredDriveBridge({manifest:{corpora:{google_drive:{root_folder_ids:scope.root_folder_ids,exclude_file_ids:scope.exclude_file_ids}}},
    client,state:await client.read('drive'),readToken:async()=>token(),transport:f.transport,now:()=>0});
  assert.ok(bridge,'actual configured laptop bridge built');
  const result=await bridge.run({state:await client.read('drive'),lease:{assertOwned(){}}});
  assert.equal(result.status,'complete','real laptop bridge covered its next quiet window');
  assert.equal(f.count(),1);assert.ok(f.calls.some(c=>c.path==='/drive/v3/about'),'bridge verified the actual synthetic account');
  assert.deepEqual(f.first('SELECT * FROM commit_receipts WHERE idempotency_key=?',receipt.idempotency_key),receipt,'existing account receipt is untouched');
  assert.equal(f.state().outcome,'complete');
});
const folderEvent=file=>({fileId:file.id,file});
function feedWindow(f,...changes) {
  const first=JSON.parse(f.state().cursor).feed;
  const suffix=first.startsWith('folder-end')?'-'+f.clock():'';
  const end='folder-end'+suffix;
  for(const [index,event] of changes.entries()) {
    f.feeds[index===0?first:'folder-page-'+index+suffix]={changes:[event],
      ...(index+1<changes.length?{nextPageToken:'folder-page-'+(index+1)+suffix}:{newStartPageToken:end})};
  }
  f.feeds[end]={changes:[],newStartPageToken:end};
  f.advance(900000);
  return first;
}
async function tickUntil(f,predicate,limit=40) {
  for(let i=0;i<limit;i++){await scheduled(f,f.makeWorker());if(predicate())return;f.advance(2000);}
  assert.fail('Folder work did not reach its expected saved state: '+JSON.stringify({jobs:folderJobs(f),state:f.state()}));
}

test('a new shared subfolder saves scoped reconciliation and admits nested pages without child feed events',async t=>{
  const f=await fixture(t);
  await settled(f);
  const added=folder('newfolder',['allowed']);
  for(const file of [added,folder('inner',['newfolder']),doc('newchild',['newfolder']),
    doc('nestedchild',['inner']),doc('later'),doc('excluded',['inner'])])f.files.set(file.id,file);
  f.lists.newfolder=['newchild','inner'];
  f.lists.inner=['excluded','nestedchild'];
  const first=feedWindow(f,folderEvent(added),folderEvent(f.files.get('later')));
  const previous=JSON.parse(f.state().cursor);
  await scheduled(f);
  assert.deepEqual(docs(f),['item1','later']);
  const queued=folderJobs(f);
  assert.deepEqual(queued.map(w=>[w.kind,w.item_id,w.event_position,w.event_token,w.grant_generation]),
    [['folder','newfolder',previous.position,first,1],['history','newfolder',previous.position,first,1]]);
  assert.equal(JSON.parse(f.state().cursor).feed,'folder-end');
  assert.equal(f.state().outcome,'partial');
  assert.equal(f.first("SELECT status FROM sources WHERE name='drive'").status,'indexing');
  await tickUntil(f,()=>f.state().outcome==='complete');
  assert.deepEqual(docs(f),['item1','later','nestedchild','newchild']);
  assert.deepEqual(folderJobs(f),[]);
  assert.equal(f.first('SELECT count(*) AS n FROM refresh_items').n,4);
  // The four fixture files carry identical text. All provider receipts
  // remain independent, but only the oldest file needs a vector.
  assert.equal(f.first('SELECT count(*) AS n FROM vector_outbox').n,1);
  assert.equal(f.first("SELECT count(*) AS n FROM documents WHERE json_extract(meta,'$.duplicate_of')='drive:item1'").n,3);
  const proof=JSON.parse(f.first("SELECT meta FROM documents WHERE source_id='nestedchild'").meta).folder_proof;
  assert.deepEqual(proof.path.map(n=>n.id),['inner','newfolder','allowed']);
  assert.ok(f.calls.some(c=>c.query.q?.includes("'inner'") && c.query.pageToken==='p1'));
  assert.ok(!downloads(f).some(c=>c.path.endsWith('/excluded')));
});

test('out-of-scope folders are ignored after historical review while moved-out accepted text is kept',async t=>{
  const f=await fixture(t);
  const moved=folder('moved',['allowed']);
  f.files.set(moved.id,moved);
  f.files.set('retained',doc('retained',['moved']));
  f.lists.allowed.push('moved');
  f.lists.moved=['retained'];
  await settled(f);
  const prior=f.first("SELECT content_hash,meta FROM documents WHERE source_id='retained'");
  const chunks=f.rows("SELECT * FROM chunks WHERE doc_uid='drive:retained'");
  moved.parents=['outside'];moved.version='2';
  f.files.set('unrelated',folder('unrelated',['outside']));
  f.files.set('later',doc('later'));
  const first=feedWindow(f,folderEvent(moved),folderEvent(f.files.get('unrelated')),folderEvent(f.files.get('later')));
  const priorSuccess=f.state().last_success_at;
  const callOffset=f.calls.length;
  await tickUntil(f,()=>folderJobs(f).length===1 && folderJobs(f)[0].issue==='outside_approved_folders');
  assert.deepEqual(docs(f),['item1','later','retained']);
  assert.equal(folderJobs(f)[0].event_token,first);
  assert.deepEqual(f.first("SELECT content_hash,meta FROM documents WHERE source_id='retained'"),prior);
  assert.deepEqual(f.rows("SELECT * FROM chunks WHERE doc_uid='drive:retained'"),chunks);
  assert.equal(f.first('SELECT count(*) AS n FROM owner_removals').n,0);
  assert.equal(f.state().last_success_at,priorSuccess);
  assert.equal(JSON.parse(f.state().cursor).feed,'folder-end');
  assert.equal(f.first("SELECT stale_reason FROM sources WHERE name='drive'").stale_reason,'DRIVE_FOLDER_REVIEW_PENDING');
  assert.ok(f.calls.slice(callOffset).some(c=>c.path.endsWith('/retained')),'accepted descendant was rechecked');
  assert.ok(!f.calls.slice(callOffset).some(c=>c.query.q?.includes("'moved'") || c.query.q?.includes("'unrelated'") ||
    c.query.alt==='media' && c.path.endsWith('/retained')));
  for(let i=0;i<5;i++){f.advance(1000);await scheduled(f);}
  assert.notEqual(progress(f).reason_code,'stalled');
  f.files.set('aftergap',doc('aftergap'));
  feedWindow(f,folderEvent(f.files.get('aftergap')));
  await tickUntil(f,()=>docs(f).includes('aftergap'));
  assert.equal(folderJobs(f).length,1);
});

test('moving a folder into scope rechecks its children and skips an owner-removed identity before download',async t=>{
  const f=await fixture(t);
  await settled(f);
  f.raw("INSERT INTO owner_removals(family_uid,source,provider_id,removed_at,run_id,batch_no,reason) VALUES('drive:owner_removed','drive','owner_removed',?,'owner-fixture',1,'owner_cleanup')",f.clock());
  const moved=folder('moved',['allowed']);
  const restricted=doc('restricted',['moved']);
  const available=doc('available',['moved']);
  const removed=doc('owner_removed',['moved']);
  for(const file of [moved,restricted,available,removed,doc('later')])f.files.set(file.id,file);
  f.control.denied=new Set(['restricted']);
  f.lists.moved=['restricted','owner_removed','available'];
  feedWindow(f,folderEvent(moved),folderEvent(f.files.get('later')));
  await tickUntil(f,()=>docs(f).includes('available') && folderJobs(f).length===1);
  assert.deepEqual(docs(f),['available','item1','later']);
  assert.equal(folderJobs(f)[0].issue,'file_unavailable');
  assert.equal(folderJobs(f)[0].item_id,'restricted');
  assert.ok(!downloads(f).some(c=>c.path.endsWith('/owner_removed') || c.path.endsWith('/restricted')));
  assert.notEqual(progress(f).reason_code,'authorization');
  f.control.denied.clear();
  f.advance(900000);
  await tickUntil(f,()=>f.state().outcome==='complete');
  assert.deepEqual(docs(f),['available','item1','later','restricted']);
  assert.deepEqual(folderJobs(f),[]);
  assert.equal(f.first('SELECT count(*) AS n FROM owner_removals').n,1);
});

test('lost folder checkpoint response resumes the saved page and a new grant restarts only that walk',async t=>{
  const f=await fixture(t);
  await settled(f);
  const added=folder('newfolder',['allowed']);
  for(const file of [added,doc('first',['newfolder']),doc('second',['newfolder'])])f.files.set(file.id,file);
  f.lists.newfolder=['first','second'];
  feedWindow(f,folderEvent(added));
  // Lose the response after the database has committed the first folder page
  // and its child obligation. A replacement Worker uses the saved state.
  const batch=f.env.DB.batch;
  let lost=0;
  f.env.DB.batch=async statements=>{
    const result=await batch(statements);
    if(!lost && folderJobs(f).some(w=>w.kind==='folder' && w.page==='p1')){
      lost++;
      throw Error('synthetic response loss after committing the folder page');
    }
    return result;
  };
  await tickUntil(f,()=>lost===1);
  assert.equal(JSON.parse(f.state().cursor).feed,'folder-end');
  assert.ok(folderJobs(f).some(w=>w.kind==='file' && w.item_id==='first'));
  assert.equal(f.calls.filter(c=>c.path.endsWith('/startPageToken')).length,1);
  f.raw('UPDATE drive_source_accounts SET grant_generation=2');
  f.raw('UPDATE google_cloud_connections SET grant_generation=2');
  f.control.grantGeneration=2;
  const offset=f.calls.length;
  await tickUntil(f,()=>f.state().outcome==='complete');
  const listings=f.calls.slice(offset).filter(c=>c.query.q?.includes("'newfolder'"));
  assert.deepEqual(listings.map(c=>c.query.pageToken??null),[null,'p1']);
  assert.deepEqual(docs(f),['first','item1','second']);
  assert.equal(f.first('SELECT count(*) AS n FROM refresh_items').n,3);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/startPageToken')).length,1);
});

test('a deleted approved root keeps a visible gap while a second approved root still refreshes',async t=>{
  const f=await fixture(t,{sourceScope:{...scope,root_folder_ids:['allowed','other_approved']}});
  await settled(f);
  const prior=f.first("SELECT content_hash FROM documents WHERE source_id='item1'").content_hash;
  f.files.delete('allowed');
  f.files.set('still_shared',doc('still_shared',['other_approved']));
  feedWindow(f,{fileId:'allowed',removed:true},folderEvent(f.files.get('still_shared')));
  await tickUntil(f,()=>folderJobs(f).some(w=>w.kind==='file' && w.issue==='file_unavailable'));
  assert.deepEqual(folderJobs(f).map(w=>[w.kind,w.item_id,w.issue]),
    [['file','item1','file_unavailable'],['folder','allowed','folder_unavailable']]);
  assert.deepEqual(docs(f),['item1','still_shared']);
  assert.equal(f.first("SELECT content_hash FROM documents WHERE source_id='item1'").content_hash,prior);
  const response=await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/sources',{
    method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':f.env.ADMIN_KEY},
    body:JSON.stringify({mode:'freshness'}),
  }),f.env,{});
  assert.equal(response.status,200);
  const payload=await response.json();
  const source=payload.sources.find(s=>s.name==='drive');
  assert.equal(source.receipt.latest_run.provider_check_complete,false);
  assert.ok(JSON.stringify(source).includes('Other changes can be saved'));
  const answerResponse=await f.post('/api/rag/think',{
    q:'What does the saved Drive document say about synthetic source evidence?',source:'drive',
  },{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(answerResponse.status,200);
  const answer=await answerResponse.json();
  assert.ok(answer.results.length>0,'the available Drive records still reach the answer');
  assert.ok(answer.gaps.some(gap=>gap.source==='drive' && gap.detail.includes('Other changes can be saved')));
  assert.match(answer.answer,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
});

test('the returned laptop resumes queued folder work through the same fenced Worker writes',async t=>{
  const f=await fixture(t);
  await settled(f);
  const added=folder('newfolder',['allowed']);
  f.files.set(added.id,added);
  f.files.set('newchild',doc('newchild',[added.id]));
  f.files.set('later',doc('later'));
  f.lists.newfolder=['newchild'];
  feedWindow(f,folderEvent(added),folderEvent(f.files.get('later')));
  await scheduled(f);
  const client=clientFor(f);
  await client.returnToLaptop('drive');
  const manifest={corpora:{google_drive:scope}};
  const lease={assertOwned(){}};
  let done=false;
  for(let i=0;i<12 && !done;i++){
    const state=await client.read('drive');
    const bridge=createConfiguredDriveBridge({manifest,state,client,readToken:async()=>token(),transport:f.transport,
      now:()=>f.clock()});
    const result=await bridge.run({source:'drive',state,lease});
    done=result.status==='complete';
    f.advance(2000);
  }
  assert.equal(done,true);
  assert.deepEqual(docs(f),['item1','later','newchild']);
  assert.deepEqual(folderJobs(f),[]);
  assert.equal(f.state().lease_id,null);
});

test('a repeat and rename of a queued folder use its current proof without losing either checkpoint',async t=>{
  const f=await fixture(t);
  await settled(f);
  const renamed=folder('renamed',['allowed']);
  f.files.set(renamed.id,renamed);
  f.files.set('newchild',doc('newchild',[renamed.id]));
  f.lists.renamed=['newchild'];
  feedWindow(f,folderEvent({...renamed}),folderEvent({...renamed,version:'2'}));
  const before=JSON.parse(f.state().cursor);
  renamed.name='Renamed in Drive';
  renamed.version='2';
  await scheduled(f);
  assert.equal(folderJobs(f).length,2);
  assert.ok(folderJobs(f).every(w=>w.event_position===before.position+1 && w.event_token==='folder-page-1'));
  await tickUntil(f,()=>f.state().outcome==='complete');
  const proof=JSON.parse(f.first("SELECT meta FROM documents WHERE source_id='newchild'").meta).folder_proof;
  assert.equal(proof.path[0].version,'2');
  assert.deepEqual(docs(f),['item1','newchild']);
  assert.deepEqual(folderJobs(f),[]);
});

test('a descendant feed event with a restricted ancestor leaves a review and the later event still saves',async t=>{
  const f=await fixture(t);
  await settled(f);
  const restricted=folder('restricted_folder',['allowed']);
  const child=doc('restricted_child',[restricted.id]);
  const later=doc('later');
  for(const file of [restricted,child,later])f.files.set(file.id,file);
  f.lists.restricted_folder=[child.id];
  f.control.denied=new Set([restricted.id]);
  feedWindow(f,folderEvent(restricted),folderEvent(child),folderEvent(later));
  await tickUntil(f,()=>docs(f).includes(later.id) &&
    folderJobs(f).filter(w=>w.issue).length===2);
  assert.deepEqual(docs(f),['item1','later']);
  assert.deepEqual(folderJobs(f).map(w=>[w.kind,w.item_id,w.issue]),
    [['file',child.id,'file_unavailable'],['folder',restricted.id,'folder_unavailable']]);
  assert.equal(JSON.parse(f.state().cursor).feed,'folder-end');
  assert.ok(!downloads(f).some(c=>c.path.endsWith('/'+child.id)));
});

test('a fresh managed connection walks 50 already-present files in bounded scheduled runs',async t=>{
 const f=await fixture(t);
 f.lists.allowed=Array.from({length:50},(_,i)=>`existing${i}`);
 for(const id of f.lists.allowed)f.files.set(id,doc(id));
 await scheduled(f);
 const first=f.count();
 await scheduled(f,f.makeWorker());
 const second=f.count();
 console.log(`Managed new approved root: ${first}/50 then ${second}/50`);
 assert.equal(first,1);
 assert.equal(second,3);
 for(let i=0;i<26 && f.state().outcome!=='complete';i++)await scheduled(f);
 assert.equal(f.count(),50);
 assert.equal(f.state().outcome,'complete');
 assert.equal(f.calls.filter(c=>c.path.endsWith('startPageToken')).length,1);
});

test('a reviewed managed root expansion loads history under the original cursor and preserves stored text',async t=>{
 const f=await fixture(t);
 await settled(f);
 const old=f.first("SELECT content_hash FROM documents WHERE doc_uid='drive:item1'");
 const feed=JSON.parse(f.state().cursor).feed;
 f.files.set('added',folder('added'));
 f.lists.added=['item1',...Array.from({length:49},(_,i)=>`addition${i}`)];
 for(const id of f.lists.added)f.files.set(id,doc(id,['added']));
 f.bodies.set('item1','New provider text must not replace the indexed copy during a first load.');
 f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:{scope:{...scope,root_folder_ids:['allowed','added']},writers_quiescent:true}});
 await scheduled(f);
 const first=f.count();
 const progress=await clientFor(f).read('drive');
 const firstFeed=JSON.parse(f.state().cursor).feed;
 await scheduled(f,f.makeWorker());
 console.log(`Managed added root: ${first-1}/49 new then ${f.count()-1}/49 new; 1 already stored`);
 assert.equal(first,2);
 assert.equal(f.count(),4);
 assert.equal(firstFeed,feed);
 assert.match(progress.first_load,/first load 0 of 1 approved folder selections checked/);
 assert.deepEqual(f.first("SELECT content_hash FROM documents WHERE doc_uid='drive:item1'"),old);
 assert.equal(downloads(f).filter(c=>c.path.endsWith('/item1')).length,1);
 for(let i=0;i<26 && f.state().outcome!=='complete';i++)await scheduled(f);
 assert.equal(f.count(),50);
 assert.equal(f.state().outcome,'complete');
 assert.equal(f.calls.filter(c=>c.path.endsWith('startPageToken')).length,1);
});


test('production scheduled Drive imports through sealed consent, canonical chunks, provenance and index debt',async t=>{
 const f=await fixture(t,{realToken:true});f.env.AI={run(){throw Error('synthetic index unavailable');}};await scheduled(f);
 assert.ok(f.seen.sql.some(s=>s.includes("WHERE mode='cloud'")),'coordinator source decision reached');
 assert.ok(downloads(f).length>0);assert.equal(f.count(),1);
 const d=f.first("SELECT * FROM documents WHERE source='drive'");assert.match(d.content_hash,/^[a-f0-9]{64}$/);
 assert.equal(d.text_source,'native');assert.equal(d.text_reliable,1);assert.equal(d.provenance_receipt_status,'complete');
 assert.equal(f.first('SELECT count(*) n FROM chunks').n,1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,1);
 assert.equal(JSON.parse(f.state().cursor).phase,'delta');assert.equal(f.state().last_success_at,null);
 await settled(f);assert.equal(f.state().outcome,'complete');assert.equal(f.count(),1);
});
test('bounded baseline restarts and never enumerates the excluded fixture folder',async t=>{
 const f=await fixture(t,{many:true});await scheduled(f);assert.equal(f.count(),1);assert.equal(f.calls.filter(c=>c.path.endsWith('/files')).length,1);
 await scheduled(f,f.makeWorker());await settled(f);assert.deepEqual(docs(f),['item1','item2']);
 assert.ok(!f.calls.some(c=>c.query.q?.includes("'excluded'")));assert.ok(!downloads(f).some(c=>c.path.endsWith('/hidden')));
 assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
});
test('crash after the first document preserves exact progress; a fresh Worker retries once without duplicates',async t=>{
 const f=await fixture(t,{many:true});await scheduled(f);const first=f.state().cursor;f.control.crash='item2';
 await scheduled(f);assert.ok(downloads(f).some(c=>c.path.endsWith('/item2')));assert.equal(f.state().outcome,'retry');
 assert.equal(f.count(),1);assert.notEqual(f.state().cursor,first,'excluded checkpoint was durably covered');
 const held=f.state().cursor;f.control.crash=null;f.advance(2000);await scheduled(f,f.makeWorker());await settled(f);
 assert.notEqual(f.state().cursor,held);assert.deepEqual(docs(f),['item1','item2']);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
 assert.equal(downloads(f).filter(c=>c.path.endsWith('/item1')).length,1);
});
test('two scheduled runners race: only the lease winner reaches Google',async t=>{
 const f=await fixture(t);let enter,release;const entered=new Promise(r=>enter=r),pause=new Promise(r=>release=r);
 f.control.before=async u=>{if(u.pathname.endsWith('startPageToken')){enter();await pause;}};
 const active=scheduled(f);await entered;const before=f.calls.length,sql=f.seen.sql.length;
 await scheduled(f,f.makeWorker());assert.equal(f.calls.length,before);assert.ok(f.seen.sql.length>sql,'loser reached lease decision');
 release();await active;assert.equal(f.count(),1);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,1);
});
test('a failed document transaction rolls back chunks, document, index debt and its cursor together',async t=>{
 const f=await fixture(t);f.control.failOnSet=false;f.control.fail=true;f.control.before=u=>{if(u.searchParams.get('alt')==='media')f.control.failOnSet=true;};
 const original=f.env.DB.batch;let attempts=0;
 f.env.DB.batch=async statements=>{if(f.control.fail && statements.some(s=>/INSERT INTO chunks/.test(s.sql))){attempts++;throw Error('synthetic failed batch');}return original(statements);};
 await scheduled(f);assert.equal(attempts,1);assert.ok(f.control.failOnSet);assert.equal(f.count(),0);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,0);
 assert.equal(JSON.parse(f.state().cursor).phase,'walk');assert.equal(f.state().last_success_at,null);
 f.control.fail=false;f.advance(2000);await settled(f);assert.equal(f.count(),1);
});
test('response loss after atomic commit resumes the saved cursor without a second document write',async t=>{
 const f=await fixture(t);const original=f.env.DB.batch;let lost=0;
 f.env.DB.batch=async statements=>{const result=await original(statements);if(!lost && statements.some(s=>/INSERT INTO chunks/.test(s.sql))){lost++;throw Error('synthetic response loss');}return result;};
 await scheduled(f);assert.equal(lost,1);assert.equal(f.count(),1);assert.equal(JSON.parse(f.state().cursor).phase,'delta');
 f.advance(2000);await settled(f);assert.equal(f.count(),1);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,1);assert.equal(downloads(f).length,1);
});
test('a repeated feed event leaves one canonical document and one chunk family',async t=>{
 const f=await fixture(t);await settled(f);f.feeds.delta1={changes:[{fileId:'item1',file:f.files.get('item1')}],nextPageToken:'repeat'};
 f.feeds.repeat={changes:[{fileId:'item1',file:f.files.get('item1')}],newStartPageToken:'delta2'};f.advance(900000);await settled(f);
 assert.equal(downloads(f).length,3);assert.deepEqual(docs(f),['item1']);assert.equal(f.first('SELECT count(*) n FROM chunks').n,1);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,1);
});
test('changed revision replaces the same document and removes a longer previous chunk tail',async t=>{
 const f=await fixture(t);f.bodies.set('item1',text.repeat(50));await settled(f);assert.ok(f.first('SELECT count(*) n FROM chunks').n>1);
 f.bodies.set('item1',text);f.files.get('item1').version='2';f.feeds.delta1={changes:[{fileId:'item1',file:f.files.get('item1')}],newStartPageToken:'delta2'};
 f.advance(900000);await settled(f);assert.equal(f.count(),1);assert.equal(f.first('SELECT count(*) n FROM chunks').n,1);
});
test('excluded descendants in the change feed never download content',async t=>{
 const f=await fixture(t);await settled(f);f.feeds.delta1={changes:[{fileId:'hidden',file:f.files.get('hidden')}],newStartPageToken:'delta2'};
 const before=downloads(f).length;f.advance(900000);await settled(f);
 assert.ok(f.calls.some(c=>c.path.endsWith('/changes') && c.query.pageToken==='delta1'),'scope decision reached');
 assert.equal(downloads(f).length,before);assert.deepEqual(docs(f),['item1']);
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='drive' AND state='blocked'").n,0,'unselected files do not create missing-content debt');
});
for(const mutation of ['revoke','scope'])test(`${mutation} during a read fences its document and cursor`,async t=>{
 const f=await fixture(t);let reached=0;
 f.control.before=u=>{if(u.searchParams.get('alt')==='media'){reached++;if(mutation==='revoke')f.raw("UPDATE google_cloud_connections SET token_sealed=NULL");else editScope(f,JSON.stringify({root_folder_ids:['outside']}));}};
 await scheduled(f);assert.equal(reached,1);assert.ok(f.seen.sql.some(s=>/token_sealed=\?/.test(s)),'transactional authorization guard reached');
 assert.equal(f.count(),0);assert.equal(JSON.parse(f.state().cursor).phase,'walk');assert.equal(f.state().last_success_at,null);
 f.control.before=null;f.raw("UPDATE google_cloud_connections SET token_sealed='fixture-seal'");editScope(f,JSON.stringify(scope));f.advance(2000);await settled(f);assert.equal(f.count(),1);
});
test('switch-back command plus actual laptop daily bridge continues from the exact durable cursor',async t=>{
 const f=await fixture(t);await scheduled(f);const saved=f.state().cursor;const client=clientFor(f);let output=0;
 await cmdCloudRefresh(['return','/synthetic/brain.json','--source','drive'],{readManifest:()=>({}),clientFactory:async()=>client,write:()=>output++});
 assert.ok(output>0);assert.equal(f.state().mode,'laptop');assert.equal(f.state().cursor,saved);
 delete f.env.CLOUD_GOOGLE_ENABLED;f.advance(1);
 f.feeds.delta0={changes:[{fileId:'item2',file:f.files.get('item2')}],newStartPageToken:'delta1'};
 let local=0,legacy=0;
 const runSource=laptopOwnershipRunner({client,bridgeFactory:state=>createConfiguredDriveBridge({manifest:{corpora:{google_drive:scope}},client,state,
   readToken:async()=>{local++;return token();},transport:f.transport,now:()=>f.clock()}),legacy:()=>{legacy++;assert.fail('legacy writer bypassed fence');}});
 const plan={ready:true,enabled:true,identity:{id:'v1-drive-fixture'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:45,
 sources:[{key:'google_drive',run_key:'google_drive',source_names:['drive'],class:'machine-pull',owner:'daily-task',status:'ready'}]};
 const result=await runDailyRefresh({plan,runSource,now:()=>new Date(f.clock()),lockNow:()=>0,acquireLock:()=>({assertOwned(){},release(){}}),
   readFreshness:async()=>{
     const response=await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/sources',{method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':f.env.ADMIN_KEY},body:JSON.stringify({mode:'freshness'})}),f.env,{});
     assert.equal(response.status,200);const body=await response.json();assert.equal(body.kind,'source_freshness');
     return Object.fromEntries(body.sources.map(row=>[row.name,{...row.receipt,latest_run:row.receipt.latest_run}]));
   }});
 assert.equal(result.sources[0].status,'complete',JSON.stringify(result));assert.ok(local>0);assert.equal(legacy,0);
 assert.deepEqual(docs(f),['item1','item2']);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,2);
 assert.equal(JSON.parse(f.state().cursor).feed,'delta1');assert.equal(f.state().lease_id,null);
});
test('switch off dispatch retains byte-identical scheduled SQL and never selects a reader',async t=>{
 const f=await fixture(t),control=await fixture(t);delete f.env.CLOUD_GOOGLE_ENABLED;delete control.env.CLOUD_GOOGLE_ENABLED;
 const baseline=process.env.DRIVE_BASELINE_ROOT?await import(new URL('worker/src/index.js',process.env.DRIVE_BASELINE_ROOT)): {createWorker};
 const run=async (target,worker)=>{const begin=target.seen.sql.length;await scheduled(target,worker);return target.seen.sql.slice(begin);};
 const expected=await run(control,baseline.createWorker());const actual=await run(f,f.worker);
 assert.deepEqual(actual,expected);assert.ok(actual.length>0,'legacy scheduled work ran');assert.equal(f.calls.length,0);assert.equal(control.calls.length,0);
 assert.ok(!actual.some(s=>/refresh_sources/.test(s)));
});
test('expired consent holds before provider calls; a current consent control imports',async t=>{
 const f=await fixture(t);const w=createWorker({driveRefresh:{transport:f.transport,readToken:async()=>({...token(),expires_at:epoch-1})}});
 await scheduled(f,w);assert.equal(f.calls.length,0);assert.ok(f.seen.sql.some(s=>/SELECT token_sealed[, ]/.test(s)));
 assert.equal(f.count(),0);assert.equal(f.state().last_success_at,null);f.advance(2000);await settled(f);assert.equal(f.count(),1);
});
test('unsupported scope policy is held instead of widening owner folder selection',async t=>{
 const f=await fixture(t);editScope(f,JSON.stringify({...scope,exclude_paths:['private']}));
 await scheduled(f);assert.equal(f.calls.length,0);assert.ok(f.seen.sql.some(s=>/SELECT kind,scope/.test(s)));
 assert.equal(f.count(),0);editScope(f,JSON.stringify(scope));await settled(f);assert.equal(f.count(),1);
});
test('local token exchange uses only injected store and the bounded transport',async()=>{
 let stores=0,requests=0;const read=localDriveTokenReader({manifest:{operations:{google_token_store:'file'}},now:()=>epoch,
 loadStore:options=>{stores++;assert.equal(options.backend,'file');return {google:{refresh_token:'fixture-refresh',client_id:'fixture-client',scopes:['drive']}};}});
 const budget={request:async(url,options)=>{requests++;if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});assert.equal(url,'https://oauth2.googleapis.com/token');assert.equal(options.method,'POST');return Response.json({access_token:'fixture-token',expires_in:3600});}};
 assert.equal((await read({budget})).expires_at,epoch+3600000);await read({budget});assert.equal(stores,1);assert.equal(requests,2);
});
test('an inaccessible selected root cannot certify an empty baseline as current',async t=>{
 const f=await fixture(t);f.files.delete('allowed');f.lists.allowed=[];
 await scheduled(f);f.advance(2000);await scheduled(f);
 assert.ok(f.calls.some(c=>c.path.endsWith('/allowed')),'selected-folder authorization decision reached');
 assert.equal(f.state().last_success_at,null);assert.notEqual(f.state().outcome,'complete');assert.equal(f.count(),0);
 f.files.set('allowed',folder('allowed'));f.advance(5000);await settled(f);assert.equal(f.state().outcome,'complete');
});
test('return while cloud content is in flight fences the old writer and laptop retries that same item',async t=>{
 const f=await fixture(t);let enter,release;const entered=new Promise(r=>enter=r),pause=new Promise(r=>release=r);let paused=false;
 f.control.before=async u=>{if(!paused && u.searchParams.get('alt')==='media'){paused=true;enter();await pause;}};
 const running=scheduled(f);await entered;assert.equal(JSON.parse(f.state().cursor).phase,'walk');
 const client=clientFor(f),saved=f.state().cursor;const returned=await client.returnToLaptop('drive');assert.equal(returned.cursor,saved);
 delete f.env.CLOUD_GOOGLE_ENABLED;f.advance(1);release();await running;assert.equal(f.count(),0);assert.equal(f.state().cursor,saved);
 const state=await client.read('drive'),bridge=createConfiguredDriveBridge({manifest:{corpora:{google_drive:scope}},client,state,readToken:async()=>token(),transport:f.transport,now:()=>f.clock()});
 const result=await bridge.run({state,lease:{assertOwned(){}}});assert.equal(result.status,'complete');assert.equal(f.count(),1);
 assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,1);assert.equal(downloads(f).length,2);
});
test('cloud scheduling cannot dispatch a source returned to the laptop',async t=>{
 const f=await fixture(t);await clientFor(f).returnToLaptop('drive');const before=f.seen.sql.length;
 await scheduled(f);assert.ok(f.seen.sql.slice(before).some(s=>s.includes("WHERE mode='cloud'")));
 assert.equal(f.calls.length,0);assert.equal(f.count(),0);assert.equal(f.state().mode,'laptop');
});

test('the laptop accepts only exact provider progress plus valid authoritative receipt metadata',()=>{
 const expected=JSON.parse(initialDriveCursor());
 const covered={...expected,window:{id:'00000000-0000-0000-0000-000000000000',startedAt:epoch,baseline:true,complete:false,seen:0,added:0,updated:0,unchanged:0}};
 assert.equal(sameDriveProgress(JSON.stringify(expected),JSON.stringify(covered)),true);
 assert.equal(sameDriveProgress(JSON.stringify(expected),JSON.stringify({...covered,position:1})),false);
 assert.equal(sameDriveProgress(JSON.stringify(expected),JSON.stringify({...covered,window:{...covered.window,seen:-1}})),false);
});
test('expired sealed access is renewed under the source lease using the existing bounded token exchange',async t=>{
 const f=await fixture(t,{realToken:true});const prior=f.first("SELECT token_sealed FROM google_cloud_connections").token_sealed;
 f.advance(9000001);await settled(f);
 assert.equal(f.calls.filter(c=>c.path==='/token').length,1,'actual bounded exchange reached');assert.equal(f.count(),1);
 assert.notEqual(f.first("SELECT token_sealed FROM google_cloud_connections").token_sealed,prior);
 assert.equal(f.first('SELECT count(*) n FROM google_cloud_refresh_leases').n,0);
});
test('legacy split families cannot create a second base document with duplicate evidence',async t=>{
 const f=await fixture(t),row=f.state();
 f.raw("UPDATE refresh_sources SET lease_id='fixture-seed',lease_actor=mode,expires_at=? WHERE source='drive'",f.clock()+150000);
 f.raw("INSERT INTO refresh_commit_guard SELECT source,generation,lease_id FROM refresh_sources WHERE source='drive'");
 f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta) VALUES('drive:item1#part1of2','drive','item1#part1of2','Synthetic retained part',1,'fixture',?)",JSON.stringify({part_of:'item1',part:1,part_count:2}));
 f.raw("DELETE FROM refresh_commit_guard WHERE source='drive'");f.raw("UPDATE refresh_sources SET lease_id=?,lease_actor=?,expires_at=? WHERE source='drive'",row.lease_id,row.lease_actor,row.expires_at);
 await scheduled(f);assert.ok(downloads(f).length>0,'candidate reached the real document preparation decision');
 assert.equal(f.count(),1);assert.deepEqual(docs(f),['item1#part1of2']);assert.equal(f.state().last_success_at,null);
 const green=await fixture(t);await settled(green);assert.deepEqual(docs(green),['item1']);
});

test('Drive identity: a grant for another source account cannot reach Drive before claim',async t=>{
 const f=await fixture(t);f.raw("UPDATE google_cloud_connections SET drive_account_id='00000000000000000002'");
 const before=f.state().cursor;await scheduled(f);
 assert.ok(f.seen.sql.some(s=>s.includes('drive_source_accounts')),'account binding decision reached');
 assert.equal(f.calls.length,0);assert.equal(f.state().cursor,before);assert.equal(f.count(),0);
});
test('Drive identity: laptop with another Google account cannot read files or submit a checkpoint',async t=>{
 const f=await fixture(t);await clientFor(f).returnToLaptop('drive');f.control.account='00000000000000000002';
 const client=clientFor(f),state=await client.read('drive');
 const bridge=createConfiguredDriveBridge({manifest:{corpora:{google_drive:scope}},client,state,readToken:async()=>token(),transport:f.transport,now:()=>f.clock()});
 await assert.rejects(()=>bridge.run({state,lease:{assertOwned(){}}}));
 assert.ok(f.calls.some(c=>c.path==='/drive/v3/about'),'actual local granting-account decision reached');
 assert.ok(!f.calls.some(c=>/files|changes/.test(c.path)));
 assert.equal(f.state().cursor,state.cursor);assert.equal(f.count(),0);
});

test('Drive identity: two account-bound sources on one Brain cannot share a grant or each other\'s checkpoint',async t=>{
 const f=await fixture(t);f.raw("INSERT INTO sources(name,kind,created_at,scope) VALUES('drive-secondary','drive','2026-12-01',?)",JSON.stringify(scope));
 f.raw("INSERT INTO drive_source_accounts VALUES('drive-secondary','00000000000000000002',1)");
 const binding=await driveRefreshBinding(f.env,'drive-secondary',JSON.stringify(scope));
 await enrollRefreshSource(f.env,{source:'drive-secondary',kind:'drive',binding,cursorFormat:DRIVE_CURSOR_FORMAT,bridgeVersion:DRIVE_CURSOR_FORMAT,cursor:initialDriveCursor(),mode:'cloud'});
 await scheduled(f);assert.ok(f.seen.binds.some(b=>b.includes('drive-secondary')),'second source reached its real account decision');
 assert.equal(f.count(),1,'matching first source imports');
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive-secondary'").n,0);
 assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='drive-secondary'").cursor,initialDriveCursor());
 assert.equal(f.rows('SELECT DISTINCT account_id FROM drive_source_accounts').length,2);
});
test('Drive identity: reconnect during content read fences the old generation before its checkpoint commits',async t=>{
 const f=await fixture(t);let changed=0;
 f.control.before=u=>{if(!changed && u.searchParams.get('alt')==='media'){
  changed++;f.raw("UPDATE google_cloud_connections SET grant_generation=2,token_sealed='fixture-replacement'");
  f.raw('UPDATE drive_source_accounts SET grant_generation=2');
 }};
 await scheduled(f);assert.equal(changed,1,'in-flight content decision reached before generation changed');
 assert.equal(f.count(),0);assert.equal(JSON.parse(f.state().cursor).phase,'walk');assert.equal(f.state().last_success_at,null);
 const green=createWorker({driveRefresh:{transport:f.transport,readToken:async()=>({...token(),grant_generation:2})}});
 f.advance(2000);await scheduled(f,green);assert.equal(f.count(),1);
});

test('cloud Drive retains an unsupported file obligation while healthy baseline and later changes continue',async t=>{
 const f=await fixture(t,{many:true});f.files.get('item1').mimeType='image/png';
 await settled(f);
 assert.ok(f.calls.some(c=>c.path.endsWith('/item1')),'unsupported decision reached');
 assert.deepEqual(docs(f),['item2']);
 assert.equal(f.first("SELECT obligation FROM refresh_history_items WHERE source='drive' AND item_id='item1'").obligation,'DRIVE_CLOUD_EXTRACTION_PENDING');
 f.feeds.delta1={changes:[{fileId:'item3',file:doc('item3')}],newStartPageToken:'delta2'};f.files.set('item3',doc('item3'));
 f.advance(900000);await settled(f);assert.deepEqual(docs(f),['item2','item3']);
 const {sourceInventory,coverageGapReport}=await import('../src/lib/store-d1.js');
 const row=(await sourceInventory(f.env,{now:f.clock()})).rows.find(x=>x.name==='drive');
 assert.equal(row.receipt.content_pending_count,1);assert.equal(row.receipt.latest_run.walk_complete,false);
 assert.equal(row.receipt.latest_run.provider_check_complete,true);assert.equal(row.freshness.state,'indexing');
 assert.match(row.freshness.reason,/Catching up.*1 file\b/i);
 assert.ok((await coverageGapReport(f.env)).gaps.some(g=>g.type==='cloud_content_pending'));
 f.files.get('item1').mimeType='text/plain';f.feeds.delta2={changes:[{fileId:'item1',file:f.files.get('item1')}],newStartPageToken:'delta3'};
 f.advance(900000);await settled(f);assert.deepEqual(docs(f),['item1','item2','item3']);
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='drive' AND state='blocked'").n,0);
});

for(const status of [403,404])test(`cloud Drive accounts for one file permission ${status} and a removal without losing retained evidence`,async t=>{
 const f=await fixture(t);await settled(f);const prior=f.first("SELECT content_hash FROM documents WHERE doc_uid='drive:item1'").content_hash;
 const lastSuccess=f.state().last_success_at;
 f.files.delete('item1');f.lists.allowed=[];
 f.files.set('item3',doc('item3'));f.control.respond=u=>u.pathname.endsWith('/item2')?new Response(null,{status}):null;
 f.feeds.delta1={changes:[{fileId:'item1',removed:true}],nextPageToken:'debt2'};
 f.feeds.debt2={changes:[{fileId:'item2',file:doc('item2')}],nextPageToken:'debt3'};
 f.feeds.debt3={changes:[{fileId:'item3',file:doc('item3')}],newStartPageToken:'delta2'};
 f.feeds.delta2={changes:[],newStartPageToken:'delta2'};
 f.advance(900000);await tickUntil(f,()=>JSON.parse(f.state().cursor).feed==='delta2');
 assert.ok(folderJobs(f).some(job=>job.item_id==='item2'),'the covered page retained unfinished file review');
 await tickUntil(f,()=>folderJobs(f).some(job=>job.item_id==='item2' && job.issue));
 assert.ok(f.calls.some(c=>c.path.endsWith('/item2')),'per-file permission decision reached');
 assert.deepEqual(docs(f),['item1','item3']);assert.equal(f.first("SELECT content_hash FROM documents WHERE doc_uid='drive:item1'").content_hash,prior);
 assert.deepEqual(f.rows("SELECT item_id FROM refresh_history_items WHERE source='drive' AND state='blocked' ORDER BY item_id").map(row=>row.item_id),['item1','item2']);
 assertDriveReviewIncomplete(f,lastSuccess);
 const {search}=await import('../src/lib/store-d1.js');const result=await search(f.env,{query:'Synthetic source evidence',limit:10});
 assert.match(result.results.find(r=>r.source_id==='item1').text,/historical.*current.*unverified/i);
});

test('Drive cannot cover an unread file until its obligation commits in the same transaction',async t=>{
 const f=await fixture(t);f.files.get('item1').mimeType='image/png';f.control.fail=true;
 const batch=f.env.DB.batch;let reached=0;
 f.env.DB.batch=async statements=>{if(f.control.fail && statements.some(s=>/INSERT INTO refresh_history_items/.test(s.sql))){reached++;throw Error('synthetic debt failure');}return batch(statements);};
 await scheduled(f);assert.equal(reached,1);assert.equal(JSON.parse(f.state().cursor).phase,'walk');
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='drive'").n,0);
 f.control.fail=false;f.advance(5000);await settled(f);
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE source='drive' AND state='blocked'").n,1);
});

function assertDriveReviewIncomplete(f,lastSuccess){
 const state=f.state(),{window}=JSON.parse(state.cursor);
 assert.ok(lastSuccess>0,'a verified refresh preceded the review');
 assert.equal(state.outcome,'partial');
 assert.equal(state.last_success_at,lastSuccess);
 assert.equal(window.complete,false);
 const receipt=f.first('SELECT walk_complete,provider_check_complete FROM sync_runs WHERE run_id=?',window.id);
 assert.equal(receipt.walk_complete,0);
 assert.equal(receipt.provider_check_complete,0);
 assert.equal(f.first('SELECT count(*) n FROM owner_removals').n,0);
}

for(const removed of [false,true])test(`a cloud Drive ${removed?'removed':'moved-out'} folder reviews affected descendants and preserves the healthy feed`,async t=>{
 const f=await fixture(t),nested=folder('nested',['allowed']);f.files.set('nested',nested);f.files.get('item1').parents=['nested'];
 f.lists.allowed=['nested'];f.lists.nested=['item1'];await settled(f);assert.deepEqual(docs(f),['item1']);
 const lastSuccess=f.state().last_success_at,offset=f.calls.length;
 const prior=f.first("SELECT content_hash,meta FROM documents WHERE doc_uid='drive:item1'");
 const chunks=f.rows("SELECT * FROM chunks WHERE doc_uid='drive:item1'");
 if(removed)f.files.delete('nested');
 else{nested.parents=['outside'];nested.version='2';}
 f.lists.allowed=['item2'];
 const first=feedWindow(f,removed?{fileId:'nested',removed:true}:folderEvent(nested),folderEvent(f.files.get('item2')));
 await tickUntil(f,()=>JSON.parse(f.state().cursor).feed==='folder-end' && folderJobs(f).some(job=>job.item_id==='item1' && job.issue));
 const review=folderJobs(f).find(job=>job.item_id==='item1');
 assert.equal(review.event_token,first);
 assert.ok(f.calls.slice(offset).some(c=>c.path.endsWith('/item1')),'retained descendant was checked');
 assert.ok(!f.calls.slice(offset).some(c=>c.query.q || c.query.alt==='media' && c.path.endsWith('/item1')),'review stays targeted to the affected subtree');
 assert.deepEqual(docs(f),['item1','item2']);
 assert.deepEqual(f.first("SELECT content_hash,meta FROM documents WHERE doc_uid='drive:item1'"),prior);
 assert.deepEqual(f.rows("SELECT * FROM chunks WHERE doc_uid='drive:item1'"),chunks);
 const obligation=f.first("SELECT state,obligation FROM refresh_history_items WHERE source='drive' AND item_id='item1'");
 assert.equal(obligation.state,'blocked');
 assert.equal(obligation.obligation,removed?'DRIVE_CLOUD_CURRENT_STATE_PENDING':'DRIVE_CLOUD_RECONCILE_PENDING');
 assert.equal(f.first("SELECT stale_reason FROM sources WHERE name='drive'").stale_reason,'DRIVE_FOLDER_REVIEW_PENDING');
 assertDriveReviewIncomplete(f,lastSuccess);
});
