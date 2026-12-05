const {test}=require('node:test'),assert=require('node:assert/strict');
// The driver is a classic script (CommonJS-style export); load it as one even when an enclosing
// package.json says "type": "module" (the repo root does), where require() would treat it as ESM.
const {start}=(()=>{const m={exports:{}};new Function('module','exports',require('node:fs').readFileSync(require('node:path').join(__dirname,'../source/setup-exe/setup-test-driver.js'),'utf8'))(m,m.exports);return m.exports;})();
const fields=['figurePeriod','coverage','gaps','estimates','sourceCheck'];
function fixture(){
 const messages=[],clicks=[],listeners={},inputs={},blocked=new Set();let text='',hasCard=false,disabled=false,collect=false;
 const clock={now:0};const api={Event:class{},Date:{now:()=>clock.now},clearInterval(){},setInterval(fn){return 1;},chrome:{webview:{
  addEventListener(type,fn){listeners[type]=fn;},postMessage(value){messages.push(value);}
 }},document:{addEventListener(){},querySelectorAll(){return [];},querySelector(selector){
  if(selector==='#screen')return {get innerText(){return text;}};
  if(selector==='form[data-form="choices"]')return collect?{}:null;
  if(selector==='button[data-action="matched"]')return hasCard?{disabled}:null;
  const button=selector.match(/^button\[data-action="(.+)"\]$/);
  if(button)return blocked.has(button[1])?null:{disabled:false,closest(){return null;},click(){clicks.push(button[1]);}};
  return inputs[selector]??= {type:selector.includes('name=')?'radio':'text',dispatchEvent(){}};
 }}};
 const driver=start({accountId:'a'.repeat(32),slug:'robot-run'},api);
 return {driver,messages,clicks,inputs,blocked,clock,emit(data){listeners.message({data});},setCard(preview,options={}){text=options.text??fields.map(k=>preview[k]).join('\n');hasCard=true;disabled=!!options.disabled;},collection(){collect=true;}};
}
const prompt={type:'prompt',key:'answer.check',run:'1'.repeat(32),binding:'2'.repeat(64),request:'3'.repeat(32),
 context:{answerReceipt:'4'.repeat(32),sourceReceipt:'5'.repeat(32)}};
const preview={type:'answer-preview',run:prompt.run,binding:prompt.binding,...prompt.context,
 figurePeriod:'A figure and period.',coverage:'Public note only.',gaps:'No business records.',estimates:'No estimates.',sourceCheck:'Check the cited public note.'};
test('robot reaches visible bound five-part card, records it and never clicks matched',()=>{
 const f=fixture();f.emit(prompt);f.emit(preview);f.setCard(preview);f.driver.tick();f.driver.tick();
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].pass,true);
 for(const field of fields)assert.ok(f.messages[0].cardText.includes(preview[field]));
 assert.deepEqual(f.clicks,[]);assert.equal(f.driver.done,true);
 f.emit({type:'prompt',key:'choices.review',request:'late',context:{}});f.driver.tick();assert.deepEqual(f.clicks,[]);
});
for(const kind of ['binding','receipt','missing-part','disabled'])test('unproved card waits after reaching render decision: '+kind,()=>{
 const f=fixture(),p={...preview};if(kind==='binding')p.binding='wrong';if(kind==='receipt')p.sourceReceipt='wrong';
 f.emit(prompt);f.emit(p);f.setCard(p,{text:kind==='missing-part'?'incomplete':undefined,disabled:kind==='disabled'});f.driver.tick();
 assert.equal(f.messages.length,0);assert.equal(f.driver.done,false);assert.deepEqual(f.clicks,[]);
});
test('confidence labels on the card fail the run without an acceptance',()=>{
 const f=fixture();f.emit(prompt);f.emit(preview);f.setCard(preview,{text:fields.map(k=>preview[k]).join('\n')+' High confidence'});f.driver.tick();
 assert.equal(f.messages[0].pass,false);assert.deepEqual(f.clicks,[]);
});
test('ordinary approvals and deferrals click exactly once per leased prompt',()=>{
 const f=fixture();
 for(const [key,action] of [['setup.welcome','approve'],['choices.review','approve'],['google.choice','later'],['passkey.choice','later'],['connection.preview','approve']]) {
  f.emit({type:'prompt',key,request:key,context:{}});f.driver.tick();f.driver.tick();assert.equal(f.clicks.at(-1),action);
  f.emit({type:'consumed',request:'stale'});f.driver.tick();assert.equal(f.clicks.length,f.driver.actions.length);
  f.emit({type:'consumed',request:key});
 }
 assert.deepEqual(f.clicks,['approve','approve','later','later','approve']);assert.equal(f.messages.length,0);
});
test('normal choices form receives names and explicit built-in, no-folder, no-scan choices',()=>{
 const f=fixture();f.collection();f.driver.tick();f.driver.tick();assert.deepEqual(f.clicks,['collect']);
 assert.equal(f.inputs['#displayName'].value,'Robot install');assert.equal(f.inputs['#slug'].value,'robot-run');
 assert.equal(f.inputs['[name="answerModel"][value="built-in"]'].checked,true);
});
for(const key of ['slug.collision','creation.resume','unknown.question'])test('unreviewed question fails at the reached prompt: '+key,()=>{
 const f=fixture();f.emit({type:'prompt',key,request:'fixture',context:{accountId:'a'.repeat(32)}});f.driver.tick();
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].pass,false);assert.deepEqual(f.clicks,[]);
});
test('wrong account cannot be approved even when an ordinary submit button exists',()=>{
 const f=fixture();f.emit({type:'prompt',key:'cloudflare.account',request:'fixture',context:{choices:[{id:'choice',accountId:'c'.repeat(32)}]}});f.driver.tick();
 assert.equal(f.messages[0].pass,false);assert.deepEqual(f.clicks,[]);
});
// 18p port: every failure carries a fixed-vocabulary reason so the fleet report says where Setup went.
const codeShape=/^[a-z0-9][a-z0-9.:_-]{0,119}(?::at:[a-z0-9][a-z0-9.:_-]{0,119})?$/;
test('Claude check-up (the Claude-later trap) fails loudly at that prompt instead of deferring',()=>{
 const f=fixture();f.emit({type:'event',event:{step:'connect-claude'}});
 f.emit({type:'prompt',key:'claude.checkup',request:'r',context:{reason:'unverified'}});f.driver.tick();
 assert.equal(f.messages[0].pass,false);assert.equal(f.messages[0].reason,'prompt:claude.checkup:at:connect-claude');
 assert.deepEqual(f.clicks,[]);
});
test('Finish without the answer card fails with the connection and files states',()=>{
 const f=fixture();f.emit({type:'installation-finish',connection:'loading',files:'skipped'});
 assert.equal(f.messages[0].reason,'finish-without-answer:connection-loading:files-skipped');assert.ok(codeShape.test(f.messages[0].reason));
});
const checking={type:'installation-finish',connection:'verified',files:'skipped',answerReceipt:null,checks:'checking',fileCount:null};
test('"Setup saved; checks remain" waits through Setup\'s own checks and passes on the later answer card',()=>{
 const f=fixture();f.emit({type:'event',event:{step:'sources'}});f.emit(checking);f.driver.tick();
 f.clock.now=9*60*1000;f.emit(checking);f.driver.tick();assert.equal(f.messages.length,0);assert.equal(f.driver.done,false);
 f.emit(prompt);f.emit(preview);f.setCard(preview);f.driver.tick();
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].pass,true);assert.deepEqual(f.clicks,[]);
});
test('Setup giving up on its finish checks stops with Setup\'s own reason and the last step',()=>{
 const f=fixture();f.emit({type:'event',event:{step:'sources'}});f.emit(checking);f.driver.tick();assert.equal(f.messages.length,0);
 f.clock.now=10*60*1000;f.emit({...checking,checks:'timeout'});
 assert.equal(f.messages[0].pass,false);assert.equal(f.messages[0].reason,'finish-checks-timeout:connection-verified:files-skipped:at:sources');
 assert.ok(codeShape.test(f.messages[0].reason));
});
test('finish checks that never report back stop only after the 30-minute window plus margin',()=>{
 const f=fixture();f.emit(checking);f.clock.now=33*60*1000;f.driver.tick();assert.equal(f.messages.length,0);
 f.clock.now=33*60*1000+1;f.driver.tick();
 assert.equal(f.messages[0].reason,'finish-checks-overdue:connection-verified:files-skipped');
});
test('an answer card raised during finish checks is never cut off by the finish wait',()=>{
 const f=fixture();f.emit(checking);f.emit(prompt);f.emit(preview);f.clock.now=30*60*1000;f.driver.tick();
 assert.equal(f.messages.length,0);f.setCard(preview);f.driver.tick();assert.equal(f.messages[0].pass,true);
});
test('a finish with checks waiting (nothing left to check) still fails as finish-without-answer',()=>{
 const f=fixture();f.emit({...checking,connection:'loading',checks:'waiting'});
 assert.equal(f.messages[0].reason,'finish-without-answer:connection-loading:files-skipped');
});
for(const provider of ['cloudflare'])test('a browser sign-in request fails the unattended run: '+provider,()=>{
 const f=fixture();f.emit({type:'operation-open',provider,view:provider,operation:'o',mode:'browser'});
 assert.equal(f.messages[0].pass,false);assert.equal(f.messages[0].reason,'browser-sign-in-requested:'+provider);
});
test('cached Claude account review uses the normal buttons once without switching accounts',()=>{
 const f=fixture();
 f.emit({type:'operation-open',provider:'claude',view:'claude',operation:'fixture-operation',request:'fixture-request',mode:'browser'});
 assert.equal(f.messages.length,0,'new cached-auth decision is reached without failing the run');
 f.driver.tick();f.driver.tick();assert.deepEqual(f.clicks,['provider']);
 f.emit({type:'claude-attempt',operation:'fixture-operation',actionId:'fixture-review',step:'signed-in'});
 f.driver.tick();f.driver.tick();assert.deepEqual(f.clicks,['provider','claude-continue']);
 assert.equal(f.messages.length,0);assert.equal(f.driver.done,false);
 f.emit({type:'operation-result',operation:'fixture-operation',result:'verified'});
 f.driver.tick();assert.deepEqual(f.clicks,['provider','claude-continue']);
});
test('an unattended Claude auth failure stops instead of launching login or choosing another account',()=>{
 const f=fixture();
 f.emit({type:'operation-open',provider:'claude',operation:'fixture-operation',request:'fixture-request',mode:'browser'});
 f.driver.tick();
 f.emit({type:'claude-attempt',operation:'fixture-operation',actionId:'fixture-failure',step:'failed'});
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].pass,false);
 assert.equal(f.messages[0].reason,'claude-not-signed-in');assert.deepEqual(f.clicks,['provider']);
});
test('engine stop screen fails at once with the last engine step',()=>{
 const f=fixture();f.emit({type:'event',event:{step:'create'}});f.emit({type:'event',event:{step:'stop'}});
 assert.equal(f.messages[0].reason,'engine-stop:at:stop');
});
test('doctor actions are approved once like an owner would',()=>{
 const f=fixture();f.emit({type:'prompt',key:'doctor.action',request:'d',context:{}});f.driver.tick();f.driver.tick();
 assert.deepEqual(f.clicks,['approve']);assert.equal(f.messages.length,0);
});
test('unlisted reason text is never echoed',()=>{
 const f=fixture();f.emit({type:'installation-finish',connection:'<script>',files:'x y'});
 assert.equal(f.messages[0].reason,'finish-without-answer:connection-unlisted:files-unlisted');
});
test('a prompt whose owner button never becomes usable fails after two minutes with its key',()=>{
 const f=fixture();f.blocked.add('approve');f.emit({type:'event',event:{step:'node'}});
 f.emit({type:'prompt',key:'windows.ready',request:'w',context:{}});f.driver.tick();assert.equal(f.messages.length,0);
 f.clock.now=60000;f.driver.tick();assert.equal(f.messages.length,0);
 f.clock.now=180001;f.driver.tick();assert.equal(f.messages[0].reason,'button-unavailable:windows.ready:at:node');assert.deepEqual(f.clicks,[]);
});
