'use strict';
// Offline probes: production native decision, actual reducer, and actual product
// entry point in a VM with every external action replaced by an explicit call log.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const lane=process.env.CREATION_LANE_ROOT || path.resolve(__dirname,'../../../..');
const base=process.env.CREATION_BASELINE==='1';
const root=base?path.join(lane,'in/onewin18f-src/visual'):(process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname,'..'));
const product=base?path.join(lane,'in/pkg/package'):(process.env.CREATION_PRODUCT_ROOT || path.join(lane,'out/product'));
const source=fs.readFileSync(path.join(product,'brain.mjs'),'utf8');
const {freshVectorizeIndexName, installerVectorizeIndexMatches} = source.includes('installerVectorizeIndexMatches')
  ? require(path.join(product, 'operations/vectorize-index-name.mjs')) : {};
const forms=require(path.join(root,'ui/setup-forms.js'));
const flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const sessionSource=fs.readFileSync(path.join(product,'operations/installer-session.mjs'),'utf8');
const digest=vm.runInNewContext(sessionSource.slice(sessionSource.indexOf('export function installerDigest'),sessionSource.indexOf('\n}',sessionSource.indexOf('export function installerDigest'))+2).replace('export ','' )+';installerDigest',{createHash:crypto.createHash,object:v=>v!==null&&typeof v==='object'&&!Array.isArray(v)});
function fn(name){const start=source.indexOf('export async function '+name+'(');assert.ok(start>=0,'production entry point reached');const end=source.indexOf('\nexport ',start+1);return source.slice(start,end<0?undefined:end).replace(/^export /,'');}
function fixture(label){const folder=fs.mkdtempSync(path.join(process.env.CREATION_SCRATCH || path.join(lane,'out/tmp'),label+'-'));
 const manifest=path.join(folder,'brain.manifest.json');
 const choices={schema:2,revision:1,displayName:'Sample Brain',slug:'sample',ocr:false,folderSelection:{mode:'skip'},answerModel:'built-in'};
 const kit={control:{build:'offline-fixture'},choices,arguments:['setup',manifest,'--cloudflare-callback','--cloudflare-account','create'],folderIdentity:null,scopeDigest:'4'.repeat(64),costRevision:'5'.repeat(64),deferGoogle:true};
 kit.choicesDigest=digest({schema:2,build:kit.control.build,revision:choices.revision,choices,folderIdentity:null});
 const state={schema:2,build:kit.control.build,arguments:kit.arguments,choices,choicesDigest:kit.choicesDigest,folderIdentity:null,identity:{accountId:'a'.repeat(32),manifestIdentity:null}};
 const m={client:{display_name:choices.displayName,slug:choices.slug},brain:{worker_name:'sample-brain'},infrastructure:{cloudflare:{account_id:state.identity.accountId,auth_profile:'sample-profile',d1_database_name:'sample-brain',d1_database_id:'saved-database'}},safety:{ocr:{enabled:false}}};
 return {folder,manifest,kit,state,m,sidecar:path.join(folder,'CREATE-STARTED.json')};}
function runner(f,{approve=true,afterApproval=()=>{},onPrompt=()=>{},accountId=f.state.identity.accountId}={}){const calls=[];
 const session={run:'1'.repeat(32),async askSetup(key,context,binding){calls.push(['prompt',key,context,binding]);onPrompt();return {action:approve?'approve':'decline',value:approve};}};
 const context={...fs,...path,Buffer,JSON,Object,Array,Error,Number,String,console,
 installerDigest:digest,installerVectorizeIndexMatches,installerPause:code=>Object.assign(Error(code),{code}),
 loadManifest:file=>({m:JSON.parse(fs.readFileSync(file,'utf8'))}),
 verifiedInstallerSession:async s=>{assert.equal(s,session);calls.push(['verified-session']);return s;},
 runCliCommandWithCredentialBoundary:async (name,action)=>{calls.push(['credential-boundary',name]);return action();},
 cmdSetupInteractive:async (manifest,options)=>{calls.push(['setup',manifest,options.flags]);await options.authorizeCreation({id:accountId});afterApproval(options);calls.push(['provision-reached']);return {status:'synthetic-complete'};},
 closePrompts:()=>calls.push(['closed']),installerText:v=>v,createHash:crypto.createHash,randomBytes:crypto.randomBytes,
 };
 const identityStart=source.indexOf('function numberedManifest('),identityEnd=source.indexOf('// Setup can find',identityStart);
 vm.createContext(context);vm.runInContext(source.slice(identityStart,identityEnd)+fn('runNumberedKitSetup')+'; this.run=runNumberedKitSetup;',context);
 return {calls,run:()=>context.run({manifest:f.manifest,session,kit:f.kit,flags:{name:f.kit.choices.displayName,slug:f.kit.choices.slug,'cloudflare-callback':true,'no-connect':true}})};}

test('known live creation tree stays disabled after 60 seconds and 15 minutes',()=>{
 const native=fs.readFileSync(path.join(root,'source/setup-exe/NativeRecovery.cs'),'utf8');
 const body=native.match(/internal static bool RetryEnabled\([^)]*\)\s*\{([^}]+)\}/)?.[1];assert.ok(body,'actual native decision reached');
 const enabled=new Function('processesExited','elapsedMilliseconds','ownedProcessFound',body);
 assert.equal(enabled(false,60000,true),false);assert.equal(enabled(false,900000,true),false);
 assert.equal(enabled(true,0,false),true);assert.equal(enabled(false,60000,false),true);
});
test('pre-sign-in creation event renders Preparing this PC through the real reducer',()=>{
 let s=forms.reduce(forms.initial(),{type:'boot',run:'1'.repeat(32),build:'offline',catalog:'2'.repeat(64),catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}});
 s={...s,view:'working',now:1000};assert.equal(s.fault,null,'real boot accepted');
 s=forms.reduce(s,{type:'engine-progress',step:'create',completed:[]});assert.ok(s.engineWork,'engine event decision reached');
 const html=forms.render(s,{...flow.solo,workScreens:flow.workScreens});
 assert.match(html,/Preparing this PC/);assert.doesNotMatch(html,/Creating your Brain(?: in Cloudflare)?/);
});
test('interrupted creation reruns the same manifest and name after one explicit finish approval',async()=>{
 const f=fixture('resume');fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const before=fs.readFileSync(f.sidecar,'utf8');const r=runner(f);
 try {await r.run();} finally {assert.ok(r.calls.some(c=>c[0]==='verified-session'),'resume decision reached');}
 assert.equal(r.calls.filter(c=>c[0]==='setup').length,1);assert.equal(r.calls.find(c=>c[0]==='setup')[1],f.manifest);
 assert.equal(r.calls.find(c=>c[0]==='prompt')[1],'creation.resume');assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,1);
 assert.equal(fs.readFileSync(f.sidecar,'utf8'),before,'checkpoint is retained, never recreated');
});
function selectedHandleFixture(){
 const f=fixture('folder-handle');
 f.state.choices={...f.state.choices,folderSelection:{mode:'selected',selectionId:'1'.repeat(32)}};
 f.kit.choices={...f.kit.choices,folderSelection:{mode:'selected',selectionId:'2'.repeat(32)}};
 f.state.folderIdentity=f.kit.folderIdentity='a'.repeat(64);
 f.state.arguments=f.kit.arguments=[...f.kit.arguments,'--path',path.join(f.folder,'selected')];
 f.state.choicesDigest=digest({schema:2,build:f.state.build,revision:1,choices:f.state.choices,folderIdentity:f.state.folderIdentity});
 f.kit.choicesDigest=digest({schema:2,build:f.kit.control.build,revision:1,choices:f.kit.choices,folderIdentity:f.kit.folderIdentity});
 return f;
}
test('a reopened folder picker handle can change only with the same saved directory identity and arguments',async()=>{
 const f=selectedHandleFixture();
 fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));
 const r=runner(f);await r.run();
 assert.equal(r.calls.filter(c=>c[0]==='verified-session').length,1,'real saved-folder binding gate reached');
 assert.equal(r.calls.find(c=>c[0]==='prompt')[1],'creation.resume');
 assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,1);
 const rebound=JSON.parse(fs.readFileSync(f.sidecar,'utf8'));assert.equal(rebound.folderIdentity,f.state.folderIdentity);
 assert.equal(rebound.choices.folderSelection.selectionId,f.kit.choices.folderSelection.selectionId);
 assert.equal(rebound.identity.accountId,f.state.identity.accountId);
});
for(const mode of ['directory-identity','command-path'])test('a fresh picker handle cannot hide a changed '+mode,async()=>{
 const f=selectedHandleFixture();
 if(mode==='directory-identity'){
  f.kit.folderIdentity='b'.repeat(64);
  f.kit.choicesDigest=digest({schema:2,build:f.kit.control.build,revision:1,choices:f.kit.choices,folderIdentity:f.kit.folderIdentity});
 }else f.kit.arguments=[...f.kit.arguments.slice(0,-1),path.join(f.folder,'other')];
 fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));
 const before=fs.readFileSync(f.sidecar,'utf8'),r=runner(f);await assert.rejects(r.run(),/INSTALLER_RECORD_CHANGED/);
 assert.equal(r.calls.filter(c=>c[0]==='verified-session').length,1,'real durable-folder decision reached');
 assert.equal(r.calls.filter(c=>c[0]==='prompt'||c[0]==='credential-boundary'||c[0]==='provision-reached').length,0);
 assert.equal(fs.readFileSync(f.sidecar,'utf8'),before);
});
test('real kit retry reaches setup instead of the permanently unverified inspection stub',()=>{
 const kit=fs.readFileSync(path.join(base?path.join(lane,'in/kit'):(process.env.CREATION_KIT_ROOT || path.join(lane,'out/kit')),'steps.ps1'),'utf8');
 const body=kit.slice(kit.indexOf('function Invoke-VisualCreationStage('),kit.indexOf('function Complete-SetupModel('));
 assert.match(body,/if \(-not \$retry\)/,'actual creation stage reached');
 assert.match(body,/Invoke-SetupCommand \$saved\.arguments/);
 assert.doesNotMatch(body,/Invoke-VisualSetupFromPlan/);
});
module.exports={fixture,runner,fn,root,product,digest};

test('saved-profile creation reconfirms the exact account before the fresh Paid prompt',async()=>{
 const f=fixture('saved-profile');fs.writeFileSync(f.manifest,JSON.stringify(f.m));const calls=[];
 const session={async askSetup(key,context){calls.push(key);if(key==='cloudflare.account')return {action:'submit',value:context.choices[0].id};
  if(key==='cloudflare.paid'){assert.ok(calls.includes('cloudflare.account'),'real account decision reached before paid');return {action:'paid',value:true};}
  throw Error('unexpected prompt '+key);}};
 const c={...fs,...path,JSON,Object,String,Boolean,Buffer,console,process:{env:{},stdin:{isTTY:false},stdout:{isTTY:false}},
  randomBytes:crypto.randomBytes,verifiedInstallerSession:async()=>session,installerBinding:v=>v,installerText:v=>v,
  installerPause:code=>Object.assign(Error(code),{code}),assertKnownFlags:()=>{},setupGooglePreference:()=>{},setupManifestTarget:()=>f.manifest,
  loadManifest:()=>({m:JSON.parse(fs.readFileSync(f.manifest,'utf8'))}),shouldSkipSetupConnections:()=>true,
  resolveAccount:async()=>({id:f.state.identity.accountId,name:'Sample account'}),reserveWorkersDevAddress:async()=> 'sample-subdomain',
  commandPath:v=>v,displayPath:v=>v,activeCloudflareToken:()=>null,r2BucketRequested:()=>false,D_FAIL:'fail',D_OK:'ok',D_WARN:'warn',cf:()=>{throw Error('network forbidden');},
 };
 vm.createContext(c);
 const a=source.indexOf('export function createSetupControlAction('),b=source.indexOf('\n/** Collision control',a);
 vm.runInContext(source.slice(a,b).replace(/^export /,'')+fn('promptForCloudflareOAuthAccount')+fn('cmdSetupInteractive')+';this.run=cmdSetupInteractive;',c);
 await c.run(f.manifest,{flags:{name:'Sample Brain',slug:'sample','cloudflare-callback':true,'no-connect':true},installerSession:session,
  installerBinding:{revision:1,digest:f.kit.choicesDigest},installerCostRevision:f.kit.costRevision,folderSelection:{mode:'skip'},ocr:false,
  askFn:()=>{throw Error('terminal prompt forbidden');},environment:{},localPreflight:async()=>[],authorizeCreation:async()=>calls.push('creation-authorized'),
  cmdSetup:async()=>calls.push('setup-reached'),
  withCloudflareControlCredential:async action=>action({method:'wrangler_oauth',account:{id:f.state.identity.accountId,name:'Sample account'},profile:'sample-profile',preflight:{workersSubdomain:'sample-subdomain'}})});
 assert.deepEqual(calls,['cloudflare.account','cloudflare.paid','creation-authorized','setup-reached']);
});

for(const [label,change] of Object.entries({
 'wrong digest':f=>{f.state.choicesDigest='0'.repeat(64);},
 'other account':f=>{f.m.infrastructure.cloudflare.account_id='b'.repeat(32);},
 'other display name':f=>{f.m.client.display_name='Another Brain';},
 'other worker':f=>{f.m.brain.worker_name='other-brain';},
 'other database name':f=>{f.m.infrastructure.cloudflare.d1_database_name='other-brain';},
 'other index':f=>{f.m.infrastructure.cloudflare.vectorize_index='other-brain';},
 'changed OCR':f=>{f.m.safety.ocr.enabled=true;},
 'changed folder identity':f=>{f.kit.folderIdentity='a'.repeat(64);f.kit.choicesDigest=digest({schema:2,build:f.kit.control.build,revision:1,choices:f.kit.choices,folderIdentity:f.kit.folderIdentity});},
 'mismatched completed identity':f=>{f.m.brain.domain='sample.example.invalid';f.state.identity.manifestIdentity='c'.repeat(64);},
 'missing sidecar':f=>{f.noSidecar=true;},
}))test('resume preserves all files and reaches no setup mutation for '+label,async()=>{
 const f=fixture('reject');change(f);fs.writeFileSync(f.manifest,JSON.stringify(f.m));if(!f.noSidecar)fs.writeFileSync(f.sidecar,JSON.stringify(f.state));
 const before=fs.readFileSync(f.manifest,'utf8'),r=runner(f);
 await assert.rejects(r.run(),/INSTALLER_RECORD_CHANGED/);
 assert.equal(r.calls.filter(c=>c[0]==='verified-session').length,1,'real resume validation decision reached');
 assert.equal(r.calls.filter(c=>c[0]==='setup'||c[0]==='credential-boundary'||c[0]==='provision-reached').length,0);
 assert.equal(fs.readFileSync(f.manifest,'utf8'),before);
});

test('declining Finish reaches the prompt and preserves the incomplete checkpoint',async()=>{
 const f=fixture('decline');fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const before=fs.readFileSync(f.sidecar,'utf8');const r=runner(f,{approve:false});
 await assert.rejects(r.run(),/INSTALLER_UNSCOPED_APPROVAL/);assert.equal(r.calls.filter(c=>c[0]==='prompt').length,1,'actual approval reached');
 assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,0);assert.equal(fs.readFileSync(f.sidecar,'utf8'),before);
});
test('edits during the Finish prompt are caught before any provisioning',async()=>{
 const f=fixture('edit');fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const r=runner(f,{onPrompt:()=>fs.appendFileSync(f.manifest,' ')});
 await assert.rejects(r.run(),/INSTALLER_RECORD_CHANGED/);assert.equal(r.calls.filter(c=>c[0]==='prompt').length,1,'actual approval reached');assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,0);
});
test('a different signed-in account cannot finish this saved creation',async()=>{
 const f=fixture('account');fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const r=runner(f,{accountId:'b'.repeat(32)});
 await assert.rejects(r.run(),/INSTALLER_ACCOUNT_MISMATCH/);assert.equal(r.calls.filter(c=>c[0]==='setup').length,1,'selected account gate reached');assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,0);
});
test('interruption after approval but before the first manifest write can finish',async()=>{
 const f=fixture('before-manifest');fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const r=runner(f);await r.run();
 assert.equal(r.calls.find(c=>c[0]==='prompt')[1],'creation.resume');assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,1);
});
test('a new build rebinds reviewed choices while keeping the original account and same manifest',async()=>{
 const f=fixture('rebind');fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));
 f.kit.control.build='offline-new-build';f.kit.choicesDigest=digest({schema:2,build:f.kit.control.build,revision:1,choices:f.kit.choices,folderIdentity:null});
 const r=runner(f,{afterApproval:o=>assert.equal(o.setupOptions.resumeInstallerCreation,true)});await r.run();
 const rebound=JSON.parse(fs.readFileSync(f.sidecar,'utf8'));assert.equal(rebound.build,'offline-new-build');assert.equal(rebound.identity.accountId,f.state.identity.accountId);assert.equal(rebound.choicesDigest,f.kit.choicesDigest);
});
test('fresh setup still saves the original account before provisioning',async()=>{
 const f=fixture('fresh');const r=runner(f,{afterApproval:()=>assert.equal(JSON.parse(fs.readFileSync(f.sidecar,'utf8')).identity.accountId,f.state.identity.accountId)});await r.run();
 assert.equal(r.calls.find(c=>c[0]==='prompt')[1],'creation.approve');assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,1);
});

test('a same-name database without its saved ID is never renamed or adopted on resume',async()=>{
 const f=fixture('collision');delete f.m.infrastructure.cloudflare.d1_database_id;let inventories=0,prompts=0;
 const c={installerBinding:v=>v,verifiedInstallerSession:async()=>({askSetup:async()=>{prompts++;throw Error('rename forbidden');}}),
  installerPause:code=>Object.assign(Error(code),{code}),chooseDbName:()=> 'sample-brain'};vm.createContext(c);
 vm.runInContext(fn('resolveInstallerSlugCollision')+';this.run=resolveInstallerSlugCollision;',c);
 await assert.rejects(c.run(f.manifest,f.m,{resumeInstallerCreation:true,installerBinding:{},listDatabases:async()=>{inventories++;return {result:[{name:'sample-brain',uuid:'unproven-database'}]};}}),/INSTALLER_SAVED_RESOURCE_COLLISION/);
 assert.equal(inventories,1,'real collision inventory decision reached');assert.equal(prompts,0,'no new-name request');assert.equal(f.m.client.slug,'sample');
});

for(const situation of ['after-database','after-index','unrecorded-index'])test('real provision recovery: '+situation,async()=>{
 const indexSaved=situation==='after-index',indexExists=situation!=='after-database';
 const expectedIndex=indexSaved || !freshVectorizeIndexName ? 'sample-brain' : freshVectorizeIndexName('sample','saved-database');
 const f=fixture('provision');const cfg=f.m.infrastructure.cloudflare;cfg.storage='d1';if(indexSaved)cfg.vectorize_index='sample-brain';const calls=[],snapshots=[];
 const c={...path,JSON,Object,Array,Number,String,Boolean,console,
  freshVectorizeIndexName,process:{cwd:()=>f.folder},loadManifest:()=>({path:f.manifest,m:f.m}),resolveAccount:async()=>({id:cfg.account_id,name:'Sample account'}),info:()=>{},ok:()=>{},warn:()=>{},
  r2BucketRequested:()=>false,chooseDbName:()=> 'sample-brain',
  die:message=>{throw Error(message);},Fatal:Error,saveManifest:()=>snapshots.push(JSON.parse(JSON.stringify(f.m))),
  VECTOR_METADATA_INDEXES:[{propertyName:'source_type',indexType:'string'}],
  d1Query:async(account,id,sql)=>{calls.push(['query',id]);return {results:sql.includes('sqlite_master')?[{name:'install_state'}]:[{client_slug:'sample'}]};},
  cf:async(url,options={})=>{calls.push([options.method||'GET',url]);if(url.endsWith('/d1/database'))return [{name:'sample-brain',uuid:'saved-database'}];
   if(url.endsWith('/vectorize/v2/indexes'))return options.method==='POST'?{}:indexExists?[{name:'sample-brain',config:{dimensions:768,metric:'cosine'}}]:[];
   if(url.endsWith('/metadata_index/list')){assert.equal(snapshots.at(-1).infrastructure.cloudflare.vectorize_index,expectedIndex,'ownership saved before metadata wait');return {metadataIndexes:[{propertyName:'source_type',indexType:'string'}]};}
   throw Error('unexpected external operation');},
  ensureMetadataIndex:async o=>{calls.push(['metadata-decision']);assert.deepEqual(await o.list(),c.VECTOR_METADATA_INDEXES);},
 };
 vm.createContext(c);vm.runInContext(fn('assertAdoptable')+fn('cmdProvision')+';this.run=cmdProvision;',c);
 const provision=()=>c.run(f.manifest,{nextSteps:false,wranglerCommand:()=>{throw Error('host tool forbidden');}});
 if(situation==='unrecorded-index'){
  await assert.rejects(provision(),/manifest did not name it/);
  assert.ok(calls.some(c=>c[0]==='query'),'adoption inventory decision reached');
  assert.ok(calls.some(c=>c[1]?.endsWith('/vectorize/v2/indexes')),'real unrecorded-index decision reached');
  assert.equal(calls.filter(c=>c[0]==='POST'||c[0]==='DELETE'||c[0]==='metadata-decision').length,0);
  assert.equal(cfg.vectorize_index,undefined,'no invented ownership claim');return;
 }
 await provision();
 assert.ok(calls.some(c=>c[0]==='query'),'adoption ownership decision reached');assert.ok(calls.some(c=>c[0]==='metadata-decision'),'metadata decision reached');
 assert.equal(calls.filter(c=>c[0]==='POST').length,indexSaved?0:1);assert.equal(cfg.d1_database_id,'saved-database');assert.equal(cfg.vectorize_index,expectedIndex);
 assert.equal(calls.filter(c=>c[0]==='DELETE').length,0);assert.ok(snapshots.length>=2);
});

test('Finish is one scoped action and only its consumed approval changes the creation label',()=>{
 const f=fixture('ui'),run='1'.repeat(32),lease='2'.repeat(32),request='3'.repeat(32),pin='4'.repeat(64);
 let s=forms.reduce(forms.initial(),{type:'boot',run,build:'offline',catalog:pin,catalogue:{promptKeys:['creation.resume'],disclosures:[{digest:pin,text:'Sample creation scope'}],doctorStates:[],reasons:[]},allowedOperations:[],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}});
 s=forms.reduce(s,{v:2,type:'hello-ack',run,lease,build:'offline',catalog:pin,nextSeq:1});assert.equal(s.fault,null,'boot and lease accepted');
 s={...s,view:'working',account:{label:'Sample account'},paid:{accountId:f.state.identity.accountId},approvedChoices:f.kit.choices,approvedReview:{binding:f.kit.choicesDigest}};
 const prompt={v:2,type:'prompt',run,lease,seq:1,request,key:'creation.resume',revision:1,binding:pin,context:{accountId:f.state.identity.accountId,choicesDigest:f.kit.choicesDigest,scopeDigest:pin}};
 s=forms.reduce(s,prompt);assert.equal(s.pending?.key,'creation.resume','actual scoped prompt accepted');
 const catalogue={...flow.solo,workScreens:flow.workScreens},html=forms.render(s,catalogue);
 assert.equal((html.match(/<button /g)||[]).length,1);assert.match(html,/Finish creating your Brain/);assert.match(html,/same name, Cloudflare account/);
 assert.doesNotMatch(html,/Type a different|Start over|Creating your Brain in Cloudflare/);
 const {context,...reply}=prompt;
 s=forms.reduce(s,{...reply,type:'submit',action:'approve',value:true});assert.equal(s.sent,true,'real reply gate reached');assert.equal(s.creationApproved,undefined,'unconsumed click is no proof');
 s=forms.reduce(s,{v:2,type:'consumed',run,lease,seq:1,request,outcome:'accepted'});assert.equal(s.creationApproved,true);
 assert.match(forms.render(s,catalogue),/Creating your Brain in Cloudflare/);assert.equal(s.engineWork.step,'create');
});

test('creation resume is included in every real protocol validator',()=>{
 for(const file of ['contracts/setup-catalog-v2.json','source/setup-exe/SetupBroker.cs','source/setup-exe/setup-control.ps1','ui/setup-forms.js'])
  assert.match(fs.readFileSync(path.join(root,file),'utf8'),/creation\.resume/,file+' real registry reached');
 assert.match(sessionSource,/'creation.resume': schema\(\['accountId','choicesDigest','scopeDigest'\]/);
 const native=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
 assert.match(native,/RecoveryOwnedProcessFound\(\)/);assert.match(native,/NativeRecovery.RetryStarting\(this\)/,'a successful click announces its work before awaiting the old cycle');
 assert.match(fs.readFileSync(path.join(root,'source/setup-exe/ConPtyEngine.cs'),'utf8'),/accounting.ActiveProcesses > 0/,'native live-child decision reached');
});

test('resume compares display names with the same whitespace rules as setup on both sides',async()=>{
 const f=fixture('display-space');f.kit.choices.displayName='  Sample Brain  ';
 f.kit.choicesDigest=digest({schema:2,build:f.kit.control.build,revision:1,choices:f.kit.choices,folderIdentity:null});f.state.choicesDigest=f.kit.choicesDigest;
 fs.writeFileSync(f.manifest,JSON.stringify(f.m));fs.writeFileSync(f.sidecar,JSON.stringify(f.state));const r=runner(f);
 try {await r.run();} finally {assert.equal(r.calls.filter(c=>c[0]==='verified-session').length,1,'real display-name resume gate reached');}
 assert.equal(r.calls.filter(c=>c[0]==='provision-reached').length,1);
});
