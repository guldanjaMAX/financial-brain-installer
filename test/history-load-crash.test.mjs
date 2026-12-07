import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { join,resolve } from 'node:path';
const fixture=resolve('test/fixtures/history-load-crash.mjs');
function run(path,boundary,side,scenario) {
 return spawnSync(process.execPath,[fixture,path,String(boundary),side,scenario],{encoding:'utf8',timeout:30000,
  env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,BRAIN_NO_WRANGLER_LOGIN:'1',BRAIN_TEST_CHAIN:'1'}});
}
for(const [scenario,writes] of [['complete',10],['quota',5]]) {
 test(`${scenario} control inventories every product write, including lease and retry state`,t=>{
  const dir=mkdtempSync(join(process.env.HOME,'history-crash-control-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const result=run(join(dir,'history.sqlite'),-1,'control',scenario);assert.equal(result.status,0,result.stderr);
  const receipt=JSON.parse(result.stdout.trim());assert.equal(receipt.decisions,writes);
  assert.equal(receipt.mode,scenario==='complete'?'cloud':'laptop');
  if(scenario==='quota')assert.ok(receipt.retryAt>Date.parse('2026-12-03T12:05:00Z'),'quota decision durably saved its retry');
 });
for(const side of ['before','after'])for(let boundary=1;boundary<=writes;boundary++)test(`${scenario}: process exit ${side} durable boundary ${boundary} resumes the on-disk ledger`,t=>{
 const dir=mkdtempSync(join(process.env.HOME,'history-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'history.sqlite');
 const first=run(path,boundary,side,scenario);assert.equal(first.status,91,first.stderr);
 const resumed=run(path,0,'resume',scenario);assert.equal(resumed.status,0,resumed.stderr);
 const receipt=JSON.parse(resumed.stdout.trim());assert.equal(receipt.mode,'cloud');assert.equal(receipt.history,'200');
 assert.equal(receipt.docs,3);assert.equal(receipt.chunks,3);assert.equal(receipt.items,3);assert.equal(receipt.loaded,3);
 const replay=run(path,0,'resume',scenario);assert.equal(replay.status,0,replay.stderr);
 const final=JSON.parse(replay.stdout.trim());assert.equal(final.docs,3);assert.equal(final.items,3);assert.equal(final.chunks,3);
});
}
