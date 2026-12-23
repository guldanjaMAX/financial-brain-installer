// A tool that is already installed on an owner's computer reads the text of a
// failed answer to decide whether it may ask again. These tests run the real
// readers of the command line tool against the real Worker, over a database
// that fails the way D1 does, so new words in the cloud part cannot stop them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { format } from 'node:util';
import { createProductFixture } from './product-contract-fixture.mjs';
import { d1FaultLine } from '../src/lib/d1-busy.js';
import { STORAGE_FULL } from '../src/lib/storage.js';
import { isD1TransientFaultBody } from '../../operations/d1-transient-fault.mjs';
import { readCurrentIngestParts, setPartReadbackSleepForTest } from '../../operations/ingest-part-proof.mjs';
import { requestZoneAssignmentWithRetry } from '../../operations/zone-assignment-retry.mjs';
import { listStoredSourceFamilies } from '../../brain.mjs';

const ORIGIN = 'https://brain.invalid';
const PRIVATE = 'synthetic-private-detail';
const CPU = 'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.';
const BUSY = 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.';
const LOST = 'D1_ERROR: Network connection lost.';

/** A migrated Brain whose database refuses the next calls with one thrown text. */
async function brain(t) {
  const f = await createProductFixture();
  t.after(() => f.close());
  const fault = { left: 0, message: '', refused: 0 };
  const guard = target => new Proxy(target, { get(object, key) {
    const value = object[key];
    if (typeof value !== 'function') return value;
    if (key === 'prepare' || key === 'bind') return (...args) => guard(value.apply(object, args));
    if (!['all', 'first', 'run', 'batch'].includes(key)) return value.bind(object);
    return async (...args) => {
      if (fault.left > 0) { fault.left--; fault.refused++; throw new Error(fault.message); }
      return value.apply(object, args);
    };
  } });
  f.env.DB = guard(f.DB);
  const log = [];
  for (const name of ['log', 'warn', 'error']) t.mock.method(console, name, (...args) => log.push(format(...args)));
  const send = (url, init) => f.worker.fetch(new Request(url, init), f.env,
    { waitUntil() {}, passThroughOnException() {} });
  // The command line tool must reach this Worker and nothing else.
  t.mock.method(globalThis, 'fetch', send);
  return { ...f, fault, log, send,
    fail(message, times = 1) { Object.assign(fault, { left: times, message: `${message} ${PRIVATE}`, refused: 0 }); },
    admin: (path, body) => send(ORIGIN + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': f.env.ADMIN_KEY }, body: JSON.stringify(body) }) };
}

test('only a D1 fault that a repeat can clear has a sentence, and it never repeats the thrown text', () => {
  for (const [thrown, sentence] of [
    [CPU, CPU], ['D1_ERROR: exceeded CPU time limit', CPU],
    ['D1_ERROR: Database reset because it exceeded its CPU time limit', CPU],
    [BUSY, BUSY], ['D1_ERROR: D1 DB is overloaded. Too many requests queued.', BUSY], [LOST, LOST],
    ['D1_ERROR: Database reset because its code was updated.', 'D1_ERROR: Database reset because of a temporary fault.'],
  ]) {
    const answer = d1FaultLine(new Error(`${thrown} ${PRIVATE}`));
    assert.equal(answer, sentence);
    assert.equal(isD1TransientFaultBody(JSON.stringify({ error: answer })),
      isD1TransientFaultBody(JSON.stringify({ error: thrown })), `an installed tool must decide the same on: ${thrown}`);
  }
  for (const thrown of [
    'D1_ERROR: no such table: documents: SQLITE_ERROR',
    'D1_ERROR: UNIQUE constraint failed: documents.doc_uid: SQLITE_CONSTRAINT',
    'D1_ERROR: D1 free tier daily row read limit reached',
    'D1_ERROR: query exceeded the memory limit',
    'D1_ERROR: daily row read limit\nanother request exceeded its CPU time limit',
    'network connection lost', 'the bank said it is overloaded', '',
  ]) assert.equal(d1FaultLine(new Error(thrown)), null, thrown);
  for (const thrown of [undefined, null, LOST, {}, { message: 5 }]) assert.equal(d1FaultLine(thrown), null);
});

test('the reader of stored files asks for the same page again after a database reset', async t => {
  const f = await brain(t);
  for (const message of [CPU, LOST]) {
    f.fail(message);
    const waits = [];
    const found = await listStoredSourceFamilies({ base: ORIGIN, adminKey: f.env.ADMIN_KEY, source: 'drive',
      retryDelaysMs: [25, 50], sleep: async ms => { waits.push(ms); } });
    assert.equal(f.fault.refused, 1);
    assert.deepEqual(waits, [25], message);
    assert.equal(found.size, 0);
  }
});

test('the check of saved mail reads again after a database reset or a full queue', async t => {
  const f = await brain(t);
  const waits = [];
  setPartReadbackSleepForTest(async ms => { waits.push(ms); });
  t.after(() => setPartReadbackSleepForTest(ms => new Promise(resolve => setTimeout(resolve, ms))));
  const read = () => readCurrentIngestParts({ base: ORIGIN, adminKey: f.env.ADMIN_KEY, source: 'gmail',
    envelopes: [{ source_id: 'fixture-message', content: 'Synthetic text' }], request: f.send });
  f.fail(CPU);
  assert.deepEqual((await read()).parts, []);
  assert.equal(f.fault.refused, 1);
  assert.deepEqual(waits, [2000]);
  // The Worker itself reads an overloaded database three times before it gives up.
  f.fail(BUSY, 3);
  assert.deepEqual((await read()).parts, []);
  assert.equal(f.fault.refused, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

test('the zone command repeats its checkpoint after a database reset', async t => {
  const f = await brain(t);
  f.raw("INSERT INTO sources (name, kind, status, created_at) VALUES ('drive', 'drive', 'ready', '2026-12-01T00:00:00Z')");
  const waits = [], notices = [];
  const run = () => requestZoneAssignmentWithRetry(() => f.admin('/api/admin/brain/zones', { source: 'drive', zone: 'private' }), {
    source: 'drive', zone: 'private', sleep: async ms => { waits.push(ms); }, onRetry: notice => notices.push(notice) });
  f.fail(CPU);
  const result = await run();
  assert.equal(f.fault.refused, 1);
  assert.equal(result.recovered, true);
  assert.equal((await result.response.json()).zone, 'private');
  assert.deepEqual(waits, [1000]);
  assert.equal(notices.length, 1);
  // A fault that a repeat cannot clear is shown at once.
  f.fail('D1_ERROR: no such table: sources');
  const refused = await run();
  assert.equal(refused.retries, 0);
  assert.equal(refused.response.status, 500);
  assert.deepEqual(JSON.parse(refused.raw), { error: 'Internal request failure' });
});

test('an operator route names the fault; the owner page and the log never carry the thrown text', async t => {
  const f = await brain(t);
  const event = reason => `crypto_boundary_failure {"boundary":"router","reason":"${reason}"}`;
  const answers = [];
  const read = async (response, status, body) => {
    const text = await response.text();
    answers.push(text);
    assert.equal(response.status, status);
    if (response.headers.get('Content-Type').startsWith('text/html')) {
      assert.equal(status, 500);
      assert.equal(body.error, LOST);
      assert.equal(text, '<!doctype html><title>Temporary database fault</title><p>' + LOST + '</p>');
    } else assert.deepEqual(JSON.parse(text), body);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  };
  const owner = await f.ownerHeaders();
  for (const [path, body] of [['/api/admin/brain/source-families', { source: 'drive' }],
    ['/api/admin/brain/zones', { source: 'drive', zone: 'private' }]]) {
    f.log.length = 0;
    f.fail(LOST);
    await read(await f.admin(path, body), 500, { error: LOST });
    assert.deepEqual(f.log, [event('storage_failed')]);
    f.log.length = 0;
    f.fail('D1_ERROR: near "private_table": syntax error');
    await read(await f.admin(path, body), 500, { error: 'Internal request failure' });
    assert.deepEqual(f.log, [event('unexpected_failure')]);
    // A full database keeps its own answer on every route.
    f.log.length = 0;
    f.fail('D1_ERROR: Exceeded maximum DB size');
    await read(await f.admin(path, body), 507, { code: 'storage_full', retryable: false, error: STORAGE_FULL });
    assert.deepEqual(f.log, []);
  }
  f.log.length = 0;
  f.control.failOn = /DELETE FROM oauth_codes/;
  const failed = f.DB.batch;
  f.DB.batch = async statements => {
    try { return await failed(statements); } catch { throw new Error(`${CPU} ${PRIVATE}`); }
  };
  await read(await f.post('/api/app/signout-all', {}, owner), 500, { error: 'Internal request failure' });
  assert.deepEqual(f.log, [event('storage_failed')]);
  assert.doesNotMatch(JSON.stringify([answers, f.log]), new RegExp(PRIVATE));
});

test('the installed 0.4.81 zone reader recognizes a transient failure without seeing database details', async t => {
  const f = await brain(t);
  f.raw("INSERT INTO sources (name, kind, status, created_at) VALUES ('drive','drive','ready','2026-12-01T00:00:00Z')");
  f.fail(CPU);
  const reply = await f.admin('/api/admin/brain/zones', { source: 'drive', zone: 'private' });
  assert.equal(f.fault.refused, 1);
  assert.equal(reply.status, 500);
  assert.match(reply.headers.get('Content-Type'), /^text\/html/);
  assert.match(reply.headers.get('Content-Security-Policy'), /default-src 'none'/);
  assert.match(reply.headers.get('Cache-Control'), /no-store/);
  assert.equal(reply.headers.get('X-Content-Type-Options'), 'nosniff');
  const text = await reply.text();
  assert.match(text, /^\s*<(?:!doctype|html|head|body)\b/i);
  assert.equal(text, '<!doctype html><title>Temporary database fault</title><p>' + CPU + '</p>');
});
