'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const f=require(path.join(root,'ui/setup-forms.js')),flow=require(path.join(root,'ui/flow.json'));
const run='1'.repeat(32),operation='2'.repeat(32);
const boot={type:'boot',run,build:'fixture',catalog:'3'.repeat(64),catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
 allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture']}};
function finish(){const s=f.reduce(f.reduce(f.initial(),boot),{type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'verified',answerReceipt:null,checks:'checking',fileCount:null});assert.equal(s.proof.operation,operation,'bound Finish reached');return s;}
test('bank keys remain visible until saved and a correlated native browser opening arrives',()=>{
 let s=finish();s=f.reduce(s,f.actionMessage(s,'finish-open-bank',new Map()));
 s=f.reduce(s,{type:'bank-keys-ready',operation,environment:'production',environmentLocked:false,registered:false});
 assert.equal(s.bank.stage,'entry','key-entry decision reached');
 assert.match(f.render(s,flow.solo),/id="bankSecret"/);
 const stale=f.reduce(s,{type:'bank-browser-opening',operation:'9'.repeat(32)});
 assert.equal(stale,s,'unrelated browser request cannot hide the key form');
 assert.equal(f.reduce(s,{type:'bank-browser-opening',operation}),s,'unsaved keys cannot earn browser handoff');
 s=f.reduce(s,{type:'bank-keys-save',operation,environment:'production',registered:true});
 assert.equal(s.bank.stage,'saving');
 s=f.reduce(s,{type:'bank-keys-result',operation,outcome:'saved'});
 assert.equal(s.bank.stage,'saved');assert.match(f.render(s,flow.solo),/Bank keys saved/);
 s=f.reduce(s,{type:'bank-browser-opening',operation});
 assert.match(f.render(s,flow.solo),/browser-wait-page/);
 assert.equal(s.proof.answerReceipt,null,'opening never checks an answer');
 s=f.reduce(s,{type:'browser-return'});s=f.reduce(s,{type:'bank-keys-later',operation});
 assert.match(f.render(s,flow.solo),/data-finish-item="bank"/);
 assert.doesNotMatch(f.render(s,flow.solo),/Bank connected/);
});
test('new finish keeps the conditional thirty-minute explanation and all five answer fields',()=>{
 const html=f.render(finish(),flow.solo);assert.match(html,/up to 10 minutes/);assert.match(html,/background/);
 const source=fs.readFileSync(path.join(root,'ui/setup-forms.js'),'utf8');
 for(const field of ['figurePeriod','coverage','gaps','estimates','sourceCheck'])assert.ok(source.includes('proof.'+field));
 assert.doesNotMatch(html,/\b(?:high|medium|low) confidence\b|\d+%/i);
});
test('native copy fixture declares the bank-save guard used by the actual extracted capability method',()=>{
 const source=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
 const method=source.slice(source.indexOf('private bool CanReconnect('),source.indexOf('private void OpenFinishedAddress('));
 assert.match(method,/!bankSaving/,'actual capability guard reached');
 const fixture=fs.readFileSync(path.join(root,'tests/fixtures/browseropen2-copy-native.cs'),'utf8');
 assert.match(fixture,/bool [^;]*\bbankSaving\b/);
});
