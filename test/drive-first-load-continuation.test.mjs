import assert from 'node:assert/strict';
import test from 'node:test';
import { DriveError, FOLDER_MIME, getFileMetadata, isPermanentFileFailure } from '../connectors/google-drive.mjs';
import { driveIncrementalCommand, runDriveIncremental } from '../operations/drive-incremental.mjs';
import { requestDriveRepair, syncDriveFirstLoad } from '../operations/drive-repair.mjs';

const start = Date.parse('2026-12-25T12:29:43.432Z');
const policy = { rootFolderIds: ['one', 'two'] };
const indexed = { id: 'indexed', parents: ['one'], mimeType: 'text/plain' };

function fixture() {
  let time = start;
  const calls = [], receipts = [];
  const state = { sync_token: 'anchor', drive_incremental_started_at: new Date(start).toISOString(),
    done: { 'drive:held': 'accepted' }, drive_pending_removals: {},
    drive_restore_pending: { 'drive:missing': { id: 'missing' } },
    drive_failures: { 'drive:retry': { id: 'retry', code: 'ingest_write_failed', retryable: true } } };
  syncDriveFirstLoad(state, policy, () => {});
  requestDriveRepair(state, 'scope');
  const drive = {
    FOLDER_MIME, isPermanentFileFailure, changeScope: () => ({ inScope: true }),
    listChangePage(_, token) { calls.push('feed'); return { changes: [], terminal: true, nextToken: token }; },
    listFolderPage() { calls.push('folder'); return { files: [indexed], nextToken: 'next' }; },
    getFileMetadata(_, id) {
      if (id !== 'held') return { id, mimeType: FOLDER_MIME };
      calls.push('held');
      time += 60_000;
      throw new DriveError('unavailable', 404);
    },
  };
  const args = { state, drive, policy, policyFingerprint: 'scope', sourceName: 'drive', flags: {},
    now: () => time, dailyRecent: false, deadlineAt: start + 300_000, limits: { maxPages: 1 },
    save() {}, write() {}, display: String, receipt: row => { receipts.push(row); },
    firstLoadInventory(uids) { calls.push('inventory'); return new Set(uids); },
    readStoredPage: () => ({ families: new Set(['drive:held']), nextCursor: null }) };
  return { args, calls, receipts, spend(ms) { time += ms; } };
}

for (const work of ['indexed entry', 'empty page', 'empty selection']) {
  test('a permanent held-file miss cannot cancel daily progress on a separate ' + work, async () => {
    const { args, calls, receipts } = fixture();
    if (work !== 'indexed entry') args.drive.listFolderPage = () => {
      calls.push('folder');
      return { files: [], nextToken: work === 'empty page' ? 'next' : null };
    };
    let saved;
    const result = await driveIncrementalCommand({ ...args, checkpoint() { saved = structuredClone(args.state); } });
    assert.ok(calls.indexOf('folder') >= 0 && calls.indexOf('held') > calls.indexOf('folder'));
    assert.equal(saved.drive_repair.phase, 'walk');
    if (work === 'empty selection') assert.equal(result.first_load.complete, 1);
    else assert.equal(saved.drive_first_load[0].walk.folders[0].page_token, 'next');
    assert.equal(result.first_load.checked, Number(work === 'indexed entry'));
    assert.equal(result.cause.stage, 'file_failed');
    assert.equal(result.pages, 0);
    assert.equal(saved.drive_failures['drive:held'].code, 'file_unavailable');
    assert.equal(saved.drive_pending_removals['drive:held'].reason, 'removed_or_access_lost');
    assert.equal(saved.drive_pending_removals['drive:held'].resolution, undefined);
    assert.equal(saved.done['drive:held'], 'accepted');
    assert.equal(saved.drive_failures['drive:retry'].retryable, true);
    assert.ok(saved.drive_restore_pending['drive:missing']);
    assert.equal(receipts.at(-1).status, 'error');
    assert.equal(receipts.at(-1).provider_check_complete, false);
    assert.equal(result.complete, false);
    assert.equal(result.more_history, true);
    assert.equal(result.recovery_blocked, true);
  });
}

test('fetching a folder page without settling anything cannot release a blocked recovery', async () => {
  const { args, calls } = fixture();
  const result = await driveIncrementalCommand({ ...args, firstLoadInventory() {
    calls.push('deadline');
    throw Object.assign(new Error('inventory time'), { reason: 'requestDeadline' });
  } });
  assert.ok(calls.includes('deadline') && calls.includes('held'));
  assert.equal(args.state.drive_first_load[0].walk.page.offset, 0);
  assert.equal(result.first_load.checked, 0);
  assert.equal(result.cause.stage, 'file_failed');
  assert.equal(result.more_history, false);
});

test('a slow quiet daily list leaves its remaining window available to the walk', async () => {
  const { args, calls, spend } = fixture();
  const state = { sync_token: 'anchor' };
  args.drive.listChangePage = (_, token) => {
    calls.push('slow list');
    spend(32_000);
    return { changes: [], terminal: true, nextToken: token };
  };
  const deadlines = [];
  const result = await runDriveIncremental({ ...args, state, daily: true, deadlineAt: start + 43_000,
    firstLoadInventory(uids, { deadlineAt }) { deadlines.push(deadlineAt - start); return new Set(uids); } });
  assert.equal(calls[0], 'slow list');
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.first_load.checked, 1);
  assert.deepEqual(deadlines, [43_000]);
});

test('the first daily window still gives the feed priority, even when it ends early', async () => {
  const { args, calls } = fixture();
  const result = await runDriveIncremental({ ...args, dailyRecent: true });
  assert.deepEqual(calls, ['feed']);
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.first_load.checked, 0);
  assert.equal(result.more_history, true);
});

test('a shallow root can save an offset without counting or descending into child folders', async () => {
  const { args, calls } = fixture();
  const shallow = { includeMyDriveRootFiles: true };
  syncDriveFirstLoad(args.state, shallow, () => {});
  args.drive.listFolderPage = () => ({ files: ['a', 'b'].map(id => ({ id, parents: ['root'], mimeType: FOLDER_MIME })) });
  const result = await runDriveIncremental({ ...args, policy: shallow, daily: true, limits: { maxFiles: 2 } });
  assert.ok(calls.includes('held'));
  const walk = args.state.drive_first_load[0].walk;
  assert.equal(walk.page.offset, 1);
  assert.deepEqual(walk.seen_folders, ['root']);
  assert.equal(result.first_load.checked, 0);
  assert.equal(result.more_history, true);
});

test('the same blocked recovery on a manual window keeps its stop', async () => {
  const { args, calls } = fixture();
  const result = await runDriveIncremental(args);
  assert.ok(calls.includes('held'));
  assert.equal(result.first_load.checked, 1);
  assert.equal(result.cause.stage, 'file_failed');
  assert.equal(result.more_history, false);
});

test('a held metadata backoff yields to the daily deadline without settling that identity', async () => {
  const { args, calls, spend } = fixture();
  let attempts = 0;
  const get = args.drive.getFileMetadata;
  args.drive.getFileMetadata = (token, id, opts) => {
    if (id !== 'held') return get(token, id, opts);
    return getFileMetadata(async () => 'fixture', id, { ...opts, now: args.now, sleep: spend, fetchImpl() {
      attempts++;
      spend(42_900);
      return Response.json({}, { status: 503 });
    } });
  };
  const result = await runDriveIncremental({ ...args, daily: true, deadlineAt: start + 43_000 });
  assert.ok(calls.includes('inventory') && attempts > 0);
  assert.equal(result.first_load.checked, 1);
  assert.equal(attempts, 1);
  assert.equal(args.now(), start + 43_000);
  assert.equal(args.state.drive_repair.held_page.offset, 0);
  assert.equal(args.state.drive_failures['drive:held'], undefined);
  assert.equal(args.state.drive_pending_removals['drive:held'], undefined);
  assert.equal(args.state.done['drive:held'], 'accepted');
  assert.equal(result.more_history, true);
  assert.equal(result.complete, false);
});

// A folder of 300 files in pages of 50. The Brain already holds every file but
// the ones named in `fresh`. One list request costs one second.
function storedFolder({ fresh = [], changes = [] } = {}) {
  let time = start;
  const calls = [], read = [];
  const names = Array.from({ length: 300 }, (_, i) => 'f' + String(i).padStart(3, '0'));
  const state = { sync_token: 'anchor', drive_incremental_started_at: new Date(start).toISOString() };
  const one = { rootFolderIds: ['one'] };
  syncDriveFirstLoad(state, one, () => {});
  const drive = {
    FOLDER_MIME, isPermanentFileFailure, driveVersion: file => 'v:' + file.id,
    changeScope: () => ({ inScope: true, rootIds: ['one'], folders: {} }), folderPathFor: () => '',
    exclusionReason: () => null,
    listChangePage(_, token) { calls.push('feed'); return token === 'anchor'
      ? { changes: changes.map(id => ({ fileId: id, file: { id, parents: ['one'], mimeType: 'text/plain', name: id } })), terminal: true, nextToken: 'live' }
      : { changes: [], terminal: true, nextToken: token }; },
    listFolderPage(_, { pageToken }) {
      calls.push('folder'); time += 1000;
      const at = Number(pageToken || 0);
      return { files: names.slice(at, at + 50).map(id => ({ id, parents: ['one'], mimeType: 'text/plain', name: id })),
        nextToken: at + 50 < names.length ? String(at + 50) : null };
    },
    getFileMetadata: (_, id) => ({ id, parents: id === 'one' ? [] : ['one'], name: id, mimeType: id === 'one' ? FOLDER_MIME : 'text/plain' }),
  };
  const run = extra => runDriveIncremental({ state, drive, policy: one, policyFingerprint: 'scope', sourceName: 'drive',
    now: () => time, daily: true, dailyRecent: false, deadlineAt: start + 300_000, concurrency: 6, newestFirst: true,
    save() {}, display: String,
    processFile(file) { calls.push('read'); read.push(file.id); time += 500; state.done['drive:' + file.id] = 'v:' + file.id; return { created: 1 }; },
    firstLoadInventory: uids => new Set(uids.filter(uid => !fresh.includes(uid.slice(6)))),
    readStoredFamilies: uids => new Set(uids), ...extra });
  return { run, calls, read, state };
}

test('stored files pass quickly when the change list is quiet and nothing new waits', async () => {
  const { run, calls, read } = storedFolder();
  const result = await run();
  // The ordinary limits are 50 entries and 2 folder pages a turn.
  assert.equal(result.first_load.checked, 300);
  assert.equal(result.first_load.complete, 1);
  assert.deepEqual(read, []);
  assert.equal(calls.filter(call => call === 'folder').length, 6);
});

test('a wide turn leaves a file that needs a read to the ordinary limits', async () => {
  const { run, read, state } = storedFolder({ fresh: ['f010', 'f120'] });
  const result = await run();
  // f010 is inside the ordinary 50 and is read. f120 is beyond it and waits.
  assert.deepEqual(read, ['f010']);
  assert.equal(result.first_load.checked, 120);
  assert.equal(state.drive_first_load[0].walk.page.offset, 20);
  const next = await run();
  assert.deepEqual(read, ['f010', 'f120']);
  assert.equal(next.first_load.checked, 300);
});

test('new files keep their turn: with changes waiting the walk stays at its ordinary limits', async () => {
  const changes = Array.from({ length: 40 }, (_, i) => 'new' + i);
  const { run, calls, read } = storedFolder({ changes });
  const result = await run();
  assert.deepEqual([...read].sort(), [...changes].sort());
  assert.ok(calls.lastIndexOf('read') < calls.indexOf('folder'), 'every new file was read before the first folder page');
  assert.equal(result.feed_caught_up, true);
  assert.ok(result.first_load.checked <= 50);
  const limited = storedFolder();
  assert.ok((await limited.run({ limits: { maxFiles: 100 } })).first_load.checked <= 50, 'a caller limit keeps the ordinary walk');
});
