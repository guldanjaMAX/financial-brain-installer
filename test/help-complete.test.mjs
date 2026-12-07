import { CURRENT_VERSION } from './helpers/package-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordHelpCheckup,runSupportSend} from '../support-send.mjs';
import {cases,NOW} from './fixtures/help-complete-cases.mjs';

const checklist=readFileSync(new URL('./fixtures/help-complete-checklist.md',import.meta.url),'utf8');
const facts=JSON.parse(checklist.match(/<!-- acceptance-facts\n(.*)\nacceptance-facts -->/s)[1]);
for(const [id,value] of Object.entries(cases())) test(`${id}: the real preparation path carries the checklist`,async t=>{
 const temp=mkdtempSync(join(tmpdir(),'help-complete-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
 const receipt=recordHelpCheckup(value,{temp,now:()=>NOW});assert.ok(receipt,'receipt decision reached');
 let reads=0;
 const result=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:id==='case-c'?'win32':'darwin',write:()=>{},readJournal:()=>{reads++;return '';},fetch:()=>assert.fail('unexpected transport')});
 assert.equal(reads,1,'journal read decision reached');assert.equal(result.status,'prepared');
 for(const fact of facts[id])assert.ok(result.review.includes(fact),`${id} missing ${fact}`);
 assert.ok(Buffer.byteLength(JSON.stringify(result.payload))<24000);
 assert.ok(Buffer.byteLength(result.review)<24000);
 assert.doesNotMatch(result.review,/private content must disappear/);
 if(id==='case-a'){
  for(let i=1;i<=8;i++)assert.match(result.review,new RegExp(`Source ${i} .*stale`));
  assert.equal(facts[id].filter(fact=>/^Source \d+ /u.test(fact)).length,8,'the checklist requires every stale source reason/date/count/schedule row');
 }
 if(id==='case-b')for(const n of [1,2,4,6,7,8])assert.ok(result.review.includes(`Question ${n}: not-checked (COVERAGE_INCOMPLETE)`));
});
