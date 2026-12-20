// A reviewed plan may approve a folder and one of its own descendants. The
// first walk queues every approved root, so a root met again while listing its
// parent is already covered and must not hold the page that names it.
// Real Worker, enrollment, runner and Drive reader; synthetic transport; SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {createWorker} from '../worker/src/index.js';
import {syntheticIndex} from './fixtures/cloud-switch-index.mjs';

const BASE='https://brain.invalid',EPOCH=Date.parse('2026-12-08T18:00:00-07:00');
const FOLDER='application/vnd.google-apps.folder';
const folder=(id,parent)=>({id,name:'Synthetic folder',mimeType:FOLDER,parents:parent?[parent]:[],version:'1',trashed:false});
const file=(id,parent)=>({id,name:'Synthetic file '+id,mimeType:'text/plain',parents:[parent],version:'1',trashed:false,createdTime:'2026-12-08T12:00:00Z'});

async function fixture(t,{roots,excluded=[],tree}) {
  let clock=EPOCH;t.mock.method(Date,'now',()=>clock);
  const scope={root_folder_ids:roots,exclude_file_ids:excluded};
  const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',GOOGLE_CLIENT_ID:'fixture-client',
    GOOGLE_CLIENT_SECRET:'fixture-secret',GOOGLE_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),
    GOOGLE_OAUTH_REDIRECT_URI:BASE+'/api/oauth/google/callback',
    GOOGLE_CLOUD_SOURCES:JSON.stringify({drive:{scope,writers_quiescent:true}})}});
  t.after(()=>f.close());f.sqlite.function('unixepoch',{varargs:true},()=>clock/1000);
  syntheticIndex(f.env,()=>clock);
  f.raw('UPDATE document_family_index_state SET complete=1 WHERE id=1');
  const files=new Map(tree.map(v=>[v.id,v])),listed=[],read=[];let granted='';
  const transport=async input=>{
    const u=new URL(input);
    if(u.href==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',expires_in:7200,
      scope:granted});
    assert.equal(u.origin,'https://www.googleapis.com');
    if(u.pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
    if(u.pathname.endsWith('/changes/startPageToken'))return Response.json({startPageToken:'delta0'});
    if(u.pathname.endsWith('/changes'))return Response.json({changes:[],newStartPageToken:'delta1'});
    if(u.pathname.endsWith('/files')) {
      const parent=/^'([^']+)' in parents/.exec(u.searchParams.get('q'))[1],n=Number(u.searchParams.get('pageToken')??0);
      const children=tree.filter(v=>v.parents.includes(parent));
      listed.push(parent+'#'+n);
      return Response.json({files:children[n]?[children[n]]:[],...(n+1<children.length?{nextPageToken:String(n+1)}:{})});
    }
    const id=u.pathname.split('/').at(-1);
    if(u.searchParams.get('alt')==='media'){read.push(id);return new Response('Synthetic text of '+id+' reports a December cost of USD 84.');}
    return files.has(id)?Response.json(files.get(id)):new Response(null,{status:404});
  };
  t.mock.method(globalThis,'fetch',transport);
  const worker=createWorker({driveRefresh:{transport}}),owner={...await f.ownerHeaders(),Origin:BASE};
  const request=(path,{method='GET',headers=owner}={})=>worker.fetch(new Request(BASE+path,{method,headers}),f.env,{waitUntil(){}});
  const start=await request('/api/oauth/google/start',{method:'POST'});assert.equal(start.status,200);
  const auth=new URL((await start.json()).authorization_url);granted=auth.searchParams.get('scope');
  assert.ok(granted.split(' ').every(scope=>scope.endsWith('.readonly')),'only read-only consent is requested');
  const callback=await request('/api/oauth/google/callback?'+new URLSearchParams({state:auth.searchParams.get('state'),code:'fixture-code'}),
    {headers:{Cookie:start.headers.get('Set-Cookie').split(';')[0]}});assert.equal(callback.status,303);
  const enrolled=await request('/api/oauth/google/enroll',{method:'POST'});
  assert.equal(enrolled.status,200);assert.equal((await enrolled.json()).enrolled,true,'the reviewed plan enrolls');
  const tick=async()=>{const work=[];await worker.scheduled({},f.env,{waitUntil:p=>work.push(p)});await Promise.all(work);};
  const state=()=>f.first("SELECT * FROM refresh_sources WHERE source='drive'");
  // Bounded cron turns: enough for every synthetic page, never an open loop.
  const run=async(turns=30)=>{for(let i=0;i<turns && state().outcome!=='complete';i++){await tick();clock+=2000;}return state();};
  return {...f,tick,run,state,listed,read,
    docs:()=>f.rows("SELECT source_id,meta FROM documents WHERE source='drive' AND deleted_at IS NULL ORDER BY source_id")};
}
const once=(values,label)=>assert.equal(new Set(values).size,values.length,label);
const proofRoot=doc=>JSON.parse(doc.meta).folder_proof.rootFolderId;

for(const roots of [['parent','child'],['child','parent']])
test(`first Drive import finishes when the plan approves a parent and its direct child (${roots.join(', ')})`,async t=>{
  const f=await fixture(t,{roots,tree:[folder('parent'),file('a1','parent'),folder('child','parent'),file('a2','parent'),
    file('c1','child'),file('c2','child')]});
  // Three cron turns were enough to show the held cursor in the field probe.
  const positions=[];
  for(let i=0;i<3;i++){await f.tick();positions.push(JSON.parse(f.state().cursor).position);}
  assert.ok(f.listed.includes('parent#1'),'the parent page naming the approved child was listed');
  assert.ok(f.listed.includes('parent#2'),'the walk moved past the page that names the approved child');
  assert.ok(positions.at(-1)>positions[0] || f.state().outcome==='complete','the walk cursor advances across runs');
  const done=await f.run();
  assert.equal(done.outcome,'complete');assert.equal(JSON.parse(done.cursor).phase,'delta');
  assert.deepEqual(f.docs().map(d=>d.source_id),['a1','a2','c1','c2'],'files after the child, and the child\'s files, are imported');
  once(f.read,'each file is read once');assert.deepEqual([...f.read].sort(),['a1','a2','c1','c2']);
  once(f.listed,'each folder page is listed once');
  assert.deepEqual(f.listed.filter(p=>p.startsWith('child#')).sort(),['child#0','child#1'],'the child is walked once, as its own root');
  assert.equal(f.first("SELECT count(*) n FROM refresh_items WHERE source='drive'").n,4);
  assert.deepEqual(f.docs().map(proofRoot),['parent','parent','child','child'],'each file is proven under its nearest approved root');
  const source=f.first("SELECT status,stale_reason FROM sources WHERE name='drive'");
  assert.equal(source.status,'ready');assert.equal(source.stale_reason,null);
});

test('an approved root nested below an ordinary subfolder is still walked once',async t=>{
  const f=await fixture(t,{roots:['parent','deep'],tree:[folder('parent'),folder('mid','parent'),file('a1','parent'),
    file('m1','mid'),folder('deep','mid'),file('m2','mid'),file('g1','deep')]});
  assert.equal((await f.run()).outcome,'complete');
  assert.deepEqual(f.docs().map(d=>d.source_id),['a1','g1','m1','m2']);
  once(f.read,'each file is read once');once(f.listed,'each folder page is listed once');
});

test('overlapping approved roots never open an excluded subfolder, an excluded file or an unapproved folder',async t=>{
  const f=await fixture(t,{roots:['parent','child'],excluded:['private','secret','hidden'],tree:[folder('parent'),folder('child','parent'),
    folder('hidden','parent'),file('h1','hidden'),file('a1','parent'),
    file('c1','child'),folder('private','child'),file('x1','private'),file('secret','child'),file('c2','child'),
    folder('outside'),file('o1','outside')]});
  assert.equal((await f.run()).outcome,'complete');
  assert.deepEqual(f.docs().map(d=>d.source_id),['a1','c1','c2']);
  assert.deepEqual([...f.read].sort(),['a1','c1','c2'],'no excluded or unapproved content was fetched');
  assert.deepEqual(f.listed.filter(p=>/^(private|hidden|outside)#/.test(p)),[],'no excluded or unapproved folder was listed');
  once(f.listed,'each folder page is listed once');
});

test('a plan with two separate roots walks both, including an ordinary subfolder, as before',async t=>{
  const f=await fixture(t,{roots:['left','right'],tree:[folder('left'),file('l1','left'),folder('sub','left'),file('l2','left'),
    file('s1','sub'),folder('right'),file('r1','right')]});
  assert.equal((await f.run()).outcome,'complete');
  assert.deepEqual(f.docs().map(d=>d.source_id),['l1','l2','r1','s1']);
  assert.deepEqual(f.docs().map(proofRoot),['left','left','right','left']);
  once(f.read,'each file is read once');once(f.listed,'each folder page is listed once');
  assert.deepEqual(f.listed.filter(p=>p.startsWith('sub#')),['sub#0']);
});
