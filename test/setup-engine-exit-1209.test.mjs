import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {creationFixture} from './helpers/setup-creation-fixture.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'setup-engexit-'));
after(() => rmSync(scratch, {recursive: true, force: true}));
let counter = 0;
function fixture() {
  const manifest = join(scratch, `manifest-${counter}.json`), provider = join(scratch, `provider-${counter++}.json`);
  writeFileSync(manifest, JSON.stringify({client: {slug: 'synthetic', display_name: 'Synthetic'},
    brain: {worker_name: 'synthetic-brain', domain: 'synthetic.example.invalid'},
    infrastructure: {cloudflare: {account_id: 'a'.repeat(32), d1_database_name: 'synthetic-brain', storage: 'd1'}}}));
  writeFileSync(provider, JSON.stringify({created: [], metadata: []}));
  return {manifest, provider};
}

for (const fault of ['429', '503', 'timeout', 'create-429']) test(`${fault} retries the reached Cloudflare decision with backoff`, async () => {
  const f = fixture(), result = await creationFixture(f.manifest, f.provider, {fault});
  assert.deepEqual(result.state.created, ['d1', 'vectorize', 'worker']);
  assert.equal(result.waits.length, 1); assert.ok(result.waits[0] > 0);
  assert.ok(result.frames.some(line => line.includes(fault === 'timeout' ? 'timeout' : '429') || line.includes('503')));
  assert.equal(result.calls.filter(c => c.method === 'DELETE').length, 0);
});

test('permanent 403 reaches the API once, stops calmly and carries redacted response facts', async () => {
  const f = fixture();
  await assert.rejects(creationFixture(f.manifest, f.provider, {fault: '403'}), error => {
    assert.equal(error.fixture.calls.filter(c => c.path.endsWith('/d1/database')).length, 1, 'denial decision reached');
    assert.deepEqual(error.fixture.state.created, []); assert.deepEqual(error.fixture.waits, []);
    assert.equal(error.message, 'Cloudflare could not finish creating your Brain. Your saved progress is kept; choose Try again.');
    assert.ok(error.fixture.frames.some(line => /d1 readback 1 403 10000 http/.test(line)));
    assert.doesNotMatch(error.fixture.frames.join('\n'), /synthetic|private|token|aaaaa/);
    return true;
  });
});

test('persistent 503 reaches exactly three attempts and stops with bounded backoff', async () => {
  const f = fixture();
  await assert.rejects(creationFixture(f.manifest, f.provider, {fault: 'always-503'}), error => {
    assert.equal(error.fixture.calls.filter(c => c.path.endsWith('/d1/database')).length, 3, 'all three provider decisions reached');
    assert.deepEqual(error.fixture.waits, [500, 1500]);
    assert.deepEqual(error.fixture.state.created, []);
    assert.equal(error.fixture.frames.filter(line => /503 1000 http$/.test(line)).length, 3);
    assert.equal(error.message, 'Cloudflare could not finish creating your Brain. Your saved progress is kept; choose Try again.');
    return true;
  });
});

for (const fault of ['metadata-read-403', 'metadata-create-403', 'metadata-verify-403']) test(`${fault} stops before another remote write`, async () => {
  const f = fixture(); let observed, failure;
  try {observed = await creationFixture(f.manifest, f.provider, {fault});}
  catch (error) {observed = error.fixture; failure = error;}
  const denied = observed.calls.findIndex(call => call.denied);
  assert.ok(denied >= 0, 'actual provider denial reached');
  assert.ok(failure, 'permanent denial remains a stop');
  assert.equal(observed.calls.slice(denied + 1).filter(call => ['POST', 'PUT', 'DELETE'].includes(call.method)).length, 0);
  assert.equal(failure.message, 'Cloudflare could not finish creating your Brain. Your saved progress is kept; choose Try again.');
  assert.ok(observed.frames.some(line => /vectorize-metadata .*403 10000 http$/.test(line)));
});

test('ambiguous metadata create reads the existing list endpoint without replaying the write', async () => {
  const f = fixture(); let observed;
  try {observed = await creationFixture(f.manifest, f.provider, {fault: 'metadata-timeout-committed'});}
  catch (error) {observed = error.fixture;}
  assert.ok(observed.calls.some(call => call.method === 'POST' && call.path.endsWith('/metadata_index/create')), 'create decision reached');
  assert.equal(observed.calls.filter(call => call.method === 'GET' && call.path.endsWith('/metadata_index/create')).length, 0, 'GET is never sent to the write endpoint');
  assert.equal(observed.calls.filter(call => call.method === 'POST' && call.path.endsWith('/metadata_index/create')).length, 1, 'ambiguous metadata write is not replayed');
  assert.ok(observed.calls.filter(call => call.method === 'GET' && call.path.endsWith('/metadata_index/list')).length >= 4);
});

test('metadata readback 404 retries before deciding to write', async () => {
  const f = fixture(), observed = await creationFixture(f.manifest, f.provider, {fault: 'metadata-read-404'});
  assert.deepEqual(observed.waits, [500]);
  assert.ok(observed.frames.some(line => /vectorize-metadata readback 1 404 1000 http$/.test(line)), 'actual not-visible response reached');
  assert.ok(observed.frames.some(line => /vectorize-metadata readback 2 200 - ok$/.test(line)));
  assert.deepEqual(observed.state.created, ['d1', 'vectorize', 'worker']);
});

for (const fault of ['metadata-create-404', 'metadata-create-not-found', 'metadata-create-already']) {
  test(`${fault} lists before replay and verifies all six filters before deploy`, async () => {
    const f = fixture();
    const {calls, state, waits} = await creationFixture(f.manifest, f.provider, {fault});
    const creates = calls.filter(call => call.path.endsWith('/metadata_index/create'));
    assert.equal(creates.filter(call => call.property === creates[0].property).length, fault.endsWith('already') ? 1 : 2);
    assert.ok(calls.slice(calls.indexOf(creates[0]) + 1, calls.indexOf(creates[1]))
      .some(call => call.path.endsWith('/metadata_index/list')));
    const deploy = calls.findIndex(call => call.method === 'PUT');
    assert.ok(calls.slice(calls.indexOf(creates.at(-1)) + 1, deploy)
      .some(call => call.path.endsWith('/metadata_index/list') && call.requested === 6));
    assert.equal(new Set(state.metadata.map(row => row.propertyName)).size, 6);
    assert.equal(state.metadata.length, 6);
    assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 90000);
  });
}

for (const fault of ['metadata-create-expired', 'metadata-create-quota', 'metadata-read-410', 'metadata-create-always-404']) {
  test(`${fault} stops without deploying or extending the visibility window`, async () => {
    const f = fixture();
    await assert.rejects(creationFixture(f.manifest, f.provider, {fault}), error => {
      const {calls, waits, state} = error.fixture;
      const creates = calls.filter(call => call.path.endsWith('/metadata_index/create'));
      if (fault === 'metadata-create-always-404') {
        assert.ok(creates.length > 1);
        assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 90000);
      } else {
        assert.equal(creates.length, fault === 'metadata-read-410' ? 0 : 1);
        assert.deepEqual(waits, []);
      }
      assert.deepEqual(state.created, ['d1', 'vectorize']);
      return true;
    });
  });
}

for (const fault of ['lag', 'vector-lag']) test(`${fault} after a saved create never dispatches a duplicate POST`, async () => {
  const f = fixture(); await creationFixture(f.manifest, f.provider);
  const result = await creationFixture(f.manifest, f.provider, {fault});
  assert.ok(result.calls.filter(c => c.path.endsWith(fault === 'lag' ? '/d1/database' : '/vectorize/v2/indexes')).length >= 3, 'lag decision polled');
  assert.equal(result.waits.length, 2);
  assert.ok(result.frames.some(line => /readback [1-3] 200 - not-visible$/.test(line)), 'lag retains the actual successful HTTP response class');
  assert.equal(result.calls.filter(c => c.method === 'POST' && /(?:database|indexes)$/.test(c.path)).length, 0);
  assert.deepEqual(result.state.created, ['d1', 'vectorize', 'worker']);
});

for (const fault of ['create-503-committed', 'create-timeout-committed']) test(`${fault} retries only readback and preserves unproven ownership`, async () => {
  const f = fixture();
  await assert.rejects(creationFixture(f.manifest, f.provider, {fault}), error => {
    const {calls, state, waits, frames} = error.fixture;
    assert.deepEqual(state.created, ['d1', 'vectorize'], 'ambiguous remote create was reached');
    assert.equal(calls.filter(c => c.path.endsWith('/indexes') && c.method === 'POST').length, 1, 'never replay an ambiguous POST');
    assert.equal(calls.filter(c => c.path.endsWith('/indexes') && c.method === 'GET').length, 4, 'initial inventory plus three bounded readbacks');
    assert.deepEqual(waits, [500, 1500]);
    assert.equal(JSON.parse(readFileSync(f.manifest)).infrastructure.cloudflare.vectorize_index, undefined, 'no ownership invented from a name');
    assert.ok(frames.some(line => line.includes('vectorize create 1')));
    assert.equal(error.message, 'Cloudflare may have created a resource that Setup could not verify. Your saved progress is kept; choose Help.');
    return true;
  });
});

for (const count of [1, 2]) test(`killed engine after resource ${count} resumes to exactly three resources`, {timeout: 30000}, async () => {
  const f = fixture();
  const child = fork(fileURLToPath(new URL('./helpers/setup-creation-fixture.mjs', import.meta.url)),
    ['--child', f.manifest, f.provider, String(count)], {stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {...process.env, BRAIN_NO_WRANGLER_LOGIN: '1'}});
  try {
    const reached = await Promise.race([once(child, 'message'), once(child, 'exit').then(([code]) => {throw Error('fixture exited ' + code);})]);
    assert.equal(reached[0].reachedPartial, count, 'real provisioning reached the post-create inventory');
    const exit = once(child, 'exit'); child.kill('SIGKILL');
    assert.deepEqual(await exit, [null, 'SIGKILL'], 'real OS signal captured');
    assert.equal(JSON.parse(readFileSync(f.provider)).created.length, count);
    const result = await creationFixture(f.manifest, f.provider);
    assert.deepEqual(result.state.created, ['d1', 'vectorize', 'worker']);
    assert.equal(result.calls.filter(c => c.method === 'DELETE').length, 0);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
});
