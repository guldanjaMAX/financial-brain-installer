import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
const load=()=>import('../src/lib/outlook-refresh.js');
const epoch=Date.parse('2026-12-04T12:00:00Z');
const message=(id='fixture-message')=>({id,subject:'Synthetic fixture',receivedDateTime:'2026-12-03T12:00:00Z',
 lastModifiedDateTime:'2026-12-04T11:00:00Z',body:{contentType:'text',content:'Synthetic invoice discussion, amount 100.'},
 from:{emailAddress:{address:'sender@example.invalid'}},toRecipients:[{emailAddress:{address:'owner@example.invalid'}}],
 hasAttachments:false,internetMessageId:'<fixture@example.invalid>'});
async function fixture(t){
 t.mock.method(Date,'now',()=>epoch);const f=await createProductFixture();t.after(()=>f.close());
 f.sqlite.function('unixepoch',{varargs:true},()=>epoch/1000);
 const binding=JSON.stringify({v:1,account:'fixture-account',tenant:'11111111-1111-4111-8111-111111111111',client:'22222222-2222-4222-8222-222222222222',installation:['fixture','2026-08-29T00:00:00Z']});
 f.env.CLOUD_MICROSOFT_ENABLED='1';f.env.MICROSOFT_TENANT_ID=JSON.parse(binding).tenant;f.env.MICROSOFT_CLIENT_ID=JSON.parse(binding).client;
 f.raw("INSERT INTO microsoft_cloud_connections(tenant_id,state_hash,browser_hash,expires_at,claimed,redirect_uri,client_id,token_sealed,scopes,account_id) VALUES('primary','fixture-consent','browser',?,1,'redirect',?,'sealed','User.Read Mail.Read','fixture-account')",epoch+600000,f.env.MICROSOFT_CLIENT_ID);
 const mod=await load();const {enrollRefreshSource,runRefreshSource}=await import('../src/lib/refresh-runner.js');
 f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES('outlook','microsoft','pending','2026-12-04')");
 await enrollRefreshSource(f.env,{source:'outlook',kind:'microsoft',binding,cursorFormat:mod.OUTLOOK_CURSOR_FORMAT,bridgeVersion:mod.OUTLOOK_CURSOR_FORMAT,cursor:mod.initialOutlookCursor(),mode:'cloud'});
 let calls=0,lastError;const adapter=async({env,row})=>{const a=mod.createOutlookRefreshAdapter({env,row,accessToken:async()=>({accessToken:'fixture-access'}),
 transport:async(url,opts)=>{if(/\/mailFolders\/[^/]+$/.test(new URL(url).pathname))return Response.json({id:f.resolvedFolder?.(new URL(url).pathname.split('/').at(-1))??new URL(url).pathname.split('/').at(-1)});calls++;return f.graph(url,opts);}});return {...a,next:async input=>{try{return await a.next(input);}catch(e){lastError=e;throw e;}}};};
 const run=(limits={})=>runRefreshSource(f.env,'outlook','cloud',adapter,{now:()=>0,limits});
 f.graph=async(url,opts)=>{assert.equal(opts.headers.Prefer,'IdType="ImmutableId", outlook.body-content-type="text"');
 if(url.includes('/attachments'))return Response.json({value:[]});
 if(url.includes('/me/messages/'))return Response.json(message());
 const folder=new URL(url).pathname.split('/')[4];return Response.json({value:folder==='inbox'?[message()]:[],
 '@odata.deltaLink':`https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages/delta?$deltatoken=fixture`});};
 return Object.assign(f,{run,error:()=>lastError?.stack,calls:()=>calls,cursor:()=>JSON.parse(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor)});
}
test('real canonical D1 upsert + outbox + cursor commit resumes folder pages without duplicate documents',async t=>{
 const f=await fixture(t);const first=await f.run({items:1});assert.equal(first.committed,1,JSON.stringify(first)+f.error());assert.ok(f.calls()>0);
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,1);
 assert.ok(f.rows('SELECT * FROM vector_outbox').length>0);
 await f.run();assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,1);
 assert.equal(f.cursor().folder,0);assert.ok(f.cursor().links.every(Boolean));
 assert.equal(f.first("SELECT status FROM sources WHERE name='outlook'").status,'ready');
});
test('failed canonical commit never advances the pending message cursor and replay completes',async t=>{
 const f=await fixture(t);f.control.failOn=/INSERT INTO documents/;
 const r=await f.run();assert.ok(r.failed>0);assert.ok(f.calls()>0,'provider and commit decision reached');
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,0);assert.equal(f.cursor().pending.index,0);
 f.control.failOn=null;f.raw("UPDATE refresh_sources SET next_attempt_at=0");await f.run();
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,1);
});
test('redirect and hostile cursor cannot silently advance a folder',async t=>{
 for(const kind of ['redirect','hostile']){
 const f=await fixture(t);const initial=f.cursor();initial.folderIds[0]='inbox';f.raw("UPDATE refresh_sources SET cursor=? WHERE source='outlook'",JSON.stringify(initial));f.graph=async()=>kind==='redirect'?new Response(null,{status:302,headers:{Location:'https://other.invalid'}}):kind==='expired'?new Response('{}',{status:410}):Response.json({value:[], '@odata.nextLink':'https://other.invalid/steal'});
 const before=f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
 const r=await f.run();assert.ok(r.failed>0);assert.equal(f.calls(),1,'provider decision reached');
 if(kind!=='expired')assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor,before);
 }
});
test('an attachment of an unknown kind is only named, never fetched; cursor holds provider removals as retained evidence',async t=>{
 const f=await fixture(t);const m={...message(),hasAttachments:true};let attachmentCalls=0;
 f.graph=async(url)=>{
 if(url.includes('/attachments')){attachmentCalls++;assert.match(url,/\$select=/);assert.ok(!url.includes('$value'));return Response.json({value:[{id:'fixture-attachment',name:'Synthetic attachment',contentType:'application/pdf',size:123,isInline:false}]});}
 if(url.includes('/me/messages/'))return Response.json(m);
 const folder=new URL(url).pathname.split('/')[4];return Response.json({value:folder==='inbox'?[m]:[], '@odata.deltaLink':`https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages/delta?$deltatoken=fixture`});};
 await f.run({items:1});assert.equal(attachmentCalls,1);
 const doc=f.first("SELECT * FROM documents WHERE source='outlook'");assert.ok(doc);assert.match(doc.meta,/attachments_omitted|attachments/);
 await f.run();f.raw("UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0");
 f.graph=async()=>Response.json({value:[{id:'fixture-message','@removed':{reason:'changed'}}], '@odata.deltaLink':'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=next'});
 await f.run({items:1});assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook' AND deleted_at IS NULL").length,3,'the mail, the note about its file and the provider status');
 assert.match(f.first("SELECT meta FROM documents WHERE source_id='status:outlook:message:fixture-message'").meta,/removed_from_view/);
});

test('410 restarts only the expired folder and bounds repeated rebaselines',async t=>{
 const f=await fixture(t);f.graph=async()=>new Response('{}',{status:410});
 const result=await f.run();assert.equal(result.code,'budget');assert.equal(f.calls(),2,'two real expired page attempts reached');
 assert.equal(f.cursor().rebaselines,2);assert.deepEqual(f.cursor().links,[null,null,null]);
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,0);
});
test('provider Retry-After is durable and no further Graph reads occur before it',async t=>{
 const f=await fixture(t);f.graph=async()=>new Response('{}',{status:429,headers:{'Retry-After':'3600'}});
 const result=await f.run();assert.equal(result.failed,1);assert.equal(f.calls(),1);
 const saved=f.first("SELECT * FROM refresh_sources WHERE source='outlook'");assert.equal(saved.next_attempt_at,epoch+3600000);
 assert.equal(f.first("SELECT status FROM sources WHERE name='outlook'").status,'error');
 const before=f.calls();assert.equal((await f.run()).code,'busy');assert.equal(f.calls(),before);
});
for(const status of [429,503])test(`HTTP ${status} preserves the correct cloud failure wording and retry receipt`,async t=>{
 const f=await fixture(t);f.graph=async()=>new Response('{}',{status,headers:{'Retry-After':'3600'}});
 const result=await f.run();assert.equal(result.failed,1);assert.equal(f.calls(),1,'the real provider failure decision was reached');
 const saved=f.first("SELECT * FROM refresh_sources WHERE source='outlook'");
 assert.equal(saved.next_attempt_at,epoch+3600000,'both retryable responses preserve Retry-After');
 assert.equal(saved.last_failure_code,status===429?'throttled':'provider_unavailable');
 const {outlookCloudSync,cloudSyncLine}=await import('../src/lib/cloud-sync-status.js');
 const line=cloudSyncLine(await outlookCloudSync(f.env));
 if(status===429)assert.match(line,/rate-limited, retrying later/);
 else {assert.match(line,/needs attention \(provider_unavailable\)/);assert.doesNotMatch(line,/rate-limited/);}
});
for(const provider of ['mail','calendar'])for(const status of [429,500,502,503,504])test(`${provider} HTTP ${status} distinguishes rate limits from server failures`,async t=>{
 t.mock.method(Date,'now',()=>epoch);
 const {createOutlookReader}=await import('../src/lib/cloud-outlook-reader.js');
 const {createOutlookCalendarReader}=await import('../src/lib/cloud-outlook-calendar-reader.js');
 const {cloudSyncStatus,cloudSyncLine}=await import('../src/lib/cloud-sync-status.js');
 let calls=0;const options={env:{},accessToken:async()=>({accessToken:'fixture-access'}),now:()=>epoch,
  transport:async()=>{calls++;return new Response('{}',{status,headers:{'Retry-After':'3600'}});}};
 const reader=provider==='mail'?createOutlookReader(options):createOutlookCalendarReader(options);
 let error;try {await (provider==='mail'?reader.folder('inbox',{}):reader.event('fixture-event',{}));}catch(e){error=e;}
 assert.equal(calls,1,'the actual reader reached its HTTP response decision');assert.ok(error);
 const code=status===429?'throttled':'provider_unavailable';assert.equal(error.code,code);
 if(status===429||status===503)assert.equal(error.retryAt,epoch+3600000);
 const line=cloudSyncLine(cloudSyncStatus('microsoft',error.code,epoch,null));
 if(status===429)assert.match(line,/rate-limited, retrying later/);
 else {assert.match(line,/needs attention \(provider_unavailable\)/);assert.doesNotMatch(line,/rate-limited/);}
});
test('a stale throttled category cannot hide a failure identifier or invent a rate limit',async()=>{
 const {cloudSyncStatus,cloudSyncLine}=await import('../src/lib/cloud-sync-status.js');
 const failure=cloudSyncStatus('microsoft','provider_unavailable',epoch,null);
 assert.match(cloudSyncLine({...failure,category:'throttled'}),/needs attention \(provider_unavailable\)/);
 assert.equal(cloudSyncLine({...failure,category:'throttled',code:null}),null);
});
test('the consent fence rejects a document read completed after disconnection',async t=>{
 const f=await fixture(t),graph=f.graph;
 f.graph=async(url,opts)=>{const response=await graph(url,opts);if(url.includes('/me/messages/'))f.raw("UPDATE microsoft_cloud_connections SET token_sealed=NULL WHERE tenant_id='primary'");return response;};
 const result=await f.run();assert.equal(result.failed,1);assert.ok(f.calls()>1,'message was read before consent fence');
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,0);assert.equal(f.cursor().pending.index,0);
});
test('owner removals remain excluded even when Graph supplies the message again',async t=>{
 const f=await fixture(t);
 f.raw("INSERT INTO owner_removals(family_uid,source,provider_id,removed_at) VALUES('outlook:outlook:message:fixture-message','outlook','outlook:message:fixture-message',?)",epoch);
 const result=await f.run();assert.ok(f.calls()>1);assert.equal(result.failed,0);
 assert.equal(f.rows("SELECT * FROM documents WHERE source='outlook'").length,0);
});
test('an old failing reader cannot alter a newly resumed source generation',async t=>{
 const f=await fixture(t),graph=f.graph;let changed=false;
 f.graph=async(url,opts)=>{if(!changed){changed=true;f.raw("UPDATE refresh_sources SET generation=generation+1,lease_id=NULL,lease_actor=NULL,expires_at=0,outcome='resumed' WHERE source='outlook'");throw Error('fixture failure after successor');}return graph(url,opts);};
 const result=await f.run();assert.equal(result.failed,1);assert.equal(f.calls(),1);
 assert.equal(f.first("SELECT outcome FROM refresh_sources WHERE source='outlook'").outcome,'resumed');
 assert.equal(f.first("SELECT status FROM sources WHERE name='outlook'").status,'pending');
});
test('completed folder passes keep attachment limits as notes without a source error',async t=>{
 const f=await fixture(t);const graph=f.graph;
 f.graph=async(url,opts)=>url.includes('/attachments')?Response.json({value:[{id:'drawing',name:'drawing.dwg',contentType:'application/acad',size:1,isInline:false}]}):graph(url,opts);
 const first=await f.run();assert.equal(first.committed,1);await f.run();
 const source=f.first("SELECT * FROM sources WHERE name='outlook'");assert.equal(source.status,'ready');assert.equal(source.stale_reason,'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ');
 assert.ok(f.calls()>0);assert.ok(f.cursor().links.every(Boolean),'all selected folder passes finished');
 const {outlookCloudSync,cloudSyncLine}=await import('../src/lib/cloud-sync-status.js');
 const sync=await outlookCloudSync(f.env);assert.equal(sync.code,null);assert.match(sync.note,/attachment contents/i);
 assert.doesNotMatch(cloudSyncLine(sync),/needs attention|error/i);
 const {freshnessReport,coverageGapReport}=await import('../src/lib/store-d1.js');
 const report=await freshnessReport(f.env,{now:epoch});const entry=report.sources.find(s=>s.name==='outlook');
 assert.ok(entry);assert.notEqual(entry.state,'broken');assert.equal(entry.source_status,'ready');assert.match(entry.reason,/attachment contents/i);
 const gaps=await coverageGapReport(f.env,{now:epoch});assert.ok(!gaps.gaps.some(g=>g.source==='outlook'&&g.type==='sync_broken'));
 f.raw("UPDATE refresh_sources SET last_failure_code='throttled' WHERE source='outlook'");
 assert.equal((await outlookCloudSync(f.env)).code,'throttled','a real failure is not hidden by the attachment note');
 const meta=JSON.parse(f.first("SELECT meta FROM documents WHERE source_id LIKE 'outlook:message:%'").meta);assert.equal(meta.attachments_omitted,true);assert.equal(meta.attachment_contents_read,false);
});

test('cloud Outlook native text remains answerable through real keyword and document reading paths',async t=>{
 const f=await fixture(t);await f.run({items:1});
 const {search}=await import('../src/lib/store-d1.js');const {readDocumentEvidence}=await import('../src/lib/document-answer.js');
 const result=await search(f.env,{query:'Synthetic fixture',embedding:null,now:epoch});
 const found=result.results.find(row=>row.source==='outlook'&&row.source_id==='outlook:message:fixture-message');
 assert.ok(found,'canonical FTS evidence is present');assert.equal(found.source_kind,'microsoft');assert.match(found.text,/amount 100/);
 const [read]=await readDocumentEvidence(f.env,[found]);assert.match(read.snippet,/amount 100/);
});
test('a message keeps the folder it came from, so a sent copy is never the newest mail that came in',async t=>{
 const f=await fixture(t);const at={'fixture-inbox':'12','fixture-sentitems':'14','fixture-archive':'11'};
 f.graph=async(url)=>{const path=new URL(url).pathname.split('/');
  if(path.at(-1)==='attachments')return Response.json({value:[]});
  if(path.includes('messages')&&!path.includes('mailFolders'))return Response.json({...message(path.at(-1)),subject:'Note '+path.at(-1),receivedDateTime:`2026-12-03T${at[path.at(-1)]}:00:00Z`});
  return Response.json({value:[message('fixture-'+path[4])],'@odata.deltaLink':`https://graph.microsoft.com/v1.0/me/mailFolders/${path[4]}/messages/delta?$deltatoken=fixture`});};
 for(let i=0;i<9&&!(f.cursor().folder===0&&f.cursor().links.every(Boolean));i++){f.raw("UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0");await f.run();}
 assert.deepEqual(f.rows("SELECT source_id,json_extract(meta,'$.folder_id') AS folder FROM documents WHERE source='outlook' ORDER BY source_id").map(row=>[row.source_id,row.folder]),
  [['outlook:message:fixture-archive','archive'],['outlook:message:fixture-inbox','inbox'],['outlook:message:fixture-sentitems','sentitems']]);
 const {search}=await import('../src/lib/store-d1.js');
 const read=async query=>{const {results,newestGmail}=await search(f.env,{query,boundThinkText:true});return [newestGmail.total,results.map(row=>row.source_id)];};
 assert.deepEqual((await read('what is my newest email'))[1],['outlook:message:fixture-inbox']);
 assert.deepEqual(await read('how many emails did i get yesterday'),[2,['outlook:message:fixture-inbox','outlook:message:fixture-archive']]);
});
test('opaque Graph folder links accept canonical OData syntax only for the resolved folder',async()=>{
 const {deltaUrl}=await import('../src/lib/cloud-outlook-reader.js');
 const link="https://graph.microsoft.com/v1.0/me/mailFolders('fixture-id')/messages/delta?$deltatoken=opaque%2Bfixture";
 assert.equal(deltaUrl('inbox',link,'fixture-id'),link);
 assert.throws(()=>deltaUrl('inbox',link,'different-folder'));
});

test('resolved folder identities and opaque OData links survive the real cursor commits',async t=>{
 const f=await fixture(t);f.resolvedFolder=alias=>'fixture-'+alias;
 f.graph=async(url)=>{const id=decodeURIComponent(new URL(url).pathname).split('/')[4];
  assert.ok(id.startsWith('fixture-'));return Response.json({value:[],
   '@odata.deltaLink':`https://graph.microsoft.com/v1.0/me/mailFolders('${id}')/messages/delta?$deltatoken=opaque%2Bfixture`});};
 const result=await f.run();assert.equal(result.failed,0);assert.equal(f.calls(),2);
 assert.match(f.cursor().links[0],/mailFolders\('fixture-inbox'\)/);assert.equal(f.cursor().folderIds[0],'fixture-inbox');
});
test('a long provider Retry-After is never shortened to the daily cadence',async t=>{
 const f=await fixture(t);f.graph=async()=>new Response('{}',{status:429,headers:{'Retry-After':'172800'}});
 assert.equal((await f.run()).failed,1);assert.equal(f.calls(),1);
 assert.equal(f.first("SELECT next_attempt_at FROM refresh_sources WHERE source='outlook'").next_attempt_at,epoch+172800000);
});

test('planned attachment notes cannot become owner needs-you labels, while real failures still do',async()=>{
 const {ownerSourceStatus}=await import('../src/lib/owner-source-status.js');
 const ready={kind:'microsoft',state:'ok',source_status:'ready',days_since_ingest:0,expected_every_days:1,
  reason_code:'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ',documents:1,documents_with_searchable_text:1};
 const healthy=ownerSourceStatus(ready,{now:epoch,scheduled:true});
 assert.equal(healthy.tier,'ok');assert.match(healthy.sentence,/attachment contents/i);
 const failed=ownerSourceStatus({...ready,state:'broken',reason_code:'throttled'},{now:epoch,scheduled:true});
 assert.equal(failed.tier,'needs_you','actual failure decision reached');
});

test('when Microsoft no longer accepts the sign-in, the owner is asked to sign in again',async t=>{
 const f=await fixture(t);await f.run();
 const {readOwnerStatusReport}=await import('../src/lib/owner-status-report.js');
 const status=async()=>(await readOwnerStatusReport(f.env,{now:epoch,timeZone:'America/Phoenix',origin:'https://brain.invalid'})).text;
 assert.match(await status(),/Nothing needs you\./);
 f.raw('UPDATE refresh_sources SET next_attempt_at=0,next_cloud_at=0');f.graph=async()=>new Response('{}',{status:403});
 assert.equal((await f.run()).failed,1);
 assert.match(await status(),/One thing needs you: sign in to Microsoft again\. Open Access \(https:\/\/brain\.invalid\/app\?view=access&provider=microsoft\)\./);
 assert.match(await status(),/- Outlook: .*It needs you to sign in again\./);
});
