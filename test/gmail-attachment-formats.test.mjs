import test from 'node:test';
import assert from 'node:assert/strict';
import {zipSync,unzipSync,strToU8,strFromU8} from 'fflate';
import {read} from './helpers/gmail-attachment-fixtures.mjs';
import * as XLSX from '@e965/xlsx';
import {extractEmailAttachments} from '../ingest/email-attachments.mjs';
export const word=()=>({name:'invoice.docx',mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',bytes:zipSync({
  'word/document.xml':strToU8('<w:document><w:body><w:p><w:r><w:t>Synthetic invoice total: USD 1234.56. Complete synthetic November services.</w:t></w:r></w:p></w:body></w:document>'),
  'word/header1.xml':strToU8('<w:p><w:r><w:t>Synthetic invoice header</w:t></w:r></w:p>')
})});
test('raw Gmail Word and text attachments use existing readers with exact cited amounts',async()=>{
  const result=await read([word(),{name:'invoice.txt',mime:'text/plain',bytes:Buffer.from('Synthetic invoice total: USD 1234.56. Complete November services.')}]);
  assert.ok(result.envelope,'real raw/MIME decision reached');
  assert.deepEqual(result.attachments.map(x=>x.status),['extracted','extracted']);
  for(const item of result.attachments)assert.match(item.envelope.content,/1234\.56/);
  assert.match(result.attachments[0].envelope.content,/Synthetic invoice header/);
});

test('array formulas cannot present saved financial values as a complete attachment reading',async()=>{
  const book=XLSX.utils.book_new(),sheet=XLSX.utils.aoa_to_sheet([['Item','Amount'],['Synthetic',1234.56]]);
  sheet.B2.f='SUM(1234.56)';sheet.B2.F='B2:B2';
  XLSX.utils.book_append_sheet(book,sheet,'Summary');
  // A cached array value with missing formula text is still an array formula.
  // Writing F without f through XLSX drops the marker, so construct its real
  // OOXML shape and prove that the actual reader sees the marker.
  const entries=unzipSync(XLSX.write(book,{type:'buffer',bookType:'xlsx'}));
  const xml=strFromU8(entries['xl/worksheets/sheet1.xml']);
  assert.match(xml,/<f[^>]*t="array"/);
  entries['xl/worksheets/sheet1.xml']=strToU8(xml.replace(/(<f[^>]*t="array"[^>]*>)[\s\S]*?<\/f>/,'$1</f>'));
  const bytes=zipSync(entries);
  const parsed=XLSX.read(bytes,{type:'array',cellFormula:true}).Sheets.Summary.B2;
  assert.equal(parsed.v,1234.56,'actual cached financial value reached');
  assert.equal(parsed.F,undefined,'the reader drops the empty formula marker, so XML evidence must survive independently');
  const result=await read([{name:'array.xlsx',mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes}]);
  assert.ok(result.envelope,'real MIME and workbook path reached');
  assert.match(result.attachments[0].envelope.content,/1234\.56/);
  assert.equal(result.attachments[0].status,'incomplete');
  assert.equal(result.attachments[0].envelope.text_reliable,false);
  assert.match(result.attachments[0].envelope.content,/saved values without recalculation/);
});

test('a damaged text encoding keeps exact surviving cents and names the missing character evidence',async()=>{
  const result=await read([{name:'invoice.txt',mime:'text/plain',bytes:Buffer.concat([
    Buffer.from('Synthetic invoice currency '),Buffer.from([0xff]),Buffer.from(' total 1234.56. Complete synthetic invoice text.')])}]);
  assert.ok(result.envelope,'real text decoding was reached');
  assert.match(result.attachments[0].envelope.content,/1234\.56/);
  assert.equal(result.attachments[0].status,'incomplete');
  assert.equal(result.attachments[0].envelope.text_reliable,false);
  assert.match(result.attachments[0].envelope.content,/decod|character/i);
});

test('flattened Word financial tables remain readable while their layout is named as unverified',async()=>{
  const bytes=zipSync({'word/document.xml':strToU8('<w:document><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Invoice total</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>USD 1234.56</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')});
  const result=await read([{...word(),bytes}]);
  assert.match(result.attachments[0].envelope.content,/1234\.56/,'actual Word table values were read');
  assert.equal(result.attachments[0].status,'incomplete');
  assert.equal(result.attachments[0].envelope.text_reliable,false);
  assert.match(result.attachments[0].envelope.content,/layout.*review|layout.*unverified/i);
});

test('tracked Word revisions cannot certify deleted and inserted financial figures as final text',async()=>{
  const bytes=zipSync({'word/document.xml':strToU8('<w:document><w:body><w:p><w:del><w:r><w:delText>Invoice total USD 1000.00</w:delText></w:r></w:del><w:ins><w:r><w:t>Invoice total USD 1234.56</w:t></w:r></w:ins></w:p></w:body></w:document>')});
  const result=await read([{...word(),bytes}]);
  const child=result.attachments[0];
  assert.match(child.envelope.content,/1000\.00.*1234\.56/s,'the actual OOXML revision values reached the reader');
  assert.equal(child.status,'incomplete');
  assert.equal(child.envelope.text_reliable,false);
  assert.match(child.envelope.content,/tracked revisions|accepted text.*unconfirmed/i);
});

test('credential safety scans the complete filename before its citation is shortened',async()=>{
  const marker=['sk','proj','A7'.repeat(20)].join('-');
  const result=await extractEmailAttachments([{filename:'x'.repeat(500)+' '+marker+'.txt',mimeType:'text/plain',mimePartPath:'1.2',
    content:Buffer.from('Synthetic invoice total: USD 1234.56.')}],{sourceName:'gmail',messageId:'m1',sender:'fixture@example.invalid',
    receivedAt:'2026-11-30T12:00:00Z',uri:'https://mail.google.com/mail/u/0/#all/m1'});
  assert.ok(result[0]?.envelope,'the production laptop attachment policy reached the citation boundary');
  assert.equal(result[0].status,'credential_withheld');
  assert.doesNotMatch(JSON.stringify(result),/sk-proj-/);
});
