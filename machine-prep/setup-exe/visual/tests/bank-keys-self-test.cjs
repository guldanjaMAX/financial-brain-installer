'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const forms=require('../ui/setup-forms.js'), flow=require('../ui/flow.json');
const operation='2'.repeat(32), run='1'.repeat(32);
function ready(){
  let s=forms.reduce(forms.initial(), {type:'boot',run,build:'offline-bank',catalog:'4'.repeat(64),
    catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
    allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed costs']}});
  s=forms.reduce(s,{type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',checks:'checking',fileCount:null,connection:'loading',google:'pending',answerReceipt:null});
  assert.equal(s.view,'finish','real finish decision reached');return s;
}
function open(){let s=ready(); s=forms.reduce(s,forms.actionMessage(s,'finish-open-bank',new Map()));
  assert.equal(s.outbox.type,'finish-open-bank');return forms.reduce(s,{type:'bank-keys-ready',operation,environment:'sandbox',environmentLocked:false,registered:false});}
test('Finish exposes both the Setup keys form and the browser bank review',()=>{
  const finish=ready(), html=forms.render(finish,flow.solo);
  assert.match(html,/data-action="finish-open-bank"[^>]*>Set up Plaid keys<\/button>/);
  assert.match(html,/data-action="finish-review-bank"[^>]*>Connect or review your bank<\/button>/);
  const clicked=forms.reduce(finish,forms.actionMessage(finish,'finish-open-bank',new Map()));
  assert.deepEqual(clicked.outbox,{type:'finish-open-bank',operation});
  assert.equal(clicked.bank.stage,'loading');
  assert.match(forms.render(open(),flow.solo),/Save my bank keys/);
});
test('owner click renders two paste boxes, Plaid primary, explicit environment and registration',()=>{
  const s=open(), html=forms.render(s,flow.solo);
  assert.match(html, /Connect your bank/);assert.match(html,/Open Plaid to copy your keys/);
  assert.match(html,/Client ID/);assert.match(html,/id="bankSecret"[^>]*type="password"/);
  assert.match(html,/Save my bank keys/);assert.match(html,/Do this later/);
  assert.match(html,/Developers/);assert.match(html,/Sandbox/);assert.match(html,/Production/);
  assert.match(html,/brain.example.invalid\/app\/connect\/bank/);
});
test('success request is once, carries no key in state, progress and green result are explicit',()=>{
  let s=open();s=forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true});
  assert.equal(s.outbox.type,'bank-keys-save');assert.equal(s.bank.stage,'saving');s=forms.reduce(s,{type:'clock',now:1});
  const duplicate=forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true});assert.equal(duplicate,s);
  s=forms.reduce(s,{type:'bank-keys-progress',operation,stage:'deploying'});
  assert.match(forms.render(s,flow.solo),/minute/);
  s=forms.reduce(s,{type:'bank-keys-result',operation,outcome:'saved'});
  assert.match(forms.render(s,flow.solo),/Bank keys saved/);
});
test('Do this later returns to checked finish with only a close notification; busy cannot skip',()=>{
  const s=open();assert.ok(s.bank,'bank decision reached');
  const later=forms.reduce(s,{type:'bank-keys-later',operation});assert.equal(later.bank,null);assert.deepEqual(later.outbox,{type:'bank-keys-later',operation});assert.equal(later.view,'finish');
  const saving=forms.reduce(forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true}),{type:'clock',now:1});
  assert.equal(forms.reduce(saving,{type:'bank-keys-later',operation}),saving);
});
test('stale and unregistered attempts cannot save after bank decision is reached',()=>{
  const s=open(); assert.ok(s.bank);
  for(const m of [{type:'bank-keys-save',operation,environment:'sandbox',registered:false},{type:'bank-keys-save',operation:'9'.repeat(32),environment:'sandbox',registered:true}])assert.equal(forms.reduce(s,m),s);
});
test('uncertain deploy and interruption stop with no save action or automatic replay',()=>{
 for(const outcome of ['deploy-uncertain','interrupted']){
 let s=open();s=forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true});
 assert.equal(s.bank.stage,'saving','actual save admission reached');
 s=forms.reduce(s,{type:'bank-keys-result',operation,outcome});assert.equal(s.bank.stage,'stopped');
 assert.doesNotMatch(forms.render(s,flow.solo),/Save my bank keys/);
 assert.equal(forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true}),s);
 }
});
test('bank mutation retires cached daily success and consumes independent daily result',()=>{
 let s=open();s={...s,proof:{...s.proof,daily:{state:'on',nextRun:'2030-01-02T09:00:00.000Z'}}};
 s=forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true});
 assert.equal(s.bank.stage,'saving','save decision reached');assert.equal(s.proof.daily.state,'attention');
 s=forms.reduce(s,{type:'bank-keys-result',operation,outcome:'saved',daily:{state:'attention',nextRun:null}});
 assert.equal(s.bank.stage,'saved');assert.equal(s.proof.daily.state,'attention');
 s=forms.reduce(s,{type:'bank-keys-later',operation});assert.match(forms.render(s,flow.solo),/Fix daily refresh/);
 assert.doesNotMatch(forms.render(s,flow.solo),/Daily refresh on - next run/);
 const click=forms.actionMessage(s,'finish-fix-daily');s=forms.reduce(s,click);assert.equal(s.reconnect,'daily');
 s=forms.reduce(s,{type:'daily-repair-result',operation,daily:{state:'on',nextRun:'2030-01-03T09:00:00.000Z'}});
 assert.equal(s.reconnect,null);assert.equal(s.proof.daily.nextRun,'2030-01-03T09:00:00.000Z');
});
test('an unavailable bank settings read preserves verified daily refresh',()=>{
 const daily={state:'on',nextRun:'2030-01-02T09:00:00.000Z'};
 let s=ready();s={...s,proof:{...s.proof,daily}};
 s=forms.reduce(s,forms.actionMessage(s,'finish-open-bank',new Map()));
 assert.equal(s.bank.stage,'loading');
 s=forms.reduce(s,{type:'bank-keys-result',operation,outcome:'unavailable'});
 assert.equal(s.bank.stage,'stopped');
 s=forms.reduce(s,{type:'bank-keys-later',operation});
 const presentation={...s.proof};delete presentation.kind;
 s=forms.reduce(s,presentation);
 assert.match(forms.render(s,flow.solo),/Daily refresh verified/);
 assert.equal(s.dailyOverride,undefined);
});
test('failed bank custody can return a real successful daily result without hiding the bank failure',()=>{
 let s=forms.reduce(open(),{type:'bank-keys-save',operation,environment:'sandbox',registered:true});
 s=forms.reduce(s,{type:'bank-keys-result',operation,outcome:'invalid-keys',daily:{state:'on',nextRun:'2030-01-02T09:00:00.000Z'}});
 assert.equal(s.bank.error,'invalid-keys');assert.equal(s.proof.daily.state,'on');
});
test('a queued Finish presentation cannot restore cached daily proof after bank mutation',()=>{
 let s=open();const old={state:'on',nextRun:'2030-01-02T09:00:00.000Z'};
 s={...s,proof:{...s.proof,daily:old}};
 const presentation={...s.proof};delete presentation.kind;
 s=forms.reduce(s,{type:'bank-keys-save',operation,environment:'sandbox',registered:true});
 assert.equal(s.bank.stage,'saving');
 s=forms.reduce(s,presentation);assert.equal(s.proof.daily.state,'attention','queued stale success retired');
 s=forms.reduce(s,{type:'bank-keys-result',operation,outcome:'saved',daily:{state:'absent',nextRun:null}});
 s=forms.reduce(s,presentation);assert.equal(s.proof.daily.state,'absent','fresh readback survives late presentation');
});
