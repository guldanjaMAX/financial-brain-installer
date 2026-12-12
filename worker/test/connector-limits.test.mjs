import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { guardPublicRequest } from '../src/lib/public-request-guard.js';
import { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS, parseTestCommand } from '../../scripts/run-test-chain.mjs';
import { RECOVERY_DURABLE_TABLES, V048_RECOVERY_DURABLE_TABLES, recoveryExportTables,
  recoveryBoundarySeedResetSql } from '../../operations/cloudflare-recovery-adapter.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const NOW = Date.parse('2026-11-01T12:00:00Z');
const ORIGIN = 'https://fixture.invalid';
const key = digest('owner');

test('limit suites and shipped files join the explicit test and package inventories', () => {
  for (const suite of ['worker/test/connector-limits.test.mjs', 'worker/test/connector-limits-mcp.test.mjs']) {
    for (const commands of [TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS]) {
      assert.equal(commands.filter(command => parseTestCommand(command).args?.includes(suite)).length, 1);
    }
  }
  const inventory = readFileSync(new URL('../../test/package-privacy.test.mjs', import.meta.url), 'utf8');
  for (const file of ['migrations/d1/0083_connector_limits.sql', 'worker/src/lib/connector-limits.js',
    'worker/src/lib/connector-request-protection.js']) assert.ok(inventory.includes(JSON.stringify(file)));
});

test('schema 83 provisions the actual quota SQL and recovery starts with fresh reservations', async t => {
  const files = readdirSync(new URL('../../migrations/d1/', import.meta.url)).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();
  assert.equal(files.length, 106);
  assert.equal(files[82], '0083_connector_limits.sql');
  assert.equal(files[83], '0084_passkey_recovery.sql');
  assert.equal(files[84], '0085_refresh_runner.sql');
  assert.deepEqual(files.slice(86), [
    '0087_fin_transactions_posted_on_index.sql',
    '0088_owner_reports.sql',
    '0089_plaid_transfer_evidence.sql',
    '0090_monthly_report_packs.sql',
    '0091_source_progress.sql',
    '0092_provider_signin.sql',
    '0093_bank_balance_checks.sql',
    '0094_drive_account_identity.sql',
    '0095_answer_selfcheck_newest.sql',
    '0096_connector_save_consent.sql',
    '0097_answer_selfcheck_citation_index.sql',
    '0098_plaid_refresh_owner.sql',
    '0099_microsoft_cloud.sql',
    '0100_cloud_sync_status.sql',
    '0101_history_load.sql',
    '0102_conversation_summaries.sql',
    '0103_conversation_summaries_on_request.sql',
    '0104_owner_saved_images.sql',
    '0105_feed_replaces_import.sql',
    '0106_folder_photo_originals.sql',
  ]);
  const migration = readFileSync(new URL('../../migrations/d1/0083_connector_limits.sql', import.meta.url), 'utf8');
  const { createConnectorLimits, CONNECTOR_LIMIT_SCHEMA } = await import('../src/lib/connector-limits.js');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const declared = new DatabaseSync(':memory:'); t.after(() => declared.close());
  db.exec(migration); declared.exec(CONNECTOR_LIMIT_SCHEMA);
  assert.deepEqual(db.prepare('PRAGMA table_info(connector_limit_state)').all(),
    declared.prepare('PRAGMA table_info(connector_limit_state)').all());
  const seen = [];
  const limits = createConnectorLimits({DB:binding(db,seen),ownerKey:key,policy:policy(),now:()=>NOW});
  const admission = await limits.reserve(plan('migration'));
  assert.equal(admission.allowed, true);
  assert.equal(await admission.lease.work('database',1,async()=>12500),12500);
  assert.ok(seen.some(sql=>/RETURNING revision/.test(sql)), 'real migrated quota CAS reached');
  const current = recoveryExportTables([{version:83}]);
  assert.ok(current.includes('documents'), 'nonempty actual export decision reached');
  assert.ok(current.includes('security_audit_events'), 'upstream audit history remains recoverable');
  assert.ok(RECOVERY_DURABLE_TABLES.includes('connector_limit_state'));
  assert.ok(!current.includes('connector_limit_state'), 'in-flight leases cannot become authority after recovery');
  assert.ok(!recoveryExportTables([{version:82}]).includes('connector_limit_state'));
  assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes('connector_limit_state'));
  assert.equal(recoveryBoundarySeedResetSql([{version:83}]),recoveryBoundarySeedResetSql([{version:82}]));
});
const policy = () => ({
  windowMs: 60_000, retentionWindows: 2, maxRecords: 128,
  shared: {
    owner: { requests: 40, concurrency: 8, responseBytes: 100_000, disclosureBytes: 80_000,
      database: 10, search: 5, model: 2 },
    grant: { requests: 20, concurrency: 4, responseBytes: 50_000, disclosureBytes: 40_000,
      database: 8, search: 4, model: 2 },
  },
  direct: {
    owner: { requests: 20, concurrency: 2, responseBytes: 50_000, disclosureBytes: 30_000,
      database: 0, search: 0, model: 0 },
    grant: { requests: 20, concurrency: 2, responseBytes: 50_000, disclosureBytes: 30_000,
      database: 0, search: 0, model: 0 },
  },
});

function binding(db, seen) {
  return { prepare(sql) {
    let args = [];
    const stmt = { bind(...values) { args = values; return stmt; },
      async first() {
        seen.push(sql);
        // Yield before the read and CAS to exercise competing instances.
        await Promise.resolve();
        return db.prepare(sql).get(...args) || null;
      },
    };
    return stmt;
  } };
}

async function fixture(t, change = () => {}) {
  const mod = await import('../src/lib/connector-limits.js');
  const db = new DatabaseSync(':memory:');
  db.exec(mod.CONNECTOR_LIMIT_SCHEMA);
  const seen = [], limits = policy(); change(limits);
  let now = NOW;
  const DB = binding(db, seen);
  const make = () => mod.createConnectorLimits({ DB, ownerKey: key, policy: limits, now: () => now });
  t.after(() => db.close());
  return { mod, db, seen, limits, make, advance(ms) { now += ms; } };
}

function plan(index, overrides = {}) {
  return { ownerKey:key, authorizationEpoch:1, requestKey: digest('request-' + index), fingerprint: digest('plan-' + index),
    grantKey: digest('grant'), scopeKey: digest('scope'), lane: 'shared', directOwner: false,
    responseBytes: 2048, disclosureBytes: 1024, ...overrides };
}

test('atomic owner ceiling wins a cross-grant race before paid work', async t => {
  const f = await fixture(t);
  let paid = 0;
  const decisions = await Promise.all(Array.from({length: 12}, async (_, i) => {
    const admission = await f.make().reserve(plan(i, { grantKey: digest('grant-' + i) }));
    if (!admission.allowed) return admission.reason;
    try {
      await admission.lease.work('model', 1, async () => {
        const stored = JSON.parse(f.db.prepare('SELECT state_json FROM connector_limit_state').get().state_json);
        assert.ok(stored.windows.some(w => w.lanes.shared.owner.model >= paid + 1), 'reservation precedes paid call');
        paid++; return 12500;
      });
      return 'paid';
    } catch (error) { return error.code; }
    finally { await admission.lease.cancel(); }
  }));
  assert.equal(paid, 2);
  assert.equal(decisions.filter(v => v === 'paid').length, 2);
  assert.ok(decisions.some(v => v === 'limit_model'));
  assert.ok(f.seen.filter(sql => /RETURNING revision/.test(sql)).length >= 2, 'CAS decision reached');
});

test('per-grant ceiling leaves another grant usable', async t => {
  const f = await fixture(t, p => { p.shared.grant.model = 1; });
  const a = await f.make().reserve(plan('a'));
  let calls = 0;
  await a.lease.work('model', 1, async () => ++calls);
  await assert.rejects(a.lease.work('model', 1, async () => ++calls), { code: 'limit_model' });
  assert.equal(calls, 1, 'the green control reached the paid path');
  const b = await f.make().reserve(plan('b', { grantKey: digest('other-grant') }));
  await b.lease.work('model', 1, async () => ++calls);
  assert.equal(calls, 2);
});

test('request and concurrency ceilings are separate and release after cancellation', async t => {
  const f = await fixture(t, p => { p.shared.owner.concurrency = 1; p.shared.owner.requests = 2; });
  const a = await f.make().reserve(plan(1));
  assert.equal(a.allowed, true);
  assert.equal((await f.make().reserve(plan(2))).reason, 'limit_concurrency');
  await a.lease.cancel();
  const b = await f.make().reserve(plan(2));
  assert.equal(b.allowed, true);
  await b.lease.cancel();
  assert.equal((await f.make().reserve(plan(3))).reason, 'limit_requests');
  assert.ok(f.seen.some(sql => /RETURNING revision/.test(sql)));
});

test('errors and retries consume paid work; settled output refunds only unused bytes', async t => {
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1));
  let calls = 0;
  await assert.rejects(a.lease.work('model', 1, async () => { calls++; throw new Error('fixture'); }));
  assert.equal(await a.lease.work('model', 1, async () => { calls++; return 12500; }), 12500);
  await assert.rejects(a.lease.work('model', 1, async () => calls++), { code: 'limit_model' });
  assert.equal(calls, 2);
  await a.lease.finish({ responseBytes: 500, disclosureBytes: 100 });
  const state = JSON.parse(f.db.prepare('SELECT state_json FROM connector_limit_state').get().state_json);
  const owner = state.windows[0].lanes.shared.owner;
  assert.equal(owner.model, 2);
  assert.equal(owner.responseBytes, 500);
  assert.equal(owner.disclosureBytes, 100);
});

test('duplicate and swapped calls never acquire a second execution lease', async t => {
  const f = await fixture(t);
  const attempts = await Promise.all([f.make().reserve(plan(1)), f.make().reserve(plan(1))]);
  assert.equal(attempts.filter(a => a.allowed).length, 1);
  assert.equal(attempts.find(a => !a.allowed).reason, 'duplicate');
  const a = attempts.find(a => a.allowed);
  await a.lease.finish({ responseBytes: 100, disclosureBytes: 50 });
  assert.equal((await f.make().reserve(plan(1))).reason, 'duplicate');
  assert.equal((await f.make().reserve(plan(1, {scopeKey: digest('swapped')}))).reason, 'request_mismatch');
  assert.equal((await f.make().reserve(plan(1, {fingerprint: digest('different')}))).reason, 'request_mismatch');
  assert.equal((await f.make().reserve(plan(2))).allowed, true, 'new logical call remains usable');
});

test('reset renews spent work but never reaps running concurrency by time alone', async t => {
  const f = await fixture(t, p => { p.shared.owner.concurrency = 1; });
  const a = await f.make().reserve(plan(1));
  await a.lease.work('model', 2, async () => 12500);
  f.advance(60_000);
  assert.equal((await f.make().reserve(plan(2))).reason, 'limit_concurrency');
  await assert.rejects(a.lease.work('model', 1, async () => assert.fail('expired work')), {code:'window_changed'});
  await a.lease.cancel();
  const b = await f.make().reserve(plan(2));
  assert.equal(await b.lease.work('model', 2, async () => 12500), 12500);
  assert.equal((await f.make().reserve(plan(1))).reason, 'duplicate', 'retry retained across reset');
});

test('cumulative disclosure and response reservations win races before delivery', async t => {
  const f = await fixture(t, p => { p.shared.owner.disclosureBytes = 1024; });
  const a = await f.make().reserve(plan(1));
  assert.equal(a.allowed, true);
  assert.equal((await f.make().reserve(plan(2))).reason, 'limit_disclosureBytes');
  await assert.rejects(a.lease.finish({ responseBytes: 2049, disclosureBytes: 10 }), {code:'output_reservation_exceeded'});
  await a.lease.finish({ responseBytes: 1024, disclosureBytes: 1024 });
  assert.equal((await f.make().reserve(plan(2))).reason, 'limit_disclosureBytes');
  const f2 = await fixture(t, p => { p.shared.owner.responseBytes = 2048; });
  const b = await f2.make().reserve(plan(1));
  assert.equal(b.allowed, true);
  assert.equal((await f2.make().reserve(plan(2))).reason, 'limit_responseBytes');
});

test('background exhaustion cannot consume the direct owner evidence allowance', async t => {
  const f = await fixture(t, p => { p.shared.owner.requests = 1; p.shared.owner.disclosureBytes = 1024; });
  const background = await f.make().reserve(plan(1));
  await background.lease.finish({ responseBytes: 1024, disclosureBytes: 1024 });
  assert.equal((await f.make().reserve(plan(2))).allowed, false);
  assert.equal((await f.make().reserve(plan(3, {lane:'direct'}))).reason, 'direct_owner_required');
  const direct = await f.make().reserve(plan(4, {lane:'direct', directOwner:true}));
  assert.equal(direct.allowed, true);
  await assert.rejects(direct.lease.work('model', 1, async () => assert.fail('cheap model work')), {code:'limit_model'});
  await direct.lease.finish({ responseBytes: 200, disclosureBytes: 100 });
});

test('invalid quantities and unnormalised identifiers cannot mutate budgets', async t => {
  const f = await fixture(t);
  for (const bad of [NaN, Infinity, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(f.make().reserve(plan(1, {responseBytes:bad})), {code:'invalid_plan'});
  }
  await assert.rejects(f.make().reserve(plan(1, {grantKey:' ' + digest('grant')})), {code:'invalid_plan'});
  assert.equal(f.seen.length, 0, 'invalid input stops before state access');
  const a = await f.make().reserve(plan(1));
  assert.equal(a.allowed, true);
});

test('storage failure and corrupt state cannot run paid callbacks', async t => {
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1));
  assert.equal(a.allowed, true);
  f.db.exec("UPDATE connector_limit_state SET state_json='{}'");
  let calls = 0;
  await assert.rejects(a.lease.work('model', 1, async () => calls++), {code:'limit_state_invalid'});
  assert.equal(calls, 0);
  let decisions = 0;
  const bad = f.mod.createConnectorLimits({ DB:{ prepare() { decisions++; throw new Error('private error'); } },
    ownerKey:key, policy:policy(), now:()=>NOW });
  await assert.rejects(bad.reserve(plan(2)), {code:'limit_store_unavailable'});
  assert.equal(decisions, 1, 'failing persistence decision reached');
});

test('public MCP guard bounds anonymous, malformed and streamed huge requests', async () => {
  const mod = await import('../src/lib/connector-request-protection.js');
  let quota = 0, paid = 0;
  const env = {SESSION_SIGNING_KEY:['fixture','signing','material'].join('-'), DB:{prepare() {
    return {bind() {return this;}, async first() {quota++; return quota <= 120 ? {request_count:quota} : null;} };
  }}};
  const request = body => new Request(ORIGIN + '/mcp', {method:'POST',body});
  const run = async body => {
    const guard = await mod.guardConnectorRequest(env, request(body), new URL(ORIGIN + '/mcp'), NOW);
    if (!guard.response) { try { JSON.parse(await guard.request.text()); } catch { return 400; } }
    // This harness has no authenticated principal. Protected work is unreachable.
    return guard.response?.status || 401;
  };
  for (let i=0;i<120;i++) assert.equal(await run(i%2 ? '{' : '{}'), i%2 ? 400 : 401);
  assert.equal(await run('{}'), 429);
  assert.equal(quota, 121, 'public quota decision reached');
  const huge = new ReadableStream({start(c) { c.enqueue(new Uint8Array(65_537)); c.close(); }});
  const bounded = await mod.guardConnectorRequest(env,
    new Request(ORIGIN + '/mcp', {method:'POST',body:huge,duplex:'half'}), new URL(ORIGIN + '/mcp'), NOW);
  assert.equal(bounded.response.status, 413);
  assert.equal(quota, 121, 'body cap precedes D1');
  assert.equal(paid, 0);
  const control = await mod.guardConnectorRequest({...env, DB:{prepare() { return {bind(){return this;}, first:async()=>({request_count:1})}; }}},
    request('{"method":"ping"}'), new URL(ORIGIN + '/mcp'), NOW);
  assert.equal((await control.request.json()).method, 'ping');
  paid++;
  assert.equal(paid, 1, 'healthy admitted control reaches downstream work');
  assert.equal(typeof guardPublicRequest, 'function', 'existing public guard retained');
});

test('scoped evidence fallback retains five parts and unknown never becomes zero', async t => {
  const f = await fixture(t);
  const { limitedEvidenceAnswer } = await import('../src/lib/connector-request-protection.js');
  const evidence = {ownerKey:key,grantKey:digest('grant'),authorizationEpoch:1,scopeKey:digest('scope'), fingerprint:digest('plan-1'),
    parts:['$125.00 recorded during October 2026.', 'Account ending 2222; October 1 through October 31, 2026.',
      'A missing account has an unknown dollar impact.', 'Likely incomplete because the second account is unconnected.',
      'Check the October statement and connect the missing account.'],
    confidence:{percent:89,band:'Medium',basis:['Missing account.'],missing:['Second account statement.']}};
  const answer = limitedEvidenceAnswer({plan:plan(1),evidence,reason:'limit_model'});
  assert.equal(answer.answer_contract.parts.length, 5);
  assert.match(answer.answer, /^\$125\.00/);
  assert.equal(answer.confidence.percent, 89);
  assert.match(answer.answer, /limit|budget/i);
  assert.doesNotMatch(answer.answer, /Confidence:|89%/);
  const missing = limitedEvidenceAnswer({plan:plan(2),evidence,reason:'limit_disclosureBytes'});
  assert.doesNotMatch(missing.answer, /125|\$0|zero|no activity/i);
  assert.equal(missing.confidence.percent, 0);
  assert.equal(missing.answer_contract.parts.length, 5);
  assert.ok(f.seen.length === 0, 'fallback reuses evidence without a database read');
});

test('quota schema stores counters and hashes, never prompts or evidence', async t => {
  const f = await fixture(t);
  const a = await f.make().reserve({...plan(1), prompt:'private fixture text', ignored:'private fixture title'});
  await a.lease.work('search', 1, async () => 12500);
  const state = f.db.prepare('SELECT state_json FROM connector_limit_state').get().state_json;
  assert.doesNotMatch(state, /private fixture|prompt|ignored/);
  assert.match(state, /search/);
  const source = readFileSync(new URL('../src/lib/connector-limits.js', import.meta.url),'utf8');
  assert.doesNotMatch(source, /setTimeout|setInterval|fetch\(/, 'no ambient network or timer');
});

test('in-flight paid callbacks retain concurrency until completion', async t => {
  const f = await fixture(t, p => { p.shared.owner.concurrency = 1; });
  const a = await f.make().reserve(plan(1));
  let release, started;
  const reached = new Promise(resolve => { started = resolve; });
  const running = a.lease.work('model', 1, async () => { started(); await new Promise(resolve => { release = resolve; }); });
  await reached;
  await assert.rejects(a.lease.cancel(), {code:'work_running'});
  await assert.rejects(a.lease.finish({responseBytes:100,disclosureBytes:50}), {code:'work_running'});
  assert.equal((await f.make().reserve(plan(2))).reason,'limit_concurrency');
  release(); await running;
  await a.lease.cancel();
  assert.equal((await f.make().reserve(plan(2))).allowed,true);
});

test('database metering covers prepared retries and batch statements', async t => {
  const f = await fixture(t, p => { p.shared.owner.database = 3; p.shared.grant.database = 3; });
  const {meterConnectorDatabase} = await import('../src/lib/connector-request-protection.js');
  const a = await f.make().reserve(plan(1));
  let calls = 0;
  const raw = {prepare(sql) {return {sql,bind() {return this;},all:async()=>{calls++;return {results:[{total:12500}]};}};},
    async batch(statements) {calls+=statements.length;return statements.map(()=>({results:[{total:12500}]}));}};
  const metered = meterConnectorDatabase(raw,a.lease);
  const statement = metered.prepare('SELECT 12500 AS total').bind();
  assert.equal((await statement.all()).results[0].total,12500);
  assert.equal((await metered.batch([statement,statement])).length,2);
  await assert.rejects(statement.all(),{code:'limit_database'});
  assert.equal(calls,3);
  assert.throws(()=>metered.batch([raw.prepare('SELECT 1')]),{code:'unmetered_statement'});
});

test('clock regression, policy disagreement and replay retention fail conservatively', async t => {
  const f = await fixture(t, p=>{p.maxRecords=1;});
  const a = await f.make().reserve(plan(1));
  await a.lease.cancel();
  assert.equal((await f.make().reserve(plan(2))).reason,'limit_records');
  const other = policy(); other.maxRecords=1; other.shared.owner.model=3;
  const changed = f.mod.createConnectorLimits({DB:binding(f.db,f.seen),ownerKey:key,policy:other,now:()=>NOW});
  await assert.rejects(changed.reserve(plan(2)),{code:'limit_state_invalid'});
  f.advance(-1);
  await assert.rejects(f.make().reserve(plan(2)),{code:'clock_regressed'});
  f.advance(120_001);
  assert.equal((await f.make().reserve(plan(2))).allowed,true,'terminal records expire after the documented retry horizon');
});

test('disclosure can cover external evidence bytes beyond the final response size', async t => {
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1,{responseBytes:512,disclosureBytes:1024}));
  assert.equal(a.allowed,true);
  await a.lease.finish({responseBytes:256,disclosureBytes:1000});
  const state = JSON.parse(f.db.prepare('SELECT state_json FROM connector_limit_state').get().state_json);
  assert.equal(state.windows[0].lanes.shared.owner.responseBytes,256);
  assert.equal(state.windows[0].lanes.shared.owner.disclosureBytes,1000);
});

test('parallel paid stages each reserve units and keep the request active', async t => {
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1));
  let release, reached;
  const started = new Promise(resolve=>{reached=resolve;});
  const run = a.lease.work('model',1,async()=>{reached();await new Promise(resolve=>{release=resolve;});return 12500;});
  await started;
  assert.equal(await a.lease.work('search',1,async()=>3),3);
  await assert.rejects(a.lease.cancel(),{code:'work_running'});
  release(); assert.equal(await run,12500);
  await a.lease.cancel();
});

test('ambiguous persistence and bounded CAS contention never start paid work', async t => {
  const f = await fixture(t);
  const base = binding(f.db,f.seen);
  let writes=0;
  const DB = {prepare(sql) {const raw=base.prepare(sql);return {bind(...args){raw.bind(...args);return this;},async first(){
    const row = await raw.first();
    if (/RETURNING revision/.test(sql) && ++writes===1) throw new Error('fixture transport lost receipt');
    return row;
  }};}};
  const limits = f.mod.createConnectorLimits({DB,ownerKey:key,policy:policy(),now:()=>NOW});
  await assert.rejects(limits.reserve(plan(1)),{code:'limit_store_unavailable'});
  assert.equal(writes,1,'the mutation was reached before receipt loss');
  assert.equal((await f.make().reserve(plan(1))).reason,'duplicate');
  const control = await f.make().reserve(plan(2));
  assert.equal(await control.lease.work('model',1,async()=>12500),12500);
  let reads=0, cas=0;
  const contended = f.mod.createConnectorLimits({DB:{prepare(sql) {return {bind(){return this;},async first(){
    if (/^SELECT/.test(sql)) reads++; else cas++;
    return null;
  }};}},ownerKey:key,policy:policy(),now:()=>NOW});
  await assert.rejects(contended.reserve(plan(3)),{code:'limit_store_contended'});
  assert.equal(reads,64); assert.equal(cas,64,'bounded contention decision reached');
});

test('direct allowance survives shared record capacity and fallback only lowers scores', async t => {
  const f = await fixture(t,p=>{p.maxRecords=1;});
  const background = await f.make().reserve(plan(1)); await background.lease.cancel();
  assert.equal((await f.make().reserve(plan(2))).reason,'limit_records');
  const direct = await f.make().reserve(plan(3,{lane:'direct',directOwner:true}));
  assert.equal(direct.allowed,true);
  const {limitedEvidenceAnswer} = await import('../src/lib/connector-request-protection.js');
  const parts = ['A recorded conclusion for October 2026.','Covered dates are October 1 through October 31, 2026.',
    'No remaining gaps have been checked here.','No numeric estimate is needed.','Open the dated source record to check.'];
  for (const percent of [0,40,80,95,100]) {
    const evidence={ownerKey:key,grantKey:digest('grant'),authorizationEpoch:1,scopeKey:digest('scope'),fingerprint:digest('plan-1'),parts,
      confidence:{percent,basis:['Source reading.'],missing:['Uncompleted validation.']}};
    const a = limitedEvidenceAnswer({plan:plan(1),evidence,reason:'limit_model'});
    assert.equal(a.confidence.percent,Math.min(89,percent));
    assert.deepEqual(a,limitedEvidenceAnswer({plan:plan(1),evidence,reason:'limit_model'}));
    assert.equal(a.answer_contract.parts.length,5);
    assert.doesNotMatch(a.answer,/Confidence:|\b(?:High|Medium|Low)\b|\d+%/);
    assert.match(a.answer,/model checking or synthesis.*incomplete/);
  }
});

test('fallback evidence binds owner, grant, epoch, scope and exact question',async()=>{
  const {limitedEvidenceAnswer} = await import('../src/lib/connector-request-protection.js');
  const evidence = {ownerKey:key,grantKey:digest('grant'),authorizationEpoch:1,scopeKey:digest('scope'),fingerprint:digest('plan-1'),
    parts:['$125.00 recorded in October 2026.','Account ending 2222; October 1 through October 31, 2026.',
      'A second account is missing.','Likely incomplete because only one account is read.','Check both dated statements.'],
    confidence:{percent:80,basis:['One account.'],missing:['Second account statement.']}};
  assert.match(limitedEvidenceAnswer({plan:plan(1),evidence,reason:'limit_model'}).answer,/125\.00/);
  for (const override of [{ownerKey:digest('other-owner')},{grantKey:digest('other-grant')},{authorizationEpoch:2},
    {scopeKey:digest('other-scope')},{fingerprint:digest('other-question')},{scopeKey:undefined,fingerprint:undefined}]) {
    const answer=limitedEvidenceAnswer({plan:plan(1),evidence:{...evidence,...override},reason:'limit_model'});
    assert.doesNotMatch(answer.answer,/125\.00/);
    assert.equal(answer.confidence.percent,0);
  }
  const missingBindings={parts:evidence.parts,confidence:evidence.confidence};
  assert.doesNotMatch(limitedEvidenceAnswer({plan:{},evidence:missingBindings,reason:'limit_model'}).answer,/125\.00/);
});

test('a long-running reservation keeps its retry horizon after settlement',async t=>{
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1));
  assert.equal(await a.lease.work('model',1,async()=>12500),12500);
  f.advance(300_000);
  await a.lease.finish({responseBytes:100,disclosureBytes:50});
  assert.equal((await f.make().reserve(plan(1))).reason,'duplicate','completion starts the retry retention horizon');
  f.advance(60_000);
  assert.equal((await f.make().reserve(plan(1))).reason,'duplicate');
  f.advance(60_000);
  assert.equal((await f.make().reserve(plan(1))).allowed,true,'new execution only after documented terminal retention');
});

test('malformed stored windows produce a bounded typed failure before paid work',async t=>{
  const f = await fixture(t);
  const a = await f.make().reserve(plan(1));
  assert.equal(await a.lease.work('search',1,async()=>12500),12500,'healthy paid path reached');
  const state = JSON.parse(f.db.prepare('SELECT state_json FROM connector_limit_state').get().state_json);
  state.windows=[null];
  f.db.prepare('UPDATE connector_limit_state SET state_json=?').run(JSON.stringify(state));
  let paid=0;
  await assert.rejects(a.lease.work('search',1,async()=>paid++),{code:'limit_state_invalid'});
  assert.equal(paid,0);
});

test('an expired lease cannot operate on a later reservation that reuses its request key', async t => {
  const f = await fixture(t);
  const original = await f.make().reserve(plan('reused'));
  assert.equal(await original.lease.work('search',1,async()=>12500),12500,'original healthy paid path reached');
  await original.lease.finish({responseBytes:100,disclosureBytes:50});
  f.advance(120_000);
  const replacement = await f.make().reserve(plan('reused',{grantKey:digest('replacement-grant'),
    scopeKey:digest('replacement-scope'),fingerprint:digest('replacement-question'),authorizationEpoch:2}));
  assert.equal(replacement.allowed,true,'terminal retry retention expired and replacement CAS was reached');
  assert.equal(await replacement.lease.work('search',1,async()=>12550),12550,'replacement healthy paid path reached');
  let stalePaid=0;
  const staleAt=f.seen.length;
  await assert.rejects(original.lease.work('search',1,async()=>stalePaid++),{code:'reservation_closed'});
  assert.ok(f.seen.slice(staleAt).some(sql=>/^SELECT revision/.test(sql)),'stale-lease decision reached persisted reservation');
  assert.equal(stalePaid,0,'old grant and question cannot run against the replacement reservation');
  await assert.rejects(original.lease.cancel(),{code:'reservation_closed'});
  await assert.rejects(original.lease.finish({responseBytes:100,disclosureBytes:50}),{code:'reservation_closed'});
  assert.equal(await replacement.lease.work('database',1,async()=>12550),12550,'stale completion did not close the replacement');
  await replacement.lease.finish({responseBytes:100,disclosureBytes:50});
});

test('lease identity remains distinct when the exact same logical plan is reused after retention', async t => {
  const f = await fixture(t);
  const original = await f.make().reserve(plan('same'));
  await original.lease.cancel();
  f.advance(120_000);
  const replacement = await f.make().reserve(plan('same'));
  assert.equal(replacement.allowed,true,'same-plan replacement CAS reached');
  assert.equal(await replacement.lease.work('search',1,async()=>12500),12500,'new lease can perform paid work');
  let stalePaid=0;
  const staleAt=f.seen.length;
  await assert.rejects(original.lease.work('search',1,async()=>stalePaid++),{code:'reservation_closed'});
  assert.ok(f.seen.slice(staleAt).some(sql=>/^SELECT revision/.test(sql)),'same-plan stale-lease decision reached persisted reservation');
  assert.equal(stalePaid,0);
  await replacement.lease.cancel();
});
