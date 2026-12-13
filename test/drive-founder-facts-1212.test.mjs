import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad } from '../brain.mjs';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { recordUnreadInput } from '../ingest/unread-inputs.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { freshnessReport } from '../worker/src/lib/store-d1.js';

// DRIVEFAIL-1212. One synthetic Drive source at the field shape: 6271 files
// set aside, 36 failed, more saved files than one bounded window can re-check.
// The daily check must finish and keep every count. Transport, clock, writer
// and database are injected; nothing here reads a real account.
const NOW = Date.parse('2026-12-11T16:20:00Z');
const DAY = 86400_000;
const REFUSED = 6271, FAILED = 36, POLICY = 'synthetic-policy';
const iso = ms => new Date(ms).toISOString();
const pad = i => String(i).padStart(4, '0');
const unreadRevision = version => JSON.stringify([version, POLICY, false, undefined]);
globalThis.fetch = async () => { throw new Error('network forbidden'); };

// genuine: files that cannot be read (extraction refused).
// replay: files set aside earlier whose unchanged revision appears in the feed again.
// held: files an earlier replay already relabelled as a generic unread hold.
function fixture({ genuine = 0, replay = 0, held = 0 } = {}) {
  assert.equal(genuine + replay + held, FAILED);
  const state = { version: 1, sync_token: 'before', done: {}, drive_accepted_parts: {}, drive_failures: {} };
  for (let i = 0; i < 150; i++) {
    const id = `saved-${pad(i)}`;
    state.done[`drive:${id}`] = 'accepted';
    state.drive_accepted_parts[`drive:${id}`] = { revision: 'accepted', policy_fingerprint: POLICY, parts: [{ source_id: id }] };
  }
  const setAside = id => ({ id, name: `${id}.mp4`, code: 'non_text_media', retryable: false,
    version: `version-${id}`, reason: 'Synthetic media carries no text' });
  for (let i = 0; i < REFUSED; i++) state.drive_failures[`drive:media-${pad(i)}`] = setAside(`media-${pad(i)}`);
  const replayed = Array.from({ length: replay }, (_, i) => `media-again-${pad(i)}`);
  for (const id of replayed) state.drive_failures[`drive:${id}`] = setAside(id);
  for (let i = 0; i < genuine; i++) {
    const id = `corrupt-${pad(i)}`;
    state.drive_failures[`drive:${id}`] = { id, name: `${id}.pdf`, code: 'extraction_refused', failure_class: 'parse',
      retryable: false, version: `version-${id}`, reason: 'Synthetic unreadable document' };
  }
  for (let i = 0; i < held; i++) {
    const id = `media-held-${pad(i)}`;
    recordUnreadInput(state, `drive:${id}`, unreadRevision(`version-${id}`), { skip: setAside(id) }, NOW - DAY);
    state.drive_failures[`drive:${id}`] = { ...setAside(id), code: 'unread_input_held',
      reason: 'Contents remain unread. Supply a copy in a supported readable format.' };
  }
  let clock = NOW;
  const receipts = [], sent = [], downloads = [];
  const media = id => id.startsWith('media-');
  const args = { state, sourceName: 'drive', policy: { rootFolderIds: ['approved'] }, policyFingerprint: POLICY,
    save() {}, now: () => clock, deadlineAt: NOW + 60_000, flags: {}, display: String, write() {},
    getToken: async () => 'synthetic',
    scannerOn: true, scannerFingerprint: 'synthetic-scanner', sanitize: value => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; },
    readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    drive: { FOLDER_MIME: 'folder',
      listChangePage: async (_get, token) => token === 'before'
        ? { changes: [...replayed, 'fresh'].map(fileId => ({ fileId })), nextToken: 'after', terminal: true }
        : { changes: [], nextToken: token, terminal: true },
      getFileMetadata: async (_get, id) => ({ id, name: media(id) ? `${id}.mp4` : id,
        mimeType: id === 'approved' ? 'folder' : media(id) ? 'video/mp4' : 'text/plain', parents: ['approved'] }),
      changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => `version-${file.id}`,
      isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => {
        downloads.push(file.id);
        if (media(file.id)) return { skip: { code: 'non_text_media', reason: 'Synthetic media carries no text' } };
        return { version: `version-${file.id}`, envelope: { source_type: 'drive', source_id: file.id,
          title: 'Synthetic record', content: 'A synthetic approved record with enough text for the normal batching boundary.', metadata: {} } };
      },
    },
    receipt: async value => receipts.push(value),
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item, { status: 'created' }); }
      return { created: groups.flat().length };
    },
  };
  return { state, receipts, sent, downloads, args, run: () => driveIncrementalCommand(args) };
}

async function daily(t, h) {
  const product = await createProductFixture();
  t.after(() => product.close());
  const NativeDate = Date;
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [NOW + 1000])); }
    static now() { return NOW + 1000; }
  };
  t.after(() => { globalThis.Date = NativeDate; });
  const post = async (path, body) => {
    const response = await product.post(path, body, { 'X-Admin-Key': product.env.ADMIN_KEY });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const prior = iso(NOW - DAY);
  await post('/api/admin/brain/source-expectation', { source: 'drive', kind: 'drive', expected_refresh_seconds: 86400 });
  await post('/api/admin/brain/source-receipt', { source: 'drive', kind: 'drive', status: 'ready', lane: 'incremental',
    run_id: 'prior', started_at: prior, completed_at: prior, walk_complete: true, complete_sweep: true, provider_check_complete: true,
    files_seen: 1, docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_failed: 0, docs_refused: 0 });
  const inventory = async () => {
    const compact = await post('/api/admin/brain/sources', { mode: 'freshness' });
    assert.equal(compact.kind, 'source_freshness');
    const rows = compact.sources;
    const row = rows.find(row => row.name === 'drive');
    return { drive: { ...row, ...row.receipt, state: row.freshness.state } };
  };
  let run = 0;
  h.args.receipt = async receipt => {
    h.receipts.push(receipt);
    await post('/api/admin/brain/source-receipt', { ...receipt, run_id: `current-${run}` });
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drive-founder-facts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ brain: { domain: 'owner.invalid' },
    corpora: { google_drive: { enabled: true, root_folder_ids: ['approved'] } } }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const failures = [];
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'v1-drivefail' }, max_runtime_minutes: 45,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    writeFailureLog: record => failures.push(record),
    runSource: async () => {
      run++;
      return cmdLoad(manifestPath, { flags: { only: 'google_drive' }, lifecycleLockHeld: true,
        allowPartialRefresh: true, log() {}, probes: { google_drive: async () => ({ connected: true }) },
        commands: { ingestRemote: () => h.run() } });
    },
    readFreshness: inventory, now: () => new Date(NOW),
  });
  const freshness = (await freshnessReport(product.env, { now: NOW })).sources.find(source => source.name === 'drive');
  const last = h.receipts.at(-1);
  const observed = { windows: run, daily: result.sources[0].status, freshness: freshness.state,
    receipt: last.status, refused: last.docs_refused, failed: last.docs_failed,
    sweep_error: failures.some(record => /not a successful sweep/.test(record.detail || '')),
    issue_code: failures[0]?.issue_code ?? null, sent: h.sent.length, downloads: h.downloads.length };
  // One line per scenario so base and patched trees can be compared directly.
  process.stderr.write(`FIXTURE ${t.name} ${JSON.stringify(observed)}\n`);
  return { observed, source: result.sources[0], failures };
}

const finished = ({ observed, source }) => {
  assert.equal(observed.sweep_error, false, 'no "not a successful sweep" record');
  assert.notEqual(observed.daily, 'failed');
  assert.notEqual(observed.freshness, 'broken');
  assert.equal(source.check_verified, true, 'the bounded check reached its end');
  assert.equal(observed.sent, 1, 'only the one new readable file was ingested');
};

test('genuine: 36 unreadable files beside 6271 set aside', async t => {
  const h = fixture({ genuine: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.daily, 'partial');
  assert.equal(d.source.freshness_advanced, true);
  assert.equal(d.observed.refused, REFUSED);
  assert.equal(d.observed.failed, FAILED, 'every unreadable file stays counted');
  assert.equal(d.observed.freshness, 'review');
});

test('replay: 36 unchanged set-aside files appear in the feed again', async t => {
  const h = fixture({ replay: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.refused, REFUSED + FAILED, 'a replay keeps the known set-aside reason');
  assert.equal(d.observed.failed, 0, 'a replay adds no failure');
  assert.equal(d.observed.daily, 'complete');
  assert.equal(d.observed.downloads, 1, 'no set-aside file was downloaded again');
});

test('held: 36 set-aside files already relabelled by an earlier replay', async t => {
  const h = fixture({ held: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.refused, REFUSED + FAILED, 'current metadata restores the set-aside reason');
  assert.equal(d.observed.failed, 0);
  assert.equal(d.observed.daily, 'complete');
  assert.equal(d.observed.downloads, 1, 'no held file was downloaded again');
});
