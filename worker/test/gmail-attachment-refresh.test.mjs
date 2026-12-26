import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,START} from './helpers/gmail-refresh-fixture.mjs';
import {textPdf} from '../../test/fixtures/scan-pdf.mjs';
import {createGmailLaptopBridge} from '../../operations/gmail-refresh-bridge.mjs';
import {cmdCloudRefresh} from '../../operations/refresh-ownership.mjs';
import {workbook} from '../../test/helpers/gmail-attachment-fixtures.mjs';
import {zipSync,strToU8} from 'fflate';
import {scanPdf} from '../../test/fixtures/scan-pdf.mjs';
import {attachGoogleContentDebt} from '../src/lib/google-content-debt.js';
import {gmailAttachmentRecoveryIds} from '../src/lib/gmail-attachment-state.js';
import {createGmailProposalReader,gmailRefreshCursor,transitionGmailProposal} from '../src/lib/gmail-refresh-protocol.js';
const content='Synthetic invoice total: USD 1234.56. This is the complete invoice for synthetic November services. The amount is due and does not establish payment.';
const pdf=textPdf(content);
const csv=Buffer.from('Account,Amount\nSynthetic,1234.56\n');
const part=(name,type,bytes,id)=>({filename:name,mimeType:type,body:{attachmentId:id,size:bytes.length}});
function attached(f,{parts=[part('invoice.pdf','application/pdf',pdf,'a1'),part('report.csv','text/csv',csv,'a2')],failAttachment=null,body='Synthetic invoice and report attached for November.',bytesById={a1:pdf,a2:csv},quiet=false}={}) {
  let fail=failAttachment,history='200';
  f.respond(u=>{
    if(quiet&&u.pathname.endsWith('/history'))return Response.json({historyId:'200'});
    if(u.pathname.endsWith('/messages/m1'))return Response.json({id:'m1',historyId:history,labelIds:['INBOX'],internalDate:String(START),payload:{
      mimeType:'multipart/mixed',headers:[{name:'Subject',value:'Synthetic invoice delivery'},{name:'From',value:'Reports <reports@example.invalid>'}],parts:[
        {mimeType:'text/plain',body:{data:Buffer.from(body).toString('base64url')}},...parts]}});
    if(u.pathname.includes('/attachments/')) {
      const id=u.pathname.split('/').at(-1);
      if(id===fail)return new Response(null,{status:503});
      const bytes=bytesById[id];
      assert.ok(bytes,'a planned synthetic attachment was requested');
      return Response.json({data:Buffer.from(bytes).toString('base64url'),size:bytes.length});
    }
    return null;
  });
  return {resume(){fail=null;},history(value){history=value;}};
}
const children=f=>f.rows("SELECT source_id,meta FROM documents WHERE source='gmail' AND source_id LIKE 'm1#mime%' ORDER BY source_id");
async function until(f,predicate,limit=20) {
  for(let i=0;i<limit&&!predicate();i++){await f.scheduled();f.advance(5000);}
  assert.ok(predicate(),'the real child decision must be reached across bounded invocations');
}

for(const mode of ['cloud','laptop'])test(`a quiet ${mode} history page recovers a previously recorded attachment omission`,async t=>{
  const f=await setup(t,{count:0});attached(f,{parts:[part('report.csv','text/csv',csv,'a2')],quiet:true});
  f.raw("INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES('gmail','m1',0,'blocked','GMAIL_CLOUD_ATTACHMENTS_PENDING')");
  assert.deepEqual(await gmailAttachmentRecoveryIds(f.env,'gmail'),['m1']);
  if(mode==='laptop')await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>f.client,write(){}});
  for(let i=0;i<12&&!children(f).length;i++) {
    if(mode==='cloud')await f.scheduled();
    else {
      const state=await f.client.read('gmail');
      const bridge=await createGmailLaptopBridge({client:f.client,state,transport:f.transport,tokenProvider:async()=>'fixture-local-token',now:()=>0});
      await bridge.run({source:'gmail',state,lease:{assertOwned(){}}});
    }
    f.advance(5000);
  }
  assert.ok(f.calls.some(x=>x.endsWith('/history')),'the real quiet provider page was reached');
  assert.equal(children(f).length,1,'the saved omission is processed without a fresh provider event');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a2')).length,1);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,0);
  assert.equal(JSON.parse(f.saved().cursor).history,'200','the provider bookmark is retained exactly');
});

test('a completed named skip is not downloaded or replayed by quiet omission recovery',async t=>{
  const f=await setup(t,{count:0});attached(f,{quiet:true,parts:[part('archive.zip','application/zip',Buffer.from('Synthetic archive'),'skip')]});
  f.raw("INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES('gmail','m1',0,'blocked','GMAIL_CLOUD_ATTACHMENTS_PENDING')");
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(children(f).length,1,'the real unsupported-file decision produced a named marker');
  assert.equal(JSON.parse(children(f)[0].meta).attachment.status,'unsupported');
  assert.deepEqual(await gmailAttachmentRecoveryIds(f.env,'gmail'),[],'permanent skips are accounted without another acquisition');
  f.advance(900000);await f.scheduled();
  assert.equal(f.calls.filter(x=>x.endsWith('/messages/m1')).length,1);
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,0);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1,'the named missing evidence stays visible');
});

test('a full provider fanout retains every new event before deferring old attachment recovery',async t=>{
  const f=await setup(t,{count:0});let pages=0;
  const ids=Array.from({length:100},(_,i)=>'new'+i);
  const reader=createGmailProposalReader({binding:f.binding,sourceName:'gmail',verifyMailbox:false,deps:()=>({accessToken:'fixture',transport:async()=>{
    pages++;return Response.json({historyId:'200',history:[{messages:ids.map(id=>({id}))}]});
  }})});
  const initial=gmailRefreshCursor('100');
  const cursor=transitionGmailProposal({from:initial,type:'start',observedAt:START,runId:'12345678-1234-4234-8234-123456789abc'},initial).nextCursor;
  const proposal=await reader({cursor,budget:{page(){}},context:{attachmentRetryIds:['old1','old2']}});
  assert.equal(pages,1,'the actual provider page decision was reached');
  assert.deepEqual(proposal.page.messageIds,ids);
  assert.equal(JSON.parse(transitionGmailProposal(proposal,cursor).nextCursor).pending.ids.length,100);
});

test('scheduled Gmail reads real PDF and CSV children with message-bound identity and citations',async t=>{
  const f=await setup(t,{count:1});attached(f);
  for(let i=0;i<5&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.ok(f.calls.some(x=>x.endsWith('/messages/m1')),'real message admission reached');
  assert.equal(children(f).length,2,'both attachments are canonical documents');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,2);
  for(const row of children(f)) {
    assert.match(row.source_id,/^m1#mime1\.[23]$/);
    const meta=JSON.parse(row.meta);assert.equal(meta.family_of,'gmail:m1');
    assert.equal(meta.attachment.parent_message_id,'m1');assert.ok(meta.attachment.filename);
    const text=f.rows('SELECT text FROM chunks WHERE doc_uid=?','gmail:'+row.source_id).map(x=>x.text).join('\n');
    assert.match(text,/1234\.56/);assert.match(text,/attachment .* in email from/i);
  }
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,0);
  assert.equal(f.first('SELECT count(*) n FROM fin_transactions').n,0);
});

test('scheduled Word revisions retain both source figures and explicitly withhold final-text certainty',async t=>{
  const f=await setup(t,{count:1});
  const bytes=zipSync({'word/document.xml':strToU8('<w:document><w:body><w:p><w:del><w:r><w:delText>Invoice total USD 1000.00</w:delText></w:r></w:del><w:ins><w:r><w:t>Invoice total USD 1234.56</w:t></w:r></w:ins></w:p></w:body></w:document>')});
  attached(f,{parts:[part('revised-invoice.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',bytes,'word')],bytesById:{word:bytes}});
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/word')).length,1,'the real scheduled Word reader was reached');
  assert.equal(JSON.parse(children(f)[0].meta).attachment.status,'incomplete');
  const text=f.first("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").text;
  assert.match(text,/1000\.00.*1234\.56/s);assert.match(text,/tracked revisions.*accepted text.*review/s);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1);
});

test('a credential-bearing parent cannot discard or strand a safe attachment',async t=>{
  const f=await setup(t,{count:1});
  const marker=['sk','proj','A7'.repeat(20)].join('-');
  attached(f,{body:'Synthetic unsafe body API key '+marker,parts:[part('report.csv','text/csv',csv,'a2')]});
  for(let i=0;i<6&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.ok(f.calls.some(x=>x.endsWith('/messages/m1')),'complete-body safety decision was reached');
  assert.equal(children(f).length,1,'the independently scanned child remains readable');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a2')).length,1);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.doesNotMatch(JSON.stringify(f.rows('SELECT text FROM chunks')),new RegExp(marker));
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1,'the withheld body stays a measured gap');
  f.advance(900000);await f.scheduled();
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1,'a duplicate provider event cannot certify the withheld body');
});

test('an oversized body still admits safe attachment readings and keeps its own measured gap',async t=>{
  const f=await setup(t,{count:1});attached(f,{body:'Synthetic long email body. '.repeat(2000),parts:[part('report.csv','text/csv',csv,'a2')]});
  for(let i=0;i<6&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.ok(f.calls.some(x=>x.endsWith('/messages/m1')),'the real body bound was reached');
  assert.equal(children(f).length,1);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1);
});

test('long attachment text is staged once and resumes across scheduled invocations and laptop restarts',async t=>{
  const f=await setup(t,{count:1});
  const bytes=Buffer.from('Item,Amount\n'+Array.from({length:1800},(_,i)=>`Synthetic line ${i},1234.56`).join('\n'));
  attached(f,{parts:[part('long.csv','text/csv',bytes,'long')],bytesById:{long:bytes}});
  await until(f,()=>children(f).length>0);
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/long')).length,1,'real long-file acquisition was reached');
  assert.ok(children(f).length>0,'a physical child reached canonical storage');
  assert.equal(JSON.parse(f.saved().cursor).history,'100','the unaccepted tail keeps the history bookmark');
  f.advance(5000);
  await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>f.client,write(){}});
  for(let i=0;i<30&&JSON.parse(f.saved().cursor).history!=='200';i++) {
    const state=await f.client.read('gmail');
    const bridge=await createGmailLaptopBridge({client:f.client,state,transport:f.transport,tokenProvider:async()=>'fixture-local-token',now:()=>0});
    await bridge.run({source:'gmail',state,lease:{assertOwned(){}}});f.advance(5000);
  }
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.ok(children(f).length>1);
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/long')).length,1,'accepted staging prevents a repeat download after a new bridge instance');
  const texts=f.rows("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%' ORDER BY doc_uid,chunk_ix").map(x=>x.text).join('\n');
  assert.match(texts,/Synthetic line 0/);assert.match(texts,/Synthetic line 1799/);assert.match(texts,/1234\.56/);
});

test('a failed child parks its exact position; restart and laptop return never refetch an accepted sibling',async t=>{
  const f=await setup(t,{count:1});const failure=attached(f,{failAttachment:'a2'});
  await until(f,()=>f.calls.some(x=>x.endsWith('/attachments/a2')));
  assert.ok(f.calls.some(x=>x.endsWith('/attachments/a2')),'the failing attachment decision was reached');
  assert.equal(children(f).length,1,'the first child survives the failed sibling');
  assert.equal(JSON.parse(f.saved().cursor).history,'100');
  const saved=f.saved().cursor;f.advance(5000);
  await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>f.client,write(){}});
  assert.equal(f.saved().cursor,saved,'ownership return preserves the exact pending child');
  failure.resume();delete f.env.CLOUD_GOOGLE_ENABLED;
  for(let i=0;i<5&&JSON.parse(f.saved().cursor).history!=='200';i++) {
    const state=await f.client.read('gmail');
    const bridge=await createGmailLaptopBridge({client:f.client,state,transport:f.transport,tokenProvider:async()=>'fixture-local-token',now:()=>0});
    await bridge.run({source:'gmail',state,lease:{assertOwned(){}}});f.advance(5000);
  }
  assert.equal(children(f).length,2);
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a1')).length,1,'accepted attachment bytes are not reacquired after restart');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a2')).length,2);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

test('quiet scheduled checks retain attachment identities and do not reacquire their bytes',async t=>{
  const f=await setup(t,{count:1});attached(f);
  for(let i=0;i<5&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(children(f).length,2,'the initial attachment decision completed');
  const before=children(f);f.advance(900000);await f.scheduled();
  assert.deepEqual(children(f),before);
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,2,'duplicate provider history cannot redownload accepted attachments');
});

test('a label-only history revision never redownloads unchanged accepted attachment bytes',async t=>{
  const f=await setup(t,{count:1}),message=attached(f);
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(children(f).length,2,'the initial attachment family is accepted');
  message.history('201');f.advance(900000);await f.scheduled();
  await until(f,()=>!JSON.parse(f.saved().cursor).active);
  assert.ok(f.calls.filter(x=>x.endsWith('/messages/m1')).length>=2,'the real label-event message recheck was reached');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,2,'unchanged MIME identity and current readback avoid repeat acquisition');
});

test('scheduled Gmail uses the shared Excel, Word and text readers without ledger imports',async t=>{
  const f=await setup(t,{count:1});
  const inputs=[workbook(),workbook('report.xlsm'),{name:'invoice.docx',mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes:zipSync({'word/document.xml':strToU8('<w:document><w:body><w:p><w:r><w:t>Synthetic invoice total USD 1234.56. Complete November services.</w:t></w:r></w:p></w:body></w:document>')})},
    {name:'invoice.txt',mime:'text/plain',bytes:Buffer.from('Synthetic invoice total USD 1234.56. Complete November services.')}];
  const bytesById=Object.fromEntries(inputs.map((p,i)=>['format'+i,p.bytes]));
  attached(f,{parts:inputs.map((p,i)=>part(p.name,p.mime,p.bytes,'format'+i)),bytesById});
  for(let i=0;i<15&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(new Set(f.calls.filter(x=>x.includes('/attachments/'))).size,4,'all four real format readers were reached');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,4,'each eligible file is acquired only once');
  assert.equal(children(f).length,4,JSON.stringify({cursor:JSON.parse(f.saved().cursor),outcome:f.saved().outcome}));
  for(const row of children(f)) {
    const metadata=JSON.parse(row.meta);
    assert.equal(metadata.attachment.status,'extracted');
    assert.match(f.rows('SELECT text FROM chunks WHERE doc_uid=?','gmail:'+row.source_id).map(x=>x.text).join('\n'),/1234\.56/);
  }
  assert.equal(f.first('SELECT count(*) n FROM fin_transactions').n,0);
});

test('size, count and unsupported skips are durable named evidence and never download disallowed bytes',async t=>{
  const f=await setup(t,{count:1});
  const parts=[{filename:'large.pdf',mimeType:'application/pdf',body:{attachmentId:'large',size:8*1024*1024+1}},
    {filename:'archive.zip',mimeType:'application/zip',body:{attachmentId:'archive',size:100}},
    ...Array.from({length:11},(_,i)=>part('small-'+i+'.csv','text/csv',csv,'small'+i))];
  attached(f,{parts,bytesById:Object.fromEntries(Array.from({length:11},(_,i)=>['small'+i,csv]))});
  for(let i=0;i<20&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(children(f).length,13,'every counted attachment has a named reading or skip');
  const statuses=children(f).map(x=>JSON.parse(x.meta).attachment.status);
  assert.equal(statuses.filter(x=>x==='file_limit').length,1);
  assert.equal(statuses.filter(x=>x==='unsupported').length,1);
  assert.equal(statuses.filter(x=>x==='extracted').length,11);
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,11,'the eleven eligible acquisitions prove the decision path was reached');
  assert.equal(f.calls.filter(x=>/\/(?:large|archive)$/.test(x)).length,0);
  const text=f.rows("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").map(x=>x.text).join('\n');
  assert.match(text,/large\.pdf.*8 MiB/s);assert.match(text,/archive\.zip.*contents are missing/s);assert.match(text,/small-10\.csv/);
  const meta=JSON.parse(f.first("SELECT meta FROM documents WHERE source='gmail' AND source_id='m1'").meta);
  assert.equal(meta.gmail_attachment_outcomes.filter(x=>!['extracted','inline_excluded'].includes(x.status)).length,2);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1,'skipped contents remain measured after provider completion');
  const run=f.first("SELECT * FROM sync_runs WHERE source='gmail' ORDER BY started_at DESC LIMIT 1");
  assert.equal(run.docs_failed,0);
  assert.equal(run.provider_check_complete,1);
  assert.equal(run.error,null);
  const {parseUnreadInputs}=await import('../src/lib/unread-inputs.js');
  assert.equal(parseUnreadInputs(run.refusal_reason).reasons.attachment,1);
  const {freshnessReport}=await import('../src/lib/store-d1.js');
  const source=(await freshnessReport(f.env,{now:f.clock()})).sources.find(x=>x.name==='gmail');
  assert.equal(source.source_status,'ready');
  assert.notEqual(source.continuation,'catching_up');
  assert.equal(source.unread_inputs.reasons.attachment,1);
});

test('scan-only, password-protected and corrupt files keep named gaps while readable siblings finish',async t=>{
  const f=await setup(t,{count:1});
  const locked=Buffer.concat([Buffer.from('d0cf11e0a1b11ae1','hex'),Buffer.alloc(504),Buffer.from('EncryptedPackage','utf16le')]);
  const inputs=[{name:'scan.pdf',mime:'application/pdf',bytes:scanPdf()},
    {...workbook('locked.xlsx'),bytes:locked},{name:'broken.pdf',mime:'application/pdf',bytes:Buffer.from('%PDF-broken')},
    {name:'good.csv',mime:'text/csv',bytes:csv}];
  attached(f,{parts:inputs.map((p,i)=>part(p.name,p.mime,p.bytes,'missing'+i)),bytesById:Object.fromEntries(inputs.map((p,i)=>['missing'+i,p.bytes]))});
  for(let i=0;i<15&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,4,'all extraction decisions were reached');
  assert.deepEqual(children(f).map(x=>JSON.parse(x.meta).attachment.status),['scan_only','encrypted','unreadable','extracted']);
  const text=f.rows("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").map(x=>x.text).join('\n');
  assert.match(text,/no text layer.*OCR/s);assert.match(text,/unlocked copy/);assert.match(text,/readable copy/);assert.match(text,/1234\.56/);
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
});

test('loss of the first staged-part response resumes from D1 without re-downloading the file',async t=>{
  const f=await setup(t,{count:1});
  const bytes=Buffer.from('Item,Amount\n'+Array.from({length:1800},(_,i)=>`Synthetic line ${i},1234.56`).join('\n'));
  attached(f,{parts:[part('long.csv','text/csv',bytes,'long')],bytesById:{long:bytes}});
  const batch=f.env.DB.batch;let lost=0;
  f.env.DB.batch=async statements=>{const result=await batch(statements);
    if(!lost&&statements.some(s=>/gmail_attachment_progress/.test(s.sql))){lost++;throw Error('synthetic response loss after committed staging');}
    return result;};
  await until(f,()=>lost===1);assert.equal(lost,1,'the real staged-part commit was reached before response loss');
  assert.ok(JSON.parse(f.saved().cursor).pending.attachments.part>0);
  for(let i=0;i<20&&JSON.parse(f.saved().cursor).history!=='200';i++){f.advance(5000);await f.scheduled();}
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/long')).length,1);
  assert.ok(children(f).length>1);
});

test('owner removal between a child read and commit prevents resurrection and later byte acquisition',async t=>{
  const f=await setup(t,{count:1});attached(f);
  const batch=f.env.DB.batch;let removed=0;
  f.env.DB.batch=async statements=>{
    if(!removed&&statements.some(s=>/INSERT INTO documents/.test(s.sql)&&s.params?.some(p=>typeof p==='string'&&p.startsWith('gmail:m1#mime')))) {
      removed++;f.raw("INSERT INTO owner_removals(family_uid,source,provider_id,removed_at,run_id,reason) VALUES('gmail:m1','gmail','m1',1,'fixture-run','owner_removal')");
    }
    return batch(statements);
  };
  await until(f,()=>removed===1);assert.equal(removed,1,'the child commit/removal race was reached');
  assert.equal(children(f).length,0);
  assert.equal(JSON.parse(f.saved().cursor).history,'100');
  for(let i=0;i<5&&JSON.parse(f.saved().cursor).history!=='200';i++){f.advance(5000);await f.scheduled();}
  assert.equal(children(f).length,0);assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,1,'removal is checked before later downloads');
});

test('unsupported siblings do not consume the next readable file byte budget',async t=>{
  const f=await setup(t,{count:1});
  const large=()=>({filename:'archive.zip',mimeType:'application/zip',body:{attachmentId:'archive',size:8*1024*1024}});
  attached(f,{parts:[large(),large(),large(),part('invoice.csv','text/csv',csv,'over-budget')],bytesById:{'over-budget':csv}});
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(children(f).length,4,'all four real cap decisions have durable evidence');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,1);
  const outcomes=JSON.parse(f.first("SELECT meta FROM documents WHERE source_id='m1'").meta).gmail_attachment_outcomes;
  assert.deepEqual(outcomes.map(x=>x.status),['unsupported','unsupported','unsupported','extracted']);
  assert.match(f.rows("SELECT text FROM chunks WHERE doc_uid='gmail:m1#mime1.5'").map(x=>x.text).join('\n'),/invoice\.csv.*1234\.56/s);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1);
});

test('an attachment exactly at 8 MiB reaches acquisition and accounts for an extracted-text delivery limit',async t=>{
  const f=await setup(t,{count:1}),bytes=Buffer.alloc(8*1024*1024,32);
  Buffer.from('Synthetic invoice total: USD 1234.56. Complete synthetic November invoice.').copy(bytes);
  attached(f,{parts:[part('boundary.txt','text/plain',bytes,'boundary')],bytesById:{boundary:bytes}});
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/boundary')).length,1,'the exact upper-bound bytes were actually acquired');
  assert.equal(children(f).length,1);
  // The input cap and private JSON/staging cap are separate. Eight MiB of
  // plain text is acquired, but cannot be represented as a complete bounded
  // reading. It must become a named gap rather than a claimed partial figure.
  assert.equal(JSON.parse(children(f)[0].meta).attachment.status,'text_limit');
  const text=f.first("SELECT text FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'").text;
  assert.match(text,/boundary\.txt.*bounded extracted-text delivery limit/s);
  assert.doesNotMatch(text,/1234\.56/,'a discarded partial text cannot masquerade as the accepted source reading');
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1);
});

test('related inline images and detached signatures are exclusions rather than missing invoice contents',async t=>{
  const f=await setup(t,{count:1});
  attached(f,{parts:[{mimeType:'multipart/related',parts:[{filename:'logo.png',mimeType:'image/png',body:{attachmentId:'image',size:4}}]},
    {filename:'signature.p7s',mimeType:'application/pkcs7-signature',body:{attachmentId:'signature',size:4}},part('invoice.csv','text/csv',csv,'good')],bytesById:{good:csv}});
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.ok(f.calls.some(x=>x.endsWith('/messages/m1')),'the actual related MIME decision was reached');
  assert.equal(children(f).length,1);assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,1);
  const outcomes=JSON.parse(f.first("SELECT meta FROM documents WHERE source_id='m1'").meta).gmail_attachment_outcomes;
  assert.deepEqual(outcomes.map(x=>x.status),['inline_excluded','inline_excluded','extracted']);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,0);
});

test('current-database proof repairs one restored-away child without reacquiring its accepted sibling',async t=>{
  const f=await setup(t,{count:1});attached(f);
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  assert.equal(children(f).length,2,'the original complete family was stored');
  const accepted=children(f).map(x=>x.source_id),saved=f.saved();
  // Simulate a partial database restore while retaining the authoritative
  // cursor and earlier exact receipts. No product removal API is weakened.
  f.raw("UPDATE refresh_sources SET lease_id='fixture-restore',lease_actor=mode,expires_at=? WHERE source='gmail'",f.clock()+1000);
  f.raw("INSERT INTO refresh_commit_guard(source,generation,lease_id) VALUES('gmail',?,'fixture-restore')",saved.generation);
  f.raw("DELETE FROM chunks WHERE doc_uid='gmail:m1#mime1.3'");
  f.raw("DELETE FROM documents WHERE doc_uid='gmail:m1#mime1.3'");
  f.raw("DELETE FROM refresh_commit_guard WHERE source='gmail'");
  f.raw("UPDATE refresh_sources SET lease_id=?,lease_actor=?,expires_at=? WHERE source='gmail'",saved.lease_id,saved.lease_actor,saved.expires_at);
  assert.equal(children(f).length,1,'the restore actually removed a formerly accepted child');
  f.advance(900000);
  await until(f,()=>children(f).length===2&&JSON.parse(f.saved().cursor).history==='200');
  assert.deepEqual(children(f).map(x=>x.source_id),accepted);
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a1')).length,1);
  assert.equal(f.calls.filter(x=>x.endsWith('/attachments/a2')).length,2,'only the missing exact child is acquired again');
});

test('unaccepted attachment tails follow verified MIME children into actual retrieval debt reads',async t=>{
  const f=await setup(t,{count:1});
  const bytes=Buffer.from('Item,Amount\n'+Array.from({length:1800},(_,i)=>`Synthetic line ${i},1234.56`).join('\n'));
  attached(f,{parts:[part('long.csv','text/csv',bytes,'long')],bytesById:{long:bytes}});
  await until(f,()=>children(f).length>0);
  assert.equal(JSON.parse(f.saved().cursor).history,'100','an exact unaccepted tail is present');
  const id=children(f)[0].source_id;
  const row={doc_uid:'gmail:'+id,source:'gmail',source_id:id,source_kind:'gmail',text:'Synthetic retained source reading.'};
  const before=f.seen.sql.length;
  const [pending]=await attachGoogleContentDebt(f.env,[row]);
  assert.ok(f.seen.sql.slice(before).some(sql=>/google_content_status/.test(sql)),'the actual authorized-row debt query was reached');
  assert.equal(pending.google_content_obligation,'GMAIL_CLOUD_ATTACHMENTS_PENDING');
  assert.match(pending.text,/Attachment text is missing/);
  await until(f,()=>JSON.parse(f.saved().cursor).history==='200');
  const [complete]=await attachGoogleContentDebt(f.env,[row]);
  assert.equal(complete.google_content_obligation,undefined,'only complete child readback clears the reading gap');
});

import {createHash} from 'node:crypto';
test('scheduled mail keeps new arrivals first and revisits old content holds once, even on quiet history',async t=>{
  const f=await setup(t,{count:1});
  const value=createHash('sha256').update('fixture link').digest('base64url');
  const site='https://mail.invalid/view/42';
  const link=site+'?token='+value;
  const marker=['sk','proj','A7'.repeat(20)].join('-');
  const read=[];
  let pages=0;
  for (const id of ['old1','old2','old3']) f.raw(
    "INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES('gmail',?,0,'blocked','GMAIL_CLOUD_CONTENT_PENDING')",id);
  f.respond(u=>{
    if(u.pathname.endsWith('/history') && pages++>0)return Response.json({historyId:String(200+pages)});
    if(!u.pathname.includes('/messages/'))return null;
    const id=u.pathname.split('/').at(-1);
    read.push(id);
    return Response.json({id,historyId:'200',labelIds:['INBOX'],internalDate:String(START),payload:{
      mimeType:'text/plain',headers:[{name:'Subject',value:'Invoice '+link}],
      body:{data:Buffer.from(content+' '+link+(id==='old1'?' '+marker:'')).toString('base64url')}}});
  });
  for(let n=0;n<3;n++){await f.scheduled();f.advance(900000);}
  assert.ok(pages>=2);
  assert.equal(read[0],'m1');
  assert.deepEqual(read.slice(1).sort(),['old1','old2','old3']);
  assert.deepEqual(f.docs().map(d=>d.source_id),['m1','old2','old3']);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,1);
  const persisted=JSON.stringify([f.rows('SELECT * FROM documents'),f.rows('SELECT * FROM chunks'),f.saved()]);
  assert.ok(persisted.includes(site) && persisted.includes('1234.56'));
  assert.ok(!persisted.includes(value) && !persisted.includes(marker));
});

test('a previous safety placeholder with a saved attachment can recover its body without losing the file',async t=>{
  const f=await setup(t,{count:1});
  const value=createHash('sha256').update('fixture second link').digest('base64url');
  const site='https://mail.invalid/view/43';
  const parts=[part('report.csv','text/csv',csv,'a2')];
  attached(f,{parts,body:content+' '+['sk','proj','A7'.repeat(20)].join('-')});
  await until(f,()=>children(f).length===1);
  const old=f.first("SELECT title,meta FROM documents WHERE doc_uid='gmail:m1'");
  assert.match(old.title,/withheld for credential safety/);
  // Reproduce the earlier reader's durable placeholder and its pending obligation.
  f.raw("UPDATE refresh_history_items SET obligation='GMAIL_CLOUD_BODY_PENDING' WHERE item_id='m1'");
  attached(f,{parts,quiet:true,body:content+' '+site+'?token='+value});
  f.advance(900000);
  await f.scheduled();
  assert.ok(f.calls.filter(x=>x.endsWith('/messages/m1')).length>=2);
  const rows=f.rows("SELECT text FROM chunks WHERE doc_uid='gmail:m1'");
  assert.ok(JSON.stringify(rows).includes(site));
  assert.ok(!JSON.stringify(rows).includes(value));
  assert.equal(children(f).length,1);
  for(let n=0;n<4 && JSON.parse(f.saved().cursor).pending;n++){ f.advance(900000); await f.scheduled(); }
  assert.equal(JSON.parse(f.saved().cursor).pending ?? null,null);
  assert.equal(f.first("SELECT count(*) n FROM refresh_history_items WHERE state='blocked'").n,0);
});

for(const mode of ['mixed','legacy'])test('laptop refresh screens both sides of a message proposal, '+mode,async t=>{
 const f=await setup(t,{count:1}),sent=[];
 const value='test'+'b4'.repeat(11),extra=['sk','proj','D8'.repeat(20)].join('-');
 const url='https://example.invalid/order?token='+value;
 attached(f,{body:mode==='legacy'?'Synthetic invoice 38.42.':url+' '+extra,parts:[part('report.csv','text/csv',csv,'a2')]});
 await cmdCloudRefresh(['return','synthetic-manifest','--source','gmail'],{readManifest:()=>({}),clientFactory:()=>f.client,write(){}});
 const client={...f.client,coverLaptop(source,owned,proposal){
  if(proposal.type==='message'){
   sent.push(JSON.stringify(proposal));
   // An old laptop passes its unprocessed body to the Worker.
   if(mode==='legacy')proposal.result.envelope.content+=' '+url;
  }
  return f.client.coverLaptop(source,owned,proposal);
 }};
 for(let i=0;i<12&&!children(f).length;i++){
  const state=await f.client.read('gmail');
  const bridge=await createGmailLaptopBridge({client,state,transport:f.transport,tokenProvider:async()=>'fixture-local-token',now:()=>0});
  await bridge.run({source:'gmail',state,lease:{assertOwned(){}}});
  f.advance(5000);
 }
 assert.equal(sent.length,1,'the message crossed the real laptop boundary');
 assert.equal(sent.some(x=>x.includes(value)||x.includes(extra)),false,'a mixed body must stay local');
 assert.equal(children(f).length,1,'the independently safe attachment survives');
 const chunks=f.rows('SELECT text FROM chunks WHERE doc_uid=?','gmail:m1').map(x=>x.text).join('\n');
 assert.ok(chunks);
 assert.equal(chunks.includes(value)||chunks.includes(extra),false);
 assert.match(chunks,mode==='legacy'?/order\?token=\[REDACTED\]/:/withheld/);
});

test('inline attachment names use the same masked representation at both identity checks',async t=>{
 const f=await setup(t,{count:1}),value='file'+'m7'.repeat(10);
 attached(f,{parts:[{filename:'https://example.invalid/receipt?token='+value+' invoice.csv',
  mimeType:'text/csv',body:{data:csv.toString('base64url'),size:csv.length}}]});
 await until(f,()=>children(f).length===1);
 assert.ok(f.calls.some(x=>x.endsWith('/messages/m1')),'the real message was processed');
 assert.equal(JSON.stringify(f.rows('SELECT meta FROM documents')).includes(value),false);
 assert.equal(JSON.parse(children(f)[0].meta).attachment.status,'extracted');
 assert.ok(f.calls.filter(x=>x.endsWith('/messages/m1')).length>=2,'the inline name was rechecked');
});
