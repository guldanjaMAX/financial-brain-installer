import assert from 'node:assert/strict';
import test from 'node:test';
import { Acceptance } from '../acceptance.mjs';
import { withCheckPolicy, checkDecision } from '../operations/check-policy.mjs';
import { runCanary, releaseCanaryGate, readOnlyCanaryFetch, canaryBuildId } from '../operations/real-brain-canary.mjs';
import { inventory, VERSION, KEY } from './fixtures/update-acceptance-1202.mjs';

const build = 'a'.repeat(64), brain = 'b'.repeat(64), second = 'c'.repeat(64);
const now = () => Date.parse('2026-12-05T12:00:00Z');
const rule = { id: 'fixture.new-rule', run: async () => ({ status: 'fail', reason_code: 'CHECK_FAILED' }) };
const target = { founder: brain, second };
function cleanReceipt(id) { return { schema_version: 1, mode: 'observe', build_id: build, brain_id: id,
  observed_at: new Date(now()).toISOString(), origin: 'live', results: [{ id: rule.id, status: 'pass', reason_code: 'CHECK_OK' }] }; }

test('new acceptance checks are observed on the real decision path without blocking', async () => {
  const suite = new Acceptance({ base: 'https://brain.example.invalid', adminKey: KEY, manifest: {} });
  const out = await withCheckPolicy({}, async () => {
    suite.record(2, 'brand new regression rule', 'fail', 'fixture only');
    return suite.summary();
  });
  assert.equal(out.results.length, 1, 'the new rule ran');
  assert.equal(out.results[0].observed_status, 'fail');
  assert.equal(out.results[0].status, 'warn');
  assert.equal(out.passed, true);
});

test('a pre-existing access safety failure remains blocking', async () => {
  let reached = 0;
  const result = await withCheckPolicy({}, async () => {
    reached++;
    return checkDecision('acceptance', 'wrong key is refused', 'fail');
  });
  assert.equal(reached, 1);
  assert.equal(result.status, 'fail');
});

test('observe collects all rules, contains failures, and never leaks raw errors', async () => {
  let calls = 0;
  const receipt = await runCanary({ buildId: build, brainId: brain, now, origin: 'synthetic', rules: [rule,
    { id: 'fixture.throw', run: () => { calls++; throw new Error('private fixture content'); } },
    { id: 'fixture.last', run: () => { calls++; return { status: 'pass', reason_code: 'CHECK_OK' }; } }] });
  assert.equal(calls, 2);
  assert.equal(receipt.results.length, 3);
  assert.deepEqual(receipt.results.map(x => x.status), ['fail', 'not_checked', 'pass']);
  assert.equal(receipt.clean, false);
  assert.ok(!JSON.stringify(receipt).includes('private fixture'));
});

test('transport guard reaches the boundary and blocks mutation and redirects', async () => {
  const calls = [];
  const request = readOnlyCanaryFetch('https://brain.example.invalid', async (url, init) => {
    calls.push({ url, init }); return Response.json({});
  });
  await request('https://brain.example.invalid/api/admin/brain/documents');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'error');
  await assert.rejects(request('https://brain.example.invalid/api/admin/brain/ingest', { method: 'POST' }), /CANARY_WRITE_FORBIDDEN/);
  await assert.rejects(request('https://other.example.invalid/health'), /CANARY_WRITE_FORBIDDEN/);
  assert.equal(calls.length, 1, 'both rejected calls reached guard but not transport');
});

test('owner release needs both distinct pinned real Brains on the same build and complete results', () => {
  const policy = { checks: [{ id: rule.id, mode: 'enforce' }] };
  const assess = receipts => releaseCanaryGate({ buildId: build, policy, targets: target, receipts, now });
  assert.equal(assess([]).passed, false);
  assert.equal(assess([cleanReceipt(brain)]).passed, false);
  assert.equal(assess([cleanReceipt(brain), cleanReceipt(second)]).passed, true);
  for (const edit of [r => r.build_id = 'd'.repeat(64), r => r.origin = 'synthetic',
    r => r.results = [], r => r.results[0].status = 'not_checked', r => r.results.push({...r.results[0]}),
    r => r.observed_at = '2027-01-01T00:00:00Z']) {
    const a = cleanReceipt(brain), b = cleanReceipt(second); edit(b);
    assert.equal(assess([a,b]).passed, false);
  }
  assert.equal(releaseCanaryGate({ buildId: build, policy, targets: { founder: brain, second: brain },
    receipts: [cleanReceipt(brain)], now }).passed, false);
});

test('exact build hashes are stable and bind changed check implementation', () => {
  const a = canaryBuildId([{ path:'acceptance.mjs', bytes: Buffer.from('one') }]);
  assert.equal(a, canaryBuildId([{ path:'acceptance.mjs', bytes: Buffer.from('one') }]));
  assert.notEqual(a, canaryBuildId([{ path:'acceptance.mjs', bytes: Buffer.from('two') }]));
});

test('production-shaped partial inventories are observations rather than invented clean evidence', async () => {
  const partial = inventory({ ready: false });
  assert.equal(partial.vector_readiness.actual_vectors, 1903169);
  const suite = new Acceptance({ base:'https://brain.example.invalid',adminKey:KEY,expectVersion:VERSION,manifest:{},
    fetchImpl:async url => Response.json(new URL(url).pathname.endsWith('documents') ? partial : {sources:[]}) });
  await suite.tierData();
  assert.ok(suite.results.length > 0, 'actual data-tier predicates ran');
  assert.ok(suite.results.some(row => row.status === 'fail'));
});

test('real CLI is read-only, produces only receipt JSON, and exposes untested finish rules', async () => {
  const { spawnSync }=await import('node:child_process');
  const { mkdtempSync,writeFileSync,readFileSync,rmSync,statSync }=await import('node:fs');
  const { fileURLToPath, pathToFileURL }=await import('node:url');
  const { join }=await import('node:path');
  const { cliTestEnvironment }=await import('./helpers/cli-test-environment.mjs');
  const root=mkdtempSync(fileURLToPath(new URL('../.canary-test-',import.meta.url)));
  try {
    const manifest=join(root,'fixture.manifest.json'), calls=join(root,'calls.jsonl'), output=join(root,'receipt.json');
    writeFileSync(manifest,JSON.stringify({client:{slug:'fixture',display_name:'Synthetic owner'},brain:{domain:'brain.example.invalid',version:VERSION},
      infrastructure:{cloudflare:{storage:'d1'}}}));
    writeFileSync(join(root,'.brain-admin-key'),KEY,{mode:0o600});
    const result=spawnSync(process.execPath,['--import',pathToFileURL(join(import.meta.dirname,'fixtures','cli-side-effect-tripwire.mjs')).href,
      '--import',pathToFileURL(join(import.meta.dirname,'fixtures','canary-fetch-preload.mjs')).href,
      fileURLToPath(new URL('../brain.mjs',import.meta.url)),'canary',manifest,'--json','--receipt',output],
      {encoding:'utf8',timeout:20_000,env:cliTestEnvironment(root,{CANARY_TEST_CALLS:calls}),cwd:root});
    assert.equal(result.status,0,result.stderr+result.stdout);
    const receipt=JSON.parse(result.stdout);
    assert.deepEqual(receipt,JSON.parse(readFileSync(output,'utf8')));
    if (process.platform !== 'win32') assert.equal(statSync(output).mode&0o077,0);
    assert.equal(receipt.mode,'observe');
    assert.equal(receipt.clean,false);
    assert.ok(receipt.results.some(row=>row.id==='suite.finish'&&row.status==='not_checked'));
    const seen=readFileSync(calls,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert.ok(seen.length>=5,'the real CLI reached the read transport and predicates');
    assert.ok(seen.some(row=>row.path==='/api/admin/brain/documents'));
    assert.ok(!seen.some(row=>row.path.endsWith('/ingest')),'the canary never attempted credential-test ingestion');
    assert.doesNotMatch(result.stdout,/Synthetic owner|fixture-source|fixture-key|confidence/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('CLI parser rejects a bad target before reading credentials', async () => {
  const { runCanaryCli }=await import('../operations/canary-cli.mjs');
  let reads=0;
  await assert.rejects(runCanaryCli(['fixture.json','--enforce'],{resolveKey:()=>{reads++;}}),/CANARY_ARGUMENTS_INVALID/);
  await assert.rejects(runCanaryCli(['fixture.json'],{loadManifest:()=>({m:{brain:{}}}),resolveKey:()=>{reads++;}}),/CANARY_TARGET_INVALID/);
  assert.equal(reads,0);
});

test('unchanged production-shaped partial run evidence does not need a complete history', async () => {
  const {sourceSelfcheckRows,captureUpdateSelfcheck,compareUpdateSelfcheck}=await import('../operations/update-selfcheck.mjs');
  const history=Array.from({length:105},(_,index)=>({outcome:'partial',started_at:new Date(now()-index*86400_000).toISOString()}));
  assert.equal(history.filter(row=>row.outcome==='completed').length,0);
  const sources=sourceSelfcheckRows({sources:[{name:'fixture-source',kind:'google_drive',source_id:'fixture-id',registered:true,
    receipt:{registered_at:'2026-11-01T12:00:00Z',latest_run:history[0]}}]},()=>null);
  const readers={sources:async()=>sources,bank:async()=>[],secrets:async()=>['ADMIN_KEY'],
    daily:async()=>({present:true,enabled:true,schedule:['09:00',1,true]}),claude:async()=>({present:true,points_here:true})};
  const before=await captureUpdateSelfcheck(readers),after=await captureUpdateSelfcheck(readers);
  const result=compareUpdateSelfcheck(before,after);
  assert.equal(result.checks.length,5,'all finish decision points were reached');
  assert.equal(result.status,'passed');
  after.daily.value.enabled=false;
  assert.equal(compareUpdateSelfcheck(before,after).status,'changed','a real lost schedule still blocks');
});

test('admitted new rules can enforce while an observing sibling remains nonblocking', async () => {
  const {checkId}=await import('../operations/check-policy.mjs');
  const id=checkId('acceptance','new admitted rule');
  let calls=0;
  await withCheckPolicy({enforced:new Set([id])},()=>{
    calls++;
    assert.equal(checkDecision('acceptance','new admitted rule','fail').status,'fail');
    assert.equal(checkDecision('acceptance','new sibling rule','fail').status,'warn');
  });
  assert.equal(calls,1);
});

test('release workflow invokes the offline gate before its first release write', async () => {
  const {readFileSync}=await import('node:fs');
  const workflow=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const gate=workflow.indexOf('run: node scripts/check-real-brain-canary.mjs');
  assert.ok(gate>0);
  assert.ok(gate<workflow.indexOf('gh release create'));
  const {runReleaseCanaryGate}=await import('../scripts/check-real-brain-canary.mjs');
  const output=[];
  assert.equal(runReleaseCanaryGate({environment:{},write:x=>output.push(x)}),1);
  assert.deepEqual(output,['CANARY_TARGETS_REQUIRED']);
});
