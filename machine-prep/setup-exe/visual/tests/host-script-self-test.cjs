'use strict';
// Minimal DOM doubles exercise the production message receiver, not a browser.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const app=fs.readFileSync(path.join(root,'ui/app.js'),'utf8'),flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const states=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
let count=0;
function check(name,fn){fn();count++;console.log('PASS '+name);}
function environment(){const nodes=new Map(),sent=[];let receiver,click;
 const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){}});return nodes.get(id);};
 const document={getElementById:get,fonts:{ready:Promise.resolve()},addEventListener(t,fn){if(t==='click')click=fn;},querySelectorAll(){return [];}};
 const window={document,requestAnimationFrame(fn){fn();},chrome:{webview:{postMessage(m){sent.push(m);},addEventListener(t,fn){receiver=fn;}}}};
 vm.runInNewContext(app,{window});return {send(data){receiver({data});},click(){click({target:{closest(){return {dataset:{action:'continue'}};}}});},sent,get};}
async function main(){
 check('native measurement script parses as JavaScript',()=>{const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');const m=host.match(/ExecuteScriptAsync\("(JSON.stringify[^\n]+)"\);/);assert.ok(m);new vm.Script(m[1]);});
 const env=environment();check('production receiver sends one ready handshake',()=>assert.equal(env.sent[0].type,'ready'));
 env.send({type:'boot',flow,preview:true});const e=states.find(e=>e.step==='create');env.send({type:'event',event:e});await Promise.resolve();
 check('fixture gets correlated acknowledgement after paint',()=>{const a=env.sent.at(-1);assert.deepEqual(JSON.parse(JSON.stringify(a)),{type:'rendered',id:e.id,seq:e.seq,step:e.step});assert.ok(env.get('screen').innerHTML.includes('Creating your Brain.'));});
 check('preview cannot approve an installation',()=>{const n=env.sent.length;env.click();assert.equal(env.sent.length,n);});
 env.send({type:'fixture-reset'});const next=states.find(e=>e.step==='node');env.send({type:'event',event:next});await Promise.resolve();
 check('explicit fixture reset accepts an independent earlier snapshot',()=>{assert.equal(env.sent.at(-1).step,'node');assert.ok(env.get('screen').innerHTML.includes('Preparing the first tool.'));});
 const live=environment();live.send({type:'boot',flow});live.send({type:'event',event:{...e,seq:1}});const before=live.get('screen').innerHTML;live.send({type:'fixture-reset'});live.send({type:'event',event:next});
 check('live host ignores fixture reset and old events at reached reducer',()=>{assert.ok(before.includes('Creating your Brain.'));assert.equal(live.get('screen').innerHTML,before);assert.equal(live.sent.length,1);});
 console.log(`SUMMARY ${count}/${count} passed`);
}
main().catch(e=>{console.log('FAIL '+e.message);process.exitCode=1;});
