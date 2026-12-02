'use strict';
// Offline integration probes against the real reducer, receiver, and kit source.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const forms=require(path.join(root,'ui/setup-forms.js')),app=require(path.join(root,'ui/app.js'));
const flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const run='1'.repeat(32),lease='2'.repeat(32),accountId='3'.repeat(32),scope='4'.repeat(64),cost='5'.repeat(64);
const choices={schema:2,revision:1,displayName:'Sample Brain',slug:'sample',ocr:false,folderSelection:{mode:'skip'},answerModel:'built-in'};
const boot={type:'boot',run,build:'offline',catalog:scope,
  catalogue:{promptKeys:['creation.resume','cloudflare.paid','host.approve'],disclosures:[{digest:scope,text:'Sample scope'},{digest:cost,text:'Sample costs'}],doctorStates:[],reasons:[]},allowedOperations:[],
  readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}};
function ready(){let s=forms.reduce(forms.initial(),boot);s=forms.reduce(s,{v:2,type:'hello-ack',run,lease,build:'offline',catalog:scope,nextSeq:1});assert.equal(s.lease,lease);return s;}
function prompt(key,context,seq=1,revision=1){return {v:2,type:'prompt',run,lease,seq,request:String(seq+5).repeat(32),key,revision,binding:scope,context};}
function consume(s,p,action){const {context,...reply}=p;s=forms.reduce(s,{...reply,type:'submit',action,value:true});return forms.reduce(s,{v:2,type:'consumed',run,lease,seq:p.seq,request:p.request,outcome:'accepted'});}

for(const matches of [true,false])test('Finish before sign-in waits for the current matching account approval: '+matches,()=>{
 let s={...ready(),view:'working',approvedChoices:choices,approvedReview:{binding:scope}};
 const p=prompt('creation.resume',{accountId,choicesDigest:scope,scopeDigest:scope});
 s=forms.reduce(s,p);assert.equal(s.pending?.key,'creation.resume','real cold-resume decision reached');
 assert.match(forms.render(s,flow.solo),/Finish creating your Brain/);
 s=consume(s,p,'approve');assert.notEqual(s.creationApproved,true);assert.equal(s.outbox,null);
 s=forms.reduce(s,{v:2,type:'lease-ready',run,lease,nextSeq:2});
 const current=matches?accountId:'a'.repeat(32),authAttempt='b'.repeat(32);
 s={...s,account:{accountId:current,authAttempt,label:'Sample account'}};
 const paid=prompt('cloudflare.paid',{accountId:current,authAttempt,label:'Sample account',costRevision:cost},2);
 s=forms.reduce(s,paid);assert.equal(s.pending?.key,'cloudflare.paid','current account decision reached');
 s=consume(s,paid,'paid');assert.equal(s.creationApproved===true,matches);
});

const restored={type:'creation-restored',run,accountId,hostname:'sample.example.invalid',planDigest:scope,revision:1};
for(const mismatch of [null,'accountId','hostname','planDigest','revision'])test('restoration retains every address binding: '+mismatch,()=>{
 let s=forms.reduce(ready(),restored);assert.equal(s.fault,null,'typed restoration decision reached');assert.equal(s.paid,null);
 const context={accountId,hostname:restored.hostname,planDigest:scope};
 if(mismatch && mismatch!=='revision')context[mismatch]=mismatch==='hostname'?'other.example.invalid':mismatch==='accountId'?'a'.repeat(32):'b'.repeat(64);
 s=forms.reduce(s,prompt('host.approve',context,1,mismatch==='revision'?2:1));
 if(mismatch){assert.equal(s.fault,'protocol');assert.equal(s.pending,null);assert.equal(s.outbox,null);}
 else {assert.equal(s.pending?.key,'host.approve');assert.match(forms.render(s,flow.solo),/sample.example.invalid/);assert.equal(s.outbox,null);}
});
test('real page receiver carries the typed restoration to explicit address approval',()=>{
 const nodes=new Map();let receive;const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:false,focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
 app.bindPage({document:{getElementById:get,addEventListener(){}},forms,webview:{addEventListener(_,f){receive=f;},postMessage(){}},crypto:{getRandomValues:b=>b.fill(1)},clock:()=>1000,interval(){}});
 for(const data of [{...boot,flow},{v:2,type:'hello-ack',run,lease,build:'offline',catalog:scope,nextSeq:1},restored,prompt('host.approve',{accountId,hostname:restored.hostname,planDigest:scope})])receive({data});
 assert.match(get('screen').innerHTML,/sample.example.invalid/,'actual page receiver reaches the reviewed address');
 const broker=read('source/setup-exe/SetupBroker.cs');assert.match(broker,/case "creation-restored":/);
});
test('retry validates the saved folder then asks for proof before starting a child',()=>{
 const kit=read('tests/fixtures/engine/steps.ps1');
 const body=kit.slice(kit.indexOf('function Invoke-VisualCreationStage('),kit.indexOf('function Complete-SetupModel('));
 assert.ok(body.includes('Read-SetupSavedState'),'actual saved-state stage reached');
 const folder=body.indexOf('Get-SetupSavedFolder $saved'),proof=body.indexOf('Get-SetupCreationStatus $saved'),child=body.indexOf('Invoke-SetupCommand $saved.arguments');
 assert.ok(folder>=0 && child>=0,'folder and child decisions reached');assert.ok(proof>folder && proof<child);
 assert.doesNotMatch(body,/catch \{ \$saved=\$null \}/);
});
test('all creation estimate copy is 15–30 minutes through the actual renderer',()=>{
 let reached=0;
 for(const [key,value] of Object.entries({...flow.solo,...flow.workScreens}))if(['creation.resume','create'].includes(key)){
  reached++;assert.equal(value.time,'Usually 15–30 minutes',key);
 }
 assert.equal(reached,2);
 const s=forms.reduce({...ready(),view:'working',creationApproved:true},{type:'engine-progress',step:'create',completed:[]});
 assert.ok(s.engineWork,'real creation-work decision reached');
 assert.match(forms.render(s,{...flow.solo,workScreens:flow.workScreens}),/Usually 15–30 minutes/);
 assert.doesNotMatch(JSON.stringify(flow),/Usually 10[–-]20 minutes/);
});
test('the accepted source hashes, fixtures and 18i package pins agree with the supplied kit',()=>{
 const kit=process.env.RESUME_SOURCES_KIT;assert.ok(kit,'explicit kit decision reached');
 const pins=JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
 for(const name of ['start.ps1','steps.ps1']){const bytes=fs.readFileSync(path.join(kit,name));assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),pins[name].sha256);assert.deepEqual(bytes,fs.readFileSync(path.join(root,'tests/fixtures/engine',name)));}
 if(process.env.INTEG18J_BASE_START)assert.deepEqual(fs.readFileSync(path.join(kit,'start.ps1')),fs.readFileSync(process.env.INTEG18J_BASE_START));
});
test('new suites remain in the bundle map and native gate',()=>{
 const rows=JSON.parse(read('ci/copy-map.json')).files;
 for(const file of ['createdone-self-test.cjs','createdone-self-test.ps1','resume-sources-self-test.cjs','resume-sources-self-test.ps1','integ18j-self-test.cjs'])assert.ok(rows.some(r=>r.source==='machine-prep/setup-exe/visual/tests/'+file),file);
 const gate=read('tests/engine-visual-self-test.ps1');for(const name of ['createdone','resume-sources'])assert.ok(gate.includes("'tests/"+name+"-self-test.ps1'"),name);
});
test('Windows and Node inventories retain all eleven exact engine exit sites',()=>{
 const native=read('tests/engine-exit-self-test.ps1'),node=read('tests/engine-exit-self-test.cjs');
 let reached=0;
 for(const [name,file] of [['start.ps1','tests/fixtures/engine/start.ps1'],['steps.ps1','tests/fixtures/engine/steps.ps1'],['setup.ps1','source/setup-exe/engine/setup.ps1']]){
  const source=read(file),lines=[...source.matchAll(/^[ \t]*exit [01]\r?$/gm)].map(m=>source.slice(0,m.index).split('\n').length);
  assert.ok(lines.length>0,'reached the actual '+name+' exits');reached+=lines.length;
  const ps=native.split('\n').find(line=>line.includes("name='"+name+"'"));
  const js=node.split('\n').find(line=>line.includes("['"+name+"',"));
  assert.ok(ps && js,'both exact inventories reached');
  assert.ok(ps.includes('lines=@('+lines.join(',')+')'),name+' Windows line inventory');
  assert.ok(js.includes('['+lines.join(', ')+']'),name+' Node line inventory');
 }
 assert.equal(reached,11);
});
