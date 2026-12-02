'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
const {assertKitPackageIdentity,packageSections}=require('./kit-package-contract.cjs');
test('merged help behavior preserves all package checks, with reached mutation controls',()=>{
 const source=read('tests/fixtures/engine/start.ps1').replace(/\r\n/g,'\n');
 assert.equal(assertKitPackageIdentity(source),5);
 let reached=0;
 for(const text of Object.values(packageSections(source))) {
  assert.ok(text.length>100,'real reviewed package section reached');
  const mutated=source.replace(text,text.replace('\n','\n '));reached++;
  assert.notEqual(mutated,source);assert.throws(()=>assertKitPackageIdentity(mutated));
 }
 assert.equal(reached,5);
 assert.match(source,/function Get-PreparationResumePath/);
 assert.match(source,/function Get-StartMenuFolder/);
 assert.match(source,/function Save-OwnerSetupFiles/);
});
test('Google Finish reconnect, Google loading copy and Finish visual wrapper compose on the real reducer',()=>{
 const forms=require(path.join(root,'ui/setup-forms.js')),flow=JSON.parse(read('ui/flow.json'));
 const run='1'.repeat(32),operation='2'.repeat(32);
 const boot={type:'boot',run,build:'fixture',catalog:'3'.repeat(64),
  catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
  allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],
  readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed costs']}};
 const initial=forms.reduce(forms.initial(),boot);
 const finish={type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'loading',google:'pending',answerReceipt:null};
 const pending=forms.reduce(initial,finish);assert.equal(forms.viewKey(pending),'finish');
 const page=forms.render(pending,flow.solo);assert.match(page,/class="finish-page"/);assert.match(page,/finish-connect-google/);
 assert.doesNotMatch(page,/Your selected Google email, calendar and files are loading/);
 const click=forms.actionMessage(pending,'finish-connect-google');assert.equal(click.provider,'google');
 const opening=forms.reduce(forms.reduce(pending,click),{type:'finish-reconnect-started',operation,provider:'google'});
 assert.equal(forms.viewKey(opening),'google-open');assert.equal(opening.finishedConnection.proof.operation,operation);
 const loaded=forms.reduce(initial,{...finish,google:'verified'});assert.equal(forms.viewKey(loaded),'finish');
 assert.match(forms.render(loaded,flow.solo),/class="finish-page"[\s\S]*Your selected Google email, calendar and files are loading in the background\./);
});
test('18m regression files are staged and required by the isolated Windows gate',()=>{
 const rows=JSON.parse(read('ci/copy-map.json')).files,gate=read('tests/engine-visual-self-test.ps1');
 for(const file of ['integ18m-self-test.cjs','kit-package-contract.cjs','fixtures/kit-package-contract.json',
  'consolehelp-self-test.cjs','consolehelp-native-self-test.ps1','later-connect-self-test.cjs','visualfit-self-test.cjs','visualfit-native-self-test.ps1']) {
  const full='machine-prep/setup-exe/visual/tests/'+file;
  assert.equal(rows.filter(row=>row.source===full&&row.destination===full).length,1,file);
 }
 assert.ok(gate.indexOf("$env:BRAIN_NO_WRANGLER_LOGIN='1'")<gate.indexOf("& (Join-Path $PSHOME"));
 for(const file of ['consolehelp-native-self-test.ps1','visualfit-native-self-test.ps1'])
  assert.ok(gate.includes("'tests/"+file+"'"),file);
 const wrapper=read('tests/passkey-back-self-test.ps1');
 for(const file of ['integ18m-self-test.cjs','consolehelp-self-test.cjs','later-connect-self-test.cjs','visualfit-self-test.cjs']) assert.ok(wrapper.includes(file),file);
});
