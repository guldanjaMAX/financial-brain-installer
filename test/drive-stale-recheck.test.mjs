// Place at test/drive-stale-recheck.test.mjs. NOT YET RUN: this lane could not execute node.
// Reproduces the founder checkpoint of 2026-12-20: a saved change page at offset 28 of 50,
// 325 unconfirmed restores (324 eligible), 2 of 11 folders, a held repair, folder decisions
// awaiting their stored-copy check, and a decision-recheck error carried from an earlier run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runDriveIncremental } from '../operations/drive-incremental.mjs';
import { syncDriveFirstLoad } from '../operations/drive-repair.mjs';

const STALE = 'Stored Drive decisions could not be verified; they were retained for the next daily run.';
const id = (prefix, i) => (prefix + String(i).padStart(4, '0')).padEnd(33, 'A');
const policy = { rootFolderIds: Array.from({ length: 11 }, (_, i) => id('1Root', i)) };

function founderCheckpoint() {
  const changes = Array.from({ length: 50 }, (_, i) => ({
    fileId: id('1Change', i), removed: false, time: '2026-12-04T20:51:01.200Z',
    file: { id: id('1Change', i), name: 'change-' + i, mimeType: 'text/plain', parents: [policy.rootFolderIds[0]],
      trashed: false, createdTime: '2026-12-04T17:40:58.114Z', modifiedTime: '2026-12-04T17:40:58.115Z' },
  }));
  const state = {
    done: {}, skipped: {},
    sync_token: '10407878',
    drive_incremental_started_at: '2026-11-17T18:21:52.468Z',
    drive_change_token_at: '2026-12-07T14:23:35.783Z',
    drive_change_feed_position: '2026-12-04T20:51:01.200Z',
    drive_change_page: { token: '10407878', changes, nextToken: '10408038', terminal: false, offset: 28 },
    drive_retry_single_turn: 'retry', drive_retry_feed_pending: false, drive_repair_feed_turn: false,
    drive_retry_after: 'drive:' + id('1Restore', 100),
    drive_first_load: policy.rootFolderIds.slice(0, 2).map(folder => ({ id: folder, shallow: false, checked: 1627 })),
    drive_restore_pending: Object.fromEntries(Array.from({ length: 325 }, (_, i) =>
      ['drive:' + id('1Restore', i), { id: id('1Restore', i), reason: 'current_database_unconfirmed' }])),
    // One of the 325 is held for owner recovery, leaving 324 eligible. No retryable failure.
    drive_failures: { ['drive:' + id('1Restore', 99)]: { id: id('1Restore', 99), code: 'extraction_refused',
      retry_class: 'owner_recovery', retryable: false, failure_class: 'parse' } },
    // Folder decisions stay unverified while the repair is held, so a check is always pending.
    drive_pending_removals: Object.fromEntries(Array.from({ length: 4 }, (_, i) =>
      ['drive:' + id('1Folder', i), { id: id('1Folder', i), reason: 'folder_change_needs_descendant_review',
        observed_at: '2026-11-03T16:48:42.494Z' }])),
    drive_removal_recheck_after: 'drive:' + id('1Folder', 3),
    drive_removal_recheck_error: STALE,
    drive_repair: { version: 1, policy_fingerprint: 'fixture', phase: 'held', held_cursor: '', folders: null,
      seen_folders: [], pending_folders: [], scanned: 0, prepared: 0, set_aside: 0 },
  };
  syncDriveFirstLoad(state, policy, () => {});
  return state;
}

function harness({ lookup }) {
  const state = founderCheckpoint();
  let clock = Date.parse('2026-12-20T16:20:40Z');
  let lookups = 0;
  const drive = {
    FOLDER_MIME: 'application/vnd.google-apps.folder',
    changeScope: () => ({ inScope: true, folders: {}, rootIds: [policy.rootFolderIds[0]] }),
    getFileMetadata: (_, fileId) => ({ id: fileId, name: fileId, mimeType: 'text/plain', parents: [policy.rootFolderIds[0]], trashed: false }),
    folderPathFor: () => '', exclusionReason: () => null, driveVersion: () => 'v1', isPermanentFileFailure: () => false,
    listChangePage: () => { throw new Error('the saved page must be reused'); },
  };
  const run = dailyRecent => runDriveIncremental({
    drive, getToken: async () => 'token', state, save() {}, sourceName: 'drive', policy, policyFingerprint: 'fixture',
    now: () => clock, dailyRecent, validateProgress: async () => true,
    // Each real file took about six seconds, so eleven changes spend the 60 s window.
    processFile: async () => { clock += 6000; return { updated: 1 }; },
    readStoredFamilies: async uids => { lookups++; return lookup(uids); },
  });
  return { state, run, lookups: () => lookups };
}

test('a decision-recheck error carried from an earlier run does not end the daily after its feed window', async () => {
  const { state, run, lookups } = harness({ lookup: uids => new Set(uids) });
  const result = await run(true);
  // The founder's shape: the feed spent the window, so nothing else had a turn.
  assert.equal(result.recent_pass, true);
  assert.equal(result.pages, 0);
  assert.equal(result.progress_checked, false);
  assert.equal(result.complete, false);
  assert.equal(result.drive_feed_checked, false);
  assert.equal(result.review_required, false);
  assert.equal(result.recovery_pending, 324);
  assert.equal(result.retryable_failures, 0);
  assert.equal(lookups(), 0, 'the spent window never attempted the lookup');
  assert.equal(state.drive_removal_recheck_error, STALE, 'an unattempted lookup clears nothing');
  // Fails before the fix: the carried flag made this false and the daily reported failed/UNKNOWN.
  assert.equal(result.more_history, true);
  // The next ordinary window performs the real lookup, which clears the flag.
  const next = await run(false);
  assert.ok(lookups() > 0);
  assert.equal(state.drive_removal_recheck_error, undefined);
  assert.equal(next.more_history, true);
  assert.equal(next.complete, false);
});

test('a decision lookup that fails in this window still stops continuation', async () => {
  const { state, run } = harness({ lookup: () => { throw new Error('stored inventory unavailable'); } });
  const result = await run(false);
  assert.equal(state.drive_removal_recheck_error, STALE);
  assert.equal(result.more_history, false);
  assert.equal(result.complete, false);
});
