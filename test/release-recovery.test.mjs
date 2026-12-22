import test from 'node:test';
import assert from 'node:assert/strict';
import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { reportAnticipatedCliFailure, renderCliCommands } from '../brain.mjs';
import { STORAGE_FULL } from '../worker/src/lib/storage.js';

for (const stage of ['migration','history']) test('storage full after pause preserves update recovery during '+stage, async t => {
  const f = updateFixture(t,{installedVersion:PREVIOUS_VERSION,acceptanceOptions:{healthyRetrieval:true}});
  const opts = f.options.upgradeOptions, query = opts.d1Query, deploy = opts.cmdDeploy;
  let uploads = 0, hits = 0, logged = 0;
  const full = () => { hits++; throw new Error('D1_ERROR: Exceeded maximum DB size'); };
  opts.cmdDeploy = async (...args) => { const r = await deploy(...args); uploads++; return r; };
  opts.d1Query = async (a,d,sql,params) => {
    if (/INSERT INTO upgrade_runs/i.test(sql) && params.includes('failed')) logged++;
    if (stage === 'history' && uploads && /^\s*(INSERT|UPDATE)/i.test(sql) && !hits) full();
    const r = await query(a,d,sql,params);
    return {...r,meta:{...r.meta,size_after:9_990_000_000}};
  };
  if (stage === 'migration') opts.cmdMigrate = full;
  let failure;
  try { await f.run(); } catch (e) { failure = e; }
  assert.ok(uploads > 0 && hits > 0 && failure);
  const lines = [];
  assert.ok(reportAnticipatedCliFailure(failure,{write:line=>lines.push(line)}));
  const copy = lines.join('\n');
  assert.ok(copy.includes(STORAGE_FULL));
  assert.ok(copy.includes(renderCliCommands('run brain update once more')));
  assert.ok(copy.includes('recovery bookmark'));
  if (stage === 'migration') assert.match(copy,/writes may still be paused/);
  assert.match(failure.message,/D1 recovery bookmark/);
  assert.equal(logged,1);
});

import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { providerSyncResult } from '../connectors/provider-sync.mjs';
for (const provider of ['quickbooks','notion','hubspot','slack']) test(provider+' distinguishes a first load from cursorless refresh at 92%',async()=>{
  let reads = 0, inventories = 0, sent = 0;
  const run = existing => runProviderConnector({provider,base:'https://fixture.invalid',adminKey:'fixture',
    resolveAccess:async()=>({accessToken:'fixture'}),
    listStoredFamilies:async()=>{inventories++;return new Set(existing ? [provider+':one'] : []);},
    postReceipt:async()=>({storage_percent:92}),
    sync:async()=>{
      reads++;
      return providerSyncResult({provider,documents:[{source_type:provider,source_id:'one',title:'Invoice',
        text:'Synthetic invoice for paper and supplies, total twelve dollars.',date:'2026-12-01T00:00:00Z',metadata:{}}],
        deletions:[],deletionAuthority:'unavailable',proposedCursor:null,complete:true,walkComplete:true});
    },
    sendBatch:async({docs})=>{sent+=docs.length;return {results:docs.map(d=>({status:'updated',source_id:d.source_id}))};},
  });
  await assert.rejects(run(false),{code:'storage_wait'});
  assert.equal(inventories,1);
  assert.equal(reads,0);
  await run(true);
  assert.equal(reads,1);
  assert.equal(sent,1);
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ingest from '../ingest/run.mjs';
import { openStateJournal } from '../ingest/state-journal.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
test('a held journal open falls back to an exact whole save', t => {
  const root = mkdtempSync(join(tmpdir(),'journal-held-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path = join(root,'progress.json'), original = {version:1,done:{},skipped:{}};
  ingest.saveState(path,original);
  const state = ingest.loadState(path,{strict:true,digest:true});
  let hits=0;
  const open=fs.openSync;
  const mocked=t.mock.method(fs,'openSync',(file,...args)=>{
    if(file===path+'.journal' && ++hits===1) throw Object.assign(new Error('temporarily held'),{code:'EPERM'});
    return open(file,...args);
  });
  syncBuiltinESMExports();
  t.after(()=>{mocked.mock.restore();syncBuiltinESMExports();});
  const journal = openStateJournal({state,path,base:ingest.loadedStateDigest(state),
    persist:value=>ingest.saveState(path,value,{digest:true})});
  state.done['drive:record']='revision';
  journal.save();
  assert.equal(hits,1);
  assert.equal(journal.stats.fullSaves,1);
  assert.equal(ingest.loadState(path,{strict:true}).done['drive:record'],'revision');
  journal.close();
});

import { DatabaseSync } from 'node:sqlite';
import { isStorageFull, isWorkerStorageFull } from '../worker/src/lib/storage.js';
test('a local SQLite limit is separate from a remote database limit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE t(x); PRAGMA max_page_count=3');
  let failure;
  try { db.exec('INSERT INTO t VALUES(zeroblob(32000))'); } catch (error) { failure=error; }
  assert.equal(failure?.code,'ERR_SQLITE_ERROR');
  assert.equal(failure.errcode,13);
  assert.equal(isStorageFull(failure),false);
  assert.equal(isWorkerStorageFull(failure),true);
  assert.equal(isWorkerStorageFull({code:'ERR_SQLITE_ERROR',errcode:1}),false);
  assert.equal(isStorageFull(new Error('local checkpoint',{cause:failure})),false);
  assert.equal(isStorageFull(new Error('D1_ERROR: database or disk is full')),true);
});

import { createHash } from 'node:crypto';
import { cmdIngestLocal, credentialScannerFingerprint } from '../brain.mjs';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';
test('a loaded photo at 92% needs no scan and a changed photo waits', async t => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'held-photo-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'files'), manifest=join(root,'sample.json');
  mkdirSync(path); writeFileSync(manifest,'{}');
  const file=join(path,'saved.png');
  writeFileSync(file,'synthetic');
  const hash=createHash('sha256').update('synthetic').digest('hex');
  const state={version:1,done:{'saved.png':hash},skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint(true)};
  const store=ingestPlanStore();
  t.after(()=>store.db.close());
  store.put('cabinet:saved.png');
  const receipts=[];
  const run=()=>cmdIngestLocal({brain:{domain:'fixture.invalid'}},manifest,{path,source:'cabinet'},{
    withSourceIngestLock:async (_o,run)=>run({assertOwned(){}}),
    ingestLib:async()=>({...ingest,loadState:()=>state,saveState:()=>{}}),
    resolveBaseUrl:async()=>'https://fixture.invalid',resolveAdminKey:()=>'fixture',
    postSourceReceipt:async(_b,_k,body)=>{receipts.push(body);return {storage_percent:92};},
    listStoredSourceFamilies:async()=>store.uids(),removalPlanRequest:store.request,removalPlanRuntime:()=>'fixture',
    reportBacklog:async()=>{},sendBatches:async()=>assert.fail('unexpected write')});
  const result=await run();
  assert.ok(receipts.length>=2);
  assert.equal(result.unchanged,1);
  assert.equal(receipts.at(-1).complete_sweep,true);
  writeFileSync(file,'changed');
  assert.equal((await run()).complete,false);
  assert.equal(state.done['saved.png'],hash);
  assert.equal(Object.keys(state.unread_inputs?.items || {}).length,0);
});

import { virtualClock, world, FAST } from './fixtures/drive-fast-replay.mjs';
import { ocrSpendHoldError } from '../ingest/ocr-spend.mjs';
const night=Date.parse('2026-12-22T05:00:00Z');
test('a retrying photo cannot spend the rest of the text window at the scan cap',async()=>{
  const clock=virtualClock(night), w=world({clock});
  for(let i=0;i<240;i++){const id='text'+i;w.add(id,'text');w.change(id,night-10*864e5+i*6e5);}
  w.add('old','photo');
  const state={version:1,sync_token:'c0',done:{},skipped:{},drive_failures:{'drive:old':{id:'old',name:'old.png',
    reason:'retry',code:'file_failed',retryable:true,retry_class:'retry',version:null,observed_at:'2026-12-20T00:00:00Z'}},
    drive_first_load:[{id:'root0',shallow:false,checked:0}],credential_scanner_fingerprint:'scanner',
    drive_policy_fingerprint:'scope',drive_incremental_started_at:'2026-11-30T00:00:00Z'};
  let scans=0;
  w.args.ocr.photo=async()=>{scans++; throw ocrSpendHoldError();};
  try { await clock.run(()=>w.run({...FAST,state,save(){},checkpoint(){},maxMinutes:30})); }
  catch (error) { assert.equal(error.llm_cap_exceeded,true); }
  assert.ok(scans>0);
  assert.equal(w.stored.size,240);
  assert.ok(state.drive_photo_queue?.['drive:old'] || state.drive_failures['drive:old']);
});

import { sourceProgress } from '../worker/src/lib/source-progress-policy.js';
for (const first of [false,true]) test('storage hold stays visible for a waiting '+(first?'first load':'photo'),async()=>{
  const clock=virtualClock(night), state={version:1,done:{},skipped:{},sync_token:'c0',
    drive_first_load:first?[]:[{id:'root0',shallow:false,checked:0}]};
  const w=world({clock,state}), receipts=[];
  w.add('new','photo');w.change('new',night-1000);
  let progress;
  for(let i=0;i<5;i++){
    const r=await clock.run(()=>w.run({...FAST,receipt:async row=>{receipts.push(row);return {storage_percent:92};}}));
    assert.ok(first ? r.first_load.complete<r.first_load.total : r.photos_waiting>0);
    assert.match(receipts.at(-1).detail,/Storage: 92% full/);
    assert.equal(r.storage_wait,92);
    progress=sourceProgress(progress,{unfinished:true,hold:'storage_wait'},clock.now());
    assert.equal(progress.reason_code,'storage_wait');
    assert.equal(progress.no_progress_count,0);
    clock.set(clock.now()+86400000);
  }
});

import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
test('quiet daily runs explain the storage hold instead of asking for checkpoint repair',async()=>{
  let saved=null, checks=0;
  const receipts=[];
  const source={key:'drive',run_key:'google_drive',class:'machine-pull',owner:'daily-task',status:'ready',source_names:['drive']};
  const plan={ready:true,enabled:true,identity:{id:'v1-progress'},manifest_path:'/synthetic/brain.json',max_runtime_minutes:1,sources:[source]};
  for(let day=0;day<4;day++) await runDailyRefresh({plan,now:()=>new Date(night+day*86400000),
    acquireLock:()=>({assertOwned(){},release(){}}),
    progressStore:{read:()=>saved,write:value=>{saved=structuredClone(value);}},
    readCheckpoint:async()=>({checkpoint_revision:'sha256:'+'a'.repeat(64),phase:'history',queued_work:1}),
    readFreshness:async()=>({}),writeReceipt:r=>receipts.push(r),
    runSource:async()=>{checks++;return {more_history:true,entries:[{key:'google_drive',storage_wait:92}]};},
  });
  const row=receipts.filter(r=>r.source==='drive').at(-1);
  assert.ok(checks>=3);
  assert.match(row.reason,/Storage: 92% full/);
  assert.equal(row.progress.reason_code,'storage_wait');
  assert.equal(row.progress.no_progress_count,0);
});

import { refreshWork } from '../worker/src/lib/storage.js';
import { addedDriveRootsCursor, initialDriveCursor } from '../worker/src/lib/drive-refresh.js';
test('a lost mail position or an extra Drive root is not an initial import',()=>{
  const mail=(links,rebaselines)=>refreshWork({cursor_format:'outlook-delta-v1',cursor:JSON.stringify({folder:0,links,rebaselines})});
  assert.equal(mail([null,null],0),'first');
  assert.equal(mail([null,'saved'],1),'current');
  assert.equal(mail([null,'saved'],0),'current');
  const drive=cursor=>refreshWork({cursor_format:'drive-refresh-v1',cursor});
  const delta=JSON.stringify({v:1,phase:'delta',feed:'t1',folders:[],position:900,window:null});
  const added=addedDriveRootsCursor(delta,JSON.stringify({root_folder_ids:['old']}),JSON.stringify({root_folder_ids:['old','new']}));
  assert.equal(drive(initialDriveCursor()),'first');
  assert.equal(JSON.parse(added).phase,'walk');
  assert.equal(drive(added),'current');
});
