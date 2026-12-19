'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const forms=require('../ui/setup-forms.js'),app=require('../ui/app.js'),flow=require('../ui/flow.json');
const operation='2'.repeat(32),run='1'.repeat(32),fake='TESTONLY-secret',client='TESTONLY-client';
function page(clipboard){
 const nodes=new Map(),sent=[],states=[],snapshots=[],listeners={};let receive;
 const get=id=>{if(!nodes.has(id))nodes.set(id,{value:'',innerHTML:'',textContent:'',hidden:false,checked:false,focus(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});return nodes.get(id);};
 let screenHtml='';
 Object.defineProperty(get('screen'),'innerHTML',{get(){return screenHtml;},set(value){screenHtml=value;for(const id of ['bankClientId','bankSecret'])get(id).value='';}});
 const doc={getElementById:get,addEventListener(type,fn){listeners[type]=fn;},querySelectorAll(){return [];}};
 const adapter={...forms,reduce(s,m){assert.ok(!JSON.stringify(m).includes(fake),'secret never reaches reducer');
  const next=forms.reduce(s,m);states.push(JSON.stringify(next));return next;}};
 app.bindPage({document:doc,forms:adapter,webview:{addEventListener(_,fn){receive=fn;},postMessage(m){
  if(m.type==='bank-keys-save'){assert.equal(get('bankSecret').value,'');assert.equal(get('bankClientId').value,'');}
  sent.push(JSON.parse(JSON.stringify(m)));snapshots.push([...nodes.values()].map(n=>n.innerHTML+n.textContent).join(''));
 }},crypto:{getRandomValues:b=>b.fill(1)},clock:()=>1000,interval(){},FormData:Map,clipboard});
 const send=data=>receive({data});
 send({type:'boot',flow,run,build:'offline-bank',catalog:'4'.repeat(64),catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
 allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Reviewed costs']}});
 send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'loading',answerReceipt:null});
 const click=name=>listeners.click({target:{closest(){return {type:'button',disabled:false,dataset:{action:name}};}}});
 click('finish-open-bank');assert.equal(sent.at(-1).type,'finish-open-bank','actual owner action reached');
 send({type:'bank-keys-ready',operation,environment:'sandbox',environmentLocked:false,registered:false});
 function save(id=client,secret=fake,registered=true,real=true){
  get('bankClientId').value=id;get('bankSecret').value=secret;get('bankRegistered').checked=registered;get('bankReal').checked=real;
  const form={closest(){return this;}};
  listeners.submit({target:form,submitter:{disabled:false,dataset:{action:'bank-keys-save'}},preventDefault(){}});
 }
 return {get,sent,states,snapshots,save,click,send};
}
test('return-address helper shows a copy button, labelled picture and calm Google heads-up',()=>{
 const p=page(),html=p.get('screen').innerHTML;
 assert.match(html,/data-action="bank-copy-address"[^>]*>Copy address<\/button>/);
 assert.match(html,/role="img" aria-label="Plaid Dashboard: Allowed redirect URIs"/);
 assert.match(html,/Allowed redirect URIs/);assert.match(html,/Paste the address here, then save/);
 assert.match(html,/Plaid may ask you to complete a Google check/);
 assert.match(html,/id="bank-copy-status"[^>]*role="status"[^>]*aria-live="polite"/);
 assert.doesNotMatch(html,/style=|<img|<iframe|—/);
});
test('copy uses the visible Brain address only and preserves the pending paste and registration choice',async()=>{
 const copied=[];let resolve;
 const p=page({writeText(value){copied.push(value);return new Promise(done=>{resolve=done;});}});
 p.get('bankClientId').value=client;p.get('bankSecret').value=fake;p.get('bankRegistered').checked=false;
 const before=p.sent.length,states=p.states.length;
 p.click('bank-copy-address');
 assert.deepEqual(copied,['https://brain.example.invalid/app/connect/bank'],'real copy decision reached');
 assert.doesNotMatch(p.get('bank-copy-status').textContent,/Copied/);
 resolve();await Promise.resolve();await Promise.resolve();
 assert.match(p.get('bank-copy-status').textContent,/Copied.*Plaid/);
 assert.equal(p.get('bankClientId').value,client);assert.equal(p.get('bankSecret').value,fake);
 assert.equal(p.get('bankRegistered').checked,false,'copy does not confirm registration');
 assert.equal(p.sent.length,before);assert.equal(p.states.length,states,'copy does not repaint or store key fields');
 assert.ok(![...p.states,...p.snapshots].join('').includes(fake));
});
test('copy failure offers a selectable-address fallback without claiming success or clearing keys',async()=>{
 for(const kind of ['absent','throw','reject']){
 let calls=0;const clipboard=kind==='absent'?undefined:{writeText(){calls++;if(kind==='throw')throw Error('denied');return Promise.reject(Error('denied'));}};
 const p=page(clipboard);assert.match(p.get('screen').innerHTML,/class="bank-return"/,'selectable visible address reached');
 p.get('bankSecret').value=fake;const before=p.sent.length;
 p.click('bank-copy-address');await Promise.resolve();await Promise.resolve();
 assert.equal(calls,kind==='absent'?0:1,'clipboard decision reached');
 assert.match(p.get('bank-copy-status').textContent,/Select the address above and copy it yourself/);
 assert.doesNotMatch(p.get('bank-copy-status').textContent,/Copied/);
 assert.equal(p.get('bankSecret').value,fake);assert.equal(p.sent.length,before);
 }
});
test('copy is admitted only on the bank entry screen and cannot bypass help or an active save',()=>{
 const copied=[],p=page({writeText(value){copied.push(value);return Promise.resolve();}});
 p.click('bank-copy-address');assert.equal(copied.length,1,'copy decision reached on entry');
 p.save();assert.equal(p.sent.at(-1).type,'bank-keys-save','active save decision reached');
 p.click('bank-copy-address');assert.equal(copied.length,1);
 const q=page({writeText(value){copied.push(value);return Promise.resolve();}});
 q.click('help-panel');assert.ok(q.states.some(s=>JSON.parse(s).help?.open),'help decision reached');
 q.click('bank-copy-address');assert.equal(copied.length,1);
 const r=page({writeText(value){copied.push(value);return Promise.resolve();}});
 r.click('bank-keys-later');assert.equal(JSON.parse(r.states.at(-1)).bank,null,'bank entry closed');
 r.click('bank-copy-address');assert.equal(copied.length,1);
});
test('page transports a valid pair once, clears fields, and keeps all state, help and display sinks clean',()=>{
 const p=page();p.save();p.save();
 const saves=p.sent.filter(m=>m.type==='bank-keys-save');assert.equal(saves.length,1);assert.equal(saves[0].clientId,client);assert.equal(saves[0].secret,fake);
 assert.equal(p.get('bankSecret').value,'');assert.equal(p.get('bankClientId').value,'');
 assert.ok(![...p.states,...p.snapshots].join('').includes(fake));
});
test('empty, invalid and duplicate keys show plain validation errors after the real form action',()=>{
 for(const [id,secret,registered,error] of [['',fake,true,/Client ID/],[client,'',true,/Secret/],['bad key',fake,true,/Client ID/],[client,client,true,/different/],[client,fake,false,/return address/]]){
 const p=page();p.save(id,secret,registered);assert.equal(p.sent.filter(m=>m.type==='bank-keys-save').length,0);
 assert.match(p.get('bank-error').textContent,error);assert.equal(p.get('bankSecret').value,'');assert.equal(p.get('bankClientId').value,'');}
});
test('Do this later clears a pending paste and sends only a close notification',()=>{
 const p=page();p.get('bankSecret').value=fake;p.click('bank-keys-later');
 assert.equal(p.sent.at(-1).type,'bank-keys-later');assert.ok(!JSON.stringify(p.sent).includes(fake));assert.ok(!p.states.join('').includes(fake));assert.equal(p.get('bankSecret').value,'');
});
test('native source binds hostname, uses bounded stdin without shell/console, and only opens after saved receipt',()=>{
 const root=path.resolve(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p),'utf8');
 const helper=read('source/setup-exe/SetupBankKeys.cs'),host=read('source/setup-exe/VisualHost.cs');
 assert.match(helper,/start.CreateNoWindow = true/);assert.match(helper,/start.UseShellExecute = false/);
 assert.match(helper,/child.StandardInput.Write\(payload\)/);assert.match(helper,/EnvironmentVariables.Clear/);
 assert.doesNotMatch(helper,/File.Write|Log\(|Console\.|ConPTY|EnvironmentVariables\["(?:secret|clientId)"\]/i);
 const save=host.slice(host.indexOf('private async Task SaveBankKeys'),host.indexOf('private void BeginRuntimePreparation'));
 assert.ok(save.indexOf('outcome == "saved"') < save.indexOf('OpenFinishedBank(operation)'));
 assert.match(save,/message\["clientId"\] = message\["secret"\] = null/);assert.match(save,/Clipboard.Clear\(\)/);
 assert.match(host,/QueueFinishedBrowser\("bank", operation, new Uri\(finishAddress, "\/app\/connect\/bank"\), "bank-open-result"\)/);
});
test('a rejected native duplicate cannot release the active save lease (source probe; native replay required)',()=>{
 const host=fs.readFileSync(path.resolve(__dirname,'../source/setup-exe/VisualHost.cs'),'utf8');
 const method=host.slice(host.indexOf('private async Task SaveBankKeys'),host.indexOf('private void BeginRuntimePreparation'));
 assert.ok(method.includes('if (bankSaving || operation != bankScreenOperation'),'native duplicate admission decision reached');
 assert.match(method,/if \(ownsSave\) bankSaving = false/,'only the admitted native invocation may release the lease');
});

test('late finish receipts keep an in-progress bank paste intact without storing it in state',()=>{
 const p=page();p.get('bankClientId').value=client;p.get('bankSecret').value=fake;
 p.send({type:'installation-finish',run,operation,hostname:'brain.example.invalid',files:'loading',connection:'verified',answerReceipt:null});
 assert.equal(p.get('bankSecret').value,fake,'actual late Finish receipt reached the page');
 assert.equal(p.get('bankClientId').value,client);assert.ok(!p.states.join('').includes(fake));
});
test('opening help clears both paste fields and keeps the real help fixture free of key values',()=>{
 const p=page();p.get('bankClientId').value=client;p.get('bankSecret').value=fake;p.click('help-panel');
 assert.equal(p.get('bankSecret').value,'');assert.equal(p.get('bankClientId').value,'');
 assert.ok(p.states.some(s=>JSON.parse(s).help?.open),'real help decision reached');
 assert.ok(![...p.states,...p.snapshots,JSON.stringify(p.sent),p.get('help-panel').innerHTML].join('').includes(fake));
});
test('native bank/daily methods and staged helpers stay aligned without removing TEST seams',()=>{
 const root=path.resolve(__dirname,'..'),staged=path.resolve(root,'..'),source=path.join(root,'source/setup-exe');
 const read=(dir,name)=>fs.readFileSync(path.join(dir,name),'utf8');
 for(const name of ['bank-key-runner.mjs','bank-daily.mjs'])assert.equal(read(staged,name),read(source,name),name);
 for(const [from,to] of [['private async Task ReopenConnection(','private bool RequestFinishCheckStop('],['private async Task SaveBankKeys(','private void BeginRuntimePreparation(']]) {
  const method=text=>text.slice(text.indexOf(from),text.indexOf(to,text.indexOf(from)));
  const actual=method(read(source,'VisualHost.cs'));assert.ok(actual.length>100,'owning method reached');
  assert.equal(method(read(staged,'VisualHost.cs')),actual);
 }
 const bank=read(source,'SetupBankKeys.cs');assert.match(bank,/#if SETUP_TEST\s+TestSetup.AddBankEnvironment/);
 assert.equal(bank.replace('#if SETUP_TEST\n            TestSetup.AddBankEnvironment(start.EnvironmentVariables);\n#endif\n',''),read(staged,'SetupBankKeys.cs'));
});
test('the real page accepts a daily-only repair result after returning from bank save',()=>{
 const p=page();p.save();p.send({type:'bank-keys-result',operation,outcome:'saved',daily:{state:'attention',nextRun:null}});
 assert.match(p.get('screen').innerHTML,/Setup could not verify daily refresh/);
 p.click('bank-keys-later');p.click('daily-review');p.click('finish-fix-daily');
 assert.equal(p.sent.at(-1).type,'finish-reconnect');assert.equal(p.sent.at(-1).provider,'daily');
 p.send({type:'daily-repair-result',operation:'9'.repeat(32),daily:{state:'on',nextRun:'2030-01-03T09:00:00.000Z'}});
 assert.equal(JSON.parse(p.states.at(-1)).reconnect,'daily','stale capability decision reached');
 p.send({type:'daily-repair-result',operation,daily:{state:'on',nextRun:'2030-01-03T09:00:00.000Z'}});
 assert.equal(JSON.parse(p.states.at(-1)).reconnect,null);
 assert.match(p.get('screen').innerHTML,/Daily updates[\s\S]*?Next run [^<]+Keep this PC on and signed in/);
 assert.equal(JSON.parse(p.states.at(-1)).fault,null);
});

test('a real bank needs its own explicit confirmation before any save',()=>{
 const p=page();p.save(client,fake,true,false);
 assert.match(p.get('bank-error').textContent,/real bank/);
 assert.equal(p.sent.filter(m=>m.type==='bank-keys-save').length,0);
});
