import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from '@e965/xlsx';
import { toEnvelope } from '../connectors/gmail.mjs';
import { textPdf, scanPdf, mixedPdf } from './fixtures/scan-pdf.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { evidenceLineageFor, attachEvidenceLineage, independentEvidenceSummary } from '../worker/src/lib/evidence-lineage.js';
import { splitOversized } from '../ingest/envelope-batching.mjs';
import { forgetFamilies } from '../worker/src/lib/store-d1.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { assertDocumentAnswer } from '../worker/test/helpers/document-answer-contract.mjs';
import { assertOwnerEvidence } from './helpers/owner-evidence-contract.mjs';
import { answerText as workerText } from '../worker/src/lib/answer-render.js';
import { answerText as appText } from '../frontend/src/lib/answer-render.js';
import { answerResponseContractDiagnostic } from '../acceptance.mjs';

import { mime, csv, workbook, read } from './helpers/gmail-attachment-fixtures.mjs';

test('raw Gmail produces three independently identified attachment documents through shared parsers',async()=>{
  const got=await read([workbook(),csv,{name:'report.pdf',mime:'application/pdf',bytes:textPdf('Synthetic report balance is 1234.56 USD. This is a complete synthetic financial report for the fixture accounting period and contains no actual account data.')}]);
  assert.equal(got.envelope.source_id,'fixture-message');
  assert.equal(got.attachments?.length,3,'attachment content must survive MIME extraction');
  assert.match(got.attachments[0].envelope.content,/Sheet: Summary[\s\S]*1,234\.56|1234\.56/);
  assert.match(got.attachments[1].envelope.content,/1,234\.56[\s\S]*\(45\.67\)/);
  assert.match(got.attachments[2].envelope.content,/Page 1[\s\S]*1234\.56/);
  assert.equal(new Set(got.attachments.map(x=>x.envelope.source_id)).size,3);
  for(const child of got.attachments){
    assert.match(child.envelope.title,/attachment .* in email from .* on 2026-11-30/);
    assert.equal(child.envelope.metadata.attachment.parent_message_id,'fixture-message');
    assert.match(child.envelope.metadata.attachment.sha256,/^[a-f0-9]{64}$/);
    assert.equal(child.envelope.metadata.attachment.received_at,'2026-11-30T12:00:00.000Z');
    assert.equal(child.envelope.metadata.attachment.status,'extracted');
    assert.equal(child.envelope.metadata.family_of,'gmail:fixture-message');
    assert.equal(JSON.stringify(child).includes('UEsDB'),false,'raw bytes never cross the adapter boundary');
  }
});

test('inline images, unsupported archives, oversize and scan-only PDF have explicit outcomes; siblings survive',async()=>{
  const got=await read([csv,{name:'signature.png',mime:'image/png',bytes:Buffer.from('fake image'),inline:true},
    {name:'archive.zip',mime:'application/zip',bytes:Buffer.from('PK fake nested archive')},
    {name:'large.csv',mime:'text/csv',bytes:Buffer.alloc(8*1024*1024+1,65)},
    {name:'scan.pdf',mime:'application/pdf',bytes:scanPdf()}]);
  assert.ok(got.attachments?.length,'attachment outcome decision reached');
  assert.deepEqual(got.attachments.map(x=>x.status),['extracted','inline_excluded','unsupported','file_limit','scan_only']);
  assert.match(got.attachments[0].envelope.content,/1,234\.56/);
  assert.equal(got.attachments[1].envelope,undefined);
  for(const child of got.attachments.slice(2)) assert.equal(child.envelope.text_reliable,false);
});

test('uncached workbook formulas cannot look like a complete financial reading',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet([['Account','Amount'],['Checking',1234.56],['Total',null]]);
  ws.B3={f:'SUM(B2:B2)',t:'n'}; ws['!ref']='A1:B3';
  XLSX.utils.book_append_sheet(wb,ws,'Summary');
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})}]);
  assert.equal(got.attachments?.length,1,'the workbook parser decision was reached');
  assert.equal(got.attachments[0].status,'incomplete');
  assert.equal(got.attachments[0].envelope.text_reliable,false);
  assert.match(got.attachments[0].envelope.content,/formula/i);
});

test('normal Gmail delivery checkpoints attachment children before accepting the message',async()=>fixture(async f=>{
  f.ids=['fixture-message'];
  f.customEnvelope=()=>read([csv,workbook()]);
  const run=await f.once();
  assert.ifError(run.error);
  assert.ok(f.reads.length && f.calls.length,'actual Gmail entry and batch writer reached');
  assert.equal(f.remoteParts.size,3,'body and two attachment documents are durable');
  assert.equal(run.state.gmail_attachment_messages?.['gmail:fixture-message']?.version,1);
  assert.equal(run.state.done['gmail:fixture-message'],'fixture-revision');
  assert.equal(run.state.history_id,'next');
  assert.equal(run.state.gmail_part_progress,undefined);
  const sends=f.calls.flat().length;
  await f.once();
  assert.equal(f.calls.flat().length,sends,'the accepted full message family is idempotent');
}));

test('a failed attachment delivery retains accepted siblings and resumes without replay',async()=>fixture(async f=>{
  let now=Date.parse('2026-12-22T12:00:00Z');
  f.options={ingestNowMs:()=>now};
  f.ids=['fixture-message','healthy-message'];
  f.customEnvelope=id=>read([csv],{id});
  let fail=true;
  f.respond=docs=>Response.json({results:docs.map(doc=>{
    if(fail && doc.source_id==='fixture-message#mime1.2') return {source_id:doc.source_id,status:'failed',error:'ingest finalization failed; retry this document'};
    f.stored.add(doc.metadata?.family_of || `gmail:${doc.source_id}`);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const first=await f.once();
  assert.ok(f.calls.length && f.sleeps.length,'real writer and retry decision reached');
  assert.ifError(first.error);
  assert.equal(first.state.done['gmail:fixture-message'],'fixture-revision');
  assert.equal(first.state.gmail_retry?.['gmail:fixture-message'],undefined);
  assert.equal(first.state.history_id,'next');
  assert.ok(f.remoteParts.has('fixture-message'),'accepted body survives');
  assert.ok(f.remoteParts.has('healthy-message#mime1.2'),'later healthy attachment survives');
  assert.ok(first.state.gmail_attachment_messages?.['gmail:fixture-message']?.pending,'child inventory is durable before coverage');
  fail=false;
  const offset=f.calls.length;
  const pending=first.state.gmail_attachment_messages['gmail:fixture-message'];
  assert.equal(pending.tried_ms,now);
  assert.equal(pending.tries,1);
  now+=3600000-1;
  const early=await f.once();
  assert.ifError(early.error);
  assert.equal(early.state.gmail_attachment_messages['gmail:fixture-message'].pending,true);
  assert.equal(early.state.gmail_attachment_messages['gmail:fixture-message'].tries,1);
  assert.deepEqual(f.calls.slice(offset).flat(),[],'no replay inside the retry hour');
  now++;
  const second=await f.once();
  assert.ifError(second.error);
  assert.deepEqual(f.calls.slice(offset).flat(),['fixture-message#mime1.2']);
  assert.equal(second.state.done['gmail:fixture-message'],'fixture-revision');
}));

test('renamed reply copies share a mailbox evidence root, independently removable physical families',async()=>{
  const a=await read([csv]);
  const b=await read([{...csv,name:'renamed.csv'}],{id:'reply-message'});
  assert.ok(a.attachments?.length && b.attachments?.length,'both attachment parsers reached');
  const first=a.attachments[0].envelope, second=b.attachments[0].envelope;
  assert.notEqual(first.source_id,second.source_id);
  assert.notEqual(first.metadata.family_of,second.metadata.family_of);
  assert.equal(first.metadata.evidence_lineage.root_ids[0],second.metadata.evidence_lineage.root_ids[0]);
  assert.ok(first.metadata.evidence_lineage.root_ids.includes('gmail:fixture-message'));
  assert.ok(second.metadata.evidence_lineage.root_ids.includes('gmail:reply-message'));
  const rows=[first,second].map(envelope=>({source:envelope.source_type,source_id:envelope.source_id,
    authority_meta:envelope.metadata}));
  const summary=independentEvidenceSummary(rows.map(row=>attachEvidenceLineage({...row},evidenceLineageFor(row))));
  assert.equal(summary.groups,1);
  const withBodies=[...rows,...[a.envelope,b.envelope].map(envelope=>({source:envelope.source_type,
    source_id:envelope.source_id,authority_meta:envelope.metadata}))];
  assert.equal(independentEvidenceSummary(withBodies.map(row=>attachEvidenceLineage({...row},evidenceLineageFor(row)))).groups,1,
    'delivery bodies and reattached report copies cannot become independent corroboration');
});

test('attachment-only mail, duplicate names and renamed files retain MIME-path identity',async()=>{
  const first=await read([csv,{...csv,bytes:Buffer.from('Account,Amount\nSavings,987.65\n')}],{body:''});
  const renamed=await read([{...csv,name:'changed-name.csv'},csv],{body:''});
  assert.equal(first.attachments.length,2);
  assert.deepEqual(first.attachments.map(p=>p.envelope.source_id),renamed.attachments.map(p=>p.envelope.source_id));
  assert.notEqual(first.attachments[0].envelope.metadata.attachment.sha256,first.attachments[1].envelope.metadata.attachment.sha256);
  assert.match(first.attachments[1].envelope.content,/987\.65/);
});

test('UTF-16 CSV uses the existing folder decoder and preserves exact amounts',async()=>{
  const got=await read([{...csv,bytes:Buffer.concat([Buffer.from([255,254]),Buffer.from('Account,Amount\r\nChecking,1234.56\r\n','utf16le')])}]);
  assert.equal(got.attachments.length,1);
  assert.equal(got.attachments[0].status,'extracted');
  assert.match(got.attachments[0].envelope.content,/1234\.56/);
});

test('credential text and credential filenames are withheld before durable envelopes',async()=>{
  const secret=['sk','proj','A7'.repeat(20)].join('-');
  const got=await read([{...csv,bytes:Buffer.from(`Account,Amount\n${secret},1234.56\n`)},
    {...csv,name:`${secret}.csv`},csv]);
  assert.deepEqual(got.attachments.map(p=>p.status),['credential_withheld','credential_withheld','extracted']);
  assert.equal(JSON.stringify(got.attachments).includes(secret),false);
  assert.equal(got.attachments[0].envelope.text_reliable,false);
});

test('row omissions and cached formulas remain useful but cannot claim reliable complete figures',async()=>{
  const many=Buffer.from('Account,Amount\n'+Array.from({length:5001},(_,i)=>`Synthetic ${i},${i}.01`).join('\n'));
  const got=await read([{...csv,bytes:many},workbook('report.xlsm')]);
  assert.equal(got.attachments[0].status,'incomplete');
  assert.match(got.attachments[0].envelope.content,/1 further rows were not indexed/);
  assert.equal(got.attachments[0].envelope.text_reliable,false);
  assert.equal(got.attachments[1].status,'extracted');
});

test('raw Gmail can read a thirteenth file or pause on elapsed time',async()=>{
  const parts=Array.from({length:13},(_,i)=>({...csv,name:'table-'+i+'.csv'}));
  const all=await read(parts);
  assert.equal(all.attachments.length,13);
  assert.ok(all.attachments.every(x=>x.status==='extracted'));
  let elapsed=0;
  const count=await read(parts,{attachmentBudget:{expired:()=>elapsed++ >= 12}});
  assert.equal(count.attachments.length,12);
  assert.ok(count.attachments.every(x=>x.status==='extracted'));
  assert.equal(count.attachmentsPending,true);
  assert.equal(count.unread,undefined);
});

test('encrypted Excel and PDF attachments record a missing unlocked copy',async()=>{
  // A synthetic encrypted PDF dictionary forces PDF.js through its actual
  // password decision. It contains no real document or password.
  const encryptedPdf=Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n3 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /O <'+ '11'.repeat(32) +'> /U <'+ '22'.repeat(32) +'> /P -4 >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 3 0 R /ID [<00112233445566778899aabbccddeeff><00112233445566778899aabbccddeeff>] >>\n%%EOF');
  const encryptedXlsx=Buffer.concat([Buffer.from('d0cf11e0a1b11ae1','hex'),Buffer.alloc(504),Buffer.from('EncryptedPackage','utf16le')]);
  const got=await read([{...workbook(),bytes:encryptedXlsx},{name:'locked.pdf',mime:'application/pdf',bytes:encryptedPdf},csv]);
  assert.equal(got.attachments.length,3,'both encrypted files reached the extraction boundary');
  assert.deepEqual(got.attachments.map(p=>p.status),['encrypted','encrypted','extracted']);
  for(const p of got.attachments.slice(0,2)) {
    assert.equal(p.envelope.text_reliable,false);
    assert.match(p.envelope.content,/unlocked copy/);
  }
});

test('nested multipart paths are stable; attached messages are inventoried without recursion',async()=>{
  const nested=mime([csv]).toString().replace('Content-Type: text/csv; name="report.csv"',
    'Content-Type: multipart/mixed; boundary="inner"\r\n\r\n--inner\r\nContent-Type: text/csv; name="report.csv"')
    .replace('--fixture-boundary--','--inner--\r\n--fixture-boundary--');
  let calls=0;
  const got=await toEnvelope(async()=>'synthetic','nested-message',{trustedEligible:true,sourceName:'gmail'},
    {fetchImpl:async()=>{calls++;return Response.json({raw:Buffer.from(nested).toString('base64url'),labelIds:['INBOX'],internalDate:String(Date.parse('2026-11-30T12:00:00Z'))});}});
  assert.equal(calls,1);
  assert.equal(got.attachments[0].mime_part_path,'1.2.1');
  const forwarded=await read([{name:'forward.eml',mime:'message/rfc822',bytes:mime([csv])}]);
  assert.equal(forwarded.attachments.length,1,'attached mail is not recursively expanded');
  assert.equal(forwarded.attachments[0].status,'incomplete');
  assert.match(forwarded.attachments[0].envelope.content,/Synthetic report delivery/);
  assert.equal(forwarded.attachments[0].envelope.content.includes('1,234.56'),false);
});

test('misleading MIME and signatures cannot produce reliable financial figures',async()=>{
  const got=await read([{...csv,mime:'application/pdf'}, {...workbook(),bytes:Buffer.from('Account,Amount\nChecking,999.99')},
    {...csv,bytes:Buffer.from('%PDF-1.4 binary disguised as CSV')}, {...csv,bytes:Buffer.from('Account,Amount\n"Unclosed,1234.56')}]);
  assert.deepEqual(got.attachments.map(p=>p.status),['type_mismatch','type_mismatch','type_mismatch','incomplete']);
  assert.ok(got.attachments.every(p=>p.envelope.text_reliable===false));
});

test('real Worker storage and retrieval retain attachment citation, source family and exact report figures',async t=>{
  const product=await createProductFixture();t.after(()=>product.close());
  const headers={'X-Admin-Key':product.env.ADMIN_KEY};
  const registration=await product.post('/api/admin/brain/source-receipt',{source:'gmail',kind:'gmail',status:'indexing',
    run_id:'attachment-fixture',started_at:'2026-11-30T12:00:00.000Z'},headers);
  assert.equal(registration.status,200);
  const got=await read([csv]);
  const response=await product.post('/api/admin/brain/ingest/batch',{docs:[got.envelope,got.attachments[0].envelope]},headers);
  const receipt=await response.json();
  assert.equal(response.status,200);
  assert.equal(receipt.results.filter(r=>r.status==='created').length,2,'both documents reached actual D1 storage');
  const row=product.first('SELECT title,meta,text_reliable FROM documents WHERE doc_uid=?','gmail:fixture-message#mime1.2');
  assert.match(row.title,/attachment report.csv in email from Reports on 2026-11-30/);
  assert.equal(JSON.parse(row.meta).attachment.sha256,got.attachments[0].envelope.metadata.attachment.sha256);
  assert.equal(product.first('SELECT family_doc_uid FROM document_family_index WHERE doc_uid=?','gmail:fixture-message#mime1.2').family_doc_uid,'gmail:fixture-message');
  assert.equal(product.first('SELECT COUNT(*) AS n FROM fin_transactions').n,0,'email reports never import ledger rows');
  const search=await product.post('/api/rag/unified',{q:'checking',read_plan:'bounded_keyword',limit:10},headers);
  assert.equal(search.status,200);
  const found=await search.json();
  assert.ok(JSON.stringify(found).includes('attachment report.csv in email from Reports on 2026-11-30'),'retrieval exposes the attachment citation');
});

test('detached mail signatures do not create missing financial evidence',async()=>{
  const got=await read([{name:'smime.p7s',mime:'application/pkcs7-signature',bytes:Buffer.from('synthetic signature')},
    {name:'signature.asc',mime:'application/pgp-signature',bytes:Buffer.from('synthetic signature')},csv]);
  assert.equal(got.attachments.length,3,'both detached signatures reached the MIME inventory');
  assert.deepEqual(got.attachments.map(part=>part.status),['inline_excluded','inline_excluded','extracted']);
  assert.ok(got.attachments.slice(0,2).every(part=>!part.envelope));
});


test('real family reconciliation and removal include MIME children, preserving reply copies and lookalikes',async t=>{
  const product=await createProductFixture();t.after(()=>product.close());
  const headers={'X-Admin-Key':product.env.ADMIN_KEY};
  const a=await read([csv]), b=await read([csv],{id:'reply-message'});
  const child=a.attachments[0].envelope;
  const impostor={...child,source_id:'fixture-message#mime1.999',metadata:{...child.metadata,
    attachment:{...child.metadata.attachment,mime_part_path:'1.888'}}};
  const split={...child,source_id:`${child.source_id}#part1of2`,metadata:{...child.metadata,
    part_of:child.source_id,part:1,part_count:2}};
  const docs=[a.envelope,child,b.envelope,b.attachments[0].envelope,impostor,split];
  const response=await product.post('/api/admin/brain/ingest/batch',{docs},headers);
  assert.equal(response.status,200);
  assert.equal((await response.json()).results.filter(row=>row.status==='created').length,6,'actual storage decision reached');
  const family={base_doc_uid:'gmail:fixture-message',family_kind:'structural',
    keep_doc_uids:['gmail:fixture-message','gmail:fixture-message#mime1.2','gmail:fixture-message#mime1.2#part1of2']};
  const reconciliation=await forgetFamilies(product.env,{families:[family],dryRun:true});
  assert.equal(reconciliation.documents,0,'current body and MIME child are verified keep members');
  const preview=await forgetFamilies(product.env,{families:[{...family,keep_doc_uids:[]}],dryRun:true});
  assert.deepEqual(preview.targets.sort(),['gmail:fixture-message','gmail:fixture-message#mime1.2','gmail:fixture-message#mime1.2#part1of2']);
  assert.equal(preview.excluded_documents,1,'a matching prefix with conflicting MIME provenance is preserved');
  const removed=await forgetFamilies(product.env,{families:[{...family,keep_doc_uids:[]}],dryRun:false});
  assert.equal(removed.documents,3,'the real message-family removal writer was reached');
  assert.equal(product.first('SELECT COUNT(*) AS n FROM documents WHERE doc_uid=? AND deleted_at IS NULL','gmail:reply-message#mime1.2').n,1);
  assert.equal(product.first('SELECT COUNT(*) AS n FROM documents WHERE doc_uid=? AND deleted_at IS NULL',`gmail:${impostor.source_id}`).n,1);
});

test('retrieved chunks carry their parser-derived sheet or page even far from a section heading',async t=>{
  const product=await createProductFixture();t.after(()=>product.close());
  const headers={'X-Admin-Key':product.env.ADMIN_KEY};
  const wb=XLSX.utils.book_new();
  for(const name of ['First','Second']) XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['Account','Amount'],...Array.from({length:150},(_,i)=>[`${name} synthetic row ${i}`,i+0.25]),
  ]),name);
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})},
    {name:'pages.pdf',mime:'application/pdf',bytes:textPdf('Synthetic page amount 1234.56 USD. '.repeat(120))}]);
  const response=await product.post('/api/admin/brain/ingest/batch',{docs:got.attachments.map(p=>p.envelope)},headers);
  assert.equal(response.status,200);
  assert.equal((await response.json()).results.filter(r=>r.status==='created').length,2,'both real parser outputs reached storage');
  const sheet=product.first('SELECT text FROM chunks WHERE doc_uid=? AND text LIKE ? LIMIT 1',
    'gmail:fixture-message#mime1.2','%Second synthetic row 149%');
  assert.ok(sheet,'a chunk far into the second sheet was stored');
  assert.match(sheet.text,/\[Sheet: Second\]/);
  const page=product.first('SELECT text FROM chunks WHERE doc_uid=? ORDER BY chunk_ix DESC LIMIT 1',
    'gmail:fixture-message#mime1.3');
  assert.ok(page,'the actual PDF chunk was stored');
  assert.match(page.text,/\[Page 1\]/);
  const parts=splitOversized(got.attachments[0].envelope,2000);
  assert.ok(parts.length>1,'the actual physical splitting decision was reached');
  const splitResponse=await product.post('/api/admin/brain/ingest/batch',{docs:parts},headers);
  assert.equal(splitResponse.status,200);
  assert.equal((await splitResponse.json()).results.filter(r=>r.status==='created').length,parts.length);
  const splitSheet=product.first('SELECT text FROM chunks WHERE doc_uid LIKE ? AND text LIKE ? LIMIT 1',
    'gmail:fixture-message#mime1.2#part%','%Second synthetic row 149%');
  assert.ok(splitSheet,'the real split attachment reached storage');
  assert.match(splitSheet.text,/\[Sheet: Second\]/,'locator offsets are rebased for each physical split');
});


test('unreadable attachment outcomes keep coverage incomplete on the next quiet Gmail refresh',async()=>fixture(async f=>{
  f.ids=['fixture-message'];
  f.customEnvelope=()=>read([csv,{name:'scan.pdf',mime:'application/pdf',bytes:scanPdf()}]);
  const first=await f.once();
  assert.ifError(first.error);
  assert.ok(f.calls.flat().includes('fixture-message#mime1.3'),'the recorded missing-file document reached the real writer');
  assert.equal(first.state.gmail_attachment_messages['gmail:fixture-message'].outcomes[1].status,'scan_only');
  assert.equal(first.receipt.complete_sweep,false);
  assert.match(first.receipt.detail,/unreadable=0;/);
  assert.deepEqual(first.receipt.unread_inputs.reasons,{attachment:1});
  f.ids=[];
  const quiet=await f.once();
  assert.ifError(quiet.error);
  assert.equal(f.historyReads,2,'the quiet provider check was actually reached');
  assert.equal(quiet.receipt.complete_sweep,false);
  assert.match(quiet.receipt.detail,/unreadable=0;/);
  assert.deepEqual(quiet.receipt.unread_inputs.reasons,{attachment:1});
}));

test('payment URL sanitization preserves attachment sheet locator offsets',async()=>{
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Account','Amount'],
    [`https://invoice.stripe.com/i/acct_synthetic/${'X'.repeat(120)}`,1234.56]]),'First');
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Account','Amount'],['Synthetic final balance',987.65]]),'Second');
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})}]);
  const envelope=got.attachments[0].envelope;
  assert.equal(got.attachments[0].status,'extracted','the real parser and credential scan reached readable text');
  assert.ok(envelope.content.includes('[REDACTED:sensitive_payment_url]'),'the actual sanitizer was reached');
  const location=envelope.metadata.attachment.locations.find(location=>location.label==='Sheet: Second');
  assert.ok(location,'the second parser location exists');
  assert.match(envelope.content.slice(location.start,location.end),/^Sheet: Second[\s\S]*987\.65/);
  assert.ok(location.end<=envelope.content.length);
});

test('real Gmail attachment figures and missing-file evidence retain the owner answer contract', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-03T12:00:00Z'));
  let modelCalls = 0, retrievals = 0;
  const f = await createProductFixture({ env: { AI: { async run(model) {
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    modelCalls++;
    throw new Error('synthetic model outage');
  } } } });
  t.after(() => f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready',?,?,?,86400)",
    '2026-12-03T12:00:00Z','2026-12-03T12:00:00Z','2026-12-03T12:00:00Z');
  const got = await read([csv,workbook(),{name:'scan.pdf',mime:'application/pdf',bytes:scanPdf()}]);
  assert.deepEqual(got.attachments.map(p=>p.status),['extracted','extracted','scan_only']);
  const saved = await f.post('/api/admin/brain/ingest/batch',{docs:got.attachments.map(p=>p.envelope)},
    {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).results.filter(p=>p.status==='created').length,3);
  f.env.VECTORIZE.query = async () => {retrievals++;return {matches:f.rows('SELECT chunk_uid AS id FROM chunks')};};
  const response = await f.post('/api/rag/think',{q:'What statements do the report attachments contain?',limit:10},
    {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.ok(modelCalls>0 && retrievals>0,'real retrieval and answer decisions were reached');
  assert.ok(body.results.length>=3,'the readable and missing-file documents were read');
  assertDocumentAnswer(body,{provisional:true});
  assert.equal(answerResponseContractDiagnostic(body),null);
  assert.match(body.answer,/1,234\.56|1234\.56/);
  assert.match(body.answer,/45\.67/);
  assert.match(body.answer,/attachment report\.csv in email from Reports on 2026-11-30/);
  assert.match(body.answer,/no text layer|OCR|contents are missing/);
  for(const render of [workerText,appText]) {
    const visible=render(body);
    assertOwnerEvidence(visible);
    assert.doesNotMatch(visible,/Confidence:\s*(?:High|Medium|Low)|\b\d+%\s*confidence/i);
    assert.match(visible,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  }
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,0);
});


test('rounded Excel display values retain exact underlying money and cannot claim a complete reading',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet([['Account','Amount'],['Checking',1234.56],['Fee',-45.67]]);
  ws.B2.z='"$"#,##0'; ws.B3.z='0';
  XLSX.utils.book_append_sheet(wb,ws,'Summary');
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})}]);
  assert.equal(got.attachments.length,1,'the real MIME and workbook parser decisions were reached');
  assert.match(got.attachments[0].envelope.content,/1234\.56/,'exact source cents survive rounded display formatting');
  assert.match(got.attachments[0].envelope.content,/-45\.67/);
  assert.equal(got.attachments[0].status,'incomplete');
  assert.equal(got.attachments[0].envelope.text_reliable,false);
  assert.match(got.attachments[0].envelope.content,/display.*round|round.*display/i);
});


test('merged or hidden layout and spreadsheet errors remain explicit incomplete evidence',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet([['Synthetic QuickBooks report'],['Account','Amount'],['Checking',1234.56],['Unresolved',null]]);
  ws.B4={t:'e',v:7}; ws['!ref']='A1:B4';
  ws['!merges']=[{s:{r:0,c:0},e:{r:0,c:1}}];
  ws['!rows']=[{},{},{hidden:true}];
  XLSX.utils.book_append_sheet(wb,ws,'Summary');
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})}]);
  assert.equal(got.attachments.length,1,'real MIME and workbook extraction reached the layout/error decisions');
  assert.equal(got.attachments[0].status,'incomplete');
  assert.equal(got.attachments[0].envelope.text_reliable,false);
  assert.match(got.attachments[0].envelope.content,/1234\.56/,'hidden values are retained for review');
  assert.match(got.attachments[0].envelope.content,/merged or hidden/i);
  assert.match(got.attachments[0].envelope.content,/error.*unknown|unknown.*error/i);
});

test('headerless rows, report headings, dates, currencies, saved formulas and column 257 survive Gmail',async()=>{
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet([['Synthetic report'],['Period','2026-11-30'],['Account','Amount','Currency'],
    ['Checking',1234.56,'USD'],['Expense',-45.67,'USD'],['Cached total',1188.89,'USD']]);
  ws.B6.f='SUM(B4:B5)';
  ws.IW4={t:'n',v:987.65}; ws['!ref']='A1:IW6';
  XLSX.utils.book_append_sheet(wb,ws,'Summary');
  const got=await read([{...workbook(),bytes:XLSX.write(wb,{type:'buffer',bookType:'xlsx'})},
    {...csv,bytes:Buffer.from('2026-11-30,Checking,1234.56,USD\n2026-12-01,Expense,(45.67),USD\n')}]);
  assert.equal(got.attachments.length,2);
  assert.equal(got.attachments[0].status,'incomplete','saved formulas remain unverified readings');
  for(const text of got.attachments.map(p=>p.envelope.content)) {
    assert.match(text,/2026-11-30/); assert.match(text,/USD/);
    assert.match(text,/1234\.56/); assert.match(text,/45\.67/);
  }
  assert.match(got.attachments[0].envelope.content,/987\.65/,'column 257 is retained');
  assert.match(got.attachments[0].envelope.content,/1188\.89/);
  assert.equal(got.attachments[1].status,'extracted');
});

test('a credential-bearing attachment filename does not discard a readable sibling', async () => fixture(async f => {
  const secret=['sk','proj','B8'.repeat(20)].join('-');
  f.ids=['fixture-message'];
  f.customEnvelope=()=>read([{...csv,name:`${secret}.csv`},csv]);
  const result=await f.once();
  assert.ifError(result.error);
  assert.ok(f.reads.length>0,'the real Gmail message processing decision was reached');
  assert.ok(f.remoteParts.has('fixture-message#mime1.3'),'the safe report sibling must reach durable delivery');
  assert.ok(f.remoteParts.has('fixture-message#mime1.2'),'the unsafe file must have an explicit withheld outcome');
  assert.equal(f.remoteParts.has('fixture-message'),false,'the original body credential refusal remains intact');
  assert.equal(JSON.stringify([...f.remoteParts.values()]).includes(secret),false,'no credential reaches durable envelopes');
  assert.equal(result.state.done['gmail:fixture-message'],undefined,'body acceptance is unchanged');
  assert.equal(result.state.gmail_attachment_messages['gmail:fixture-message'].pending,false);
  assert.equal(result.state.gmail_attachment_messages['gmail:fixture-message'].outcomes[0].status,'credential_withheld');
}));


test('a refused parent records independent child delivery and resumes without replaying successful siblings',async()=>fixture(async f=>{
  let now=Date.parse('2026-12-22T12:00:00Z');
  f.options={ingestNowMs:()=>now};
  const secret=['sk','proj','C9'.repeat(20)].join('-');
  f.ids=['fixture-message'];
  f.customEnvelope=()=>read([{...csv,name:`${secret}.csv`},csv]);
  let fail=true;
  f.respond=docs=>Response.json({results:docs.map(doc=>{
    if(fail && doc.source_id==='fixture-message#mime1.3') return {source_id:doc.source_id,status:'failed',error:'ingest finalization failed; retry this document'};
    f.stored.add(doc.metadata?.family_of || `gmail:${doc.source_id}`);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const first=await f.once();
  assert.ifError(first.error);
  assert.equal(first.receipt.docs_refused,1,'parent refusal is already settled');
  assert.ok(f.calls.flat().includes('fixture-message#mime1.3') && f.sleeps.length,'writer and retry decisions were reached');
  assert.ok(f.remoteParts.has('fixture-message#mime1.2'),'accepted withheld outcome survives');
  assert.equal(first.state.gmail_attachment_messages['gmail:fixture-message'].pending,true);
  assert.equal(first.state.history_id,'next','existing Gmail cursor settlement carries a durable retry obligation');
  assert.equal(first.state.gmail_retry?.['gmail:fixture-message'],undefined,'only the pending child is retried');
  assert.equal(first.state.done['gmail:fixture-message'],undefined,'the parent is not accepted');
  fail=false;
  const offset=f.calls.length;
  const pending=first.state.gmail_attachment_messages['gmail:fixture-message'];
  assert.equal(pending.tried_ms,now);
  assert.equal(pending.tries,1);
  now+=3600000-1;
  const early=await f.once();
  assert.ifError(early.error);
  assert.equal(early.state.gmail_attachment_messages['gmail:fixture-message'].pending,true);
  assert.equal(early.state.gmail_attachment_messages['gmail:fixture-message'].tries,1);
  assert.deepEqual(f.calls.slice(offset).flat(),[],'no replay inside the retry hour');
  now++;
  const second=await f.once();
  assert.ifError(second.error);
  assert.deepEqual(f.calls.slice(offset).flat(),['fixture-message#mime1.3']);
  assert.equal(second.state.gmail_attachment_messages['gmail:fixture-message'].pending,false);
  assert.equal(second.state.history_id,'next');
  assert.equal(second.state.done['gmail:fixture-message'],undefined);
  assert.equal(f.remoteParts.has('fixture-message'),false);
}));

for(const footer of [false,true]) test(`a readable PDF page cannot hide a scanned page: ${footer?'footer text':'no text'}`,async t=>{
  const got=await read([{name:'mixed.pdf',mime:'application/pdf',bytes:mixedPdf({footer})}]);
  assert.equal(got.attachments.length,1,'the real MIME and isolated PDF parser were reached');
  assert.equal(got.attachments[0].envelope.metadata.attachment.locations.length,2,'both PDF pages were enumerated');
  assert.ok((got.attachments[0].envelope.content.match(/Synthetic balance/g)||[]).length>=8,'readable text is sufficient to pass the aggregate density check');
  assert.equal(got.attachments[0].status,'incomplete');
  assert.equal(got.attachments[0].envelope.text_reliable,false);
  assert.match(got.attachments[0].envelope.content,/PDF page 2 has little or no readable text layer/);
  assert.match(got.attachments[0].envelope.content,/blank or scanned.*unconfirmed/);
  assert.match(got.attachments[0].envelope.content,/1234\.56/,'the readable financial figure survives');
  t.mock.method(Date,'now',()=>Date.parse('2026-12-03T12:00:00Z'));
  let drafts=0,retrievals=0;
  const f=await createProductFixture({env:{AI:{async run(model){
    if(String(model).includes('bge-')) return {data:[[0.1,0.2,0.3]]};
    drafts++;throw new Error('synthetic model outage');
  }}}});
  t.after(()=>f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready',?,?,?,86400)",
    '2026-12-03T12:00:00Z','2026-12-03T12:00:00Z','2026-12-03T12:00:00Z');
  const headers={'X-Admin-Key':f.env.ADMIN_KEY};
  const saved=await f.post('/api/admin/brain/ingest/batch',{docs:[got.attachments[0].envelope]},headers);
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).results[0].status,'created','the actual document writer was reached');
  f.env.VECTORIZE.query=async()=>{retrievals++;return {matches:f.rows('SELECT chunk_uid AS id FROM chunks')};};
  const response=await f.post('/api/rag/think',{q:'What does the mixed.pdf attachment say?'},headers);
  assert.equal(response.status,200);
  const body=await response.json();
  assert.ok(drafts>0 && retrievals>0,'real retrieval and answer decisions were reached');
  assertDocumentAnswer(body,{provisional:true});
  assert.equal(answerResponseContractDiagnostic(body),null);
  assert.match(body.answer,/1234\.56/);
  assert.match(body.answer,/page 2.*little or no readable text layer|unconfirmed/i);
  for(const render of [workerText,appText]) assertOwnerEvidence(render(body));
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,0);
});

test('a cached parent credential refusal cannot bypass missing attachment repair',async()=>fixture(async f=>{
  const secret=['sk','proj','C9'.repeat(20)].join('-');
  f.options={ingestNowMs:()=>Date.parse('2026-12-03T12:00:00.000Z')};
  f.ids=['fixture-message'];
  f.customEnvelope=()=>read([{...csv,name:`${secret}.csv`},csv]);
  f.respond=docs=>Response.json({results:docs.map(doc=>{
    f.stored.add(doc.metadata?.family_of || `gmail:${doc.source_id}`);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const first=await f.once();
  assert.ifError(first.error);
  assert.ok(f.remoteParts.has('fixture-message#mime1.3'),'the safe sibling reached the real writer');
  assert.ok(first.state.gmail_attachment_accepted_parts['gmail:fixture-message'],'a separate child proof was persisted');
  assert.equal(first.state.done['gmail:fixture-message'],undefined);
  const proofOffset=f.partProofCalls.length;
  f.remoteParts.delete('fixture-message#mime1.3');
  f.ids=[];
  const checked=await f.once();
  assert.ifError(checked.error);
  assert.ok(f.partProofCalls.slice(proofOffset).flat().includes('fixture-message#mime1.3'),'the missing child reached current-database verification');
  assert.equal(checked.state.gmail_retry?.['gmail:fixture-message'],undefined);
  assert.equal(checked.state.gmail_attachment_messages['gmail:fixture-message'].pending,true);
  const offset=f.calls.length, reads=f.reads.length;
  const repaired=await f.once();
  assert.ifError(repaired.error);
  assert.ok(f.policyReads.length>1,'the actual retry admission decision was reached');
  assert.ok(f.remoteParts.has('fixture-message#mime1.3'),'cached parent refusal must not bypass pending child repair');
  assert.ok(f.reads.length>reads,'the retry reached the MIME reader');
  assert.deepEqual(f.calls.slice(offset).flat(),['fixture-message#mime1.3'],'intact withheld sibling is not replayed');
  assert.equal(repaired.state.done['gmail:fixture-message'],undefined);
  assert.equal(f.remoteParts.has('fixture-message'),false,'unsafe body stays withheld');
  assert.equal(JSON.stringify([...f.remoteParts.values()]).includes(secret),false);
  assert.equal(repaired.state.gmail_attachment_messages['gmail:fixture-message'].pending,false);
  assert.equal(repaired.state.history_id,first.state.history_id);
}));

test('a cached credential refusal with no children still avoids a raw reread',async()=>fixture(async f=>{
  const secret=['sk','proj','C9'.repeat(20)].join('-');
  let decisions=0;
  f.ids=['fixture-message'];
  f.options={ingestNowMs:()=>Date.parse('2026-12-03T12:00:00.000Z'),gmail:{
    GMAIL_ATTACHMENT_POLICY_VERSION:1,
    currentHistoryId:async()=>f.marker,
    listHistory:async()=>({ids:f.ids,deletedIds:[],historyId:f.marker,hasMore:false}),
    listMessagePage:async()=>({ids:[],nextPageToken:null}),
    messagePolicy:async()=>{decisions++;return {allowed:true};},
    toEnvelope:async(_token,id)=>{f.reads.push(id);return read([],{id,body:`Synthetic credential: ${secret}`});},
  }};
  const first=await f.once();
  assert.ifError(first.error);
  assert.equal(first.receipt.docs_refused,1,'the real credential gate withheld the initial body');
  assert.equal(f.reads.length,1);
  f.marker='later';
  const second=await f.once();
  assert.ifError(second.error);
  assert.ok(decisions>=2,'both normal admission decisions were reached');
  assert.equal(f.reads.length,1,'a known body refusal without pending children must keep its raw-read cache');
  assert.equal(second.receipt.docs_refused,1);
  assert.equal(second.state.done['gmail:fixture-message'],undefined);
  assert.equal(second.state.history_id,'later');
  assert.equal(f.calls.length,0,'no unsafe body or invented child is written');
}));
