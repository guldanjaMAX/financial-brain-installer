import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {textPdf} from '../../test/fixtures/scan-pdf.mjs';
import {csv,workbook} from '../../test/helpers/gmail-attachment-fixtures.mjs';
test('generated raw Gmail readers still match shared sources and reviewed archives',()=>{
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/build-worker-gmail-attachments.mjs',import.meta.url)),'--check'],{encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr);
  const receipt=JSON.parse(result.stdout);
  assert.equal(receipt.mode,'check');assert.equal(receipt.files,34);
  assert.match(receipt.reviewed_inventory_sha256,/^[a-f0-9]{64}$/);
});
test('the uploaded raw Worker graph resolves every module and extracts PDF/workbook/CSV without Node or a browser',()=>{
  const parts=[csv,workbook(),{name:'invoice.pdf',bytes:textPdf('Synthetic invoice total: USD 1234.56. Complete synthetic invoice services and exact source cents are preserved for November 2026.')}];
  const result=spawnSync(process.execPath,['--experimental-vm-modules',fileURLToPath(new URL('./helpers/gmail-worker-vm.mjs',import.meta.url))],{
    encoding:'utf8',input:JSON.stringify(parts.map(p=>({name:p.name,bytes:p.bytes.toString('base64')}))),timeout:30000});
  assert.equal(result.status,0,result.stderr);
  const receipt=JSON.parse(result.stdout);
  assert.ok(receipt.links>100&&receipt.modules>100,'the production Worker module graph was actually reached');
  assert.equal(receipt.noNode,true);
  assert.equal(receipt.results.length,3);
  for(const row of receipt.results)assert.match(row.text,/1234\.56|1,234\.56/);
  assert.ok(receipt.results[1].locations>0);assert.ok(receipt.results[2].locations>0);
});
