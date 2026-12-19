const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname,'..');
const forms=require(path.join(root,'ui/setup-forms.js'));
const flow=require(path.join(root,'ui/flow.json')).solo;
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const run='1'.repeat(32),operation='2'.repeat(32);
const boot={type:'boot',run,build:'fixture-build',catalog:'3'.repeat(64),
  catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
  allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],
  readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,
    helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed costs']}};
const finish={type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'skipped',connection:'loading',answerReceipt:null};
function state(daily){return forms.reduce(forms.reduce(forms.initial(),boot),{...finish,...(daily?{daily}:{})});}
test('Finish renders the product-verified next run',()=>{
  const s=state({state:'on',nextRun:'2030-01-02T09:00:00.000Z'});
  assert.equal(s.view,'finish','real reducer accepted the product Finish');
  assert.match(forms.render(s,flow),/Daily updates[\s\S]*?Next run [^<]+Keep this PC on and signed in/);
  assert.doesNotMatch(forms.render(s,flow),/data-action="finish-fix-daily"/);
});
for(const daily of [undefined,{state:'attention',nextRun:null},{state:'paused',nextRun:null}])test('unverified daily state has an honest line and a working fix action '+(daily?.state||'missing'),()=>{
  const s=state(daily);assert.equal(s.view,'finish','real Finish decision reached');
  const page=forms.render(s,flow);assert.doesNotMatch(page,/Daily refresh scheduled[\s\S]*Next update/);
  assert.match(page,/data-action="daily-review"/);
  assert.equal(forms.actionMessage(s,'finish-fix-daily'),null);
  const review=forms.reduce(s,forms.actionMessage(s,'daily-review'));
  assert.match(forms.render(review,flow),/data-action="finish-fix-daily"/);
  assert.deepEqual(forms.actionMessage(review,'finish-fix-daily'),{type:'finish-reconnect',operation,provider:'daily'});
  const opening=forms.reduce(review,forms.actionMessage(review,'finish-fix-daily'));
  assert.equal(opening.reconnect,'daily');
});
test('on without a next time cannot produce a success line',()=>{
  const s=state({state:'on',nextRun:null});
  assert.ok(s.fault || s.view!=='finish','invalid proof decision reached');
});
test('native repair retains the checked host and uses the finished lifecycle',()=>{
  const host=read('source/setup-exe/VisualHost.cs'),entry=read('source/setup-exe/setup.ps1');
  assert.match(host,/CanReconnect\(string operation, string provider\)/,'real capability gate exists');
  assert.match(host,/provider == "daily"/);
  assert.match(entry,/Invoke-FinishedSetupFlow.*RepairDaily/);
});
test('choices disclose daily reads before approval',()=>{
  const onboarding=read('source/setup-exe/SetupOnboarding.cs');
  assert.match(onboarding,/\{ "choices",[^\n]*daily/i,'actual choices disclosure includes daily scope');
  assert.match(read('ui/setup-forms.js'),/new and changed files.*daily|daily.*new and changed files/i);
});

test('the real choices disclosure fits the authenticated boot catalogue',()=>{
  const choice=read('source/setup-exe/SetupOnboarding.cs').match(/\{ "choices", "([^\n"]+)"/)[1];
  const s=forms.reduce(forms.initial(),{...boot,catalogue:{...boot.catalogue,
    disclosures:[{digest:'a'.repeat(64),text:choice}]}});
  assert.equal(s.fault,null,'real boot catalogue decision reached');
});

test('daily repair preserves the Finish capability when the helper fails',()=>{
  const prior=state({state:'attention',nextRun:null});
  const s=forms.reduce(prior,forms.actionMessage(prior,'daily-review'));
  const click=forms.actionMessage(s,'finish-fix-daily');
  assert.equal(forms.reduce(s,{...click,operation:'4'.repeat(32)}),s,'stale Finish cannot repair');
  const starting=forms.reduce(forms.reduce(s,click),{...click,type:'finish-reconnect-started'});
  assert.equal(starting.view,'finish-wait');
  assert.equal(starting.finishedConnection.provider,'daily');
  const restored=forms.reduce(starting,{...click,type:'finish-reconnect-unavailable'});
  assert.equal(restored.proof.operation,operation);assert.equal(restored.view,'finish');
  assert.match(forms.render(restored,flow),/Review daily refresh/);
});

test('the new offline tests and native proof are required in the staged Windows gate',()=>{
  const map=JSON.parse(read('ci/copy-map.json')).files;
  for(const name of ['dailyfolder2-self-test.cjs','dailyfolder2-native-self-test.ps1','fixtures/dailyfolder2-native.cs'])
    assert.equal(map.filter(row=>row.source==='machine-prep/setup-exe/visual/tests/'+name).length,1);
  assert.match(read('tests/engine-visual-self-test.ps1'),/tests\/dailyfolder2-native-self-test\.ps1/);
});
