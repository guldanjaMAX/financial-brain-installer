import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createProductFixture,seedOwnedEntity} from './product-contract-fixture.mjs';
import {sourceModuleHarness} from '../../test/helpers/source-module-harness.mjs';
import {CONVERSATION_POLICY_PATH} from '../src/lib/conversation-memory-contract.js';

const NOW=Date.parse('2026-12-08T12:00:00Z');
const APPS=[['Claude Code','local'],['Claude chat','remote'],['ChatGPT','remote'],['Cowork','remote'],['Duet','remote'],['Codex','remote']];
const summary={title:'Synthetic planning summary',as_of:'2026-12-08',topics:['fixture-planning'],decisions:['Review the dated reserve statement.']};
const correction={kind:'correction',figure:'reserve balance',previous_value:'$120',corrected_value:'$125',as_of:'2026-12-08',statement:'That figure is wrong, it is $125 as of 2026-12-08, save that.',target_id:'fixture:balance',account_slug:'reserve'};
const localHarness=sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));

async function client(t,app,surface,save){
 t.mock.timers.enable({apis:['Date'],now:NOW});
 t.mock.method(globalThis,'fetch',()=>assert.fail('external transport forbidden'));
 const f=await createProductFixture();t.after(()=>f.close());
 seedOwnedEntity(f,'fixture','Synthetic entity');
 const ingested=await f.post('/api/admin/brain/ingest',{source_type:'fixture',source_id:'balance',title:'Reserve balance',content:'The reserve balance is $120 as of 2026-12-08.',occurred_at:'2026-12-08T00:00:00Z',date_source:'owner',date_reliable:true},{'X-Admin-Key':f.env.ADMIN_KEY});
 assert.equal(ingested.status,200,'original document intake reached');
 f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,currency,feed_mode,provenance,basis_state,recorded_at) VALUES ('reserve','fixture','Reserve','checking','asset','USD','manual','owner_stated','confirmed','2026-12-08T00:00:00Z')`);
 f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,provenance,basis_state,recorded_at) VALUES ('reserve-posting','reserve','2026-12-08',12000,'inflow','USD','Synthetic original figure','owner_stated','confirmed','2026-12-08T00:00:00Z')`);
 let calls=0;
 let invoke;
 if(surface==='local'){
  const harness=await localHarness;
  invoke=async(method,params={})=>{
   calls++;const replies=[];
   await harness({PROFILE:save?'owner-assistant':'librarian',fetchWithBrainCredential:(_fetch,url,options)=>f.worker.fetch(new Request(url,{...options,headers:{...Object.fromEntries(new Headers(options.headers)),'X-Admin-Key':f.env.ADMIN_KEY}}),f.env,{waitUntil(){}}),ok:(_id,result)=>replies.push(result),fail:(_id,_code,message)=>replies.push({isError:true,content:[{type:'text',text:message}]})},`handle(${JSON.stringify({id:1,method,params})})`).result;
   assert.equal(replies.length,1,'local MCP dispatcher replied');return replies[0];
  };
 }else{
  const callback='https://assistant.invalid/callback',verifier='s'.repeat(64);
  const registered=await f.post('/oauth/register',{client_name:app,redirect_uris:[callback]});assert.equal(registered.status,201);
  const registeredClient=await registered.json();
  const params=new URLSearchParams({client_id:registeredClient.client_id,redirect_uri:callback,response_type:'code',scope:'librarian',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
  const page=await f.worker.fetch(new Request('https://brain.invalid/oauth/authorize?'+params),f.env,{waitUntil(){}});assert.equal(page.status,200,'consent page reached');
  const approval=await f.post('/oauth/authorize/decision?'+params,{save_notes:save,...(save?{automatic_chat_summaries:true}:{})},await f.ownerHeaders());assert.equal(approval.status,200,'owner save decision reached');
  const code=new URL((await approval.json()).redirect).searchParams.get('code');
  const exchange=await f.post('/oauth/token',{grant_type:'authorization_code',client_id:registeredClient.client_id,redirect_uri:callback,code_verifier:verifier,code});assert.equal(exchange.status,200);
  const token=(await exchange.json()).access_token;
  invoke=async(method,params={})=>{
   calls++;const before=f.seen.sql.length;
   const response=await f.post('/mcp',{jsonrpc:'2.0',id:1,method,params},{Authorization:'Bearer '+token});assert.equal(response.status,200);
   assert.ok(f.seen.sql.slice(before).some(sql=>/oauth_tokens/.test(sql)),'remote admission reached');
   const rpc=await response.json();return rpc.result||{isError:true,content:[{type:'text',text:JSON.stringify(rpc.error)}]};
  };
 }
 const tool=async(name,args)=>{
  const localNames={remember:'brain_remember',conversations:'brain_conversations',save_conversation:'brain_save_conversation',ask:'brain_think'};
  const result=await invoke('tools/call',{name:surface==='local'?(localNames[name]||name):name,arguments:args});
  const text=result.content?.[0]?.text||'';let data;try{data=JSON.parse(text);}catch{data={text};}
  return {...data,...(result.isError?{isError:true}:{})};
 };
 return {...f,invoke,tool,calls:()=>calls};
}

for(const [app,surface] of APPS){
 test(`${app}: granted transport saves and recalls ON, suppresses automatic guidance OFF, and keeps corrections beside originals`,async t=>{
  const f=await client(t,app,surface,true);
  const setPolicy=async enabled=>{
   const response=await f.post(CONVERSATION_POLICY_PATH,{conversation_summaries_enabled:enabled},{'X-Admin-Key':f.env.ADMIN_KEY});assert.equal(response.status,200);
  };
  const off=await f.invoke('initialize');
  assert.doesNotMatch(off.instructions,/offer once near the end|save_conversation/);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM conversation_summaries').n,0,'OFF initialization creates no summary');
  await setPolicy(true);
  const on=await f.invoke('initialize');assert.match(on.instructions,/When prior chat context.*without asking.*first substantive exchange/);
  const saved=await f.tool('save_conversation',summary);assert.equal(saved.saved,true);
  const recall=await f.tool('conversations',{mode:'read',id:saved.id});assert.equal(recall.results[0].summary.title,summary.title);
  await setPolicy(false);
  assert.doesNotMatch((await f.invoke('initialize')).instructions,/offer once near the end|save_conversation/);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM conversation_summaries').n,1,'OFF discovery neither creates nor deletes summaries');
  const corrected=await f.tool('remember',correction);assert.equal(corrected.saved,true);
  const money=await f.tool('brain_money_query',{sql:"SELECT amount_minor FROM fin_transactions WHERE account_slug='reserve'"});
  assert.equal(money.rows[0].amount_minor,12000);assert.ok(money.owner_corrections.some(row=>row.doc_uid===corrected.doc_uid&&row.corrected_value==='$125'));
  assert.ok(money.confidence.percent<90,'unreconciled statement lowers the internal assessment');
  const answer=await f.tool('ask',surface==='local'?{q:'Show the document titled Reserve balance'}:{question:'Show the document titled Reserve balance'});
  const text=answer.answer||answer.text;
  assert.match(text,/120/);assert.match(text,/125/);
  for(const part of ['Coverage:','Missing or counted twice:','Estimates:','How to check:'])assert.ok(text.includes(part),part);
  assert.doesNotMatch(text,/Confidence:\s*(?:High|Medium|Low)|Confidence:.*\d+%/);
  assert.equal(f.first("SELECT amount_minor FROM fin_transactions WHERE txn_uid='reserve-posting'").amount_minor,12000);
 });
 test(`${app}: no save permission reaches admission and writes no correction or summary`,async t=>{
  const f=await client(t,app,surface,false),before=f.first('SELECT COUNT(*) AS n FROM documents').n;
  const enabled=await f.post(CONVERSATION_POLICY_PATH,{conversation_summaries_enabled:true},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(enabled.status,200);
  assert.equal((await f.tool('conversations',{mode:'recent'})).policy.save_status,'Read only');
  assert.doesNotMatch((await f.invoke('initialize')).instructions,/save_conversation/);
  const calls=f.calls();
  for(const [name,input] of [['remember',correction],['save_conversation',summary]]){
   const denied=await f.tool(name,input);assert.notEqual(denied.saved,true);
  }
  assert.equal(f.calls()-calls,2,'both real tool admissions reached');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM documents').n,before);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM conversation_summaries').n,0);
 });
}
