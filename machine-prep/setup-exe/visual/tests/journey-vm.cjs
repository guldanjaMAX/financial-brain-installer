'use strict';
// Offline VM replay. No browser/JSDOM dependency, native process, network, or credentials.
// The DOM adapter parses the REAL render output. Missing selectors return null,
// and replacing innerHTML destroys the prior inputs. It does not invent controls.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const base = path.resolve(process.env.JOURNEYFIX_ROOT || path.join(__dirname, '../..'));
const ids = {run:'1'.repeat(32), operation:'2'.repeat(32), answer:'3'.repeat(32),
  catalog:'4'.repeat(64), lease:'5'.repeat(32), binding:'6'.repeat(64), request:'7'.repeat(32), source:'8'.repeat(32)};
const decode = s => s.replace(/&(?:amp|lt|gt|quot|#39);/g, x =>
  ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&#39;':"'"}[x]));
function dom() {
  const listeners = new Map();
  function fire(type, event) {
    event.preventDefault ??= () => {}; event.stopImmediatePropagation ??= () => {};
    for (const fn of listeners.get(type) || []) fn(event);
  }
  function matches(n, selector) {
    if (selector.includes(' > ')) return false; // No fieldset in the bank/answer forms.
    if (selector.startsWith('#')) return n.id === selector.slice(1);
    const tag = selector.match(/^[\w-]+/)?.[0];
    if (tag && n.tag !== tag) return false;
    for (const m of selector.matchAll(/\.([\w-]+)/g)) if (!(n.attrs.class || '').split(' ').includes(m[1])) return false;
    for (const m of selector.matchAll(/\[([\w-]+)(\^?=)?(?:"([^"]*)")?\]/g)) {
      const v=n.attrs[m[1]];
      if (v === undefined || m[2] === '=' && v !== m[3] || m[2] === '^=' && !v.startsWith(m[3])) return false;
    }
    return !selector.includes(':checked') || n.checked;
  }
  class Node {
    constructor(tag, attrs={}, parent=null) {
      this.tag=tag; this.attrs=attrs; this.parent=parent; this.children=[]; this.style={};
      this.value=attrs.value || ''; this.checked='checked' in attrs; this.disabled='disabled' in attrs;
      this.hidden='hidden' in attrs; this.type=attrs.type || (tag==='button'?'submit':'text');
      this.dataset=Object.fromEntries(Object.entries(attrs).filter(([k])=>k.startsWith('data-')).map(([k,v])=>[k.slice(5),v]));
      this._text='';
    }
    get id(){return this.attrs.id;}
    set innerHTML(html){this.children=[]; this._text=decode(html.replace(/<[^>]*>/g,' '));parse(html,this);}
    get innerHTML(){return this._text;}
    get textContent(){return this._text || this.children.map(n=>n.textContent).join(' ');}
    set textContent(value){this._text=value;this.children=[];}
    get innerText(){return this.textContent;}
    all(){return this.children.flatMap(n=>[n,...n.all()]);}
    querySelectorAll(s){return this.all().filter(n=>s.split(',').some(sel=>matches(n,sel)));}
    querySelector(s){return this.querySelectorAll(s)[0] || null;}
    closest(s){for(let n=this;n;n=n.parent)if(matches(n,s))return n;return null;}
    get form(){return this.closest('form');}
    addEventListener(type,fn){this['on'+type]=fn;}
    dispatchEvent(e){e.target=this;this['on'+e.type]?.(e);if(e.bubbles)fire(e.type,e);return true;}
    focus(){} select(){}
    setAttribute(k,v){this.attrs[k]=String(v);}
    removeAttribute(k){delete this.attrs[k];}
    click(){
      if(this.disabled)return;
      fire('click',{target:this});
      if(this.type==='submit' && this.form)fire('submit',{target:this.form,submitter:this});
    }
  }
  function parse(html,root) {
    const stack=[root];
    for(const token of html.matchAll(/<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g)) {
      const t=token[0];if(t.startsWith('<!--'))continue;
      if(t.startsWith('</')) {const tag=t.slice(2,-1).trim();while(stack.length>1){if(stack.pop().tag===tag)break;}continue;}
      if(!t.startsWith('<')){stack.at(-1)._text+=decode(t);continue;}
      const tag=t.match(/^<([\w-]+)/)[1], attrs={};
      const rest=t.slice(tag.length+1).replace(/\/?\s*>$/,'');
      for(const m of rest.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g))attrs[m[1]]=decode(m[2]??m[3]??m[4]??'');
      const n=new Node(tag,attrs,stack.at(-1));stack.at(-1).children.push(n);
      if(!['input','img','br','hr','meta','link','path','rect'].includes(tag) && !t.endsWith('/>'))stack.push(n);
    }
  }
  const root=new Node('document');
  const html=fs.readFileSync(path.join(base,'visual/ui/index.html'),'utf8').replace(/<head>[\s\S]*?<\/head>/,'');
  parse(html,root);
  root.getElementById=id=>root.querySelector('#'+id);
  root.addEventListener=(type,fn)=>{if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn);};
  return root;
}
function replay({continuation=true, environment='production', locked=false}={}) {
  const document=dom(), receivers=[], frames=[], snapshots=[], trace=[], tasks=[];
  let now=1000, state, driver, timeoutCount=0;
  const context=vm.createContext({document, console, Uint8Array, Map, Set,
    Date:class extends Date {static now(){return now;}},
    Event:class {constructor(type,options={}){this.type=type;Object.assign(this,options);}},
    FormData:class extends Map {constructor(){super();}},
    setInterval(){return 1;},clearInterval(){},
    setTimeout(fn,delay){tasks.push({fn,at:now+delay});timeoutCount++;},
    crypto:{getRandomValues:b=>b.fill(1)}, performance:{now:()=>now},
    chrome:{webview:{addEventListener(type,fn){assert.equal(type,'message');receivers.push(fn);},postMessage(m){frames.push(JSON.parse(JSON.stringify(m)));}}}});
  const load=rel=>vm.runInContext(fs.readFileSync(path.join(base,rel),'utf8'),context,{filename:rel});
  load('visual/ui/setup-forms.js');
  context.module={exports:{}};load('visual/ui/app.js');
  const app=context.module.exports;delete context.module;
  const forms=context.SetupForms, original=forms.reduce;
  forms.reduce=(s,m)=>{
    state=original(s,m);
    snapshots.push(JSON.stringify(state));
    trace.push({message:m.type,view:forms.viewKey(state),bank:state.bank?.stage??null,
      progress:state.bank?.progress??null,fault:state.fault,proof:!!state.proof});
    return state;
  };
  app.bindPage({document,webview:context.chrome.webview,forms,
    crypto:context.crypto,clock:()=>now,interval(){},FormData:context.FormData});
  if(continuation)load('visual/source/setup-exe/setup-test-journey.js');
  load('visual/source/setup-exe/setup-test-driver.js');
  if(continuation)driver=context.SetupTestDriver.start({accountId:'a'.repeat(32),slug:'fixture',continuation:true},context);
  function emit(m){for(const fn of receivers)fn({data:m});}
  function snapshot(label){return {label,view:forms.viewKey(state),bank:state.bank?.stage??null,
    progress:state.bank?.progress??null,fault:state.fault,proof:!!state.proof,
    keyBoxes:!!document.querySelector('#bankClientId')&&!!document.querySelector('#bankSecret'),
    saves:frames.filter(m=>m.type==='bank-keys-save').length};}
  function advance(ms){const target=now+ms;while(tasks.some(t=>t.at<=target)){
    tasks.sort((a,b)=>a.at-b.at);const t=tasks.shift();now=t.at;t.fn();}now=target;}
  const boot={type:'boot',run:ids.run,build:'offline-journey',catalog:ids.catalog,
    catalogue:{promptKeys:['answer.check'],disclosures:[],doctorStates:[],reasons:[]},
    allowedOperations:[{operation:ids.operation,view:'finish',provider:'brain',mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,
      helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed costs']}};
  emit({...boot,flow:JSON.parse(fs.readFileSync(path.join(base,'visual/ui/flow.json'),'utf8'))});
  emit({v:2,type:'hello-ack',run:ids.run,build:boot.build,catalog:boot.catalog,lease:ids.lease,nextSeq:1});
  const prompt={v:2,type:'prompt',run:ids.run,lease:ids.lease,seq:1,request:ids.request,
    key:'answer.check',revision:1,binding:ids.binding,context:{answerReceipt:ids.answer,sourceReceipt:ids.source}};
  emit(prompt);
  emit({type:'answer-preview',run:ids.run,binding:ids.binding,answerReceipt:ids.answer,sourceReceipt:ids.source,
    question:'Synthetic fixture question.',figurePeriod:'Recorded amount and period.',coverage:'Synthetic record only.',
    gaps:'No missing records.',estimates:'No estimates.',sourceCheck:'Check the synthetic source.'});
  assert.equal(state.pending?.key,'answer.check');
  assert.ok(document.querySelector('button[data-action="matched"]'),'real five-part card reached');
  if(driver)driver.tick();else document.querySelector('button[data-action="matched"]').click();
  assert.ok(frames.some(m=>m.type==='reply'&&m.action==='matched'),'real bound acceptance sent');
  emit({v:2,type:'consumed',run:ids.run,lease:ids.lease,seq:1,request:ids.request,outcome:'accepted'});
  assert.equal(state.verifiedAnswer,ids.answer);
  // This engine event supplies the driver's :at:sources suffix. It is not the current screen.
  const flow=JSON.parse(fs.readFileSync(path.join(base,'visual/ui/flow.json'),'utf8'));
  const source=flow.screens.sources;
  emit({type:'event',event:{protocol:1,seq:1,id:'9'.repeat(32),phase:source.phase,step:'sources',
    minutes:null,state:source.state,message:source.message,completed:[],actions:source.actions}});
  emit({type:'installation-finish',run:ids.run,operation:ids.operation,hostname:'brain.example.invalid',
    files:'indexed',connection:'verified',answerReceipt:ids.answer,checks:'done',fileCount:1});
  assert.equal(forms.viewKey(state),'finish');
  const finish=snapshot('finish');
  if(driver)driver.tick();else document.querySelector('button[data-action="finish-open-bank"]').click();
  assert.ok(frames.some(m=>m.type==='finish-open-bank'&&m.operation===ids.operation));
  const loading=snapshot('bank loading');
  emit({type:'bank-keys-ready',operation:ids.operation,environment,sandboxHarness:continuation,environmentLocked:locked,registered:false});
  const entry=snapshot('bank ready');
  if(driver)driver.tick();
  function values(operation=ids.operation){
    assert.ok(frames.some(m=>m.type==='setup-test-bank-values'),'native values request reached');
    const m={type:'setup-test-bank-values',operation,clientId:'TESTONLY-client',secret:'TESTONLY-value'};
    emit(m);return m;
  }
  return {document,frames,snapshots,trace,driver,emit,advance,snapshot,finish,loading,entry,values,
    get state(){return state;},get timeoutCount(){return timeoutCount;},tick(){driver?.tick();},ids};
}
module.exports={replay,base};
