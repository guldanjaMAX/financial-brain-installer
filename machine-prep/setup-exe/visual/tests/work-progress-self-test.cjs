'use strict';
// Offline only: production reducer, renderer and page adapter; no subprocess or browser.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const forms=require(path.join(root,'ui/setup-forms.js'));
const app=require(path.join(root,'ui/app.js'));
const flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const run='1'.repeat(32),lease='2'.repeat(32),digest='3'.repeat(64);
const boot={type:'boot',run,build:'offline-progress',catalog:digest,
 catalogue:{promptKeys:['setup.welcome'],disclosures:[{digest,text:'Sample scope'}],doctorStates:[],reasons:[]},allowedOperations:[],
 readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}};
const wire=(type,extra={})=>({v:2,type,run,lease,...extra});
function start(){let s=forms.reduce(forms.initial(),{type:'clock',now:1000});s=forms.reduce(s,boot);
 s=forms.reduce(s,wire('hello-ack',{build:boot.build,catalog:digest,nextSeq:1}));
 assert.equal(s.fault,null,'real boot and lease accepted');return {...s,creationApproved:true}; /* Existing work fixtures represent creation after owner approval. */}
function status(s,operation,state='running',workTick=1){const next=forms.reduce(s,wire('status',{operation,state,reason:'none',workTick}));
 assert.equal(next.fault,null,'status decision reached');assert.equal(next.work.operation,operation);return next;}
const catalogue={...flow.solo,workScreens:flow.workScreens};
const html=s=>forms.render(s,catalogue);

test('creation status names the real long step and replaces the vague wait',()=>{
 const s=status(start(),'creation');assert.match(html(s),/Creating your Brain in Cloudflare/);
 assert.match(html(s),/Usually 15–30 minutes/);assert.match(html(s),/You can step away\. Setup keeps going and shows your next step here\./);
 assert.doesNotMatch(html(s),/Checking the next step|Time varies/);
});
test('every engine work screen renders a plain name, range, reason and retained step line',()=>{
 assert.ok(flow.workSteps.length>=15,'catalogue covers the long engine paths');
 for(const step of flow.workSteps){const s=forms.reduce(start(),{type:'engine-progress',step,completed:[]});
  assert.equal(s.engineWork.step,step,'progress decision reached');const screen=flow.workScreens[step];const rendered=html(s);
  assert.ok(rendered.includes(app.escape(screen.title)),step);assert.ok(rendered.includes(screen.time),step);
  assert.match(rendered,/class="step-time"/);assert.ok(screen.now.length>25);assert.ok(screen.maxMinutes>0);
  assert.doesNotMatch(rendered,/Time varies|Waiting for Setup to respond|undefined/);
  if(screen.maxMinutes>2)assert.match(rendered,/You can step away\. Setup keeps going/);
 }
});
test('no heartbeat alarm until strictly after the current step upper bound',()=>{
 let s=status(start(),'creation');
 for(const offset of [15001,1008000,1200000]){s=forms.reduce(s,{type:'clock',now:1000+offset});
  const t=forms.timing(s,catalogue);assert.match(t.elapsed,/^Elapsed /);assert.doesNotMatch(t.liveness,/out of date|may need help|wrong|Get help/);}
 s=forms.reduce(s,{type:'clock',now:1201001});
 assert.match(forms.timing(s,catalogue).liveness,/taking longer than usual.*Get help/);
 assert.match(fs.readFileSync(path.join(root,'ui/index.html'),'utf8'),/id="help-entry"[^>]*data-action="help-panel"[^>]*>Get help/,'advice points to the existing header action');
});
test('routine running updates and heartbeat cannot reset elapsed step time',()=>{
 let s=status(start(),'creation');s=forms.reduce(s,{type:'clock',now:601000});
 s=status(s,'creation','running',2);s=forms.reduce(s,wire('heartbeat',{tick:3}));
 assert.equal(forms.timing(s,catalogue).elapsed,'Elapsed 10 min 0 sec');
 s=status(s,'smoke','running',4);assert.equal(forms.timing(s,catalogue).elapsed,'Elapsed 0 min 0 sec');
});
test('ticks need reported completion; a running step, elapsed time and heartbeat cannot invent them',()=>{
 let s=status(start(),'creation');assert.ok(s.engineWork,'running decision reached');
 assert.doesNotMatch(html(s),/class="work-task complete"/);
 s=forms.reduce(s,{type:'clock',now:1009000});s=forms.reduce(s,wire('heartbeat',{tick:1}));
 assert.doesNotMatch(html(s),/class="work-task complete"/);
 s=status(s,'creation','verified',2);assert.ok(s.workDone.includes('create'));
 assert.match(html(s),/class="work-task complete"[^>]*>[\s\S]*?Build your Brain<span class="sr-only"> — completed/);
});
test('unknown progress keeps the fallback title without accepting arbitrary text',()=>{
 const s=start(),bad=forms.reduce(s,{type:'engine-progress',step:'private-value',completed:[]});
 assert.equal(bad,s,'unsupported internal event ignored');
 assert.match(html(s),/Opening Setup|Checking the next step/);
 assert.equal(forms.reduce(s,{type:'engine-progress',step:'create',completed:[],raw:'private-value'}),s);
});
test('prompts, provider sign-in and paused views retain their own instructions even during work',()=>{
 const s=status(start(),'creation');
 const paused=forms.reduce(s,{type:'view',run,key:'paused',workTick:2});assert.match(html(paused),/Something didn/);
 assert.doesNotMatch(html(paused),/Creating your Brain in Cloudflare/);
 const prompt=forms.reduce(s,wire('prompt',{seq:1,request:'4'.repeat(32),key:'setup.welcome',revision:1,binding:digest,context:{scopeDigest:digest}}));
 assert.equal(prompt.pending.key,'setup.welcome','prompt decision reached');assert.match(html(prompt),/Let’s set up your Brain\./);
 assert.doesNotMatch(html(prompt),/Creating your Brain in Cloudflare/);
});
test('page adapter maps a pre-sign-in creation event to PC preparation',()=>{
 let receive,clockTick,now=1000;const nodes=new Map(),sent=[];
 const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
 app.bindPage({document:{getElementById:get,addEventListener(){}},webview:{addEventListener(type,fn){receive=fn;},postMessage(m){sent.push(m);}},
  forms,crypto:{},clock:()=>now,interval:fn=>{clockTick=fn;},FormData:Map});
 receive({data:{...boot,flow}});clockTick();receive({data:wire('hello-ack',{build:boot.build,catalog:digest,nextSeq:1})});
 const screen=flow.screens.create;receive({data:{type:'event',event:{protocol:1,seq:1,id:'progress-event',phase:screen.phase,step:'create',minutes:screen.minutes,state:screen.state,message:screen.message,completed:[],actions:screen.actions}}});
 receive({data:{type:'view',run,key:'working',workTick:2}});
 assert.equal(sent[0].type,'ui-ready','production page boot accepted');assert.match(get('screen').innerHTML,/Getting this PC ready/);
 assert.doesNotMatch(get('screen').innerHTML,/Creating your Brain in Cloudflare/);
 now=100000;clockTick();assert.match(get('live-work-status').textContent,/Elapsed 1 min 39 sec/);
 assert.doesNotMatch(get('live-work-status').textContent,/Waiting for Setup|out of date|Get help/);
 now=1001+flow.workScreens.prepare.maxMinutes*60000;clockTick();assert.match(get('live-work-status').textContent,/Get help/);
 assert.equal(get('help-entry').disabled,false,'existing help action stays available at the overdue decision');
});

test('new observer hooks match the pinned input bytes and the exact original decision boundaries',()=>{
 const crypto=require('node:crypto');
 const hooks=JSON.parse(fs.readFileSync(path.join(root,'source/setup-exe/engine-hooks.json'),'utf8'));
 for(const [name,spec] of Object.entries(hooks.files)){
  const input=name==='setup.ps1'?path.join(root,'source/setup-exe/engine/setup.ps1'):path.join(root,'tests/fixtures/engine',name);
  const bytes=fs.readFileSync(input);assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),spec.sha256,name+' release pin');
  let text=bytes.toString('utf8').replace(/\r\n/g,'\n');
  for(const hook of spec.hooks){const matches=text.split(hook.anchor).length-1;assert.equal(matches,hook.count,name+':'+hook.id+' reached exact anchor');
   const replacement=hook.kind==='before'?hook.code+'\n'+hook.anchor:hook.kind==='after'?hook.anchor+'\n'+hook.code:hook.code;
   text=text.split(hook.anchor).join(replacement);
  }
 }
 const starts=hooks.files['start.ps1'].hooks;assert.ok(starts.some(h=>h.id==='installed-brain-preflight'&&h.code.includes("Write-VisualWorkEvent 'preflight'")), 'reuse the already-required start anchor, including accepted legacy starts');
 const creation=hooks.files['steps.ps1'].hooks.find(h=>h.id==='creation-diagnostic-stage');assert.match(creation.code,/creation-plan/);
 const bridge=fs.readFileSync(path.join(root,'source/setup-exe/visual-bridge.ps1'),'utf8');
 assert.match(bridge,/Write-VisualWorkEvent 'warm-runtime'/);assert.match(bridge,/Write-VisualWorkEvent 'doctor'/);
});

test('each estimate waits until strictly past its own upper bound, even with a stale heartbeat',()=>{
 for(const step of flow.workSteps){let s=forms.reduce(start(),{type:'engine-progress',step,completed:[]});
  s=forms.reduce(s,wire('heartbeat',{tick:1}));const upper=flow.workScreens[step].maxMinutes*60000;
  s=forms.reduce(s,{type:'clock',now:1000+upper});assert.equal(forms.timing(s,catalogue).overdue,false,step+' reached upper bound');
  assert.doesNotMatch(forms.timing(s,catalogue).liveness,/Get help|out of date/);
  s=forms.reduce(s,{type:'clock',now:1001+upper});assert.equal(forms.timing(s,catalogue).overdue,true,step+' reached overdue decision');
  assert.match(forms.timing(s,catalogue).liveness,/Get help/);
 }
});
test('verified Cloudflare return names the account check and excludes private sign-in time',()=>{
 const operation='a'.repeat(32),request='b'.repeat(32),binding='c'.repeat(64);
 let s=forms.reduce(forms.initial(),{type:'clock',now:1000});
 s=forms.reduce(s,{...boot,allowedOperations:[{operation,view:'cloudflare',provider:'cloudflare',mode:'browser'}]});
 s=forms.reduce(s,wire('hello-ack',{build:boot.build,catalog:digest,nextSeq:1}));
 s=forms.reduce(s,{type:'engine-progress',step:'create',completed:['tools','kit']});
 s=forms.reduce(s,wire('operation-open',{seq:1,request,operation,provider:'cloudflare',binding,mode:'browser'}));
 assert.ok(s.operation,'real provider handoff reached');assert.doesNotMatch(html(s),/Creating your Brain in Cloudflare/);
 s=forms.reduce(s,{type:'clock',now:1009000});assert.equal(forms.timing(s,catalogue).overdue,false);
 s=forms.reduce(s,wire('operation-result',{request,operation,binding,result:'verified',reason:'none'}));
 assert.equal(s.operation,null);assert.match(html(s),/Checking your Cloudflare account/);
 assert.ok(s.workDone.includes('cloudflare'));assert.equal(forms.timing(s,catalogue).elapsed,'Elapsed 0 min 0 sec');
});
test('creation consent starts the creation allowance after the actual reply is consumed',()=>{
 let s=status(start(),'creation');
 // Seed the already-reviewed account/choices receipt; all prompt/reply matching is production code.
 s={...s,boot:{...s.boot,catalogue:{...s.boot.catalogue,promptKeys:['creation.approve']}},
  account:{label:'Sample account'},paid:{accountId:'a'.repeat(32)},approvedChoices:{revision:1},approvedReview:{binding:digest}};
 const request='b'.repeat(32),context={accountId:s.paid.accountId,choicesDigest:digest,scopeDigest:digest};
 s=forms.reduce(s,wire('prompt',{seq:1,request,key:'creation.approve',revision:1,binding:digest,context}));
 assert.equal(s.pending.key,'creation.approve','creation decision reached');assert.match(html(s),/Create your Brain here/);
 s=forms.reduce(s,{type:'clock',now:901000});
 const approve=forms.actionMessage(s,'approve',new Map());assert.equal(approve.action,'approve');
 s=forms.reduce(s,approve);assert.equal(s.outbox.type,'reply');
 s=forms.reduce(s,wire('consumed',{seq:1,request,outcome:'accepted'}));
 assert.equal(s.pending,null);assert.equal(s.engineWork.step,'create');assert.equal(forms.timing(s,catalogue).elapsed,'Elapsed 0 min 0 sec');
});
test('display completion cannot manufacture a source, answer receipt or a finished installation',()=>{
 let s=start(),tick=0;
 for(const operation of ['tools','doctor','cloudflare','creation','smoke','google','connection','sources','answer']){
  s=status(s,operation,'running',++tick);s=status(s,operation,'verified',++tick);
 }
 assert.ok(s.workDone.includes('answer'),'verified display fact reached');assert.equal(s.verifiedAnswer,null);
 assert.deepEqual(s.sourceStates,[]);assert.equal(s.proof,null);assert.notEqual(forms.viewKey(s),'finish');
 assert.equal(app.journey(flow,null,'working',s).checked[2],false);
});
test('first clock anchors a work event received before the page timer and preserves it across generic views',()=>{
 let s=forms.reduce(forms.initial(),boot);s=forms.reduce(s,wire('hello-ack',{build:boot.build,catalog:digest,nextSeq:1}));
 s=forms.reduce(s,{type:'engine-progress',step:'create',completed:[]});assert.equal(s.engineWork.startedAt,null);
 s=forms.reduce(s,{type:'clock',now:1000});s=forms.reduce(s,{type:'clock',now:601000});
 s=forms.reduce(s,{type:'view',run,key:'working',workTick:2});
 assert.equal(forms.timing(s,catalogue).elapsed,'Elapsed 10 min 0 sec');
});
test('preparation work keeps Step 1, and records work keeps Step 3, alongside the minute line',()=>{
 const p={completed:['tools','kit']};
 for(const [step,phase] of [['doctor',0],['create',1],['sources',2]]){
  const s=forms.reduce(start(),{type:'engine-progress',step,completed:p.completed});
  assert.equal(app.journey(flow,p,'working',s).label,`Step ${phase+1} of 3`);
  assert.equal(app.journey(flow,p,'working',s).done,phase,'phase ticks and counter agree with the work step');
  assert.match(html(s),/class="step-time"/);
 }
});

test('record sub-step ticks follow reported query-ready records, and partial records stay unticked',()=>{
 let s=forms.reduce(start(),{type:'engine-progress',step:'sources',completed:['tools','kit','create']});
 const record={sourceId:'folder',selected:true,phase:'partial',accepted:2,stored:2,queryVisible:1,remaining:1,reasonCode:null,coverage:null};
 s=forms.reduce(s,{type:'sources',run,states:[record]});assert.equal(s.sourceStates[0].phase,'partial','source report reached');assert.ok(!s.workDone.includes('sources'));
 s=forms.reduce(s,{type:'sources',run,states:[{...record,phase:'checked',queryVisible:2,remaining:0}]});
 assert.equal(s.sourceStates[0].phase,'checked');assert.ok(s.workDone.includes('sources'));
 assert.match(html(s),/class="work-task complete"/);
});
test('saved later milestones cannot move a real work screen past its current phase',()=>{
 const p={completed:flow.steps.map(step=>step.id)};
 for(const step of flow.workSteps){
  // Saved display markers are separate from the current event's completions.
  const s=forms.reduce(start(),{type:'engine-progress',step,completed:[]});
  assert.equal(s.engineWork.step,step,'real work decision reached');
  const result=app.journey(flow,p,'working',s),phase=flow.workScreens[step].phase;
  assert.equal(result.done,phase,step+' work count');
  assert.equal(result.phase,phase,step+' active phase');
  assert.equal(result.label,`Step ${phase+1} of 3`,step+' label');
 }
});
test('reconnect clears the old provider and record display checks while preserving completed preparation',()=>{
 let s={...start(),view:'finish',reconnect:'claude',proof:{type:'installation-finish',operation:'a'.repeat(32),connection:'loading',google:'pending'},
  engineWork:{step:'sources',startedAt:1000},workDone:['tools','kit','create','claude','sources','answer']};
 s=forms.reduce(s,{type:'finish-reconnect-started',operation:'a'.repeat(32),provider:'claude'});
 assert.equal(s.view,'connect-claude','real optional-connection decision reached');assert.equal(s.engineWork,null);
 assert.equal(s.finishedConnection.proof.operation,'a'.repeat(32),'finished setup remains recoverable');
 assert.deepEqual(s.workDone,['tools','kit','create']);assert.equal(s.verifiedAnswer,null);
});
test('the bounded record journey has an exact observer boundary before it starts',()=>{
 const hooks=JSON.parse(fs.readFileSync(path.join(root,'source/setup-exe/engine-hooks.json'),'utf8'));
 const hook=hooks.files['steps.ps1'].hooks.find(h=>h.id==='records-progress');assert.ok(hook);
 assert.match(hook.anchor,/Invoke-InstallerKitOperation 'journey'/);assert.match(hook.code,/Write-VisualWorkEvent 'sources'/);
});

test('all five added live events have valid fixtures and cannot claim their current milestone finished',()=>{
 const fixtures=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
 for(const key of ['preflight','creation-plan','warm-runtime','doctor','sources']){
  const event=fixtures.find(e=>e.step===key);assert.ok(event,'fixture decision reached');
  assert.equal(app.validate(flow,event),true,key);assert.ok(flow.engineEmits.includes(key));
  assert.ok(app.render(flow,event).includes(app.escape(flow.screens[key].title)));
  const current=app.stepsFor(flow).find(step=>step.id===flow.screens[key].progressStage);
  assert.ok(current,key+' current milestone exists');assert.ok(!event.completed.includes(current.id),key+' is still underway');
 }
});
