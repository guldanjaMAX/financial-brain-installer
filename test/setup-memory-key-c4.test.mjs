import assert from 'node:assert/strict';
import test from 'node:test';
import {cmdConnectAnthropic} from '../brain.mjs';
import {BUILT_IN_ANSWER_MODEL,RECOMMENDED_ANSWER_SETUP} from '../operations/answer-setup.mjs';
const key=()=>['sk','ant','api03','synthetic-entry-value'].join('-');
function fixture(extra={}){
 let secret=false;const calls=[],records=[];
 const original={client:{slug:'fixture',display_name:'Fixture'},brain:{domain:'fixture.invalid',worker_name:'fixture-brain'},infrastructure:{cloudflare:{storage:'d1',d1_database_id:'fixture-db'}},retrieval:{answer_model:BUILT_IN_ANSWER_MODEL,gate_model:BUILT_IN_ANSWER_MODEL},safety:{daily_llm_spend_cap_usd:10}};
 const options={anthropicKeyText:key(),platform:'win32',stdinIsTTY:false,installerQuiet:true,
  loadManifest:()=>({m:structuredClone(original)}),acquireLock:async(_,run)=>{calls.push('lock');return run();},
  verifyVersion:async()=>calls.push('version'),verifyDeploy:async()=>{},journalExists:()=>false,
  saveManifestAtomically:async(_,m)=>records.push(m),writeJournal:async(_,j)=>records.push(j),removeJournal:async()=>calls.push('journal-removed'),
  readSecret:async()=>{calls.push('legacy-prompt');throw Error('legacy prompt must not run');},
  readClipboard:async()=>{calls.push('clipboard');throw Error('clipboard must not run');},clearClipboard:async()=>calls.push('clear'),
  preflight:async value=>{assert.equal(value,key());calls.push('preflight');return {status:'ok'};},
  listSecretNames:async()=>secret?['ANTHROPIC_API_KEY']:[],putSecret:async(_,value)=>{assert.equal(value,key());secret=true;calls.push('put');},deleteSecret:async()=>{secret=false;},
  prepareDaily:async()=>{},reconcileDaily:async()=>{},deploy:async()=>calls.push('deploy'),
  checkWorker:async()=>({answer:{model:RECOMMENDED_ANSWER_SETUP.answer_model,status:'ok'},check:{model:RECOMMENDED_ANSWER_SETUP.gate_model,status:'ok'}}),
  now:()=>new Date('2026-12-01T12:00:00Z'),sleep:async()=>{},...extra};
 return {options,calls,records};
}
test('one-use pasted key crosses the existing prompt transaction without clipboard or persistence',async()=>{
 const f=fixture();const result=await cmdConnectAnthropic('/fixture/brain.manifest.json',{},f.options);
 assert.ok(f.calls.includes('preflight'));assert.ok(f.calls.includes('put'));assert.ok(f.calls.includes('deploy'));
 assert.equal(f.calls.includes('legacy-prompt'),false);assert.equal(f.calls.includes('clipboard'),false);assert.equal(f.calls.includes('clear'),false);
 assert.equal(Object.hasOwn(f.options,'anthropicKeyText'),false);assert.equal(JSON.stringify([result,...f.records]).includes(key()),false);
});
test('pasted key validation is exact and releases rejected holders before any product work',async()=>{
 for(const value of [' '+key(),key()+'\n','sk-ant-short']){
  const f=fixture({anthropicKeyText:value});const error=await cmdConnectAnthropic('/fixture/brain.manifest.json',{},f.options).then(()=>null,e=>e);
  assert.equal(Object.hasOwn(f.options,'anthropicKeyText'),false,'input admission consumed the one-use holder');
  assert.equal(error?.code,'ANTHROPIC_KEY_NOT_ACCEPTED');assert.deepEqual(f.calls,[]);assert.deepEqual(f.records,[]);
 }
});
test('pasted key errors discard provider message, cause and unknown code',async()=>{
 const f=fixture({preflight:async()=>{f.calls.push('preflight');throw Object.assign(Error('synthetic-private-provider-detail'),{code:'UNREVIEWED_CODE',cause:Error('synthetic-cause')});}});
 const error=await cmdConnectAnthropic('/fixture/brain.manifest.json',{},f.options).then(()=>null,e=>e);
 assert.ok(f.calls.includes('preflight'));assert.equal(error?.code,'ANTHROPIC_CHECK_FAILED');assert.equal(error?.cause,undefined);
 assert.equal(String(error).includes('synthetic-private-provider-detail'),false);assert.equal(JSON.stringify(f.records).includes(key()),false);
});
