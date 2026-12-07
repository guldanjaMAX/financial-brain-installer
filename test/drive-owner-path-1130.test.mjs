import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { cmdIngestRemote, cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { batchStream, splitOversized, prefetch } from '../ingest/run.mjs';
import * as drive from '../connectors/google-drive.mjs';
import { parseProviderWithheldReason } from '../worker/src/lib/source-receipt.js';
import { fixture as moneyFixture } from '../worker/test/helpers/clean-money-fixture.mjs';
import { readAnswerSelfcheck } from '../operations/answer-selfcheck.mjs';
import worker from '../worker/src/index.js';

const stamp='2026-11-30T12:00:00.000Z', now=()=>Date.parse(stamp);
const text='The owner reviewed this synthetic record and approved its next scheduled review. This records the decision and its supporting evidence.';
const folder=id=>({id,name:id,mimeType:drive.FOLDER_MIME,parents:id==='reviewed'?[]:['reviewed']});
function fixture(t) {
  const ledger=moneyFixture(t);
  ledger.account('checking');ledger.account('savings',{kind:'savings',mask:'2222'});
  ledger.row('prior','checking',12000,{day:'2026-09-02',payee:'Synthetic payer'});
  ledger.row('current','checking',12000,{day:'2026-10-02',payee:'Synthetic payer'});
  for(const slug of ['checking','savings'])ledger.run("INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?,'2026-10-31',50000,'USD','owner_stated','confirmed','2026-11-01')",slug);
  ledger.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  const storeDocument=(uid,title)=>{
    ledger.run("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES (?,'drive',?,?,1,'synthetic') ON CONFLICT(doc_uid) DO NOTHING",uid,uid.slice(6),title);
    ledger.run("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) VALUES (?,?,0,?,'drive',?) ON CONFLICT(chunk_uid) DO NOTHING",`${uid}-chunk`,uid,text,title);
  };
  const docs=Array.from({length:23},(_,i)=>({id:`document-${i}`,name:`document-${i}.txt`,mimeType:'text/plain',
    parents:['reviewed'],size:String(text.length),modifiedTime:stamp}));
  const unsupported=[...Array.from({length:45},(_,i)=>({id:`image-${i}`,name:`image-${i}.jpg`,mimeType:'image/jpeg'})),
    ...Array.from({length:4},(_,i)=>({id:`no-extension-${i}`,name:`no-extension-${i}`,mimeType:'application/octet-stream'})),
    ...Array.from({length:3},(_,i)=>({id:`shortcut-${i}`,name:`shortcut-${i}`,mimeType:drive.SHORTCUT_MIME}))]
    .map(f=>({...f,parents:['reviewed'],modifiedTime:stamp}));
  const files=[...docs,...unsupported,...Array.from({length:46},(_,i)=>folder(`folder-${i}`))];
  assert.equal(files.length,121);
  const stored=new Map(docs.slice(0,11).map(f=>[`drive:${f.id}`,{source_id:f.id}]));
  for(const f of docs.slice(0,11))storeDocument(`drive:${f.id}`,f.name);
  const state={version:1,sync_token:'saved-token',done:Object.fromEntries(docs.slice(0,11).map(f=>[
    `drive:${f.id}`,'accepted-prior'])),skipped:{},credential_scanner_fingerprint:credentialScannerFingerprint(true),
    drive_pending_removals:Object.fromEntries(Array.from({length:21},(_,i)=>[`drive:unheld-${i}`,{id:`unheld-${i}`,
      reason:i<9?'trashed':i<18?'removed_or_access_lost':'folder_change_needs_descendant_review'}]))};
  state.drive_first_load=[{id:'reviewed',shallow:false}]; // Exercise the separate repair after initial coverage.
  const calls=[],sent=[],receipts=[],snapshots=[],output=[];
  const byId=new Map([folder('reviewed'),...files].map(f=>[f.id,f]));
  const opts={attempts:1,fetchImpl:async input=>{
    const url=new URL(input),id=decodeURIComponent(url.pathname.split('/').at(-1));
    calls.push({id,page:url.searchParams.get('pageToken')});
    if(id==='startPageToken')return Response.json({startPageToken:'new-token'});
    if(id==='changes')return Response.json({changes:[],newStartPageToken:'saved-token'});
    if(id==='files'){
      const parent=/^'([^']+)' in parents/.exec(url.searchParams.get('q'))?.[1];
      const page=Number(url.searchParams.get('pageToken')||0),size=Number(url.searchParams.get('pageSize'));
      const children=files.filter(f=>f.parents.includes(parent));
      return Response.json({files:children.slice(page,page+size),...(page+size<children.length?{nextPageToken:String(page+size)}:{})});
    }
    if(url.searchParams.get('alt')==='media')return new Response(text);
    assert.ok(byId.has(id),'unexpected metadata identity');return Response.json(byId.get(id));
  }};
  const connector={...drive,
    startPageToken:get=>drive.startPageToken(get,opts),
    getFileMetadata:(get,id,config)=>drive.getFileMetadata(get,id,{...opts,...config}),
    listChangePage:(get,token,config)=>drive.listChangePage(get,token,{...opts,...config}),
    changeScope:(get,f,config)=>drive.changeScope(get,f,{...config,opts}),
    toEnvelope:(get,f,config)=>drive.toEnvelope(get,f,config,opts),
    listRootedFiles:(get,config)=>drive.listRootedFiles(get,{...config,opts}),
    listFolderPage:(get,config)=>drive.listFolderPage(get,{...config,opts}),
  };
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'owner-drive-repair-'))),manifestPath=join(root,'manifest.json');
  const keyPath=join(root,'.brain-admin-key');writeFileSync(keyPath,randomBytes(32).toString('hex'),{mode:0o600});
  const manifest={brain:{domain:'brain.invalid'},corpora:{google_drive:{enabled:true,root_folder_ids:['reviewed']}},
    safety:{ocr:{enabled:false},credential_scanner:{enabled:true}}};
  writeFileSync(manifestPath,JSON.stringify(manifest));
  let selfchecks=0,inventory=0,prompts=0,answerFaults=0;
  const options={drive:connector,getAccessToken:async()=> 'synthetic',resolveBaseUrl:async()=> 'https://brain.invalid',
    resolveAdminKey:()=>readFileSync(keyPath,'utf8'),verifyDriveIncrementalWorker:async()=>{},
    withSourceIngestLock:async(_input,run)=>run({assertOwned(){}}),
    ingestLib:async()=>({batchStream,splitOversized,prefetch,loadState:()=>state,
      saveState:()=>snapshots.push(structuredClone(state))}),
    listStoredSourceFamilies:async({uids,singlePage,pageCursor=''})=>{inventory++;
      const all=[...stored.keys()].sort().filter(uid=>(!uids||uids.includes(uid))&&uid>pageCursor);
      return singlePage?{families:new Set(all),nextCursor:null}:new Set(all);},
    readDriveFamily:async({id})=>stored.has(`drive:${id}`),
    listOwnerRemovedFamilies:async()=>new Set(),
    readCurrentIngestParts:async({envelopes,proof})=>({parts:(envelopes||proof.parts).filter(p=>stored.has(`drive:${p.source_id}`)),
      database:{instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1}}),
    sendBatches:async({groups,onResult})=>{
      const result={created:0,updated:0,unchanged:0,failed:0,refused:0};
      for(const item of groups.flat()){
        const uid=`drive:${item.envelope.source_id}`,status=stored.has(uid)?'unchanged':'created';
        stored.set(uid,item.envelope);sent.push(uid);result[status]++;onResult?.(item,{status});
        storeDocument(uid,item.envelope.title);
      }return result;},
    postSourceReceipt:async(_base,_key,receipt)=>receipts.push(receipt),
    readAnswerSelfcheck:async config=>{selfchecks++;return readAnswerSelfcheck({...config,
      request:(url,init)=>{
        if(answerFaults>0&&JSON.parse(init.body).question===4){answerFaults--;throw Object.assign(new Error('synthetic interrupted check'),{name:'TimeoutError'});}
        return worker.fetch(new Request(url,init),{...ledger.env,ADMIN_KEY:readFileSync(keyPath,'utf8')},{});
      }});},
    applyDriveRemovals:()=>assert.fail('automatic removal'),reconcileDocumentFamilies:()=>assert.fail('automatic family removal'),
    ask:()=>{prompts++;assert.fail('owner prompt');},driveNow:now,write:line=>output.push(line),
  };
  return {state,stored,calls,sent,receipts,snapshots,output,manifest,manifestPath,options,
    interruptNextAnswer:()=>{answerFaults++;},
    counters:()=>({selfchecks,inventory,prompts}),run:flags=>cmdIngestRemote(manifest,manifestPath,{from:'drive',...flags},options)};
}

for(const tokenSaved of [true,false])test(`field-shaped daily owner path recovers missing history once with ${tokenSaved?'a saved':'no saved'} token, zero prompts and no removal`,async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('network forbidden'));
  t.mock.method(Date,'now',now);
  const h=fixture(t),prior='2026-11-20T00:00:00.000Z';
  if(!tokenSaved)delete h.state.sync_token;
  let daily,dailyRuns=0;
  for(let turn=0;turn<12;turn++){
    dailyRuns++;
    daily=await runDailyRefresh({plan:{ready:true,enabled:true,identity:{id:'v1-ownerrepair'},max_runtime_minutes:45,
      sources:[{key:'google_drive',run_key:'google_drive',source_names:['drive'],class:'machine-pull',owner:'daily-task',status:'ready'}]},
      acquireLock:()=>({assertOwned(){},release(){}}),now:()=>new Date(stamp),
      runSource:(source,lease)=>cmdLoad(h.manifestPath,{flags:{only:source.run_key},lifecycleLockHeld:true,
        allowPartialRefresh:true,ingestDeadlineAt:lease.deadlineAt,log(){},
        probes:{google_drive:async()=>({connected:true})},commands:{ingestRemote:(m,p,f,o)=>cmdIngestRemote(m,p,f,{...o,...h.options})}}),
      readFreshness:async()=>{const receipt=h.receipts.at(-1),withheld=parseProviderWithheldReason(receipt?.refusal_reason,'drive',receipt?.docs_refused);
        return {drive:{kind:'drive',last_successful_run_at:receipt?.status==='ready'?stamp:prior,
          latest_run:receipt&&{...receipt,metrics_version:1,finished_at:receipt.completed_at,
            ...(withheld?{docs_withheld:withheld.count,withheld_reasons:withheld.reasons}:{}),
            outcome:receipt.status==='error'?'failed':withheld?'partial':receipt.docs_added?'complete':'empty'}}};},
    });
    if(h.state.drive_repair?.selfcheck?.passed)break;
  }
  assert.ok(h.calls.some(c=>c.id==='changes'),'real saved-token path reached');
  assert.equal(h.calls.filter(c=>c.id==='startPageToken').length,Number(!tokenSaved),'only genuine first use may seed a token');
  assert.ok(h.calls.some(c=>c.id==='files'),'real provider history pagination reached');
  assert.ok(h.counters().inventory>0,'Brain family inventory reached');
  assert.deepEqual(h.state.drive_pending_removals,{});
  assert.equal(h.stored.size,23);
  assert.equal(new Set(h.sent.filter(uid=>!Array.from({length:11},(_,i)=>`drive:document-${i}`).includes(uid))).size,12);
  assert.equal(h.state.drive_repair.scanned,121);
  assert.equal(h.state.drive_repair.prepared,23);
  assert.equal(h.state.drive_repair.set_aside,52);
  assert.equal(h.state.drive_repair.selfcheck.passed,true);
  assert.equal(h.receipts.at(-1).provider_check_complete,true);
  assert.equal(daily.status,'complete');
  assert.equal(dailyRuns,1,'the next single daily invocation drains the whole saved repair');
  assert.deepEqual(h.counters().prompts,0);
  const sent=h.sent.length,walks=h.calls.filter(c=>c.id==='files').length;
  await h.run({});
  assert.equal(h.sent.length,sent,'quiet restart does not reload recovered documents');
  assert.equal(h.calls.filter(c=>c.id==='files').length,walks,'the history repair is once per obligation');
  assert.equal(h.counters().selfchecks,1);
});

test('an interrupted automatic answer check retries on a quiet run without repeating the history repair',async t=>{
  t.mock.method(Date,'now',now);
  const h=fixture(t);h.interruptNextAnswer();
  await h.run({});
  assert.equal(h.state.drive_repair.phase,'done');
  assert.equal(h.state.drive_repair.selfcheck_pending,true);
  assert.equal(h.state.drive_repair.selfcheck.passed,false);
  assert.match(h.output.join(' '),/timed out/);
  const sent=h.sent.length,walks=h.calls.filter(c=>c.id==='files').length;
  await h.run({});
  assert.equal(h.state.drive_repair.selfcheck_pending,false);
  assert.equal(h.state.drive_repair.selfcheck.passed,true);
  assert.equal(h.sent.length,sent);assert.equal(h.calls.filter(c=>c.id==='files').length,walks);
  assert.equal(h.counters().selfchecks,2);assert.equal(h.counters().prompts,0);
});

test('full-walk provider preview reports 52 set-aside files without inventing a removal plan',async t=>{
  t.mock.method(globalThis,'fetch',()=>assert.fail('network forbidden'));
  const h=fixture(t),lines=[];
  t.mock.method(console,'log',line=>lines.push(String(line)));
  t.mock.method(console,'warn',line=>lines.push(String(line)));
  const result=await h.run({'full-walk-review':true,'dry-run':true});
  assert.ok(h.calls.some(c=>c.id==='files'),'the real full-walk preview reached provider listing');
  assert.equal(result.would_send,23);
  assert.equal(result.skipped,52);
  assert.doesNotMatch(lines.join('\n'),/52 file\(s\).*WOULD be removed/);
  assert.equal(h.counters().inventory,0,'provider-only preview asks for no Brain credentials');
  assert.equal(h.sent.length,0);
  assert.equal(h.snapshots.length,0);
});
