'use strict';
// Offline reducer/renderer probes; native logout/controller execution runs on Windows.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');
const id = c => c.repeat(32), digest = c => c.repeat(64);
function boot() {
  let s = forms.reduce(forms.initial(), {type:'boot', run:id('1'), build:'fixture', catalog:digest('2'),
    catalogue:{promptKeys:['setup.welcome','setup.name','cloudflare.account','google.choice'], disclosures:[{digest:digest('3'),text:'Fixture scope'}], doctorStates:[], reasons:[]},
    allowedOperations:[{operation:id('4'),provider:'claude',view:'claude',mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture cost']}});
  s = forms.reduce(s,{v:2,type:'hello-ack',run:id('1'),build:'fixture',catalog:digest('2'),lease:id('5'),nextSeq:1});
  assert.equal(s.fault,null,'production boot reached'); return s;
}
function claude(step='signed-in') {
  let s=boot();
  s=forms.reduce(s,{v:2,type:'operation-open',run:id('1'),lease:id('5'),seq:1,request:id('6'),operation:id('4'),provider:'claude',binding:digest('7'),mode:'browser'});
  assert.equal(s.operation.operation,id('4'),'real provider operation reached');
  return forms.reduce(s,{type:'claude-attempt',run:id('1'),operation:id('4'),actionId:id('8'),step});
}
test('Claude pauses after authentication for Continue or Use a different account',()=>{
  const s=claude(); assert.equal(s.fault,null);
  const html=forms.render(s,flow.solo);
  assert.match(html,/Signed in to Claude/);
  assert.match(html,/data-action="claude-continue"/);
  assert.match(html,/data-action="claude-switch"[^>]*>Use a different account</);
  for(const verb of ['continue','switch']) {
    const m=forms.actionMessage(s,'claude-'+verb,new Map());
    const next=forms.reduce(s,m);
    assert.equal(next.outbox.action,verb); assert.equal(next.outbox.actionId,id('8'));
    assert.equal(next.proof,null,'review grants no connection proof');
    assert.equal(forms.reduce(next,m).outbox,null,'duplicate action is suppressed');
  }
});
test('logout wait has no actionable Back, continue or switch; failure can only retry logout or defer',()=>{
  const waiting=claude('signing-out'); assert.equal(waiting.fault,null);
  assert.doesNotMatch(forms.render(waiting,flow.solo),/data-action="(?:claude-continue|claude-switch|navigation-back)"/);
  assert.equal(forms.actionMessage(waiting,'claude-continue',new Map()),null);
  const failed=claude('logout-failed'); assert.equal(failed.fault,null);
  const html=forms.render(failed,flow.solo);
  assert.match(html,/Try signing out again/); assert.doesNotMatch(html,/data-action="claude-continue"/);
});
function welcome() {
  const s=forms.reduce(boot(),{v:2,type:'prompt',run:id('1'),lease:id('5'),seq:1,request:id('6'),key:'setup.welcome',revision:1,binding:digest('7'),context:{scopeDigest:digest('3')}});
  assert.equal(s.pending.key,'setup.welcome','real welcome decision reached'); return s;
}
test('Back re-shows a saved screen without sending a reply or replaying its completed action',()=>{
  let s=welcome();
  s=forms.reduce(s,forms.actionMessage(s,'approve',new Map()));
  assert.equal(s.outbox.action,'approve','completed decision was actually submitted');
  s=forms.reduce(s,{v:2,type:'consumed',run:id('1'),lease:id('5'),seq:1,request:id('6'),outcome:'accepted'});
  assert.equal(s.view,'choices');
  assert.match(forms.render(s,flow.solo),/data-action="navigation-back"/);
  const choices=s.collection;
  s=forms.reduce(s,forms.actionMessage(s,'navigation-back',new Map()));
  assert.equal(s.outbox,null); assert.equal(s.collection,choices,'current saved state stays authoritative');
  assert.match(forms.render(s,flow.solo),/inert/);
  assert.match(forms.render(s,flow.solo),/Return to current step/);
  assert.equal(forms.actionMessage(s,'approve',new Map()),null,'completed approval cannot be resubmitted');
  const replay=forms.actionMessage(welcome(),'approve',new Map());
  s=forms.reduce(s,replay); assert.equal(s.outbox,null,'direct stale submit is blocked too');
  s=forms.reduce(s,forms.actionMessage(s,'navigation-forward',new Map()));
  assert.equal(s.collection,choices); assert.equal(s.outbox,null);
});
test('running operations suppress Back and host transitions close a previous-screen review',()=>{
  let s=welcome(); s=forms.reduce(s,forms.actionMessage(s,'approve',new Map()));
  s=forms.reduce(s,{v:2,type:'consumed',run:id('1'),lease:id('5'),seq:1,request:id('6'),outcome:'accepted'});
  s=forms.reduce(s,{type:'navigation-back'}); assert.notEqual(s.navigationIndex,null);
  s=forms.reduce(s,{type:'view',run:id('1'),key:'native-recovery',workTick:100});
  assert.equal(s.navigationIndex,null); assert.equal(s.outbox,null);
  assert.doesNotMatch(forms.render(s,{...flow.solo,workScreens:flow.workScreens}),/data-action="navigation-back"/);
  assert.equal(forms.reduce(s,{type:'navigation-back'}).outbox,null);
});
test('production Claude controller uses bounded supported logout before any new login, including cached sign-in',()=>{
  const source=fs.readFileSync(path.join(root,'source/setup-exe/SetupClaudeProcess.cs'),'utf8');
  const controller=source.slice(source.indexOf('internal sealed class ClaudeBrowserSignIn'));
  assert.match(controller,/Present\("signed-in", "continue,switch"/);
  assert.match(controller,/await signOut\(cancellation\)/);
  assert.match(controller,/Present\("logout-failed", "retry"/);
  const logout=source.slice(source.indexOf('public static async Task<bool> SignOut('),source.indexOf('public static async Task<string> Authenticate('));
  assert.match(logout,/"auth logout"/); assert.match(logout,/CancelAfter\(45000\)/);
  assert.match(logout,/await ReadStatus\(executable, deadline.Token\).*== 1/s);
  assert.doesNotMatch(logout,/File\.Delete|google|wrangler|Console\.Write/);
  const bridge=fs.readFileSync(path.join(root,'source/setup-exe/visual-bridge.ps1'),'utf8');
  const readiness=bridge.slice(bridge.indexOf('function Invoke-VisualClaudeReadiness'),bridge.indexOf('function Signal-VisualRuntimeNodeReady'));
  assert.ok(readiness.includes('Open-SetupProvider'),'real readiness path reached');
  assert.doesNotMatch(readiness,/Invoke-ClaudeAuthStatus \$Claude\) -eq 0\) \{ return \}/,'cached auth must reach account review');
});

test('new account actions keep the page trust boundary and reject stale attempt identities',()=>{
  const {validateMessage}=require('../contracts/reference.cjs');
  const s=claude();
  for(const action of ['continue','switch']) {
    const message=forms.actionMessage(s,'claude-'+action,new Map());
    assert.equal(validateMessage(message,{channel:'page',pageVerified:true}).ok,true);
    assert.equal(validateMessage(message,{channel:'control'}).ok,false);
    assert.equal(forms.reduce(s,{...message,actionId:id('9')}).outbox,null);
    assert.equal(forms.reduce(s,{...message,operation:id('9')}).outbox,null);
  }
  assert.equal(forms.reduce(claude('logout-failed'),{type:'claude-action',operation:id('4'),actionId:id('8'),action:'continue'}).outbox,null);
});

test('Back saves the submitted choices rather than the initial blank form',()=>{
  let s=welcome(); s=forms.reduce(s,forms.actionMessage(s,'approve',new Map()));
  s=forms.reduce(s,{v:2,type:'consumed',run:id('1'),lease:id('5'),seq:1,request:id('6'),outcome:'accepted'});
  const choices={schema:2,revision:1,displayName:'Example Brain',slug:'example',ocr:false,folderSelection:{mode:'skip'},answerModel:'built-in'};
  s=forms.reduce(s,{type:'collect',revision:1,choices});
  assert.equal(s.outbox.type,'collect','real choice collection was reached');
  assert.deepEqual(s.navigationHistory.at(-1).collection.draft,choices);
  assert.equal(s.navigationHistory.at(-1).outbox,null);
  assert.doesNotMatch(JSON.stringify(s.navigationHistory),/anthropicKeyText|sk-ant-/);
});

test('shipped native copies and Windows gates carry the account-switch implementation',()=>{
  const read=file=>fs.readFileSync(path.join(root,file),'utf8');
  assert.equal(read('source/setup-exe/SetupClaudeProcess.cs'),read('../SetupClaudeProcess.cs'));
  assert.equal(read('source/setup-exe/visual-bridge.ps1'),read('../visual-bridge.ps1'));
  for(const file of ['../VisualHost.cs','source/setup-exe/VisualHost.cs'])
    assert.match(read(file),/ControlJson.Enum\(message\["action"\], "closed", "retry", "continue", "switch"\)/);
  const copies=JSON.parse(read('ci/copy-map.json')).files;
  for(const file of ['acctswitch1204-self-test.cjs','acctswitch1204-native-self-test.ps1']) {
    assert.ok(copies.some(row=>row.source==='machine-prep/setup-exe/visual/tests/'+file));
    assert.ok(read('tests/engine-visual-self-test.ps1').includes(file));
  }
  const native=read('tests/acctswitch1204-native-self-test.ps1');
  assert.match(native,/public static bool Exited\(\) \{ return SetupClaudeProcess.AuthProcessesExited; \}/);
  assert.doesNotMatch(native,/\[SetupClaudeProcess\]::AuthProcessesExited/,'PowerShell can call only the fixture public wrapper');
});

test('unattended test builds review cached Claude auth without starting browser login',()=>{
  for(const file of ['../VisualHost.cs','source/setup-exe/VisualHost.cs']) {
    const source=fs.readFileSync(path.join(root,file),'utf8');
    const region=source.slice(source.indexOf('claudeSignIn = new ClaudeBrowserSignIn();'),source.indexOf('var signIn = claudeSignIn;'));
    assert.match(region,/#if SETUP_TEST/);
    assert.match(region,/TestSetup.Active != null/);
    assert.match(region,/SetupClaudeProcess.Status\(SetupClaudeProcess.FindClaude\(\)\) == 0/);
    assert.doesNotMatch(region,/Authenticate|auth login|SignOut/);
  }
});

test('saved prior prompts retain the submitted name and multi-account selection',()=>{
  for(const [key,context,values,selected] of [
    ['setup.name',{initial:'Initial Brain'},new Map([['displayName','Updated Brain']]),'Updated Brain'],
    ['cloudflare.account',{authAttempt:id('a'),page:1,totalPages:1,choices:[
      {id:id('b'),label:'Example account',accountId:id('c')},{id:id('d'),label:'Other account',accountId:id('e')}]},new Map([['account',id('d')]]),id('d')]
  ]) {
    let s=forms.reduce(boot(),{v:2,type:'prompt',run:id('1'),lease:id('5'),seq:1,request:id('6'),key,revision:1,binding:digest('7'),context});
    assert.equal(s.pending.key,key,'actual prompt decision reached');
    s=forms.reduce(s,forms.actionMessage(s,'submit',values));
    assert.equal(s.outbox.value,selected,'submitted answer reached the native outbox');
    const html=forms.render(s.navigationHistory.at(-1),flow.solo);
    assert.ok(html.includes('value="'+selected+'"'+(key==='cloudflare.account'?' checked':'')), 'previous screen reflects the chosen value');
  }
});
