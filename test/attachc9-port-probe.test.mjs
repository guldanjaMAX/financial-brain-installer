import assert from 'node:assert/strict';
import test from 'node:test';
import { read, csv, workbook } from './helpers/gmail-attachment-fixtures.mjs';
import { textPdf, scanPdf } from './fixtures/scan-pdf.mjs';
test('C9 real laptop reader retains searchable invoice PDF, workbook and CSV children',async()=>{
 const got=await read([{name:'invoice.pdf',mime:'application/pdf',bytes:textPdf('Synthetic invoice total is 1234.56 USD. This is a complete synthetic invoice with readable payment details for the fixture accounting period.')},workbook(),csv]);
 assert.ok(got.envelope,'actual raw reader and MIME parser returned the parent');
 assert.equal(got.attachments?.length,3,'all three documents survive the real reader');
 for(const part of got.attachments)assert.match(part.envelope.content,/1234\.56|1,234\.56/);
});

import { extract } from '../ingest/extract.mjs';
import * as XLSX from '@e965/xlsx';
import { readMessage } from '../worker/src/lib/cloud-gmail-reader.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { answerResponseContractDiagnostic } from '../acceptance.mjs';
import { answerText as workerText } from '../worker/src/lib/answer-render.js';
import { answerText as appText } from '../frontend/src/lib/answer-render.js';

test('C9 ordinary workbook extraction keeps its existing formula completeness semantics',async()=>{
 const wb=XLSX.utils.book_new(),ws=XLSX.utils.aoa_to_sheet([['Item','Amount'],['Synthetic',1234.56],['Total',1234.56]]);
 ws.B3.f='SUM(B2:B2)';XLSX.utils.book_append_sheet(wb,ws,'Summary');
 const bytes=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
 const got=await extract(bytes,'synthetic.xlsx');
 assert.match(got.text,/1234\.56/,'actual ordinary workbook parser reached');
 assert.equal(got.incomplete,undefined,'attachment policy must not change ordinary C9 extraction');
 const companyRead=await extract(bytes,'synthetic.xlsx',{readReportCompany:true});
 assert.match(companyRead.text,/1234\.56/,'actual C9 company-aware workbook path reached');
 assert.equal(companyRead.incomplete,undefined,'company-aware folder extraction keeps C9 semantics');
 const attached=await read([{...workbook(),bytes}]);
 assert.equal(attached.attachments[0].status,'incomplete','attachment saved-formula policy remains strict');
});

test('initial structured Gmail read retains attachment debt until its bounded child pass commits',async()=>{
 let requests=0;
 const result=await readMessage('invoice1',{sourceName:'gmail',accessToken:'synthetic',transport:async()=>{
  requests++;return Response.json({id:'invoice1',labelIds:['INBOX'],internalDate:'1796030400000',payload:{
   headers:[{name:'Subject',value:'Synthetic invoice delivery'}],parts:[
    {mimeType:'text/plain',body:{data:Buffer.from('Synthetic invoice attached. Its contents have not been read.').toString('base64url')}},
    {filename:'invoice.pdf',mimeType:'application/pdf',body:{attachmentId:'synthetic-attachment',size:100}},
   ]}});
 }});
 assert.equal(requests,1,'real structured cloud reader reached');
 assert.equal(result.outcome,'ok');
 assert.equal(result.envelope.partial_flags.attachments_omitted,true);
 assert.equal(result.envelope.partial_flags.attachments_omitted_count,1);
 assert.doesNotMatch(result.envelope.content,/1234\.56/);
});

for(const adversarial of [false,true])test(`emailed PDF invoice reaches the document answer with exact cents and no ledger mutation: model ${adversarial?'invents amount':'outage'}`,async t=>{
 t.mock.method(Date,'now',()=>Date.parse('2026-12-03T12:00:00Z'));
 let modelCalls=0,retrievals=0,draftCalls=0,verifierCalls=0,approvedWrongFigures=0;
 const f=await createProductFixture({env:{AI:{async run(model,input){
  if(String(model).includes('bge-'))return {data:[[0.1,0.2,0.3]]};
  modelCalls++;
  const prompts=JSON.stringify(input?.messages||[]);
  if(prompts.includes('verify a proposed answer'))verifierCalls++;
  else if(/second brain|answer the question|cite/i.test(String(input?.messages?.[0]?.content||'')))draftCalls++;
  if(adversarial){
   if(prompts.includes('verify a proposed answer')){
    if(prompts.includes('999999.99'))approvedWrongFigures++;
    return {response:{supported:true,complete:true,evidence:[1],reason:'synthetic approving verifier'}};
   }
   return {response:'The synthetic invoice total is USD 999999.99 [1].'};
  }
  throw Error('synthetic model outage');
 }}}});t.after(()=>f.close());
 f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready',?,?,?,86400)",'2026-12-03T12:00:00Z','2026-12-03T12:00:00Z','2026-12-03T12:00:00Z');
 const got=await read([{name:'invoice.pdf',mime:'application/pdf',bytes:textPdf(['Synthetic invoice INV-17.','Invoice total: USD 1234.56.','Issued on November 30, 2026.','Synthetic fixture services were invoiced.','This document records no bank payment.'].join(') Tj 0 -18 Td ('))}]);
 assert.equal(got.attachments[0].status,'extracted','real MIME and isolated PDF extraction reached');
 const saved=await f.post('/api/admin/brain/ingest/batch',{docs:[got.attachments[0].envelope]},{'X-Admin-Key':f.env.ADMIN_KEY});
 assert.equal(saved.status,200);assert.equal((await saved.json()).results[0].status,'created');
 f.env.VECTORIZE.query=async()=>{retrievals++;return {matches:f.rows('SELECT chunk_uid AS id FROM chunks')};};
 const res=await f.post('/api/rag/think',{q:'What is the invoice amount in INV-17?',limit:10},{'X-Admin-Key':f.env.ADMIN_KEY});
 assert.equal(res.status,200);const body=await res.json();
 assert.ok(modelCalls>0&&retrievals>0,'real answer model and retrieval reached');
 assert.ok(draftCalls>0,'actual answer draft decision reached');
 if(adversarial){
  assert.ok(verifierCalls>0,'the approving verifier must be reached before the unsupported-figure check');
  assert.ok(approvedWrongFigures>0,'the verifier actually approved the invented invoice figure');
 }
 assert.ok(body.confidence.percent<100,'incomplete evidence cannot be presented as fully confirmed internally');
 assert.equal(body.answer_contract.kind,'document');assert.equal(answerResponseContractDiagnostic(body),null);
 for(const render of [workerText,appText]){
  const visible=render(body);assert.match(visible,/1234\.56|1,234\.56/);assert.match(visible,/\[1\]/);
  assert.match(visible,/invoice\.pdf/);assert.match(visible,/2026-11-30/);
  assert.match(visible,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(visible,/999999\.99|999,999\.99|Confidence:\s*(?:High|Medium|Low)|\b\d+%\s*confidence/i);
 }
 assert.equal(f.first('SELECT COUNT(*) n FROM fin_transactions').n,0);
});

import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {unreadInputSummary} from '../ingest/unread-inputs.mjs';

test('C9 does not retain an unread-attachment marker after every child was read',async()=>{
 const got=await read([csv,workbook()]);
 assert.deepEqual(got.attachments.map(p=>p.status),['extracted','extracted'],'both real shared parsers reached');
 assert.equal(got.unread,undefined,'the legacy omission must be reconciled with actual attachment readings');
 assert.equal(got.envelope.text_reliable,true,'ordinary body reading remains reliable');
 assert.equal(got.envelope.metadata.extraction_incomplete,undefined);
 const partial=await read([csv,{name:'scan.pdf',mime:'application/pdf',bytes:scanPdf()}]);
 assert.deepEqual(partial.attachments.map(p=>p.status),['extracted','scan_only']);
 assert.equal(partial.unread.attachments,1,'only the unread sibling remains a gap');
 assert.equal(partial.envelope.text_reliable,false);
});

test('actual C9 Gmail delivery clears the old omission once its readable children are durable',async()=>fixture(async f=>{
 f.ids=['fixture-message'];f.customEnvelope=()=>read([csv,workbook()]);
 const first=await f.once();assert.ifError(first.error);
 assert.ok(f.reads.length&&f.calls.length,'real Gmail admission and writer reached');
 assert.equal(f.remoteParts.size,3,'body and both attachment children are durable');
 assert.equal(unreadInputSummary(first.state).count,0,'successful child readings are not recorded as missing contents');
}));
