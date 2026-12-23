import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import {join} from 'node:path';
import vm from 'node:vm';
import {creationFixture} from './helpers/setup-creation-fixture.mjs';
import {workerBindings, inspectNumberedCreationStatus, cmdProvision} from '../brain.mjs';
import {installerDigest} from '../operations/installer-session.mjs';
import {freshVectorizeIndexName, installerVectorizeIndexMatches} from '../operations/vectorize-index-name.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'samename-'));
after(() => rmSync(scratch, {recursive:true, force:true}));
let sequence = 0;
function fixture(databaseId = 'new-database-id') {
  const manifest = join(scratch, `manifest-${sequence}.json`), provider = join(scratch, `provider-${sequence++}.json`);
  writeFileSync(manifest, JSON.stringify({client:{slug:'synthetic',display_name:'Synthetic'},
    brain:{worker_name:'synthetic-brain',domain:'synthetic.example.invalid'},
    infrastructure:{cloudflare:{account_id:'a'.repeat(32),d1_database_name:'synthetic-brain',storage:'d1'}}}));
  writeFileSync(provider, JSON.stringify({created:[],metadata:[],databaseId,deletedIndexes:['synthetic-brain']}));
  return {manifest,provider};
}
const saved = f => JSON.parse(readFileSync(f.manifest));
const createCalls = r => r.calls.filter(c => c.method === 'POST' && c.path.endsWith('/vectorize/v2/indexes'));

test('generated names are stable, bounded and exactly tied to the saved database', () => {
  const slug='a'.repeat(41), name=freshVectorizeIndexName(slug,'database-a');
  assert.ok(Buffer.byteLength(name)<=64);
  assert.match(name,/^[a-z0-9-]+$/);
  assert.equal(freshVectorizeIndexName(slug,'database-a'),name);
  assert.notEqual(freshVectorizeIndexName(slug,'database-b'),name);
  assert.notEqual(freshVectorizeIndexName(slug,' database-a'),name,'identifiers are exact, never trimmed');
  assert.equal(installerVectorizeIndexMatches(name,slug,'database-a'),true);
  assert.equal(installerVectorizeIndexMatches(name,slug,'database-b'),false);
  assert.equal(installerVectorizeIndexMatches(name+'0',slug,'database-a'),false);
  assert.equal(installerVectorizeIndexMatches(`${slug}-brain`,slug,'database-a'),true);
  assert.equal(installerVectorizeIndexMatches(name,slug,undefined),false);
});

for (const [recreatedNameFault,recreatedNameAfterCreates] of [['gone',0],['gone',6],['not-ready',0]]) test(`same owner name avoids deleted-name ${recreatedNameFault} after ${recreatedNameAfterCreates} metadata creates`, async () => {
  const f = fixture();
  const r = await creationFixture(f.manifest,f.provider,{recreatedNameFault,recreatedNameAfterCreates,metadataVisibleAfterMs:0});
  assert.equal(createCalls(r).length,1,'real index create reached exactly once');
  assert.notEqual(createCalls(r)[0].indexName,'synthetic-brain');
  assert.deepEqual(r.state.created,['d1','vectorize']);
  assert.equal(r.calls.filter(c => c.tombstoneReached).length,0);
  const m = saved(f), cfg = m.infrastructure.cloudflare;
  assert.equal(cfg.vectorize_index,r.state.indexName,'exact created identity persisted');
  assert.equal(workerBindings(m,cfg).find(b => b.name === 'VECTORIZE').index_name,cfg.vectorize_index);
  assert.ok(r.calls.some(c => c.path.includes(`/indexes/${cfg.vectorize_index}/metadata_index/list`)),'exact identity read back');
  assert.equal(r.calls.filter(c => c.path.endsWith('/metadata_index/create')).length,6);
  assert.equal(r.calls.filter(c => c.method === 'DELETE').length,0);
});

test('two installations with one owner name and new databases choose different indexes', async () => {
  const a = fixture('first-database-id'), b = fixture('second-database-id');
  const first = await creationFixture(a.manifest,a.provider);
  const secondState = JSON.parse(readFileSync(b.provider));
  secondState.deletedIndexes.push(first.state.indexName);
  writeFileSync(b.provider,JSON.stringify(secondState));
  const second = await creationFixture(b.manifest,b.provider,{recreatedNameFault:'gone'});
  assert.equal(createCalls(first).length,1); assert.equal(createCalls(second).length,1);
  assert.notEqual(first.state.indexName,second.state.indexName);
});

test('retry after the metadata boundary keeps the exact saved index', async () => {
  const f = fixture(); let reached;
  await assert.rejects(creationFixture(f.manifest,f.provider,{fault:'metadata-read-410'}),error => {
    reached = error.fixture;
    assert.equal(createCalls(reached).length,1,'create decision reached before interruption');
    assert.ok(reached.calls.some(call => call.status===410 && call.code===40027),'metadata stop reached');
    return true;
  });
  const indexName = saved(f).infrastructure.cloudflare.vectorize_index;
  const r = await creationFixture(f.manifest,f.provider);
  assert.equal(createCalls(r).length,0,'saved index adopted without another create');
  assert.equal(saved(f).infrastructure.cloudflare.vectorize_index,indexName);
  assert.deepEqual(r.state.created,['d1','vectorize']);
});

test('explicit legacy index adoption and updates preserve the configured name', async () => {
  const f = fixture(), m = saved(f);
  Object.assign(m.infrastructure.cloudflare,{d1_database_id:'new-database-id',vectorize_index:'synthetic-brain'});
  writeFileSync(f.manifest,JSON.stringify(m));
  writeFileSync(f.provider,JSON.stringify({database:true,index:true,indexName:'synthetic-brain',databaseId:'new-database-id',metadata:[],created:['d1','vectorize']}));
  for (let attempt=0; attempt<2; attempt++) {
    const r = await creationFixture(f.manifest,f.provider);
    assert.ok(r.calls.some(c => c.path.endsWith('/metadata_index/list')),'existing index decision reached');
    assert.equal(createCalls(r).length,0);
    assert.equal(saved(f).infrastructure.cloudflare.vectorize_index,'synthetic-brain');
  }
});

for (const configured of ['filled_in_by_provisioner','chosen-vector']) test(`new provisioning respects configured index intent: ${configured}`, async () => {
  const f=fixture(), m=saved(f);
  m.infrastructure.cloudflare.vectorize_index=configured;
  writeFileSync(f.manifest,JSON.stringify(m));
  const r=await creationFixture(f.manifest,f.provider);
  assert.equal(createCalls(r).length,1,'index create decision reached');
  assert.equal(r.state.indexName,configured==='chosen-vector'?configured:freshVectorizeIndexName('synthetic','new-database-id'));
  assert.equal(saved(f).infrastructure.cloudflare.vectorize_index,r.state.indexName);
});

test('manual Wrangler fallback creates and persists the same creation-specific identity', async () => {
  const f=fixture(), calls=[], metadata=[], account='a'.repeat(32);
  const priorFetch=globalThis.fetch, priorToken=process.env.CLOUDFLARE_API_TOKEN;
  const priorLog=console.log, priorError=console.error;
  let indexName;
  process.env.CLOUDFLARE_API_TOKEN='synthetic-control-token';
  console.log=console.error=()=>{};
  globalThis.fetch=async(input,init={})=>{
    const route=new URL(input).pathname;
    calls.push({route,method:init.method||'GET'});
    let result;
    if(route==='/client/v4/accounts') result=[{id:account,name:'Synthetic account'}];
    else if(route.endsWith('/d1/database')) result=init.method==='POST'?{uuid:'new-database-id'}:[];
    else if(route.endsWith('/vectorize/v2/indexes')) return Response.json({success:false,errors:[{code:10000,message:'synthetic denial'}]},{status:403});
    else throw Error('UNMODELED_SYNTHETIC_CALL');
    return Response.json({success:true,result});
  };
  const wranglerCommand=args=>{
    calls.push({args});
    if(args[0]==='vectorize' && args[1]==='list') return {ok:true,out:args.includes('--json')?'[]':''};
    if(args[1]==='create') {indexName=args[2];return {ok:true,out:''};}
    assert.equal(args[2],indexName,'every metadata command uses the exact created identity');
    assert.equal(saved(f).infrastructure.cloudflare.vectorize_index,indexName,'ownership persisted before metadata decision');
    if(args[1]==='list-metadata-index') return {ok:true,stdout:JSON.stringify({metadataIndexes:metadata})};
    if(args[1]==='create-metadata-index') {
      metadata.push({propertyName:args.find(a=>a.startsWith('--property-name=')).split('=')[1],
        indexType:args.find(a=>a.startsWith('--type=')).split('=')[1]});
      return {ok:true,out:''};
    }
    throw Error('UNMODELED_WRANGLER_CALL');
  };
  try {await cmdProvision(f.manifest,{nextSteps:false,wranglerCommand});}
  finally {
    globalThis.fetch=priorFetch;console.log=priorLog;console.error=priorError;
    if(priorToken===undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN=priorToken;
  }
  assert.ok(calls.some(c=>c.args?.[1]==='create'),'actual Wrangler create branch reached');
  assert.equal(indexName,freshVectorizeIndexName('synthetic','new-database-id'));
  assert.equal(metadata.length,6);
});

test('an unclaimed legacy default still cannot be adopted or replaced with an empty index', async () => {
  const f = fixture();
  writeFileSync(f.provider,JSON.stringify({databaseId:'new-database-id',index:true,indexName:'synthetic-brain',metadata:[],created:['vectorize']}));
  await assert.rejects(creationFixture(f.manifest,f.provider),error => {
    assert.match(error.message,/manifest did not name it/);
    assert.ok(error.fixture.calls.some(c => c.path.endsWith('/vectorize/v2/indexes')),'collision decision reached');
    assert.equal(createCalls(error.fixture).length,0);
    assert.equal(error.fixture.calls.filter(c => c.method==='PUT' || c.method==='DELETE').length,0);
    return true;
  });
});

function installerFixture(indexName) {
  const f=fixture('new-database-id'), m=saved(f);
  Object.assign(m.infrastructure.cloudflare,{d1_database_id:'new-database-id',vectorize_index:indexName});
  m.safety={ocr:{enabled:false}};
  writeFileSync(f.manifest,JSON.stringify(m));
  const choices={schema:2,revision:1,displayName:'Synthetic',slug:'synthetic',ocr:false,
    folderSelection:{mode:'skip'},answerModel:'built-in'};
  const state={schema:2,build:'offline',arguments:['setup',f.manifest,'--cloudflare-callback','--cloudflare-account','create'],
    choices,folderIdentity:null,identity:{accountId:'a'.repeat(32),manifestIdentity:null}};
  state.choicesDigest=installerDigest({schema:2,build:state.build,revision:1,choices,folderIdentity:null});
  const sidecar=join(path.dirname(f.manifest),'CREATE-STARTED.json');
  writeFileSync(sidecar,JSON.stringify(state));
  return {...f,m,state,sidecar};
}

for (const variant of ['legacy','generated','other-database','arbitrary-suffix']) {
  const indexName=variant==='legacy'?'synthetic-brain':variant==='arbitrary-suffix'?'synthetic-brain-123':
    freshVectorizeIndexName('synthetic',variant==='generated'?'new-database-id':'another-database-id');
  const valid=['legacy','generated'].includes(variant);
  test(`installer completion verifies the exact index: ${variant}`, async () => {
    const f=installerFixture(indexName);
    let reads=0;
    const receipt=await inspectNumberedCreationStatus(f.manifest,{accountId:f.state.identity.accountId,
      choicesDigest:f.state.choicesDigest},{production:{health:async manifest=>{
        reads++; assert.equal(manifest,f.manifest); return {reachable:true};
      }}});
    assert.equal(receipt.status,valid?'verified':'pending');
    assert.equal(reads,valid?1:0,'completion identity gate runs before health');
  });
  test(`installer resume verifies the exact index: ${variant}`, async () => {
    const f=installerFixture(indexName);
    // Execute the complete production resume function with only the session and
    // credential dispatch replaced. Reaching dispatch proves name validation
    // passed; no provider or credential code can run in this probe.
    const source=readFileSync(new URL('../brain.mjs',import.meta.url),'utf8');
    const start=source.indexOf('export async function runNumberedKitSetup(');
    const end=source.indexOf('\nexport ',start+1);
    assert.ok(start>=0 && end>start,'actual installer resume function found');
    const calls=[];
    const context={...fs,...path,Buffer,JSON,installerDigest,installerVectorizeIndexMatches,
      verifiedInstallerSession:async()=>{calls.push('session');},
      installerPause:code=>Object.assign(Error(code),{code}),closePrompts:()=>{},
      runCliCommandWithCredentialBoundary:async()=>{calls.push('dispatch');return {reached:true};}};
    vm.createContext(context);
    const savedStart=source.indexOf('function setupFileSaved(');
    const savedEnd=source.indexOf('\n}',savedStart)+2;
    assert.ok(savedStart>=0 && savedEnd>savedStart,'real setup file check found');
    vm.runInContext(source.slice(savedStart,savedEnd),context);
    vm.runInContext(source.slice(start,end).replace(/^export /,'')+';this.run=runNumberedKitSetup;',context);
    const kit={control:{build:f.state.build},choices:f.state.choices,choicesDigest:f.state.choicesDigest,
      folderIdentity:null,arguments:f.state.arguments,scopeDigest:'b'.repeat(64),costRevision:'c'.repeat(64)};
    const run=()=>context.run({manifest:f.manifest,session:{askSetup:async()=>({action:'approve',value:true})},kit,flags:{}});
    if(valid) assert.equal((await run()).reached,true);
    else await assert.rejects(run(),/INSTALLER_RECORD_CHANGED/);
    assert.equal(calls.filter(c=>c==='session').length,1,'actual resume validation reached');
    assert.equal(calls.filter(c=>c==='dispatch').length,valid?1:0);
  });
}
