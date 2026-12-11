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
