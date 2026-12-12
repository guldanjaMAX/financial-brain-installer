'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'../source/setup-exe');
function load(name){const m={exports:{}};new Function('module',fs.readFileSync(path.join(root,name),'utf8'))(m);return m.exports;}
const {transport}=require('./fixtures/answer-figure-lead-transport.cjs');
const owner=()=>load('setup-test-owner.js');
const keep={keepGoing:true,bankSaved:true,firstAnswerMatched:true};
function fixture(continuation,keepGoing=false) {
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
  const driver=load('setup-test-driver.js').start({accountId:'f'.repeat(32),slug:'fixture',continuation,keepGoing},api);
  const emit=m=>receivers.forEach(fn=>fn({data:m}));
  return {api,driver,frames,clicks,inputs,emit,preview,collect(){collect=true;},time(t){now=t;},card(){card=true;
    emit({type:'prompt',key:'answer.check',run:'r',binding:'b',request:'q',context:{answerReceipt:'a',sourceReceipt:'s'}});emit(preview);}};
}

test('three independent reached faults are recorded in one keep-going run',async()=>{
  const f=transport({moneyUnavailable:true}),native=f.api.native;
  f.api.native=async(action,e)=>{
    const result=await native(action,e);
    if(action==='daily-status')result.verified=false;
    return result;
  };
  const r=await owner().create(f.api,{...keep,firstAnswerMatched:false}).run();
  assert.equal(r.firstAnswer.status,'FAIL');
  assert.equal(r.connector.status,'FAIL');
  assert.equal(r.daily.status,'FAIL');
  assert.equal(r.bank.status,'PASS','bank still runs after connector failure');
  assert.equal(r.folder.status,'SKIPPED');assert.equal(r.folder.reason,'needs-daily');
  assert.equal(r.documentAnswer.status,'SKIPPED');assert.equal(r.documentAnswer.reason,'needs-folder');
  assert.equal(r.moneyAnswer.status,'PASS','bank answer does not depend on folder');
  assert.equal(r.pass,false);
  assert.ok(f.native.includes('daily-status'),'daily failure decision reached');
  assert.ok(f.calls.some(c=>c.body?.params?.name==='brain_money_overview'),'connector decision reached');
  assert.ok(f.calls.some(c=>c.path==='/api/bank-feed/accounts/assign'),'real bank path reached');
  assert.equal(f.calls.filter(c=>c.path==='/api/rag/think').length,1);
  for(const name of ['firstAnswer','bankSave','bank','daily','folder','connector','moneyAnswer','documentAnswer'])
    assert.ok(['PASS','FAIL','SKIPPED'].includes(r[name].status),name);
});
test('all-pass keep-going run preserves every actual proof and PASS',async()=>{
  const f=transport(),r=await owner().create(f.api,keep).run();
  assert.equal(r.pass,true,JSON.stringify(r));
  for(const name of ['firstAnswer','bankSave','bank','daily','folder','connector','moneyAnswer','documentAnswer'])assert.equal(r[name].status,'PASS',name);
  assert.equal(f.calls.filter(c=>c.path==='/api/rag/think').length,2);
  assert.ok(f.native.includes('daily-run'));assert.ok(f.native.includes('drop-marker'));
});
for(const variant of ['session','visible label','confidence field','confidence text field']){
  test('keep-going checks the owner-session answer with '+variant,async()=>{
    const evidence=[],f=transport({evidence}),fetch=f.api.fetch;
    f.api.fetch=async(path,init)=>{
      const response=await fetch(path,init);
      if(path!=='/api/rag/think')return response;
      const body=await response.json();
      if(variant==='visible label')body.answer+=' High confidence';
      if(variant==='confidence field')body.confidence=null;
      if(variant==='confidence text field')body.confidence_text=null;
      return {...response,json:async()=>body};
    };
    const receipt=await owner().create(f.api,keep).run();
    const reads=f.calls.filter(c=>c.path==='/api/rag/think');
    assert.equal(reads.length,2,'both answer routes were reached');
    assert.ok(reads.every(c=>c.init.credentials==='same-origin'&&!c.init.headers.Authorization));
    assert.deepEqual(evidence.map(e=>e.stage),['document','money']);
    for(const key of ['documentAnswer','moneyAnswer']){
      if(variant==='session')assert.equal(receipt[key].status,'PASS',receipt[key].reason);
      else assert.deepEqual(receipt[key],{status:'FAIL',reason:variant==='visible label'?'answer-confidence-visible':'answer-confidence-field'});
    }
    assert.equal(receipt.pass,variant==='session');
  });
}
test('bank save failure skips bank and its answer but runs folder, daily and connector',async()=>{
  const f=transport(),r=await owner().create(f.api,{...keep,bankSaved:false}).run();
  assert.equal(r.bankSave.status,'FAIL');assert.equal(r.bank.status,'SKIPPED');assert.equal(r.bank.reason,'needs-bank-save');
  assert.equal(r.moneyAnswer.status,'SKIPPED');assert.equal(r.moneyAnswer.reason,'needs-bank');
  for(const name of ['daily','folder','documentAnswer','connector'])assert.equal(r[name].status,'PASS',name);
  assert.ok(f.native.includes('daily-run'));assert.ok(f.calls.some(c=>c.path==='/oauth/token'));
  assert.equal(f.calls.some(c=>c.path==='/api/bank-feed/link-token'),false);
  assert.equal(r.pass,false);
});
test('bank sync failure does not suppress native daily or document answer',async()=>{
  const f=transport({bankPartial:true}),r=await owner().create(f.api,keep).run();
  assert.equal(r.bank.status,'FAIL');assert.equal(r.bank.reason,'bank-sync-timeout');
  assert.ok(f.calls.some(c=>c.path==='/api/bank-feed/accounts/assign'));
  assert.equal(r.daily.status,'PASS');assert.equal(r.folder.status,'PASS');assert.equal(r.documentAnswer.status,'PASS');
  assert.equal(r.moneyAnswer.status,'SKIPPED');assert.equal(r.pass,false);
});
test('production and identity tripwires remain STOP with no later remote work',async()=>{
  for(const options of [{production:true},{grant:true},{badState:true},{acceptUnauth:true}]){
    const f=transport(options),r=await owner().create(f.api,keep).run();
    assert.equal(r.pass,false);
    assert.equal(r.folder.status,'SKIPPED');assert.equal(r.moneyAnswer.status,'SKIPPED');
    assert.equal(f.native.includes('drop-marker'),false);
    assert.equal(f.calls.some(c=>c.path==='/api/bank-feed/exchange'),false);
    const expected=options.production?'/api/bank-feed/status':options.grant?'/api/app/me':options.badState?'/oauth/authorize/decision':'/mcp';
    assert.ok(f.calls.some(c=>c.path===expected),'specific guard decision reached: '+expected);
    if(options.production)assert.equal(r.bank.reason,'bank-not-sandbox');
    if(options.grant)assert.equal(r.connector.reason,'owner-principal');
    if(options.badState)assert.equal(r.connector.reason,'oauth-state');
    if(options.acceptUnauth)assert.equal(r.connector.reason,'mcp-unauthenticated');
  }
});
test('keep-going off retains exact legacy stop shape and calls',async()=>{
  for(const value of [undefined,false,'true',1]){
    const f=transport({moneyUnavailable:true}),r=await owner().create(f.api,{keepGoing:value}).run();
    assert.equal(r.pass,false);assert.equal(r.connector.status,'FAIL');assert.equal(r.bank.status,'NOT TESTED');
    assert.equal(r.keepGoing,undefined);assert.equal(r.firstAnswer,undefined);
    assert.equal(f.calls.some(c=>c.path==='/api/bank-feed/status'),false);
  }
});
test('first-answer timeout reaches bank UI only with exact keep-going opt-in',()=>{
  for(const enabled of [false,true]){
    const f=fixture(true,enabled);
    f.emit({type:'installation-finish',operation:'f',connection:'verified',files:'indexed',checks:'timeout'});f.driver.tick();
    if(enabled){assert.equal(f.driver.done,false);assert.ok(f.clicks.includes('finish-open-bank'));}
    else {assert.equal(f.driver.done,true);assert.equal(f.frames[0].pass,false);assert.equal(f.clicks.length,0);}
  }
});
test('bank save failure reaches the probe without pretending the save succeeded',()=>{
  const f=fixture(true,true);f.card();f.driver.tick();f.emit({type:'consumed',request:'q'});
  f.emit({type:'installation-finish',operation:'f',answerReceipt:'a',checks:'done'});f.driver.tick();
  f.emit({type:'bank-keys-result',operation:'f',outcome:'save-failed'});f.driver.tick();f.driver.tick();
  assert.ok(f.clicks.includes('finish-open-bank'));assert.ok(f.clicks.includes('bank-keys-later'));
  assert.ok(f.frames.some(m=>m.type==='setup-test-journey-probe'));
  assert.equal(f.frames.some(m=>m.type==='setup-test-journey-stop'),false);
});

test('owner projections and UI/build inputs preserve the reviewed owner baseline',()=>{
 const pinned=require('./fixtures/keepgo-c4-owner.json');let count=0;
 const { ownerSourceHash }=require('../../generate-native-source-pins.cjs');
 const layout=fs.readFileSync(path.join(root,'SetupHelp.cs'),'utf8');
 const ownerRun=layout.match(/#if PREPARED_CLIENT_LAYOUT[\s\S]*?#else\s+internal const string RunDirectory = ("\d+");/)?.[1];
 assert.equal(ownerRun,'"0436"','ordinary source builds use the C5 run directory');
 for(const [rel,hash] of Object.entries(pinned.files)){
  assert.equal(ownerSourceHash(path.join(__dirname,'..'),rel,ownerRun),hash,rel);count++;
 }
 assert.equal(count,9,'positive control: nine real integrated owner inputs read');
 const build=fs.readFileSync(path.join(root,'build.ps1'),'utf8');
 assert.match(build,/if \(\$TestBuild\) \{ \$hostSources\+=Join-Path \$PSScriptRoot 'SetupTest.cs'/);
});
test('completed stages checkpoint after each attempt without leaking tokens or answers',async()=>{
 const f=transport({moneyUnavailable:true}),snapshots=[];
 f.api.checkpoint=r=>snapshots.push(JSON.parse(JSON.stringify(r)));
 const r=await owner().create(f.api,keep).run();
 assert.ok(snapshots.length>=5);assert.equal(snapshots[0].connector.status,'FAIL');
 assert.equal(snapshots.at(-1).documentAnswer.status,'PASS');assert.equal(r.pass,false);
 assert.doesNotMatch(JSON.stringify(snapshots),/synthetic-oauth-token|public-sandbox|731\.29|confidence|percent/);
});
test('overdue finish checks and stale bank operations cannot become a successful first answer',()=>{
 const f=fixture(true,true);
 f.emit({type:'installation-finish',operation:'f',connection:'loading',files:'loading',checks:'checking'});
 f.time(34*60*1000);f.driver.tick();assert.ok(f.clicks.includes('finish-open-bank'));
 f.emit({type:'bank-keys-result',operation:'f',outcome:'save-failed'});f.driver.tick();
 const probe=f.frames.find(m=>m.type==='setup-test-journey-probe');
 assert.ok(probe);assert.equal(probe.firstFailure,'finish-checks-overdue');assert.equal(f.driver.done,false);
});

test('a stale bank result cannot authorize the keep-going bank save or probe',()=>{
 const f=fixture(true,true);f.card();f.driver.tick();f.emit({type:'consumed',request:'q'});
 f.emit({type:'installation-finish',operation:'f',answerReceipt:'a',checks:'done'});f.driver.tick();
 f.emit({type:'bank-keys-result',operation:'stale',outcome:'saved'});f.driver.tick();
 assert.ok(f.clicks.includes('finish-open-bank'));
 assert.equal(f.clicks.includes('bank-keys-later'),false);assert.equal(f.frames.some(m=>m.type==='setup-test-journey-probe'),false);
});
