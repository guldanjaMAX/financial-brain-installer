'use strict';
// Minimal DOM doubles exercise the production message receiver, not a browser.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const app=fs.readFileSync(path.join(root,'ui/app.js'),'utf8'),flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const states=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
const forms=require(path.join(root,'ui/setup-forms.js'));
let count=0;
function check(name,fn){fn();count++;console.log('PASS '+name);}
function environment(){const nodes=new Map(),sent=[];let receiver,click;
 const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},
  addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
 const document={getElementById:get,fonts:{ready:Promise.resolve()},addEventListener(t,fn){if(t==='click')click=fn;},querySelectorAll(){return [];}};
 const window={document,SetupForms:forms,location:{origin:'https://setup.invalid'},setInterval(){},FormData:class {},
  requestAnimationFrame(fn){fn();},chrome:{webview:{postMessage(m){sent.push(m);},addEventListener(t,fn){receiver=fn;}}}};
 vm.runInNewContext(app,{window});return {send(data){receiver({data});},click(){click({target:{closest(){return {type:'button',dataset:{action:'continue'}};}}});},sent,get};}
async function main(){
 check('native measurement script parses as JavaScript',()=>{const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');const m=host.match(/ExecuteScriptAsync\("(JSON.stringify[^\n]+)"\);/);assert.ok(m);new vm.Script(m[1]);});
 const env=environment();check('renderer waits for trusted boot before sending ready',()=>assert.equal(env.sent.length,0));
 env.send({type:'boot',flow,preview:true});const e=states.find(e=>e.step==='create');env.send({type:'event',event:e});await Promise.resolve();
 check('fixture gets correlated acknowledgement after paint',()=>{assert.equal(env.sent[0].type,'ready');const a=env.sent.at(-1);assert.deepEqual(JSON.parse(JSON.stringify(a)),{type:'rendered',id:e.id,seq:e.seq,step:e.step});assert.ok(env.get('screen').innerHTML.includes(flow.screens.create.title));});
 check('preview cannot approve an installation',()=>{const n=env.sent.length;env.click();assert.equal(env.sent.length,n);});
 env.send({type:'fixture-reset'});const next=states.find(e=>e.step==='node');env.send({type:'event',event:next});await Promise.resolve();
 check('explicit fixture reset accepts an independent earlier snapshot',()=>{assert.equal(env.sent.at(-1).step,'node');assert.ok(env.get('screen').innerHTML.includes(flow.screens.node.title));});
 const live=environment(),catalog='a'.repeat(64),run='b'.repeat(32);
 live.send({type:'boot',flow,run,build:'fixture-build',catalog,
  catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],
  readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture cost']}});
 live.send({type:'fixture-reset'});
 check('live page fails closed on preview-only traffic after typed handshake',()=>{
  assert.equal(live.sent.length,1);assert.equal(live.sent[0].type,'ui-ready');
  assert.match(live.get('screen').innerHTML,/lost its connection/);
 });
 console.log(`SUMMARY ${count}/${count} passed`);
}
main().catch(e=>{console.log('FAIL '+e.message);process.exitCode=1;});
