import assert from 'node:assert/strict';
import test from 'node:test';
import { runDriveIncremental } from '../operations/drive-incremental.mjs';
import { requestDriveRepair, syncDriveFirstLoad } from '../operations/drive-repair.mjs';

const start = Date.parse('2026-12-23T09:23:31-07:00');
const ids = (prefix, count) => Array.from({ length: count }, (_, i) => prefix + i);
const rows = (prefix, count, data) => Object.fromEntries(ids(prefix, count).map(id => ['drive:' + id, { id, ...data }]));

test('a daily window with a new write gap, pending restores and 85 scans keeps its next turn', async t => {
  // One possible split of the observed counts. A folder page and a held-family
  // check use the minute before the parked changes page can be settled.
  const policy = { rootFolderIds: ids('root', 11) };
  const state = { sync_token: 'saved', done: { 'drive:bad': 'accepted' },
    drive_first_load: policy.rootFolderIds.slice(0, 2).map(id => ({ id, shallow: false, checked: 3650 })),
    drive_restore_pending: rows('restore', 256, { reason: 'current_database_unconfirmed' }),
    drive_pending_removals: { ...rows('waiting', 1475, { reason: 'trashed' }),
      ...rows('kept', 35237, { reason: 'trashed', resolution: 'keep' }) },
    drive_failures: { ...rows('media', 2755, { code: 'unsupported_extension', retryable: false }),
      ...rows('retry', 15, { code: 'ingest_write_failed', retryable: true }),
      ...rows('scan', 3, { code: 'ocr_page_timeout', retryable: true }) } };
  syncDriveFirstLoad(state, policy, () => {});
  requestDriveRepair(state, 'scope');
  const page = [...ids('update', 10), ...ids('skip', 32), ...ids('moved', 7), 'bad'];
  const attempts = [], held = ids('held', 35).sort();
  let clock = start, saved;
  const result = await runDriveIncremental({ state, policy, policyFingerprint: 'scope', sourceName: 'drive',
    daily: true, dailyRecent: false, newestFirst: true, now: () => clock, deadlineAt: start + 26 * 60000,
    save() {}, checkpoint() { saved = structuredClone(state); },
    firstLoadInventory: () => new Set(), readStoredPage: () => ({ families: new Set(held.map(id => 'drive:' + id)), nextCursor: null }),
    drive: {
      listChangePage: () => ({ changes: [], terminal: true, nextToken: 'saved' }),
      listFolderPage: () => ({ files: page.map(id => ({ id, parents: ['root2'] })), nextToken: 'next' }),
      FOLDER_MIME: 'folder', getFileMetadata(_, id) {
        if (id === held.at(-1)) clock += 63000;
        return { id, mimeType: id.startsWith('root') ? 'folder' : 'text/plain', trashed: held.includes(id) };
      },
      changeScope: (_, file) => ({ inScope: !file.id.startsWith('moved') }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: () => 'v2',
    },
    processFile({ id }) {
      attempts.push(id);
      if (id === 'bad') return { skip: { code: 'ingest_write_failed', retryable: true, reason: 'write failed' } };
      if (id.startsWith('skip')) return { skip: { code: 'unsupported_extension', reason: 'unsupported' } };
      return { updated: 1 };
    },
  });
  t.diagnostic(JSON.stringify(result));
  assert.equal(attempts.at(-1), 'bad');
  assert.equal(saved.drive_failures['drive:bad'].retryable, true);
  assert.equal(saved.done['drive:bad'], 'accepted');
  assert.equal(saved.drive_first_load[2].walk.folders[0].page_token, 'next');
  for (const [key, value] of Object.entries({ created: 0, updated: 10, scanned: 85, skipped: 33, refused: 0,
    failed: 1, pages: 0, seeded: false, drive_feed_checked: false, review_required: false, retryable_failures: 19,
    set_aside: 2787, recovery_pending: 256, pending_removals: 1510, retained_removals: 35237, complete: false }))
    assert.equal(result[key], value, key);
  assert.deepEqual(result.first_load, { complete: 2, total: 11, checked: 7350 });
  assert.equal(result.more_history, true);
});
