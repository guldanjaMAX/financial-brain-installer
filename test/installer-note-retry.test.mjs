import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

// Portable in the full source tree and in this read-only packet's scratch copy.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.env.NOTE_RUNTIME_ROOT ?? path.join(here, '..'));
const scratch = path.resolve(process.env.NOTE_TEST_SCRATCH ?? path.join(root, 'out/note-retry-scratch'));
fs.mkdirSync(scratch, { recursive: true });
const load = relative => import(pathToFileURL(path.join(root, relative)).href);
const { recordInstallerPublicNote, runProductionInstallerJourney, checkProductionInstallerFinish } =
  await load('operations/installer-production-journey.mjs');
const { installerDigest } = await load('operations/installer-session.mjs');
const { withSetupTimings } = await load('operations/setup-timings.mjs');
const smokeContract = await load('worker/src/lib/install-smoke.js');

// Import the repository's real CLI exports; do not run its CLI bootstrap.
const forbidden = () => { throw new Error('unexpected host/credential/transport boundary'); };
const { runPublicInstallSmoke } = await load('brain.mjs');
const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
const proof = () => ({ document_status: 'created', source_status: 'ready', vector_remaining: null,
  contains_customer_data: false, stored_identifiers: false, checked_via: 'deployed_authenticated_ingest' });
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300,
  text: async () => typeof body === 'string' ? body : JSON.stringify(body) });
const acknowledged = status => ({ results: [{ source_id: smokeContract.PUBLIC_INSTALL_SMOKE_ID,
  source_type: smokeContract.PUBLIC_INSTALL_SMOKE_SOURCE, doc_uid: smokeContract.PUBLIC_INSTALL_SMOKE_DOC_UID, status }] });

async function fixture(action) {
  const directory = fs.mkdtempSync(path.join(scratch, 'note-'));
  const manifest = path.join(directory, 'brain.manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ brain: { domain: 'fixture.invalid' } }));
  const notePath = path.join(directory, 'SETUP-NOTE-PROOF.json');
  const calls = { requests: 0, source: 0, sourceStarted: 0, drain: 0, answer: 0, prompt: 0, identity: 0, health: 0, ingest: 0 };
  const sleeps = [], sent = [], timings = [], presentations = [];
  const assertSameBrain = () => { calls.identity++; };
  const smoke = (responses, extra = {}) => file => runPublicInstallSmoke(file, {
    deferProjection: true, resolveAdminKey: () => 'synthetic-fixture-key',
    now: () => new Date('2026-12-01T12:00:00.000Z'),
    retrySleep: async ms => { sleeps.push(ms); },
    request: async (url, init) => {
      const body = JSON.parse(init.body); sent.push(init.body); calls.requests++;
      assert.equal(url, 'https://fixture.invalid/api/admin/brain/ingest/batch');
      assert.equal(init.redirect, 'error');
      assert.equal(body.docs.length, 1);
      assert.equal(smokeContract.isCanonicalPublicInstallSmokeEnvelope(body.docs[0]), true);
      const result = responses[Math.min(calls.requests - 1, responses.length - 1)];
      if (result instanceof Error) throw result;
      return result;
    },
    postReceipt: async value => {
      if (value.status === 'indexing') {
        calls.sourceStarted++;
        assert.equal(value.kind, 'upload');
        assert.equal(value.source, smokeContract.PUBLIC_INSTALL_SMOKE_SOURCE);
        return;
      }
      calls.source++; assert.equal(value.status, 'ready');
      assert.equal(value.source, smokeContract.PUBLIC_INSTALL_SMOKE_SOURCE); }, ...extra,
  });
  const record = adapter => recordInstallerPublicNote({ manifest, identity, smoke: adapter, assertSameBrain });
  const readNote = () => fs.existsSync(notePath) ? JSON.parse(fs.readFileSync(notePath, 'utf8')) : null;
  let time = 0;
  const health = async () => { calls.health++; return { reachable: true, projectionReady: true, firstFilesStored: true }; };
  const answer = async () => { calls.answer++; return { cited: true }; };
  const session = { run: 'c'.repeat(32), sendPresentation: value => presentations.push(value),
    askSetup: async kind => { calls.prompt++; assert.equal(kind, 'answer.check'); return { action: 'matched', value: true }; } };
  const finish = input => checkProductionInstallerFinish({ manifest, identity, hostname: 'fixture.invalid',
    input, session, health, answer, assertSameBrain, daily: async () => ({ state: 'absent' }),
    clock: () => time, sleep: async ms => { time += ms; }, cancelled: () => false });
  try { return await action({ directory, manifest, notePath, calls, sleeps, sent, timings, presentations,
    smoke, record, readNote, assertSameBrain, health, answer, session, finish }); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

for (const status of [408, 425, 429, 500, 502, 503, 504]) {
  test(`JSON HTTP ${status} then success writes a real bound NOTE receipt`, async () => fixture(async f => {
    const result = await f.record(f.smoke([reply(status, { error: 'temporary' }), reply(200, acknowledged('created'))]));
    assert.ok(f.calls.requests > 0, 'authenticated ingest decision reached');
    assert.equal(result.status, 'recorded');
    assert.equal(f.calls.requests, 2); assert.equal(f.calls.source, 1);
    assert.deepEqual(f.sleeps, [2000]);
    assert.equal(new Set(f.sent).size, 1, 'replay the identical public document');
    assert.equal(f.readNote().manifestIdentity, identity.manifestIdentity);
    assert.equal(f.readNote().brainIdentity, identity.brainIdentity);
    assert.deepEqual(f.readNote().proof, proof());
  }));
}

test('transient ingest followed by first-index failure still reaches cited answer and owner match', async () => fixture(async f => {
  const recorded = await f.record(f.smoke([reply(503, { error: 'temporary' }), reply(200, acknowledged('unchanged'))]));
  const revision = 1, folderIdentity = 'd'.repeat(64), scopeDigest = 'e'.repeat(64), costRevision = 'f'.repeat(64);
  const selectedFolder = path.join(f.directory, 'synthetic-folder');
  const choices = { revision, folderSelection: { mode: 'selected' } };
  fs.writeFileSync(path.join(f.directory, 'CREATE-STARTED.json'), JSON.stringify({ schema: 2,
    identity: { manifestIdentity: identity.manifestIdentity, accountId: '0'.repeat(32) },
    arguments: [null, null, null, null, null, null, selectedFolder], choices, folderIdentity,
    build: 'synthetic', choicesDigest: installerDigest({ schema: 2, build: 'synthetic', revision, choices, folderIdentity }) }));
  const session = { ...f.session, askSetup: async kind => {
    if (kind === 'source.review') return { action: 'approve', value: true };
    return f.session.askSetup(kind);
  } };
  let healthReads = 0, time = 0;
  const journey = await withSetupTimings(f.directory, () => runProductionInstallerJourney({
    manifest: f.manifest, identity, hostname: 'fixture.invalid',
    input: { revision, selectedFolder, identity: { accountId: '0'.repeat(32) }, scopeDigest, costRevision },
    session, health: async () => { healthReads++; return { reachable: true,
      projectionReady: healthReads >= 2, firstFilesStored: healthReads >= 2 }; },
    ingest: async () => { f.calls.ingest++; return { created: 1, updated: 0, unchanged: 0,
      skipped: 0, docs_refused: 0, installerFilesRemaining: 0 }; },
    drain: async () => { f.calls.drain++; throw new Error('synthetic transient indexing failure'); },
    connection: async () => ({ configured: true, ready: true }), google: async () => ({ status: 'verified' }),
    daily: async () => ({ state: 'absent' }), answer: async () => ({ cited: false }), assertSameBrain: f.assertSameBrain,
  }), { now: () => 1796126400000, monotonic: () => ++time, emit: () => {}, write: value => f.timings.push(value) });
  // Baseline gets all the way through the real failed drain and readiness path,
  // then times out here; this cannot pass because an earlier step was skipped.
  assert.equal(f.calls.ingest, 1); assert.equal(f.calls.drain, 1); assert.equal(healthReads, 2);
  assert.ok(f.timings.some(v => v.step === 'first-index' && v.status === 'failed'));
  assert.equal(journey.status, 'pending'); assert.ok(journey.finishCheck);
  const finished = await f.finish({ revision, finishCheck: journey.finishCheck });
  assert.ok(f.calls.health > 0); assert.ok(f.calls.identity > 0);
  assert.equal(recorded.status, 'recorded');
  assert.equal(finished.status, 'verified');
  assert.equal(f.calls.answer, 1); assert.equal(f.calls.prompt, 1);
  assert.equal(f.presentations.at(-1).checks, 'done');
}));

for (const status of [400, 403, 404, 409, 422]) {
  test(`JSON HTTP ${status} remains one attempt and cannot create NOTE`, async () => fixture(async f => {
    const result = await f.record(f.smoke([reply(status, { error: 'permanent' })]));
    assert.equal(f.calls.requests, 1); assert.equal(f.calls.source, 0);
    assert.equal(result.status, 'pending'); assert.equal(f.readNote(), null); assert.deepEqual(f.sleeps, []);
  }));
}

for (const status of [401, 503]) {
  test(`persistent JSON ${status} stops after three attempts without a proof`, async () => fixture(async f => {
    const result = await f.record(f.smoke([reply(status, { error: 'unconfirmed' })]));
    assert.ok(f.calls.requests > 0);
    assert.equal(f.calls.requests, 3); assert.deepEqual(f.sleeps, [2000, 4000]);
    assert.equal(result.status, 'pending'); assert.equal(f.readNote(), null); assert.equal(f.calls.source, 0);
  }));
}

for (const [name, body] of [
  ['refused document', acknowledged('refused')],
  ['missing per-document result', { results: [] }],
  ['wrong document identity', { results: [{ ...acknowledged('created').results[0], doc_uid: 'wrong' }] }],
  ['invalid JSON success', '{'],
]) test(`${name} is never promoted to a proof or retried`, async () => fixture(async f => {
  const result = await f.record(f.smoke([reply(200, body)]));
  assert.equal(f.calls.requests, 1); assert.equal(f.calls.source, 0);
  assert.equal(result.status, 'pending'); assert.equal(f.readNote(), null); assert.deepEqual(f.sleeps, []);
}));

test('existing non-JSON address warm-up retry is retained', async () => fixture(async f => {
  const result = await f.record(f.smoke([reply(502, '<html>temporary</html>'), reply(200, acknowledged('created'))]));
  assert.equal(result.status, 'recorded'); assert.equal(f.calls.requests, 2); assert.deepEqual(f.sleeps, [2000]);
}));

test('a valid saved proof is reused without transport', async () => fixture(async f => {
  assert.equal((await f.record(f.smoke([reply(200, acknowledged('created'))]))).status, 'recorded');
  const before = fs.readFileSync(f.notePath, 'utf8');
  assert.equal((await f.record(forbidden)).status, 'recorded');
  assert.equal(f.calls.requests, 1); assert.equal(fs.readFileSync(f.notePath, 'utf8'), before);
}));
