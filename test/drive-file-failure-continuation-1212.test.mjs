import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad } from '../brain.mjs';
import { driveIncrementalCommand, driveIncrementalStatus } from '../operations/drive-incremental.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { freshnessReport } from '../worker/src/lib/store-d1.js';

// DRIVEFAIL-1212. One permanently unreadable Drive file must not turn a
// bounded, still-progressing daily check into a failed source. Synthetic
// state only: transport, clock, writer and database are all injected.
const NOW = Date.parse('2026-12-11T16:20:00Z');
const DAY = 86400_000;
const iso = ms => new Date(ms).toISOString();
globalThis.fetch = async () => { throw new Error('network forbidden'); };

function fixture({ proofs = 150, feedFailure = null, readMs = 0 } = {}) {
  let clock = NOW;
  const accepted = Array.from({ length: proofs }, (_, i) => `saved-${String(i).padStart(4, '0')}`);
  const state = { version: 1, sync_token: 'before',
    done: Object.fromEntries(accepted.map(id => [`drive:${id}`, 'accepted'])),
    drive_accepted_parts: Object.fromEntries(accepted.map(id => [`drive:${id}`,
      { revision: 'accepted', policy_fingerprint: 'synthetic-policy', parts: [{ source_id: id }] }])),
    drive_failures: {
      'drive:media': { id: 'media', name: 'media', code: 'unsupported_extension', retryable: false,
        reason: 'Synthetic unsupported file type' },
      'drive:corrupt': { id: 'corrupt', name: 'corrupt', code: 'extraction_refused', failure_class: 'parse',
        retryable: false, reason: 'Synthetic unreadable document' },
    } };
  const receipts = [], sent = [], windows = [];
  const args = { state, sourceName: 'drive', policy: { rootFolderIds: ['approved'] }, policyFingerprint: 'synthetic-policy',
    save() {}, now: () => clock, deadlineAt: NOW + 60_000,
    flags: {}, display: String, write: line => { if (line.startsWith('Drive window ')) windows.push(line); },
    getToken: async () => 'synthetic',
    scannerOn: true, scannerFingerprint: 'synthetic-scanner', sanitize: value => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; },
    readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => {
      clock += readMs;
      return { parts: envelopes || proof.parts,
        database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } };
    },
    drive: { FOLDER_MIME: 'folder',
      listChangePage: async (_get, token) => {
        if (feedFailure) throw Object.assign(new Error('synthetic feed stop'), feedFailure);
        return token === 'before'
          ? { changes: [{ fileId: 'fresh' }], nextToken: 'after', terminal: true }
          : { changes: [], nextToken: token, terminal: true };
      },
      getFileMetadata: async (_get, id) => ({ id, name: id, mimeType: id === 'approved' ? 'folder' : 'text/plain', parents: ['approved'] }),
      changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => `version-${file.id}`,
      isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => ({ version: `version-${file.id}`, envelope: { source_type: 'drive', source_id: file.id,
        title: 'Synthetic record', content: 'A synthetic approved record with enough text for the normal batching boundary.', metadata: {} } }),
    },
    receipt: async value => receipts.push(value),
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item, { status: 'created' }); }
      return { created: groups.flat().length };
    },
  };
  return { state, receipts, sent, windows, args, run: () => driveIncrementalCommand(args) };
}

async function daily(t, h) {
  const product = await createProductFixture();
  t.after(() => product.close());
  const NativeDate = Date;
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [h.args.now() + 1000])); }
    static now() { return h.args.now() + 1000; }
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
    const rows = (await post('/api/admin/brain/sources', {})).sources;
    const row = rows.find(row => row.name === 'drive');
    return { drive: { ...row, ...row.receipt, state: row.freshness.state } };
  };
  let run = 0;
  h.args.receipt = async receipt => {
    h.receipts.push(receipt);
    await post('/api/admin/brain/source-receipt', { ...receipt, run_id: `current-${run}` });
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drive-file-failure-')));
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
    readFreshness: inventory, now: () => new Date(h.args.now()),
  });
  const freshness = (await freshnessReport(product.env, { now: h.args.now() })).sources.find(source => source.name === 'drive');
  return { source: result.sources[0], failures, runs: () => run, freshness, row: (await inventory()).drive };
}

test('an unreadable file is reported while the bounded Drive check finishes across windows', async t => {
  // A quiet feed now spends the window's remaining time checking saved files.
  // Force three windows inside the same one-minute overall deadline.
  const h = fixture({ readMs: 200 });
  h.args.limits = { timeBudgetMs: 12_000 };
  const d = await daily(t, h);
  assert.equal(d.runs(), 3, 'the saved-progress check continued instead of stopping at its first window');
  assert.deepEqual(h.sent, ['fresh'], 'the new file landed');
  assert.equal(d.source.status, 'partial');
  assert.equal(d.source.check_verified, true);
  assert.equal(d.source.freshness_advanced, true);
  assert.match(d.source.reason, /feed caught up; 1 files need attention/);
  assert.ok(!d.failures.some(record => record.issue_code === 'UNKNOWN'), 'no failed-sweep record');
  assert.equal(d.freshness.state, 'review', 'needs review, not broken');
  // Checkpoints measure accepted work only; the terminal check publishes the tally.
  const closed = h.receipts.filter(receipt => receipt.status !== 'indexing');
  assert.deepEqual(closed.map(receipt => receipt.status), ['ready', 'ready', 'error']);
  assert.ok(closed.slice(0, 2).every(receipt => receipt.checkpoint_pending === true && receipt.provider_check_complete === false));
  assert.equal(closed[2].docs_failed, 1, 'the unreadable file stays counted');
  assert.equal(closed[2].docs_refused, 1, 'the unsupported file stays counted');
  assert.equal(closed[2].failure_evidence.error_class, 'file_attention');
  const status = driveIncrementalStatus(h.state);
  assert.equal(status.failures.length, 1);
  assert.equal(status.set_aside_items.length, 1);
  assert.equal(h.state.drive_incremental_last_run.complete, false, 'an unreadable file never certifies full coverage');
});

test('unsupported files alone leave the Drive check complete', async t => {
  const h = fixture();
  delete h.state.drive_failures['drive:corrupt'];
  const d = await daily(t, h);
  assert.equal(d.source.status, 'complete');
  assert.equal(d.source.docs_refused, 1, 'the set-aside file is still reported');
  assert.equal(h.receipts.at(-1).status, 'ready');
  assert.equal(h.state.drive_incremental_last_run.complete, true);
  assert.deepEqual(d.failures, []);
});

test('a provider failure still fails the source beside the same unreadable file', async t => {
  const h = fixture({ feedFailure: { status: 500 } });
  const d = await daily(t, h);
  assert.equal(d.runs(), 1);
  assert.equal(d.source.status, 'failed');
  assert.equal(h.receipts.at(-1).status, 'error');
  assert.equal(h.state.drive_incremental_last_run.more_history, false);
  assert.equal(d.freshness.state, 'broken');
});

test('an unconfirmed database copy still holds the checkpoint', async t => {
  const h = fixture();
  h.state.drive_restore_pending = { 'drive:lost': { id: 'lost', reason: 'current_database_unconfirmed' } };
  h.args.drive.toEnvelope = async (_get, file) => {
    if (file.id === 'lost') throw new Error('synthetic unreadable item');
    return { version: `version-${file.id}`, envelope: { source_type: 'drive', source_id: file.id,
      title: 'Synthetic record', content: 'A synthetic approved record with enough text for the normal batching boundary.', metadata: {} } };
  };
  const result = await h.run();
  assert.equal(result.recovery_pending, 1);
  assert.equal(result.more_history, false);
  assert.equal(h.receipts.at(-1).status, 'error');
});
