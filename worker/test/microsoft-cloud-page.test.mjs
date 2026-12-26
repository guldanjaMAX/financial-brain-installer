import test from 'node:test';
import assert from 'node:assert/strict';
import {Script} from 'node:vm';
import {MICROSOFT_PAGE_JS,microsoftCloudPage} from '../src/lib/microsoft-cloud-page.js';
import {createProductFixture} from './product-contract-fixture.mjs';
const introduction='Connect your Microsoft 365 account so your Brain can read your Outlook email and calendar. Read only: your Brain never sends, changes or deletes anything.';
const loading='Connected. Your email and calendar are loading; this can take a few minutes. You can close this page.';
const sources=(status='pending')=>['outlook','outlook-calendar'].map(kind=>({kind,enrolled:true,status,
 missing:status==='pending'?'OUTLOOK_REFRESH_PENDING':null,last_ingest_at:status==='ready'?'2026-12-10T16:00:00Z':null}));
async function mount(value,{pending=false}={}){
 const html=microsoftCloudPage(),nodes={};
 for(const id of ['status','connect','enable','check','disconnect']){
  const tag=html.match(new RegExp('<[^>]+id="'+id+'"[^>]*>'))?.[0]??'';
  nodes[id]={textContent:'',className:tag.match(/class="([^"]*)"/)?.[1]??'',hidden:/\bhidden\b/.test(tag),disabled:false,
   listeners:{},addEventListener(event,fn){this.listeners[event]=fn;}};
 }
 const store=new Map(pending?[['brain-microsoft-connect','1']]:[]),calls=[],navigation=[];
 let current=value;
 const storage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 const location={assign:url=>navigation.push(url)};
 const fetch=async(path,options)=>{calls.push({path,options});
  if(path.endsWith('/start'))return Response.json({authorization_url:'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/oauth2/v2.0/authorize?state=fixture'});
  if(path.endsWith('/enroll')){current={connected:true,enrollment:{enrolled:true,sources:sources()}};return Response.json({enrolled:true});}
  if(path.endsWith('/disconnect')){current={connected:false};return Response.json({connected:false});}
  return Response.json(current);
 };
 const ui=new Script(MICROSOFT_PAGE_JS).runInNewContext({document:{getElementById:id=>nodes[id]},window:{sessionStorage:storage,location},sessionStorage:storage,location,fetch,URL});
 const settle=async()=>{for(let i=0;i<6;i++)await new Promise(setImmediate);};
 if(ui?.ready)await ui.ready;else await settle();
 return {nodes,calls,navigation,store,ui,settle};
}
test('not connected: exact read-only introduction and one blue Connect action',async()=>{
 const f=await mount({connected:false,message:'Legacy provider copy'});
 assert.equal(f.calls.length,1,'real controller status read reached');
 assert.equal(f.nodes.status.textContent,introduction);assert.equal(f.nodes.connect.textContent,'Connect Microsoft');
 assert.equal(Object.values(f.nodes).filter(n=>!n.hidden&&n.className.includes('btn-primary')).length,1);
 assert.equal(f.nodes.enable.hidden,true);assert.equal(f.nodes.disconnect.hidden,true);
});
test('connected loading: one calm line, secondary reconnect and no Resume',async()=>{
 const f=await mount({connected:true,message:'Legacy pending or needs attention',enrollment:{enrolled:true,sources:sources()}});
 assert.equal(f.nodes.status.textContent,loading);assert.match(f.nodes.connect.className,/btn-secondary/);
 assert.doesNotMatch(f.nodes.connect.className,/btn-primary/);assert.match(f.nodes.disconnect.className,/btn-secondary/);
 assert.equal(f.nodes.enable.hidden,true);assert.equal(f.nodes.disconnect.hidden,false);
});
test('connected done: both source receipts are required, and attachment limits stay in details',async()=>{
 const done=sources('ready');done[1].last_ingest_at='2026-12-10T17:00:00Z';
 const f=await mount({connected:true,cloud_sync:{code:null,note:'Attachment contents are not read.'},enrollment:{enrolled:true,sources:done}});
 assert.equal(f.nodes.status.textContent,'Connected and up to date. Last updated 2026-12-10 16:00:00 UTC.');
 assert.equal(f.nodes.enable.hidden,true);assert.doesNotMatch(f.nodes.status.textContent,/missing|needs attention/i);
});
test('a real failed or paused source offers Resume without making Reconnect primary',async()=>{
 const rows=sources();rows[1]={...rows[1],status:'error',error_code:'throttled',paused:true};
 const f=await mount({connected:true,enrollment:{enrolled:true,sources:rows}});
 assert.match(f.nodes.status.textContent,/needs attention/i);assert.equal(f.nodes.enable.hidden,false);
 assert.equal(f.nodes.enable.textContent,'Resume Outlook refresh');assert.match(f.nodes.connect.className,/btn-secondary/);
 await f.nodes.enable.listeners.click();await f.settle();
 assert.equal(f.calls.filter(c=>c.path.endsWith('/enroll')).length,1,'real resume POST reached');
 assert.equal(f.nodes.enable.hidden,true,'a loading source does not keep offering Resume');
});
test('ready mail alone never displays calendar completion',async()=>{
 const f=await mount({connected:true,enrollment:{enrolled:true,sources:[sources('ready')[0],sources()[1]]}});
 assert.equal(f.nodes.status.textContent,loading);
});
test('missing calendar access has a direct reconnect action instead of an import error',async()=>{
 const f=await mount({connected:true,enrollment:{enrolled:true,sources:[sources('ready')[0],{kind:'outlook-calendar',enrolled:false,status:'needs_reconnect',missing:'MICROSOFT_CALENDAR_SCOPE_MISSING'}]}});
 assert.equal(f.nodes.status.textContent,'Reconnect Microsoft to add calendar access. Existing records remain available.');
 assert.equal(f.nodes.enable.hidden,true);assert.match(f.nodes.connect.className,/btn-secondary/);
});
test('actual consent, callback enrollment and disconnect retain the same-origin request boundary',async()=>{
 const f=await mount({connected:true,enrollment:{enrolled:false,state:'prepared',sources:[{kind:'outlook',enrolled:false}]}},{pending:true});
 assert.deepEqual(f.calls.map(c=>c.options.method),['GET']);
 await f.nodes.enable.listeners.click();await f.settle();
 assert.equal(f.calls.filter(c=>c.path.endsWith('/enroll')).length,1,'explicit approval reaches enrollment once');
 await f.nodes.connect.listeners.click();await f.settle();assert.equal(f.navigation.length,1);
 assert.equal(new URL(f.navigation[0]).hostname,'login.microsoftonline.com');
 await f.nodes.disconnect.listeners.click();await f.settle();assert.equal(f.nodes.status.textContent,introduction);
 assert.ok(f.calls.every(c=>c.options.credentials==='same-origin'&&c.options.headers['X-Brain-App']==='1'&&c.options.redirect==='error'));
 assert.ok(f.calls.some(c=>c.path.endsWith('/start')&&c.options.method==='POST'));
 assert.ok(f.calls.some(c=>c.path.endsWith('/disconnect')&&c.options.method==='POST'));
});
test('real owner task page puts folder, window and attachment coverage behind a closed disclosure',async t=>{
 const f=await createProductFixture({env:{CLOUD_MICROSOFT_ENABLED:'1'}});t.after(()=>f.close());
 const response=await f.worker.fetch(new Request('https://fixture.workers.dev/app/connect/microsoft',{headers:await f.ownerHeaders()}),f.env,{});
 assert.equal(response.status,200);const html=await response.text();
 const details=html.match(/<details\b[^>]*>[\s\S]*?<\/details>/)?.[0];assert.ok(details,'real route renders the disclosure');
 assert.doesNotMatch(details,/<details[^>]*\bopen\b/);assert.match(details,/<summary>What your Brain reads<\/summary>/);
 for(const word of ['Inbox','Sent Items','Archive','30 days','90 days','attachment'])assert.ok(details.includes(word));
 assert.match(html,/id="connect" class="btn btn-primary"/);assert.match(html,/id="enable" class="btn btn-secondary" hidden/);
 assert.match(response.headers.get('Content-Security-Policy'),/script-src 'self'/);
});

test('the full test dispatcher includes the Microsoft page controller exactly once',async()=>{
 const {runTestCommands}=await import('../../scripts/run-test-chain.mjs');const calls=[];
 const result=runTestCommands({nodeExecutable:'/synthetic/node',npmExecPath:'/synthetic/npm-cli.js',env:{},
  spawnSyncImpl:(command,args)=>{calls.push(args);return {status:0};},logger:{error(){}}});
 assert.equal(result.ok,true);assert.ok(calls.length>0,'real dispatcher reached execution');
 assert.equal(calls.filter(args=>args.includes('worker/test/microsoft-cloud-page.test.mjs')).length,1);
});
