'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, '../source/setup-exe');
function load(name) { const m = {exports:{}}; new Function('module', fs.readFileSync(path.join(root,name),'utf8'))(m); return m.exports; }
function fixture(continuation) {
  const frames=[], clicks=[], inputs={}, receivers=[]; let card=false, collect=false, now=1;
  const fields=['figurePeriod','coverage','gaps','estimates','sourceCheck'];
  const preview={type:'answer-preview',run:'r',binding:'b',answerReceipt:'a',sourceReceipt:'s',
    ...Object.fromEntries(fields.map(k=>[k,k+' evidence']))};
  const api={SetupTestJourney:fs.existsSync(path.join(root,'setup-test-journey.js'))?load('setup-test-journey.js'):undefined,
    Date:{now:()=>now}, Event:class{}, setInterval(){return 1;},clearInterval(){},
    chrome:{webview:{postMessage(m){frames.push(m);},addEventListener(_,fn){receivers.push(fn);}}},
    document:{addEventListener(){},querySelectorAll(){return [];},querySelector(s){
      if(s==='#screen')return {innerText:fields.map(k=>preview[k]).join('\n')};
      if(s==='form[data-form="choices"]')return collect?{}:null;
      if(s==='button[data-action="matched"]'&&!card)return null;
      const match=s.match(/^button\[data-action="(.+)"\]$/);
      if(match)return {disabled:false,closest(){return null;},click(){clicks.push(match[1]);}};
      return inputs[s]??={type:s.includes('[name=')?'radio':'text',value:'',dispatchEvent(){}};
    }}};
  const driver=load('setup-test-driver.js').start({accountId:'f'.repeat(32),slug:'fixture',continuation},api);
  const emit=m=>receivers.forEach(fn=>fn({data:m}));
  return {api,driver,frames,clicks,inputs,emit,preview,collect(){collect=true;},time(t){now=t;},card(){card=true;
    emit({type:'prompt',key:'answer.check',run:'r',binding:'b',request:'q',context:{answerReceipt:'a',sourceReceipt:'s'}});emit(preview);}};
}
test('continuation reaches the real bound card and confirms it without locking UI or finishing early',()=>{
  const f=fixture(true);f.card();f.driver.tick();f.driver.tick();
  assert.deepEqual(f.clicks,['matched']);
  assert.equal(f.driver.done,false);assert.equal(f.frames.filter(m=>m.type==='setup-test-result').length,0);
});
test('first-answer mode stays unchanged without the exact continuation boolean',()=>{
  for(const value of [undefined,false,'true',1]) {const f=fixture(value);f.card();f.driver.tick();
    assert.equal(f.frames[0].type,'setup-test-result');assert.equal(f.frames[0].pass,true);
    assert.deepEqual(f.clicks,[]);assert.equal(f.driver.done,true);}
});
test('continuation rejects a confidence percentage on the reached bound first card',()=>{
  const f=fixture(true);f.preview.figurePeriod+=' Confidence: 70%';f.card();f.driver.tick();
  assert.equal(f.frames[0]?.pass,false);assert.equal(f.clicks.includes('matched'),false);
});
test('ordinary coverage percentages on the bound card and cited answer are accepted',async()=>{
  const f=fixture(true);f.preview.coverage+=' 70% of selected sources.';f.card();f.driver.tick();
  assert.deepEqual(f.clicks,['matched']);
  const b=cited();b.answer=b.answer.replace('Coverage:','Coverage: 70% of matching sources.');
  assert.equal((await checkedAnswer(b)).status,'PASS');
});
test('continuation picks through the ordinary folder action before collecting selected choices',()=>{
  const f=fixture(true);f.collect();f.driver.tick();
  assert.deepEqual(f.clicks,['pick-folder']);assert.equal(f.clicks.includes('collect'),false);
  f.emit({type:'folder-result',outcome:'selected',selectionId:'id',label:'Synthetic journey'});f.driver.tick();
  assert.deepEqual(f.clicks,['pick-folder','collect']);assert.equal(f.inputs['[name="folderMode"][value="selected"]'].checked,true);
});
test('continuation opens passkey and approves folder include through leased prompt buttons',()=>{
  const f=fixture(true);
  for(const [key,action] of [['passkey.choice','open'],['passkey.start','open'],['folder.include','approve']]) {
    f.emit({type:'prompt',key,request:key,context:{}});f.driver.tick();f.driver.tick();
    assert.equal(f.clicks.at(-1),action);f.emit({type:'consumed',request:key});
  }
  assert.equal(f.clicks.length,3);
});
test('the selected-folder source review from the production journey is approved once',()=>{
  const f=fixture(true);
  f.emit({type:'prompt',key:'source.review',request:'folder-review',context:{sourceId:'folder',
    scopeDigest:'a'.repeat(64),previewRevision:1,count:null,from:null,through:null,costRevision:'b'.repeat(64)}});
  f.driver.tick();f.driver.tick();assert.deepEqual(f.clicks,['approve']);assert.equal(f.frames.length,0);
});
test('a different source review reaches the prompt and stops before approval',()=>{
  const f=fixture(true);f.emit({type:'prompt',key:'source.review',request:'other',context:{sourceId:'gmail'}});f.driver.tick();
  assert.equal(f.frames[0].pass,false);assert.match(f.frames[0].reason,/prompt:source.review/);assert.deepEqual(f.clicks,[]);
});

const owner=()=>load('setup-test-owner.js');
const next='2026-12-04T09:00:00.000Z',now=Date.parse('2026-12-03T13:00:00.000Z');
function cited(amount='731.29') {
  return {answer:'Recorded amount USD '+amount+' [1].\nCoverage: This synthetic record.\nMissing or counted twice: Original verification.\nEstimates: None.\nHow to check: Open source [1].',
    answer_contract:{version:1,kind:'document'},confidence:{percent:70,missing:['Original verification.']},
    citations:[{source:'documents',ref:'fixture',n:1}]};
}
async function checkedAnswer(internal) {
  const {confidence,...publicAnswer}=internal;
  const result=owner().answerCheck(publicAnswer,'documents:fixture',73129);
  const {privateAssessment}=await import('../source/setup-exe/setup-test-observe.mjs');
  const assessment=privateAssessment(internal);
  if(!assessment.assessed)throw Error('answer-internal-assessment');
  if(!assessment.missingDisclosed)throw Error('answer-missing-evidence');
  return {...result,missingDisclosed:true};
}
test('answer validation reaches each named part, cited source, exact minor-unit figure and internal gaps',async()=>{
  const result=await checkedAnswer(cited());
  assert.equal(result.status,'PASS');assert.equal(result.figureChecked,true);
  assert.doesNotMatch(JSON.stringify(result),/confidence|percent|70|731/);
});
for(const [label,change,reason] of [
  ['wrong figure',b=>b.answer=b.answer.replace('731.29','731.28'),'answer-figure'],
  ['wrong source',b=>b.citations[0].ref='other','answer-source'],
  ['uncited source',b=>b.answer=b.answer.replaceAll('[1]','[2]'),'answer-citation'],
  ['missing part',b=>b.answer=b.answer.replace('Estimates:','Notes:'),'answer-parts'],
  ['hidden gap',b=>b.confidence.missing=['Missing statement.'],'answer-missing-evidence'],
  ['visible label',b=>b.answer+=' High confidence','answer-confidence-visible'],
  ['visible percentage',b=>b.answer+=' Confidence: 70%','answer-confidence-visible'],
  ['standalone percentage',b=>b.answer+=' (70%)','answer-confidence-visible'],
  ['refusal',b=>b.answer="I cannot answer. "+b.answer,'answer-refusal'],
  ['unassessed',b=>delete b.confidence,'answer-internal-assessment'],
])test('answer probe rejects '+label+' after a valid five-part answer reaches the decision',async()=>{
  const b=cited();change(b);await assert.rejects(checkedAnswer(b),new RegExp(reason));
});
function daily() {return {installed:true,enabled:true,verified:true,nextRun:next,folderWatched:true,
  sources:[{source:'local_folder',owner:'daily-task',connected:true,scheduled:true,nextRun:next}]};}
test('daily receipt requires future next run for every connected source',()=>{
  const d=daily();delete d.sources[0].nextRun;
  assert.throws(()=>owner().dailyCheck(d,now),/daily-source-next-run/);
});
test('daily receipt rejects empty, disabled, unverified, stale and unwatched observed schedules',()=>{
  assert.equal(owner().dailyCheck(daily(),now).status,'PASS');
  for(const change of [d=>d.sources=[],d=>d.enabled=false,d=>d.verified=false,d=>d.folderWatched=false,
    d=>d.nextRun='2026-12-02T00:00:00Z',d=>d.sources[0].scheduled=false]) {
    const d=daily();change(d);assert.throws(()=>owner().dailyCheck(d,now));
  }
});
function transport(options={}) {
  const calls=[],native=[],credentials=[],authHeaders=[];let dropped=false,assigned=0;
  const respond=(value,status=200)=>({ok:status>=200&&status<300,status,json:async()=>value});
  const text=value=>({content:[{type:'text',text:JSON.stringify(value)}]});
  const api={Date:{now:()=>now},AbortSignal,TextEncoder,URL,URLSearchParams,btoa,atob,
    crypto:require('node:crypto').webcrypto,location:{origin:'https://test.example.invalid'},sleep:async()=>{throw Error('fixture-poll');},
    navigator:{credentials:{async get(input){credentials.push(input);return {id:'virtual-test-credential',
      response:{authenticatorData:new Uint8Array([1]),clientDataJSON:new Uint8Array([2]),signature:new Uint8Array([3])}};}}},
    async native(action){native.push(action);if(action==='sandbox-public-token')return {public_token:'public-sandbox-synthetic'};
      if(action==='daily-status')return daily();if(action==='marker-description')return {marker:'synthetic-journey-marker',title:'Setup journey invoice'};
      if(action==='drop-marker'){dropped=true;return {dropped:true};}if(action==='daily-run')return {ran:true};throw Error('unknown-native');},
    async fetch(raw,init) {
      const url=new URL(raw,api.location.origin),body=init.body?JSON.parse(init.body):null;
      calls.push({path:url.pathname,query:url.searchParams,body,init});
      if(url.pathname==='/auth/login/options')return respond({challenge:btoa('synthetic-challenge'),rp_id:'test.example.invalid'});
      if(url.pathname==='/auth/login/verify')return respond({signed_in:true});
      if(url.pathname==='/api/app/me')return respond({signed_in:true,principal:{kind:options.grant?'grant':'owner',grant_id:options.grant?'grant':null}});
      if(url.pathname==='/oauth/register')return respond({client_id:'synthetic-client'});
      if(url.pathname==='/oauth/authorize/decision')return respond({redirect:api.location.origin+'/app?code=synthetic-code&state='+
        (options.badState?'wrong':url.searchParams.get('state'))});
      if(url.pathname==='/oauth/token')return respond({token_type:'Bearer',scope:'librarian',access_token:'synthetic-oauth-token'});
      if(url.pathname==='/mcp') {
        const authorized=init.headers.Authorization==='Bearer synthetic-oauth-token';authHeaders.push(authorized);
        if(!authorized)return respond({},options.acceptUnauth?200:401);
        let result;
        if(body.method==='tools/list')result={tools:['search','fetch','brain_money_overview'].map(name=>({name,inputSchema:{type:'object'}}))};
        else if(body.params.name==='brain_money_overview')result=text(options.moneyUnavailable?{accounts:null,months:null,today:null}:
          {accounts:[],limitations:[],months:[],today:'2026-12-03'});
        else if(body.params.name==='search') {
          const query=body.params.arguments.query;
          result=text({results:query==='synthetic-journey-marker'?(dropped?[{id:'documents:fixture',title:'journey-invoice.md'}]:[]):
            query==='bank activity Sandbox'?[{id:'bank_activity:sample'}]:[]});
        } else if(body.params.name==='fetch')result=text({text:body.params.arguments.id==='documents:fixture'?
          'synthetic-journey-marker invoice USD 731.29':'| 2026-12-01 | Synthetic transaction | USD 42.19 | out |'});
        return respond({jsonrpc:'2.0',id:body.id,result});
      }
      if(url.pathname==='/api/bank-feed/status')return respond({provider:'plaid',configured:true,environment:options.production?'production':'sandbox',
        connections:assigned?[{environment:'sandbox',status:'connected',health:{state:'healthy',next_due_at:next,
          last_successful_sync_at:'2026-12-03T12:00:00Z'},
          history:{state:'complete',transactions_seen:3,partial:options.bankPartial===true},accounts_needing_owner:0}]:[]});
      if(url.pathname==='/api/bank-feed/link-token')return respond({session_ref:'synthetic-link'});
      if(url.pathname==='/api/bank-feed/exchange')return respond({connected:true});
      if(url.pathname==='/api/bank-feed/accounts')return respond({accounts:[{account_ref:'synthetic-account'}]});
      if(url.pathname==='/api/fin/snapshot')return respond({entities:[{entity_slug:'synthetic-owner',kind:'person',status:'active',relationship:'owned'}]});
      if(url.pathname==='/api/bank-feed/accounts/assign'){assigned++;return respond({changed:true});}
      if(url.pathname==='/api/rag/think') {
        const money=body.q.includes('Sandbox transaction'),b=cited(money?'42.19':'731.29');
        if(money)b.citations=[{source:'bank_activity',ref:'sample',n:1}];return respond(b);
      }
      throw Error('unknown-path');
    }};
  return {api,calls,native,credentials,authHeaders};
}
test('OAuth performs owner passkey, PKCE, state, token exchange and bearer MCP search + money tool',async()=>{
  const f=transport(),result=await owner().create(f.api).oauth();
  assert.equal(result.status,'PASS');assert.equal(result.claudeAiAddConnector,'NOT TESTED');
  assert.equal(f.credentials.length,1);assert.deepEqual(f.authHeaders,[false,true,true,true]);
  const decision=f.calls.find(c=>c.path==='/oauth/authorize/decision');assert.ok(decision);
  const exchange=f.calls.find(c=>c.path==='/oauth/token');assert.ok(exchange);
  assert.equal(exchange.body.code,'synthetic-code');assert.match(exchange.body.code_verifier,/^[A-Za-z0-9_-]{43}$/);
  const challenge=Buffer.from(await f.api.crypto.subtle.digest('SHA-256',new TextEncoder().encode(exchange.body.code_verifier))).toString('base64url');
  assert.equal(decision.query.get('code_challenge'),challenge);
  assert.equal(decision.query.get('code_challenge_method'),'S256');
  assert.equal(decision.query.get('scope'),'librarian');
  assert.doesNotMatch(JSON.stringify(result),/synthetic-oauth-token|synthetic-code|code_verifier/);
});
for(const option of ['grant','badState','acceptUnauth'])test('OAuth stops at reached '+option+' check without later privilege use',async()=>{
  const f=transport({[option]:true});await assert.rejects(()=>owner().create(f.api).oauth());
  assert.ok(f.calls.some(c=>c.path===(option==='grant'?'/api/app/me':option==='badState'?'/oauth/authorize/decision':'/mcp')));
  assert.equal(f.calls.some(c=>c.path==='/mcp'&&c.init.headers.Authorization),false);
  if(option!=='acceptUnauth')assert.equal(f.calls.some(c=>c.path==='/oauth/token'),false);
});
test('whole modeled continuation records all six observed steps, no raw answer or credential',async()=>{
  const f=transport(),receipt=await owner().create(f.api).run();
  assert.equal(receipt.pass,true,JSON.stringify(receipt));
  for(const key of ['bank','daily','folder','connector','moneyAnswer','documentAnswer'])assert.equal(receipt[key].status,'PASS');
  assert.deepEqual(f.native,['sandbox-public-token','daily-status','marker-description','drop-marker','daily-run']);
  assert.equal(f.calls.filter(c=>c.path==='/api/rag/think').length,2);
  assert.doesNotMatch(JSON.stringify(receipt),/synthetic-oauth-token|public-sandbox-synthetic|731.29|42.19|confidence|percent/);
});
test('production bank observed at the real status decision cannot receive Sandbox seeding',async()=>{
  const f=transport({production:true}),receipt=await owner().create(f.api).run();
  assert.equal(receipt.pass,false);assert.equal(receipt.bank.status,'FAIL');
  assert.ok(f.calls.some(c=>c.path==='/api/bank-feed/status'));assert.equal(f.native.length,0);
  assert.equal(f.calls.some(c=>c.path==='/api/bank-feed/link-token'),false);
  assert.equal(receipt.connector.claudeAiAddConnector,'NOT TESTED');
});
test('partial bank history cannot pass after the real owner assignment and status read',async()=>{
  const f=transport({bankPartial:true}),receipt=await owner().create(f.api).run();
  assert.equal(receipt.bank.status,'FAIL');
  assert.ok(f.calls.some(c=>c.path==='/api/bank-feed/accounts/assign'));
  assert.ok(f.calls.filter(c=>c.path==='/api/bank-feed/status').length>=2);
  assert.equal(f.native.includes('daily-status'),false);
});
test('unavailable money tool is a connector failure even when the HTTP and JSON-RPC transport succeeded',async()=>{
  const f=transport({moneyUnavailable:true}),receipt=await owner().create(f.api).run();
  assert.equal(receipt.connector.status,'FAIL');
  assert.ok(f.calls.some(c=>c.path==='/mcp'&&c.body.params?.name==='brain_money_overview'));
  assert.equal(f.calls.some(c=>c.path==='/api/bank-feed/status'),false);
});

test('bank continuation fills the real key boxes once, saves, returns and uses the actual Finish action',()=>{
  const f=fixture(true);f.card();f.driver.tick();f.emit({type:'consumed',request:'q'});
  f.emit({type:'installation-finish',operation:'finish-operation',connection:'verified',files:'indexed',answerReceipt:'a',checks:'done'});
  f.driver.tick();assert.equal(f.clicks.at(-1),'finish-open-bank');
  f.emit({type:'bank-keys-ready',operation:'finish-operation',environment:'sandbox',environmentLocked:false});f.driver.tick();
  assert.deepEqual(f.frames.at(-1),{type:'setup-test-bank-values',operation:'finish-operation'});
  const values={type:'setup-test-bank-values',operation:'finish-operation',clientId:'synthetic-client',secret:'synthetic-bank-value'};
  f.emit(values);f.driver.tick();f.driver.tick();
  assert.equal(f.clicks.filter(v=>v==='bank-keys-save').length,1);assert.equal(values.clientId,null);assert.equal(values.secret,null);
  f.emit({type:'bank-keys-result',outcome:'saved'});f.driver.tick();f.driver.tick();f.driver.tick();
  assert.deepEqual(f.clicks.slice(-3),['bank-keys-save','bank-keys-later','finish-start']);
  assert.deepEqual(f.frames.at(-1),{type:'setup-test-journey-probe',operation:'finish-operation'});
  assert.equal(f.frames.some(v=>v.type==='setup-test-result'),false);
});
test('locked production bank UI stops at the bank environment decision before requesting values',()=>{
  const f=fixture(true);f.card();f.driver.tick();f.emit({type:'consumed',request:'q'});
  f.emit({type:'installation-finish',operation:'f',answerReceipt:'a',checks:'done'});f.driver.tick();
  f.emit({type:'bank-keys-ready',operation:'f',environment:'production',environmentLocked:true});f.driver.tick();
  assert.equal(f.clicks.at(-1),'finish-open-bank');assert.equal(f.frames.at(-1).type,'setup-test-journey-stop');
  assert.equal(f.frames.some(v=>v.type==='setup-test-bank-values'),false);
});
test('stale bank value operation cannot reach a save',()=>{
  const f=fixture(true);f.card();f.driver.tick();f.emit({type:'consumed',request:'q'});
  f.emit({type:'installation-finish',operation:'f',answerReceipt:'a',checks:'done'});f.driver.tick();
  f.emit({type:'bank-keys-ready',operation:'f',environment:'sandbox',environmentLocked:true});f.driver.tick();
  f.emit({type:'setup-test-bank-values',operation:'stale',clientId:'synthetic',secret:'synthetic'});f.driver.tick();
  assert.ok(f.frames.some(v=>v.type==='setup-test-bank-values'));assert.equal(f.clicks.includes('bank-keys-save'),false);
});
function project(source) {
  const kept=[],stack=[];let active=true;
  for(const line of source.split('\n')) {
    const m=line.match(/^\s*#(if|else|endif)\b\s*(.*)$/);
    if(!m){if(active)kept.push(line);continue;}
    if(m[1]==='if'){const yes=m[2].trim()==='!SETUP_TEST';stack.push([active,yes]);active=active&&yes;}
    if(m[1]==='else'){const [parent,yes]=stack.at(-1);active=parent&&!yes;}
    if(m[1]==='endif')active=stack.pop()[0];
  }
  assert.equal(stack.length,0);return kept.join('\n');
}
test('owner compilation has no continuation, environment, native factory, virtual authenticator or secret bridge',()=>{
  const owner=['VisualHost.cs','VisualLauncher.cs','SetupTest.cs','SetupTestJourney.cs'].map(n=>project(fs.readFileSync(path.join(root,n),'utf8'))).join('\n');
  for(const term of ['TestOwnerJourney','SetupTestJourney','JourneyFactory','TestSetup.Active.Continuation','WebAuthn.addVirtualAuthenticator',
    'setup-test-journey','setup-test-owner','BRAIN_SETUP_TEST_CONTINUE','BRAIN_SETUP_TEST_PLAID','setup-test-bank-values'])
    assert.equal(owner.includes(term),false,term);
  assert.ok(owner.includes('args.Length != 0'),'owner argument rejection positive control');
});
test('owner UI, engine, contracts and owner host compilation match the reviewed baseline including TEST frame routing',()=>{
  const pinned=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/testcont1203-owner-baseline.json'),'utf8'));
  const current=path.resolve(__dirname,'../..');
  for(const [rel,hash] of Object.entries(pinned.files)) {
    const bytes=fs.readFileSync(path.join(current,rel));
    assert.equal(require('node:crypto').createHash('sha256').update(rel.endsWith('.cs')?project(bytes.toString()):bytes).digest('hex'),hash,rel);
  }
  assert.ok(Object.keys(pinned.files).length>40,'owner production files really reached');
});
test('continuation bundle inputs are copied and read back only inside TEST build gates',()=>{
  const build=fs.readFileSync(path.join(root,'build.ps1'),'utf8'),readback=fs.readFileSync(path.join(root,'verify-ui-bundle.ps1'),'utf8');
  const gate=build.indexOf('if ($TestBuild) {\n        Copy-Item');
  assert.ok(gate>0);const next=build.indexOf('    $contracts=',gate),testBlock=build.slice(gate,next);
  for(const name of ['setup-test-journey.js','setup-test-owner.js','setup-test-observe.mjs'])assert.ok(testBlock.includes(name));
  assert.ok(build.includes("if ($TestBuild) { $hostSources+=Join-Path $PSScriptRoot 'SetupTestJourney.cs' }"));
  assert.ok(readback.includes("if ($TestBuild) { $expected+=@('setup-test-journey.js','setup-test-owner.js','setup-test-observe.mjs') }"));
  const native=fs.readFileSync(path.join(root,'SetupTest.cs'),'utf8');
  assert.ok(native.includes('Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_CONTINUE")=="owner-journey-v1"'));
  assert.ok(native.indexOf('SetFileInformationByHandle(handle')<native.indexOf('setup.Journey=JourneyFactory'));
});
test('native owner probe enables the origin-checked message bridge used by its promises and receipt',()=>{
  const native=fs.readFileSync(path.join(root,'SetupTestJourney.cs'),'utf8');
  assert.ok(native.includes('core.WebMessageReceived+=OwnerMessage'),'message receiver decision reached');
  assert.ok(native.includes('!Owns(new Uri(args.Source))'),'receiver checks the exact bound origin');
  assert.match(native,/VisualHost\.LockDown\(core,true\)/,'TEST owner probe needs the message bridge enabled');
});
test('installed daily observation reaches status before run and never enables or repairs a missing schedule',async()=>{
  const {observe}=await import('../source/setup-exe/setup-test-observe.mjs');
  const base=path.resolve(__dirname,'../../../scratch/observe'),manifestPath=path.join(base,'brain.manifest.json');
  const m={brain:{domain:'test.example.invalid'},client:{slug:'fixture'},infrastructure:{cloudflare:{account_id:'f'.repeat(32)}},
    corpora:{local_folder:{enabled:true,path:'synthetic-folder',source:'documents'}}};
  const status={kind:'daily_refresh_status',plan:{enabled:true,ready:true,sources:[
    {key:'local_folder',enabled:true,class:'machine-pull',owner:'daily-task',status:'ready'}]},
    schedule:{installed:true,enabled:true,verified:true,next_run_at:next}};
  const calls=[];const dependencies={read:()=>Buffer.from(JSON.stringify(m)),now:()=>now,runtime:{
    async cmdDaily(args){calls.push(args);return status;}}};
  const options={brainPath:path.join(base,'package','brain.mjs'),manifestPath,hostname:'test.example.invalid',
    accountId:'f'.repeat(32),slug:'fixture',folder:'synthetic-folder',action:'daily-run'};
  assert.deepEqual(await observe(options,dependencies),{ran:true});assert.deepEqual(calls.map(c=>c[0]),['status','run']);
  calls.length=0;status.schedule.verified=false;
  await assert.rejects(()=>observe(options,dependencies),/test-observation-failed/);assert.deepEqual(calls.map(c=>c[0]),['status']);
  calls.length=0;await assert.rejects(()=>observe({...options,accountId:'e'.repeat(32)},dependencies));assert.deepEqual(calls,[]);
});
