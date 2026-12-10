'use strict';
// Offline real reducer/page adapter checks; no processes, endpoints or browser.
const {test}=require('node:test'), assert=require('node:assert/strict'), path=require('node:path'), fs=require('node:fs');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const f=require(path.join(root,'ui/setup-forms.js')), app=require(path.join(root,'ui/app.js')), flow=require(path.join(root,'ui/flow.json'));
const id=c=>c.repeat(32), dig=c=>c.repeat(64), run=id('1'),lease=id('2'),request=id('3'),operation=id('4'),binding=dig('5');
const boot={type:'boot',run,build:'offline',catalog:dig('6'),catalogue:{promptKeys:['model.choice','google.choice','passkey.start','connection.preview'],disclosures:[{digest:dig('7'),text:'Fixture cost'}],doctorStates:[],reasons:[]},allowedOperations:[],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture cost']}};
const hello={v:2,type:'hello-ack',run,lease,build:boot.build,catalog:boot.catalog,nextSeq:1};
const cat={...flow.solo,workScreens:flow.workScreens};
function start(){return f.reduce(f.reduce(f.reduce(f.initial(),boot),{type:'clock',now:1000}),hello);}
function prompt(key,context){return f.reduce(start(),{v:2,type:'prompt',run,lease,seq:1,request,key,revision:1,binding,context});}
const keyState=()=>prompt('model.choice',{costRevision:dig('7')});
const finish=()=>f.reduce({...f.reduce(f.initial(),{...boot,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]}),verifiedAnswer:id('a'),now:1000},{type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'indexed',checks:'done',fileCount:2,connection:'verified',google:'verified',answerReceipt:id('a')});
function op(view,provider=view){let s=start();if(view==='plan')s={...s,account:{accountId:id('8'),authAttempt:id('9'),label:'Fixture account'}};s=f.reduce(s,{type:'operations',run,allowedOperations:[{operation,provider,view,mode:'browser'}]});s=f.reduce(s,{v:2,type:'operation-open',run,lease,seq:1,request,operation,provider,binding,mode:'browser'});assert.equal(s.operation.operation,operation,'operation reached');if(view==='claude')s=f.reduce(s,{type:'provider-open',operation});return s;}
function page(){const nodes=new Map(),events={},sent=[],timers=[];let receive;const node=id=>{if(!nodes.has(id))nodes.set(id,{value:'',disabled:false,hidden:false,textContent:'',innerHTML:'',focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};app.bindPage({document:{getElementById:node,addEventListener:(t,fn)=>events[t]=fn},forms:f,webview:{addEventListener:(_,fn)=>receive=fn,postMessage:m=>sent.push(structuredClone(m))},crypto:{getRandomValues:b=>b.fill(1)},clock:()=>1000,interval(){},timeout:(fn,ms)=>timers.push({fn,ms}),FormData:class{get(){return null;}}});return {node,events,sent,timers,send:m=>receive({data:m}),click(action){const b={disabled:false,type:'button',dataset:{action}};events.click({target:{closest:sel=>sel==='button[data-action]'?b:null}});}};}

test('Finish exposes Check again and focus/manual actions reach one bound refresh',()=>{
 const s=finish(); assert.equal(f.viewKey(s),'finish','real finish decision reached');
 assert.match(f.render(s,cat),/data-action="finish-check-again"[^>]*>Check again/);
 for(const trigger of ['click','focus']) {
  const p=page();p.send({...boot,flow,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
  p.send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',checks:'timeout',fileCount:null,connection:'loading',google:'pending',answerReceipt:null});
  assert.match(p.node('screen').innerHTML,/First files/,'pending finish painted');
  if(trigger==='click')p.click('finish-check-again');else p.send({type:'finish-focus',operation});
  assert.deepEqual(p.sent.at(-1),{type:'finish-reconnect',operation,provider:'refresh'});
  const n=p.sent.length;p.click('finish-check-again');p.send({type:'finish-focus',operation});
  assert.equal(p.sent.length,n,'duplicate triggers cannot launch concurrent checks');
 }
});
test('Get help row opens the existing local panel; unavailable help is hidden',()=>{
 const p=page();p.send({...boot,flow,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
 p.send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'loading',google:'pending',answerReceipt:null});
 assert.match(p.node('screen').innerHTML,/Review with Get help/,'row decision reached');
 p.click('help-panel');assert.equal(p.node('help-panel').hidden,false);assert.match(p.node('help-panel').innerHTML,/id="help-title"/);
 const unavailable={...finish(),boot:{...boot,readiness:{...boot.readiness,helpNoteVersion:null}}};
 assert.doesNotMatch(f.render(unavailable,cat),/Review with Get help/);
});
test('bank row opens the bound Brain page without collecting bank credentials',()=>{
 let s=finish();s=f.reduce(s,f.actionMessage(s,'finish-review-bank',new Map()));
 assert.deepEqual(s.outbox,{type:'finish-review-bank',operation},'bank action decision reached');
 assert.equal(s.bank,null);assert.equal(s.browserStep.kind,'bank');
 s=f.reduce(s,{type:'bank-open-result',operation,outcome:'done'});
 assert.equal(s.bankRequested,null);assert.equal(s.error,null);
 for(const file of ['source/setup-exe/VisualHost.cs','../VisualHost.cs']){
  const text=fs.readFileSync(path.join(root,file),'utf8');
  const route=text.slice(text.indexOf('case "finish-review-bank":'),text.indexOf('case "finish-open-bank":'));
  assert.match(route,/OpenFinishedBank\(\(string\)message\["operation"\]\)/);
  assert.doesNotMatch(route,/ShowBankKeys/);
 }
});
test('key-page Copy link uses native clipboard and acknowledges Copied for exactly two seconds',()=>{
 let s=keyState();s=f.reduce(s,{type:'external-browser',kind:'model'});s=f.reduce(s,{type:'clock',now:11000});
 s=f.reduce(s,f.actionMessage(s,'browser-copy',new Map()));assert.equal(s.outbox.type,'setup-browser-copy','copy decision reached');
 s=f.reduce(s,{type:'setup-browser-copy-result',kind:'model',request,operation:null,outcome:'done'});
 assert.match(f.render(s,cat),/>Copied<\/button>/);
 s=f.reduce(s,{type:'clock',now:12999});assert.match(f.render(s,cat),/>Copied<\/button>/);
 s=f.reduce(s,{type:'clock',now:13000});assert.doesNotMatch(f.render(s,cat),/>Copied<\/button>/);
 for(const file of ['source/setup-exe/VisualHost.cs','../VisualHost.cs']){
  const text=fs.readFileSync(path.join(root,file),'utf8');
  assert.match(text,/Clipboard.SetText\(target.AbsoluteUri\)/);
 }
 assert.match(flow.solo['model.choice'].now,/why|write answers/i);
});
test('native focus and refresh use the finished lifecycle, scoped to the live operation',()=>{
 for(const file of ['source/setup-exe/VisualHost.cs','../VisualHost.cs']){
  const text=fs.readFileSync(path.join(root,file),'utf8');
  assert.match(text.slice(text.indexOf('Activated +='),text.indexOf('Deactivate +=')),/finish-focus/);
  assert.match(text,/provider == "refresh"/);assert.match(text,/reconnect == "refresh"/);
 }
 const ps=fs.readFileSync(path.join(root,'source/setup-exe/setup.ps1'),'utf8');
 assert.match(ps,/BRAIN_SETUP_RECONNECT -ceq 'refresh'/);
});
test('blocked WebView clipboard falls back to the native host with no page-supplied text',async()=>{
 const p=page();p.send({...boot,flow,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
 p.send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'loading',google:'pending',answerReceipt:null});
 assert.match(p.node('screen').innerHTML,/Copy question:/,'actual copy buttons painted');
 p.click('finish-copy-question-0');await Promise.resolve();await Promise.resolve();
 assert.deepEqual(p.sent.at(-1),{type:'finish-copy-text',operation,kind:'question-0'});
 p.send({type:'finish-text-copy-result',operation,kind:'question-0',outcome:'done'});
 assert.match(p.node('finish-copy-status').textContent,/Copied/);
 assert.equal(p.timers.at(-1).ms,2000);p.timers.at(-1).fn();
 for(const file of ['source/setup-exe/VisualHost.cs','../VisualHost.cs']){
  const text=fs.readFileSync(path.join(root,file),'utf8');assert.match(text,/case "finish-copy-text":/);
  assert.match(text,/Clipboard.SetText\(value\)/);
 }
});
test('refresh failure restores Finish and a later receipt repaints only proved rows',()=>{
 const initial=finish();let s=f.reduce(initial,f.actionMessage(initial,'finish-check-again'));
 assert.equal(s.outbox.provider,'refresh','refresh decision reached');
 s=f.reduce(s,{type:'finish-reconnect-started',operation,provider:'refresh'});
 assert.equal(s.finishedConnection.proof,initial.proof);
 const stale=f.reduce(s,{type:'finish-reconnect-unavailable',operation:id('9'),provider:'refresh'});
 assert.equal(stale,s,'stale helper cannot restore another installation');
 const failed=f.reduce(s,{type:'finish-reconnect-unavailable',operation,provider:'refresh'});
 assert.equal(f.viewKey(failed),'finish');assert.equal(failed.proof,initial.proof);
 assert.match(f.render(failed,cat),/Setup could not check progress just now/);
 const next=id('b');s=f.reduce(s,{type:'operations',run,allowedOperations:[{operation:next,view:'finish',provider:'brain',mode:'browser'}]});
 s=f.reduce(s,{type:'installation-finish',run,operation:next,hostname:'brain.example.invalid',files:'indexed',checks:'waiting',fileCount:3,connection:'verified',google:'verified',answerReceipt:null});
 assert.equal(f.viewKey(s),'finish');const html=f.render(s,cat);
 assert.match(html,/data-finish-item="files"[\s\S]*?Verified: [\s\S]*?First files loaded: 3/);
 assert.match(html,/data-finish-item="answer"[\s\S]*?Pending:/);
 assert.equal(s.verifiedAnswer,null,'a successful refresh cannot invent owner answer approval');
});
test('native clipboard failures and stale acknowledgements never announce Copied',async()=>{
 const p=page();p.send({...boot,flow,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
 p.send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'loading',answerReceipt:null});
 p.click('finish-copy-question-1');await Promise.resolve();
 assert.equal(p.sent.at(-1).type,'finish-copy-text','native copy decision reached');
 p.send({type:'finish-text-copy-result',operation:id('9'),kind:'question-1',outcome:'done'});
 assert.doesNotMatch(p.node('finish-copy-status').textContent,/Copied/);
 p.send({type:'finish-text-copy-result',operation,kind:'question-1',outcome:'failed'});
 assert.doesNotMatch(p.node('finish-copy-status').textContent,/Copied/);assert.equal(p.timers.length,0);
});
