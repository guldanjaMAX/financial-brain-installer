import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { virtualClock, world, COST } from './fixtures/drive-fast-replay.mjs';
import { driveIncrementalStatus, renderDriveIncrementalStatus } from '../operations/drive-incremental.mjs';
import { driveVersion, toEnvelope } from '../connectors/google-drive.mjs';
import { credentialRefusalOf } from '../brain.mjs';
import { prepare, walk } from '../ingest/run.mjs';

const now = Date.parse('2026-12-22T12:00:00Z');
const content = 'This is an invented draft for a test of how an old file is read and saved.';
const bytes = n => Buffer.concat([Buffer.from('d0cf11e0a1b11ae1','hex'), Buffer.alloc(504,n)]);
const file = { id:'one', name:'example.DOC', mimeType:'application/msword', size:'512' };
const mac = run => ({platform:'darwin',run});
const good = text => ({status:0,stdout:Buffer.from(text)});
const read = (oldWord, data = bytes(1), info = file) => toEnvelope(async () => 'fixture',info,{oldWord},
  {fetchImpl:async () => new Response(data)});

test('Drive converts only bytes with fixed arguments, a hard stop and no inherited environment', async () => {
  const calls = [];
  const result = await read(mac((...args) => { calls.push(args); return good(content); }));
  assert.equal(calls.length,1);
  const [command,args,options] = calls[0];
  assert.equal(command,'/usr/bin/textutil');
  assert.deepEqual(args,['-convert','txt','-format','doc','-encoding','UTF-8','-stdin','-stdout']);
  assert.deepEqual(options.input,bytes(1));
  assert.deepEqual(options.env,{});
  assert.equal(options.timeout,5000);
  assert.equal(options.killSignal,'SIGKILL');
  assert.equal(options.maxBuffer,2*1024**2);
  assert.equal(result.envelope.content,content);
  assert.equal(result.envelope.source_id,'one');
  for(const reply of [{status:1,stderr:Buffer.from('private detail')},{error:new Error('private detail'),...good(content)},good('')]) {
    const held=await read(mac(()=>reply));
    assert.ok(held.skip);
    assert.doesNotMatch(JSON.stringify(held),/private detail/);
  }
  assert.equal((await read(mac(()=>good(content)),Buffer.from('<html>'))).skip.code,'old_word_unreadable');
  assert.equal((await read(mac(()=>good(content)),null,{...file,size:8388609})).skip.code,'download_limit');
  assert.equal((await read(mac(()=>good('x')))).skip.code,'quality_refused');
});

function setup() {
  const clock=virtualClock(now);
  const state={sync_token:'c0',drive_failures:{},drive_first_load:[{id:'root0',shallow:false,checked:0}]};
  const w=world({clock,state,cost:Object.fromEntries(Object.keys(COST).map(key=>[key,1])), textOf:id=>bytes(Number(id.slice(1)))});
  const add = (n, prior = true) => {
    const id='d'+n;
    w.add(id,'text',{at:now-100000+n*1000,size:512});
    const current=Object.assign(w.files.get(id),{name:id+'.doc',mimeType:file.mimeType});
    if(prior) state.drive_failures['drive:'+id]={id,name:current.name,version:driveVersion(current),code:'unsupported_extension',
      retryable:false,reason:'unsupported',observed_at:new Date(now-86400000).toISOString()};
    else w.change(id,now);
    return current;
  };
  const run = (oldWord,extra={}) => clock.run(()=>w.run({oldWord,firstLoadInventory:null,deadlineAt:clock.now()+60000,
    dailyRecent:true,refusalOf:credentialRefusalOf,...extra}));
  return {w,state,add,run,clock};
}

test('quiet and live Drive items share one newest-first allowance across windows, with scope and removal rechecked',async()=>{
  const {w,state,add,run,clock}=setup();
  for(let i=1;i<=30;i++) add(i,i!==27);
  w.files.get('d30').parents=['elsewhere'];
  w.policy.excludeFileIds=['d29'];
  const checked=[], converted=[];
  const oldWord=mac((_,args,{input})=>{
    const n=input[8]; converted.push(n);
    if(n===26) return {status:1};
    if(n===25) return good(content+'\n-----BEGIN '+'PRIVATE KEY-----\n'+'A'.repeat(100)+'\n-----END '+'PRIVATE KEY-----');
    return good(content);
  });
  await run(oldWord,{isOwnerRemoved:async uid=>{checked.push(uid);return uid==='drive:d28';}});
  assert.ok(checked.includes('drive:d28'));
  assert.deepEqual(converted.slice(0,4),[27,26,25,24]);
  assert.ok(converted.length>4 && converted.length<=25);
  assert.equal(w.seen.download,converted.length);
  assert.ok(w.stored.has('d24') && w.stored.has('d27'));
  assert.equal(state.drive_failures['drive:d25'].code,'credential_refused');
  assert.equal(state.drive_failures['drive:d26'].code,'old_word_unreadable');
  assert.equal(w.stored.size,converted.length-2);
  const count=converted.length;
  await run(oldWord);
  assert.equal(converted.length,count);
  clock.set(now+86400000);
  await run(oldWord);
  assert.ok(converted.length>count);
  assert.equal(new Set(converted).size,converted.length);
  assert.equal(driveIncrementalStatus(state).old_word_unread,2);
  assert.doesNotMatch(JSON.stringify(w.receipts),/d2[56]\.doc/);
});

test('Windows names the gap and spends no download or process on an old Word file',async()=>{
  const {w,state,add,run}=setup();
  add(1); add(2,false);
  await run({platform:'win32',run:()=>assert.fail()});
  assert.ok(w.seen.list>0);
  assert.equal(driveIncrementalStatus(state).old_word_unread,2);
  assert.match(renderDriveIncrementalStatus(state),/2 old Word files \(\.doc\) were not read/);
  assert.match(w.receipts.at(-1).detail,/2 old Word files/);
  assert.equal(w.seen.download??0,0);
});

test('a selected folder uses the same text gate and a broken original does not stop the next file',async t=>{
  const root=mkdtempSync(join(tmpdir(),'word-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const n of [1,2]) writeFileSync(join(root,n+'.doc'),bytes(n));
  const {files}=walk(root);
  assert.equal(files.length,2);
  const answers=[];
  for(const f of files.sort((a,b)=>a.name.localeCompare(b.name))) answers.push(await prepare(f,{sourceName:'folder',
    oldWord:mac((_,args,{input})=>input[8]===1?{status:null}:good(content))}));
  assert.equal(answers[0].skip.code,'old_word_unreadable');
  assert.equal(answers[1].envelope.content,content);
});

test('folder refresh resumes past the newest 25 while other files and removal review still run', async t=>{
  const {cmdIngestLocal}=await import('../brain.mjs');
  const {mkdirSync,utimesSync}=await import('node:fs');
  const {ingestPlanStore}=await import('./helpers/ingest-plan-store.mjs');
  const dir=mkdtempSync(join(tmpdir(),'local-word-')), folder=join(dir,'approved'), path=join(dir,'manifest.json');
  const store=ingestPlanStore();
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  t.mock.method(globalThis,'fetch',async()=>assert.fail('offline only'));
  t.mock.method(console,'log',()=>{});
  t.mock.method(console,'warn',()=>{});
  const manifest={brain:{domain:'example.invalid'},safety:{ocr:{enabled:false}}};
  mkdirSync(folder);
  writeFileSync(path,JSON.stringify(manifest));
  for(let i=1;i<=27;i++) {
    const name=join(folder,i+'.doc');
    writeFileSync(name,bytes(i));
    utimesSync(name,now/1000,now/1000+i);
  }
  writeFileSync(join(folder,'note.txt'),content);
  const converted=[],sent=[];
  const run=()=>cmdIngestLocal(manifest,path,{path:folder,source:'upload'},{
    oldWord:mac((_,args,{input})=>{converted.push(input[8]);return good(content);}),
    ingestNowMs:()=>now,
    withSourceIngestLock:(_input,action)=>action({assertOwned(){}}),
    resolveBaseUrl:async()=>'https://example.invalid',resolveAdminKey:()=> 'fixture',
    postSourceReceipt:async()=>({}),listStoredSourceFamilies:store.inventory,removalPlanRequest:store.request,
    removalPlanRuntime:()=> 'fixture-runtime',reportBacklog:async()=>{},
    sendBatches:async({groups,onResult})=>{
      for(const item of groups.flat()){
        sent.push(item.envelope.source_id);
        store.put('upload:'+item.envelope.source_id,item.envelope.metadata);
        onResult(item,{status:'created'});
      }
      return {created:groups.flat().length,updated:0,unchanged:0,refused:0,failed:0};
    },
  });
  const first=await run();
  assert.deepEqual(converted,Array.from({length:25},(_,i)=>27-i));
  assert.ok(sent.includes('note.txt'));
  assert.equal(first.old_word_unread,2);
  assert.equal(first.complete,false);
  await run();
  assert.equal(sent.length,28);
  assert.deepEqual(converted.slice(25),[2,1]);
  assert.ok(store.calls.inventory>0);
  assert.equal(store.calls.apply,0);
});

test('the real owner status receives the old Word count even on a computer without a reader', async t=>{
  const {createProductFixture}=await import('../worker/test/product-contract-fixture.mjs');
  const {freshnessReport}=await import('../worker/src/lib/store-d1.js');
  const {w,add,run}=setup();
  add(1); add(2,false);
  await run({platform:'win32'});
  assert.equal(w.receipts.length,2);
  t.mock.timers.enable({apis:['Date'],now:now+600000});
  const f=await createProductFixture();
  t.after(()=>f.close());
  for (const row of w.receipts) {
    const response=await f.post('/api/admin/brain/source-receipt',{...row,run_id:'sync_'+'a'.repeat(32)},
      {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status,200);
  }
  const drive=(await freshnessReport(f.env)).sources.find(source=>source.name==='drive');
  assert.equal(drive.withheld_reasons?.drive_file_old_word,2);
  assert.match(drive.owner_status.sentence,/2 old Word files/);
  const {readOwnerStatusReport}=await import('../worker/src/lib/owner-status-report.js');
  assert.match((await readOwnerStatusReport(f.env)).text,/2 old Word files \(\.doc\) were not read/);
});

test('a fast Drive window scans a photo and reads a Word file through separate gates', async t => {
  const { w, add, run, state } = setup();
  add(1, false);
  w.add('scene', 'photo', {at:now});
  w.change('scene', now);
  const looked = [], converted = [];
  const photo = async (data, type, identity) => {
    looked.push(identity.sourceItemId);
    return w.args.ocr.photo(data, type, identity);
  };
  await run(mac((_command, _args, {input}) => {
    converted.push(input[8]);
    return good(content);
  }), {...w.fast, ocr:{photo, maxPages:40}});
  assert.equal(looked.length, 1);
  assert.match(looked[0], /scene/);
  assert.equal(w.seen.download, 2);
  assert.deepEqual(converted, [1]);
  assert.deepEqual([...w.stored.keys()].sort(), ['d1','scene']);
  assert.equal(state.old_word_day.used, 1);
});

test('a folder can convert Word files while holding photos for a later scan', async t => {
  const root = mkdtempSync(join(tmpdir(), 'word-and-picture-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  writeFileSync(join(root, 'page.doc'), bytes(7));
  writeFileSync(join(root, 'scene.png'), Buffer.from('89504e470d0a1a0a','hex'));
  const { files } = walk(root);
  assert.equal(files.length, 2);
  const word = files.find(item => item.name === 'page.doc');
  const photo = files.find(item => item.name === 'scene.png');
  assert.ok(word && photo);
  const converted = [], pictures = [];
  const options = {
    sourceName: 'folder',
    oldWord: mac((_cmd, _args, { input }) => { converted.push(input[8]); return good(content); }),
    ocr: { photo: async (_bytes, _mime, doc) => {
      pictures.push(doc);
      return { text: content };
    } },
  };
  const turn = { ...options, holdPhoto: true };
  assert.equal((await prepare(photo, turn)).photoHeld, true);
  assert.equal((await prepare(word, turn)).envelope.content, content);
  assert.deepEqual(converted, [7]);
  assert.equal(pictures.length, 0);
  assert.equal((await prepare(photo, options)).envelope.content, content);
  assert.equal(pictures.length, 1);
  assert.equal(pictures[0].picture, undefined);
  assert.deepEqual(converted, [7]);
});
