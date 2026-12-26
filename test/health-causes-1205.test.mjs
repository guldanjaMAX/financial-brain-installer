import { CURRENT_VERSION } from './helpers/package-version.mjs';
import { healthCausesEnabled } from '../worker/src/lib/health-causes.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { workerBindings } from '../brain.mjs';
import { BANK_ACCESS_WRAPPING_KEY_SECRET } from '../worker/src/lib/bank-feed.js';
import { runDailyRefresh, runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { reportDailyHealth } from '../operations/health-causes.mjs';
import { coverageGapReport } from '../worker/src/lib/store-d1.js';
import { freshnessVerdicts } from '../acceptance.mjs';
import { ownerStatusSummary } from '../worker/src/lib/owner-source-status.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const STAMP = new Date(NOW).toISOString();
const health = async f => (await f.worker.fetch(new Request('https://brain.invalid/health'), f.env, {})).json();
async function fixture(t) {
  t.mock.method(Date, 'now', () => NOW);
  const f = await createProductFixture({ env: { HEALTH_CAUSES_ENABLED: '1' } });
  t.after(() => f.close());
  return f;
}
function bank(f, code) {
  f.raw(`INSERT INTO bank_feed_items (item_ref,institution_label,access_ciphertext,access_iv,environment,connected_at)
    VALUES ('synthetic-link','private-fixture','b3BhcXVlZml4dHVyZWJ5dGVz','b3BhcXVlaXY=','production',?)`, STAMP);
  f.raw(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_successful_sync_at,last_error_code)
    VALUES ('primary','synthetic-link',?,?)`, STAMP, code);
  f.env[BANK_ACCESS_WRAPPING_KEY_SECRET] = `v2.${Buffer.alloc(32).toString('base64url')}`;
}

for (const [code, reason] of [['ITEM_LOGIN_REQUIRED','login_required'], ['RATE_LIMIT_EXCEEDED','rate_limited'],
  ['BANK_ACCESS_REFERENCE_UNREADABLE','access_unreadable'], ['BANK_SYNC_FAILED','provider_error']]) {
  test(`health explains bank ${reason} using stored evidence`, async t => {
    const f = await fixture(t); bank(f, code);
    const body = await health(f);
    assert.ok(f.seen.sql.some(sql => /FROM bank_feed_items/.test(sql)), 'bank decision was reached');
    assert.equal(body.bank, 'needs_attention');
    assert.equal(body.bank_reason, reason);
    assert.equal(body.bank_links_needing_attention, 1);
    assert.equal(JSON.stringify(body).includes('private-fixture'), false);
    assert.equal(JSON.stringify(body).includes('synthetic-link'), false);
  });
}

test('source causes exclude only explicitly declared routine/manual writers', async t => {
  const f = await fixture(t);
  f.env.HEALTH_CAUSES_EXTERNAL_SOURCES = JSON.stringify({ 'routine-fixture': 'routine', 'manual-fixture': 'manual' });
  for (const [name, status, cadence] of [['routine-fixture','error',86400], ['manual-fixture','ready',null], ['managed-fixture','error',86400]]) {
    f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,stale_reason)
      VALUES (?,'drive',?,?,?,?,'private free text')`, name,status,STAMP,'2026-12-01T12:00:00.000Z',cadence);
  }
  const body = await health(f);
  assert.ok(f.seen.sql.some(sql => /FROM sources s/.test(sql)), 'source classification was reached');
  assert.deepEqual([body.sources_total, body.sources_stale, body.sources_unscheduled, body.sources_external], [3,1,0,2]);
  assert.equal(body.sources_needs_you, 1);
  assert.equal(body.sources_worst_reason, 'refresh_failed');
  assert.equal(body.sources_oldest_stale_days, 4);
  assert.equal(JSON.stringify(body).includes('private free text'), false);
  assert.equal(JSON.stringify(body).includes('managed-fixture'), false);
  const coverage=await coverageGapReport(f.env,{now:NOW});
  assert.ok(coverage.gaps.some(gap=>gap.source === 'routine-fixture'), 'public exclusions never erase answer coverage gaps');
});

// One rule for the public count, the checkup and the owner's page: only a source
// with a schedule can be late. One without never loads by itself.
const LONG_AGO = '2026-08-05T12:00:00.000Z', STOPPED = '2026-12-01T12:00:00.000Z';
const hoursAgo = hours => NOW - hours * 3600000;
function source(f, name, { kind = 'drive', every = 86400, last = STAMP, status = 'ready', reason = null, retired = false, ran = null, open = false } = {}) {
  f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds,stale_reason)
    VALUES (?,?,?,?,?,?,?,?)`, name,kind,status,LONG_AGO,last,last,every,reason);
  if (retired) f.raw("INSERT INTO source_events(source_name,event,at,detail) VALUES (?,'retired',?,'fixture')",name,LONG_AGO);
  if (ran !== null) f.raw('INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at) VALUES (?,?,?,?,?)',
    'run-'+name,name,'incremental',hoursAgo(ran),open ? null : hoursAgo(ran)+60000);
}
/** What each of the three says about the same made-up Brain. */
async function threeViews(f) {
  const report=await (await f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness?status_only=1',
    {headers:{'X-Admin-Key':f.env.ADMIN_KEY}}),f.env,{})).json();
  const verdicts=freshnessVerdicts({ok:true,payload:report});
  return {body:await health(f),verdicts,summary:ownerStatusSummary(report.sources.map(row=>row.owner_status)),
    page:report.sources.filter(row=>row.owner_status.tier === 'needs_you' && !row.owner_status.delayed).map(row=>row.name),
    sentences:report.sources.map(row=>row.owner_status.sentence),
    checkup:verdicts.filter(row=>row.name.startsWith('freshness: ') && row.status === 'fail').map(row=>row.name.slice(11))};
}

test('twelve saved copies need nobody, and health and the checkup count the same sources', async t => {
  const f = await fixture(t);
  for (let i=0;i<12;i++) source(f,`saved-${i}`,{kind:['upload','whatsapp','drive','notion','gmail','calendar'][i%6],every:null,last:i%2?LONG_AGO:STAMP});
  source(f,'on-time',{kind:'gmail'});
  source(f,'failed',{kind:'dropbox',status:'error',reason:'INGEST_FAILED',last:LONG_AGO});
  source(f,'held',{kind:'slack',status:'error',reason:'SAFETY_REVIEW_REQUIRED'});
  source(f,'never-ran',{kind:'notion',last:null});
  source(f,'stopped',{kind:'calendar',last:STOPPED});
  const {body,checkup,page,summary,sentences}=await threeViews(f);
  assert.deepEqual(checkup,['failed','held','never-ran','stopped']);
  assert.equal(body.sources_needs_you,4,'the same four, not sixteen');
  assert.deepEqual([body.sources_total,body.sources_unscheduled],[17,12],'the saved copies are still told');
  assert.equal(body.sources_worst_reason,'review_required');
  assert.deepEqual(page.filter(name=>name.startsWith('saved-')),[],'the owner page asks nothing for a saved copy');
  assert.doesNotMatch(summary,/1[0-9] are waiting for you/);
  assert.ok(sentences.some(text=>/^Google Drive \(saved 8\) does not load by itself\. Nothing that came in after .+ is here\./.test(text)),sentences.join('\n'));
  assert.doesNotMatch(sentences.filter(text=>/saved \d/.test(text)).join('\n'),/did not finish|may be missing|Help with my Brain/);
});

for (const [what,options,health_,checkup_=health_] of [
  ['a saved copy from long ago',{every:null,last:LONG_AGO},0],
  ['a saved copy that never loaded',{every:null,last:null,status:'pending'},0],
  ['a saved copy that loads right now',{every:null,last:LONG_AGO,status:'indexing',ran:1,open:true},0],
  ['a saved copy whose last load stopped half way',{every:null,last:LONG_AGO,reason:'DRIVE_CHECKPOINT_PENDING',ran:80},0],
  ['a saved copy whose last load failed',{every:null,last:LONG_AGO,status:'error',reason:'INGEST_FAILED'},1],
  ['a retired source with an old sign-in problem',{every:null,last:LONG_AGO,status:'error',reason:'AUTH_EXPIRED',retired:true},0],
  ['a daily source on time',{},0],
  ['a daily source with a date in the future',{last:'2026-12-09T12:00:00.000Z'},0],
  ['a daily source that stopped',{last:STOPPED},1],
  ['a daily source that never ran',{last:null,status:'pending'},1],
  ['a daily source that is late and loads right now',{last:STOPPED,status:'indexing',ran:1,open:true},0],
  ['a first load that runs right now',{last:null,status:'indexing',ran:1,open:true},0],
  ['a daily source with an ended sign-in',{status:'error',reason:'AUTH_EXPIRED'},1],
  // It saved its place this morning and goes on tomorrow. The checkup stays strict: that is not current.
  ['a daily source that loads in steps',{last:STOPPED,reason:'DRIVE_CHECKPOINT_PENDING',ran:5},0,1],
  ['a daily source that stopped between two steps',{last:LONG_AGO,reason:'DRIVE_CHECKPOINT_PENDING',ran:240},1],
]) test(`${what} counts ${health_ ? 'once' : 'for nobody'}`, async t => {
  const f=await fixture(t); source(f,'one-source',options);
  const {body,checkup}=await threeViews(f);
  assert.equal(body.sources_needs_you,health_);
  assert.equal(checkup.length,checkup_);
});

test('an empty Brain counts nobody', async t => {
  const {body,checkup}=await threeViews(await fixture(t));
  assert.deepEqual([body.sources_total,body.sources_needs_you,checkup.length],[0,0,0]);
  assert.equal(body.sources_worst_reason,'none');
});

test('a saved copy never hides the worse trouble behind it, and is still shown when it is alone', async t => {
  const f=await fixture(t); source(f,'saved',{every:null,last:LONG_AGO});
  const alone=await threeViews(f);
  assert.equal(alone.body.sources_worst_reason,'not_scheduled');
  assert.equal(alone.verdicts.find(row=>row.name === 'freshness: saved')?.status,'warn','the checkup still names it');
  source(f,'stopped',{kind:'calendar',last:STOPPED});
  assert.equal((await health(f)).sources_worst_reason,'overdue');
});

test('daily receipt reaches owner-only route and survives unrelated log traffic', async t => {
  const f = await fixture(t);
  const response = await f.post('/api/admin/brain/health-daily', { result:'partial', local_version:'0.4.39' }, {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status, 200);
  assert.ok(f.seen.sql.some(sql => /INSERT INTO source_events/.test(sql)), 'receipt write reached storage');
  for (let i=0;i<300;i++) f.raw("INSERT INTO llm_call_log(ts,day,label,model,status) VALUES (?,?,'unrelated','fixture','ok')", STAMP,STAMP.slice(0,10));
  const body = await health(f);
  assert.deepEqual([body.daily_last_result,body.daily_last_run_age_h,body.local_version], ['partial',0,'0.4.39']);
});

test('dated model check expires and never claims a functional answer', async t => {
  const f = await fixture(t);
  const models=JSON.stringify(['@cf/meta/llama-3.3-70b-instruct-fp8-fast','@cf/meta/llama-3.3-70b-instruct-fp8-fast']);
  f.raw("INSERT INTO llm_call_log(ts,day,label,model,status) VALUES ('2026-12-01T12:00:00.000Z','2026-12-01','answer-check-outcome',?,'ok')",models);
  const body=await health(f);
  assert.ok(f.seen.sql.some(sql=>/FROM llm_call_log/.test(sql)), 'check decision was reached');
  assert.equal(body.answers,'unknown');
  assert.equal(body.answers_reason,'expired');
  assert.equal(body.answers_check_age_h,96);
  assert.equal(body.answers_check_kind,'model_access');
});

test('one switch removes all new public fields and retains old counts', async t => {
  const f=await fixture(t);
  const enabled=await health(f);
  assert.equal(enabled.daily_last_result,'never', 'enabled branch was reached');
  f.env.HEALTH_CAUSES_ENABLED='0';
  const disabled=await health(f);
  for(const field of ['bank_reason','bank_links_needing_attention','sources_external','sources_needs_you',
    'sources_oldest_stale_days','sources_worst_reason','daily_last_result','daily_last_run_age_h','local_version',
    'answers_reason','answers_check_age_h','answers_check_kind']) assert.equal(field in disabled,false,field);
  assert.equal(disabled.sources_total,0);
});

test('manifest switch binds explicitly and defaults on with closed codes', () => {
  const cfg={storage:'d1',d1_database_id:'fixture'};
  for(const enabled of [true,false]) {
    const bindings=workerBindings({operations:{health_causes:{enabled,external_sources:{'routine-fixture':'routine'}}}},cfg);
    assert.equal(bindings.find(b=>b.name==='HEALTH_CAUSES_ENABLED')?.text,enabled?'1':'0');
  }
  assert.equal(workerBindings({},cfg).find(b=>b.name==='HEALTH_CAUSES_ENABLED')?.text,'1');
  assert.equal(healthCausesEnabled({}),true);
  assert.equal(healthCausesEnabled({HEALTH_CAUSES_ENABLED:'private text'}),false);
  const schema=JSON.parse(readFileSync(new URL('../manifest.schema.json',import.meta.url)));
  assert.equal(schema.properties.operations.properties.health_causes.properties.enabled.default,true);
});

for(const enabled of [true,false]) test(`daily entry reports obsolete definition with switch ${enabled}`, async () => {
  const root=mkdtempSync(join(process.env.HOME,'health-daily-'));
  const path=join(root,'manifest.json');
  writeFileSync(path,JSON.stringify({brain:{domain:'fixture.invalid'},operations:{health_causes:{enabled}}}));
  const posted=[]; let plans=0;
  await assert.rejects(runDailyRefreshCli(path,{
    home:root,platform:'linux',principal:'uid:1000',brainModule:{},
    appendObservation:()=>({}),
    buildPlan:async()=>{plans++;throw Object.assign(new Error('private fixture diagnostic'),{code:'daily_schedule_definition_obsolete'});},
    reportHealth:async payload=>posted.push(payload),
  }), /private fixture diagnostic/);
  assert.equal(plans,1,'daily plan decision was reached');
  assert.equal(posted.length,enabled?1:0);
  if(enabled) assert.deepEqual(posted,[{result:'definition_obsolete',local_version:CURRENT_VERSION}]);
});

test('daily heartbeat validates authentication, method, bytes and closed payload before writing', async t => {
  const f=await fixture(t);
  const valid={result:'complete',local_version:CURRENT_VERSION};
  assert.equal((await f.post('/api/admin/brain/health-daily',valid)).status,401);
  for(const payload of [null,[],{...valid,result:'private diagnostic'},{...valid,local_version:'owner@example.invalid'},
    {...valid,extra:'private content'},{...valid,local_version:`${CURRENT_VERSION}\n`}, {...valid,extra:'x'.repeat(300)}]) {
    const response=await f.post('/api/admin/brain/health-daily',payload,{'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status,400);
    assert.equal(JSON.stringify(await response.json()).includes('private'),false);
  }
  assert.equal(f.first("SELECT COUNT(*) n FROM source_events WHERE event='health_daily_v1'").n,0);
  assert.equal((await f.post('/api/admin/brain/health-daily',valid,{'X-Admin-Key':f.env.ADMIN_KEY})).status,200,'positive control reaches writer');
  assert.equal(f.first("SELECT COUNT(*) n FROM source_events WHERE event='health_daily_v1'").n,1);
  f.env.VECTOR_DRAIN_MODE='paused-for-upgrade';
  f.seen.sql.length=0;
  const paused=await health(f);
  assert.equal(paused.daily_last_result,'unknown');
  assert.equal(paused.bank_reason,'unknown');
  assert.equal(f.seen.sql.length,0,'paused health never touches storage');
});

test('bank counts and causes handle no links, missing key, overdue sync and scan overflow honestly', async t => {
  const f=await fixture(t);
  assert.equal((await health(f)).bank_reason,'none');
  bank(f,null); delete f.env[BANK_ACCESS_WRAPPING_KEY_SECRET];
  t.mock.method(Date,'now',()=>NOW+60_001);
  const missing=await health(f);
  assert.equal(missing.bank_reason,'key_missing');
  assert.equal(missing.bank_links_needing_attention,1);
  f.env[BANK_ACCESS_WRAPPING_KEY_SECRET]=`v2.${Buffer.alloc(32).toString('base64url')}`;
  f.raw("UPDATE bank_feed_health SET last_successful_sync_at='2026-12-01T12:00:00.000Z'");
  const overdue=await health(f);
  assert.equal(overdue.bank_reason,'overdue');
  // Separate binding avoids relying on cache timing for the overflow arm.
  const g=await fixture(t);
  for(let i=0;i<65;i++) g.raw(`INSERT INTO bank_feed_items(item_ref,institution_label,access_ciphertext,access_iv,environment,connected_at)
    VALUES (?,'fixture','b3BhcXVlZml4dHVyZWJ5dGVz','b3BhcXVlaXY=','production',?)`,String(i),STAMP);
  const overflow=await health(g);
  assert.equal(overflow.bank_links_needing_attention,null,'bounded sample must not masquerade as an exact total');
  assert.ok(g.seen.sql.some(sql=>/LIMIT/.test(sql)&&/bank_feed_items/.test(sql)));
});

test('malformed ownership declaration preserves managed causes and storage failure stays unknown', async t => {
  const f=await fixture(t);
  f.raw("INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('fixture','drive','ready',?,86400)",STAMP);
  f.env.HEALTH_CAUSES_EXTERNAL_SOURCES='{"fixture":"private text"}';
  const body=await health(f);
  assert.equal(body.sources_external,0);
  assert.equal(body.sources_stale,1);
  assert.equal(body.sources_oldest_stale_days,null);
  assert.equal(body.sources_worst_reason,'never_synced');
  f.control.failOn=/FROM sources s/;
  const failed=await health(f);
  assert.equal(failed.sources_needs_you,null);
  assert.equal(failed.sources_worst_reason,'unknown');
});

for(const [stamp,reason] of [['2026-12-05T13:00:00.000Z','invalid_evidence'],['invalid','invalid_evidence'],['2026-12-05T11:00:00.000Z','checked']]) {
  test(`answer check timestamp ${reason}`,async t=>{
    const f=await fixture(t);
    f.raw("INSERT INTO llm_call_log(ts,day,label,model,status) VALUES (?,'2026-12-05','answer-check-outcome',?,'ok')",
      stamp,JSON.stringify(['@cf/meta/llama-3.3-70b-instruct-fp8-fast','@cf/meta/llama-3.3-70b-instruct-fp8-fast']));
    const body=await health(f);
    assert.equal(body.answers_reason,reason);
    assert.equal(body.answers,reason==='checked'?'ok':'unknown');
    assert.ok(f.seen.sql.some(sql=>/FROM llm_call_log/.test(sql)));
  });
}

test('daily sender uses bounded private request and cannot alter a completed result on transport failure',async()=>{
  const manifest={brain:{domain:'fixture.invalid'},operations:{health_causes:{enabled:true}}};
  const calls=[];
  await reportDailyHealth('/fixture',manifest,{status:'complete',sources:[{source:'private fixture'}]}, {
    healthResolveKey:()=> 'synthetic-key',
    healthRequest:async(url,init)=>{
      calls.push({path:new URL(url).pathname,init});
      throw new Error('offline fixture failure');
    },
  });
  assert.equal(calls.length,1,'the transport failure decision was reached');
  assert.equal(calls[0].path,'/api/admin/brain/health-daily');
  assert.equal(calls[0].init.redirect,'error');
  assert.deepEqual(JSON.parse(calls[0].init.body),{result:'complete',local_version:CURRENT_VERSION});
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('malformed bank due evidence is explained without claiming an overdue provider',async t=>{
  const f=await fixture(t);bank(f,null);
  f.raw(`INSERT INTO plaid_reconciliation(item_ref,reason,state,due_at,provider_retry_not_before,updated_at)
    VALUES ('synthetic-link','fixture','pending','',?,?)`,STAMP,STAMP);
  const body=await health(f);
  assert.equal(body.bank,'needs_attention');
  assert.equal(body.bank_reason,'invalid_evidence');
  assert.ok(f.seen.sql.some(sql=>/FROM bank_feed_items/.test(sql)));
});

test('completed daily entry posts after the lifecycle lease is released',async()=>{
  const root=mkdtempSync(join(process.env.HOME,'health-complete-'));
  const path=join(root,'manifest.json');
  writeFileSync(path,JSON.stringify({brain:{domain:'fixture.invalid'},operations:{health_causes:{enabled:true}}}));
  const calls=[]; const posted=[]; let reads=0;
  const result=await runDailyRefreshCli(path,{
    home:root,platform:'linux',principal:'uid:1000',brainModule:{},silent:true,
    now:()=>new Date(STAMP),appendObservation:()=>({}),
    buildPlan:async()=>({ready:true,enabled:true,identity:{id:'v1-healthfixture'},manifest_path:path,sources:[{key:'drive',class:'machine-pull',owner:'daily-task',status:'ready',run_key:'google_drive',source_names:['drive']}]}),
    acquireLock:()=>({assertOwned(){},release(){calls.push('release');}}),
    readUpdateTransaction:()=>null,runSource:async()=>{calls.push('source');return {status:'complete'};},
    readFreshness:async()=>({drive:{last_successful_run_at:++reads === 1 ? '2026-12-04T12:00:00.000Z' : STAMP}}),writeReceipt:()=>{},
    turnStore:{read:()=>null,write:()=>{}},
    reportHealth:async payload=>{calls.push('post');posted.push(payload);},
  });
  assert.equal(result.status,'complete');
  assert.deepEqual(calls,['source','release','post'],'real daily completion precedes reporting');
  assert.deepEqual(posted,[{result:'complete',local_version:CURRENT_VERSION}]);
});


test('first scheduled check publishes a deferral while an actual source failure remains failed', async t => {
  const f = await fixture(t);
  for (const failure of [false,true]) {
    let runs = 0, reads = 0, posts = 0;
    const receipts = [];
    const result = await runDailyRefresh({
      plan:{ready:true,enabled:true,identity:{id:'v1-first-check'},manifest_path:'/synthetic/manifest.json',
        sources:[{key:'gmail',class:'machine-pull',owner:'daily-task',status:'ready',run_key:'gmail',source_names:['gmail']}]},
      scheduledInvocation:true, now:() => new Date(STAMP),
      acquireLock:() => ({assertOwned(){},release(){}}),
      readFreshness:async () => {reads++;throw new Error('synthetic inventory unavailable');},
      runSource:async () => {runs++;if(failure) throw new Error('synthetic source failure');return {status:'complete'};},
      writeReceipt:receipt => receipts.push(receipt),
    });
    assert.equal(runs,1, 'the first daily source decision was reached');
    assert.ok(reads >= 1);
    assert.equal(result.status,failure ? 'failed' : 'deferred');
    assert.equal(result.sources[0].freshness_advanced,false);
    assert.deepEqual(receipts,[...result.sources,result]);
    await reportDailyHealth('/synthetic/manifest.json',{},result,{reportHealth:async payload => {
      posts++;
      assert.equal((await f.post('/api/admin/brain/health-daily',payload,{'X-Admin-Key':f.env.ADMIN_KEY})).status,200);
    }});
    assert.equal(posts,1, 'the heartbeat writer was reached');
    assert.equal((await health(f)).daily_last_result,failure ? 'failed' : 'deferred');
  }
});
