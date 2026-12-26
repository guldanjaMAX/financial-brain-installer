import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdLoad } from '../brain.mjs';
import { listChangePage } from '../connectors/google-drive.mjs';
import { loadState, saveState, loadedStateDigest } from '../ingest/run.mjs';
import { openStateJournal } from '../ingest/state-journal.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { syncDriveFirstLoad } from '../operations/drive-repair.mjs';
import { ownerSourceStatus } from '../worker/src/lib/owner-source-status.js';
import { FAST, virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const start = Date.parse('2026-12-22T09:22:20-07:00');
const policy = { rootFolderIds: Array.from({ length: 11 }, (_, i) => 'root' + i) };
const rows = (prefix, length, value) => Object.fromEntries(Array.from({ length }, (_, i) => {
  const id = prefix + i;
  return ['drive:' + id, { id, ...value(i) }];
}));

function morning(t, { restores = 264, retries = 82, changes = 3, pause = 0, expired = false,
  first = true, windows = false, listDelay = 0, interrupt = false, seed = false, split = false, overlap = false, spentWalk = false, loseLease = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'drive-day-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json'), path = join(dir, '.brain-ingest-drive.json');
  writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
  const clock = virtualClock(start), w = world({ clock, policy }), events = [], runs = [];
  for (let i = 0; i < changes; i++) {
    w.add('new' + i, 'text'); w.change('new' + i, start - 1000 + i);
  }
  const state = { ...w.state, sync_token: 'c0', drive_incremental_started_at: new Date(start - 86400000).toISOString(),
    drive_accepted_parts: {}, drive_scanned_versions: {}, ingest_pending_families: {},
    drive_restore_pending: rows('restore', restores, () => ({ reason: 'current_database_unconfirmed' })),
    drive_failures: rows('retry', retries, i => ({ retryable: true,
      code: i < 53 ? 'ingest_write_failed' : i < 81 ? 'file_failed' : 'ocr_page_timeout' })),
    drive_pending_removals: rows('held', 1341, () => ({ reason: 'trashed' })),
    drive_first_load: policy.rootFolderIds.slice(0, first ? 2 : 0).map(id => ({ id, shallow: false, checked: 3439 })),
  };
  for (const uid of Object.keys(state.drive_pending_removals)) state.done[uid] = 'kept';
  syncDriveFirstLoad(state, policy, () => {});
  if (overlap) {
    state.drive_restore_pending['drive:new1'] = { id: 'new1', reason: 'current_database_unconfirmed' };
    state.drive_failures['drive:new1'] = { id: 'new1', code: 'file_failed', retryable: true };
  }
  if (seed) delete state.sync_token;
  saveState(path, state);
  let locked = windows;
  const windowsSave = windows ? { platform: 'win32', sleep() {}, rename(from, to) {
    if (locked) { locked = false; events.push('busy'); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }
    renameSync(from, to);
  } } : {};
  const read = () => loadState(path, { strict: true, digest: true });
  const drive = { ...w.drive,
    startPageToken() { events.push('seed'); return 'c0'; },
    listChangePage(...args) {
      events.push('feed');
      if (expired) throw Object.assign(new Error('expired'), { status: 410 });
      if (listDelay) { clock.block(listDelay); listDelay = 0; }
      return w.drive.listChangePage(...args);
    },
    listFolderPage() {
      events.push('history');
      if (spentWalk) {
        spentWalk = false;
        clock.block(60000);
        throw Object.assign(new Error('slice spent'), { reason: 'requestDeadline' });
      }
      return { files: [], nextToken: null };
    },
    getFileMetadata(get, id, opts) {
      if (id.startsWith('re')) { events.push('retry'); throw new Error('still unreadable'); }
      if (id.startsWith('new')) events.push(id);
      return w.drive.getFileMetadata(get, id, opts);
    },
  };
  const daily = () => clock.run(() => runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'drive-day' }, manifest_path: manifest, max_runtime_minutes: 30,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    scheduledInvocation: true, now: () => new Date(clock.now()), readFreshness: () => ({}),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: (source, lease) => cmdLoad(manifest, {
      flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
      probes: { google_drive: () => ({ connected: true }) },
      commands: { ingestRemote: async () => {
        const current = read();
        let lost = false;
        const assertOwned = () => {
          if (lost) throw Object.assign(new Error('lost'), { code: 'source_ingest_lock_lost' });
        };
        const journal = openStateJournal({ path, state: current, base: loadedStateDigest(current),
          assertOwned, persist(value) {
            assertOwned();
            return saveState(path, value, { digest: true, ...windowsSave });
          } });
        try {
          const result = await w.run({ ...FAST, concurrency: interrupt || split || loseLease ? 1 : FAST.concurrency,
            state: current, drive, driveTurn: lease.driveTurn, dailyRecent: lease.dailyRecent,
            statePath: windows ? win32.join('C:\\Synthetic Folder', '.brain-ingest-drive.json') : path,
            receipt(row) { w.receipts.push(row); },
            deadlineAt: lease.deadlineAt, checkpoint: journal.checkpoint, save() {
              journal.save();
              if (loseLease && current.drive_change_page?.offset === 1) {
                events.push('stop');
                loseLease = false;
                lost = true;
                assertOwned();
              }
              if (split && current.drive_change_page?.offset === 1) {
                split = false;
                clock.block(60000);
              }
              if (interrupt && current.drive_change_page?.offset === 1) {
                interrupt = false;
                events.push('interrupt');
                clock.set(lease.deadlineAt);
              }
              // Model elapsed time at the initial KEEP observation, before the feed loop.
              if (pause && current.drive_pending_removals['drive:held0'].first_observed_at) {
                events.push('pause'); clock.block(pause); pause = 0;
              }
            } });
          if (journal.pending()) journal.checkpoint();
          return result;
        } finally { journal.close(); runs.push(read().drive_incremental_last_run); }
      } },
    }),
  }));
  const run = async () => {
    const dailyResult = await daily(), [row] = dailyResult.sources;
    const owner = ownerSourceStatus({ ...row, kind: 'drive' }, { scheduled: true, now: clock.now() });
    t.diagnostic(JSON.stringify({ first: runs[0], windows: runs.length, events: events.slice(0, 7),
      writes: w.log.length, status: row.status, owner: owner.sentence, ms: clock.now() - start }));
    return { row, owner, state: read(), dailyResult };
  };
  return { run, events, runs, w, clock, path };
}

function preserved(state, restores, retries = 82) {
  assert.equal(Object.keys(state.drive_restore_pending).length, restores);
  assert.deepEqual(Object.keys(state.drive_restore_pending), Object.keys(rows('restore', restores, () => ({}))));
  assert.ok(Object.values(state.drive_restore_pending).every(item => item.reason === 'current_database_unconfirmed'));
  for (let i = 0; i < retries; i++) assert.equal(state.drive_failures['drive:retry' + i].retryable, true);
  assert.equal(Object.keys(state.drive_pending_removals).length, 1341);
  for (const [uid, item] of Object.entries(state.drive_pending_removals)) {
    assert.equal(state.done[uid], 'kept');
    assert.equal(item.reason, 'trashed');
    assert.equal(item.resolution, undefined);
  }
}

for (const [name, options] of [
  ['spent before listing', { pause: 228000 }], ['spent while listing', { listDelay: 228000 }],
  ['fast feed', {}], ['no restores', { restores: 0 }], ['one restore', { restores: 1, retries: 0 }],
  ['large queue', { restores: 5000 }], ['new first load', { first: false }], ['no token', { first: false, seed: true }], ['Windows', { windows: true }],
]) test('Drive daily reads three changes before a stuck backlog: ' + name, async t => {
  const h = morning(t, options);
  const { state, row, dailyResult, owner } = await h.run();
  if (options.windows) assert.ok(h.events.includes('busy'));
  if (options.pause) {
    assert.equal(h.events[0], 'pause');
    assert.equal(Date.parse(h.runs[0].completed_at) - Date.parse(h.runs[0].started_at), 228000);
  }
  if (options.pause || options.listDelay) {
    const first = h.runs[0];
    assert.equal(first.recent_pass, true);
    assert.deepEqual([first.pages, first.scanned, first.retryable_failures, first.recovery_pending], [0, 0, 82, 264]);
    assert.equal(first.more_history, true);
    assert.equal(first.cause, undefined);
  }
  assert.deepEqual(h.w.log.map(x => x.id).sort(), ['new0', 'new1', 'new2']);
  assert.deepEqual(h.events.filter(id => id.startsWith('new')), ['new2', 'new1', 'new0']);
  for (const id of ['new2', 'new1', 'new0']) {
    assert.ok(h.events.indexOf('history') > h.events.indexOf(id));
    assert.ok(h.events.indexOf('retry') > h.events.indexOf(id));
  }
  assert.ok(h.clock.now() < start + 1800000);
  assert.equal(state.sync_token, 'c3');
  preserved(state, options.restores ?? 264, options.retries);
  assert.ok(h.runs.every(r => !r.complete));
  // A completed feed check is independent of the outstanding file retries.
  if (options.restores === 0) assert.equal(h.runs.at(-1).drive_feed_checked, true);
  else assert.ok(h.runs.every(r => !r.drive_feed_checked));
  assert.equal(dailyResult.status, 'partial');
  assert.equal(row.status, 'partial');
  assert.equal(row.check_verified, false);
  assert.equal(row.freshness_advanced, false);
  assert.equal(row.drive_files_read, 3);
  assert.equal(row.drive_waiting, (options.restores ?? 264) + (options.retries ?? 82));
  assert.match(owner.sentence, /partly/i);
  assert.ok(owner.sentence.includes(((options.restores ?? 264) + (options.retries ?? 82)).toLocaleString('en-US')));
});

test('a 410 never turns into a new baseline or a folder walk', async t => {
  const h = morning(t, { expired: true });
  const { row, state } = await h.run();
  assert.deepEqual(h.events, ['feed']);
  assert.equal(row.status, 'failed');
  assert.equal(state.sync_token, 'c0');
  assert.equal(h.w.log.length, 0);
  preserved(state, 264);
});

test('quiet feed with a stalled retry keeps the checked token and reports the gap', async t => {
  const h = morning(t, { changes: 0 });
  const { row, state, owner } = await h.run();
  assert.equal(h.events[0], 'feed');
  assert.ok(h.events.includes('retry'));
  assert.equal(state.sync_token, 'c0');
  assert.equal(h.w.log.length, 0);
  assert.equal(row.status, 'partial');
  assert.match(owner.sentence, /346/);
  preserved(state, 264);
});

test('a second daily resumes a saved prefix and a third does not write it again', async t => {
  const h = morning(t, { interrupt: true });
  const first = await h.run();
  assert.ok(h.events.includes('interrupt'));
  assert.equal(first.state.drive_change_page.offset, 1);
  assert.equal(first.state.sync_token, 'c0');
  assert.equal(h.w.log.length, 1);
  assert.equal(first.row.status, 'partial');
  assert.equal(first.row.check_verified, false);
  preserved(first.state, 264);
  const next = await h.run();
  assert.equal(next.state.sync_token, 'c3');
  assert.equal(next.row.status, 'partial');
  assert.equal(h.w.log.length, 3);
  const again = await h.run();
  assert.equal(again.row.status, 'partial');
  assert.deepEqual(h.w.log.map(x => x.id).sort(), ['new0', 'new1', 'new2']);
  preserved(again.state, 264);
});

test('a new feed failure cannot be reported as just the old queue', async t => {
  const h = morning(t);
  const read = h.w.drive.getFileMetadata;
  h.w.drive.getFileMetadata = (get, id, opts) => {
    if (id === 'new2') throw new Error('current failure');
    return read(get, id, opts);
  };
  const { state, row, owner, dailyResult } = await h.run();
  assert.ok(h.events.includes('new2'));
  assert.ok(state.drive_failures['drive:new2']);
  assert.notEqual(row.reason_code, 'drive_backlog');
  assert.deepEqual(h.w.log.map(x => x.id).sort(), ['new0', 'new1']);
  assert.equal(dailyResult.status, 'partial');
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_files_read, 2);
  assert.equal(row.drive_waiting, 347);
  assert.equal(row.check_verified, false);
  assert.equal(row.cause.stage, 'file_failed');
  assert.match(owner.sentence, /partly.*347.*could not be read/i);
  preserved(state, 264);
});

test('no accepted change and three new failures still fail the daily', async t => {
  const h = morning(t);
  const read = h.w.drive.getFileMetadata;
  h.w.drive.getFileMetadata = (get, id, opts) => {
    if (id.startsWith('new')) throw new Error('current failure');
    return read(get, id, opts);
  };
  const { state, row } = await h.run();
  for (const id of ['new0', 'new1', 'new2']) assert.ok(state.drive_failures['drive:' + id]?.retryable);
  assert.equal(h.w.log.length, 0);
  assert.equal(row.status, 'failed');
  preserved(state, 264);
});

test('quiet feed after a spent first minute still records a successful check of changes', async t => {
  const h = morning(t, { pause: 228000, changes: 0 });
  const { state, row, owner } = await h.run();
  assert.equal(h.events[0], 'pause');
  assert.ok(h.events.includes('feed'));
  assert.ok(h.events.includes('retry'));
  assert.equal(h.w.log.length, 0);
  assert.equal(row.status, 'partial');
  assert.match(owner.sentence, /partly.*346/);
  preserved(state, 264);
});

test('changes spilling into a second minute precede the first old-file attempt', async t => {
  const h = morning(t, { split: true });
  const { state, row } = await h.run();
  assert.equal(h.runs[0].scanned, 1);
  assert.equal(h.runs[0].pages, 0);
  assert.deepEqual(h.events.filter(id => id.startsWith('new')), ['new2', 'new1', 'new0']);
  assert.ok(h.events.indexOf('retry') > h.events.indexOf('new0'));
  assert.equal(row.drive_files_read, 3);
  preserved(state, 264);
});

test('a short page begins with the newest change even when the minute ends after one file', async t => {
  const h = morning(t, { interrupt: true });
  const { state } = await h.run();
  assert.ok(h.events.includes('interrupt'));
  assert.deepEqual(h.w.log.map(x => x.id), ['new2']);
  assert.equal(state.drive_change_page.offset, 1);
  assert.equal(state.sync_token, 'c0');
});

test('a repeated file in the feed and both queues is written once', async t => {
  const h = morning(t, { overlap: true });
  h.w.change('new1', start);
  const { state, row } = await h.run();
  assert.equal(state.sync_token, 'c4');
  assert.equal(row.drive_waiting, 346);
  assert.equal(h.w.log.filter(x => x.id === 'new1').length, 1);
  assert.equal(state.drive_restore_pending['drive:new1'], undefined);
  assert.equal(state.drive_failures['drive:new1'], undefined);
  preserved(state, 264);
});

test('pending restores still have a count when the budget ends before the first retry', async t => {
  const h = morning(t, { retries: 0, interrupt: true });
  const { dailyResult, row, owner, state } = await h.run();
  assert.ok(h.events.includes('interrupt'));
  assert.equal(h.w.log.length, 1);
  assert.equal(dailyResult.status, 'partial');
  assert.equal(row.check_verified, false);
  assert.match(owner.sentence, /partly.*264/);
  preserved(state, 264, 0);
});

test('an ordinary minute spent before retry admission hands on without a recovery block', async t => {
  const h = morning(t, { spentWalk: true });
  const { row, state } = await h.run();
  assert.ok(h.events.includes('history'));
  assert.equal(h.runs[1].scanned, 0);
  assert.equal(h.runs[1].more_history, true);
  assert.equal(h.runs[1].cause, undefined);
  assert.ok(h.events.includes('retry'));
  assert.equal(row.drive_files_read, 3);
  preserved(state, 264);
});

test('ten of ten restores failing again end the recovery pass and leave the page committed', async t => {
  const h = morning(t, { retries: 0, restores: 10 });
  const { row, state } = await h.run();
  assert.equal(h.events.filter(event => event === 'retry').length, 10);
  assert.equal(Object.keys(state.drive_failures).length, 10);
  assert.equal(row.drive_waiting, 10);
  assert.equal(row.drive_files_read, 3);
  assert.equal(state.sync_token, 'c3');
  preserved(state, 10, 0);
});

test('lost lease after the first journaled offset reopens the saved suffix without a second write', async t => {
  const h = morning(t, { loseLease: true });
  const first = await h.run();
  assert.ok(h.events.includes('stop'));
  assert.equal(h.w.log.length, 1);
  assert.equal(JSON.parse(readFileSync(h.path, 'utf8')).drive_change_page, undefined);
  assert.equal(first.state.drive_change_page.offset, 1);
  assert.equal(first.state.sync_token, 'c0');
  assert.equal(first.row.status, 'failed');
  const next = await h.run();
  assert.equal(next.row.status, 'partial');
  assert.equal(next.row.drive_files_read, 2);
  assert.deepEqual(h.w.log.map(x => x.id).sort(), ['new0', 'new1', 'new2']);
  assert.equal(next.state.sync_token, 'c3');
  preserved(next.state, 264);
});

test('the first changes request and its retries share one minute, then resume the same token', async t => {
  const h = morning(t), attempts = [], tokens = [];
  const list = h.w.drive.listChangePage;
  h.w.drive.listChangePage = (get, token, opts) => {
    tokens.push(token);
    if (tokens.length > 1) return list(get, token, opts);
    return listChangePage(get, token, { ...opts, now: h.clock.now,
      sleep: ms => h.clock.block(Math.min(ms, 1000)),
      fetchImpl() {
        attempts.push(h.clock.now());
        const remaining = (opts.deadlineAt ?? Infinity) - h.clock.now();
        const wait = attempts.length === 4 ? 57000 : 56000;
        h.clock.block(Math.min(wait, remaining));
        if (remaining <= wait) throw new DOMException('expired', 'TimeoutError');
        if (attempts.length < 4) return Response.json({ error: {} }, { status: 503 });
        return Response.json({ changes: h.w.feed.map(({ fileId }) => ({ fileId, file: h.w.files.get(fileId) })),
          newStartPageToken: 'c3' });
      } });
  };
  const { state, row } = await h.run();
  assert.ok(attempts.length >= 2);
  const [first] = h.runs;
  assert.deepEqual([first.pages, first.scanned, first.more_history], [0, 0, true]);
  assert.equal(Date.parse(first.completed_at) - Date.parse(first.started_at), 60000);
  assert.deepEqual(tokens.slice(0, 2), ['c0', 'c0']);
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_files_read, 3);
  assert.equal(state.sync_token, 'c3');
  preserved(state, 264);
});

test('Windows busy rename preserves the new failure once across reloads and accepts it next run', async t => {
  const h = morning(t, { windows: true, restores: 0, retries: 0 });
  const read = h.w.drive.getFileMetadata;
  let blocked = true;
  h.w.drive.getFileMetadata = (get, id, opts) => {
    if (blocked && id === 'new2') throw new Error('single file fault');
    return read(get, id, opts);
  };
  const first = await h.run();
  assert.ok(h.events.includes('busy'));
  assert.deepEqual(h.events.filter(id => id.startsWith('new')), ['new2', 'new1', 'new0']);
  assert.equal(first.row.drive_waiting, 1);
  assert.equal(first.state.drive_failures['drive:new2'].retryable, true);
  assert.equal(h.w.log.length, 2);
  blocked = false;
  const second = await h.run();
  assert.deepEqual(h.w.log.map(item => item.id).sort(), ['new0', 'new1', 'new2']);
  assert.deepEqual(second.state.drive_failures, {});
  preserved(second.state, 0, 0);
});
