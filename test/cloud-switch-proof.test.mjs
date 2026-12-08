import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,file} from './fixtures/cloud-switch-fixture.mjs';
import {documentAnswerHasRefusal} from '../worker/src/lib/document-answer-reading.js';
import {createGmailLaptopBridge} from '../operations/gmail-refresh-bridge.mjs';
import {createConfiguredDriveBridge} from '../operations/drive-refresh-bridge.mjs';

for(const kind of ['gmail','drive'])test(`${kind}: real planner and daily CLI defer switched source while cron is in flight and another source runs`,async t=>{
 const f=await fixture(t,{kinds:[kind]});
 const plan=await f.buildPlan();assert.equal(plan.ready,true);assert.ok(f.probes.includes(kind==='drive'?'google_drive':kind));
 const planned=plan.sources.find(s=>s.source_names.includes(kind));assert.equal(planned.class,'machine-pull');assert.equal(planned.run_key,kind==='drive'?'google_drive':kind);
 let enter,resume,reached=0;const entered=new Promise(r=>enter=r),paused=new Promise(r=>resume=r);t.after(()=>resume());
 f.control.pause=async u=>{if(!reached && (kind==='gmail'?/\/messages\//.test(u.pathname):u.searchParams.get('alt')==='media')){reached++;enter();await paused;}};
 const cron=f.tick();await Promise.race([entered,cron.then(()=>assert.fail('cron ended before content decision'))]);
 const calls=f.calls.length,queries=f.seen.sql.length;
 const daily=await f.daily();
 assert.ok(f.seen.sql.slice(queries).some(sql=>sql.includes('refresh_sources')),'daily reached authoritative ownership read');
 const row=daily.sources.find(s=>s.source===kind);assert.equal(row.reason_code,'refresh_owner_held');
 assert.deepEqual(f.localRuns,['calendar']);assert.equal(f.calls.length,calls,'daily did not fetch Google content or tokens');
 assert.equal(reached,1);resume();await cron;
 for(let i=0;i<20 && f.state(kind).outcome!=='complete';i++){f.advance(2000);await f.tick();}
 assert.equal(f.state(kind).outcome,'complete');assert.equal(f.docs().length,2);
 console.log(JSON.stringify({evidence:kind,planner:planned.class,daily:row.reason_code,localFetches:0,otherSources:f.localRuns,concurrent:true,documents:f.docs().length}));
});

test('combined cloud cron resumes cutoff, commits provenance and cursors, reruns idempotently, and answers cite title and date',async t=>{
 const f=await fixture(t,{mailCount:15});
 await f.tick();assert.ok(f.docs().length>0);assert.ok(f.docs().filter(d=>d.source==='gmail').length<15,'bounded cloud unit leaves a real tail');
 const partial=f.state('gmail').cursor;assert.ok(JSON.parse(partial).pending);
 for(let i=0;i<25 && (f.state('gmail').outcome!=='complete'||f.state('drive').outcome!=='complete');i++){f.advance(2000);await f.tick();}
 const docs=f.docs();assert.equal(docs.length,17);assert.equal(new Set(docs.map(d=>d.doc_uid)).size,17);
 assert.equal(JSON.parse(f.state('gmail').cursor).history,'200');assert.equal(JSON.parse(f.state('drive').cursor).feed,'delta1');
 for(const d of docs){
  const meta=JSON.parse(d.meta);assert.ok(d.title);assert.ok(d.document_date);assert.equal(d.text_reliable,1);
  assert.equal(meta.evidence_lineage.kind,'source_record');
  if(d.source==='gmail'){assert.equal(meta.extracted_as,'gmail');assert.equal(d.date_source,'gmail_internal');assert.equal(d.date_reliable,1);}
  else {assert.equal(meta.platform,'drive');assert.equal(meta.drive_id,d.source_id);assert.equal(d.date_source,'drive_created');assert.equal(d.date_reliable,0);assert.equal(meta.folder_proof.rootFolderId,'approved');}
 }
 const chunks=f.first('SELECT count(*) n FROM chunks').n,items=f.first('SELECT count(*) n FROM refresh_items').n;
 const reads=f.calls.filter(c=>/\/messages\//.test(c.path)||c.query.alt==='media').length;
 f.control.drivePage='delta1';f.control.nextDrivePage='delta2';f.advance(900001);await f.tick();
 assert.deepEqual(f.docs(),docs);assert.equal(f.first('SELECT count(*) n FROM chunks').n,chunks);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,items);
 assert.equal(f.calls.filter(c=>/\/messages\//.test(c.path)||c.query.alt==='media').length,reads);
 f.control.mailCount=16;f.control.history='201';f.files.set('d3',file('d3'));
 f.control.changes=[{fileId:'d3',file:f.files.get('d3')}];f.control.nextDrivePage='delta3';f.advance(900001);
 for(let n=0;n<25;n++){
  await f.tick();
  if(f.docs().length===19 && f.state('gmail').outcome==='complete' && f.state('drive').outcome==='complete')break;
  f.advance(2000);
 }
 assert.equal(f.docs().length,19,'later cron admits a genuinely new mail and file');
 assert.ok(f.docs().some(d=>d.source_id==='m16'));assert.ok(f.docs().some(d=>d.source_id==='d3'));
 assert.equal(new Set(f.docs().map(d=>d.doc_uid)).size,19);assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,19);
 assert.equal(JSON.parse(f.state('gmail').cursor).history,'201');assert.equal(JSON.parse(f.state('drive').cursor).feed,'delta3');
 const ownerPayloads=[];
 for(const source of ['gmail','drive']){
  const response=await f.post('/api/rag/think',{q:source==='gmail'?'What does the synthetic cloud mail say about December service cost?':'What does the synthetic cloud file say about December hosting cost?',source},f.owner);
  assert.equal(response.status,200);const answer=await response.json();
  assert.ok(answer.results.length>0,'real search reached cloud records');assert.ok(answer.citations.length>0,'real answer admitted cloud evidence');
  assert.ok(answer.citations.some(c=>JSON.stringify(c).includes(source==='gmail'?'Synthetic cloud mail':'Synthetic cloud file')),'source title retained in citation');
  assert.ok(answer.citations.some(c=>JSON.stringify(c).includes('2026-12-0')),'source date retained in citation');
  assert.equal(documentAnswerHasRefusal(answer.answer),false);
  assert.match(answer.answer,source==='gmail'?/42/:/84/,'the grounded reading retains the correct synthetic figure');
  for(const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:'])assert.ok(answer.answer.includes(label));
  assert.ok(!/Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/.test(answer.answer));
  ownerPayloads.push({source,citations:answer.citations.map(c=>({source:c.source,title:c.title,ts:c.ts,date_source:c.date_source,date_reliable:c.date_reliable})),contract:true,
   ownerReceivesConfidence:Object.hasOwn(answer,'confidence'),confidenceKeys:answer.confidence?Object.keys(answer.confidence):[]});
 }
 console.log(JSON.stringify({evidence:'combined',initialDocuments:17,chunks,items,laterDocuments:19,newMail:1,newFile:1,cutoffResumed:true,replayAdded:0,answers:ownerPayloads}));
 assert.equal(ownerPayloads.some(p=>p.ownerReceivesConfidence),false,'owner payload keeps confidence internal');
});

for(const kind of ['gmail','drive'])test(`${kind}: exact cloud cursor survives return; real computer bridge continues once`,async t=>{
 const f=await fixture(t,{kinds:[kind],mailCount:15});await f.tick();
 const before=f.state(kind).cursor,covered=f.docs().map(d=>d.doc_uid);
 assert.ok(covered.length>0);assert.equal(await f.returnSource(kind),0);assert.equal(f.state(kind).cursor,before);assert.equal(f.state(kind).mode,'laptop');
 const localState=await f.client.read(kind);let tokenReads=0;
 const bridge=kind==='gmail'?await createGmailLaptopBridge({client:f.client,state:localState,transport:f.transport,tokenProvider:async()=>{tokenReads++;return 'fixture-local';},now:()=>0}):
  createConfiguredDriveBridge({manifest:f.manifest,client:f.client,state:localState,transport:f.transport,
   readToken:async()=>{tokenReads++;return {drive_account_id:'00000000000000000001',grant_generation:1,access_token:'fixture-local',scope:'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly',expires_at:f.clock()+3600000};},now:()=>f.clock()});
 assert.ok(bridge,'compatible real bridge exists');
 const daily=await f.daily({refreshBridges:{[kind]:bridge}});assert.ok(tokenReads>0);assert.equal(daily.sources.find(r=>r.source===kind).status,'complete');
 const docs=f.docs();assert.equal(docs.length,kind==='gmail'?15:2);assert.equal(new Set(docs.map(d=>d.doc_uid)).size,docs.length);
 assert.ok(covered.every(id=>docs.some(d=>d.doc_uid===id)));assert.equal(f.first('SELECT count(*) n FROM refresh_items').n,docs.length);
 const after=f.state(kind).cursor,reads=f.calls.length;await f.tick();assert.equal(f.calls.length,reads,'cron cannot select returned source');assert.equal(f.state(kind).cursor,after);
 console.log(JSON.stringify({evidence:'return-'+kind,cursorPreserved:true,documents:docs.length,duplicates:0,localCredentialReads:tokenReads,cronStoodDown:true}));
});
