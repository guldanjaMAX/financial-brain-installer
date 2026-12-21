import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdLoad } from '../brain.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveIncrementalCommand, runDriveIncremental } from '../operations/drive-incremental.mjs';
import { syncDriveFirstLoad } from '../operations/drive-repair.mjs';

const policy = { rootFolderIds: Array.from({ length: 11 }, (_, i) => 'folder-' + i) };
function backlog() {
  const state = {
    sync_token: 'before', done: { 'drive:held': 'accepted' },
    drive_first_load: policy.rootFolderIds.slice(0, 2).map(id => ({ id, shallow: false, checked: 1627 })),
    drive_restore_pending: Object.fromEntries(Array.from({ length: 325 }, (_, i) =>
      ['drive:restore-' + i, { id: 'restore-' + i, reason: 'current_database_unconfirmed' }])),
    // One of the 325 is already held for owner recovery, leaving 324 eligible.
    drive_failures: { 'drive:restore-99': { id: 'restore-99', code: 'extraction_refused',
      retry_class: 'owner_recovery', retryable: false, failure_class: 'parse' } },
  };
  syncDriveFirstLoad(state, policy, () => {});
  return state;
}

for (const stall of [false, true]) test(stall
  ? 'an unchanged Drive checkpoint stops the daily loop with partial coverage and time left'
  : '325 unconfirmed restores and 2 of 11 folders allow a recent addition and more daily windows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-windows-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
  const state = backlog(), windows = [], receipts = [], writes = [];
  const save = () => writeFileSync(join(dir, '.brain-ingest-drive.json'), JSON.stringify(state));
  save();
  const start = Date.parse('2026-12-01T12:00:00Z');
  let clock = start;
  const drive = {
    FOLDER_MIME: 'folder', changeScope: () => ({ inScope: true }), folderPathFor: () => '',
    exclusionReason: () => null, driveVersion: () => 'v1', isPermanentFileFailure: () => false,
    getFileMetadata: (_, id) => ({ id, name: id, mimeType: id.startsWith('folder-') ? 'folder' : 'text/plain' }),
    listChangePage: (_, token) => ({ nextToken: 'current', terminal: true, changes: token === 'before'
      ? [{ fileId: 'held', removed: true }, { fileId: 'check', removed: true }, { fileId: 'recent' }] : [] }),
    listFolderPage(_, { pageToken }) {
      if (stall && pageToken) throw Object.assign(new Error('Folder budget spent'), { reason: 'requestDeadline' });
      return { files: [], nextToken: pageToken ? 'page-3' : 'page-2' };
    },
    toEnvelope: (_, file) => ({ version: 'v1', envelope: { source_type: 'drive', source_id: file.id,
      title: 'Synthetic record', content: 'Synthetic text for the bounded Drive writer.', metadata: {} } }),
  };
  async function ingest(lease) {
    const result = await driveIncrementalCommand({
      drive, state, save, sourceName: 'drive', policy, policyFingerprint: 'fixture', flags: {},
      now: () => clock, dailyRecent: lease.dailyRecent, deadlineAt: lease.deadlineAt, limits: { maxPages: 1 },
      write() {}, display: String, receipt: row => receipts.push(row), firstLoadInventory: () => new Set(),
      readStoredFamilies(uids) {
        // A folder page can advance without a single file before inventory spends the window.
        if (windows.length === 1 || (stall && windows.length > 1)) clock += 60_000;
        return new Set(uids);
      },
      batchStream, splitOversized, sanitize: value => value, refusalOf: () => null,
      acknowledgeOcr() {}, rememberFamily() {}, rememberAccepted(s, item) { s.done[item.stateKey] = item.hash; },
      readDriveFamily: () => true,
      readCurrentParts: ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
        database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
      sendBatches({ groups, onResult }) {
        for (const item of groups.flat()) { writes.push(item.envelope.source_id); onResult(item, { status: 'created' }); }
        return { created: groups.flat().length };
      },
    });
    windows.push(result);
    if (!stall && windows.length === 3) clock = lease.deadlineAt;
    return result;
  }
  const daily = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'drive-test' }, manifest_path: manifest, max_runtime_minutes: 3,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    now: () => new Date(clock), acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: () => ({}),
    runSource: (source, lease) => cmdLoad(manifest, {
      flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
      probes: { google_drive: () => ({ connected: true }) },
      commands: { ingestRemote: () => ingest(lease) },
    }),
  });
  assert.equal(windows[0].recent_pass, true);
  assert.equal(windows[0].created, 1);
  assert.equal(writes[0], 'recent');
  assert.equal(state.sync_token, 'current');
  assert.equal(windows[0].recovery_pending, 324);
  assert.deepEqual(windows[1].first_load, { complete: 2, total: 11, checked: 3254 });
  assert.equal(windows[1].pages, 0);
  assert.equal(windows[1].retryable_failures, 0);
  assert.equal(windows[1].more_history, true);
  assert.equal(windows.length, 3);
  assert.equal(windows[2].recovery_pending, stall ? 324 : 314);
  assert.equal(state.drive_first_load[2].walk.folders[0].page_token, stall ? 'page-2' : 'page-3');
  if (stall) assert.ok(clock < start + 180_000);
  assert.ok(windows.every(w => w.more_history && !w.complete && !w.drive_feed_checked && !w.review_required));
  const saved = receipts.filter(r => r.status !== 'indexing');
  assert.equal(saved.length, windows.length);
  assert.ok(saved.every(r =>
    r.status === 'ready' && r.checkpoint_pending && !r.provider_check_complete && !r.issue_code));
  assert.equal(daily.status, 'partial');
  assert.equal(daily.sources[0].status, 'deferred');
  assert.equal(daily.sources[0].reason_code, 'drive_continuation_budget');
  assert.equal(daily.sources[0].windows_completed, 3);
  assert.equal(state.done['drive:held'], 'accepted');
  assert.equal(state.drive_pending_removals['drive:held'].reason, 'removed_or_access_lost');
  assert.equal(state.drive_pending_removals['drive:held'].resolution, undefined);
});

test('a pending removal protects its copy while a later addition passes through', async () => {
  const state = { sync_token: 'before', done: { 'drive:held': 'accepted' } };
  const writes = [];
  const result = await runDriveIncremental({ state, sourceName: 'drive', policy: {}, save() {},
    drive: { FOLDER_MIME: 'folder', getFileMetadata: (_, id) => ({ id, mimeType: 'text/plain' }),
      changeScope: () => ({ inScope: true }), folderPathFor: () => '', exclusionReason: () => null,
      listChangePage: () => ({ changes: [{ fileId: 'held', removed: true }, { fileId: 'new' }],
        nextToken: 'current', terminal: true }) },
    processFile(file) { writes.push(file.id); return { created: 1 }; } });
  assert.deepEqual(writes, ['new']);
  assert.equal(result.review_required, true);
  assert.equal(result.complete, false);
  assert.equal(result.drive_feed_checked, true);
  assert.equal(state.done['drive:held'], 'accepted');
  assert.equal(state.drive_pending_removals['drive:held'].resolution, undefined);
});

for (const cause of ['retryable restore', 'decision recheck']) test(cause + ' still blocks queued recovery', async () => {
  const state = backlog();
  state.drive_retry_feed_pending = true;
  if (cause === 'retryable restore') state.drive_failures['drive:restore-1'] = { id: 'restore-1', retryable: true };
  else state.drive_pending_removals = { 'drive:check': { id: 'check', reason: 'removed_or_access_lost' } };
  const result = await runDriveIncremental({ state, sourceName: 'drive', policy: {}, save() {},
    drive: { listChangePage: () => ({ changes: [], nextToken: 'current', terminal: true }) },
    readStoredFamilies() { throw new Error('Inventory unavailable'); } });
  assert.ok(result.recovery_pending > 0);
  if (cause === 'retryable restore') assert.ok(result.retryable_failures > 0);
  else assert.ok(state.drive_removal_recheck_error);
  assert.equal(result.more_history, false);
  assert.equal(result.drive_feed_checked, false);
  assert.equal(result.complete, false);
});

test('saved first-load entries earn another daily window without clearing unrelated write retries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-continuation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
  const source = { key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
    class: 'machine-pull', owner: 'daily-task', status: 'ready' };
  const plan = { ready: true, enabled: true, identity: { id: 'drive-test' }, manifest_path: manifest,
    max_runtime_minutes: 45, sources: [source] };
  const path = join(dir, '.brain-ingest-drive.json');
  let state = backlog(), clock;
  state.drive_pending_removals = { 'drive:check': { id: 'check', reason: 'removed_or_access_lost' } };
  for (const id of ['a', 'b', 'c']) state.drive_failures['drive:' + id] =
    { id, code: 'ingest_write_failed', retryable: true };
  const save = () => writeFileSync(path, JSON.stringify(state));
  save();
  const listed = [], windows = [], receipts = [];
  const drive = {
    FOLDER_MIME: 'folder', changeScope: () => ({ inScope: true }),
    getFileMetadata: (_, id) => ({ id, mimeType: 'folder' }),
    listChangePage: (_, token) => ({ changes: [], nextToken: token, terminal: true }),
    listFolderPage(_, { folderId, pageToken }) {
      const n = Number(pageToken ?? 0), id = folderId + '-' + n;
      listed.push(id);
      return { files: [{ id, parents: [folderId], mimeType: 'text/plain' }],
        nextToken: folderId === 'folder-2' && n < 79 ? String(n + 1) : null };
    },
  };
  for (let day = 0; day < 2; day++) {
    clock = Date.parse('2026-12-01T12:00:00Z') + day * 86400000;
    state = JSON.parse(readFileSync(path, 'utf8'));
    const daily = await runDailyRefresh({ plan, scheduledInvocation: true, now: () => new Date(clock),
      acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: () => ({}),
      runSource: (_, lease) => cmdLoad(manifest, {
        flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
        probes: { google_drive: () => ({ connected: true }) },
        commands: { ingestRemote: async () => {
          const result = await driveIncrementalCommand({
            drive, state, save, sourceName: 'drive', policy, flags: {}, limits: { maxPages: 1 },
            now: () => clock, dailyRecent: lease.dailyRecent, deadlineAt: lease.deadlineAt,
            write() {}, display: String, receipt: r => { if (r.status !== 'indexing') receipts.push(r); },
            firstLoadInventory: uids => new Set(uids),
            // The decision read spends the rest of each window before retries are admitted.
            readStoredFamilies(uids) { clock += 60_000; return new Set(uids); },
          });
          windows.push(result);
          return result;
        } },
      }),
    });
    assert.equal(daily.sources[0].freshness_advanced, false);
    t.diagnostic(JSON.stringify({ day: day + 1, windows: windows.length, ...windows.at(-1).first_load }));
  }
  assert.equal(windows[0].recent_pass, true);
  assert.equal(windows[1].first_load.checked, 3255);
  assert.equal(windows[1].retryable_failures, 3);
  assert.equal(windows[1].recovery_pending, 324);
  assert.equal(receipts[1].status, 'error');
  assert.ok(receipts[1].docs_failed >= 3);
  assert.deepEqual(windows.at(-1).first_load, { complete: 11, total: 11, checked: 3342 });
  assert.equal(listed.length, 88);
  assert.equal(new Set(listed).size, 88);
  assert.ok(windows.every(w => !w.complete && !w.drive_feed_checked && w.retryable_failures === 3));
  assert.equal(windows.at(-1).more_history, false);
  assert.ok(receipts.every(r => r.provider_check_complete === false));
});

for (const stop of ['new write failure', 'new refusal', 'failed decision read', 'empty page']) {
  test('first-load continuation stays blocked on ' + stop, async () => {
    const state = backlog(), calls = [];
    state.drive_failures['drive:prior'] = { id: 'prior', code: 'ingest_write_failed', retryable: true };
    state.drive_pending_removals = { 'drive:check': { id: 'check', reason: 'removed_or_access_lost' } };
    let clock = 0;
    const result = await runDriveIncremental({ state, sourceName: 'drive', policy, save() {},
      limits: { maxPages: 1 }, now: () => clock, firstLoadInventory: () => new Set(),
      drive: {
        FOLDER_MIME: 'folder', changeScope: () => ({ inScope: true }), exclusionReason: () => null,
        getFileMetadata: (_, id) => ({ id, mimeType: id === 'item' ? 'text/plain' : 'folder' }),
        folderPathFor: () => '', driveVersion: () => 'v1',
        listChangePage: () => ({ changes: [], nextToken: 'current', terminal: true }),
        listFolderPage(_, { folderId }) {
          calls.push('list');
          return { files: stop === 'empty page' ? [] : [{ id: 'item', parents: [folderId] }], nextToken: 'next' };
        },
      },
      processFile() {
        calls.push('item');
        if (stop === 'new refusal') return { skip: { code: 'credential_refused', reason: 'scanner hold' } };
        return stop === 'new write failure'
          ? { skip: { code: 'ingest_write_failed', retryable: true, reason: 'write failed' } } : { unchanged: 1 };
      },
      readStoredFamilies(uids) {
        calls.push('decision');
        clock += 60_000;
        if (stop === 'failed decision read') throw new Error('inventory unavailable');
        return new Set(uids);
      },
    });
    assert.deepEqual(calls, stop === 'empty page' ? ['list', 'decision'] : ['list', 'item', 'decision']);
    assert.equal(result.first_load.checked, stop === 'empty page' ? 3254 : 3255);
    assert.equal(result.refused, Number(stop === 'new refusal'));
    assert.equal(result.failed, Number(stop === 'new write failure'));
    assert.equal(Boolean(state.drive_removal_recheck_error), stop === 'failed decision read');
    assert.equal(result.more_history, false);
    assert.equal(result.complete, false);
  });
}
