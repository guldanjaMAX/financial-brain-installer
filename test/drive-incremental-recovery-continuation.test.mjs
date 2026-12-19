import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdLoad } from '../brain.mjs';
import { DriveError, FOLDER_MIME, isPermanentFileFailure } from '../connectors/google-drive.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveIncrementalStatus, runDriveIncremental } from '../operations/drive-incremental.mjs';
import { requestDriveRepair, syncDriveFirstLoad } from '../operations/drive-repair.mjs';

import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { backfillSourceFamilyIndex } from '../worker/src/lib/source-family-index.js';
import { listSourceFamilies, searchKeyword } from '../worker/src/lib/store-d1.js';

for (const [name, retryable] of [
  ['daily Drive continues with a file_unavailable recovery entry and 2 of 11 folders checked', false],
  ['daily Drive still fails with a retryable recovery entry and history remaining', true],
]) {
  test(name, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'drive-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const manifest = join(dir, 'brain.json');
    writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
    const policy = { rootFolderIds: Array.from({ length: 11 }, (_, i) => 'folder-' + i) };
    const id = 'held-file', uid = 'drive:' + id;
    const code = retryable ? 'file_failed' : 'file_unavailable';
    const state = {
      sync_token: 'old', drive_change_feed_position: '2026-12-02T18:00:00Z',
      drive_failures: { [uid]: { id, code, retryable } },
      drive_restore_pending: { [uid]: { id, reason: 'current_database_unconfirmed' } },
      drive_pending_removals: { [uid]: { id, reason: 'removed_or_access_lost' } },
      drive_first_load: policy.rootFolderIds.slice(0, 2).map(id => ({ id, shallow: false, checked: 1 })),
    };
    const save = () => writeFileSync(join(dir, '.brain-ingest-drive.json'), JSON.stringify(state));
    syncDriveFirstLoad(state, policy, save);
    const processFile = t.mock.fn();
    let clock = Date.parse('2026-12-13T18:00:00Z');
    let fileAttempts = 0;
    const windows = [];
    const drive = {
      FOLDER_MIME, isPermanentFileFailure,
      getFileMetadata(_token, fileId) {
        if (fileId !== id) return { id: fileId, mimeType: FOLDER_MIME };
        fileAttempts++;
        throw new DriveError('file read failed', retryable ? 503 : 404);
      },
      changeScope: () => ({ inScope: true }),
      listFolderPage: (_token, { pageToken }) => ({ files: [], nextToken: pageToken ? 'later-folder-page' : 'next-folder-page' }),
      listChangePage: (_token, cursor) => ({ changes: [], nextToken: cursor === 'old' ? 'next-feed-page' : 'later-feed-page', terminal: false }),
    };
    const daily = await runDailyRefresh({
      plan: { ready: true, enabled: true, identity: { id: 'test-drive' }, manifest_path: manifest,
        sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
          class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
      now: () => new Date(clock), acquireLock: () => ({ assertOwned() {}, release() {} }),
      readFreshness: () => ({}),
      runSource: (source, lease) => cmdLoad(manifest, {
        flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
        probes: { google_drive: () => ({ connected: true }) },
        commands: { ingestRemote: async () => {
          const result = await runDriveIncremental({ drive, state, save, sourceName: 'drive', policy,
            limits: { maxPages: 1 }, now: () => clock, deadlineAt: lease.deadlineAt,
            firstLoadInventory: () => new Set(), processFile });
          windows.push(result);
          if (windows.length === 2 || retryable) clock = lease.deadlineAt;
          return result;
        } },
      }),
    });
    const [receipt] = daily.sources;
    const status = driveIncrementalStatus(state);
    assert.deepEqual(status.first_load, { complete: 2, total: 11, checked: 2 });
    assert.equal(windows[0].more_history, !retryable);
    assert.equal(windows.length, retryable ? 1 : 2);
    assert.equal(state.sync_token, retryable ? 'next-feed-page' : 'later-feed-page');
    assert.equal(fileAttempts, 1);
    assert.equal(status.recovery_pending, retryable ? 1 : 0);
    assert.equal(state.drive_pending_removals[uid].reason, 'removed_or_access_lost');
    assert.equal(state.drive_failures[uid].code, code);
    assert.equal(state.drive_failures[uid].retryable, retryable);
    assert.equal(status.last_run.failures, 1);
    assert.equal(status.last_run.complete, false);
    assert.equal(processFile.mock.callCount(), 0);
    assert.deepEqual(state.done, {});
    assert.equal(receipt.status, retryable ? 'failed' : 'deferred', receipt.detail);
    assert.equal(receipt.reason_code, retryable ? 'source_execution_failed' : 'drive_continuation_budget');
    assert.equal(status.last_run.more_history, !retryable);
    assert.equal(status.last_run.recovery_pending, retryable ? 1 : 0);
    assert.equal(receipt.freshness_advanced, false);
    if (!retryable) assert.equal(receipt.retry_policy, 'next_scheduled_daily_run');
  });
}

test('a permanently missing restore hands its searchable copy to the seven-day KEEP review', async t => {
  const db = await createProductFixture();
  t.after(() => db.close());
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const id = 'held-file', uid = 'drive:' + id;
  db.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,text_reliable)
    VALUES (?,'drive',?,'Synthetic record',?,?,1)`, uid, id, clock, 'a'.repeat(64));
  db.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source)
    VALUES (?,?,0,'Retained correspondence','drive')`, uid + ':0', uid);
  assert.equal((await backfillSourceFamilyIndex(db.env)).complete, true);
  const searchable = async () => (await searchKeyword(db.env, 'correspondence', { limit: 2 })).map(hit => hit.doc_uid);
  assert.deepEqual(await searchable(), [uid]);
  let checkpoint = { sync_token: 'before', drive_restore_pending: { [uid]: { id, reason: 'current_database_unconfirmed' } } };
  const reads = [], pages = [];
  const drive = {
    isPermanentFileFailure,
    getFileMetadata(_token, fileId) {
      reads.push(fileId);
      throw new DriveError('File not found', 404);
    },
    listChangePage(_token, token) {
      pages.push(token);
      return { changes: [], nextToken: token === 'before' ? 'next-page' : 'caught-up', terminal: token !== 'before' };
    },
  };
  const window = async () => {
    const state = structuredClone(checkpoint);
    return runDriveIncremental({ drive, state, sourceName: 'drive', policy: {}, now: () => clock,
      save: () => { checkpoint = structuredClone(state); }, limits: { maxPages: 1 },
      readStoredFamilies: async uids => new Set((await listSourceFamilies(db.env, { source: 'drive', uids })).families),
      processFile: () => assert.fail('a missing file must never replace the existing copy'),
    });
  };
  const first = await window();
  assert.deepEqual(reads, [id]);
  assert.deepEqual(pages, ['before']);
  assert.equal(first.more_history, true);
  assert.equal(first.pending_removals, 1);
  const review = checkpoint.drive_pending_removals[uid];
  assert.equal(review.reason, 'removed_or_access_lost');
  assert.equal(review.id, id);
  assert.equal(review.resolution, undefined);
  assert.equal(Object.hasOwn(checkpoint.drive_restore_pending, uid), false);
  assert.equal(review.stored_verified, true);
  assert.equal(first.complete, false);
  const second = await window();
  assert.equal(second.feed_caught_up, true);
  assert.equal(second.complete, false);
  assert.deepEqual(pages, ['before', 'next-page']);
  assert.deepEqual(await searchable(), [uid]);
  clock += 7 * 86400_000;
  const settled = await window();
  assert.equal(settled.feed_caught_up, true);
  assert.equal(settled.complete, true);
  assert.equal(settled.retained_removals, 1);
  assert.equal(settled.pending_removals, 0);
  assert.equal(checkpoint.drive_pending_removals[uid].resolution, 'keep');
  assert.equal(Date.parse(checkpoint.drive_pending_removals[uid].first_observed_at), Date.parse(review.observed_at));
  assert.deepEqual(await searchable(), [uid]);
  assert.deepEqual(reads, [id]);
});

test('KEEP at a terminal feed requires a matching permanent failure, a saved copy and no pending family', async () => {
  const uid = 'drive:held';
  const decision = { id: 'held', reason: 'removed_or_access_lost', resolution: 'keep', stored_verified: true };
  const failure = { id: 'held', code: 'file_unavailable', retryable: false };
  for (const [review, evidence, pendingFamilies] of [
    [decision, { ...failure, retryable: true }],
    [decision, { ...failure, id: 'other' }],
    [{ ...decision, stored_verified: false }, failure],
    [decision, failure, { 'drive:other': { stateKey: 'drive:other', hash: 'revision',
      family: { base_doc_uid: 'drive:other', keep_doc_uids: ['drive:other', 'drive:other#part2'], family_kind: 'structural' } } }],
    [decision, { ...failure, code: 'extraction_refused', failure_class: 'parse' }],
  ]) {
    // This window is the feed's turn, so a held retry remains outstanding.
    const state = { sync_token: 'current', drive_retry_feed_pending: true, ingest_pending_families: pendingFamilies,
      drive_pending_removals: { [uid]: review }, drive_failures: { [uid]: evidence } };
    const result = await runDriveIncremental({ state, sourceName: 'drive', policy: {}, save() {},
      now: () => Date.parse('2026-12-08T12:00:00Z'),
      drive: { listChangePage: () => ({ changes: [], nextToken: 'after', terminal: true }) } });
    assert.equal(result.feed_caught_up, true);
    assert.equal(result.retained_removals, 1);
    assert.equal(result.complete, false);
    assert.deepEqual(state.drive_failures[uid], evidence);
    if (evidence.retryable) {
      const detail = driveIncrementalStatus(state).failure_detail;
      assert.equal(detail.reason_counts.removal_kept, 1);
      assert.notEqual(detail.error_class, 'file_attention', 'a retryable failure cannot become a settled omission');
    }
  }
});

test('a first-load miss keeps the restore when it has no removal review', async () => {
  const state = { drive_restore_pending: { 'drive:held': { id: 'held', reason: 'current_database_unconfirmed' } } };
  const reads = [];
  const result = await runDriveIncremental({
    state, save() {}, sourceName: 'drive', policy: { rootFolderIds: ['root-folder'] },
    now: () => Date.parse('2026-12-01T12:00:00Z'), firstLoadInventory: () => new Set(),
    drive: { FOLDER_MIME, isPermanentFileFailure, startPageToken: () => 'first',
      changeScope: () => ({ inScope: true }), listFolderPage: () => ({ files: [{ id: 'held' }], nextToken: null }),
      getFileMetadata(_token, id) {
        reads.push(id);
        if (id === 'held') throw new DriveError('File not found', 404);
        return { id, mimeType: FOLDER_MIME };
      },
    },
  });
  assert.deepEqual(reads, ['root-folder', 'held']);
  assert.equal(result.seeded, true);
  assert.equal(state.drive_failures['drive:held'].retryable, false);
  assert.deepEqual(state.drive_pending_removals, {});
  assert.equal(state.drive_restore_pending['drive:held'].id, 'held');
});

test('daily resumes a parked feed when a whole window went to held-family repair beside queued restores', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'drive-repair-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'brain.json');
  writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
  const state = { sync_token: 'before', drive_restore_pending: { 'drive:restore': { id: 'restore' } } };
  requestDriveRepair(state, 'policy');
  const save = () => writeFileSync(join(dir, '.brain-ingest-drive.json'), JSON.stringify(state));
  save();
  const reads = [], windows = [];
  const stamp = '2026-12-13T18:00:00Z';
  let clock = Date.parse(stamp);
  const drive = {
    FOLDER_MIME, isPermanentFileFailure,
    listChangePage: () => ({ changes: [{ fileId: 'media' }, { fileId: 'fresh', time: stamp }],
      nextToken: 'after', terminal: true }),
    getFileMetadata: (_, id) => ({ id, name: id, mimeType: 'text/plain' }),
    changeScope: () => ({ inScope: true }), folderPathFor: () => '', exclusionReason: () => null,
    driveVersion: file => file.id,
  };
  const daily = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'test-drive' }, manifest_path: manifest,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    now: () => new Date(clock), acquireLock: () => ({ assertOwned() {}, release() {} }),
    readFreshness: () => ({}),
    runSource: (source, lease) => cmdLoad(manifest, {
      flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
      probes: { google_drive: () => ({ connected: true }) },
      commands: { ingestRemote: async () => {
        const result = await runDriveIncremental({ drive, state, save, sourceName: 'drive', policy: {},
          policyFingerprint: 'policy', dailyRecent: lease.dailyRecent, now: () => clock, deadlineAt: lease.deadlineAt,
          readStoredPage: () => ({ families: new Set(['drive:held', 'drive:later']), nextCursor: null }),
          processFile: file => {
            reads.push(file.id);
            if (['media', 'held'].includes(file.id)) clock += 60_000;
            if (file.id === 'media') return { skip: { code: 'non_text_media', reason: 'No text' } };
            return file.id === 'held' ? { unchanged: 1 } : { created: 1 };
          } });
        windows.push(result);
        if (windows.length === 3) clock = lease.deadlineAt;
        return result;
      } },
    }),
  });
  assert.deepEqual(reads.slice(0, 2), ['media', 'held']);
  assert.equal(state.drive_repair.held_page.offset, 1);
  const repair = windows[1];
  assert.deepEqual([repair.pages, repair.unchanged, repair.recovery_pending, repair.set_aside], [0, 1, 1, 1]);
  assert.equal(repair.complete, false);
  assert.equal(daily.sources[0].status, 'deferred', daily.sources[0].detail);
  assert.equal(repair.more_history, true);
  assert.deepEqual(reads, ['media', 'held', 'restore', 'fresh']);
  assert.equal(state.sync_token, 'after');
  assert.equal(state.drive_change_feed_position, stamp);
  assert.equal(daily.sources[0].freshness_advanced, false);
});

test('fetching a repair page alone cannot qualify a stalled restore for continuation', async () => {
  const state = { sync_token: 'before', drive_restore_pending: { 'drive:restore': { id: 'restore' } } };
  requestDriveRepair(state, 'policy');
  let clock = 0, reads = 0;
  const result = await runDriveIncremental({
    state, sourceName: 'drive', policy: {}, policyFingerprint: 'policy', save() {}, now: () => clock,
    drive: { listChangePage: () => ({ changes: [], nextToken: 'after', terminal: true }) },
    readStoredPage: () => {
      reads++;
      clock += 60_000;
      return { families: new Set(['drive:held']), nextCursor: null };
    },
  });
  assert.equal(reads, 1);
  assert.equal(state.drive_repair.held_page.offset, 0);
  assert.equal(result.recovery_pending, 1);
  assert.equal(result.more_history, false);
  assert.equal(result.complete, false);
  assert.equal(state.sync_token, 'before');
});
