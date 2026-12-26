import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHelpEvidence, validHelpEvidence } from '../help-evidence.mjs';
import { normalizeSourceFailureEvidence } from '../worker/src/lib/source-receipt.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { coverageGapReport, freshnessReport, sourceInventory } from '../worker/src/lib/store-d1.js';
import { ownerSystemStatus } from '../worker/src/lib/system-status.js';
import { buildHelpDiagnostics, HELP_ATTENTION } from '../help-diagnostics.mjs';
import { ownerSourceRows } from '../operations/owner-checklist.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const failure = {version:1,operation_class:'gmail_history_list',http_status:429,
  provider_reason:'rate_limit_exceeded',checkpoint_readback:'verified',checkpoint_done:12,
  checkpoint_skipped:2,cursor_preservation:'present_preserved'};
const held = {version:2,operation_class:'drive_changes_check',error_class:'file_attention',
  retry_state:'owner_action',reason_counts:{no_text_layer:18,oversize:6,credential_hold:3,parse:2},
  feed_caught_up:true,retained_old_count:6};

test('Help retains the stored Gmail operation, provider class and retry evidence',()=>{
 const text=buildHelpEvidence({sources:[{kind:'gmail',state:'broken',reason_code:'INGEST_FAILED',
   last_good_run_at:'2026-11-30T10:00:00Z',last_failure:failure}]},NOW);
 assert.match(text,/Source 1 gmail: broken/,'source rendering decision reached');
 assert.match(text,/operation: gmail_history_list; class: quota; retry: retry_pending/);
 assert.match(text,/provider: rate_limit_exceeded; HTTP: 429/);
 assert.match(text,/checkpoint: verified; saved: 12; skipped: 2; cursor: present_preserved/);
 assert.equal(validHelpEvidence(text),true);
});

test('Google refresh receipts override a ready registry and route the exact leg to recovery', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  const auth = {'X-Admin-Key':f.env.ADMIN_KEY};
  const prior = '2026-12-02T10:00:00.000Z';
  const seen = new Date(NOW).toISOString();
  const cases = [
    ['gmail', 'AUTH_EXPIRED', 'reconnect_google'],
    ['drive', 'NETWORK_UNREACHABLE', 'retry_refresh'],
    ['calendar', 'AUTH_REQUIRED', 'reconnect_google'],
  ];
  for (const [kind, issue_code] of cases) {
    const post = (run, fields) => f.post('/api/admin/brain/source-receipt',{
      source:kind,kind,run_id:`${kind}-${run}`,lane:'incremental',docs_refused:0,docs_failed:0,...fields,
    },auth);
    const good = await post('good',{
      status:'ready',started_at:'2026-12-02T09:59:00Z',completed_at:prior,walk_complete:true,
      provider_check_complete:true, files_seen:1, docs_added:1, docs_updated:0, docs_unchanged:0,
    });
    assert.equal(good.status, 200);
    const failed = await post('failed',{
      status:'error',started_at:seen,completed_at:seen,walk_complete:false,issue_code,
    });
    assert.equal(failed.status, 200);
    // Stored content or an older producer can leave the registry looking ready.
    f.raw("UPDATE sources SET status='ready', stale_reason=NULL, expected_refresh_seconds=86400 WHERE name=?",kind);
  }
  const freshness = await freshnessReport(f.env,{now:NOW});
  const inventory = await sourceInventory(f.env,{now:NOW});
  const status = await ownerSystemStatus(f.env,{
    health:async()=>null,diagnose:async()=>null,vectorReadiness:async()=>null,
    freshness:async()=>freshness,
  });
  for (const [kind, issueCode, action] of cases) {
    const row = freshness.sources.find(s => s.kind === kind);
    assert.equal(row.state, 'broken');
    assert.equal(row.reason_code, issueCode);
    assert.equal(row.last_good_run_at, prior);
    assert.equal(row.repair_action, action);
    assert.equal(inventory.rows.find(s=>s.kind===kind).freshness.repair_action, action);
    assert.equal(status.sources.find(s=>s.kind===kind).repair_action, action);
    assert.equal(status.sources.find(s=>s.kind===kind).coverage.live_updates.state, 'stale');
  }
  assert.match(ownerSourceRows(freshness.sources).join('\n'), /Calendar needs you to sign in again\..* Open Connections in your Brain and choose Reconnect\./);
  const checkup = {...freshness,completed:true,checks:[{name:'Google connection',status:'ok'}]};
  const note = buildHelpEvidence(checkup,NOW);
  assert.equal(validHelpEvidence(note), true);
  assert.match(note, /calendar: broken \(AUTH_REQUIRED\)/);
  assert.equal(note.match(/recovery: reconnect_google/g)?.length, 2);
  assert.match(buildHelpDiagnostics(checkup,NOW), new RegExp(`^${HELP_ATTENTION}`));

  const plan = {ready:true,enabled:true,manifest_path:'fixture-manifest.json',identity:{id:'synthetic'},
    sources:[{key:'calendar',run_key:'calendar',source_names:['calendar'],class:'machine-pull',status:'ready',owner:'daily-task'}]};
  const calendar = inventory.rows.find(row=>row.kind==='calendar');
  const logged = [];
  let observed = false;
  const result = await runDailyRefresh({plan,acquireLock:()=>({assertOwned(){},release(){}}),
    now:()=>new Date(NOW),runSource:async()=>({status:'failed'}),writeFailureLog:async entry=>logged.push(entry),
    readFreshness:async()=> {
      if (!observed) { observed = true; return {calendar:{last_successful_run_at:prior,latest_run:{finished_at:prior}}}; }
      return {calendar:{kind:'calendar',status:calendar.receipt.status,
      state:calendar.freshness.state,reason_code:calendar.freshness.reason_code,repair_action:calendar.freshness.repair_action,
      last_successful_run_at:calendar.receipt.last_successful_run_at,latest_run:calendar.receipt.latest_run}};
    },
  });
  assert.equal(result.sources[0].repair_action,'reconnect_google');
  assert.equal(result.sources[0].freshness_advanced,false);
  assert.equal(logged[0].issue_code,'AUTH_REQUIRED');
  assert.match(result.schedule_attention.join('\n'), /calendar: needs you to reconnect/);
  const recovered = await f.post('/api/admin/brain/source-receipt',{
    source:'calendar',kind:'calendar',run_id:'calendar-reconnected',lane:'incremental',status:'ready',
    started_at:'2026-12-02T12:01:00Z',completed_at:'2026-12-02T12:02:00Z',provider_check_complete:true,
    walk_complete:true,files_seen:0,docs_added:0,docs_updated:0,docs_unchanged:0,docs_refused:0,docs_failed:0,
  },auth);
  assert.equal(recovered.status,200);
  const checked = await freshnessReport(f.env,{now:NOW+180000});
  assert.equal(checked.sources.find(row=>row.kind==='calendar').state,'ok');
  assert.equal(checked.sources.find(row=>row.kind==='calendar').repair_action,undefined);
});

test('staged cloud refresh reports revoked consent before a provider page commits', async t => {
  const f = await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1'}});
  t.after(() => f.close());
  for (const kind of ['gmail','drive']) {
    f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds)
      VALUES (?,?,'ready','2026-12-01T00:00:00Z','2026-12-02T11:30:00Z',86400)`,kind,kind);
    f.raw(`INSERT INTO refresh_sources(source,kind,mode,binding,cursor_format,bridge_version,cursor,outcome)
      VALUES (?,?,'cloud','fixture-binding','fixture-format','fixture-bridge','{}','retry')`,kind,kind);
  }
  const report = await freshnessReport(f.env,{now:NOW});
  assert.deepEqual(report.sources.map(s=>[s.kind,s.state,s.repair_action,s.refresh_mode]),[
    ['drive','broken','reconnect_google','cloud'], ['gmail','broken','reconnect_google','cloud'],
  ]);
  assert.ok(ownerSourceRows(report.sources).every(line=>line.includes('Open Connections in your Brain and choose Reconnect')));
  const coverage = await coverageGapReport(f.env,{allowedSources:['gmail']});
  assert.deepEqual(coverage.gaps.filter(gap=>gap.type==='sync_broken').map(gap=>gap.source), ['gmail']);
});

test('closed failure detail has exact fields and rejects arbitrary content',()=>{
 const context={kind:'drive',status:'error',metricsVersion:1,measuredDocsFailed:26,measuredDocsRefused:9};
 assert.deepEqual(normalizeSourceFailureEvidence(held,context),held,'new receipt boundary reached');
 for(const value of [{...held,operation_class:'private body'}, {...held,reason_counts:{'private file':1}},
  {...held,token:'private value'}, {...held,retained_old_count:30},
  {...held,reason_counts:{parse:0}}, {...held,feed_caught_up:'yes'}]){
  assert.throws(()=>normalizeSourceFailureEvidence(value,context));
 }
 assert.throws(()=>normalizeSourceFailureEvidence(held,{...context,measuredDocsFailed:27}));
});

async function inventoryFixture(t, evidence, {error='INGEST_FAILED',added=0,now=NOW}={}){
 const f=await createProductFixture();t.after(()=>f.close());
 f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,stale_reason)
  VALUES ('fixture','drive','error','2026-11-01','2026-11-30T10:00:00Z',86400,?)`,error);
 f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,docs_failed,metrics_version,error,docs_added)
  VALUES ('good','fixture','incremental','2026-11-30T09:00:00Z','2026-11-30T10:00:00Z',1,0,1,NULL,1)`);
 f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,provider_check_complete,
  docs_failed,docs_refused,metrics_version,error,docs_added,failure_evidence)
  VALUES ('latest','fixture','incremental','2026-12-02T10:00:00Z','2026-12-02T11:00:00Z',0,1,26,9,1,?,?,?)`,
  error,added,evidence ? JSON.stringify(evidence):null);
 const freshness=await freshnessReport(f.env,{now});
 const inventory=await sourceInventory(f.env,{now});
 assert.equal(freshness.sources.length,1,'real freshness SQL reached');
 assert.ok(f.seen.sql.some(sql=>/FROM sync_runs/.test(sql)),'stored receipt decision reached');
 return {freshness:freshness.sources[0],inventory:inventory.rows[0],f};
}

test('caught-up feed with only measured unreadable files is partial without upgrading coverage',async t=>{
 const r=await inventoryFixture(t,held);
 assert.equal(r.freshness.state,'review');
 assert.match(r.freshness.reason,/caught up; 29 files need attention/);
 assert.match(r.freshness.reason,/18 scanned PDFs/);
 assert.match(r.freshness.reason,/6 stored files still use older copies/);
 assert.equal(r.freshness.last_good_run_at,'2026-11-30T10:00:00.000Z');
 assert.equal(r.inventory.freshness.state,'review');
 assert.equal(r.inventory.receipt.latest_run.walk_complete,false);
 assert.equal(r.inventory.receipt.latest_run.docs_failed,26);
 assert.equal(r.inventory.receipt.status,'error');
 const text=buildHelpEvidence({sources:[r.freshness]},NOW);
 assert.match(text,/no_text_layer=18/);assert.match(text,/feed: caught_up/);
 assert.equal(validHelpEvidence(text),true);
});

for(const [label,evidence,error] of [
 ['network',{...held,error_class:'network',retry_state:'retry_pending'},'NETWORK_UNREACHABLE'],
 ['unknown',{...held,error_class:'unknown'},'INGEST_FAILED'],
 ['unchecked',{...held,feed_caught_up:false},'INGEST_FAILED'],
 ['corrupt',{...held,reason_counts:{parse:999}},'INGEST_FAILED'],
 ['legacy',null,'INGEST_FAILED'],
])test(`true ${label} failure stays red even beside accepted work`,async t=>{
 const r=await inventoryFixture(t,evidence,{error,added:2});
 assert.equal(r.freshness.state,'broken');assert.equal(r.inventory.freshness.state,'broken');
});

test('local Help checkpoint projects file reasons without exposing any file identity', async()=>{
 const {collectLocalHelpEvidence}=await import('../help-evidence.mjs');
 const failures=Object.fromEntries(Array.from({length:29},(_,i)=>[`drive:synthetic-${i}`,{
  id:`synthetic-${i}`,name:'private-name',reason:i<18?'no text layer: this is a scanned PDF (2 pages of images). It needs OCR before it can be indexed.':'private provider body',
  code:i<18?'extraction_refused':i<24?'download_limit':i<27?'credential_refused':'extraction_refused',retryable:false,
 }]));
 let reads=0;
 const c=collectLocalHelpEvidence({manifestPath:'/synthetic/manifest.json',now:NOW,
  checkup:{sources:[{name:'drive',kind:'drive',state:'broken',reason_code:'INGEST_FAILED'}]},
  readJson:()=>{reads++;return {drive_failures:failures,done:Object.fromEntries(Array.from({length:6},(_,i)=>[`drive:synthetic-${i+18}`,'prior'])),
   drive_incremental_last_run:{feed_caught_up:true,completed_at:'2026-12-02T11:00:00Z'},drive_pending_removals:{}};}});
 assert.equal(reads,1,'the real local checkpoint collector was reached');
 const text=buildHelpEvidence(c,NOW);
 assert.match(text,/no_text_layer=18/);assert.match(text,/oversize=6/);assert.match(text,/credential_hold=3/);assert.match(text,/parse=2/);
 assert.doesNotMatch(text,/private-name|synthetic-\d|private provider body/);assert.equal(validHelpEvidence(text),true);
});

test('scheduled Messages errors retain the failed stage in their saved proof and Help',async t=>{
 const {mkdtempSync,readFileSync,writeFileSync,rmSync}=await import('node:fs');
 const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const {cmdIngest}=await import('../brain.mjs');
 const root=mkdtempSync(join(tmpdir(),'capture-detail-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const manifest=join(root,'manifest.json');writeFileSync(manifest,JSON.stringify({brain:{domain:'owner.invalid'},corpora:{imessage:{enabled:true}}}));
 let calls=0;
 await assert.rejects(cmdIngest(manifest,{platform:'darwin',flags:{from:'imessage','scheduled-capture':true},
  withBrainLifecycleLock:(_opts,run)=>run({assertOwned(){}}),
  ingestLib:async()=>({batches:docs=>[docs],splitOversized:doc=>[doc]}),
  resolveAdminKey:()=> 'synthetic',resolveBaseUrl:async()=> 'https://owner.invalid',postSourceReceipt:async()=>{},
  imessage:{defaultChatDbPath:()=> 'synthetic',probeChatDb:()=>({ok:true}),captureOnce:async({sendEnvelopes})=>{
   calls++;await sendEnvelopes([{source_type:'imessage',source_id:'synthetic',content:'Synthetic captured text.',metadata:{}}]);
  }},requestIngestBatch:async()=>({res:{ok:false,status:429},raw:'private body'})}));
 assert.equal(calls,1,'real scheduled capture reached the batch failure');
 const proof=JSON.parse(readFileSync(join(root,'.brain-ingest-imessage.json.capture-proof')));
 assert.equal(proof.complete,false);assert.equal(proof.failure_detail.operation_class,'imessage_ingest_batch');
 assert.equal(proof.failure_detail.error_class,'quota');assert.doesNotMatch(JSON.stringify(proof),/private body|Synthetic captured/);
});

test('daily status uses the same measured file attention even when no document changed',async t=>{
 const {dailyFreshnessRows}=await import('../brain.mjs');
 const r=await inventoryFixture(t,held);
 const rows=dailyFreshnessRows({sources:[{key:'google_drive',source_names:['fixture']}]},{sources:[r.inventory]});
 assert.equal(rows.length,1,'daily source join reached');assert.equal(rows[0].current_state,'review');
 assert.match(rows[0].reason,/29 files need attention/);assert.equal(rows[0].docs_failed,26);
});

test('daily refresh records a proved current feed as partial, never as complete work',async()=>{
 const {runDailyRefresh}=await import('../operations/daily-refresh-run.mjs');
 let reads=0,runs=0;
 const plan={ready:true,enabled:true,manifest_path:'/synthetic/manifest.json',identity:{id:'synthetic'},
  sources:[{key:'google_drive',run_key:'google_drive',source_names:['fixture'],class:'machine-pull',status:'ready',owner:'daily-task'}]};
 const result=await runDailyRefresh({plan,acquireLock:()=>({assertOwned(){},release(){}}),
  runSource:async()=>{runs++;return {status:'partial'};},now:()=>new Date(NOW),
  readFreshness:async()=>({fixture:{kind:'drive',status:'error',state:'review',last_failure:held,
   last_successful_run_at:'2026-11-30T10:00:00Z',latest_run:{run_id:++reads===1?'old':'new',lane:'incremental',
    started_at:reads===1?'2026-12-01T12:00:00Z':'2026-12-02T12:00:00Z',finished_at:reads===1?'2026-12-01T12:00:00Z':'2026-12-02T12:00:00Z',metrics_version:1,
    docs_added:0,docs_updated:0,docs_unchanged:0,docs_failed:26,docs_refused:9,outcome:'failed',walk_complete:false}}})});
 assert.equal(runs,1,'selected source executed');assert.equal(reads,2,'both receipt reads reached');
 assert.equal(result.sources[0].status,'partial');assert.equal(result.sources[0].freshness_advanced,true);
 assert.equal(result.sources[0].check_verified,true);
 assert.match(result.sources[0].reason,/29 files need attention/);
});

test('real Worker receipt persists closed file details, preserving the failed receipt and coverage gap',async t=>{
 const f=await createProductFixture();t.after(()=>f.close());
 const receipt={source:'fixture',kind:'drive',status:'error',run_id:'detail-run',lane:'incremental',
  started_at:'2026-12-02T10:00:00Z',completed_at:'2026-12-02T11:00:00Z',walk_complete:false,complete_sweep:false,
  provider_check_complete:true,files_seen:0,docs_added:0,docs_updated:0,docs_unchanged:0,docs_failed:26,docs_refused:9,
  issue_code:'INGEST_FAILED',failure_evidence:held};
 const post=body=>f.post('/api/admin/brain/source-receipt',body,{'X-Admin-Key':f.env.ADMIN_KEY});
 const response=await post(receipt);assert.equal(response.status,200,await response.clone().text());
 assert.ok(f.seen.sql.some(sql=>/INSERT INTO sync_runs/.test(sql)),'durable receipt writer reached');
 const inventory=await sourceInventory(f.env,{now:NOW});
 assert.equal(inventory.rows.length,1);assert.equal(inventory.rows[0].freshness.state,'review');
 assert.equal(inventory.rows[0].receipt.status,'error');
 assert.equal(inventory.rows[0].receipt.latest_run.walk_complete,false);
 assert.equal(inventory.rows[0].receipt.complete_history_through,null);
 assert.deepEqual(inventory.rows[0].last_failure,held);
 for(const detail of [{...held,provider_text:'private content'}, {...held,reason_counts:{credential_hold:99,parse:26}}]){
  f.seen.sql.length=0;
  const rejected=await post({...receipt,failure_evidence:detail});assert.equal(rejected.status,400);
  assert.match((await rejected.json()).error,/failure|attention/,'receipt validation reached');
  assert.ok(!f.seen.sql.some(sql=>/^\s*(INSERT|UPDATE)/.test(sql)),'invalid detail never writes');
 }
});

test('unmeasured sources say stage unknown while retaining typed provider class and last good time',()=>{
 const text=buildHelpEvidence({sources:[{kind:'microsoft',state:'broken',reason_code:'AUTH_EXPIRED',
  last_good_run_at:'2026-11-30T10:00:00Z',last_failure:{operation_class:'private content'}}]},NOW);
 assert.match(text,/Source 1 microsoft: broken \(AUTH_EXPIRED\); last good run: 2026-11-30T10:00:00Z/);
 assert.match(text,/operation: unknown; class: auth; retry: owner_action/);
 assert.doesNotMatch(text,/private content/);assert.equal(validHelpEvidence(text),true);
 const forged=text.replace('operation: unknown','operation: private');assert.equal(validHelpEvidence(forged),false);
});

for(const mode of ['replayed','future','loader_failed','auth','unmeasured','incomplete'])test(`daily partial cannot hide ${mode} failure`,async()=>{
 const {runDailyRefresh}=await import('../operations/daily-refresh-run.mjs');let reads=0,runs=0;
 const plan={ready:true,enabled:true,manifest_path:'/synthetic/manifest.json',identity:{id:'synthetic'},
  sources:[{key:'google_drive',run_key:'google_drive',source_names:['fixture'],class:'machine-pull',status:'ready',owner:'daily-task'}]};
 const result=await runDailyRefresh({plan,acquireLock:()=>({assertOwned(){},release(){}}),
  runSource:async()=>{runs++;return {status:mode==='loader_failed'?'failed':'partial'};},now:()=>new Date(NOW),
  readFreshness:async()=>({fixture:{kind:'drive',status:'error',state:mode==='auth'?'broken':'review',
   last_failure:mode==='incomplete'?{...held,feed_caught_up:false}:held,
   last_successful_run_at:'2026-11-30T10:00:00Z',latest_run:{run_id:++reads===1||mode==='replayed'?'old':'new',lane:'incremental',
    started_at:'2026-12-02T12:00:00Z',finished_at:mode==='future'?'2026-12-03T12:00:00Z':'2026-12-02T12:00:00Z',metrics_version:mode==='unmeasured'?0:1,
    docs_added:0,docs_updated:0,docs_unchanged:0,docs_failed:26,docs_refused:9,outcome:'failed',walk_complete:false}}})});
 assert.equal(runs,1);assert.equal(reads,2,'both observations and failed-run decision reached');
 assert.equal(result.sources[0].status,'failed');assert.equal(result.sources[0].freshness_advanced,false);
});

test('a measured legacy failure keeps its unknown-reason count in Help',()=>{
 const text=buildHelpEvidence({sources:[{kind:'drive',state:'broken',reason_code:'INGEST_FAILED',failed_documents:32}]},NOW);
 assert.match(text,/Source 1 drive: broken/);assert.match(text,/counts: unknown=32/);
 assert.equal(validHelpEvidence(text),true);
});


test('an overdue file-attention check never promotes starter or history coverage',async t=>{
 const r=await inventoryFixture(t,held,{now:NOW+3*86400000});
 assert.equal(r.freshness.state,'stale');
 for(const [index,coverage] of [r.freshness.coverage,r.inventory.freshness.coverage].entries()){
  assert.equal(coverage.starter_context.state,'degraded',`coverage projection ${index}`);
  assert.equal(coverage.history.state,'needs_attention');
  assert.equal(coverage.live_updates.state,'stale');
 }
});
