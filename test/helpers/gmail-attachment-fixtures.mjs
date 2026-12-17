import assert from 'node:assert/strict';
import * as XLSX from '@e965/xlsx';
import { toEnvelope } from '../../connectors/gmail.mjs';
const date='2026-11-30T12:00:00.000Z';
export function mime(parts, body='Synthetic report delivery. No ledger import requested.') {
  return Buffer.from([
    'From: Reports <reports@example.invalid>', 'To: owner@example.invalid',
    'Date: Mon, 30 Nov 2026 12:00:00 +0000', 'Subject: Synthetic reports',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="fixture-boundary"', '',
    '--fixture-boundary','Content-Type: text/plain; charset=utf-8','',body,
    ...parts.flatMap(p=>['--fixture-boundary',`Content-Type: ${p.mime}; name="${p.name}"`,
      `Content-Disposition: ${p.inline?'inline':'attachment'}; filename="${p.name}"`,
      ...(p.inline?['Content-ID: <signature>']:[]), 'Content-Transfer-Encoding: base64','',Buffer.from(p.bytes).toString('base64')]),
    '--fixture-boundary--','',
  ].join('\r\n'));
}
export const csv={name:'report.csv',mime:'text/csv',bytes:Buffer.from('\ufeffAccount,Amount\r\n"Synthetic, checking","1,234.56"\r\nExpense,(45.67)\r\n')};
export function workbook(name='report.xlsx') {
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['Account','Amount'],['Checking',1234.56],['Expense',-45.67]]),'Summary');
  return {name,mime:name.endsWith('.xlsm')?'application/vnd.ms-excel.sheet.macroEnabled.12':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes:XLSX.write(wb,{type:'buffer',bookType:name.endsWith('.xlsm')?'xlsm':'xlsx'})};
}
export async function read(parts, {id='fixture-message',body,attachmentBudget,attachmentPrefix,...options}={}) {
  let reads=0;
  const result=await toEnvelope(async()=>'synthetic',id,{sourceName:'gmail',trustedEligible:true,attachmentBudget,attachmentPrefix}, {
    ...options,fetchImpl:async()=>{reads++;return Response.json({raw:mime(parts,body).toString('base64url'),
      id,historyId:'fixture-revision',threadId:'fixture-thread',labelIds:['INBOX'],internalDate:String(Date.parse(date))});},
  });
  assert.equal(reads,1,'the actual raw Gmail read was reached exactly once');
  return result;
}
