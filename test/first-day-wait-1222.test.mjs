// The first mail and Drive load of a brand-new Brain. The cloud side finishes
// its own list of stored files a little after Setup and answers "not ready"
// until then. Every name, message and file here is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdIngestRemote, cmdLoad, credentialScannerFingerprint, listStoredSourceFamilies } from '../brain.mjs';
import * as drive from '../connectors/google-drive.mjs';
import { loadState, saveState } from '../ingest/run.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { dailyRefreshIdentity } from '../operations/daily-refresh-plan.mjs';
import { sourceFamilyIndexWait, SOURCE_FAMILY_INDEX_WAIT_LIMIT_MS } from '../operations/source-family-inventory-retry.mjs';
import { evaluateFinishedBrain } from '../operations/finished-brain.mjs';
import { inventoryOwnerSourceStatus } from '../worker/src/lib/owner-source-status.js';
import { backfillSourceFamilyIndex } from '../worker/src/lib/source-family-index.js';
import { projectSourceFreshness } from '../worker/src/lib/source-inventory-merge.js';
import { sourceInventory } from '../worker/src/lib/store-d1.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { dailyFixture, fixture } from './helpers/gmail-batch-fixture.mjs';

const START = Date.parse('2026-12-22T15:00:00.000Z');
const TEXT = 'The owner kept this invented record for the next planned review and wrote down why it still matters today.';
const WAITING = 'Your Brain is still getting ready. This can take a few minutes.';

/** The real cloud code with an empty database. Its own timer finishes the list
 * of stored files after readyAfterMs. Time moves while a load waits, and by one
 * second with every receipt, so two runs never start at the same moment. */
async function newBrain(t, readyAfterMs) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const product = await createProductFixture(), waits = [], asked = [];
  t.after(() => product.close());
  const finish = async () => assert.equal((await backfillSourceFamilyIndex(product.env)).complete, true);
  const send = async (url, init) => {
    if (String(url).endsWith('/source-families')) asked.push(JSON.parse(init.body));
    return product.worker.fetch(new Request(url, { ...init, headers: { ...init.headers, 'X-Admin-Key': product.env.ADMIN_KEY } }),
      product.env, { waitUntil() {} });
  };
  return { waits, asked, send, second: () => t.mock.timers.tick(1_000),
    sleep: async ms => {
      waits.push(ms);
      t.mock.timers.tick(ms);
      if (Date.now() - START >= readyAfterMs) await finish();
    },
    finish,
    store: (source, id) => product.raw(`INSERT OR IGNORE INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,text_reliable)
      VALUES (?,?,?,'Invented record',?,?,1)`, `${source}:${id}`, source, id, Date.now(), 'a'.repeat(64)),
    receive: async receipt => {
      const response = await send('https://fixture.invalid/api/admin/brain/source-receipt', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(receipt) });
      assert.equal(response.status, 200);
      return receipt;
    },
    rows: async () => Object.fromEntries(projectSourceFreshness((await sourceInventory(product.env, { now: Date.now() })).rows)
      .map(row => [row.name, { ...row.receipt, kind: row.kind, state: row.freshness.state }])),
    neverCalledDone: async name => {
      const row = (await sourceInventory(product.env, { now: Date.now() })).rows.find(item => item.name === name);
      assert.notEqual(inventoryOwnerSourceStatus(row).tier, 'ok', 'the Brain page does not call it up to date');
      const { missing } = evaluateFinishedBrain({ corpora: {} }, { sources: { complete: true, sources: [row] } });
      assert.ok(missing.some(gap => gap.code === 'source_not_loaded'), 'and Setup does not call it loaded');
    } };
}

const firstMail = (t, { mail, readyAfterMs }, check) => fixture(async f => {
  const cloud = await newBrain(t, readyAfterMs), lines = [], failures = [], accept = f.respond;
  let delivered = 0;
  const deliver = async () => { while (delivered < f.receipts.length) await cloud.receive(f.receipts[delivered++]); };
  f.receipts.push = function (receipt) { cloud.second(); return Array.prototype.push.call(this, receipt); };
  const { history_id: _none, ...state } = f.state();
  f.setState(state);
  f.ids = f.ids.slice(0, mail);
  f.inventory = args => listStoredSourceFamilies(args);
  f.providerFetch = cloud.send;
  f.respond = async docs => { await deliver(); for (const doc of docs) cloud.store('gmail', doc.source_id); return accept(docs); };
  f.options = { brainReadySleep: cloud.sleep };
  const update = () => dailyFixture(f, { get now() { return Date.now(); } }, { log: line => lines.push(String(line)),
    writeFailureLog: row => failures.push(row), readFreshness: async () => { await deliver(); return cloud.rows(); } });
  const daily = await update();
  await check({ f, cloud, lines, failures, update, daily, source: daily.sources[0] });
});

async function driveHome(t, { files, readyAfterMs, state = {}, changes = [] }) {
  const cloud = await newBrain(t, readyAfterMs), stored = new Map();
  const folder = { id: 'approved', name: 'approved', mimeType: drive.FOLDER_MIME, parents: [], trashed: false };
  const listed = Array.from({ length: files }, (_, i) => ({ id: `made-up-${i}`, name: `made-up-${i}.txt`, mimeType: 'text/plain',
    parents: ['approved'], size: String(TEXT.length), modifiedTime: '2026-12-01T12:00:00.000Z', trashed: false }));
  const google = { attempts: 1, fetchImpl: async input => {
    const url = new URL(input), id = decodeURIComponent(url.pathname.split('/').at(-1));
    if (id === 'startPageToken') return Response.json({ startPageToken: 'first' });
    if (id === 'changes') return Response.json({ changes: url.searchParams.get('pageToken') === 'first'
      ? changes.map(index => ({ fileId: listed[index].id, file: listed[index] })) : [], newStartPageToken: 'live' });
    if (id === 'files') return Response.json({ files: listed });
    if (url.searchParams.get('alt') === 'media') return new Response(TEXT);
    return Response.json([folder, ...listed].find(file => file.id === id));
  } };
  const connector = { ...drive,
    startPageToken: (get, more) => drive.startPageToken(get, { ...more, ...google }),
    getFileMetadata: (get, id, more) => drive.getFileMetadata(get, id, { ...more, ...google }),
    listChangePage: (get, token, more) => drive.listChangePage(get, token, { ...more, ...google }),
    listFolderPage: (get, page) => drive.listFolderPage(get, { ...page, opts: { ...page.opts, ...google } }),
    changeScope: (get, file, policy) => drive.changeScope(get, file, { ...policy, opts: { ...policy.opts, ...google } }),
    toEnvelope: (get, file, config, more) => drive.toEnvelope(get, file, config, { ...more, ...google }) };
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'first-day-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.manifest.json'), statePath = join(home, '.brain-ingest-drive.json'), receipts = [], sent = [], output = [];
  const manifest = { brain: { domain: 'fixture.invalid' }, corpora: { google_drive: { enabled: true, root_folder_ids: ['approved'] } },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } } };
  writeFileSync(path, JSON.stringify(manifest));
  saveState(statePath, { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint(true), ...state });
  t.mock.method(globalThis, 'fetch', cloud.send);
  for (const name of ['log', 'warn']) t.mock.method(console, name, (...line) => output.push(line.join(' ')));
  const options = { drive: connector, getAccessToken: async () => 'example', resolveBaseUrl: async () => 'https://fixture.invalid',
    resolveAdminKey: () => 'example', verifyDriveIncrementalWorker: async () => {}, withSourceIngestLock: async (_input, work) => work({ assertOwned() {} }),
    listOwnerRemovedFamilies: async () => new Set(), readDriveFamily: async ({ id }) => stored.has(`drive:${id}`),
    readCurrentIngestParts: async ({ envelopes, proof }) => ({ parts: (envelopes || proof.parts).filter(part => stored.has(`drive:${part.source_id}`)),
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    sendBatches: async ({ groups, onResult }) => {
      const tally = { created: 0, updated: 0, unchanged: 0, failed: 0, refused: 0 };
      for (const item of groups.flat()) {
        const uid = `drive:${item.envelope.source_id}`, status = stored.has(uid) ? 'unchanged' : 'created';
        cloud.store('drive', item.envelope.source_id);
        stored.set(uid, item.envelope); sent.push(uid); tally[status]++; onResult?.(item, { status });
      }
      return tally;
    },
    postSourceReceipt: async (_base, _key, receipt) => { cloud.second(); receipts.push(receipt); return cloud.receive(receipt); },
    write: line => output.push(line), brainReadySleep: cloud.sleep };
  const load = (more = {}) => cmdLoad(path, { flags: { only: 'google_drive' }, lifecycleLockHeld: true, log() {},
    probes: { google_drive: async () => ({ connected: true }) },
    commands: { ingestRemote: (m, p, f, o) => cmdIngestRemote(m, p, f, { ...o, ...options }) }, ...more });
  return { cloud, stored, sent, receipts, output, home, path, manifest, load, state: () => loadState(statePath, { strict: true }) };
}

async function firstDrive(t, input) {
  const h = await driveHome(t, input), lines = [], failures = [];
  const plan = { ready: true, enabled: true, identity: dailyRefreshIdentity(h.manifest, 'uid:1000'), max_runtime_minutes: 45, manifest_path: h.path,
    sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'], class: 'machine-pull', owner: 'daily-task', status: 'ready' }] };
  const update = () => runDailyRefreshCli(h.path, { home: h.home, log: line => lines.push(String(line)), buildPlan: async () => plan, now: () => new Date(),
    ensureBrainDirectoryAccess() {}, readUpdateTransaction: () => null, acquireLock: () => ({ assertOwned() {}, release() {} }), writeReceipt() {},
    writeFailureLog: row => failures.push(row), readFreshness: h.cloud.rows,
    runSource: async (_source, lease) => h.load({ allowPartialRefresh: true, ingestDeadlineAt: lease.deadlineAt, dailyRecent: lease.dailyRecent }) });
  const daily = await update();
  return { ...h, lines, failures, update, daily, source: daily.sources[0] };
}

for (const mail of [3, 0]) {
  test(`the first mail load waits for a new Brain and then finishes (${mail} messages)`, t => firstMail(t, { mail, readyAfterMs: 35_000 },
    ({ f, cloud, daily, source, lines }) => {
      assert.deepEqual(cloud.waits, [10_000, 10_000, 10_000, 10_000], 'it asks again every ten seconds, in the same run');
      assert.equal(f.stored.size, mail);
      assert.equal(new Set(f.calls.flat()).size, f.calls.flat().length, 'nothing is sent twice');
      assert.deepEqual([daily.status, source.status], ['complete', 'complete'], lines.join('\n'));
      assert.ok(f.receipts.every(receipt => receipt.status !== 'error'), 'a wait is never written down as a failure');
    }));

  test(`the first Drive load waits for a new Brain and then finishes (${mail} files)`, async t => {
    // Longer than one Drive window, so the wait must not use the window up.
    const h = await firstDrive(t, { files: mail, readyAfterMs: 75_000 });
    assert.equal(h.stored.size, mail);
    assert.equal(h.cloud.waits.length, mail ? 8 : 0, 'an empty folder needs no list');
    assert.equal(new Set(h.sent).size, h.sent.length, 'nothing is sent twice');
    assert.deepEqual([h.daily.status, h.source.status], ['complete', 'complete'], h.lines.join('\n'));
    assert.ok(h.receipts.every(receipt => receipt.status !== 'error'), 'a wait is never written down as a failure');
    if (mail) assert.match(h.output.filter(line => line.startsWith('Drive window')).at(1), /3 added/, 'the same window goes on after the wait');
  });
}

const NOT_READY = { mail: 'Catching up: Gmail is waiting because your Brain is still getting ready. The next update will try again.',
  drive: 'Catching up: Google Drive is waiting because your Brain is still getting ready. The next update will try again.' };

test('a Brain that is not ready in time leaves a calm word and tries mail again at the next update', t => firstMail(t, { mail: 3, readyAfterMs: Infinity },
  async ({ f, cloud, lines, daily, source, failures, update }) => {
    assert.equal(cloud.waits.length, 5, 'the wait ends with the time this source has');
    assert.equal(f.calls.length, 0);
    assert.deepEqual([daily.status, source.status, source.reason_code], ['partial', 'deferred', 'brain_getting_ready']);
    assert.deepEqual(lines, ['Daily update: Catching up.', NOT_READY.mail]);
    assert.ok(f.receipts.every(receipt => receipt.status !== 'error' && receipt.provider_check_complete !== true), 'not a failure and not a finished check');
    assert.equal(f.state().history_id, undefined, 'the mail position waits too');
    assert.equal(JSON.stringify(failures).includes('entry-'), false);
    await cloud.neverCalledDone('gmail');
    // A mail run between two daily updates reads the same calm stop.
    const { result } = await f.once();
    assert.deepEqual([result.gmail_yielded_to_daily, result.brain_getting_ready, result.complete], [true, true, false]);
    await cloud.finish();
    const next = await update();
    assert.deepEqual([next.status, next.sources[0].status, f.stored.size], ['complete', 'complete', 3], lines.join('\n'));
  }));

test('a Brain that is not ready in time leaves a calm word and tries Drive again at the next update', async t => {
  const h = await firstDrive(t, { files: 3, readyAfterMs: Infinity });
  assert.equal(h.cloud.waits.length * 10_000, SOURCE_FAMILY_INDEX_WAIT_LIMIT_MS, 'one wait for the whole source, not one for every window');
  assert.equal(h.sent.length, 0);
  assert.deepEqual([h.daily.status, h.source.status, h.source.reason_code], ['partial', 'deferred', 'brain_getting_ready']);
  assert.deepEqual(h.lines, ['Daily update: Catching up.', NOT_READY.drive]);
  assert.ok(h.receipts.every(receipt => receipt.status !== 'error' && receipt.provider_check_complete !== true), 'not a failure and not a finished check');
  assert.equal(h.state().drive_first_load[0].walk.page.files.length, 3, 'the page that was read is kept');
  await h.cloud.neverCalledDone('drive');
  await h.cloud.finish();
  h.lines.length = 0;
  const next = await h.update();
  assert.deepEqual([next.status, next.sources[0].status, h.stored.size], ['complete', 'complete', 3], h.lines.join('\n'));
});

test('a load started by hand ends calmly too, without turning in circles', async t => {
  const h = await driveHome(t, { files: 3, readyAfterMs: Infinity });
  for (let run = 1; run <= 2; run++) {
    const result = await h.load();
    assert.equal(h.cloud.waits.length, run * 18);
    assert.equal(result.entries[0].status, 'partial');
    assert.equal(h.output.filter(line => line.includes(WAITING)).length, run, 'said once in every run');
  }
});

test("Setup's first three files wait for the new Brain", async t => {
  const h = await driveHome(t, { files: 5, readyAfterMs: 75_000 });
  await h.load({ flags: { only: 'google_drive', limit: '3' }, installerGoogleSample: true });
  assert.equal(h.stored.size, 3);
  assert.equal(h.cloud.waits.length, 8);
});

test('a Brain that already has its files keeps loading new ones while its list is prepared', async t => {
  const h = await driveHome(t, { files: 2, readyAfterMs: Infinity, changes: [1],
    state: { sync_token: 'first', drive_first_load: [{ id: 'approved', shallow: false, checked: 1 }] } });
  await h.load();
  assert.deepEqual(h.sent, ['drive:made-up-1']);
  assert.deepEqual(h.cloud.waits, []);
});

test('only the "not ready" answer is waited for, and never without an end', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const waits = [], said = [];
  const sleep = async ms => { waits.push(ms); t.mock.timers.tick(ms); };
  const notReady = () => Object.assign(new Error('not ready'), { code: 'family_index_not_ready' });
  const make = more => sourceFamilyIndexWait({ now: Date.now, sleep, onWait: () => said.push(1), ...more });
  for (const error of [new Error('other'), Object.assign(new Error('other'), { code: 'unpageable_family_identity' }), undefined]) {
    const wait = make();
    assert.equal(await wait.again(error), false);
    assert.equal(wait.ended, false);
  }
  assert.deepEqual([waits.length, said.length], [0, 0]);
  const wait = make();
  let asked = 0;
  while (await wait.again(notReady())) assert.ok(++asked < 100);
  assert.deepEqual([asked, said.length, wait.ended], [18, 1, true]);
  assert.equal(await wait.again(notReady()), false, 'the time is shared by the whole run');
  const late = notReady();
  assert.equal(await make().again(late, Date.now() + 10_000), false, "the run's own end comes first");
  assert.equal(late.reason, 'requestDeadline');
  // A clock that stands still must not turn the wait into an endless loop.
  const frozen = sourceFamilyIndexWait({ now: () => 0, sleep: async () => {} });
  let turns = 0;
  while (await frozen.again(notReady())) assert.ok(++turns < 100);
  assert.equal(turns, 18);
  const daily = make({ stop: () => true });
  assert.equal(await daily.again(notReady()), false, 'another update that is waiting goes first');
  const old = [[400, { error: 'unknown field' }], [401, { error: 'refused' }], [409, { code: 'unpageable_family_identity' }],
    [200, { source: 'gmail', families: [], next_cursor: null }], [409, { code: 'family_index_not_ready' }]];
  const codes = [];
  for (const [status, body] of old) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(body, { status }));
    await assert.rejects(listStoredSourceFamilies({ base: 'https://fixture.invalid', adminKey: 'example', source: 'gmail', requireIndexed: true }),
      error => { codes.push(error.code ?? null); return /completed family projection and a matching Worker/u.test(error.message); });
  }
  assert.deepEqual(codes, [null, null, null, null, 'family_index_not_ready'], 'an older cloud version or a refused key still stops at once');
});
