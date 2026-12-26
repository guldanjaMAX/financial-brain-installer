import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createProductFixture} from './product-contract-fixture.mjs';

test('real app shell exposes Access > Google and serves its CSP protected owner page and source assets',async t=>{
 const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1'}});t.after(()=>f.close());
 const get=(path,headers={})=>f.worker.fetch(new Request('https://brain.invalid'+path,{headers}),f.env,{});
 const shell=await get('/app?view=access');assert.match(await shell.text(),/Access &gt; Google/);
 const owner=await f.ownerHeaders();const page=await get('/app?view=access&google=manage',{Cookie:owner.Cookie});
 assert.equal(page.status,200);const html=await page.text();assert.match(html,/Connect Google/);assert.match(html,/aria-live="polite"/);
 assert.match(html,/Gmail/);assert.match(html,/Drive/);assert.match(page.headers.get('Content-Security-Policy'),/script-src 'self'/);
 assert.doesNotMatch(html,/confidence|history.id|seal.key/i);
 for(const [path,type] of [['/app/assets/google.js','text/javascript'],['/app/assets/google.css','text/css']]){
  const asset=await get(path);assert.equal(asset.status,200);assert.match(asset.headers.get('Content-Type'),new RegExp(type));
 }
 const denied=await get('/app?view=access&google=manage');assert.equal(denied.status,303);
 assert.equal(denied.headers.get('Location'),'/app?view=access');
});

test('actual page controller POSTs consent and enrolment then independently reads back status',async()=>{
 const {GOOGLE_PAGE_JS}=await import('../src/lib/google-cloud-page.js');
 const {Script}=await import('node:vm');
 const nodes=Object.fromEntries(['status','connect','enable','check','disconnect'].map(id=>[id,{textContent:'',disabled:false,hidden:false,addEventListener(){}}]));
 const doc={getElementById:id=>nodes[id]};const calls=[];let read=0;const store=new Map();let navigation='';
 const win={sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
  location:{href:'https://brain.invalid/app?view=access&google=manage',assign:v=>{navigation=v;}}};
 const request=async(path,opts)=>{calls.push({path,opts});
  if(path.endsWith('/start'))return Response.json({authorization_url:'https://accounts.google.com/o/oauth2/v2/auth?state=fixture'});
  if(path.endsWith('/enroll'))return Response.json({enrolled:true});
  read++;return Response.json({connected:true,enrollment:{state:read>2?'enrolled':'prepared',enrolled:read>2,sources:[{kind:'gmail',enrolled:read>2}]}});
 };
 const ui=new Script(GOOGLE_PAGE_JS).runInNewContext({document:doc,window:win,fetch:request,URL});await ui.ready;await ui.start();
 assert.equal(navigation,'https://accounts.google.com/o/oauth2/v2/auth?state=fixture');
 assert.ok(calls.some(c=>c.path.endsWith('/start') && c.opts.method==='POST'));
 assert.equal(nodes.enable.hidden,false);
 await ui.enable();assert.ok(calls.some(c=>c.path.endsWith('/enroll') && c.opts.method==='POST'));
 assert.ok(calls.filter(c=>c.path.endsWith('/status')).length>=2,'readback reached');
 assert.match(nodes.status.textContent,/enabled/);
 assert.ok(calls.every(c=>c.opts.headers['X-Brain-App']==='1' && c.opts.credentials==='same-origin' && c.opts.redirect==='manual'));
});

test('the shipped browser controller survives the pinned Wrangler keepNames bundling mode',async()=>{
 const {build}=await import('esbuild');const {Script}=await import('node:vm');
 const result=await build({entryPoints:[fileURLToPath(new URL('../src/lib/google-cloud-page.js',import.meta.url))],
  bundle:true,keepNames:true,platform:'browser',format:'esm',write:false});
 const bundled=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
 const nodes=Object.fromEntries(['status','connect','enable','check','disconnect'].map(id=>[id,{textContent:'',addEventListener(){}}]));
 let reads=0;
 const ui=new Script(bundled.GOOGLE_PAGE_JS).runInNewContext({URL,document:{getElementById:id=>nodes[id]},
  window:{sessionStorage:{getItem:()=>null}},fetch:async()=>{reads++;return Response.json({connected:false});}});
 await ui.ready;assert.equal(reads,1,'the bundled page reached the real status handler');
 assert.match(nodes.status.textContent,/not connected/);
});

test('Drive identity: owner page explains a different account and never offers to attach it',async()=>{
 const {GOOGLE_PAGE_JS}=await import('../src/lib/google-cloud-page.js');const {Script}=await import('node:vm');
 const nodes=Object.fromEntries(['status','connect','enable','check','disconnect'].map(id=>[id,{textContent:'',addEventListener(){}}]));let reads=0;
 const ui=new Script(GOOGLE_PAGE_JS).runInNewContext({URL,document:{getElementById:id=>nodes[id]},
 window:{sessionStorage:{getItem:()=> '1'}},fetch:async()=>{reads++;return Response.json({connected:true,issue:'drive_account_mismatch',
 message:'A different Google account was selected. This Drive was not attached. Reconnect with the original Google account.',enrollment:{state:'prepared'}});}});
 await ui.ready;assert.equal(reads,1,'real page status decision reached');assert.match(nodes.status.textContent,/different Google account/);assert.equal(nodes.enable.hidden,true);
});
