'use strict';
// Offline: real reducer and page receiver, injected monotonic clock, no browser.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json')));
const id = c => c.repeat(32), digest = c => c.repeat(64);
const run = id('1'), lease = id('2'), operation = id('3'), request = id('4'), binding = digest('5');
const boot = { type:'boot', run, build:'fixture-build', catalog:digest('6'),
  catalogue:{promptKeys:['passkey.start', 'google.choice'], disclosures:[], doctorStates:[], reasons:[]},
  allowedOperations:[], readiness:{publisherVerified:false, insuranceVerified:false, technicalReview:null,
    helpNoteVersion:1, certificateNoteVersion:null, welcomeCosts:['Fixture cost']} };
const hello = {v:2,type:'hello-ack',run,lease,build:boot.build,catalog:boot.catalog,nextSeq:1};
const question = {v:2,type:'prompt',run,lease,seq:1,request,key:'passkey.start',revision:1,binding,
  context:{hostname:'brain.example.invalid',attempt:id('7')}};
const catalogue = {...flow.solo, workScreens:flow.workScreens};
function page() {
  const field={disabled:false}; const nodes = new Map(), sent = []; let receive, submit, clockTick, now=1000;
  const get = key => {
    if (!nodes.has(key)) nodes.set(key, {innerHTML:'',textContent:'',hidden:false, focus(){},addEventListener(){},
      querySelector(selector){return key==='screen' && selector==='form[data-form] > fieldset'?field:null;},querySelectorAll(){return [];}});
    return nodes.get(key);
  };
  app.bindPage({document:{getElementById:get,addEventListener(type,fn){if(type==='submit')submit=fn;}},forms,
    webview:{addEventListener(_,fn){receive=fn;},postMessage(m){sent.push(m);}},
    crypto:{getRandomValues:bytes=>bytes.fill(1)},clock:()=>now,interval(fn){clockTick=fn;},
    FormData:class { get(){return null;} }});
  return {sent,get,field,send:m=>receive({data:m}),tick:n=>{now=n;clockTick();},click(action='open'){
    const button={disabled:false,dataset:{action}};
    const form={dataset:{form:'prompt'},closest(){return this;},querySelector(){return button;},querySelectorAll(){return [];}};
    submit({preventDefault(){},target:form,submitter:button});
  }};
}
function waiting(provider) {
  let s=forms.reduce(forms.initial(),boot);
  s=forms.reduce(s,{type:'clock',now:1000}); s=forms.reduce(s,hello);
  s=forms.reduce(s,{type:'operations',run,allowedOperations:[{operation,provider,view:provider==='brain'?'passkey':'google',mode:'browser'}]});
  s=forms.reduce(s,{v:2,type:'operation-open',run,lease,seq:1,request,operation,provider,binding,mode:'browser'});
  assert.equal(s.operation.operation,operation,'real operation decision reached');
  return s;
}
const launch = status => ({type:'browser-launch',run,operation,request,binding,status});
test('passkey click paints opening feedback immediately and sends exactly one leased reply',()=>{
  const p=page();p.send({...boot,flow});p.send(hello);p.send(question);p.click();
  assert.equal(p.sent.filter(m=>m.type==='reply').length,1,'submission reached');
  assert.equal(p.field.disabled,true,'button is disabled by its fieldset in the real page adapter');
  assert.match(p.get('submission-status').textContent,/Opening your Brain's sign-in page in your browser\.\.\. This can take up to 30 seconds the first time\./);
  p.click(); assert.equal(p.sent.filter(m=>m.type==='reply').length,1);
});
for(const provider of ['brain','google']) {
  test(provider+' hand-off offers exact native link at 10 seconds without treating dispatch as verification',()=>{
    let s=waiting(provider);s=forms.reduce(s,launch('opening'));
    assert.equal(s.fault,null);assert.equal(s.browserLaunch.status,'opening');
    assert.doesNotMatch(forms.render(s,catalogue),/Open it yourself/);
    s=forms.reduce(s,{type:'clock',now:10999}); assert.doesNotMatch(forms.render(s,catalogue),/Open it yourself/);
    s=forms.reduce(s,{type:'clock',now:11000}); assert.match(forms.render(s,catalogue),/Open it yourself/);
    assert.match(forms.render(s,catalogue),/Copy link/);assert.equal(s.proof,null);
    assert.match(forms.render(s,catalogue),/data-action="reopen"[^>]* disabled/,'no repeat launch while Windows is opening');
    s=forms.reduce(s,forms.actionMessage(s,'copy-link',{},id('9')));
    assert.equal(s.outbox.action,'copy-link');assert.equal(s.outbox.binding,binding);
    assert.equal(s.outbox.request,request);assert.equal(s.outbox.operation,operation);
    s=forms.reduce(s,launch('dispatched')); assert.match(forms.render(s,catalogue),/Open it yourself/);
    assert.equal(s.proof,null,'shell dispatch is not sign-in proof');
  });
  test(provider+' launch failure immediately exposes manual fallback, stale launch cannot alter it',()=>{
    let s=waiting(provider);s=forms.reduce(s,launch('failed'));
    assert.match(forms.render(s,catalogue),/Open it yourself/,'failed dispatch decision reached');
    const before=s.browserLaunch;s=forms.reduce(s,{...launch('opening'),operation:id('9')});
    assert.equal(s.browserLaunch,before);
    s=forms.reduce(s,{v:2,type:'operation-result',run,lease,request,operation,binding,result:'cancelled',reason:'cancelled'});
    s=forms.reduce(s,launch('failed'));assert.equal(s.browserLaunch,null);assert.equal(s.operation,null);
  });
}
test('real page repaints fallback when the clock crosses ten seconds',()=>{
  const p=page();p.send({...boot,flow});p.tick(1000);p.send(hello);
  p.send({type:'operations',run,allowedOperations:[{operation,provider:'google',view:'google',mode:'browser'}]});
  p.send({v:2,type:'operation-open',run,lease,seq:1,request,operation,provider:'google',binding,mode:'browser'});
  p.send(launch('opening'));p.tick(10999);assert.doesNotMatch(p.get('screen').innerHTML,/Open it yourself/);
  p.tick(11000);assert.match(p.get('screen').innerHTML,/Open it yourself/);
});
test('native launch is awaited off the UI thread and keeps the exact URI out of page messages',()=>{
  const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
  const provider=fs.readFileSync(path.join(root,'source/setup-exe/ProviderSurface.cs'),'utf8');
  assert.ok(host.includes('var opening = OpenBrowserAsync();'),'real URL-known branch uses asynchronous launcher');
  const opened=host.indexOf('var opening = OpenBrowserAsync();');
  assert.ok(host.indexOf('done.TrySetResult(true);',opened)<host.indexOf('if (await opening)',opened),'navigation acknowledgement precedes slow shell completion');
  assert.match(provider,/internal sealed class BrowserDispatch/);
  assert.match(provider,/SetApartmentState\(ApartmentState.STA\)/);
  assert.match(host,/type = "browser-launch"/);
  assert.ok(host.includes('if (BrowserState != null) return;'),'production failure keeps the trusted page Copy link button visible');
  assert.doesNotMatch(host.slice(host.indexOf('type = "browser-launch"'),host.indexOf('type = "browser-launch"')+250),/AbsoluteUri|uri =/);
});

test('Google choice click disables its form and gives immediate opening feedback once',()=>{
  const p=page();p.send({...boot,flow});p.send(hello);
  p.send({...question,key:'google.choice',context:{manifestIdentity:digest('8')}});p.click();
  assert.equal(p.sent.filter(m=>m.type==='reply').length,1,'Google choice decision reached');
  assert.equal(p.field.disabled,true);
  assert.match(p.get('submission-status').textContent,/Opening Google sign-in in your browser/);
  p.click();assert.equal(p.sent.filter(m=>m.type==='reply').length,1);
});
test('Google reconnect immediately acknowledges the Finish action and cannot start twice',()=>{
  const answerReceipt=id('a');
  let s=forms.reduce(forms.initial(),{...boot,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
  s=forms.reduce({...s,verifiedAnswer:answerReceipt},{type:'installation-finish',run,operation,hostname:'brain.example.invalid',
    files:'indexed',checks:'done',fileCount:2,connection:'verified',google:'pending',answerReceipt});
  assert.equal(s.view,'finish','checked Finish decision reached');
  const reconnect={type:'finish-reconnect',operation,provider:'google'};
  s=forms.reduce(s,reconnect);assert.equal(s.outbox.type,'finish-reconnect');
  assert.match(forms.submissionStatus(s),/Opening Google sign-in in your browser/);
  s=forms.reduce(s,reconnect);assert.equal(s.outbox,null,'repeat reconnect emits no second request');
});
