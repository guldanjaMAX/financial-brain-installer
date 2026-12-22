import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import * as brain from '../brain.mjs';
import { installerDigest } from '../operations/installer-session.mjs';
import { setupTimingStep, withSetupTimings } from '../operations/setup-timings.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const active = { version, ok:true, status:'ok', accepting_documents:true,
  vector_drain_mode:'active', vector_writer_protocol:'lease-v1' };
const pending = (count, reason) => {
  const oldest_queued_at = count ? Date.now() - 1000 : null;
  const counts = { pending:count, submitted:count, oldest_queued_at };
  return { version, backend:'d1', rows:[], vector_drain_mode:'active',
    vector_backlog:{ ...counts, upserts:count, deletes:0 },
    vector_readiness:{ ...counts, ready:!reason, reason, expected_vectors:reason ? 1 : 0, actual_vectors:0 } };
};
const ready = pending(0, null);
const response = value => typeof value === 'number' ? new Response('', { status:value }) :
  typeof value === 'string' ? new Response(value) : Response.json(value);

function fixture(t, { health = [], documents = [], key = 'fixture', onRequest } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-readiness-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const path = join(dir, 'manifest.json');
  writeFileSync(path, JSON.stringify({ brain:{ domain:'test.invalid' } }));
  const lines = () => readFileSync(join(dir, 'SETUP-TIMINGS.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const waits = [], calls = [], now = () => elapsed;
  let elapsed = 0, tries = 0;
  const sleep = async ms => { waits.push(ms); elapsed += ms; };
  const check = (target, options) => {
    tries++;
    assert.equal(target, path);
    assert.equal(options.expectVersion, version);
    assert.equal(options.expectDrainMode, 'active');
    assert.equal(options.durableAdminKeyOnly, true);
    return brain.cmdHealth(target, { ...options, healthOutput() {},
      resolveKey(_, { ignoreEnvironment }) { assert.equal(ignoreEnvironment, true); return key; },
      request:async (url, init, { timeoutMs }) => {
        const route = new URL(url).pathname;
        calls.push(route);
        const list = route === '/health' ? health : documents;
        const value = list.length ? list.shift() : route === '/health' ? active : ready;
        await onRequest?.({ timeoutMs, sleep, now });
        if (value instanceof Error) throw value;
        return response(value);
      },
    });
  };
  const run = () => withSetupTimings(dir, () => brain.checkSetupReadiness
    ? brain.checkSetupReadiness(path, check, 'active', { now, sleep })
    : setupTimingStep('readiness', 1, () => check(path, { wait:sleep, durableAdminKeyOnly:true, expectVersion:version, expectDrainMode:'active' })),
    { now, monotonic:now, emit() {} });
  return { run, waits, calls, lines, now, tries:() => tries };
}

test('the final check reads fresh pairs on the 3, 6, 10, 15 second schedule and records only fixed reasons', async t => {
  const f = fixture(t, { documents:[503, 429, 502, pending(1, 'accepted_mutation_processing'), pending(0, 'accepted_mutation_processing')] });
  await f.run();
  assert.deepEqual(f.waits, [3000, 6000, 10000, 15000, 15000]);
  assert.deepEqual(f.calls, Array(6).fill(['/health','/api/admin/brain/documents']).flat());
  assert.deepEqual(f.lines().map(row => row.retry ?? row.status),
    ['documents-503','documents-429','documents-5xx','vector-pending','vector-visibility','done']);
  assert.ok(f.lines().every((row,i) => row.step === 'readiness' && row.items === 1 && row.span === i+1 &&
    row.status === (i === 5 ? 'done' : 'failed') && !JSON.stringify(row).includes('test.invalid')));
});

test('temporary transport, public status, storage and incomplete health retry with distinct codes', async t => {
  const unavailable = { status:'storage-unavailable', ok:false };
  const f = fixture(t, { health:[
    Object.assign(new Error('private'), { code:'ECONNRESET' }), new DOMException('', 'TimeoutError'),
    429, 504, unavailable, unavailable, { ...active, accepting_documents:undefined },
  ] });
  await f.run();
  assert.deepEqual(f.lines().map(row => row.retry ?? row.status),
    ['network','timeout','health-429','health-5xx','storage-unavailable','health-incomplete','done']);
  assert.ok(!JSON.stringify(f.lines()).includes('private'));
});

test('the authenticated receipt must catch up to a new public version and mode', async t => {
  const f = fixture(t, { documents:[{ ...ready, version:'older' }, { ...ready, vector_drain_mode:'paused-for-upgrade' }] });
  await f.run();
  assert.deepEqual(f.waits, [3000,6000]);
  assert.equal(f.calls.length, 6);
  assert.deepEqual(f.lines().map(row => row.retry ?? row.status), ['documents-generation','documents-generation','done']);
});

test('three consecutive non-JSON replies stop while an intervening valid failure resets the count', async t => {
  for (const where of ['documents','health']) {
    const f = fixture(t, { [where]:['<html>', '<html>', 503, '<html>', '<html>', '<html>'] });
    await assert.rejects(f.run(), error => error.retry === 'invalid-json');
    assert.equal(f.tries(), 6);
    assert.equal(f.lines().length, 6);
    assert.equal(f.lines().at(-1).retry, 'invalid-json');
  }
});

test('requests and all internal waits spend the same 90 seconds', async t => {
  const f = fixture(t, { documents:Array(12).fill(503) });
  await assert.rejects(f.run(), /couldn't check its documents/);
  assert.deepEqual(f.waits, [3000,6000,10000,15000,15000,15000,15000]);
  assert.equal(f.tries(), 8);
  assert.equal(f.now(), 79000);
  const g = fixture(t, { documents:[503], onRequest:async ({ timeoutMs, sleep, now }) => {
    assert.ok(timeoutMs <= 90000 - now());
    await sleep(timeoutMs);
  } });
  await assert.rejects(g.run(), error => error.retry === 'timeout');
  assert.equal(g.now(), 90000);
  assert.equal(g.lines().at(-1).status, 'failed');
});

test('permanent failures keep their own messages and propagation waits, without restarting Setup', async t => {
  for (const [options, message, waits] of [
    [{ key:null }, /no admin key/, 0],
    [{ documents:Array(15).fill(401) }, /didn't accept this computer's key after 15 tries/, 14],
    [{ health:Array(6).fill({ ...active, version:'older' }) }, /the deploy is not live/, 5],
    [{ documents:[{ ...ready, backend:'supabase' }] }, /different storage backend/, 0],
    [{ documents:[403] }, /documents endpoint 403/, 0],
    [{ health:[Object.assign(new Error('account'), { code:'ACCOUNT_MISMATCH' })] }, /^Error: account$/, 0],
    [{ health:[new Error('storage-unavailable 503 timeout')] }, /storage-unavailable/, 0],
  ]) {
    const f = fixture(t, options);
    await assert.rejects(f.run(), message);
    assert.equal(f.tries(), 1);
    assert.equal(f.waits.length, waits);
    assert.deepEqual(f.lines().map(row => row.status), ['failed']);
  }
});

function creation(t, replies, { key = true, changeRecord = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'creation-status-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const manifest = join(dir, 'manifest.json'), sidecar = join(dir, 'CREATE-STARTED.json');
  const accountId = 'a'.repeat(32);
  writeFileSync(manifest, JSON.stringify({
    client:{ slug:'synthetic', display_name:'Synthetic' },
    brain:{ domain:'synthetic.example.invalid', worker_name:'synthetic-brain' },
    infrastructure:{ cloudflare:{ account_id:accountId, storage:'d1', d1_database_name:'synthetic-brain',
      d1_database_id:'test-database', vectorize_index:'synthetic-brain' } }, safety:{ ocr:{ enabled:false } },
  }));
  if (key) writeFileSync(join(dir, '.brain-admin-key'), randomBytes(32).toString('hex'), { mode:0o600 });
  const choices = { schema:2, revision:1, displayName:'Synthetic', slug:'synthetic', ocr:false };
  const meta = { schema:2, build:'offline', revision:1, choices, folderIdentity:null };
  const choicesDigest = installerDigest(meta);
  writeFileSync(sidecar, JSON.stringify({ ...meta, choicesDigest, identity:{ accountId, manifestIdentity:null },
    arguments:['setup', manifest, '--cloudflare-callback', '--cloudflare-account', 'create'] }));
  let time = 0;
  const waits = [], calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const target = new URL(url);
    assert.equal(target.hostname, 'synthetic.example.invalid');
    calls.push(target.pathname);
    if (changeRecord) writeFileSync(sidecar, '{}');
    return response(replies.shift() ?? (target.pathname === '/health' ? { ...active, brain:'synthetic' } : ready));
  });
  const run = () => brain.inspectNumberedCreationStatus(manifest, { accountId, choicesDigest },
    { production:{ setupReadiness:{ now:() => time, sleep:async ms => { waits.push(ms); time += ms; } } } });
  return { run, waits, calls, lines:() => readFileSync(join(dir, 'SETUP-TIMINGS.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

test('creation status rechecks storage then 503 before proving the exact saved install', async t => {
  const f = creation(t, [{ ok:false, status:'storage-unavailable' }, 503]);
  assert.equal((await f.run()).status, 'verified');
  assert.deepEqual(f.waits, [2000,4000]);
  assert.deepEqual(f.calls, ['/health','/health','/health','/api/admin/brain/documents']);
  assert.deepEqual(f.lines().map(row => [row.step, row.retry ?? row.status]), [
    ['creation-status','storage-unavailable'], ['creation-status','health-5xx'], ['creation-status','done'],
  ]);
});

test('creation retries 404 and a paused generation only on the bounded creation schedule', async t => {
  const f = creation(t, [404, { ...active, ok:false, status:'paused-for-upgrade', vector_drain_mode:'paused-for-upgrade', accepting_documents:false, brain:'synthetic' }, ...Array(8).fill(503)]);
  assert.equal((await f.run()).status, 'pending');
  assert.deepEqual(f.waits, [2000,4000,6000,10000,15000,20000,30000]);
  assert.equal(f.lines()[1].retry, 'health-generation');
  assert.equal(f.lines().at(-1).retry, 'health-5xx');
});

for (const [reason, replies, options] of [
  ['wrong Brain', [{ ...active, brain:'different' }], {}],
  ['missing key', [], { key:false }],
  ['record change', [503], { changeRecord:true }],
]) test('creation stops immediately on ' + reason, async t => {
  const f = creation(t, replies, options);
  assert.equal((await f.run()).status, 'pending');
  assert.deepEqual(f.waits, []);
  assert.ok(f.calls.length <= 1);
});

test('resumed creation accepts the verified installation across package versions',async t=>{
  const f=creation(t,[{...active,version:'other',brain:'synthetic'},{...ready,version:'other'}]);
  const result=await f.run();
  assert.ok(f.calls.includes('/health'));
  assert.equal(result.status,'verified');
  assert.deepEqual(f.waits,[]);
});
