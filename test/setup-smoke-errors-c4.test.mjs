import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {cmdTechnician,runPublicInstallSmoke} from '../brain.mjs';
test('technician preserves the actual typed smoke error and HTTP status',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'c4-smoke-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const manifest=join(dir,'brain.manifest.json');
 writeFileSync(manifest,JSON.stringify({client:{slug:'fixture',display_name:'Fixture'},brain:{domain:'fixture.invalid',worker_name:'fixture-brain'},infrastructure:{cloudflare:{storage:'d1'}}}));
 let receipts=0,captured;
 const error=await cmdTechnician(manifest,{run:'smoke'},{baseEnv:{},runInstallSmoke:async()=>{
  try{return await runPublicInstallSmoke(manifest,{resolveAdminKey:()=> 'synthetic-fixture-key',postReceipt:async()=>{receipts++;throw Object.assign(Error('synthetic-response'),{httpStatus:503});}});}
  catch(e){captured=e;throw e;}
 }}).then(()=>null,e=>e);
 assert.equal(receipts,1,'real source receipt failure reached');assert.equal(error,captured);assert.equal(error.code,'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED');assert.equal(error.httpStatus,503);
});
test('real technician CLI prints a closed smoke diagnostic on local precheck failure',()=>{
 const result=spawnSync(process.execPath,['brain.mjs','technician',join(tmpdir(),'c4-nonexistent','brain.manifest.json'),'--run','smoke'],{encoding:'utf8',env:process.env});
 assert.equal(result.status,1);assert.match(result.stdout,/Smoke result: INSTALL_SMOKE_PRECHECK_FAILED/);assert.doesNotMatch(result.stdout,/Smoke result:.*synthetic-response/);
});
