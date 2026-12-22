import assert from 'node:assert/strict';
import { CURRENT_VERSION } from './helpers/package-version.mjs';
import { test, after } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const previousDiagnosticFlag = process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS;
process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS = '1';
after(() => {
  if (previousDiagnosticFlag === undefined) delete process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS;
  else process.env.BRAIN_SETUP_FINISH_DIAGNOSTICS = previousDiagnosticFlag;
});
const root = path.resolve(process.env.NOTE_RUNTIME_ROOT ?? path.join(here, '..'));
const scratch = path.resolve(process.env.NOTE_TEST_SCRATCH ?? path.join(root, 'out/source-order-scratch'));
fs.mkdirSync(scratch, { recursive: true });
const load = relative => import(pathToFileURL(path.join(root, relative)).href);
const { recordInstallerPublicNote, runProductionInstallerJourney, checkProductionInstallerFinish } =
  await load('operations/installer-production-journey.mjs');
const { installerDigest } = await load('operations/installer-session.mjs');
const { withSetupTimings } = await load('operations/setup-timings.mjs');
const contract = await load('worker/src/lib/install-smoke.js');
const sourceReceipt = await load('worker/src/lib/source-receipt.js');
const signin = await load('worker/src/lib/provider-signin.js');
const cloud = await load('worker/src/lib/local-cloud-waiting.js');
const unread = await load('worker/src/lib/unread-inputs.js');

function section(source, start, end) {
  const at = source.indexOf(start), through = source.indexOf(end, at + start.length);
  assert.ok(at >= 0 && through > at, `pinned boundary missing: ${start}`);
  return source.slice(at, through).replace(/^export /gm, '');
}
const forbidden = () => assert.fail('Unexpected host, credential, timer or real transport');
const { runPublicInstallSmoke, postSourceReceipt } = await load('brain.mjs');
const { default: workerRoutes } = await load('worker/src/index.js');
const adminKey = 'synthetic-fixture-key';
const worker = fs.readFileSync(path.join(root, 'worker/src/index.js'), 'utf8');
class FixedDate extends Date {
  constructor(...args) { super(...(args.length ? args : ['2026-12-01T12:00:00.000Z'])); }
  static now() { return Date.parse('2026-12-01T12:00:00.000Z'); }
}
const { handleSourceReceipt } = runInNewContext(section(worker, 'const SOURCE_RECEIPT_STATUSES =',
  '/** Mark or unmark one legacy upload source') + '\n({ handleSourceReceipt });', {
  ...sourceReceipt, ...signin, ...cloud, ...unread, ...await load('worker/src/lib/storage.js'),
  PHOTO_CLEANUP_ENABLED:true, Date: FixedDate,
  D1: 'd1', backendOf: env => env.STORAGE,
  jsonResponse: (value, status = 200) => new Response(JSON.stringify(value), { status }),
});

// SQLite runs the actual resolveSourceKind SQL and every SQL statement from the
// packed source-receipt handler, against all 101 packed migrations. Ingest is a
// transport fixture: it stores the canonical document without registering its
// source, as the packed batch/store path does. No D1/HTTP service is contacted.
function database() {
  const db = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync(path.join(root, 'migrations/d1')).filter(f => f.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(root, 'migrations/d1', file), 'utf8'));
  }
  db.prepare(`INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at)
    VALUES(1,'fixture',?,101,'2026-12-01T12:00:00.000Z')`).run(CURRENT_VERSION);
  const prepare = sql => ({ bind: (...values) => {
    const statement = db.prepare(sql.replace(/\?(\d+)/g, (_match, n) => `:p${n}`));
    const parameters = Object.fromEntries(values.map((value, index) => [`p${index + 1}`, value]));
    const execute = () => statement.all(parameters);
    return { first: async () => execute()[0] ?? null,
      all: async () => ({ results: execute() }),
      execute: () => ({ results: execute(), meta: { changes: db.prepare('SELECT changes() AS n').get().n } }) };
  } });
  return { db, env: { STORAGE: 'd1', DB: { prepare, batch: async statements => {
    db.exec('BEGIN');
    try { const result = statements.map(s => s.execute()); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } } } };
}
const identity = { manifestIdentity: 'a'.repeat(64), brainIdentity: 'b'.repeat(64) };
const source = contract.PUBLIC_INSTALL_SMOKE_SOURCE;
const evidence = [];
after(() => {
  if (process.env.NOTE_EVIDENCE) fs.writeFileSync(process.env.NOTE_EVIDENCE, JSON.stringify(evidence, null, 2) + '\n');
});
const readyReceipt = { source, kind: 'upload', status: 'ready', run_id: 'public_install_smoke_v1',
  lane: 'manual', started_at: '2026-12-01T12:00:00.000Z', completed_at: '2026-12-01T12:00:00.000Z', docs_added: 1 };

async function fixture(action, { conflictingKind = false, json503 = false, ingest401s = 0, source401 = false } = {}) {
  const directory = fs.mkdtempSync(path.join(scratch, 'source-order-'));
  const manifest = path.join(directory, 'brain.manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ brain: { domain: 'fixture.invalid' } }));
  const { db, env } = database();
  if (conflictingKind) db.prepare('INSERT INTO sources(name,kind,created_at) VALUES(?,?,?)')
    .run(source, 'drive', '2026-12-01T12:00:00.000Z');
  const calls = { ingest: 0, receipt: 0, conflict: 0, answer: 0, match: 0, health: 0, identity: 0 };
  const events = [], waits = [], presentations = [];
  const storeDocument = () => db.prepare(`INSERT OR IGNORE INTO documents
    (doc_uid,source,source_id,ingested_at,content_hash) VALUES(?,?,?,?,?)`)
    .run(contract.PUBLIC_INSTALL_SMOKE_DOC_UID, source, contract.PUBLIC_INSTALL_SMOKE_ID, 1796126400000, 'synthetic-hash');
  const request = async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-Admin-Key'], adminKey);
    if (url === 'https://fixture.invalid/api/admin/brain/source-receipt') {
      calls.receipt++;
      const body = JSON.parse(init.body); events.push(body.status);
      if (source401) return workerRoutes.fetch(new Request(url, init), env);
      const response = await handleSourceReceipt(env, new Request(url, init));
      if (response.status === 409) calls.conflict++;
      return response;
    }
    assert.equal(url, 'https://fixture.invalid/api/admin/brain/ingest/batch');
    calls.ingest++; events.push('ingest');
    const body = JSON.parse(init.body);
    assert.equal(body.docs.length, 1);
    assert.equal(contract.isCanonicalPublicInstallSmokeEnvelope(body.docs[0]), true);
    if (calls.ingest <= ingest401s) return workerRoutes.fetch(new Request(url, init), env);
    if (json503 && calls.ingest === 1) return new Response('{"error":"temporary"}', { status: 503 });
    storeDocument();
    return new Response(JSON.stringify({ results: [{ source_id: contract.PUBLIC_INSTALL_SMOKE_ID,
      source_type: source, doc_uid: contract.PUBLIC_INSTALL_SMOKE_DOC_UID, status: 'created' }] }));
  };
  const smoke = (file, options) => runPublicInstallSmoke(file, { ...options, request,
    resolveAdminKey: () => adminKey, now: () => new FixedDate(),
    retrySleep: async ms => { waits.push(ms); }, receiptRetrySleep: async ms => { waits.push(ms); } });
  const assertSameBrain = () => { calls.identity++; };
  const record = () => recordInstallerPublicNote({ manifest, identity, smoke, assertSameBrain });
  const read = kind => {
    const file = path.join(directory, `SETUP-${kind}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  const sourceReady = () => db.prepare('SELECT kind,status FROM sources WHERE name=?').get(source);
  let elapsed = 0;
  const session = { run: 'c'.repeat(32), sendPresentation: value => presentations.push(value),
    askSetup: async kind => {
      if (kind === 'source.review') return { action: 'approve', value: true };
      assert.equal(kind, 'answer.check'); calls.match++; return { action: 'matched', value: true };
    } };
  const journeyAndFinish = async () => {
    const selectedFolder = path.join(directory, 'synthetic-folder');
    const revision = 1, folderIdentity = 'd'.repeat(64), scopeDigest = 'e'.repeat(64), costRevision = 'f'.repeat(64);
    const choices = { revision, folderSelection: { mode: 'selected' } };
    fs.writeFileSync(path.join(directory, 'CREATE-STARTED.json'), JSON.stringify({ schema: 2,
      identity: { manifestIdentity: identity.manifestIdentity, accountId: '0'.repeat(32) },
      arguments: [null, null, null, null, null, null, selectedFolder], choices, folderIdentity,
      build: 'synthetic', choicesDigest: installerDigest({ schema: 2, build: 'synthetic', revision, choices, folderIdentity }) }));
    const answer = async () => { calls.answer++; return { cited: true }; };
    const shared = { manifest, identity, hostname: 'fixture.invalid', session, assertSameBrain, answer,
      daily: async () => ({ state: 'absent' }) };
    const input = { revision, selectedFolder, identity: { accountId: '0'.repeat(32) }, scopeDigest, costRevision };
    const journey = await withSetupTimings(directory, () => runProductionInstallerJourney({ ...shared, input,
      health: async () => ({ reachable: true, projectionReady: false, firstFilesStored: true }),
      ingest: async () => ({ created: 1, updated: 0, unchanged: 0, skipped: 0, docs_refused: 0, installerFilesRemaining: 0 }),
      drain: async () => ({ remaining: 1 }),
      connection: async () => ({ configured: true, ready: true }), google: async () => ({ status: 'verified' }) }),
      { now: () => FixedDate.now(), monotonic: () => 0, emit: () => {}, write: () => {} });
    assert.ok(journey.finishCheck, 'real journey entered finish decision after first-files');
    assert.equal(calls.answer, 0, 'answer must wait for projection readiness');
    const result = await checkProductionInstallerFinish({ ...shared, input: { revision, finishCheck: journey.finishCheck },
      health: async () => { calls.health++; return { reachable: true, firstFilesStored: true, projectionReady: calls.health >= 2 }; },
      clock: () => elapsed, sleep: async ms => { elapsed += ms; }, cancelled: () => false });
    return { result, elapsed };
  };
  try { return await action({ db, env, manifest, calls, events, waits, presentations, record, read, sourceReady,
    storeDocument, request, journeyAndFinish }); }
  finally {
    evidence.push({ scenario: { conflictingKind, json503, ingest401s, source401 }, calls, events, elapsed,
      producer: read('NOTE-PRODUCER'), finish: read('FINISH-CHECKS'),
      noteBound: read('NOTE-PROOF')?.manifestIdentity === identity.manifestIdentity &&
        read('NOTE-PROOF')?.brainIdentity === identity.brainIdentity,
      finalChecks: presentations.at(-1)?.checks ?? null });
    db.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('fresh source: NOTE producer plus real files/projection/finish path reaches a bound cited answer', async () => fixture(async f => {
  const recorded = await f.record();
  const finished = await f.journeyAndFinish();
  assert.ok(f.calls.receipt > 0 && f.calls.ingest > 0 && f.calls.health > 0 && f.calls.identity > 0);
  if (recorded.status === 'pending') {
    assert.equal(f.calls.conflict, 1, 'baseline must reach the actual worker 409');
    assert.equal(f.read('NOTE-PRODUCER').errorCode, 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED');
    assert.equal(f.read('NOTE-PRODUCER').failedCheck, 'source-receipt');
    assert.equal(f.read('NOTE-PRODUCER').httpStatus, 409);
    assert.equal(f.read('NOTE-PROOF'), null);
  }
  assert.equal(recorded.status, 'recorded');
  assert.equal(finished.result.status, 'verified');
  const note = f.read('NOTE-PROOF');
  assert.equal(note.manifestIdentity, identity.manifestIdentity); assert.equal(note.brainIdentity, identity.brainIdentity);
  assert.equal(note.proof.source_status, 'ready'); assert.equal(note.proof.checked_via, 'deployed_authenticated_ingest');
  assert.equal(f.sourceReady().kind, 'upload'); assert.equal(f.sourceReady().status, 'ready');
  assert.ok(f.calls.answer >= 1); assert.equal(f.calls.match, 1);
  assert.equal(f.presentations.at(-1).checks, 'done'); assert.ok(finished.elapsed <= 600_000);
}));

test('permanent source-kind 409 remains a named STOP inside the existing finish timeout', async () => fixture(async f => {
  const recorded = await f.record();
  const finished = await f.journeyAndFinish();
  assert.ok(f.calls.receipt > 0 && f.calls.conflict > 0 && f.calls.health > 0 && f.calls.identity > 0);
  assert.equal(recorded.status, 'pending'); assert.equal(f.read('NOTE-PROOF'), null);
  const diagnostic = f.read('NOTE-PRODUCER');
  assert.equal(diagnostic.failedCheck, 'source-receipt'); assert.equal(diagnostic.httpStatus, 409);
  assert.equal(diagnostic.errorCode, 'INSTALL_SMOKE_SOURCE_RECEIPT_FAILED');
  assert.equal(finished.result.status, 'pending'); assert.ok(finished.result.pendingItems.includes('first-answer'));
  assert.equal(finished.elapsed, 600_000); assert.equal(f.presentations.at(-1).checks, 'timeout');
  assert.equal(f.calls.answer, 0); assert.equal(f.sourceReady().kind, 'drive');
}, { conflictingKind: true }));

test('JSON 503 recovery still reaches real source SQL, bound NOTE and matched answer', async () => fixture(async f => {
  const recorded = await f.record();
  const finished = await f.journeyAndFinish();
  assert.equal(f.calls.ingest, 2); assert.deepEqual(f.waits, [2000]);
  assert.equal(recorded.status, 'recorded'); assert.equal(finished.result.status, 'verified');
  assert.ok(f.read('NOTE-PROOF')); assert.ok(f.calls.answer >= 1); assert.equal(f.calls.match, 1);
}, { json503: true }));

test('one ingest 401 after source acceptance recovers to a bound NOTE and matched first answer', async () => fixture(async f => {
  const recorded = await f.record();
  const finished = await f.journeyAndFinish();
  if (recorded.status === 'pending') {
    assert.equal(f.read('NOTE-PRODUCER').failedCheck, 'ingest-response');
    assert.equal(f.read('NOTE-PRODUCER').errorCode, 'INSTALL_SMOKE_INGEST_UNCONFIRMED');
    assert.equal(f.read('NOTE-PRODUCER').httpStatus, 401);
    assert.equal(f.read('NOTE-PROOF'), null);
    assert.equal(f.calls.answer, 0);
    assert.equal(f.presentations.at(-1).checks, 'timeout');
  }
  assert.equal(recorded.status, 'recorded');
  assert.deepEqual(f.events, ['indexing', 'ingest', 'ingest', 'ready']);
  assert.deepEqual(f.waits, [2000]);
  assert.equal(f.read('NOTE-PROOF').brainIdentity, identity.brainIdentity);
  assert.equal(f.read('FINISH-CHECKS').noteValid, true);
  assert.equal(f.read('FINISH-CHECKS').answerStatus, 'matched');
  assert.equal(finished.result.status, 'verified');
  assert.equal(f.presentations.at(-1).checks, 'done');
  assert.equal(f.calls.answer, 1);
  assert.equal(f.calls.match, 1);
}, { ingest401s: 1 }));

test('persistent ingest 401 remains pending with a visible unconfirmed note and no stored document', async () => fixture(async f => {
  assert.equal((await f.record()).status, 'pending');
  const finished = await f.journeyAndFinish();
  assert.deepEqual(f.events, ['indexing', 'ingest', 'ingest', 'ingest']);
  assert.deepEqual(f.waits, [2000, 4000]);
  assert.equal(f.read('NOTE-PRODUCER').httpStatus, 401);
  assert.equal(f.read('NOTE-PROOF'), null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 0);
  assert.equal(f.calls.answer, 0);
  assert.equal(finished.result.status, 'pending');
  assert.equal(f.presentations[0].noteUnconfirmed, true);
  assert.equal(f.presentations.at(-1).noteUnconfirmed, true);
  assert.equal(f.presentations.at(-1).checks, 'timeout');
}, { ingest401s: 3 }));

test('401 on source registration stops before any batch ingest or retry', async () => fixture(async f => {
  assert.equal((await f.record()).status, 'pending');
  assert.deepEqual(f.events, ['indexing']);
  assert.deepEqual(f.waits, []);
  assert.equal(f.read('NOTE-PRODUCER').failedCheck, 'source-receipt');
  assert.equal(f.read('NOTE-PRODUCER').httpStatus, 401);
  assert.equal(f.read('NOTE-PROOF'), null);
}, { source401: true }));

test('premise probe: an orphan document stays 409 after readiness; projection cannot register it', async () => fixture(async f => {
  f.storeDocument();
  for (const projectionReady of [false, true]) {
    // Projection is not an input to the handler or resolveSourceKind SQL.
    f.env.projectionReady = projectionReady;
    await assert.rejects(postSourceReceipt('https://fixture.invalid', 'synthetic-fixture-key', readyReceipt, f.request,
      { retryWhileRunning: true, sleep: forbidden }), error => error.httpStatus === 409);
  }
  assert.equal(f.calls.receipt, 2); assert.equal(f.calls.conflict, 2); assert.equal(f.sourceReady(), undefined);
  assert.equal(f.read('NOTE-PROOF'), null);
}));
