'use strict';
// Offline production renderer + interaction adapter. No CLI, browser or network.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.PREVIEWS18_REVIEW_ROOT || path.resolve(__dirname, '..');
const flow = require(path.join(root, 'ui/flow.json'));
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
global.SetupForms = forms;
function load(reduced = false) {
  const listeners = {}, mediaListeners = [];
  const media = {matches:reduced, addEventListener(type, fn){mediaListeners.push(fn);}};
  const doc = {addEventListener(type, fn){listeners[type]=fn;},querySelectorAll(){return [];}};
  const context = {window:{}, document:doc, matchMedia:()=>media};
  vm.runInNewContext(fs.readFileSync(path.join(root,'ui/popup-loops.js'),'utf8'), context);
  return {api:context.window.SetupPopupLoops, listeners, media, mediaListeners};
}
const event = step => ({protocol:1,seq:1,id:'fixture-event',phase:flow.screens[step].phase,step,
  minutes:flow.screens[step].minutes,state:flow.screens[step].state,message:flow.screens[step].message,
  completed:flow.screens[step].previewCompleted,actions:flow.screens[step].actions});

test('real renderer presents a named picture with a still first',()=>{
  global.SetupPopupLoops=load().api;
  const html=app.render(flow,event('claude'));
  assert.match(html,/What you’ll see/);
  assert.match(html,/<img[^>]*src="media\/claude-poster.png"/);
  assert.doesNotMatch(html,/<img[^>]*src="media\/claude.webp"/);
  assert.match(html,/data-preview-motion="media\/claude.webp"/);
  assert.match(html,/<button[^>]*type="button"[^>]*data-preview-toggle/);
});

test('flow maps the upcoming approval assets and preserves retired welcome pictures offscreen',()=>{
  const expected=['windows','claude','claude-wait','claude-authorize','google','google-wait',
    'google-warning-continue','passkey','passkey-wait','plan-check','plan-upgrade',
    'cloudflare-consent'];
  const used=new Set(Object.values({...flow.screens,...flow.solo}).flatMap(s=>s.previewPictures??[]));
  for(const key of expected) assert.ok(used.has(key),key);
  for(const key of ['download-warning','ready']) {
    assert.equal(used.has(key),false,'obsolete welcome picture is not shown: '+key);
    assert.match(load().api.markup('offline-retained-asset',[key]),/<img/,'original asset is preserved');
  }
  for(const key of ['cloudflare-open','cloudflare-wait','google.choice','windows.ready','passkey.start','plan-open'])
    assert.ok(flow.solo[key].previewPictures?.length,key);
  // QA 12-02: the account picture was a screenshot of the old installer (removed phase row); the step shows none.
  assert.equal(flow.solo['cloudflare.account'].previewPictures,undefined);
  assert.equal(flow.screens.account.previewPictures,undefined);
  assert.match(load().api.markup('offline-retained-asset',['cloudflare-account']),/<img/,'original asset is preserved offscreen');
  assert.deepEqual(flow.solo['model.choice'].previewPictures,['anthropic-billing','anthropic-api-keys'],'secure entry retains the Console previews');
  for(const key of ['model-open','model-wait'])
    assert.deepEqual(flow.solo[key].previewPictures,['anthropic-billing','anthropic-api-keys'],key);
});

test('Cloudflare uses sanitized local captures and retains the primary action',()=>{
  global.SetupPopupLoops=load().api;
  const html=app.render(flow,event('cloudflare'));
  assert.match(html,/media\/cloudflare-consent-poster.png/);
  assert.match(html,/data-action="continue"/);
  // 18q (founder item 10): the picture sits inside the guided card, never in an empty side column.
  assert.match(html,/class="guide-card[^"]*"[\s\S]*What you’ll see/);
  assert.doesNotMatch(html,/data-action="preview/);
});

test('poster is restored on leave, blur, click and reduced motion changes',()=>{
  const {api,listeners,media,mediaListeners}=load();
  assert.equal(typeof api.bind,'function');
  assert.equal(Object.keys(listeners).length,0);
  const doc={addEventListener(type,fn){listeners[type]=fn;},querySelectorAll(){return [button];}};
  const image={src:'media/claude-poster.png'};
  const button={dataset:{previewPoster:'media/claude-poster.png',previewMotion:'media/claude.webp'},
    attrs:{},querySelector(){return image;},contains(target){return target===this;},
    setAttribute(k,v){this.attrs[k]=v;},closest(selector){return selector==='[data-preview-toggle]'?this:null;}};
  api.bind(doc);
  assert.ok(listeners.pointerover && listeners.focusin && listeners.click,'interaction handlers registered');
  listeners.pointerover({target:button,relatedTarget:null});assert.equal(image.src,'media/claude.webp');
  listeners.pointerout({target:button,relatedTarget:null});assert.equal(image.src,'media/claude-poster.png');
  listeners.focusin({target:button});assert.equal(image.src,'media/claude.webp');
  listeners.focusout({target:button,relatedTarget:null});assert.equal(image.src,'media/claude-poster.png');
  listeners.click({target:button});assert.equal(image.src,'media/claude.webp');
  listeners.click({target:button});assert.equal(image.src,'media/claude-poster.png');
  listeners.pointerover({target:button,relatedTarget:null});
  media.matches=true;assert.ok(mediaListeners.length);mediaListeners.forEach(fn=>fn({matches:true}));
  assert.equal(image.src,'media/claude-poster.png');
  listeners.click({target:button});assert.equal(image.src,'media/claude-poster.png');
  listeners.focusin({target:button});assert.equal(image.src,'media/claude-poster.png');
  listeners.pointerover({target:button,relatedTarget:null});assert.equal(image.src,'media/claude-poster.png');
});

test('unknown preview paths cannot become image sources',()=>{
  const {api}=load();
  const good=api.markup('claude',flow.solo['claude-open'].previewPictures);assert.match(good,/<img/);
  assert.equal(api.markup('unknown',['../../private.png']), '');
  assert.equal(api.markup('unknown',['https://example.invalid/image.png']), '');
});

test('gallery navigation selects one picture, resets motion and bounds both ends',()=>{
  const {api,listeners}=load();
  const pages=[{hidden:false},{hidden:true},{hidden:true}];
  const count={textContent:'1 of 3'};
  const image={src:'media/claude.webp'};
  const picture={dataset:{previewMotion:'media/claude.webp',previewPoster:'media/claude-poster.png'},
    querySelector(){return image;},setAttribute(){}};
  const controls=[-1,1].map(step=>({disabled:step<0,dataset:{previewStep:String(step)},focus(){this.focused=true;},
    closest(selector){return selector==='[data-preview-gallery]'?gallery:selector==='[data-preview-step]'?this:null;}}));
  const gallery={querySelectorAll(selector){return selector==='[data-preview-page]'?pages:
    selector==='[data-preview-toggle]'?[picture]:controls;},querySelector(selector){return selector==='[data-preview-count]'?count:controls.find(c=>!c.disabled);}};
  api.bind({addEventListener(type,fn){listeners[type]=fn;}});
  const click=button=>listeners.click({target:button});
  click(controls[1]);assert.deepEqual(pages.map(p=>p.hidden),[true,false,true]);
  assert.equal(image.src,'media/claude-poster.png');assert.equal(count.textContent,'2 of 3');
  click(controls[1]);assert.equal(count.textContent,'3 of 3');assert.equal(controls[1].disabled,true);
  assert.equal(controls[0].focused,true);
  click(controls[1]);assert.equal(count.textContent,'3 of 3');
  click(controls[0]);click(controls[0]);assert.equal(count.textContent,'1 of 3');assert.equal(controls[0].disabled,true);
});

test('preview clicks reach the live page handlers without sending an installer action',()=>{
  global.SetupPopupLoops=load().api;
  const nodes=new Map(),listeners={},sent=[];let receive;
  const get=id=>{if(!nodes.has(id)) nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},
    addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
  const doc={getElementById:get,querySelectorAll(){return [];},addEventListener(type,fn){(listeners[type]??=[]).push(fn);}};
  const webview={postMessage(message){sent.push(message);},addEventListener(type,fn){receive=fn;}};
  app.bindPage({document:doc,webview,forms,crypto:{},clock:()=>0,interval(){},FormData:Map});
  const run='1'.repeat(32),lease='2'.repeat(32),operation='3'.repeat(32),catalog='4'.repeat(64);
  receive({data:{type:'boot',flow,run,build:'fixture-build',catalog,
    catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
    allowedOperations:[{operation,view:'cloudflare',provider:'cloudflare',mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,
      certificateNoteVersion:null,welcomeCosts:['Reviewed cost']}}});
  receive({data:{v:2,type:'hello-ack',run,lease,build:'fixture-build',catalog,nextSeq:1}});
  receive({data:{type:'view',run,key:'cloudflare-open',workTick:1}});
  assert.match(get('screen').innerHTML,/cloudflare-consent-poster/);
  assert.equal(sent[0].type,'ui-ready','real handshake reached');
  const before=sent.length,image={src:'media/claude-poster.png'};
  const picture={dataset:{previewMotion:'media/claude.webp',previewPoster:'media/claude-poster.png'},
    closest(selector){return selector==='[data-preview-toggle]'?this:null;},querySelector(){return image;},setAttribute(){}};
  for(const handler of listeners.click) handler({target:picture});
  assert.equal(sent.length,before,'preview interaction has no bridge authority');
  const button={disabled:false,type:'button',dataset:{action:'provider'},form:new Map([['operation',operation]])};
  const target={closest(selector){return selector==='button[data-action]'?button:null;}};
  for(const handler of listeners.click) handler({target});
  assert.equal(sent.length,before+1,'main button remains available after preview interaction');
  assert.equal(sent.at(-1).type,'provider-open');
});

test('all rendered preview paths stay local and every poster has descriptive alt text',()=>{
  const {api}=load();
  let images=0;
  for(const [key,screen] of Object.entries(flow.solo)) {
    const html=api.markup(key,screen.previewPictures);
    for(const [,alt,source] of html.matchAll(/<img alt="([^"]+)" src="([^"]+)"/g)) {
      images++;assert.ok(alt.length>20);assert.match(source,/^media\/[a-z-]+-poster\.png$/);
      assert.ok(fs.existsSync(path.join(root,'ui',source)));
    }
    assert.doesNotMatch(html,/data-action=|<form|<a /);
  }
  assert.ok(images>=25,'reached actual mapped image markup');
});

test('bundle readback allowlist and staging map include the exact shipped UI',()=>{
  const verifier=fs.readFileSync(path.join(root,'source/setup-exe/verify-ui-bundle.ps1'),'utf8');
  const expected=[...verifier.matchAll(/'ui\/([^']+)'/g)].map(match=>match[1]);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'ui-manifest.json'),'utf8'));
  assert.ok(expected.length>=30,'reached the real non-empty readback allowlist');
  assert.deepEqual([...expected].sort(),Object.keys(manifest.files).sort());
  const staging=JSON.parse(fs.readFileSync(path.join(root,'ci/copy-map.json'),'utf8'));
  for(const name of Object.keys(manifest.files)) assert.ok(staging.files.some(entry=>
    entry.source==='machine-prep/setup-exe/visual/ui/'+name && entry.destination===entry.source),name);
});

test('native preview boot acknowledges every actual capture fixture with all three page scripts loaded',()=>{
  const nodes=new Map(),sent=[];let receive,frames=0;
  const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,
    addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
  const document={getElementById:get,addEventListener(){},querySelectorAll(){return [];}};
  const window={document,location:{origin:'https://setup.invalid'},setInterval(){},
    requestAnimationFrame(fn){frames++;fn();},chrome:{webview:{
      postMessage(message){sent.push(message);},addEventListener(type,fn){receive=fn;}}}};
  const context=vm.createContext({window});
  for(const name of ['popup-loops.js','setup-forms.js','app.js'])
    vm.runInContext(fs.readFileSync(path.join(root,'ui',name),'utf8'),context,{filename:name});
  assert.equal(typeof receive,'function','reached production page binding');
  receive({data:{type:'boot',flow,preview:true}});
  assert.equal(sent.shift().type,'ready');
  let reached=0;
  // CaptureFixtures builds these events from flow.json, not the older state-fixtures.json messages.
  for(const [step,screen] of Object.entries(flow.screens)) {
    const minutes=flow.steps.filter(item=>!screen.previewCompleted.includes(item.id))
      .reduce((total,item)=>total+item.estimateMinutes,0);
    const fixture={...event(step),id:String(++reached).padStart(32,'0'),minutes:minutes||null};
    assert.equal(app.validate(flow,fixture),true,step);
    receive({data:{type:'fixture-reset'}});
    receive({data:{type:'event',event:fixture}});
    assert.deepEqual(JSON.parse(JSON.stringify(sent.pop())),
      {type:'rendered',id:fixture.id,seq:1,step},step);
    assert.match(get('screen').innerHTML,/id="screen-title"/,step);
    if(step==='welcome')assert.doesNotMatch(get('screen').innerHTML,/data-preview-gallery/);
    if(step==='ready')assert.match(get('screen').innerHTML,/data-preview-gallery[^]*media\/windows-poster\.png/);
  }
  assert.equal(reached,38);assert.equal(frames,2*reached);assert.equal(sent.length,0);
});

test('visible gallery typography meets the unchanged native 16px capture gate',()=>{
  global.SetupPopupLoops=load().api;
  const css=fs.readFileSync(path.join(root,'ui/app.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
  const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
  assert.match(host,/Convert.ToDouble\(metrics\["minFont"\]\)<16/,'reached native font decision');
  // Deliberately a declaration-level font probe, not a layout/browser simulation.
  // These exact selectors set the visible leaf fonts measured by CaptureFixtures.
  const rules=[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const probes=[
    // 18q (founder item 10): no pager buttons or helper hint; the guided card's visible leaves instead.
    ['.popup-loops figcaption',/<figcaption>[^<]+<\/figcaption>/],
    ['.guide-title',/<h2 class="guide-title">[^<]+<\/h2>/],
    ['.guide-steps li',/<li class="(?:now|next|done)"[^>]*>/],
    ['.guide-note',/<p class="guide-note">/]
  ];
  // A single welcome picture has no navigation. Exercise those same visible
  // navigation leaves on the real multi-picture Google gallery instead.
  const welcome=app.render(flow,event('welcome'))+app.render(flow,event('google'));
  let reached=0;const violations=[];
  for(const [selector,markup] of probes) {
    assert.match(welcome,markup,'reached visible welcome leaf: '+selector);
    const sizes=rules.filter(rule=>rule[1].trim()===selector)
      .flatMap(rule=>[...rule[2].matchAll(/font-size:\s*(\d+(?:\.\d+)?)(px|rem)\s*;/g)]);
    assert.ok(sizes.length,'reached font declaration: '+selector);reached++;
    const [,size,unit]=sizes.at(-1);const pixels=Number(size)*(unit==='rem'?16:1);
    if(pixels<16)violations.push(selector+'='+pixels+'px');
  }
  assert.equal(reached,4,'all four visible gallery font decisions reached');
  assert.deepEqual(violations,[],'RENDER_LAYOUT_INVALID: gallery minFont below 16px');
});
