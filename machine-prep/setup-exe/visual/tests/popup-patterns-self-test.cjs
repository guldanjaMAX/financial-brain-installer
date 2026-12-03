'use strict';
// Lane-owned offline probes. Production reducer and DOM adapter; no CLI or browser.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const previewPage = { window: {}, document: { addEventListener() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }) };
vm.runInNewContext(fs.readFileSync(path.join(root, 'ui/popup-loops.js'), 'utf8'), previewPage);
global.SetupPopupLoops = previewPage.window.SetupPopupLoops;
const id = n => n.toString(16).padStart(32, '0');
const digest = n => n.toString(16).padStart(64, '0');
const run = id(1), lease = id(2), operation = id(3), request = id(4), binding = digest(5);
const wire = (type, rest) => ({v:2, type, run, lease, ...rest});
function drive(provider = 'google') {
  let decisions = 0, output = [];
  let state = forms.initial();
  const dispatch = message => { decisions++; state = forms.reduce(state, message); if(state.outbox) output.push(state.outbox); return state; };
  dispatch({type:'clock',now:0});
  dispatch({type:'boot',run,build:'fixture-build',catalog:digest(6),
    catalogue:{promptKeys:['windows.ready','passkey.choice','passkey.start'],disclosures:[],doctorStates:[],reasons:[]},
    allowedOperations:[{operation,view:provider,provider,mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed cost']}});
  dispatch(wire('hello-ack',{build:'fixture-build',catalog:digest(6),nextSeq:1}));
  dispatch({type:'view',run,key:provider+'-open',workTick:1});
  return {dispatch, output, get state(){return state;},get decisions(){return decisions;},
    render:()=>forms.render(state,flow.solo),
    open(){dispatch(wire('operation-open',{seq:1,request,operation,provider,binding,mode:'browser'}));},
    act(action){const m=forms.actionMessage(state,action,new Map()); if(m)dispatch(m);return m;}};
}
for(const provider of ['cloudflare','claude','google']) {
  test(provider+' explains the browser departure with an inline guide',()=>{
    const d=drive(provider); assert.equal(forms.viewKey(d.state),provider+'-open');
    const html=d.render();
    assert.match(html,/class="handoff-visual"/);
    if (provider === 'cloudflare') {
      assert.match(html,/src="media\/cloudflare-consent-poster.png"/);
      assert.match(html,/click Authorize/i);
    }
    else assert.match(html,/<img alt="[^"]+" src="media\/[^"]+-poster\.png"/);
    assert.doesNotMatch(html,/See a setup example|Sign in and review access/);
  });
  test(provider+' waits with live liveness and bound recovery controls',()=>{
    const d=drive(provider);d.open();assert.ok(d.state.operation);assert.equal(d.state.fault,null);
    const html=d.render();
    // Claude's native adapter owns its verification and controls.
    if (provider === 'claude') {
      assert.doesNotMatch(html,/data-action="(?:copy-link|reopen|cancel)"/);
      assert.match(html,/class="handoff-visual"/);
      return;
    }
    assert.match(html,/id="provider-live"/);
    for(const action of ['copy-link','reopen','cancel'])assert.ok(html.includes('data-action="'+action+'"'));
    const m=d.act('cancel');assert.deepEqual(m,{type:'provider-control',operation,request,binding,action:'cancel'});
    assert.ok(d.state.operation,'cancel request alone cannot declare completion');
  });
}
test('only a matching verified receipt returns from the browser',()=>{
  const d=drive();d.open();const reached=d.decisions;assert.ok(d.state.operation);
  const result=wire('operation-result',{operation,request,binding,result:'verified',reason:'none'});
  d.dispatch({...result,request:id(8)});assert.ok(d.state.operation);assert.equal(d.state.view,'google-open');
  d.dispatch(result);assert.equal(d.state.operation,null);assert.equal(d.state.view,'foreground-return');
  assert.equal(d.decisions,reached+2);assert.equal(d.act('copy-link'),null);
});
test('browser feedback is bound to the active attempt and never verifies it',()=>{
  const d=drive();d.open();assert.ok(d.state.operation);
  const frame={type:'provider-feedback',run,operation,request,binding,action:'copy-link',outcome:'done'};
  d.dispatch({...frame,binding:digest(8)});assert.equal(d.state.providerFeedback,null);
  d.dispatch(frame);assert.equal(d.state.providerFeedback.action,'copy-link');assert.ok(d.state.operation);
  assert.match(d.render(),/Link copied/);assert.doesNotMatch(d.render(),/https:\/\/accounts/);
});
test('expired or cancelled browser results cannot complete a step',()=>{
  for(const result of ['expired','cancelled','failed']) {
    const d=drive();d.open();assert.ok(d.state.operation);assert.ok(d.decisions>=5);
    d.dispatch(wire('operation-result',{operation,request,binding,result,reason:result}));
    assert.equal(d.state.view,'provider-paused');assert.equal(d.state.operation,null);
  }
  const green=drive();green.open();green.dispatch(wire('operation-result',{operation,request,binding,result:'verified',reason:'none'}));
  assert.equal(green.state.view,'foreground-return');
});
test('Windows approval and passkey preflight include pictures without fake OS controls',()=>{
  for(const key of ['windows.ready','passkey.choice','passkey.start']) {
    const d=drive();const context=key==='windows.ready'?{tool:'git',publisherVerified:true}:
      key==='passkey.start'?{hostname:'brain.example.invalid',attempt:id(12)}:{hostname:'brain.example.invalid'};
    d.dispatch(wire('prompt',{seq:1,request,key,revision:1,binding,context}));
    assert.ok(d.state.pending,key);assert.match(d.render(),/<img alt="[^"]+" src="media\/[^"]+-poster\.png"/);
    assert.doesNotMatch(d.render(),/data-action="(?:yes|run-anyway|enter-pin)"/);
  }
});
test('browser elapsed and internal heartbeat update while YOUR TURN wording stays calm',()=>{
  const nodes=new Map(),sent=[];let receive,clockTick,now=0;
  const get=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
  const document={getElementById:get,addEventListener(){}};
  const webview={postMessage:m=>sent.push(m),addEventListener:(name,fn)=>{receive=fn;}};
  const app=require(path.join(root,'ui/app.js'));
  const observed=[];
  const timedForms={...forms,timing(state,screen){observed.push(forms.timing(state));return forms.timing(state,screen);}};
  app.bindPage({document,webview,forms:timedForms,crypto:{},clock:()=>now,interval:fn=>{clockTick=fn;},FormData:Map});
  const d=drive(); // Reuse the production boot shape, not its state.
  receive({data:{...d.state.boot,flow}});receive({data:wire('hello-ack',{build:'fixture-build',catalog:digest(6),nextSeq:1})});
  clockTick();receive({data:{type:'view',run,key:'google-open',workTick:1}});
  receive({data:wire('operation-open',{seq:1,request,operation,provider:'google',binding,mode:'browser'})});
  receive({data:{type:'browser-launch',run,operation,request,binding,status:'dispatched'}});
  receive({data:wire('heartbeat',{tick:1})});now=2000;clockTick();
  assert.match(observed.at(-1).liveness,/responding/);
  assert.equal(get('provider-live').textContent,'Opening Google sign-in in your browser...');
  assert.match(get('provider-elapsed').textContent,/2 sec/);
  now=17000;clockTick();assert.match(observed.at(-1).liveness,/out of date/);
  assert.equal(get('liveness').textContent,'');assert.match(get('provider-elapsed').textContent,/17 sec/);
  assert.equal(sent.filter(m=>m.type==='ui-ready').length,1,'handshake decision point reached');
});
test('native browser path keeps the WebView status visible and gates native recovery by attempt',()=>{
  const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
  const surface=fs.readFileSync(path.join(root,'source/setup-exe/ProviderSurface.cs'),'utf8');
  assert.match(host,/case "provider-control"/);assert.match(host,/providers\.Control/);
  assert.match(surface,/current\.Request\.Binding != binding/);
  assert.match(surface,/current\.Request\.Frame\["request"\]/);
  const browser=host.slice(host.indexOf('public Task OpenAsync(Uri uri'),host.indexOf('private static async Task AwaitOpen'));
  assert.ok(browser.indexOf('if (capability.Mode == "browser")')<browser.indexOf('new TableLayoutPanel'));
  assert.match(browser,/return;/);assert.match(host,/Clipboard\.SetText/);
});

test('pinned device approval accepts the provider mixed-case code and still rejects another origin',async()=>{
  const {pathToFileURL}=require('node:url');
  const {runCloudflareDeviceApproval}=await import(pathToFileURL(path.resolve(root,'../../../product-cli/operations/cloudflare-device-approval.mjs')));
  let decisions=0;
  async function arm(link,parts) {
    let opens=0,writes=0,finished=0;
    const result=await runCloudflareDeviceApproval({
      run:async onOutput=>{decisions++;const prompt=['To authorize Wrangler, please visit:',link,'and enter the code:',parts.join(''),'You have 5 minutes to approve this request.'].join('\n');
        onOutput(prompt.slice(0,50));onOutput(prompt.slice(50));return {status:0};},
      finish:result=>{finished++;return result.status;},write:()=>{writes++;},now:()=>0,showProgress:false,
      openBrowser:()=>{opens++;},browserOptions:{}});
    assert.equal(finished,1);assert.ok(writes>0);return {result,opens};
  }
  assert.deepEqual(await arm('https://dash.cloudflare.com/oauth2/device',['A','B','C','D']),{result:0,opens:1});
  assert.deepEqual(await arm('https://dash.cloudflare.com/oauth2/device',['a','B','c','D']),{result:0,opens:1});
  assert.deepEqual(await arm('https://provider.example.invalid/device',['a','B','c','D']),{result:1,opens:0});
  assert.equal(decisions,3);
});

test('live status and recovery requests have no power to verify the operation',()=>{
  const d=drive();d.open();assert.ok(d.state.operation);let reached=0;
  for(const message of [
    {type:'provider-control',operation,request:id(11),binding,action:'cancel'},
    {type:'provider-control',operation,request,binding:digest(12),action:'copy-link'},
    {type:'provider-control',operation,request,binding,action:'verified'}]) {
    reached++;const count=d.output.length;d.dispatch(message);assert.ok(d.state.operation);assert.equal(d.output.length,count);
  }
  d.dispatch(wire('status',{operation:'google',state:'verified',reason:'none',workTick:12}));
  assert.ok(d.state.operation);assert.notEqual(d.state.view,'foreground-return');
  const count=d.output.length;d.act('reopen');assert.equal(d.output.length,count+1);assert.equal(reached,3);
});

test('offline review pages render the actual screens without any executable action',()=>{
  if(!process.env.POPUP_REVIEW_OUTPUT)return;
  const output=path.resolve(process.env.POPUP_REVIEW_OUTPUT);fs.mkdirSync(output,{recursive:true});
  const css=fs.readFileSync(path.join(root,'ui/app.css'),'utf8');const pages=[];
  function page(name,state) {
    const html=forms.render(state,flow.solo);
    assert.match(html,/id="screen-title"/);assert.doesNotMatch(html,/<script/);
    const body='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; form-action \'none\'">'+
      '<title>Setup prompt review</title><style>'+css+'</style><div class="shell"><p class="detail">Inert offline review. Buttons do not run Setup.</p><main>'+html+'</main></div></html>';
    fs.writeFileSync(path.join(output,name+'.html'),body);pages.push(name);
  }
  for(const provider of ['cloudflare','claude','google']) {
    const d=drive(provider);page(provider+'-before',d.state);d.open();
    d.dispatch(wire('heartbeat',{tick:1}));d.dispatch({type:'clock',now:2000});page(provider+'-waiting',d.state);
  }
  for(const key of ['windows.ready','passkey.choice','passkey.start']) {
    const d=drive();d.dispatch(wire('prompt',{seq:1,request,key,revision:1,binding,context:key==='windows.ready'?{tool:'git',publisherVerified:true}:
      key==='passkey.start'?{hostname:'brain.example.invalid',attempt:id(12)}:{hostname:'brain.example.invalid'}}));page(key.replace('.','-'),d.state);
  }
  const index='<!doctype html><html lang="en"><meta charset="utf-8"><title>Setup popup review</title><h1>Setup popup review</h1><p>Inert review states. No accounts or provider traffic.</p><ul>'+pages.map(name=>'<li><a href="'+name+'.html">'+name+'</a></li>').join('')+'</ul></html>';
  fs.writeFileSync(path.join(output,'index.html'),index);assert.equal(pages.length,9);
});

test('the control contract accepts only bound recovery on the trusted page channel',()=>{
  const oracle=require(path.join(root,'contracts/reference.cjs'));
  const pending=wire('operation-open',{seq:1,request,operation,provider:'google',binding,mode:'browser'});
  const message={type:'provider-control',operation,request,binding,action:'copy-link'};
  const page={channel:'page',pageVerified:true,run,lease};let decisions=0;
  const validate=(m,session=page,active=pending)=>{decisions++;return oracle.validateMessage(m,session,active).ok;};
  assert.equal(validate(message),true);
  assert.equal(validate({...message,request:id(20)}),false);
  assert.equal(validate({...message,action:'verified'}),false);
  assert.equal(validate({...message,uri:'https://provider.example.invalid/'}),false);
  assert.equal(validate(message,{...page,channel:'control'}),false);
  assert.equal(validate(message,page,null),false);
  assert.equal(decisions,6);
});

test('UI identity hashes and the staging map include the reviewed popup files',()=>{
  const {createHash}=require('node:crypto');
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'ui-manifest.json')));
  for(const [name,hash] of Object.entries(manifest.files)) {
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root,'ui',name))).digest('hex'),hash,name);
  }
  const map=JSON.parse(fs.readFileSync(path.join(root,'ci/copy-map.json')));
  for(const name of ['popup-patterns-self-test.cjs','popup-native-self-test.ps1']) {
    assert.ok(map.files.some(item=>item.source==='machine-prep/setup-exe/visual/tests/'+name && item.source===item.destination),name);
  }
});
