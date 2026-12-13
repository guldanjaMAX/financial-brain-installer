import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdLoad } from '../brain.mjs';
import { DriveError, FOLDER_MIME, isPermanentFileFailure } from '../connectors/google-drive.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveIncrementalStatus, runDriveIncremental } from '../operations/drive-incremental.mjs';
import { syncDriveFirstLoad } from '../operations/drive-repair.mjs';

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
    const drive = {
      FOLDER_MIME, isPermanentFileFailure,
      getFileMetadata(_token, fileId) {
        if (fileId !== id) return { id: fileId, mimeType: FOLDER_MIME };
        fileAttempts++;
        throw new DriveError('file read failed', retryable ? 503 : 404);
      },
      changeScope: () => ({ inScope: true }),
      listFolderPage: () => ({ files: [], nextToken: 'next-folder-page' }),
      listChangePage: () => ({ changes: [], nextToken: 'next-feed-page', terminal: false }),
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
          clock = lease.deadlineAt;
          return result;
        } },
      }),
    });
    const [receipt] = daily.sources;
    const status = driveIncrementalStatus(state);
    assert.deepEqual(status.first_load, { complete: 2, total: 11, checked: 2 });
    assert.equal(state.sync_token, 'next-feed-page');
    assert.equal(fileAttempts, 1);
    assert.equal(status.recovery_pending, 1);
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
