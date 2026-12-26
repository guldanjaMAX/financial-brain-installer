import {historyCloudSettings,historyCloudToken} from './fixtures/history-cloud-token.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { createRefreshClient } from '../operations/refresh-ownership.mjs';
const BASE='https://history.invalid', START=Date.parse('2026-12-03T12:00:00Z');
async function fixture(t) {
  let time=START;t.mock.method(Date,'now',()=>time);
  const f=await createProductFixture({env:historyCloudSettings(BASE)});t.after(()=>f.close());
  f.sqlite.function('unixepoch',{varargs:true},()=>time/1000);
  f.raw(`INSERT INTO google_cloud_connections(tenant_id,state_hash,redirect_uri,client_id,expires_at,browser_hash,scopes,token_sealed)
    VALUES('primary',?,?,'fixture',?,'fixture',?,?)`, 'a'.repeat(43),f.env.GOOGLE_OAUTH_REDIRECT_URI,time+3600000,
    'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',await historyCloudToken(f.env,'a'.repeat(43),time));
  let cloudMailbox='fixture@example.invalid',cloudCalls=0,historyCalls=0,cloudHistoryId='200',cloudProfileId='200',cloudRecords=[],historyExpired=false,historyStatus=200,historyRetryAfter=null,historyNextPage=null;
  t.mock.method(globalThis,'fetch',async url=>{
    const u=new URL(url);assert.equal(u.origin,'https://gmail.googleapis.com');
    if(u.pathname.endsWith('/profile')) {cloudCalls++;return Response.json({emailAddress:cloudMailbox,historyId:cloudProfileId});}
    assert.ok(u.pathname.endsWith('/history'));historyCalls++;
    if(historyExpired)return new Response(null,{status:404});
    if(historyStatus!==200)return Response.json({error:{code:historyStatus,status:'UNAVAILABLE',errors:[{reason:'backendError'}]}},{status:historyStatus,headers:historyRetryAfter?{'Retry-After':historyRetryAfter}:{}});
    return Response.json({historyId:cloudHistoryId,history:cloudRecords,...(historyNextPage?{nextPageToken:historyNextPage}:{})});
  });
  const requests=[];
  const client=createRefreshClient({base:BASE,adminKey:f.env.ADMIN_KEY,request:async(url,opts)=>{
    requests.push(JSON.parse(opts.body??'null')?.action??'read');return f.worker.fetch(new Request(url,opts),f.env,{});
  }});
  return {...f,client,requests,cloudMailbox:value=>cloudMailbox=value,cloudCalls:()=>cloudCalls,historyCalls:()=>historyCalls,cloudHistory:({id='200',profileId=id,records=[],expired=false,status=200,retryAfter=null,nextPageToken=null}={})=>{cloudHistoryId=id;cloudProfileId=profileId;cloudRecords=records;historyExpired=expired;historyStatus=status;historyRetryAfter=retryAfter;historyNextPage=nextPageToken;},advance:ms=>time+=ms,clock:()=>time,row:()=>f.first("SELECT * FROM refresh_sources WHERE source='gmail'")};
}
async function start(f) {return f.client.startHistory('gmail',{mailbox:'fixture@example.invalid',since:null,writersQuiescent:true});}
// History and crash recovery count three independent physical chunks.
const envelope=id=>({source_type:'gmail',source_id:id,title:'Synthetic evidence',content:`Synthetic service ${id} cost is USD 42 for December 2026.`,
  occurred_at:new Date(START).toISOString(),date_source:'gmail_internal',date_reliable:true,text_reliable:true,metadata:{labels:['INBOX']}});
function provider(f,{count=3}={}) {
  let failure=null,expired=false;const calls=[];
  const read=async({state,operation,id,pageToken,history})=>{
    calls.push({operation,id,pageToken,history});
    if(failure)throw failure;
    if(operation==='profile')return {mailbox:'fixture@example.invalid',historyId:'100'};
    if(operation==='inventory')return {ids:Array.from({length:count},(_,i)=>'m'+(i+1)),nextPageToken:null};
    if(operation==='history')return expired?{expired:true}:{ids:[],deletedIds:[],expired:false,historyId:'200',hasMore:false,continuation:null};
    return {envelope:envelope(id),version:'100'};
  };
  return {read,calls,fail:value=>failure=value,expire:()=>expired=true,recover:()=>expired=false};
}
async function slice(f,p,extra={}) {const {runHistoryLoadSlice}=await import('../operations/history-load-run.mjs');return runHistoryLoadSlice({client:f.client,source:'gmail',read:p.read,now:f.clock,...extra});}
test('the one-time raw history loader cannot certify a body while dropping independent attachment children',async t=>{
 const f=await fixture(t);await start(f);
 const {createLocalHistoryReader}=await import('../operations/history-load-run.mjs');
 const {read:rawRead,csv}=await import('./helpers/gmail-attachment-fixtures.mjs');
 let decisions=0;
 const transport=async url=>{
  const u=new URL(url);
  if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'100'});
  if(u.pathname.endsWith('/messages'))return Response.json({messages:[{id:'m1'}]});
  if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[]});
  throw Error('Unexpected legacy reader operation');
 };
 const local=createLocalHistoryReader({tokenProvider:async()=>'fixture-token',now:f.clock});
 const p={read:async args=>args.operation==='message'?(decisions++,rawRead([csv],{id:args.id})):local(args)};
 const progress=await slice(f,p,{transport});
 assert.equal(decisions,1,'real raw MIME acquisition and attachment extraction were reached');
 assert.equal(progress.blocked,1,'independent children require their own acceptance before history can be certified');
 assert.equal(progress.loaded,0);
 assert.equal(progress.phase,'coverage_pending');
});

function attachmentHistoryProvider(f,{long=false,body='Synthetic November invoice is attached.',rawUnavailable=false,unsupported=false}={}) {
 const bytes=Buffer.from('Item,Amount\n'+(long?Array.from({length:1800},(_,i)=>`Synthetic line ${i},1234.56`).join('\n'):'Synthetic invoice,1234.56\n'));
 const calls=[];
 const transport=async url=>{
  const u=new URL(url);calls.push(u.pathname+u.search);
  if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'100'});
  if(u.pathname.endsWith('/messages'))return Response.json({messages:[{id:'m1'}]});
  if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[]});
  if(u.pathname.includes('/attachments/'))return Response.json({data:bytes.toString('base64url'),size:bytes.length});
  if(u.searchParams.get('format')==='full')return Response.json({id:'m1',historyId:'110',labelIds:['INBOX'],internalDate:String(START),payload:{
   mimeType:'multipart/mixed',headers:[{name:'Subject',value:'Synthetic November invoice'},{name:'From',value:'fixture@example.invalid'}],parts:[
    {mimeType:'text/plain',body:{data:Buffer.from(body).toString('base64url')}},
    {filename:unsupported?'invoice.zip':'invoice.csv',mimeType:unsupported?'application/zip':'text/csv',body:{attachmentId:'invoice',size:bytes.length}}]}});
  assert.equal(u.searchParams.get('format'),'raw');
  if(rawUnavailable)return new Response(null,{status:413});
  const {mime}=await import('./helpers/gmail-attachment-fixtures.mjs');
  return Response.json({id:'m1',historyId:'110',labelIds:['INBOX'],internalDate:String(START),raw:mime([{name:'invoice.csv',mime:'text/csv',bytes}],body).toString('base64url')});
 };
 const reader=async()=>{const {createLocalHistoryReader}=await import('../operations/history-load-run.mjs');return createLocalHistoryReader({tokenProvider:async()=>'fixture-token',now:f.clock});};
 return {calls,transport,reader};
}
test('managed attachment inventory does not require a second whole raw-message download',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f,{rawUnavailable:true});
 const progress=await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.ok(p.calls.some(x=>x.includes('/messages/m1')),'the real message acquisition decision was reached');
 assert.equal(progress.loaded,1);
 assert.equal(p.calls.filter(x=>x.includes('format=raw')).length,0);
 assert.equal(p.calls.filter(x=>x.includes('/attachments/invoice')).length,1);
});
test('fresh managed Gmail accepts attachment children before promotion and rechecks their current chunks',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f);
 const progress=await slice(f,{read:await p.reader()},{transport:p.transport,maxUnits:10});
 assert.ok(p.calls.some(x=>x.includes('format=full')),'real structured MIME inventory was reached');
 assert.equal(p.calls.filter(x=>x.includes('format=raw')).length,0,'independent children do not require a duplicate raw acquisition');
 assert.ok(p.calls.some(x=>x.includes('/attachments/invoice')),'real bounded child acquisition was reached');
 assert.equal(progress.loaded,1);assert.equal(progress.blocked,0);
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source_id LIKE 'm1#mime%'").n,1);
 assert.match(f.first("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").text,/1234\.56/);
 assert.equal(f.first('SELECT count(*) n FROM fin_transactions').n,0);
 const {gmailAttachmentFamilyCurrentSql}=await import('../worker/src/lib/gmail-attachment-state.js');
 assert.equal(f.first(`SELECT ${gmailAttachmentFamilyCurrentSql('d')} AS valid FROM documents d WHERE source_id='m1'`).valid,1,'the actual family predicate accepts current canonical children');
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 const promoted=await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(promoted.mode,'cloud');assert.equal(JSON.parse(promoted.cursor).history,'200');
});
test('a managed history attachment tail resumes with a new reader without re-fetching accepted bytes',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f,{long:true});
 await slice(f,{read:await p.reader()},{transport:p.transport,maxUnits:4});
 assert.ok(p.calls.some(x=>x.includes('/attachments/invoice')),'the first real child acquisition was reached');
 assert.ok(JSON.parse(f.row().cursor).pending?.attachments,'the staged tail has a durable cursor position');
 assert.equal((await f.client.historyProgress('gmail')).blocked,1);
 for(let i=0;i<20&&JSON.parse(f.row().cursor).phase!=='ready';i++){f.advance(5000);await slice(f,{read:await p.reader()},{transport:p.transport});}
 const progress=await f.client.historyProgress('gmail');
 assert.equal(progress.loaded,1);assert.equal(progress.blocked,0);
 assert.equal(p.calls.filter(x=>x.includes('/attachments/invoice')).length,1);
 assert.equal(p.calls.filter(x=>x.includes('format=raw')).length,0);
 assert.ok(f.first("SELECT count(*) n FROM documents WHERE source_id LIKE 'm1#mime%'").n>1);
});

test('history resumes a committed child after response loss without another raw or attachment acquisition',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f,{long:true});
 let lost=0;
 const client={...f.client,async coverLaptop(...args){
  const answer=await f.client.coverLaptop(...args);
  if(!lost&&args[2]?.type==='attachment'){lost++;throw Error('Synthetic accepted child response loss');}
  return answer;
 }};
 await slice(f,{read:await p.reader()},{transport:p.transport,client});
 assert.equal(lost,1,'the real accepted child response was lost');
 assert.ok(JSON.parse(f.row().cursor).pending.attachments.part>0,'D1 retained the committed physical position');
 f.advance(300001);
 for(let i=0;i<20&&JSON.parse(f.row().cursor).phase!=='ready';i++){await slice(f,{read:await p.reader()},{transport:p.transport});f.advance(5000);}
 assert.equal((await f.client.historyProgress('gmail')).loaded,1);
 assert.equal(p.calls.filter(x=>x.includes('/attachments/invoice')).length,1);
 assert.equal(p.calls.filter(x=>x.includes('format=raw')).length,0);
});

test('a withheld history body still stores safe attachments and retains its own explicit obligation',async t=>{
 const f=await fixture(t);await start(f);const marker=['sk','proj','A7'.repeat(20)].join('-');
 const p=attachmentHistoryProvider(f,{body:'Synthetic body credential '+marker});
 const progress=await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.ok(p.calls.some(x=>x.includes('/attachments/invoice')),'independent attachment acquisition was reached');
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source_id LIKE 'm1#mime%'").n,1);
 assert.equal(progress.blocked,1);assert.equal(progress.loaded,0);
 assert.equal(f.first("SELECT obligation FROM refresh_history_items WHERE item_id='m1'").obligation,'GMAIL_CLOUD_BODY_PENDING');
 assert.doesNotMatch(JSON.stringify(f.rows('SELECT text FROM chunks')),new RegExp(marker));
});

for(const suffix of ['#part1of2','#mime1.2#part1of2'])test(`history retains a legacy structural family whose extraction metadata is absent: ${suffix}`,async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f);
 const owned=await f.client.claimLaptop('gmail',await f.client.read('gmail'));
 f.raw('INSERT INTO refresh_commit_guard(source,generation,lease_id) VALUES(?,?,?)','gmail',owned.generation,owned.leaseId);
 f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta) VALUES(?,'gmail',?,'Synthetic retained body',1,?,?)",'gmail:m1'+suffix,'m1'+suffix,'b'.repeat(64),JSON.stringify({part_of:'m1'}));
 f.raw('DELETE FROM refresh_commit_guard WHERE source=?','gmail');
 await f.client.finishLaptop('gmail',owned,{failed:false});
 const progress=await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.ok(p.calls.some(x=>x.includes('format=full')),'the real legacy-family admission decision was reached');
 assert.equal(progress.blocked,1);assert.equal(progress.loaded,0);
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='gmail'").n,1);
 assert.equal(f.first('SELECT content_hash FROM documents WHERE source_id=?','m1'+suffix).content_hash,'b'.repeat(64));
});

test('an unsafe body placeholder cannot replace an invalid original message identity',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f),local=await p.reader();
 const marker=['sk','proj','A7'.repeat(20)].join('-');let messages=0;
 const read=async args=>{
  const result=await local(args);
  if(args.operation==='message'){messages++;result.envelope.source_id='other-message';result.envelope.content+=' Synthetic credential '+marker;}
  return result;
 };
 await slice(f,{read},{transport:p.transport});
 assert.equal(messages,1,'the actual original-identity and credential decisions were reached');
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='gmail'").n,0);
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='loaded'").n,0);
 assert.equal(JSON.parse(f.row().cursor).pending.ids[0],'m1','the rejected identity keeps its exact pending checkpoint');
});

test('history promotion rejects restored-away child chunks even when its body proof is intact',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f);
 await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.equal((await f.client.historyProgress('gmail')).loaded,1,'the complete parent and child acceptance was reached');
 const owned=await f.client.claimLaptop('gmail',await f.client.read('gmail'));
 f.raw('BEGIN');
 try {
  f.raw('INSERT INTO refresh_commit_guard(source,generation,lease_id) VALUES(?,?,?)','gmail',owned.generation,owned.leaseId);
  f.raw("DELETE FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'");
  f.raw('DELETE FROM refresh_commit_guard WHERE source=?','gmail');f.raw('COMMIT');
 } catch(error){f.raw('ROLLBACK');throw error;}
 await f.client.finishLaptop('gmail',owned,{failed:false});
 assert.equal(f.first("SELECT count(*) n FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").n,0,'the exact restored-away child fault was injected under the real source fence');
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 const before=f.requests.length,checked=f.historyCalls(),expected=await f.client.read('gmail');
 await assert.rejects(()=>f.client.promoteHistory('gmail',{expected}));
 assert.ok(f.requests.slice(before).includes('history-promote'),'the actual promotion decision was reached');
 assert.equal(f.historyCalls(),checked+1,'the final promotion guard was reached after the real quiet provider check');
 assert.equal(f.row().mode,'laptop');
});

test('fully accounted history attachment skips permit cloud takeover while keeping source coverage incomplete',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f,{unsupported:true});
 await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.ok(p.calls.some(x=>x.includes('format=full')),'the actual unsupported MIME decision was reached');
 assert.equal(p.calls.filter(x=>x.includes('/attachments/')).length,0,'disallowed bytes are not acquired');
 assert.match(f.first("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").text,/invoice\.zip.*format is not read.*contents are missing/s);
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 const progress=await f.client.historyProgress('gmail');
 assert.equal(progress.blocked,1,'the known missing reading remains counted');
 assert.equal(progress.phase,'ready','a completed named skip must not strand future Gmail updates on the laptop');
 const promoted=await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(promoted.mode,'cloud');
 assert.deepEqual({...f.first("SELECT status,stale_reason FROM sources WHERE name='gmail'")},{status:'ready',stale_reason:null});
 const run=f.first("SELECT walk_complete,provider_check_complete,docs_failed FROM sync_runs WHERE run_id LIKE 'gmail-history:%'");
 assert.deepEqual({...run},{walk_complete:0,provider_check_complete:1,docs_failed:0},'cloud ownership must not turn the known omission into complete coverage');
});

test('an accounted skip cannot authorize takeover after its named evidence chunks disappear',async t=>{
 const f=await fixture(t);await start(f);const p=attachmentHistoryProvider(f,{unsupported:true});
 await slice(f,{read:await p.reader()},{transport:p.transport});
 assert.equal(f.first("SELECT count(*) n FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").n,1,'the real named skip was first accepted');
 const owned=await f.client.claimLaptop('gmail',await f.client.read('gmail'));
 f.raw('INSERT INTO refresh_commit_guard(source,generation,lease_id) VALUES(?,?,?)','gmail',owned.generation,owned.leaseId);
 f.raw("DELETE FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'");
 f.raw('DELETE FROM refresh_commit_guard WHERE source=?','gmail');
 await f.client.finishLaptop('gmail',owned,{failed:false});
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 assert.equal((await f.client.historyProgress('gmail')).phase,'ready','the saved accounted disposition is present, so only current readback can protect takeover');
 const checked=f.historyCalls(),expected=await f.client.read('gmail');
 await assert.rejects(()=>f.client.promoteHistory('gmail',{expected}));
 assert.equal(f.historyCalls(),checked+1,'the final transactional evidence guard was reached');
 assert.equal(f.row().mode,'laptop');
});
test('fresh managed Gmail captures H0, commits canonical records and derives progress from durable state',async t=>{
  const f=await fixture(t);await start(f);const p=provider(f);
  const r=await slice(f,p);assert.equal(r.phase,'indexing');assert.equal(r.loaded,3);assert.equal(r.inventoried,3);
  assert.deepEqual(p.calls.map(c=>c.operation),['profile','inventory','message','message','message','history']);
  assert.equal(f.first('SELECT count(*) n FROM documents').n,3);assert.equal(f.first('SELECT count(*) n FROM chunks').n,3);
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,3);assert.equal(f.row().mode,'laptop');
  assert.equal(f.first("SELECT status FROM sources WHERE name='gmail'").status,'error','partial history is never ready before indexing and promotion');
});
test('identical Gmail history bodies keep all three receipts and share one indexed copy',async t=>{
  const f=await fixture(t);await start(f);const p=provider(f),read=p.read;
  p.read=async args=>{
    const result=await read(args);
    if(result.envelope) result.envelope.content='Synthetic service cost is USD 42 for December 2026.';
    return result;
  };
  const r=await slice(f,p);
  assert.equal(r.loaded,3);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='loaded'").n,3);
  assert.equal(f.first("SELECT count(*) n FROM documents").n,3);
  assert.equal(f.first("SELECT count(*) n FROM chunks").n,1);
  assert.equal(f.first(`SELECT count(*) n FROM documents d JOIN chunks c
    ON c.doc_uid=json_extract(d.meta,'$.duplicate_of') WHERE d.source='gmail' AND c.source='gmail'`).n,2);
  assert.equal(f.first("SELECT count(*) n FROM vector_outbox").n,1);
  assert.equal((await f.client.historyProgress('gmail')).indexPending,1);
});
test('429 storm beyond three attempts retains retry-at across restart and eventually continues',async t=>{
  const f=await fixture(t);await start(f);const p=provider(f);p.fail(Object.assign(new Error('synthetic quota'),{status:429,retryAfter:'600'}));
  for(let i=0;i<5;i++) {await slice(f,p);const n=p.calls.length;await slice(f,p);assert.equal(p.calls.length,n);assert.ok(f.row().next_attempt_at>=f.clock()+600000);f.advance(600001);}
  assert.equal(p.calls.length,5,'five actual provider decisions reached');p.fail(null);
  assert.equal((await slice(f,p)).loaded,3);
});
test('expired history rebuilds inventory without discarding accepted canonical records',async t=>{
  const f=await fixture(t);await start(f);const p=provider(f);await slice(f,p,{maxUnits:4});assert.equal(f.first('SELECT count(*) n FROM documents').n,2);
  f.advance(3*86400000);p.expire();await slice(f,p);assert.ok(p.calls.some(c=>c.operation==='history'));
  assert.equal(JSON.parse(f.row().cursor).phase,'anchor');assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
  p.recover();await slice(f,p);assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,3,'unchanged replay creates no embedding debt');
});
test('promotion verifies obligations, fences stale generation and resolves response loss by readback',async t=>{
  const f=await fixture(t);await start(f);const p=provider(f);await slice(f,p);
  const old=await f.client.read('gmail');const held=await f.client.claimLaptop('gmail',old);
  await assert.rejects(()=>f.client.promoteHistory('gmail',{expected:old}));
  await f.client.finishLaptop('gmail',held,{failed:false});
  const state=await f.client.read('gmail');await assert.rejects(()=>f.client.promoteHistory('gmail',{expected:state}));
  assert.ok(f.requests.filter(x=>x==='history-promote').length>=2,'promotion decision reached');
  f.raw('DELETE FROM vector_outbox');
  await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
  f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
  const current=await f.client.read('gmail');const promoted=await f.client.promoteHistory('gmail',{expected:current});
  assert.equal(promoted.mode,'cloud');assert.ok(promoted.generation>held.generation);
  await assert.rejects(()=>f.client.coverLaptop('gmail',held,{type:'anchor',from:held.cursor,history:'999'}));
  assert.deepEqual(await f.client.promoteHistory('gmail',{expected:current}),promoted);
});
for(const status of [403,500,503,0])test(`durable provider retry ${status} survives restart without a hot loop`,async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);p.fail(Object.assign(new Error('synthetic provider failure'),{status,retryAfter:'900'}));
 await slice(f,p);assert.equal(p.calls.length,1);assert.equal((await f.client.historyProgress('gmail')).retryAt,f.clock()+900000);
 await slice(f,p);assert.equal(p.calls.length,1,'retry decision reached without another provider call');f.advance(900001);p.fail(null);
 assert.equal((await slice(f,p)).loaded,3);
});
test('three days off with valid history resumes the exact pending suffix',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);await slice(f,p,{maxUnits:3});assert.equal((await f.client.historyProgress('gmail')).loaded,1);
 const saved=f.row().cursor;f.advance(3*86400000);await slice(f,p);
 assert.equal(p.calls.filter(x=>x.operation==='inventory').length,1);assert.equal(p.calls.filter(x=>x.id==='m1').length,1);
 assert.equal(p.calls.find(x=>x.operation==='history').history,'100');assert.notEqual(f.row().cursor,saved);
 assert.equal((await f.client.historyProgress('gmail')).loaded,3);
});
test('duplicate inventory IDs across pages do not repeat canonical or embedding work',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);const read=p.read;
 p.read=async args=>args.operation==='inventory'?(p.calls.push({operation:'inventory',pageToken:args.pageToken}),{ids:['m1'],nextPageToken:args.pageToken===null?'next':null}):read(args);
 await slice(f,p);assert.equal(p.calls.filter(x=>x.id==='m1').length,2,'duplicate fetch path reached');
 assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,1);
 assert.equal((await f.client.historyProgress('gmail')).inventoried,1);
});
test('changed consent and wrong mailbox stop before advancing a managed cursor',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);const read=p.read;
 p.read=async args=>args.operation==='profile'?(p.calls.push({operation:'profile'}),{mailbox:'other@example.invalid',historyId:'100'}):read(args);
 await slice(f,p);assert.equal(p.calls.length,1);assert.equal(JSON.parse(f.row().cursor).phase,'anchor');
 f.advance(300001);p.read=read;f.raw("UPDATE google_cloud_connections SET state_hash=?",'b'.repeat(43));
 await slice(f,p);assert.equal(JSON.parse(f.row().cursor).phase,'anchor');assert.ok(f.requests.includes('unit'),'stale consent submitted to actual worker');
});
test('unreadable message stays visible while later healthy work continues; promotion remains held',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f),read=p.read;
 p.read=async args=>args.operation==='message' && args.id==='m1'?{skip:{},unreadable_content:'parse'}:read(args);
 const r=await slice(f,p);assert.equal(r.blocked,1);assert.equal(r.loaded,2);
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
 assert.ok(f.requests.includes('history-promote'));
});
test('promotion rechecks accepted parts rather than trusting counts or saved progress',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);await slice(f,p);
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 // Emulate a damaged restored database, using the real source fence to prove
 // an ordinary unfenced delete is rejected before injecting the corruption.
 assert.throws(()=>f.raw("DELETE FROM chunks WHERE source='gmail'"),/REFRESH_LEASE_REQUIRED/);
 f.sqlite.exec('DROP TRIGGER refresh_fence_chunks_delete');f.raw("DELETE FROM chunks WHERE chunk_ix=0 AND doc_uid='gmail:m1'");
 await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
 assert.equal(f.row().mode,'laptop');assert.ok(f.requests.includes('history-promote'));
});
test('production cloud adapter continues history from the promoted anchor with the PC absent',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 const calls=[];const {runRefreshSource}=await import('../worker/src/lib/refresh-runner.js');
 const {createGmailRefreshAdapter}=await import('../worker/src/lib/gmail-refresh.js');
 // Cloud token exchange uses a separate injected production-shaped reader in
 // this test; the Worker builder and canonical writes remain the real adapter.
 const adapter=createGmailRefreshAdapter({env:f.env,row:f.row()});
 const factory=async()=>({...adapter,async next({cursor}) {
   calls.push(cursor);const c=JSON.parse(cursor);
   const proposal=!c.active?{from:cursor,type:'start',observedAt:START,runId:'12345678-1234-4234-8234-123456789abc'}:
     !c.pending?{from:cursor,type:'page',observedAt:START,page:{messageIds:['m1','m4'],nextPageToken:null,nextCursor:'300'}}:
     {from:cursor,type:'message',result:{outcome:'ok',envelope:{...envelope(c.pending.ids[0]),...(c.pending.ids[0]==='m1'?{content:'Synthetic amended service cost is USD 99 for December 2026.'}:{})}}};
   return adapter.fromLaptop(proposal,{cursor});
 }});
 const result=await runRefreshSource(f.env,'gmail','cloud',factory,{now:()=>0});
 assert.equal(result.code,'complete');assert.equal(JSON.parse(calls[0]).history,'200');
 assert.equal(f.first('SELECT count(*) n FROM documents').n,4);assert.equal(JSON.parse(f.row().cursor).history,'300');
 assert.match(f.first("SELECT text FROM chunks WHERE doc_uid='gmail:m1' AND chunk_ix=0").text,/USD 99/,'the promoted replay sequence admits an edit to a previously accepted message');
});
test('a retained content obligation can be retried through the same fenced protocol',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f),read=p.read;
 p.read=async args=>args.operation==='message' && args.id==='m1'?{unreadable_content:'parse'}:read(args);
 assert.equal((await slice(f,p)).blocked,1);
 const state=await f.client.read('gmail'),owned=await f.client.claimLaptop('gmail',state);
 await f.client.coverLaptop('gmail',owned,{from:owned.cursor,type:'retry'});await f.client.finishLaptop('gmail',owned,{failed:false});
 p.read=read;const result=await slice(f,p);assert.equal(result.blocked,0);assert.equal(result.loaded,3);
});
for(const kind of ['large','partial'])test(`${kind} extraction remains a durable obligation while healthy IDs continue`,async t=>{
 const f=await fixture(t);await start(f);const p=provider(f),read=p.read;
 p.read=async args=>{const r=await read(args);if(args.operation==='message' && args.id==='m1') {
  if(kind==='large')r.envelope.content='Synthetic invoice details for December 2026. '.repeat(3000);
  else r.envelope.partial_flags={attachments_omitted:true};
 }return r;};
 const result=await slice(f,p);assert.equal(result.blocked,1);assert.equal(result.loaded,2);
 assert.ok(p.calls.some(c=>c.id==='m3'),'later healthy provider decision reached');
});
test('scope drift and duplicate page tokens cannot certify history',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f),read=p.read;
 p.read=async args=>args.operation==='inventory'?(p.calls.push({operation:'inventory',pageToken:args.pageToken}),{ids:['m1'],nextPageToken:'repeated'}):read(args);
 await slice(f,p);assert.equal((await f.client.historyProgress('gmail')).inventoryComplete,false);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(JSON.parse(f.row().cursor).pageToken,'repeated');
 assert.ok(p.calls.filter(c=>c.operation==='inventory').length>=2);
});
test('migration replay and recovery keep live history authority out of portable exports',async t=>{
 const f=await fixture(t);const {readFileSync}=await import('node:fs');
 f.sqlite.exec(readFileSync(new URL('../migrations/d1/0101_history_load.sql',import.meta.url),'utf8'));await start(f);
 const recovery=await import('../operations/cloudflare-recovery-adapter.mjs');
 const exported=recovery.recoveryExportTables([{version:101}]);
 assert.ok(exported.includes('documents'),'current-schema export decision reached');
 for(const name of ['refresh_history_loads','refresh_history_items','refresh_history_pages']) {
  assert.ok(recovery.RECOVERY_DURABLE_TABLES.includes(name));assert.ok(!exported.includes(name));
  assert.ok(!recovery.V048_RECOVERY_DURABLE_TABLES.includes(name));
 }
 assert.equal(f.row().mode,'laptop');
});
test('bounded slice and battery pause do not read ahead or lose durable pending IDs',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);
 await slice(f,p,{power:()=>({onBattery:true})});assert.equal(p.calls.length,0);assert.equal(f.requests.filter(x=>x==='claim').length,0);
 await slice(f,p,{maxUnits:3,quotaUnits:60});assert.equal(p.calls.length,2);assert.equal((await f.client.historyProgress('gmail')).pending,3);
 await slice(f,p);assert.equal((await f.client.historyProgress('gmail')).loaded,3);
});
test('catchup honors hasMore even when a bounded history suffix ends without a page continuation',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f),read=p.read;let pages=0;
 p.read=async args=>args.operation==='history'?(p.calls.push({operation:'history',history:args.history}),++pages===1?
  {ids:['m4'],deletedIds:[],expired:false,historyId:'200',hasMore:true,continuation:null}:
  {ids:[],deletedIds:[],expired:false,historyId:'300',hasMore:false,continuation:null}):read(args);
 const result=await slice(f,p);assert.equal(pages,2);assert.equal(result.loaded,4);assert.equal(JSON.parse(f.row().cursor).history,'300');
 assert.deepEqual(p.calls.filter(x=>x.operation==='history').map(x=>x.history),['100','200']);
});
test('actual D1 item fence rejects a delayed writer after atomic promotion',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 const state=await f.client.read('gmail'),owned=await f.client.claimLaptop('gmail',state),stale=f.row();
 await f.client.finishLaptop('gmail',owned,{failed:false});
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 const {completeUnit}=await import('../worker/src/lib/refresh-store.js'),{prepare}=await import('../worker/src/lib/commit-boundary.js');
 const before=f.seen.sql.length;
 await assert.rejects(()=>completeUnit(f.env,stale,{cursor:stale.cursor,nextCursor:stale.cursor+' ',complete:false,
  guards:[prepare("UPDATE sources SET stale_reason='SYNTHETIC_LATE_WRITE' WHERE name='gmail'")]}),e=>e.code==='fenced');
 assert.ok(f.seen.sql.slice(before).some(sql=>sql.includes('AS refresh_guard')),'actual transactional generation fence reached');
 assert.equal(f.first("SELECT stale_reason FROM sources WHERE name='gmail'").stale_reason,null);
});
test('scope drift at promotion cannot be hidden by a completed baseline receipt',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 const owned=await f.client.claimLaptop('gmail',await f.client.read('gmail'));
 f.raw("INSERT INTO refresh_commit_guard VALUES('gmail',?,?)",owned.generation,owned.leaseId);
 f.raw("UPDATE sources SET scope=? WHERE name='gmail'",JSON.stringify({since:'2026-01-01'}));
 f.raw("DELETE FROM refresh_commit_guard WHERE source='gmail'");await f.client.finishLaptop('gmail',owned,{failed:false});
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
 assert.equal(f.row().mode,'laptop');assert.ok(f.requests.includes('history-promote'));
});
test('an empty registered Gmail source can begin',async t=>{
 const f=await fixture(t);f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES('gmail','gmail','pending','2026-12-03')");
 await start(f);assert.equal((await slice(f,provider(f))).loaded,3);
});
for(const kind of ['retained','wrong-kind','wrong-scope'])test(`${kind} source cannot be silently adopted for a fresh history job`,async t=>{
 const f=await fixture(t);
 f.raw("INSERT INTO sources(name,kind,status,created_at,scope) VALUES('gmail',?,'pending','2026-12-03',?)",kind==='wrong-kind'?'drive':'gmail',kind==='wrong-scope'?JSON.stringify({since:'2026-01-01'}):null);
 if(kind==='retained')f.raw("UPDATE sources SET status='ready' WHERE name='gmail'");
 await assert.rejects(()=>start(f));assert.ok(f.requests.includes('history-start'),'real history-start router reached');
 assert.equal(f.first('SELECT count(*) n FROM refresh_sources').n,0);
});
test('a 5xx Retry-After response survives the local connector error wrapper',async t=>{
 const f=await fixture(t);await start(f);let calls=0;
 const transport=async()=>{calls++;return Response.json({error:{code:503,status:'UNAVAILABLE',errors:[{reason:'backendError'}]}},{status:503,headers:{'Retry-After':'3600'}});};
 const p={read:async({budget})=>{const response=await budget.request('https://gmail.googleapis.com/gmail/v1/users/me/profile',{}, {metadata:true});
  assert.equal(response.status,503);throw Object.assign(new Error('synthetic wrapped provider error'),{status:503});}};
 const progress=await slice(f,p,{transport});assert.equal(calls,1);assert.equal(progress.retryAt,f.clock()+3600000);
});
test('progress does not claim cloud execution after an explicit return to laptop',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});await f.client.returnToLaptop('gmail');
 const p=await f.client.historyProgress('gmail');assert.equal(p.mode,'laptop');assert.equal(p.phase,'returned');assert.equal(p.loaded,3);
});
test('progress names indexing and coverage debt instead of claiming readiness',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 assert.equal(JSON.parse(f.row().cursor).phase,'ready','baseline and catchup decision reached');
 const pending=await f.client.historyProgress('gmail');assert.equal(pending.phase,'indexing');assert.equal(pending.indexPending,3);
 f.raw('DELETE FROM vector_outbox');assert.equal((await f.client.historyProgress('gmail')).phase,'indexing');
 f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");assert.equal((await f.client.historyProgress('gmail')).phase,'ready');
});
test('promotion records a complete sweep receipt used by normal source coverage',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.ok(f.first("SELECT last_complete_sweep_at FROM sources WHERE name='gmail'").last_complete_sweep_at);
 const receipt=f.first("SELECT * FROM sync_runs WHERE source='gmail' AND lane='sweep'");
 assert.equal(receipt.walk_complete,1);assert.equal(receipt.provider_check_complete,1);assert.equal(receipt.files_seen,3);
 assert.equal(receipt.docs_added,3);assert.equal(receipt.docs_failed,0);assert.equal(receipt.docs_refused,0);
});
test('the scheduled entry waits for indexing, promotes, reads back cloud ownership and retires its task',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);
 const m=await import('../operations/history-load-scheduler.mjs'),{historyLoadMain}=await import('../operations/history-load-run.mjs');
 const path='C:\\Brain\\brain.json',manifest={brain:{domain:'history.invalid'},operations:{cloud_google_enabled:true},corpora:{gmail:{enabled:true,since:null}}};
 const options={platform:'win32',principal:'sid:S-1-5-21-1-2-3-1001',execPath:'C:\\node\\node.exe',brainPath:'C:\\Brain\\brain.mjs',runnerPath:'C:\\Brain\\operations\\history-load-run.mjs',
  nodeRealpath:x=>x,nodePathExists:()=>true,nodePathStat:()=>({isFile:()=>true}),nodePathAccess:()=>{}};
 const plan=m.historySchedulePlan(path,manifest,options),definition=m.buildHistoryLoadDefinition(plan,options);
 let stored={exists:true,owned:true,enabled:true,definition},retired=0;
 const adapter={read:()=>stored,remove:()=>{retired++;stored=null;}};
 const deps={readManifest:()=>manifest,clientFactory:()=>f.client,readerFactory:()=>p.read,write(){},schedulerOptions:{...options,adapter}};
 const args=['run',path,'--definition-hash',definition.definition_hash];
 assert.equal((await historyLoadMain(args,deps)).phase,'indexing');assert.equal(retired,0);
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 assert.equal((await historyLoadMain(args,deps)).phase,'cloud');assert.equal(f.row().mode,'cloud');assert.equal(retired,1);assert.equal(stored,null);
 assert.equal(p.calls.filter(c=>c.operation==='message').length,3);
});
test('promotion verifies the separately authorized cloud mailbox before changing ownership',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");f.cloudMailbox('other@example.invalid');
 await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
 assert.equal(f.row().mode,'laptop');assert.equal(f.cloudCalls(),1,'real cloud profile reader reached with a sealed fixture grant');
});
test('mail arriving after catchup reopens the PC checkpoint before promotion can claim a fresh sweep',async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);await slice(f,p);
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.advance(3*86400000);f.cloudHistory({id:'300',records:[{id:'300',messagesAdded:[{message:{id:'m4'}}]}]});
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(f.row().mode,'laptop');assert.equal(JSON.parse(f.row().cursor).phase,'catchup');assert.equal(f.historyCalls(),1);
 assert.equal(f.first("SELECT last_complete_sweep_at FROM sources WHERE name='gmail'").last_complete_sweep_at,null);
 assert.equal(f.first("SELECT status FROM sources WHERE name='gmail'").status,'error');
 const read=p.read;p.read=async args=>args.operation==='history'?{ids:['m4'],deletedIds:[],expired:false,historyId:'300',hasMore:false,continuation:null}:read(args);
 assert.equal((await slice(f,p)).loaded,4);f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.cloudHistory({id:'300'});await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(f.row().mode,'cloud');assert.equal(JSON.parse(f.row().cursor).history,'300');
});
test('an anchor expiring after catchup cannot be certified from a current cloud profile marker',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.advance(3*86400000);f.cloudHistory({id:'900',expired:true});
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(f.historyCalls(),1);assert.equal(f.row().mode,'laptop');assert.equal(JSON.parse(f.row().cursor).phase,'anchor');
 assert.equal(f.first('SELECT count(*) n FROM documents').n,3);assert.equal((await f.client.historyProgress('gmail')).inventoryComplete,false);
 assert.equal(f.first("SELECT last_complete_sweep_at FROM sources WHERE name='gmail'").last_complete_sweep_at,null);
});
for(const status of [429,403,503])test(`promotion verification ${status} saves Retry-After and does not retry Google before the durable time`,async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.cloudHistory({status,retryAfter:'900'});const progress=await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(progress.phase,'retry');assert.equal(progress.retryAt,f.clock()+900000);assert.equal(f.row().mode,'laptop');
 const calls=f.cloudCalls()+f.historyCalls();await assert.rejects(async()=>f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')}));
 assert.equal(f.cloudCalls()+f.historyCalls(),calls,'durable retry decision reached before provider access');
 f.advance(900001);f.cloudHistory();await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});assert.equal(f.row().mode,'cloud');
});
test('an empty history page with a continuation still reopens catchup',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.cloudHistory({nextPageToken:'more-history'});await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(f.historyCalls(),1);assert.equal(f.row().mode,'laptop');assert.equal(JSON.parse(f.row().cursor).phase,'catchup');
});
test('only a complete empty history proof extends the promoted checkpoint; readback makes no second provider call',async t=>{
 const f=await fixture(t);await start(f);await slice(f,provider(f));
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.cloudHistory({id:'350',profileId:'300'});const expected=await f.client.read('gmail');const receipt=await f.client.promoteHistory('gmail',{expected});
 assert.equal(JSON.parse(receipt.cursor).history,'350');assert.equal(f.first("SELECT sync_cursor FROM sources WHERE name='gmail'").sync_cursor,'350');
 assert.equal(f.historyCalls(),1);assert.deepEqual(await f.client.promoteHistory('gmail',{expected}),receipt);assert.equal(f.historyCalls(),1);
});
for(const retained of [false,true])test(`404 reconciliation advances only exclusions without retained canonical data: retained=${retained}`,async t=>{
 const f=await fixture(t);await start(f);const p=provider(f);const read=p.read;
 p.read=async args=>args.operation==='history'?{ids:['outside'],deletedIds:[],historyId:'200',expired:false,hasMore:false,continuation:null}:
   args.operation==='message'&&args.id==='outside'?{policy_skip:true}:read(args);
 await slice(f,p);assert.equal((await f.client.historyProgress('gmail')).excluded,1);
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source_id='outside'").n,0);
 const beforeEpoch=JSON.parse(f.row().cursor).epoch;
 if(retained)f.raw("UPDATE refresh_history_items SET state='excluded' WHERE item_id='m3'");
 f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 f.advance(3*86400000);f.cloudHistory({id:'900',expired:true});
 await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});
 assert.equal(f.historyCalls(),1);assert.equal(JSON.parse(f.row().cursor).epoch,beforeEpoch+1);
 const next=provider(f,{count:retained?2:3}),nextRead=next.read;
 next.read=async args=>args.operation==='profile'?{mailbox:'fixture@example.invalid',historyId:'900'}:
   args.operation==='history'?{ids:[],deletedIds:[],historyId:'950',expired:false,hasMore:false,continuation:null}:nextRead(args);
 await slice(f,next);f.raw('DELETE FROM vector_outbox');f.raw("UPDATE install_state SET vector_projection_status='verified' WHERE id=1");
 const progress=await f.client.historyProgress('gmail');assert.equal(progress.unreconciled,retained?1:0);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,3,'reconciliation never removes retained data');
 if(retained){
  assert.equal(progress.phase,'coverage_pending');const calls=f.cloudCalls()+f.historyCalls();
  const expected=await f.client.read('gmail');await assert.rejects(()=>f.client.promoteHistory('gmail',{expected}));
  assert.equal(f.cloudCalls()+f.historyCalls(),calls);
  assert.ok(f.requests.filter(x=>x==='history-promote').length>=2,'promotion guard reached');
 } else {
  assert.equal(progress.phase,'ready');f.cloudHistory({id:'950'});
  await f.client.promoteHistory('gmail',{expected:await f.client.read('gmail')});assert.equal(f.row().mode,'cloud');
 }
});

for(const scenario of ['blocked','indexing'])test(`Gmail keeps later healthy history moving while ${scenario} obligations remain`,async t=>{
 const f=await fixture(t);await start(f);const p=provider(f,{count:2}),original=p.read;let fresh=false,historyCalls=0;
 p.read=async args=>{
 if(args.operation==='history'){historyCalls++;return {ids:fresh?['m3']:[],deletedIds:[],historyId:fresh?'300':'200',continuation:null,hasMore:false};}
 if(scenario==='blocked'&&args.operation==='message'&&args.id==='m1')return {unreadable_content:'synthetic'};
 return original(args);
 };
 let r=await slice(f,p);const loaded=scenario==='blocked'?1:2;assert.equal(r.loaded,loaded);assert.equal(r.phase,scenario==='blocked'?'coverage_pending':'indexing');fresh=true;
 r=await slice(f,p);assert.equal(f.requests.filter(x=>x==='claim').length,2);assert.equal(historyCalls,2);assert.ok(p.calls.some(x=>x.id==='m3'));assert.equal(r.loaded,loaded+1);assert.equal(r.blocked,scenario==='blocked'?1:0);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,loaded+1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,loaded+1);
});

for (const mixed of [false,true]) test('history screens the proposal on the laptop before transfer, mixed='+mixed,async t=>{
 const f=await fixture(t);await start(f);
 const p=provider(f,{count:1}),sent=[];
 const value='hist'+('r9'.repeat(11)),extra=['sk','proj','Z9'.repeat(20)].join('-');
 const client={...f.client,coverLaptop(source,state,proposal) {
  if(proposal.type==='message')sent.push(JSON.stringify(proposal));
  return f.client.coverLaptop(source,state,proposal);
 }};
 const progress=await slice({...f,client},{read:async args=>{
  const result=await p.read(args);
  if(result.envelope)result.envelope.content+=' https://example.invalid/order?token='+value+(mixed?' '+extra:'');
  return result;
 }});
 assert.equal(sent.length,1,'a real history message decision was submitted');
 assert.equal(sent.some(x=>x.includes(value)||x.includes(extra)),false,'message values must stay local');
 assert.equal(progress.loaded,mixed?0:1);
 assert.equal(progress.blocked,mixed?1:0);
 if(!mixed)assert.match(f.first('SELECT text FROM chunks').text,/order\?token=\[REDACTED\]/);
});
