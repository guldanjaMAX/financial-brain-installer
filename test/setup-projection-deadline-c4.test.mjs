import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkProductionInstallerFinish} from '../operations/installer-production-journey.mjs';

async function run(t,{known=true,pending=true,completeAt=610000,cancelAt=Infinity}={}) {
 const dir=mkdtempSync(join(tmpdir(),'c4-projection-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const manifest=join(dir,'brain.manifest.json'),identity={manifestIdentity:'a'.repeat(64),brainIdentity:'b'.repeat(64)};writeFileSync(manifest,'{}');
 if(known)writeFileSync(join(dir,'SETUP-NOTE-PROOF.json'),JSON.stringify({schema:1,...identity,receiptId:'c'.repeat(32),proof:{document_status:'created',source_status:'ready',vector_remaining:null,contains_customer_data:false,stored_identifiers:false,checked_via:'deployed_authenticated_ingest'}}));
 let time=0,health=0,answers=0,matches=0;const presentations=[];
 const result=await checkProductionInstallerFinish({manifest,identity,hostname:'fixture.invalid',
  input:{revision:1,finishCheck:{operation:'d'.repeat(32),files:'skipped',connection:'verified',answerReceipt:null,fileScope:null}},
  session:{run:'e'.repeat(32),sendPresentation:p=>presentations.push(p),askSetup:async()=>{matches++;return {action:'matched',value:true};}},
  health:async()=>{health++;return {reachable:true,projectionPending:pending,projectionReady:time>=completeAt};},
  answer:async()=>{answers++;return {cited:true};},daily:async()=>({state:'absent'}),assertSameBrain(){},
  clock:()=>time,sleep:async ms=>{time+=ms;},cancelled:()=>time>=cancelAt});
 return {result,time,health,answers,matches,presentations};
}
test('authenticated work with a bound NOTE completes after the ordinary ten minute deadline',async t=>{
 const f=await run(t);assert.ok(f.health>0);assert.equal(f.time,610000);assert.equal(f.answers,1);assert.equal(f.matches,1);assert.equal(f.result.status,'verified');
});
for(const options of [{known:false},{pending:false},{completeAt:Infinity},{cancelAt:12500}])test('projection extension remains bounded '+JSON.stringify(options),async t=>{
 const f=await run(t,options);assert.ok(f.health>0,'real health decision reached');assert.equal(f.result.status,'pending');assert.equal(f.answers,0);assert.equal(f.matches,0);
 assert.equal(f.presentations.at(-1).checks,'timeout');
 assert.ok(f.time<=1800000);if(options.known===false||options.pending===false)assert.ok(f.time<=600000);if(options.cancelAt)assert.ok(f.time<=options.cancelAt);
});
