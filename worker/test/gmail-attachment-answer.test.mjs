import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers/gmail-refresh-fixture.mjs';
import {textPdf,scanPdf} from '../../test/fixtures/scan-pdf.mjs';
import {answerResponseContractDiagnostic} from '../../acceptance.mjs';
import {answerText as workerText} from '../src/lib/answer-render.js';
import {answerText as appText} from '../../frontend/src/lib/answer-render.js';

function invoices(f,{readable=true}={}) {
  const pdf=textPdf(['Synthetic invoice INV-17.','Invoice total: USD 1234.56.','Issued November 30, 2026.',
    'Synthetic services were invoiced. This reading does not establish a bank payment.'].join(') Tj 0 -18 Td ('));
  const bytes={...(readable?{invoice:pdf}:{}),scan:scanPdf()};
  f.respond(u=>{
    if(u.pathname.endsWith('/messages/m1'))return Response.json({id:'m1',historyId:'200',labelIds:['INBOX'],internalDate:String(Date.parse('2026-11-30T12:00:00Z')),
      payload:{mimeType:'multipart/mixed',headers:[{name:'Subject',value:'Synthetic invoice INV-17'},{name:'From',value:'Reports <reports@example.invalid>'}],parts:[
        {mimeType:'text/plain',body:{data:Buffer.from('Synthetic invoice INV-17 is attached.').toString('base64url')}},
        ...Object.entries(bytes).map(([id,b])=>({filename:id+'.pdf',mimeType:'application/pdf',body:{attachmentId:id,size:b.length}}))]}});
    if(u.pathname.includes('/attachments/')) {
      const b=bytes[u.pathname.split('/').at(-1)];assert.ok(b,'an exact fixture MIME child was requested');
      return Response.json({data:b.toString('base64url'),size:b.length});
    }
    return null;
  });
}
for(const adversarial of [false,true])test(`scheduled attachment answers retain exact cents, named gaps and the five-part contract: ${adversarial?'approving wrong-figure verifier':'model outage'}`,async t=>{
  const f=await setup(t,{count:1});invoices(f);
  for(let i=0;i<12&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(JSON.parse(f.saved().cursor).history,'200');
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,2,'the real scheduled parser and skip decisions were reached');
  let retrievals=0,drafts=0,verifiers=0,approved=0;
  f.env.VECTORIZE.query=async()=>{retrievals++;return {matches:f.rows("SELECT chunk_uid AS id FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'")};};
  f.env.AI={async run(model,input){
    if(String(model).includes('bge-'))return {data:[[0.1,0.2,0.3]]};
    const prompts=JSON.stringify(input?.messages??[]);
    if(prompts.includes('verify a proposed answer')) {
      verifiers++;if(prompts.includes('999999.99'))approved++;
      if(adversarial)return {response:{supported:true,complete:true,evidence:[1],reason:'synthetic approving verifier'}};
    } else if(/second brain|answer the question|cite/i.test(String(input?.messages?.[0]?.content??'')))drafts++;
    if(adversarial)return {response:'The invoice total is USD 999999.99 [1].'};
    throw Error('synthetic model outage');
  }};
  const response=await f.post('/api/rag/think',{q:'What is the invoice amount in INV-17?',limit:10},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status,200);const body=await response.json();
  assert.ok(retrievals>0&&drafts>0,'actual retrieval and draft decisions were reached');
  if(adversarial)assert.ok(verifiers>0&&approved>0,'the wrong figure reached an approving verifier');
  assert.equal(answerResponseContractDiagnostic(body),null);
  assert.equal(body.answer_contract.kind,'document');
  assert.ok(body.confidence.percent<100,'the unread sibling is still missing evidence internally');
  for(const render of [workerText,appText]) {
    const visible=render(body);
    assert.match(visible,/1234\.56|1,234\.56/);assert.match(visible,/invoice\.pdf/);assert.match(visible,/2026-11-30/);assert.match(visible,/\[\d+\]/);
    assert.match(visible,/no text layer|OCR|[Aa]ttachment text is missing|attachment contents.*missing|attachment.*not.*read/);
    assert.match(visible,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.doesNotMatch(visible,/999999\.99|999,999\.99|Confidence:\s*(?:High|Medium|Low)|\b\d+%\s*confidence/i);
  }
  assert.equal(f.first('SELECT count(*) n FROM fin_transactions').n,0);
  if(!adversarial)t.diagnostic(workerText(body));
});

test('an invoice with only an unreadable attachment still receives the complete owner answer contract',async t=>{
  const f=await setup(t,{count:1});invoices(f,{readable:false});
  for(let i=0;i<12&&JSON.parse(f.saved().cursor).history!=='200';i++){await f.scheduled();f.advance(5000);}
  assert.equal(f.calls.filter(x=>x.includes('/attachments/')).length,1,'the real scan-only attachment decision was reached');
  assert.equal(JSON.parse(f.saved().cursor).history,'200','the accounted skip does not stall healthy Gmail history');
  let retrievals=0,drafts=0;
  f.env.VECTORIZE.query=async()=>{retrievals++;return {matches:f.rows("SELECT chunk_uid AS id FROM chunks WHERE doc_uid LIKE 'gmail:m1#mime%'")};};
  f.env.AI={async run(model){
    if(String(model).includes('bge-'))return {data:[[0.1,0.2,0.3]]};
    drafts++;throw Error('synthetic model outage');
  }};
  const response=await f.post('/api/rag/think',{q:'What is the invoice amount in INV-17?',limit:10},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status,200);const body=await response.json();
  assert.ok(retrievals>0&&drafts>0,'the actual answer path was reached with only missing attachment evidence');
  assert.equal(answerResponseContractDiagnostic(body),null);
  for(const render of [workerText,appText]) {
    const visible=render(body);
    assert.match(visible,/scan\.pdf/);
    assert.match(visible,/no text layer|OCR|attachment.*missing|attachment.*not.*read/i);
    assert.match(visible,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.doesNotMatch(visible,/cannot answer|can't answer|unable to answer|Confidence:\s*(?:High|Medium|Low)|\b\d+%\s*confidence/i);
  }
  assert.ok(body.confidence.percent<100);
  assert.equal(f.first('SELECT count(*) n FROM fin_transactions').n,0);
});
