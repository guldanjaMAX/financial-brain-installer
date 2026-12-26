import test from 'node:test';
import assert from 'node:assert/strict';
import {read,csv} from './helpers/gmail-attachment-fixtures.mjs';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {credentialRefusalOf} from '../brain.mjs';
import {sanitizeEnvelope,scan} from '../worker/src/lib/secret-scan.js';
import {createHash} from 'node:crypto';
const ref=createHash('sha256').update('public object').digest('base64url');
const url='https://catalog.invalid/items?key='+ref;
const body='Ordinary synthetic order. Invoice total USD 38.42. ';
const marker=['sk','proj','A7'.repeat(20)].join('-');
test('omit a bare key reference from mail text without allowing its value into storage',async()=>{
 const message=await read([csv],{body:body+url});
 assert.ok(scan(url).shouldRefuse);
 assert.ok(message.envelope.content.includes('38.42'));
 assert.equal(message.attachments[0].status,'extracted');
 const safe=sanitizeEnvelope(message.envelope);
 assert.ok(!credentialRefusalOf(safe));
 assert.ok(!JSON.stringify(safe).includes(ref));
 assert.ok(safe.content.includes(url.split('?')[0]+'?key=[REDACTED]'));
 assert.equal(safe.text_reliable,false);
});
test('no exception for other credentials, non-mail records, raw parameters or mixed credentials',async()=>{
 for(const value of [url+' '+marker,url+'&password='+ref,url.replace(ref,marker),'?key='+ref]){
  const result=await read([],{body:body+value});
  assert.ok(result.envelope.content.includes('38.42'));
  assert.ok(credentialRefusalOf(sanitizeEnvelope(result.envelope)));
 }
 // The raw gate still refuses each URL. Only a clean masked copy can pass.
 for(const value of [url+'&token='+ref,url+'&pwd='+ref,url.replace('key=','secret='),
   url.replace('key=','token='),url.replace('key=','api_key='),'https://host.invalid/login?key='+ref]){
  const raw={source_type:'gmail',content:body+value};
  assert.deepEqual(credentialRefusalOf(raw).labels,['url_query_secret']);
  const result=await read([],{body:body+value});
  const safe=sanitizeEnvelope(result.envelope);
  assert.ok(safe.content.includes('38.42'));
  assert.equal(credentialRefusalOf(safe),null);
  assert.ok(safe.content.includes(value.split('?')[0]));
  privateValues(safe);
 }
 const other=sanitizeEnvelope({source_type:'manual',content:body+url});
 assert.ok(credentialRefusalOf(other));
});
test('the actual mailbox sends the amount but neither public lookup key nor a neighboring private message',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
 await fixture(async f=>{
   f.ids=['lookup','private'];
   f.customEnvelope=id=>read([],{id,body:body+url+(id==='private'?' '+marker:'')});
   const run=await f.once();
   assert.ok(!run.error);
   assert.equal(f.reads.length,2);
   assert.equal(run.receipt.docs_refused,1);
   assert.ok(f.remoteParts.get('lookup')?.content.includes('38.42'));
   assert.ok(!f.remoteParts.has('private'));
   for(const value of [marker,ref])assert.ok(!JSON.stringify([run.output,run.state,run.receipt,...f.remoteParts.values()]).includes(value));
 });
});

import {readMessage} from '../worker/src/lib/cloud-gmail-reader.js';
test('the scheduled reader removes the lookup link before deriving its message hash',async()=>{
 let calls=0;
 const run=await readMessage('m1',{sourceName:'gmail',accessToken:'fixture',transport:async()=>{
  calls++;
  return Response.json({id:'m1',labelIds:['INBOX'],internalDate:'1767225600000',payload:{mimeType:'text/plain',
   body:{data:Buffer.from(body+url).toString('base64url')}}});
 }});
 assert.equal(calls,1);
 assert.equal(run.outcome,'ok');
 assert.ok(!JSON.stringify(run.envelope).includes(ref));
 assert.ok(run.envelope.content.includes('38.42'));
 assert.equal(run.envelope.text_reliable,false);
 assert.equal(run.envelope.content_hash,createHash('sha256').update(run.envelope.content).digest('hex'));
});

import {scanEnvelope,hasSensitiveTransportIdentity} from '../worker/src/lib/secret-scan.js';
import {filterThinkCandidates} from '../worker/src/lib/think-candidate-policy.js';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
const site = 'https://invoices.invalid/signed/42';
const link = site + '?token=' + ref;
const second = createHash('sha256').update('other reference').digest('base64url');
const message = {source_type:'gmail',source_id:'letter',title:'Invoice '+link,
  content:body+link+'&subtotal=38.42&key='+second,occurred_at:'2026-11-30T12:00:00.000Z',
  metadata:{sender:'reports@example.invalid',snippet:link,fields:[{[link]:link,[site+'?token='+second]:link}]}};
const privateValues = (record, values=[ref,second]) => {
  const rendered=JSON.stringify(record);
  for(const value of values) assert.ok(!rendered.includes(value),'private material survived');
};
test('all mail fields and keys are clean before the CLI splits or sends a message',()=>{
  assert.deepEqual(scanEnvelope(message).labels,['url_query_secret']);
  const safe=sanitizeEnvelope(message);
  assert.equal(scanEnvelope(safe).verdict,'clean');
  assert.equal(credentialRefusalOf(safe),null);
  assert.equal(safe.occurred_at,message.occurred_at);
  assert.equal(safe.metadata.sender,message.metadata.sender);
  assert.equal(safe.source_id,message.source_id);
  assert.equal(Object.keys(safe.metadata.fields[0]).length,2);
  assert.ok(safe.title.includes(site) && safe.content.includes(body) && safe.content.includes('&subtotal=38.42'));
  privateValues(safe);
  assert.deepEqual(sanitizeEnvelope(safe),safe);
  assert.equal(scanEnvelope(message).shouldRefuse,true);
  const rows=filterThinkCandidates([{source:'gmail',snippet:link},{source:'gmail',snippet:safe.metadata.snippet}]);
  assert.equal(rows.withheld.examined_count,2);
  assert.deepEqual(rows.rows,[{source:'gmail',snippet:safe.metadata.snippet}]);
  assert.equal(hasSensitiveTransportIdentity({...message,source_id:link}),true);
  assert.ok(credentialRefusalOf({...safe,source_id:link}));
});
test('mixed mail refuses even when the second label is suspected or overlaps the URL',()=>{
  const jwt=['eyJ'+ref,second,ref].join('.');
  for (const extra of ['Password: Qv9'+ref,'Your sign-in code is '+[48,19,52].join(''),marker,jwt,ref.slice(0,40),
      site+'?token='+marker,site+'?token='+jwt,'Bearer '+ref]) {
    const raw={...message,metadata:{other:extra}};
    assert.ok(scanEnvelope(raw).labels.length>=2);
    const prepared=sanitizeEnvelope(raw);
    assert.ok(credentialRefusalOf(prepared));
    assert.ok(credentialRefusalOf(prepared,false),'a private link cannot bypass the mail gate');
  }
  for (const source_type of ['calendar','meeting','manual','drive']) {
    const raw={source_type,content:link};
    assert.deepEqual(scanEnvelope(raw).labels,['url_query_secret']);
    assert.ok(credentialRefusalOf(sanitizeEnvelope(raw)));
  }
});
test('first load and incremental delivery count a masked email once and refuse mixed mail',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
  for(const first of [true,false]) await fixture(async f=>{
    if(first){const s=f.state();delete s.history_id;f.setState(s);}
    f.ids=['kept','held'];
    f.customEnvelope=id=>({version:'r',envelope:{...message,source_id:id,content:message.content+(id==='held'?' '+marker:'')}});
    const run=await f.once();
    assert.ifError(run.error);
    assert.equal(f.reads.length,2);
    assert.equal(run.receipt.docs_refused,1);
    assert.deepEqual([...f.remoteParts.keys()],['kept']);
    assert.ok(f.remoteParts.get('kept').content.includes(site));
    assert.ok(run.state.gmail_refusals['gmail:held']);
    assert.ok(!run.state.gmail_refusals['gmail:kept']);
    privateValues([run.output,run.state,run.receipt,...f.remoteParts.values()],[ref,second,marker]);
  });
});
test('Worker single and batch ingest protect older clients including a disabled general gate',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
  for(const setting of ['on','off']){
    const f=await createProductFixture({env:{CREDENTIAL_SCANNER:setting}});
    t.after(f.close);
    const post=(suffix,doc)=>f.post('/api/admin/brain/ingest'+suffix,doc,{'X-Admin-Key':f.env.ADMIN_KEY});
    const mixed={...message,source_id:'mixed',metadata:{value:marker}};
    const accept=await post('',message);
    assert.equal(accept.status,200);
    const deny=await post('',mixed);
    assert.equal(deny.status,422);
    assert.ok((await deny.json()).labels.includes('openai_api_key'));
    const res=await post('/batch',{docs:[{...message,source_id:'batch',content:'Second invoice '+message.content},mixed,{...message,source_id:link}]});
    assert.equal(res.status,200);
    const results=await res.json();
    assert.equal(results.created,1);
    assert.equal(results.refused,2);
    assert.equal(results.results[2].source_id,null);
    const saved=f.rows("SELECT * FROM documents WHERE source='gmail'");
    assert.equal(saved.length,2);
    const chunks=f.rows("SELECT * FROM chunks");
    assert.ok(chunks.length>=2 && JSON.stringify(chunks).includes(site));
    privateValues([saved,chunks,results],[ref,second,marker]);
  }
});

const encoded = text=>Array.from(Buffer.from(text),x=>'%'+x.toString(16).padStart(2,'0')).join('');
for (const [kind,target] of Object.entries({
  html:site+'?page=1&amp;key='+ref,
  fragment:site+'#token='+ref,
  encoded:site+'?%74oken='+encoded(ref),
  nested:site+'?url='+encodeURIComponent('https://nested.invalid/read?token='+ref),
  twice:site+'?to='+encodeURIComponent(encodeURIComponent('https://nested.invalid/read?token='+ref)),
  wrapped:site+'?key='+ref.slice(0,9)+'\r\n'+ref.slice(9),
  folded:site+'?token='+ref.slice(0,26)+'\n  '+ref.slice(26),
  quoted:site+'?token=3D'+ref.slice(0,21)+'=\r\n'+ref.slice(21),
  repeated:link+'&amp;key='+second+'#token='+ref,
  extended:link+'+/=%26'+second,
  letters:'https://例.invalid/請求?ToKeN='+ref.slice(0,8)+'é\u200b'+ref.slice(8),
  long:site+'?token='+ref+'q'.repeat(180000)+second,
}))test('query value is entirely absent after '+kind+' rendering',()=>{
  const raw={source_type:'gmail',content:'保留 38.42 '+target+' Keep this sentence.'};
  const safe=sanitizeEnvelope(raw);
  assert.ok(safe.content.startsWith('保留 38.42 '+target.split('?')[0].split('#')[0]));
  assert.ok(safe.content.endsWith(' Keep this sentence.'));
  privateValues(safe,[ref.slice(0,8),ref.slice(-9),second,encoded(ref).slice(-18)]);
  assert.equal(scanEnvelope(safe).verdict,'clean');
  assert.deepEqual(sanitizeEnvelope(safe),safe);
  // Already saved mail keeps the previous screening rules. Only a plain link value
  // of sixteen characters or more kept it back there, and still does.
  const old=filterThinkCandidates([{source:'gmail',snippet:raw.content}]);
  const usable=['html','fragment','encoded','nested','twice','wrapped','letters'].includes(kind);
  assert.equal(old.rows.length,usable?1:0);
  assert.equal(old.withheld?.examined_count,usable?undefined:1);
});
const savedLinks={
  sheet:'https://docs.example.invalid/ccc?key=0AqXy12&usp=sharing',
  'short token':'https://sign.example.invalid/v?token=ab12cd34',
  anchor:'https://help.example.invalid/pos#key=returns',
  'meeting password':'https://meet.example.invalid/j/812?pwd=482913',
  'invoice key':'https://billing.example.invalid/inv?id=9&amp;key=4412',
  redirect:'https://click.example.invalid/r?u='+encodeURIComponent('https://x.invalid/inv?token='+ref),
};
test('a saved record with an ordinary link stays usable from every source',()=>{
  for(const source of ['gmail','drive','calendar','imessage','granola','outlook','upload'])for(const [kind,target] of Object.entries(savedLinks)){
    const row={doc_uid:source+':1',source,source_id:'1',title:'Lease',snippet:'Rent is $2,450 a month. '+target,
      metadata:source==='gmail'?{extracted_as:'gmail'}:{}};
    const result=filterThinkCandidates([row],{question:'what is the rent'});
    assert.equal(result.withheld,undefined,source+' '+kind);
    assert.equal(result.rows.length,1);
  }
});
test('a saved record with a real secret, a code or a private payment page stays withheld',()=>{
  const secrets=[marker,'https://x.invalid/v?token='+marker,'https://x.invalid/v?token='+ref,url,
    'https://x.invalid/v?pwd='+['eyJ'+'a1'.repeat(12),'B2'.repeat(12),'c3'.repeat(12)].join('.'),
    Object.assign(new URL("postgres://db.invalid/x"), { username: "user", password: ref.slice(0,18) }).href,'https://billing.stripe.com/p/session/'+'a1'.repeat(24)];
  for(const source of ['gmail','drive','imessage','granola'])for(const secret of secrets)for(const link of ['',' '+savedLinks.sheet]){
    const row={doc_uid:source+':1',source,source_id:'1',title:'Lease',snippet:'Rent is $2,450 a month. '+secret+link};
    const result=filterThinkCandidates([row],{question:'what is the rent'});
    assert.equal(result.rows.length,0,source+' '+secret.slice(0,30));
    assert.deepEqual(result.withheld.reasons,['credential']);
  }
  const code={source:'gmail',snippet:'Your verification code is 482913. '+savedLinks.sheet};
  assert.equal(filterThinkCandidates([code]).rows.length,0);
  assert.equal(filterThinkCandidates([{source:'drive',snippet:'x',ref_key:'https://billing.stripe.com/p/session/'+'a1'.repeat(24)}]).rows.length,0);
});
test('fetch and search return a saved lease and a saved invoice with such a link',async t=>{
  const f=await createProductFixture({env:{BRAIN_TIMEZONE:'America/Phoenix'}});
  t.after(f.close);
  const token='fixture-phone-connection-token-000000000001';
  f.raw("INSERT INTO oauth_tokens (token_hash, client_id, scope, session_generation, created_at, expires_at) VALUES (?, 'x','librarian',1,?,?)",
    createHash('sha256').update(token).digest('hex'),Date.now()-1e6,Date.now()+1e7);
  const saved=[['drive','lease','Harbor Street lease','Harbor Street rent is $2,450 a month. '+savedLinks.sheet,true],
    ['gmail','invoice','Desert Roofing invoice','Desert Roofing invoice 4412 is $1,240.00. '+savedLinks['invoice key'],true],
    ['drive','keys','Harbor Street keys','Harbor Street '+marker,false]];
  for(const [source,id,title,content] of saved){
    const uid=source+':'+id,at=Date.now()-5*864e5;
    f.raw('INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,document_date,date_source,date_reliable,content_hash,meta) VALUES(?,?,?,?,?,?,?,1,?,?)',
      uid,source,id,title,at,at,source==='gmail'?'gmail_internal':'drive_modified',createHash('sha256').update(content).digest('hex'),
      JSON.stringify(source==='gmail'?{extracted_as:'gmail'}:{}));
    f.raw('INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,title,source,vector_id) VALUES(?,?,0,?,?,?,?)',uid+'#0',uid,content,title,source,'v-'+id);
  }
  const call=async(name,args)=>{
    const response=await f.post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{Authorization:'Bearer '+token});
    return (await response.json()).result.content[0].text;
  };
  for(const [source,id,title,content,usable] of saved){
    const page=JSON.parse(await call('fetch',{id:source+':'+id}));
    assert.equal(page.title,usable?title:'Screened record');
    assert.equal(page.text.includes(content),usable);
  }
  const found=await call('search',{query:'Harbor Street lease rent'});
  assert.ok(found.includes('$2,450'));
  assert.ok(!found.includes(marker));
});
test('encoded or wrapped provider values do not become URL exceptions',()=>{
  for(const token of [encoded(marker),marker.slice(0,13)+'=\r\n'+marker.slice(13)]){
    const raw={source_type:'gmail',content:site+'?token='+token};
    const verdict=scanEnvelope(raw);
    assert.ok(verdict.labels.includes('openai_api_key'));
    assert.ok(credentialRefusalOf(sanitizeEnvelope(raw)));
  }
});

test('numeric evidence and the next words survive while line breaks cannot preserve a token suffix',()=>{
  for(const [fragment,suffix] of [['\n','AlphabeticSuffix'],['\r\n   ','xYz'],['&#45;','nine9Zyz'],['\n','9X']]){
    const raw={source_type:'gmail',content:link+fragment+suffix+'\n38.42 due\n2026-12-10 delivery'};
    const safe=sanitizeEnvelope(raw);
    assert.ok(safe.content.includes(site));
    privateValues(safe,[ref,suffix]);
    assert.ok(safe.content.includes('\n38.42 due\n2026-12-10 delivery'));
  }
});
test('a hard wrap directly after the assignment and quoted-printable boundaries keep no suffix',()=>{
  for (const key of ['?token=\n','?to=\r\nken=3D','?token=3D','?to%6Ben=']){
    const safe=sanitizeEnvelope({source_type:'gmail',content:site+key+ref});
    assert.ok(safe.content.startsWith(site));
    privateValues(safe);
    assert.equal(scanEnvelope(safe).verdict,'clean');
  }
});
test('a multi-megabyte message keeps both ends and is clean before splitting',{timeout:10000},()=>{
  const raw={source_type:'gmail',content:body+'item '.repeat(419431)+link+' Due 38.42.'};
  const safe=sanitizeEnvelope(raw);
  assert.ok(safe.content.startsWith(body) && safe.content.endsWith(' Due 38.42.'));
  assert.ok(safe.content.length>2*1024*1024);
  privateValues(safe);
  assert.equal(scanEnvelope(safe).shouldFlag,false);
});

test('many forty-character URL segments do not rescan a multi-megabyte suffix',{timeout:10000},()=>{
  const run='a'.repeat(40)+'.';
  const safe=sanitizeEnvelope({source_type:'gmail',content:site+'?key='+run.repeat(51200)});
  assert.ok(safe.content.startsWith(site) && safe.content.length<100);
  assert.equal(scanEnvelope(safe).verdict,'clean');
  // The mixed-case and digit lookaheads historically cover the whole
  // remaining non-space run, even when the evidence follows a period.
  const lower='abcdefghijklmnopqrst'.repeat(2);
  for (const [suffix, count] of [['.X4',1],['.X 4',0],['.4 X',0],['.X4.'+lower,1]]){
    const hits=scan(lower+suffix).findings.filter(hit=>hit.label==='possible_bare_token_40');
    assert.equal(hits.length,count);
  }
});

import {extractEmailAttachments} from '../worker/src/lib/email-attachments.js';
import {toEnvelope} from '../connectors/gmail.mjs';
const headers = [{name:'Subject',value:'Order '+link},{name:'From',value:'sender@example.invalid'}];
function mailPayload(text, type='text/html'){
  return {id:'m1',labelIds:['INBOX'],internalDate:'1767225600000',
    payload:{mimeType:type,headers,body:{data:Buffer.from(text).toString('base64url')}}};
}
test('cloud and laptop readers mask the subject, HTML, headers and metadata before hashing',async()=>{
  const text='<p>'+body+site+'?order=42&amp;token='+second+'</p>';
  let calls=0;
  const fetchImpl=async()=>{calls++;return Response.json(mailPayload(text));};
  const cloud=await readMessage('m1',{sourceName:'inbox',accessToken:'fixture',transport:fetchImpl});
  const local=await toEnvelope(async()=>'fixture','m1',{sourceName:'inbox',trustedEligible:true,attachmentBudget:{defer:true}},{fetchImpl});
  assert.equal(calls,2);
  for(const {envelope} of [cloud,local]){
    assert.ok(envelope.title.includes(site));
    assert.ok(envelope.content.includes('38.42') && envelope.content.includes('sender@example.invalid'));
    assert.ok(envelope.content.includes(site+'?order=42'));
    assert.equal(envelope.occurred_at,'2026-01-01T00:00:00.000Z');
    privateValues(envelope);
    assert.equal(scanEnvelope(envelope).verdict,'clean');
  }
  assert.equal(cloud.envelope.content_hash,createHash('sha256').update(cloud.envelope.content).digest('hex'));
});
test('raw MIME quoted-printable input and a long title lose even a truncated prefix',async()=>{
  const subject='Invoice '.repeat(19)+link;
  const raw=Buffer.from(['Subject: '+subject,'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable','',body+site+'?token=3D'+second.slice(0,9)+'=',second.slice(9),''].join('\r\n'));
  let calls=0;
  const result=await toEnvelope(async()=>'fixture','m1',{sourceName:'gmail',trustedEligible:true},{
    fetchImpl:async()=>{calls++;return Response.json({id:'m1',labelIds:['INBOX'],raw:raw.toString('base64url')});}});
  assert.equal(calls,1);
  assert.ok(result.envelope.content.includes(site) && result.envelope.content.includes('38.42'));
  privateValues(result,[ref.slice(0,5),second.slice(-10)]);
});
test('a lookup link cannot hide another finding anywhere in the original message',async()=>{
  const mixed=body+url+' '+ref.slice(0,40);
  const local=await read([],{body:mixed});
  const cloud=await readMessage('m1',{sourceName:'gmail',accessToken:'fixture',transport:async()=>{
    const data=mailPayload(mixed,'text/plain');data.payload.headers=[];return Response.json(data);
  }});
  for(const {envelope} of [local,cloud]){
    const checked=scanEnvelope(sanitizeEnvelope(envelope));
    assert.ok(checked.labels.includes('possible_bare_token_40'));
    assert.equal(checked.shouldRefuse,true);
  }
});
test('a masked attachment remains readable and its citations point to the same figures',async()=>{
  const text=body+link+'\nSheet two USD 91.27';
  let parses=0;
  const files=await extractEmailAttachments([text,text+' '+marker].map((v,i)=>({
    filename:'report.txt',mimeType:'text/plain',mimePartPath:'1.'+(i+1),content:Buffer.from(v),
  })),{sourceName:'inbox',messageId:'m1',sender:'sender@example.invalid'},{
    reader:bytes=>{parses++;const value=Buffer.from(bytes).toString();return {text:value,
      locations:[{label:'second',start:value.indexOf('Sheet'),end:value.length}]};}
  });
  assert.equal(parses,2);
  assert.deepEqual(files.map(file=>file.status),['extracted','credential_withheld']);
  const kept=files[0].envelope;
  const {start,end}=kept.metadata.attachment.locations[0];
  assert.equal(kept.content.slice(start,end),'Sheet two USD 91.27');
  assert.ok(kept.content.includes('38.42') && kept.content.includes(site));
  privateValues(files,[ref,marker]);
});

function oldRefusals(f,ids,source='gmail'){
  const state=f.state();
  state.gmail_refusals={};
  for (const id of ids){
    const key=source+':'+id;
    state.skipped[key]='Gmail credential safety check refused this message';
    state.gmail_refusals[key]={version:1,reason_code:'credential_detected',policy_fingerprint:state.gmail_policy_fingerprint};
  }
  f.setState(state);
  return state.gmail_policy_fingerprint;
}
test('a bounded pass behind new mail retries each old refusal once without rereading saved mail',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
  await fixture(async f=>{
    f.ids=['prior'];
    assert.ifError((await f.once()).error);
    const old=Array.from({length:53},(_,i)=>'old'+i);
    const policy=oldRefusals(f,old,'inbox');
    f.ids=['arrival'];
    f.customEnvelope=id=>({version:'r',envelope:{source_type:'inbox',source_id:id,
      metadata:{extracted_as:'gmail'},content:body+link+(id==='old1'?' '+marker:'')}});
    const first=await f.once();
    assert.ifError(first.error);
    assert.deepEqual(f.reads.slice(0,2),['prior','arrival']);
    assert.ok(f.reads.length>2 && f.reads.length<=27);
    assert.equal(first.receipt.docs_refused,1);
    assert.equal(first.receipt.docs_failed,0);
    assert.equal(first.receipt.docs_added,f.reads.length-2);
    assert.equal(first.state.gmail_policy_fingerprint,policy);
    assert.equal(first.state.gmail_refusals['inbox:old1'].version,2);
    assert.ok(!f.remoteParts.has('old1'));
    f.ids=[];
    for(let i=0;i<3;i++)assert.ifError((await f.once()).error);
    assert.deepEqual(f.reads,['prior','arrival',...old]);
    assert.equal(f.remoteParts.size,54);
    assert.deepEqual(Object.keys(f.state().gmail_refusals),['inbox:old1']);
    assert.ok(!f.fullLists && !f.listPages);
    privateValues([f.state(),f.receipts,...f.remoteParts.values()],[ref,marker]);
  },'inbox');
});
test('old holds respect history pages, current policy, owner removals and deletion',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
  await fixture(async f=>{
    oldRefusals(f,['gone','removed','excluded','eligible']);
    f.history=()=>({ids:['new'],deletedIds:['gone'],removal_causes:{gone:'explicit_deletion'},hasMore:true,historyId:'next'});
    f.options={listOwnerRemovedFamilies:async()=>new Set(['gmail:removed'])};
    f.policy=id=>id==='excluded'?{allowed:false,policy_skip:true,skip:{reason:'outside selection'}}:{allowed:true};
    assert.ifError((await f.once()).error);
    assert.deepEqual(f.reads,['new']);
    f.history=()=>({ids:[],deletedIds:[],hasMore:false,historyId:'end'});
    f.content=()=>body+link;
    assert.ifError((await f.once()).error);
    assert.ifError((await f.once()).error);
    assert.equal(f.historyReads,3);
    assert.deepEqual(f.reads,['new','eligible']);
    assert.equal(f.policyReads.filter(id=>id==='excluded').length,1);
    assert.equal(f.forgotten,0);
    assert.ok(!f.remoteParts.has('removed') && !f.remoteParts.has('gone'));
  });
});

test('a failed write on an old hold keeps its retry until complete acceptance',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-02T12:00:00Z')});
  await fixture(async f=>{
    f.ids=[];
    oldRefusals(f,['again']);
    f.content=()=>body+link;
    const respond=f.respond;
    f.respond=docs=>Response.json({results:docs.map(doc=>({source_id:doc.source_id,status:'failed',error:'fixture write failure'}))});
    const first=await f.once();
    assert.deepEqual(f.calls.flat(),['again']);
    assert.ok(first.state.gmail_retry?.['gmail:again']);
    assert.equal(first.receipt.docs_failed,1);
    assert.equal(first.receipt.docs_refused,0);
    f.respond=respond;
    assert.ifError((await f.once()).error);
    assert.deepEqual(f.reads,['again','again']);
    assert.ok(f.remoteParts.has('again'));
    assert.ok(!f.state().gmail_refusals?.['gmail:again'] && !f.state().gmail_retry?.['gmail:again']);
    privateValues([f.state(),...f.remoteParts.values(),f.receipts]);
  });
});

test('forwarded quoted-printable and scheme-relative links have no exposed value',()=>{
  for(const target of [
    site+'=3Ftoken=3D'+ref,site+'?q=42=26ke=79=3D'+ref,
    '//invoices.invalid/signed/42?key='+ref,'www.invoices.invalid/signed/42?token='+ref,
    site+'?token='+ref+'\r\nxyz',site+'?key='+ref+'\rWXYZ',site+'?key='+ref+'\n123',
    site+'?token='+ref+'\nΔοκιμή',
  ]){
    const raw={source_type:'gmail',content:body+target+'\nAmount USD 41.25'};
    const safe=sanitizeEnvelope(raw);
    assert.match(safe.content,/signed\/42/);
    assert.equal(safe.content.split('[REDACTED]').at(-1),'\nAmount USD 41.25');
    assert.equal(scanEnvelope(safe).shouldFlag,false);
    privateValues(safe,[ref]);
  }
});
test('a QP-encoded second finding blocks the complete original',()=>{
  const quoted=[...marker].map(x=>'='+x.charCodeAt(0).toString(16).toUpperCase()).join('');
  const raw={source_type:'gmail',content:body+site+'=3Ftoken=3D'+quoted};
  const result=scanEnvelope(raw);
  assert.ok(result.labels.includes('openai_api_key'));
  assert.ok(credentialRefusalOf(sanitizeEnvelope(raw)));
});
test('normal message lines beside a masked link survive',()=>{
  const end='\nInvoice\n2026-11-30\nTotal USD 38.42\nThanks';
  const safe=sanitizeEnvelope({source_type:'gmail',content:link+end});
  assert.ok(safe.content.endsWith(end));
  privateValues(safe,[ref]);
});

test('short hard-wrapped values end before following text on the same line',()=>{
  for(const [prefix,tail] of [['sD87gk','lowercase'],['Tw42Aaa3','UPPERCASE'],['gH64re','βέλος'],
      ['Az09'.repeat(6),'abc'],['Az09'.repeat(6),'\tending'],['Az09'.repeat(6),'m'.repeat(100)]]){
    const target=site+'?token='+prefix+'\r\n'+tail;
    const safe=sanitizeEnvelope({source_type:'gmail',content:body+target+' Thank you.'});
    assert.equal(safe.content,body+site+'?token=[REDACTED] Thank you.');
    assert.equal(scanEnvelope(safe).verdict,'clean');
    assert.deepEqual(sanitizeEnvelope(safe),safe);
  }
});
test('masking keeps financial labels, amounts and sentences after a link',()=>{
  for(const line of ['amount USD 38.42','USD 38.42','$38.42USD','EUR38.42','2026-12-10','Total due in December','Invoice 456','Payment received.']){
    const safe=sanitizeEnvelope({source_type:'gmail',content:link+'\n'+line});
    privateValues(safe,[ref]);
    assert.ok(safe.content.endsWith('\n'+line));
  }
});

test('a legacy refusal with an unread flag has one owner after new mail settles', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-22T12:00:00Z')});
  await fixture(async f => {
    f.ids = ['arrival'];
    oldRefusals(f, ['safe', 'mixed', 'removed', 'current']);
    const state = f.state();
    state.gmail_refusals['gmail:current'].version = 2;
    state.gmail_unreadable = { 'gmail:safe': true, 'gmail:mixed': true, 'gmail:removed': true,
      'gmail:current': 'message_private', 'gmail:ordinary': true };
    f.setState(state);
    const checked = [];
    f.options = { listOwnerRemovedFamilies: async ({uids}) => {
      checked.push(...uids);
      return new Set(['gmail:removed']);
    }};
    f.content = id => body + link + (id === 'mixed' ? ' ' + marker : '');
    const run = await f.once();
    assert.ifError(run.error);
    assert.equal(f.historyReads, 1);
    assert.ok(f.calls.flat().includes('arrival'));
    assert.deepEqual(f.reads, ['arrival', 'safe', 'mixed', 'ordinary']);
    assert.ok(checked.includes('gmail:removed'));
    assert.equal(run.receipt.docs_refused, 1);
    assert.equal(run.state.gmail_refusals['gmail:mixed'].version, 2);
    assert.deepEqual(run.state.gmail_unreadable, { 'gmail:current': 'message_private' });
    assert.equal(run.receipt.gmail_set_aside.message_private, 1);
    assert.ok(f.remoteParts.get('safe').content.includes('[REDACTED]'));
    assert.deepEqual([...f.remoteParts.keys()].sort(), ['arrival', 'ordinary', 'safe']);
    f.ids = [];
    assert.ifError((await f.once()).error);
    assert.equal(f.historyReads, 2);
    assert.equal(f.reads.length, 4);
    privateValues([f.state(), f.receipts, ...f.remoteParts.values()], [ref, marker]);
  });
});

test('a legacy overlap cannot preempt a saved retry, removal, or unfinished write', async () => {
  const {olderGmailRefusals} = await import('../operations/gmail-refusal.mjs');
  const {oldGmailReads} = await import('../operations/gmail-read-reasons.mjs');
  const fields = ['gmail_retry', 'gmail_retry_attempts', 'gmail_retry_review', 'gmail_entry_failures',
    'gmail_part_progress', 'gmail_owner_removals', 'removed', 'ingest_pending_families', 'gmail_attachment_prefix'];
  const state = { gmail_unreadable: {}, gmail_refusals: {}, gmail_attachment_messages: { 'gmail:file': {pending:true} } };
  for (const field of fields) state[field] = { ['gmail:' + field]: true };
  for (const id of [...fields, 'file', 'eligible']) {
    state.gmail_unreadable['gmail:' + id] = true;
    state.gmail_refusals['gmail:' + id] = { version:1, reason_code:'credential_detected', policy_fingerprint:'current' };
  }
  const plan = olderGmailRefusals(state, 'gmail', 'current', {ids:[],deletedIds:[]}, [], 25);
  assert.deepEqual(plan, ['eligible']);
  assert.deepEqual(oldGmailReads(state, 'gmail', new Set(plan)), []);
});
