import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

// Exercise cleanup in this isolated test process, including the update path.
// The combined Drive test uses the shipped switch without this override.
const moduleUrl = new URL('../worker/src/lib/folder-photo-original.js', import.meta.url).href;
const cleanup = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== moduleUrl) return result;
    return { ...result, source: String(result.source).replace(
      'const PHOTO_CLEANUP_ENABLED = false;', 'const PHOTO_CLEANUP_ENABLED = true;') };
  },
});
const { validateFolderPhoto } = await import(moduleUrl);
cleanup.deregister();
const { createProductFixture } = await import('../worker/test/product-contract-fixture.mjs');
const { makeOcrCallback, requestIngestBatch } = await import('../brain.mjs');
const { toEnvelope } = await import('../connectors/google-drive.mjs');
const { PREVIOUS_VERSION } = await import('./helpers/package-version.mjs');
const { updateFixture } = await import('./fixtures/update-completion-1202.mjs');

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const sha = createHash('sha256').update(bytes).digest('hex');
const content = 'Synthetic Finch receipt for coloured pencils and paper. Total paid 12 dollars.';
async function photo(id='sample') {
  const ocr = makeOcrCallback({httpImpl: async () => Response.json({text:content})});
  return (await toEnvelope(async () => 'fixture', {id, name:'sample.png', mimeType:'image/png', size:bytes.length},
    {ocr}, {fetchImpl:async () => new Response(bytes)})).envelope;
}
const send = (f, docs) => f.post('/api/admin/brain/ingest/batch', {docs}, {'X-Admin-Key':f.env.ADMIN_KEY});
async function fixture(t) {
  const f = await createProductFixture();
  t.after(() => f.close());
  return f;
}

test('small photos travel by reference with an inclusive 1 byte to 40 MiB range', async () => {
  const doc = await photo();
  assert.deepEqual(doc.photo_original, {media_type:'image/png', sha256:sha,
    reference:{source_id:'sample',size_bytes:bytes.length}});
  for (const size of [0,1,1.5,8*1024**2,40*1024**2,40*1024**2+1]) {
    doc.metadata.ocr.original_byte_count = doc.photo_original.reference.size_bytes = size;
    assert.equal(await validateFolderPhoto(doc.photo_original,doc), [1,8*1024**2,40*1024**2].includes(size));
  }
});

test('legacy photo hashes are verified and acknowledged without retaining the bytes', async t => {
  const f = await fixture(t);
  const doc = await photo();
  doc.photo_original = {media_type:'image/png', sha256:sha, content_base64:bytes.toString('base64')};
  delete doc.metadata.ocr.original_media_type;
  delete doc.metadata.ocr.original_byte_count;
  for (const status of ['created','unchanged']) {
    const receipt = await (await send(f,[doc])).json();
    assert.equal(receipt.results?.[0].status,status);
    assert.equal(receipt.results[0].original_sha256,sha);
  }
  doc.photo_original.content_base64 = Buffer.concat([bytes,Buffer.from('x')]).toString('base64');
  assert.equal((await send(f,[doc])).status,400);
  assert.equal(f.first('SELECT count(*) n FROM folder_photo_originals').n,0);
});

function fill(f) {
  f.raw("CREATE TABLE ballast (value BLOB)");
  f.raw("PRAGMA max_page_count="+f.first("PRAGMA page_count").page_count);
  for (;;) {
    try { f.raw("INSERT INTO ballast VALUES (zeroblob(3000))"); }
    catch (e) { assert.equal(e.errcode,13); return e; }
  }
}
async function copies(f) {
  const docs = [];
  for (let i=0; i<18; ++i) {
    const doc = await photo('file'+i);
    doc.content += ' Item number '+i;
    docs.push(doc);
  }
  const saved = await (await send(f,docs)).json();
  assert.equal(saved.created,docs.length,JSON.stringify(saved));
  f.raw("DELETE FROM folder_photo_originals");
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES('drive','drive','ready',datetime('now'))");
  f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,provider_check_complete,delete_action)
    VALUES('ok','drive','incremental',unixepoch()*1000,unixepoch()*1000+2000,1,1,'photo_sources_checked')`);
  for (const {doc_uid} of saved.results) {
    for (let n=0; n<10; ++n)
      f.raw("INSERT INTO folder_photo_originals VALUES (?,?, 'image/png',?,?)",doc_uid,sha,n,'A'.repeat(16384));
  }
}
const remaining = f => f.first("SELECT count(*) n FROM folder_photo_originals").n;
async function minute(f, scheduledTime=Date.now()) {
  const jobs=[];
  await f.worker.scheduled({scheduledTime}, f.env, {waitUntil:p=>jobs.push(p)});
  await Promise.all(jobs);
}
test('the minute job deletes first on a full database, only whole verified originals within 100 pieces', async t => {
  const f = await fixture(t);
  await copies(f);
  f.raw("UPDATE documents SET removal_reason='gone' WHERE source_id='file0'");
  f.raw("UPDATE documents SET meta=json_set(meta,'$.owner_saved_original',1) WHERE source_id='file1'");
  f.raw("DELETE FROM chunks WHERE doc_uid='drive:file2'");
  f.raw("UPDATE folder_photo_originals SET sha256=? WHERE doc_uid='drive:file3' AND part=1",'0'.repeat(64));
  f.raw("UPDATE documents SET content_hash='pending:sample' WHERE source_id='file4'");
  f.raw("UPDATE documents SET meta=json_set(meta,'$.pending_removal',1) WHERE source_id='file5'");
  f.raw("UPDATE documents SET meta=json_set(meta,'$.source_gone',1) WHERE source_id='file6'");
  fill(f);
  f.seen.sql.length=0;
  const start = Date.now();
  await minute(f,start);
  assert.equal(remaining(f),80);
  await minute(f,start);
  assert.equal(remaining(f),80);
  await minute(f,start+60000);
  assert.equal(remaining(f),70);
  assert.match(f.seen.sql.find(q=>/\b(DELETE FROM|UPDATE |INSERT )/i.test(q)),/DELETE FROM folder_photo_originals/i);
  assert.equal(f.rows('SELECT DISTINCT doc_uid FROM folder_photo_originals').length,7);
  f.raw("INSERT INTO ballast VALUES(zeroblob(100000))");
});

test('missing, uncertain, busy and review states retain every part and checkup counts them privately', async t => {
  const f = await fixture(t);
  await copies(f);
  const { reclaimPhotoCopies } = await import('../worker/src/lib/folder-photo-original.js');
  for (const assignment of ["finished_at=NULL","error='SAFETY_REVIEW_REQUIRED'", "proposed_deletes=1",
    "delete_action=NULL","failure_evidence='{}'"]) {
    f.raw('SAVEPOINT hold');
    f.raw('UPDATE sync_runs SET '+assignment);
    await reclaimPhotoCopies(f.env);
    assert.equal(remaining(f),180,assignment);
    f.raw('ROLLBACK TO hold');
    f.raw('RELEASE hold');
  }
  f.raw("INSERT INTO sync_runs(run_id,source,lane,started_at) VALUES('pending','other','manual',1)");
  await reclaimPhotoCopies(f.env);
  assert.equal(remaining(f),180);
  const response = await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness?status_only=1',
    {headers:{'X-Admin-Key':f.env.ADMIN_KEY}}),f.env,{waitUntil(){}});
  assert.equal((await response.json()).photo_copy_pieces,180);
});

function sizeAfter(f, bytes) {
  const prepare = f.DB.prepare, batch = f.DB.batch;
  const measured = result => ({...result,meta:{...result.meta,size_after:bytes}});
  f.DB.prepare = sql => {
    function wrap(stmt) {
      return {...stmt, bind:(...args)=>wrap(stmt.bind(...args)), all:async()=>measured(await stmt.all())};
    }
    return wrap(prepare(sql));
  };
  f.DB.batch = async statements => (await batch(statements)).map(measured);
}
test('health, checkup and the opening receipt use answer metadata at 85 and 92 percent', async t => {
  const f = await fixture(t);
  const get = path => f.worker.fetch(new Request('https://brain.invalid'+path,
    {headers:{'X-Admin-Key':f.env.ADMIN_KEY}}),f.env,{waitUntil(){}}).then(r=>r.json());
  for (const [size, line] of [[8499999999,undefined],[8500000000,'Storage: 85% full'],
    [8600000000,'Storage: 86% full'],[9200000000,'Storage: 92% full']]) {
    sizeAfter(f,size);
    const health = await get('/health');
    assert.equal(health.storage,line);
    assert.equal((await get('/api/admin/brain/freshness?status_only=1')).storage,line);
  }
  const opening = await f.post('/api/admin/brain/source-receipt',
    {source:'drive',kind:'drive',lane:'incremental',status:'indexing'}, {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal((await opening.json()).storage_percent,92);
  assert.ok(f.seen.sql.every(sql=>!/(dbstat|PRAGMA (?:page|freelist))/i.test(sql)));
});

test('only first loads, older history and reading photos wait at 92 percent', async t => {
  const f = await fixture(t);
  sizeAfter(f,9200000000);
  const response = await f.post('/api/admin/brain/ocr',{image_media_type:'image/png',image_base64:bytes.toString('base64'),prompt:'read'},
    {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal((await response.json()).code,'storage_wait');
  const {storageWait,storagePercent}=await import('../worker/src/lib/storage.js');
  for (const work of ['first','history','photo','bank','new_mail','text','meeting','changed_file']) {
    assert.equal(storageWait(storagePercent({size_after:9199999999}),work),false);
    assert.equal(storageWait(92,work),['first','history','photo'].includes(work));
  }
  for(const source of ['gmail','drive']) {
    f.raw("INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode) VALUES(?,?,'fixture',?,'test','{}','laptop')",source,source,source+'-history-v1');
    const result=await f.post('/api/admin/brain/refresh-laptop',{source,action:'claim'},{'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal((await result.json()).code,'storage_wait');
    assert.equal(f.first("SELECT lease_id FROM refresh_sources WHERE source=?",source).lease_id,null);
  }
  const changed = await photo('changed');
  changed.source_type='folder';
  delete changed.photo_original;
  changed.metadata={platform:'drive',extracted_as:'native'};
  changed.text_source='native';
  assert.equal((await (await send(f,[changed])).json()).created,1);
});

const FULL = "Your Brain's storage is full. Nothing is lost. New records save again as soon as there is room.";
test('a real SQLITE_FULL aborts a retained write before the next document and reaches the owner once', async t => {
  const f=await fixture(t);
  const doc = await photo();
  doc.metadata.brain_retained_ingest=1;
  doc.content = content.repeat(500);
  fill(f);
  const result = await send(f,[doc,await photo('later')]);
  assert.equal(result.status,507);
  const body=await result.json();
  assert.equal(body.error,FULL);
  assert.equal(body.retryable,false);
  assert.equal(f.first("SELECT count(*) n FROM documents").n,0);
});

test('both documented errors, old failed members and new receipts stop before any retry', async () => {
  const {reportAnticipatedCliFailure}=await import('../brain.mjs');
  for (const [status,body] of [[500,{error:'D1_ERROR: Exceeded maximum DB size.'}],
    [503,{error:'D1_ERROR: database or disk is full: SQLITE_FULL'}],
    [507,{code:'storage_full',error:FULL}],
    [200,{results:[{status:'failed',error:'database or disk is full',retryable:true}]}]]) {
    let calls=0;
    await assert.rejects(requestIngestBatch({base:'https://brain.invalid',adminKey:'fixture',docs:[await photo()],
      fetchImpl:async()=>{calls++;return Response.json(body,{status});},sleep:async()=>{}}),e=>{
        const out=[];
        assert.equal(reportAnticipatedCliFailure(e,{write:line=>out.push(line)}),true);
        assert.deepEqual(out,[FULL]);
        return e.retryable===false && e.driveRunWide && e.message===FULL;
      });
    assert.equal(calls,1);
  }
});

for (const safe of [false,true]) test('full update '+(safe ? 'reclaims before migration and finishes' : 'stops without changing any records, deployment, settings or schedule'),async t=>{
  const f=updateFixture(t,{installedVersion:PREVIOUS_VERSION,acceptanceOptions:{healthyRetrieval:true}});
  const opts=f.options.upgradeOptions;
  const query=opts.d1Query;
  const exec=(sql, ...args)=>query(null,null,sql,args);
  const first=async sql=>(await exec(sql)).results[0];
  await exec("INSERT INTO sources(name,kind,status,created_at,last_complete_sweep_at) VALUES('drive','drive','ready',datetime('now'),strftime('%Y-%m-%dT%H:%M:%SZ','now'))");
  await exec(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,provider_check_complete,metrics_version,proposed_deletes)
    VALUES('checked','drive','sweep',unixepoch()*1000-2000,unixepoch()*1000,1,1,1,?)`,safe?0:1);
  await exec("UPDATE sources SET last_complete_sweep_at=(SELECT strftime('%Y-%m-%dT%H:%M:%SZ',finished_at/1000,'unixepoch') FROM sync_runs WHERE run_id='checked') WHERE name='drive'");
  const meta=JSON.stringify({extracted_as:'photo',platform:'drive',drive_id:'photo',ocr:{original_binary_sha256:sha}});
  await exec(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta,text_source)
    VALUES('drive:photo','drive','photo','Fixture',unixepoch()*1000-3000,'live',?,'ocr')`,meta);
  await exec("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source) VALUES('drive:photo:0','drive:photo',0,'Synthetic photo text','drive')");
  for (let i=0;i<8;i++) await exec("INSERT INTO folder_photo_originals VALUES('drive:photo',?,'image/png',?,?)",sha,i,'A'.repeat(131072));
  await exec("CREATE TABLE ballast(value BLOB)");
  const pages=(await first("PRAGMA page_count")).page_count;
  await exec('PRAGMA max_page_count='+pages);
  for (;;) {
    try {await exec("INSERT INTO ballast VALUES(zeroblob(3000))");}
    catch(error) {assert.equal(error.errcode,13);break;}
  }
  const count=async()=> (await first("SELECT count(*) n FROM folder_photo_originals")).n;
  const previous=readFileSync(f.manifestPath);
  const schedule=JSON.stringify(f.state());
  const total=async()=> (await first("SELECT total_changes() n")).n;
  const changes=await total();
  // Scale the last physical page of this small stand-in to the last D1 page.
  const writes=[];
  opts.d1Query=async(a,d,sql,params)=>{
    if (!/^\s*SELECT/i.test(sql)) writes.push(sql);
    const r=await query(a,d,sql,params);
    return {...r,meta:{...r.meta,size_after:9999998976-(await first("PRAGMA freelist_count")).freelist_count*4096}};
  };
  const migrate=opts.cmdMigrate;
  opts.cmdMigrate=async(...args)=>{
    assert.equal(await count(),0);
    await exec("INSERT INTO ballast VALUES(zeroblob(100000))");
    return migrate(...args);
  };
  if (!safe) {
    await assert.rejects(f.run(),e=>e.message===FULL && e.ownerMessage===FULL);
    assert.equal(await total(),changes);
    assert.equal(await count(),8);
    assert.deepEqual(writes,[]);
    assert.equal(f.events.some(e=>e.startsWith('deploy:')||e==='migration'),false);
    assert.deepEqual(readFileSync(f.manifestPath),previous);
    assert.equal(JSON.stringify(f.state()),schedule);
    assert.equal(f.writer.receipts.length,0);
    return;
  }
  await f.run();
  assert.match(writes[0],/^DELETE FROM folder_photo_originals/);
  assert.ok(f.events.includes('migration') && f.events.includes('deploy:active') && f.events.includes('acceptance'));
  assert.equal(f.recordedVersion(), f.workerVersion());
  assert.equal(f.manifest().brain.version,f.workerVersion());
  assert.equal(f.state().enabled,true);
  assert.equal((await first("SELECT text FROM chunks WHERE doc_uid='drive:photo'")).text,'Synthetic photo text');
});

test('a waiting OneDrive photo does not replay accepted text on the same delta', async () => {
  const {syncMicrosoftGraph} = await import('../connectors/microsoft-graph.mjs');
  const delta='https://graph.microsoft.com/v1.0/drives/d/root/delta?token=';
  let cursor={drives:{d:delta+'before'},photo_reader_drives:['d']}, downloads=0;
  async function read(tag, percent=92) {
    const result=await syncMicrosoftGraph({accessToken:'fixture',driveIds:['d'],includePersonalDrive:false,
      includeCalendar:false,mailFolderIds:[],cursor,storagePercent:percent,fetchImpl:async input=>{
        if (new URL(input).hostname==='fixture.sharepoint.com') {
          downloads++;
          return new Response(content+' '+tag);
        }
        return Response.json({value:[
          {id:'p',name:'scan.png',file:{mimeType:'image/png'},deleted:percent<92?{}:undefined},
          {id:'t',name:'bill.txt',file:{mimeType:'text/plain'},eTag:tag,'@microsoft.graph.downloadUrl':'https://fixture.sharepoint.com/bill.txt'}
        ].filter(item=>!item.deleted),'@odata.deltaLink':delta+'after'});
      }});
    cursor=JSON.parse(JSON.stringify(result.proposed_cursor));
    return result.documents.length;
  }
  assert.equal(await read('one'),1);
  assert.equal(await read('one'),0);
  assert.equal(await read('two'),1);
  assert.equal(await read('two',80),0);
  assert.equal(downloads,2);
  assert.equal(cursor.drives.d,delta+'after');
  assert.equal(cursor.delivered_drive_items,undefined);
});

test('under pressure a changed document still loads and a photo remains on its original delta', async () => {
  const {syncMicrosoftGraph} = await import('../connectors/microsoft-graph.mjs');
  const delta='https://graph.microsoft.com/v1.0/drives/d/root/delta?token=';
  const loaded=[];
  const result=await syncMicrosoftGraph({accessToken:'fixture',driveIds:['d'],includePersonalDrive:false,
    includeCalendar:false,mailFolderIds:[],cursor:{drives:{d:delta+'before'},photo_reader_drives:['d']},
    storagePercent:92,ocr:{photo:()=>assert.fail('no photo read')},fetchImpl:async input=>{
      const url = new URL(input);
      if (url.hostname==='fixture.sharepoint.com') {
        loaded.push(url.pathname);
        return new Response(content,{headers:{'Content-Type':'text/plain'}});
      }
      return Response.json({value:[['scan.png','image/png'],['change.txt','text/plain']].map(([name,mimeType])=>({
        id:name,name,file:{mimeType},'@microsoft.graph.downloadUrl':'https://fixture.sharepoint.com/'+name})),
        '@odata.deltaLink':delta+'after'});
    }});
  assert.deepEqual(loaded,['/change.txt']);
  assert.equal(result.documents[0].content,content);
  assert.equal(result.proposed_cursor.drives.d,delta+'before');
  assert.equal(result.provider_check_complete,false);
});

test('a local photo needs a current folder check and cleanup stays out of an active request', async t => {
  const {mkdtempSync,writeFileSync,rmSync} = await import('node:fs');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {walk,prepare} = await import('../ingest/run.mjs');
  const f=await fixture(t);
  const folder=mkdtempSync(join(tmpdir(),'photo-check-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  f.raw("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
  writeFileSync(join(folder,'fixture.png'),bytes);
  const ocr=makeOcrCallback({httpImpl:async()=>Response.json({text:content})});
  const {envelope}=await prepare(walk(folder).files[0],{sourceName:'cabinet',ocr});
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES('cabinet','upload','ready',datetime('now'))");
  const receipt=await (await send(f,[envelope])).json();
  const uid=receipt.results[0].doc_uid;
  f.raw("INSERT OR REPLACE INTO folder_photo_originals VALUES(?,?,'image/png',0,?)",uid,sha,bytes.toString('base64'));
  const source={source:'cabinet',kind:'upload',lane:'manual',run_id:'sync_'+'a'.repeat(32),started_at:new Date().toISOString()};
  const record=async props=>(await f.post('/api/admin/brain/source-receipt',{...source,...props},
    {'X-Admin-Key':f.env.ADMIN_KEY})).json();
  const opened=await record({status:'indexing',photo_copy_check:true});
  assert.equal(opened.photo_copy_check,true,JSON.stringify({opened,uid}));
  const closed=await record({status:'ready',completed_at:new Date().toISOString(),walk_complete:true,
    complete_sweep:true,files_seen:1,docs_added:0,docs_updated:0,docs_failed:0,docs_refused:0,docs_unchanged:1,
    delete_action:'photo_sources_checked'});
  assert.equal(closed.status,'ready',JSON.stringify(closed));
  let release;
  const waiting=new Promise(resolve=>{release=resolve;});
  const request=new Request('https://brain.invalid/api/admin/brain/ingest/batch',{method:'POST',
    headers:{'X-Admin-Key':f.env.ADMIN_KEY,'Content-Type':'application/json'},body:'{}'});
  request.json=async()=>waiting;
  const saving=f.worker.fetch(request,f.env,{waitUntil(){}});
  await minute(f);
  assert.equal(remaining(f),1);
  release({docs:[]});
  await saving;
  const {reclaimPhotoCopies}=await import('../worker/src/lib/folder-photo-original.js');
  await reclaimPhotoCopies(f.env);
  assert.equal(remaining(f),0,JSON.stringify(f.first("SELECT d.uri,d.source_id,d.source_original_binding_hash,s.status,r.delete_action FROM documents d JOIN sources s ON d.source=s.name JOIN sync_runs r ON s.name=r.source")));
  assert.equal(f.first('SELECT text FROM chunks WHERE doc_uid=?',uid).text.includes('Finch'),true);
});

test('a full daily save releases its lock and stops before the next source', async () => {
  const {runDailyRefresh}=await import('../operations/daily-refresh-run.mjs');
  const calls=[];
  let released=false;
  const plan={ready:true,enabled:true,identity:{id:'v1-0123456789abcdef'},max_runtime_minutes:45,
    source_plan_hash:'sha256:fixture',manifest_content_hash:'sha256:fixture',
    sources:['drive','gmail'].map(key=>({key,class:'machine-pull',owner:'daily-task',status:'ready',run_key:key}))};
  await assert.rejects(runDailyRefresh({
    plan,acquireLock:()=>({assertOwned(){},release(){released=true;}}),
    readFreshness:async()=>({}),readCheckpoint:()=>null,
    runSource:async ({key})=>{
      calls.push(key);
      await requestIngestBatch({base:'https://brain.invalid',adminKey:'fixture',docs:[await photo()],
        fetchImpl:async()=>Response.json({error:FULL,code:'storage_full'},{status:507}),sleep:async()=>{}});
    },
  }),error=>error.message===FULL);
  assert.deepEqual(calls,['drive']);
  assert.equal(released,true);
});

for (const empty of [false,true]) test((empty?'a previously empty folder':'a mixed folder')+
  ' under pressure saves changed text, holds the photo and reports no cloud delay', async t => {
  const {cmdIngestLocal,credentialScannerFingerprint} = await import('../brain.mjs');
  const ingest=await import('../ingest/run.mjs');
  const {ingestPlanStore}=await import('./helpers/ingest-plan-store.mjs');
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const root=mkdtempSync(join(tmpdir(),'held-photo-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'files'), manifest=join(root,'sample.json');
  mkdirSync(path);
  writeFileSync(manifest,'{}');
  writeFileSync(join(path,'note.txt'),content);
  writeFileSync(join(path,'photo.png'),bytes);
  const state={version:1,done:empty?{}:{'note.txt':'earlier'},skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint()};
  const store=ingestPlanStore();
  t.after(()=>store.db.close());
  if (!empty) store.put('cabinet:note.txt');
  const saved=[],receipts=[];
  const result=await cmdIngestLocal({brain:{domain:'fixture.invalid'}},manifest,{path,source:'cabinet'},{
    withSourceIngestLock:async (_options,run)=>run({assertOwned(){}}),
    ingestLib:async()=>({...ingest,loadState:()=>state,saveState:()=>{},
      prepare:(file,opts)=>{assert.equal(file.name,'note.txt');return ingest.prepare(file,opts);}}),
    resolveBaseUrl:async()=>'https://fixture.invalid',resolveAdminKey:()=>'fixture',
    postSourceReceipt:async(_base,_key,body)=>{receipts.push(body);return {storage_percent:92};},
    listStoredSourceFamilies:async()=>store.uids(),removalPlanRequest:store.request,removalPlanRuntime:()=>'fixture',
    reportBacklog:async()=>{},sendBatches:async({groups,onResult})=>{
      for (const item of groups.flat()) {
        saved.push(item.familyPlan.stateKey);
        onResult(item,{status:'updated'});
      }
      return {updated:saved.length};
    },
  });
  assert.deepEqual(saved,['note.txt']);
  assert.equal(result.complete,false);
  assert.equal(result.waiting_for_cloud,0);
  assert.equal(receipts.at(-1).walk_complete,false);
  assert.equal(receipts.at(-1).refusal_reason,undefined);
});
