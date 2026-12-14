'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const forms=require(path.join(root,'ui/setup-forms.js')),app=require(path.join(root,'ui/app.js')),flow=require(path.join(root,'ui/flow.json'));
const run='1'.repeat(32),lease='2'.repeat(32),digest='3'.repeat(64),attempt='4'.repeat(16);
const boot={type:'boot',run,build:'offline-timing',catalog:digest,catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}};
function start(){let s=forms.reduce(forms.initial(),boot);s=forms.reduce(s,{v:2,type:'hello-ack',run,lease,build:boot.build,catalog:digest,nextSeq:1});s={...s,creationApproved:true};s=forms.reduce(s,{v:2,type:'status',run,lease,operation:'creation',state:'running',reason:'none',workTick:1});assert.equal(s.fault,null,'reached accepted creation status');assert.ok(s.engineWork);return s;}
const row=(extra={})=>({schema:1,attempt,span:1,parent:0,step:'storage',startMs:1000,endMs:null,elapsedMs:null,items:null,status:'running',...extra});
const timing=(s,r,extra={})=>forms.reduce(s,{type:'creation-timing',run,receipt:r,...extra});
const render=s=>forms.render(s,{...flow.solo,workScreens:flow.workScreens});
test('paired creation receipts display observed duration without approving completion',()=>{
 const s=start(),running=timing(s,row());assert.equal(running.creationTiming.rows.length,1);
 assert.match(render(running),/Creating storage — in progress/);
 const done=timing(running,row({endMs:121000,elapsedMs:120000,items:2,status:'done'}));
 assert.match(render(done),/Creating storage — done in 2 min/);
 assert.deepEqual(done.workDone,s.workDone);assert.equal(done.proof,s.proof);assert.equal(done.outbox,null);
 assert.equal(done.view,s.view);assert.equal(done.fault,null);
});
test('stale, malformed, unmatched and repeated timing receipts reach the reducer without changing state',()=>{
 const s=start(),running=timing(s,row());assert.ok(running.creationTiming,'reached valid timing decision');
 const bad=[row({step:'unreviewed'}),row({parent:1}),row({span:2,status:'done',endMs:3,elapsedMs:2}),row({span:2,parent:99}),row({span:1,status:'running'}),{...row(),privateText:'ignored'}];
 for(const value of bad)assert.equal(timing(running,value),running);
 assert.equal(timing(running,row({span:2}),{run:'5'.repeat(32)}),running);
 const done=timing(running,row({status:'done',endMs:121000,elapsedMs:120000}));assert.ok(done!==running);
 assert.equal(timing(done,row({status:'done',endMs:121000,elapsedMs:120000})),done);
});
test('timing and early Claude progress coexist in the real reducer and checklist',()=>{
 let s=start();s=forms.reduce(s,{type:'claude-preparation',run,state:'running'});s=timing(s,row());
 assert.equal(s.claudePreparation,'running');assert.equal(s.creationTiming.rows.length,1);assert.equal(s.fault,null);
 assert.match(render(s),/Measured setup steps/);
});
for (const step of ['first-files-load','first-index']) test('a recovered load clears the warning for ' + step,()=>{
 const first=row({step}),running=timing(start(),first);
 const failed=timing(running,{...first,status:'failed',endMs:2000,elapsedMs:1000});
 assert.equal(failed.creationTiming.rows[0].status,'failed','the real first-file timing decision was reached');
 assert.match(render(failed),/Setup will try again in the background/);
 assert.doesNotMatch(render(failed),/stopped after|Reopen Setup/);
 const retry=timing(failed,{...first,span:2});
 const done=timing(retry,{...first,span:2,status:'done',endMs:2000,elapsedMs:1000});
 assert.match(render(done),/done in/);
 assert.doesNotMatch(render(done),/try again|stopped after|Reopen Setup/);
});
test('real page receiver accepts timing and repaints the current checklist',()=>{
 const nodes=new Map();let receive;const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
 app.bindPage({document:{getElementById:get,querySelectorAll(){return [];},addEventListener(){}},webview:{postMessage(){},addEventListener(_type,fn){receive=fn;}},forms,crypto:{},clock:()=>1000,interval(){},FormData:Map});
 const send=data=>receive({data});send({...boot,flow});send({v:2,type:'hello-ack',run,lease,build:boot.build,catalog:digest,nextSeq:1});
 send({type:'view',run,key:'create',workTick:1});
 send({type:'creation-timing',run,receipt:row()});
 assert.match(get('screen').innerHTML,/Creating storage — in progress/);
 send({type:'creation-timing',run,receipt:row({status:'done',endMs:121000,elapsedMs:120000})});
 assert.match(get('screen').innerHTML,/Creating storage — done in 2 min/);
});
test('native terminal and captured-stderr boundaries relay fixed timing frames only',()=>{
 const read=f=>fs.readFileSync(path.join(root,'source/setup-exe',f),'utf8');
 assert.match(read('VisualHost.cs'),/SetupCreationTiming.Parse\(line\)/);
 assert.match(read('VisualHost.cs'),/engineOutput == output && !recovering/);
 assert.match(read('setup-control.ps1'),/while \(-not \$child.WaitForExit\(150\)\) \{ Receive-SetupTimingLines/);
 assert.match(read('setup-control.ps1'),/\$Line.Length -le 128/);
 assert.match(read('SetupHelp.cs'),/internal static class SetupCreationTiming/);
});
