import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createProductFixture,seedOwnedEntity} from './product-contract-fixture.mjs';
import {sourceModuleHarness} from '../../test/helpers/source-module-harness.mjs';
import {CONVERSATION_POLICY_PATH} from '../src/lib/conversation-memory-contract.js';
import {handleMcp} from '../src/lib/mcp-endpoint.js';
import {boundMoneyQueryReply} from '../src/lib/money-query-contract.js';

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

const income=(from,to)=>({sql:`SELECT SUM(income_minor) AS cents FROM txn WHERE currency='USD' AND posted_on BETWEEN '${from}' AND '${to}'`,period_from:from,period_to:to});
const MARCH=income('2026-03-01','2026-03-31'),OCTOBER=income('2026-10-01','2026-10-31');
const noted=(title,body,extra={})=>({title,body,confidence:'verified',verification:'The owner said this in the conversation.',...extra});
const latestNote=f=>f.first("SELECT doc_uid FROM documents WHERE source='owner-notes' ORDER BY rowid DESC LIMIT 1").doc_uid;
const notesIn=reply=>(reply.owner_money_notes||[]).map(n=>n.doc_uid);
function lenderWire(f){
 f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,provenance,basis_state,recorded_at) VALUES ('lender-wire','reserve','2026-03-17',1500000,'inflow','USD','DEPOSIT WIRE IN SAMPLE LENDER','owner_stated','confirmed','2026-03-18T00:00:00Z')`);
}
for(const surface of ['local','remote'])test(`${surface}: a saved note about a deposit travels with that month's total until a later note replaces it`,async t=>{
 const f=await client(t,'Synthetic app',surface,true);lenderWire(f);
 const before=await f.tool('brain_money_query',MARCH);
 assert.equal(before.rows[0].cents,1500000);assert.equal(before.owner_money_notes,undefined);assert.equal(before.owner_money_notes_notice,undefined);
 await f.tool('remember',noted('March 2026 deposit was a loan','The $15,000.00 wire on 2026-03-17 was a loan from a relative. It is not income.'));
 const loan=latestNote(f);
 // Another month's note, and a note that names the month but no money, stay out.
 await f.tool('remember',noted('October 2026 deposit is refundable','As of 2026-10-06 the event deposit has to be given back.'));
 const refundable=latestNote(f);
 await f.tool('remember',noted('Landlord travel','The landlord was out of town in March 2026.'));
 const march=await f.tool('brain_money_query',MARCH);
 assert.equal(march.rows[0].cents,1500000,'a note never changes a figure');
 assert.deepEqual(notesIn(march),[loan]);
 const [note]=march.owner_money_notes;
 assert.equal(note.note,'The $15,000.00 wire on 2026-03-17 was a loan from a relative. It is not income.');
 assert.equal(note.saved_on,'2026-12-08');assert.equal(note.names_this_period,true);
 assert.match(march.owner_money_notes_notice,/No figure here applies them.*rests on the owner's word, not on bank proof/);
 assert.deepEqual(notesIn(await f.tool('brain_money_query',OCTOBER)),[refundable]);
 assert.deepEqual(notesIn(await f.tool('brain_money_query',{preset:'summary',measure:'received',period_from:'2026-03-01',period_to:'2026-03-31'})),[loan]);
 assert.ok(notesIn(await f.tool('brain_money_overview',{})).includes(loan));
 await f.tool('remember',noted('March 2026 deposit was a gift','The $15,000.00 wire on 2026-03-17 was a gift, not a loan. It is still not income.',{supersedes:loan}));
 const gift=latestNote(f);assert.notEqual(gift,loan);
 assert.deepEqual(notesIn(await f.tool('brain_money_query',MARCH)),[gift],'the replaced note is gone');
});
test('a money total says so when the saved notes could not be read, and keeps its rows',async t=>{
 const f=await client(t,'Synthetic app','local',true);lenderWire(f);
 const prepare=f.env.DB.prepare;let reads=0;
 f.env.DB.prepare=sql=>/substr\(c\.text,1,2000\) AS text/.test(sql)?(reads++,{bind(){return this;},all:async()=>{throw new Error('synthetic note read failure');}}):prepare(sql);
 const reply=await f.tool('brain_money_query',MARCH);
 assert.equal(reads,1);assert.equal(reply.rows[0].cents,1500000);assert.equal(reply.owner_money_notes,undefined);
 assert.match(reply.owner_correction_notice,/saved notes could not be checked/);
});
test('undated notes must say what the money is, a cut note says so, and a long list is counted',async t=>{
 const f=await client(t,'Synthetic app','local',true);lenderWire(f);
 const save=async(title,body)=>{assert.equal((await f.tool('remember',noted(title,body))).written,true);return latestNote(f);};
 const gift=await save('Deposits from the relative','Money from the relative for the patio is a gift to keep.');
 await save('Tenant payment habit','The tenant may pay the rent late when a holiday falls on it.');
 await save('Gift ideas','A plant is a good gift for the landlord at the end of the lease.');
 const october=await f.tool('brain_money_query',OCTOBER);
 assert.deepEqual(notesIn(october),[gift]);assert.doesNotMatch(october.owner_money_notes_notice,/cut short/);
 const history=await save('March 2026 wire history','The owner and the relative talked about this wire many times. '.repeat(6)+'It was paid back in full.');
 const cut=await f.tool('brain_money_query',MARCH);
 assert.equal(cut.owner_money_notes[0].doc_uid,history);assert.doesNotMatch(cut.owner_money_notes[0].note,/paid back in full/);
 assert.match(cut.owner_money_notes_notice,/cut short: open it by its doc_uid/);
 for(let i=1;i<=6;i++)await save(`March 2026 wire part ${i}`,`Part ${i} of the 2026-03-17 wire from the relative was a loan.`);
 const march=await f.tool('brain_money_query',MARCH);
 assert.equal(march.owner_money_notes.length,5);assert.ok(march.owner_money_notes.every(n=>n.names_this_period),'notes about the asked month come first');
 assert.match(march.owner_money_notes_notice,/3 more notes are not shown/);
});
test('a shortened money reply keeps what the owner said about the figures',()=>{
 const owner={owner_corrections:[{figure:'rent',corrected_value:'$4,050'}],owner_correction_notice:'corrected',owner_money_notes:[{title:'loan'}],owner_money_notes_notice:'noted'};
 const long={complete:true,rows:[{cents:1}],row_count:1,evidence:{accounts:[],detail:'x'.repeat(300000)},confidence:{level:'Low',percent:50,reasons:['y'.repeat(300000)],missing:[]},...owner};
 for(const max of [60000,2500]){
  const reply=boundMoneyQueryReply(long,undefined,max);
  assert.equal(reply.byte_limited,true);
  for(const [field,value] of Object.entries(owner))assert.deepEqual(reply[field],value,`${field} at ${max} bytes`);
 }
});
test('a limited connection gets a saved note with the total only when its permission covers the notes',async t=>{
 const f=await client(t,'Synthetic app','local',true);lenderWire(f);
 await f.tool('remember',noted('March 2026 deposit was a loan','The $15,000.00 wire on 2026-03-17 was a loan from a relative. It is not income.'));
 const loan=latestNote(f);
 const ask=async sources=>{
  const request=new Request('https://brain.invalid/mcp',{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'brain_money_query',arguments:MARCH}})});
  const dataBoundary={sources,categories:[null,'lesson'],accounts:[{tenant_id:'primary',account_slug:'reserve'}]};
  const response=await handleMcp(f.env,request,new URL(request.url),{grant:{profile:'librarian',grantId:`synthetic-grant-${sources.length}`,epoch:1,dataBoundary}});
  return JSON.parse((await response.json()).result.content[0].text);
 };
 const allowed=await ask([null,'owner-notes']),limited=await ask([null]);
 assert.equal(allowed.rows[0].cents,1500000);assert.deepEqual(notesIn(allowed),[loan]);
 assert.equal(limited.rows[0].cents,1500000,'the permitted total still arrives');
 assert.equal(limited.owner_money_notes,undefined);assert.doesNotMatch(JSON.stringify(limited),/loan from a relative/);
});
