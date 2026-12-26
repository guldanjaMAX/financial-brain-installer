// What the owner reads after a daily must match what is really left to do in Drive.
// Real: daily loop, loader, Drive engine, saved state, owner sentence. Modelled: Google, the Brain, the clock.
import { CURRENT_VERSION } from './helpers/package-version.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdLoad } from '../brain.mjs';
import { loadState, saveState, loadedStateDigest } from '../ingest/run.mjs';
import { openStateJournal } from '../ingest/state-journal.mjs';
import { readCurrentIngestParts } from '../operations/ingest-part-proof.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveFirstLoadProgress, syncDriveFirstLoad } from '../operations/drive-repair.mjs';
import { saveFailureReason } from '../operations/drive-incremental.mjs';
import { ownerSourceStatus } from '../worker/src/lib/owner-source-status.js';
import { FAST, virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const start = Date.parse('2026-12-22T16:22:20Z'), DAY = 86_400_000;
const policy = { rootFolderIds: ['root0'] };
const waiting = (...ids) => Object.fromEntries(ids.map(id => ['drive:' + id, { id, retryable: true, code: 'file_failed' }]));

/** One owner's Drive over several dailies. `prepare` fills Google and the saved state. */
function owner(t, { state = {}, prepare = () => {}, google = drive => drive, unreadable = [], peers = [], engine = () => ({}) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'drive-truth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'manifest.json'), path = join(dir, '.brain-ingest-drive.json');
  writeFileSync(manifest, JSON.stringify({ corpora: { google_drive: { enabled: true } } }));
  const clock = virtualClock(start), w = world({ clock }), windows = [], tried = [];
  const saved = { ...w.state, sync_token: 'c0', drive_incremental_started_at: new Date(start - DAY).toISOString(),
    drive_accepted_parts: {}, drive_scanned_versions: {}, ingest_pending_families: {}, drive_restore_pending: {},
    drive_failures: {}, drive_pending_removals: {}, drive_first_load: [{ id: 'root0', shallow: false, checked: 10 }], ...state };
  prepare(w, saved);
  syncDriveFirstLoad(saved, policy, () => {});
  saveState(path, saved);
  const bad = new Set(unreadable);
  const drive = google({ ...w.drive, getFileMetadata(get, id, opts) {
    if (bad.has(id)) { tried.push(id); throw new Error('still unreadable'); }
    return w.drive.getFileMetadata(get, id, opts);
  } }, w);
  const read = () => loadState(path, { strict: true, digest: true });
  const ledgers = {};
  const store = name => ({ read: () => ledgers[name] ?? null, write: value => { ledgers[name] = structuredClone(value); } });
  const ingest = async lease => {
    const current = read();
    const journal = openStateJournal({ path, state: current, base: loadedStateDigest(current), assertOwned() {},
      persist: value => saveState(path, value, { digest: true }) });
    try {
      const result = await w.run({ ...FAST, state: current, drive, driveTurn: lease.driveTurn, dailyRecent: lease.dailyRecent, deadlineAt: lease.deadlineAt,
        checkpoint: journal.checkpoint, save: journal.save, receipt: row => { w.receipts.push(row); },
        readStoredPage: () => ({ families: new Set([...w.stored.keys()].map(id => 'drive:' + id)), nextCursor: null }), ...engine(w) });
      if (journal.pending()) journal.checkpoint();
      windows.push(result);
      return result;
    } finally { journal.close(); }
  };
  const source = (key, run_key = key) => ({ key, run_key, source_names: [run_key === 'google_drive' ? 'drive' : key],
    class: 'machine-pull', owner: 'daily-task', status: 'ready' });
  /** One daily, `hours` after the last one. */
  const day = async ({ hours = 0, minutes = 30, scheduled = true, before = () => {}, catchUp } = {}) => {
    clock.block(hours * 3_600_000);
    await before(w, clock.now());
    const from = windows.length;
    const daily = await clock.run(() => runDailyRefresh({
      plan: { ready: true, enabled: true, identity: { id: 'drive-truth' }, manifest_path: manifest, max_runtime_minutes: minutes,
        sources: [source('google_drive'), ...peers.map(name => source(name))],
        ...(catchUp ? { cron: catchUp.cron, timezone: catchUp.timezone, source_plan_hash: 'sha256:' + 'a'.repeat(64) } : {}) },
      scheduledCatchup: catchUp && { definitionHash: 'sha256:' + 'b'.repeat(64), attemptStore: store('attempt') },
      scheduledInvocation: scheduled, now: () => new Date(clock.now()), readFreshness: () => ({}),
      progressStore: store('progress'), turnStore: store('turns'), acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: (given, lease) => given.run_key !== 'google_drive' ? { status: 'complete', loaded: 1 }
        : cmdLoad(manifest, { flags: { only: given.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
          probes: { google_drive: () => ({ connected: true }) }, commands: { ingestRemote: () => ingest(lease) } }),
    }));
    const row = daily.sources.find(entry => entry.source === 'drive');
    const told = ownerSourceStatus({ ...row, kind: 'drive' }, { scheduled: true, now: clock.now() });
    t.diagnostic(JSON.stringify({ day: daily.status, drive: row.status, reason: row.reason_code, windows: windows.length - from, told: told.sentence }));
    return { daily, row, told, state: read(), windows: windows.slice(from) };
  };
  return { day, w, clock, windows, tried, bad, path, read, ledgers };
}
const files = (w, prefix, count, at = start - DAY) => {
  for (let i = 0; i < count; i++) { w.add(prefix + i, 'text', { at }); w.change(prefix + i, at + i); }
};
/** Files that an earlier load brought in, each with the exact proof it leaves behind. */
const loaded = (w, state, count) => {
  const database = { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 };
  for (let i = 0; i < count; i++) {
    const id = 'kept' + i, at = start - 90 * DAY, part = w.partOf({ source_id: id, content: `${id} as it was loaded` });
    w.add(id, 'text', { at }); w.stored.set(id, part); state.done['drive:' + id] = 'loaded';
    state.drive_accepted_parts['drive:' + id] = { revision: 'loaded', policy_fingerprint: 'scope', database, geometry: { size: 1000, overlap: 100 }, parts: [part] };
  }
};
const old = (w, prefix, count) => { for (let i = 0; i < count; i++) w.add(prefix + i, 'text', { at: start - 90 * DAY }); };

for (const [name, options] of [
  ['the first load is still open', { state: { drive_first_load: null }, prepare(w, state) { delete state.drive_first_load; old(w, 'old', 600); } }],
  ['a long list of changes is still open', { prepare(w) { files(w, 'new', 1500); } }],
]) test('one waiting file does not hide that more is still to load: ' + name, async t => {
  const h = owner(t, { ...options, unreadable: ['again'], state: { ...options.state, drive_failures: waiting('again') } });
  const { row, told } = await h.day();
  assert.ok(h.w.stored.size < h.w.files.size - 10, 'this day cannot finish');
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_more, true);
  assert.match(told.sentence, /files came in, and more are still to load\. 1 more is still waiting/);
});

test('a finished Drive with one waiting file does not claim that more is still to load', async t => {
  const h = owner(t, { unreadable: ['again'], state: { drive_failures: waiting('again') }, prepare(w) { files(w, 'new', 3); } });
  const { row, told } = await h.day();
  assert.equal(row.drive_more, undefined);
  assert.match(told.sentence, /3 files came in\. 1 more is still waiting/);
  const quiet = await h.day({ hours: 24 });
  assert.equal(quiet.row.drive_more, undefined);
  assert.match(quiet.told.sentence, /No new files came in\. 1 more is still waiting/);
});

test('files loaded before anything had to wait are counted too', async t => {
  // Newest first, so the oldest change is read last, in the second minute.
  const h = owner(t, { unreadable: ['new0'], prepare(w) { files(w, 'new', 60); } });
  const { row, told } = await h.day();
  assert.equal(h.w.stored.size, 59);
  assert.ok(h.windows[0].drive_backlog === undefined && h.windows[0].created > 0, 'the first minute had nothing waiting');
  assert.equal(row.drive_files_read, 59);
  assert.match(told.sentence, /59 files came in\. 1 more is still waiting/);
});

test('one unreadable file at the end does not turn a day that loaded 36 files into a failed day', async t => {
  // The first minute has room for 36 files. The oldest change is alone in the second one and cannot be read.
  const h = owner(t, { unreadable: ['new0'], prepare(w) { files(w, 'new', 37); } });
  const { daily, row, told } = await h.day();
  assert.equal(h.windows[0].created, 36);
  assert.ok(h.windows.length > 1 && h.windows.slice(1).every(window => window.created === 0));
  assert.equal(daily.status, 'partial');
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_files_read, 36);
  assert.match(told.sentence, /36 files came in\. 1 more is still waiting.*Some files could not be read this time/);
});

for (const unreadable of [[], ['again']]) test(`a manual update that Drive filled is not failed${unreadable.length ? ' because one file waits' : ''}`, async t => {
  const h = owner(t, { unreadable, peers: ['quickbooks'], state: { drive_failures: waiting(...unreadable) }, prepare(w) { files(w, 'new', 1500); } });
  const { daily } = await h.day({ scheduled: false, minutes: 10 });
  const peer = daily.sources.find(entry => entry.source === 'quickbooks');
  assert.equal(peer.reason_code, 'daily_runtime_budget', 'the next source got no turn');
  assert.equal(daily.status, 'partial');
});

test('a Drive that changes all day still loads its older files and tries a waiting file', async t => {
  const h = owner(t, { state: { drive_first_load: null, drive_failures: waiting('again') },
    prepare(w, state) { delete state.drive_first_load; old(w, 'old', 60); w.add('again', 'text', { at: start - 9 * DAY }); files(w, 'new', 2500); } });
  const { row } = await h.day();
  assert.equal(row.drive_more, undefined, 'the waiting file is loaded, nothing waits any more');
  assert.ok(h.w.stored.has('again'));
  assert.ok([...h.w.stored.keys()].filter(id => id.startsWith('old')).length >= 10);
  assert.ok([...h.w.stored.keys()].filter(id => id.startsWith('new')).length > 600, 'the new files keep most of the time');
});

test('old files that use up a whole minute do not end the day in the middle of a long list', async t => {
  const stuck = Array.from({ length: 12 }, (_, i) => 'stuck' + i);
  const h = owner(t, { state: { drive_failures: waiting(...stuck) }, prepare(w) { files(w, 'new', 1500); },
    google: (drive, w) => ({ ...drive, async getFileMetadata(get, id, opts) {
      if (!stuck.includes(id)) return drive.getFileMetadata(get, id, opts);
      await w.clock.wait(61_000);
      throw new Error('no answer');
    } }) });
  const { row, windows } = await h.day();
  assert.ok(windows.length > 12, `the day ended after ${windows.length} minutes`);
  assert.ok(h.w.stored.size > 400);
  assert.equal(row.drive_waiting, 12);
});

test('a waiting file does not hide that deleted files wait for a removal review', async t => {
  const h = owner(t, { unreadable: ['again'], state: { drive_failures: waiting('again') }, prepare(w, state) {
    loaded(w, state, 5);
    for (let i = 0; i < 5; i++) { w.files.delete('kept' + i); w.change('kept' + i, start - 1000, { removed: true }); }
  } });
  const { row, told } = await h.day();
  assert.equal(h.w.stored.size, 5, 'the deleted files still answer in the Brain');
  assert.equal(row.drive_removal_reviews, 5);
  assert.equal(told.tier, 'catching_up', 'the copies stay by themselves, so the number alone asks nothing');
  assert.match(told.sentence, /1 more is still waiting.*5 files were deleted in Google Drive, or are no longer shared with you or chosen for your Brain\. Your Brain keeps its copies\. You do not have to do anything\.$/);
  assert.doesNotMatch(told.sentence, /until you decide|Help with my Brain/);
});

test('one deleted file has its own words, and what does need the owner keeps its place', () => {
  const row = { kind: 'drive', status: 'partial', reason_code: 'drive_backlog', drive_files_read: 3, drive_waiting: 1, drive_removal_reviews: 1 };
  const told = ownerSourceStatus(row, { scheduled: true, now: start });
  assert.equal(told.tier, 'catching_up');
  assert.match(told.sentence, / 1 file was deleted in Google Drive, or is no longer shared with you or chosen for your Brain\. Your Brain keeps its copy\. You do not have to do anything\.$/);
  assert.equal(ownerSourceStatus({ ...row, drive_waiting: 0, drive_held: 2 }, { scheduled: true, now: start }).tier, 'needs_you');
  assert.equal(ownerSourceStatus({ ...row, reason_code: 'drive_file_errors', cause: { stage: 'file_failed' } }, { scheduled: true, now: start }).tier, 'needs_you');
});

test('a deleted file does not make a Drive in its first load look finished', async t => {
  const h = owner(t, { state: { drive_first_load: null }, prepare(w, state) {
    delete state.drive_first_load; old(w, 'old', 400); loaded(w, state, 5);
    w.files.delete('kept0'); w.change('kept0', start - 1000, { removed: true });
  } });
  const { state } = await h.day({ minutes: 3 }), progress = driveFirstLoadProgress(state);
  assert.ok(progress.complete < progress.total, 'the first load is still open');
  const read = h.w.receipts.filter(row => row.status === 'error' && row.failure_evidence.feed_caught_up);
  assert.ok(read.length);
  for (const row of read) assert.equal(row.failure_evidence.error_class, 'unknown');
});

test('a deleted file that was never loaded is not told as a kept copy', async t => {
  const h = owner(t, { unreadable: ['again'], state: { drive_failures: waiting('again') }, prepare(w, state) {
    loaded(w, state, 2);
    w.files.delete('kept0'); w.change('kept0', start - 1000, { removed: true });
    for (let i = 0; i < 3; i++) w.change('stranger' + i, start - 1000, { removed: true });
  } });
  const { row } = await h.day();
  assert.equal(row.drive_removal_reviews, 1);
});

test('Google that never answers the change list is a failed check, not a Drive that is still loading', async t => {
  let silent = Infinity;
  const h = owner(t, { prepare(w) { files(w, 'new', 3); }, google: (drive, w) => ({ ...drive, async listChangePage(get, token, opts) {
    if (silent-- <= 0) return drive.listChangePage(get, token, opts);
    await w.clock.wait(Math.max(0, opts.deadlineAt - w.clock.now()));
    throw Object.assign(new Error('Google read deadline reached; resume the saved window'), { reason: 'requestDeadline' });
  } }) });
  const outage = await h.day();
  assert.equal(outage.row.status, 'failed');
  assert.equal(h.w.receipts.at(-1).status, 'error');
  assert.equal(outage.state.sync_token, 'c0');
  silent = 0;
  await h.day({ hours: 24 });
  assert.equal(h.w.stored.size, 3);
  assert.equal(h.w.receipts.at(-1).status, 'ready');
  // One slow minute, then an answer: the day goes on.
  silent = 1;
  const slow = await h.day({ hours: 24, before(w, at) { w.add('late', 'text', { at }); w.change('late', at); } });
  assert.ok(h.w.stored.has('late'));
  assert.ok(slow.windows.length > 1);
  assert.equal(slow.state.drive_list_unanswered, undefined);
});

test('files that stay unreadable for days neither pause Drive nor change what the owner is told', async t => {
  const h = owner(t, { unreadable: ['bad1', 'bad2', 'bad3'], state: { drive_failures: waiting('bad1', 'bad2', 'bad3') } });
  for (let day = 1; day <= 5; day++) {
    const { row, told } = await h.day({ hours: 24 });
    assert.equal(row.status, 'partial', 'day ' + day);
    assert.match(told.sentence, /No new files came in\. 3 more are still waiting/, 'day ' + day);
  }
  // Another run three hours later is not paused either: a new file is loaded.
  const later = await h.day({ hours: 3, before(w, at) { w.add('fresh', 'text', { at }); w.change('fresh', at); } });
  assert.ok(h.w.stored.has('fresh'));
  assert.equal(later.row.drive_files_read, 1);
});

test('a Drive that really stands still is still paused', async t => {
  // The folder walk never gets an answer, day after day.
  const h = owner(t, { unreadable: ['bad'], state: { drive_first_load: null, drive_failures: waiting('bad') },
    prepare(w, state) { delete state.drive_first_load; old(w, 'old', 5); },
    google: (drive, w) => ({ ...drive, async listFolderPage() { await w.clock.wait(31_000); throw Object.assign(new Error('no answer'), { reason: 'requestDeadline' }); } }) });
  let last;
  for (let day = 1; day <= 4; day++) last = await h.day({ hours: 24 });
  assert.equal(last.row.reason_code, 'source_progress_stalled');
});

test('a file whose three tries are used up is not called waiting for a retry', async t => {
  let tries = 0, healed = false;
  const h = owner(t, { prepare(w) { files(w, 'pdf', 2); files(w, 'good', 1); }, google: drive => ({ ...drive, toEnvelope(get, file, ...rest) {
    if (file.id.startsWith('pdf') && !healed) { tries++; throw new Error('extractor crashed'); }
    return drive.toEnvelope(get, file, ...rest);
  } }) });
  await h.day(); await h.day({ hours: 24 }); await h.day({ hours: 24 });
  const used = tries, later = await h.day({ hours: 24 });
  assert.equal(tries, used, 'nothing tries these files again');
  assert.equal(later.row.drive_waiting, 0);
  assert.equal(later.row.drive_held, 2);
  assert.equal(later.told.tier, 'needs_you');
  assert.match(later.told.sentence, /No new files came in\. 2 files could not be read and are tried again only after a change in Drive\.$/);
  // The owner saves a readable version of one of them. That is the change the line speaks of.
  healed = true;
  const repaired = await h.day({ hours: 24, before(w, at) { w.add('pdf0', 'text', { at, revision: 2 }); w.change('pdf0', at); } });
  assert.ok(h.w.stored.has('pdf0'));
  assert.equal(repaired.row.drive_held, 1);
});

test('a quiet day on which the only new file cannot be read says so', async t => {
  const h = owner(t, { unreadable: ['new0'], prepare(w) { files(w, 'new', 1); } });
  const { row, told } = await h.day();
  assert.equal(row.status, 'failed');
  assert.equal(told.tier, 'needs_you');
  assert.match(told.sentence, /No new files came in\. 1 more is still waiting.*Some files could not be read this time/);
});

/** The Brain needs `ms` for each answer. A request is cut off at its deadline, as a real one is. */
const slowBrain = (ms, cut = []) => w => ({ readCurrentParts: async input => {
  const left = input.deadlineAt === undefined ? Infinity : input.deadlineAt - w.clock.now();
  await w.clock.wait(Math.max(0, Math.min(left, ms)));
  if (left < ms) {
    cut.push(w.clock.now());
    throw Object.assign(new Error('no answer in time'), { code: 'NETWORK_UNREACHABLE', transport: 'timeout', retryable: true, driveRequestTimeout: true });
  }
  return readCurrentIngestParts({ ...input, request: w.args.request });
} });

test('an answer that is still under way when the check slice ends does not end Drive for the day', async t => {
  const cut = [], h = owner(t, { engine: slowBrain(8000, cut), prepare(w, state) { loaded(w, state, 60); } });
  const { windows, row } = await h.day();
  assert.deepEqual(cut, []);
  assert.notEqual(row.reason_code, 'brain_request_timeout');
  assert.deepEqual(windows.map(window => window.cause).filter(Boolean), []);
  assert.equal(windows.at(-1).complete, true);
});

test('300 loaded files and one new file a day are up to date every day', async t => {
  const h = owner(t, { prepare(w, state) { loaded(w, state, 300); } });
  for (let day = 1; day <= 4; day++) {
    const { windows, state } = await h.day({ hours: 24, before(w, at) { w.add('new' + day, 'text', { at }); w.change('new' + day, at); } });
    assert.ok(h.w.stored.has('new' + day));
    assert.equal(windows.at(-1).complete, true, 'day ' + day);
    assert.equal(state.drive_progress_recheck.complete, true);
  }
});

test('a check of loaded files that needs several minutes is finished on the same day', async t => {
  const cut = [], h = owner(t, { engine: slowBrain(8000, cut), prepare(w, state) { loaded(w, state, 600); } });
  const { windows, state } = await h.day();
  assert.ok(windows.length > 1 && windows.length < 5, `${windows.length} minutes`);
  assert.deepEqual(cut, []);
  assert.equal(windows.at(-1).complete, true);
  assert.equal(state.drive_progress_recheck.complete, true);
});

test('files that this check finds missing in the Brain are loaded again on the same day', async t => {
  const h = owner(t, { prepare(w, state) { loaded(w, state, 300); for (const id of ['kept97', 'kept98', 'kept99']) w.stored.delete(id); } });
  const { windows, state } = await h.day();
  assert.deepEqual(h.w.log.filter(entry => entry.kind === 'write').map(entry => entry.id).sort(), ['kept97', 'kept98', 'kept99']);
  assert.deepEqual(state.drive_restore_pending, {});
  assert.equal(windows.at(-1).complete, true);
});

// A real rejected part receipt. Count attempted POSTs separately from durable writes.
function writeFaults(bad, { concurrency = FAST.concurrency, afterFailure, errorFor, ...settings } = {}) {
  const posts = [];
  const engine = w => ({ concurrency, ...settings, async sendBatches(input) {
    const item = input.groups[0][0], id = item.envelope.source_id;
    posts.push(id);
    if (!bad.has(id)) return w.args.sendBatches(input);
    input.onResult(item, { status: 'failed', code: 'ingest_write_failed', retryable: true, retry_class: 'retry', error: errorFor?.(id) });
    afterFailure?.(w);
    return { failed: 1 };
  } });
  return { engine, posts };
}

for (const count of [0, 1, 20]) test('daily Drive settles the suffix with ' + count + ' isolated write failures', async t => {
  const bad = new Set(Array.from({ length: count }, (_, i) => 'file' + 3 * i));
  const { engine, posts } = writeFaults(bad);
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 61); } });
  const { row, told, state } = await h.day();
  assert.equal(state.sync_token, 'c61');
  assert.equal(posts[0], 'file60');
  assert.equal(new Set(posts).size, 61);
  assert.equal(posts.length, 61, 'one POST per identity, including explicit write failures');
  assert.equal(h.w.stored.size, 61 - count);
  assert.equal(h.w.log.length, h.w.stored.size);
  assert.equal(Object.keys(state.drive_failures).length, count);
  if (!count) {
    // The injected inventory has no freshness receipt. Keep the real writes
    // visible without certifying freshness.
    assert.equal(state.drive_incremental_last_run.complete, true);
    assert.equal(row.status, 'partial');
    assert.equal(row.check_verified, false);
    assert.match(told.sentence, /61 files came in/);
    return;
  }
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_waiting, count);
  assert.equal(row.drive_files_read, 61 - count);
  assert.match(told.sentence, /partly loaded.*still waiting/);
  assert.equal(state.drive_failures['drive:file0'].parts[0].source_id, 'file0');
  assert.equal(row.check_verified, false);
  bad.clear();
  const again = await h.day({ hours: 24 });
  assert.ok(again.windows.length > 1);
  assert.equal(h.w.stored.size, 61);
  assert.equal(h.w.log.length, 61);
  assert.deepEqual(again.state.drive_failures, {});
});

test('a failed change also in a folder, family check and restore queue waits for the next daily', async t => {
  const bad = new Set(['bad']), { engine, posts } = writeFaults(bad, { concurrency: 1 });
  const h = owner(t, { engine, prepare(w, state) {
    delete state.drive_first_load;
    w.add('bad', 'text'); w.change('bad', start);
    old(w, 'old', 9);
    state.drive_restore_pending['drive:bad'] = { id: 'bad', reason: 'current_database_unconfirmed' };
    state.drive_pending_removals['drive:bad'] = { id: 'bad', reason: 'replacement_family_needs_review' };
    state.done['drive:other'] = 'accepted';
    state.drive_pending_removals['drive:other'] = { id: 'other', reason: 'trashed' };
  } });
  const { state, row, windows } = await h.day();
  assert.ok(windows.length > 2 && windows[0].failed === 1);
  assert.equal(state.drive_first_load[0].checked, 10);
  assert.equal(posts.filter(id => id === 'bad').length, 1);
  assert.equal(row.drive_waiting, 1);
  assert.equal(row.drive_files_read, 9);
  assert.equal(state.drive_failures['drive:bad'].code, 'ingest_write_failed');
  assert.equal(state.done['drive:other'], 'accepted');
  assert.equal(state.drive_pending_removals['drive:other'].resolution, undefined);
  bad.clear();
  const next = await h.day();
  assert.equal(posts.filter(id => id === 'bad').length, 2);
  assert.equal(h.w.log.length, 10);
  assert.deepEqual(next.state.drive_restore_pending, {});
  assert.deepEqual(next.state.drive_failures, {});
});

for (const good of [0, 1]) test('daily Drive stops a run of failures across windows after ' + good + ' good files', async t => {
  const bad = new Set(Array.from({ length: 20 }, (_, i) => 'file' + i));
  const { engine, posts } = writeFaults(bad, { concurrency: 1, limits: { maxFiles: 3 } });
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 20 + good); } });
  const { state, row, told, windows } = await h.day();
  assert.ok(windows.length >= 2);
  assert.equal(posts.length, 5 + good);
  assert.equal(state.drive_change_page.offset, 5 + good);
  assert.equal(state.sync_token, 'c0');
  assert.equal(Object.keys(state.drive_failures).length, 5);
  assert.equal(row.status, good ? 'partial' : 'failed');
  assert.match(told.sentence, /stopped.*5 .*in a row/i);
  assert.equal(row.drive_waiting, 5);
  bad.clear();
  await h.day({ hours: 24 });
  assert.equal(h.w.stored.size, 20 + good);
  assert.equal(h.w.log.length, 20 + good);
});

test('a definitive write failure at the end of the daily lease keeps its folder offset and old text', async t => {
  const bad = new Set(['old1']);
  const { engine, posts } = writeFaults(bad, { afterFailure: w => w.clock.set(start + 60000) });
  const h = owner(t, { engine, prepare(w, state) {
    delete state.drive_first_load;
    state.done['drive:old1'] = 'accepted';
    old(w, 'old', 3);
  } });
  const { state, row } = await h.day({ minutes: 1 });
  assert.deepEqual(posts, ['old0', 'old1']);
  assert.equal(state.done['drive:old1'], 'accepted');
  assert.equal(state.drive_failures['drive:old1']?.code, 'ingest_write_failed');
  assert.equal(state.drive_first_load[0].walk.page.offset, 2);
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_waiting, 1);
  bad.clear();
  await h.day({ hours: 24 });
  assert.deepEqual(h.w.log.map(entry => entry.id).sort(), ['old0', 'old1', 'old2']);
});

for (const status of [401, 403]) test('a shared access error stops a daily folder walk immediately ' + status, async t => {
  const calls = [];
  const h = owner(t, { prepare(w, state) { delete state.drive_first_load; old(w, 'old', 3); },
    google: drive => ({ ...drive, getFileMetadata(get, id, opts) {
      if (id.startsWith('old')) calls.push(id);
      if (id === 'old1') throw Object.assign(new Error('shared'), { status });
      return drive.getFileMetadata(get, id, opts);
    } }) });
  const { row, state, told } = await h.day();
  assert.deepEqual(calls, ['old0', 'old1']);
  assert.equal(state.drive_first_load[0].walk.page.offset, 1);
  assert.equal(row.status, 'partial');
  assert.equal(row.check_verified, false);
  assert.match(told.sentence, /partly loaded/i);
  assert.equal(row.drive_waiting, 1);
  assert.match(told.sentence, /1 more is still waiting/);
  assert.match(told.sentence, status === 401 ? /reconnect/i : /access|permission/i);
});

test('daily Drive does not turn storage exhaustion into a file retry', async t => {
  const calls = [];
  const h = owner(t, { prepare(w) { files(w, 'file', 4); }, engine: () => ({ concurrency: 1, sendBatches(input) {
    calls.push(input.groups[0][0].envelope.source_id);
    throw Object.assign(new Error('storage full'), { code: 'storage_full' });
  } }) });
  await assert.rejects(h.day(), { code: 'storage_full' });
  assert.deepEqual(calls, ['file3']);
  assert.equal(h.read().drive_change_page.offset, 0);
  assert.deepEqual(h.read().drive_failures, {});
});

test('three distinct failed write days move the same revision behind other work without losing the retry', async t => {
  const bad = new Set(['a']), { engine, posts } = writeFaults(bad, { concurrency: 1 });
  const h = owner(t, { engine, prepare(w) { w.add('a', 'text'); w.change('a', start); } });
  for (const [hours, days] of [[0, 1], [1, 1], [24, 2], [24, 3]]) {
    const { state } = await h.day({ hours });
    const failure = state.drive_failures['drive:a'];
    assert.equal(failure.code, 'ingest_write_failed');
    assert.equal(failure.write_failed_days, days);
    assert.equal(failure.retryable, true);
  }
  const saved = h.read();
  saved.drive_restore_pending['drive:a'] = { id: 'a', reason: 'current_database_unconfirmed' };
  saved.drive_restore_pending['drive:z'] = { id: 'z', reason: 'current_database_unconfirmed' };
  saved.drive_retry_after = 'drive:z';
  saveState(h.path, saved);
  posts.length = 0;
  const { row, state } = await h.day({ hours: 24, before(w, at) {
    w.add('z', 'text'); w.add('fresh', 'text', { at }); w.change('fresh', at);
  } });
  assert.deepEqual(posts, ['fresh', 'z', 'a']);
  assert.equal(state.drive_failures['drive:a'].write_failed_days, 3);
  assert.equal(row.drive_waiting, 1);
  assert.equal(row.drive_files_read, 2);
  const changed = await h.day({ hours: 24, before(w, at) {
    w.add('a', 'text', { at, revision: 2 }); w.change('a', at);
  } });
  assert.equal(changed.state.drive_failures['drive:a'].write_failed_days, 1);
  bad.clear();
  const recovered = await h.day({ hours: 24 });
  assert.deepEqual(recovered.state.drive_failures, {});
  assert.equal(h.w.log.length, 3);
});

test('Drive stops admitting folder entries on five consecutive failures and resumes the suffix', async t => {
  const bad = new Set(Array.from({ length: 20 }, (_, i) => 'old' + i));
  const { engine, posts } = writeFaults(bad);
  const h = owner(t, { engine, prepare(w, state) { delete state.drive_first_load; old(w, 'old', 20); } });
  const { row, state, told } = await h.day();
  assert.deepEqual(posts, ['old0', 'old1', 'old2', 'old3', 'old4']);
  assert.equal(row.status, 'failed');
  assert.equal(state.drive_first_load[0].walk.page.offset, 5);
  assert.match(told.sentence, /stopped.*5 .*in a row/i);
  bad.clear();
  const next = await h.day({ hours: 24 });
  assert.equal(next.state.drive_first_load[0].checked, 20);
  assert.equal(h.w.stored.size, 20);
  assert.equal(h.w.log.length, 20);
});

test('a new folder failure next to a restore does not cut off the next minute', async t => {
  const { engine, posts } = writeFaults(new Set(['old2']));
  const h = owner(t, { engine, prepare(w, state) {
    delete state.drive_first_load;
    old(w, 'old', 12);
    state.drive_restore_pending['drive:old2'] = { id: 'old2', reason: 'current_database_unconfirmed' };
  } });
  const { windows, row, state } = await h.day();
  const gap = windows.find(window => window.failed === 1);
  assert.ok(gap?.first_load.checked > 0);
  assert.equal(gap.recovery_pending, 1);
  assert.equal(gap.more_history, true);
  assert.ok(windows.indexOf(gap) < windows.length - 1);
  assert.equal(posts.length, 12);
  assert.equal(h.w.stored.size, 11);
  assert.equal(row.drive_waiting, 1);
  assert.equal(row.status, 'partial');
  assert.equal(row.check_verified, false);
  assert.equal(state.drive_first_load[0].checked, 12);
});

for (const status of [429, 503]) test('daily Drive does not repost an unconfirmed batch on HTTP ' + status, async t => {
  const calls = [];
  const h = owner(t, { prepare(w) { files(w, 'item', 1); }, engine: () => ({ sendBatches(input) {
    calls.push(input.groups[0][0].envelope.source_id);
    throw Object.assign(new Error('shared outage'), { status, driveRunWide: true });
  } }) });
  const { row, state, told } = await h.day();
  assert.deepEqual(calls, ['item0']);
  assert.equal(row.status, 'failed');
  assert.equal(state.drive_change_page.offset, 0);
  assert.equal(state.sync_token, 'c0');
  assert.equal(row.issue_code, status === 429 ? 'RATE_LIMITED' : 'REMOTE_UNAVAILABLE');
  assert.match(told.sentence, status === 429 ? /too many requests|rate limit/i : /unavailable|stopped answering/i);
});

test('daily Drive settles parallel outcomes in feed order before deciding whether to stop', async t => {
  const bad = new Set(Array.from({ length: 20 }, (_, i) => 'file' + 2 * i));
  const { engine, posts } = writeFaults(bad);
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 40); } });
  const { state, row } = await h.day();
  assert.equal(new Set(posts).size, 40);
  assert.equal(posts.length, 40);
  assert.equal(state.sync_token, 'c40');
  assert.equal(row.drive_waiting, 20);
  assert.equal(row.drive_files_read, 20);
  assert.equal(h.w.log.length, 20);
});

test('16 old write failures spend no time ahead of changes, a folder walk or a newer retry', async t => {
  const stuck = Array.from({ length: 16 }, (_, i) => 'a' + i);
  const { engine, posts } = writeFaults(new Set(stuck));
  const h = owner(t, { engine, prepare(w, state) {
    delete state.drive_first_load;
    files(w, 'fresh', 2);
    old(w, 'history', 12);
    old(w, 'a', 16);
    w.add('z', 'text');
    for (const id of stuck) {
      state.drive_failures['drive:' + id] = { id, code: 'ingest_write_failed', retryable: true, write_failed_days: 3,
        version: w.drive.driveVersion(w.files.get(id), w.drive.folderPathFor(w.files.get(id), { root0: w.files.get('root0') })), observed_at: new Date(start - DAY).toISOString() };
    }
    state.drive_restore_pending['drive:z'] = { id: 'z', reason: 'current_database_unconfirmed' };
  } });
  const { row, state, told } = await h.day();
  assert.deepEqual(posts.slice(0, 2), ['fresh1', 'fresh0']);
  assert.equal(h.w.stored.size, 15);
  assert.equal(state.drive_first_load[0].checked, 31);
  const firstLate = posts.findIndex(id => stuck.includes(id));
  assert.ok(firstLate >= 15, 'the late queue gets a turn only after all healthy work');
  assert.equal(new Set(posts).size, posts.length);
  assert.equal(row.drive_waiting, 16);
  assert.equal(Object.keys(state.drive_failures).length, 16);
  const boundary = posts.length;
  await h.day({ hours: 24 });
  assert.ok(posts.length > boundary);
  assert.equal(new Set(posts.slice(boundary)).size, posts.length - boundary);
  assert.ok(stuck.every(id => posts.includes(id)), 'the saved rotation reached all 16 files');
  assert.equal(h.w.log.length, 15, 'only the rejected files returned');
  assert.match(told.sentence, /16 more are still waiting.*last/i);
  assert.doesNotMatch(told.sentence, /will be tried again at the next update/i);
});

test('a duplicate feed event checks the current version before deferring a three-day write gap', async t => {
  const { engine, posts } = writeFaults(new Set(['stuck']), { concurrency: 1 });
  const h = owner(t, { engine, prepare(w, state) {
    files(w, 'fresh', 1);
    w.add('stuck', 'text', { at: start - DAY });
    w.change('stuck', start);
    const file = w.files.get('stuck');
    state.drive_failures['drive:stuck'] = { id: 'stuck', code: 'ingest_write_failed', retryable: true, write_failed_days: 3,
      version: w.drive.driveVersion(file, w.drive.folderPathFor(file, { root0: w.files.get('root0') })),
      observed_at: new Date(start - DAY).toISOString() };
  } });
  const { state } = await h.day();
  assert.equal(state.sync_token, 'c2');
  assert.deepEqual(posts, ['fresh0', 'stuck']);
  assert.equal(state.drive_failures['drive:stuck'].write_failed_days, 3);
});

test('a failed change rediscovered as a folder keeps its unvisited descendants for the next turn', async t => {
  const h = owner(t, { unreadable: ['branch'], prepare(w, state) {
    delete state.drive_first_load;
    w.folder('branch', 'root0'); w.change('branch', start);
    w.add('leaf', 'text', { parent: 'branch' });
  } });
  const first = await h.day();
  assert.deepEqual(h.tried, ['branch']);
  assert.equal(first.state.drive_failures['drive:branch'].retryable, true);
  assert.equal(first.state.drive_first_load[0].walk?.page.offset, 0);
  h.bad.clear();
  await h.day({ hours: 24 });
  assert.deepEqual(h.w.log.map(row => row.id), ['leaf']);
});

test('a walk slice ending on inventory after a saved write failure still hands on its next page', async t => {
  const { engine, posts } = writeFaults(new Set(['old1']));
  let cut = 0;
  const h = owner(t, { prepare(w, state) {
    delete state.drive_first_load;
    old(w, 'old', 3);
  }, google: (drive, w) => ({ ...drive, listFolderPage(_, { pageToken }) {
    return { files: (pageToken ? ['old2'] : ['old0', 'old1']).map(id => w.files.get(id)), nextToken: pageToken ? null : 'tail' };
  } }), engine: w => ({ ...engine(w), firstLoadInventory(uids, { deadlineAt }) {
    if (uids.includes('drive:old2') && !cut++) {
      w.clock.set(deadlineAt);
      throw Object.assign(new Error('timer'), { code: 'NETWORK_UNREACHABLE', transport: 'timeout', retryable: true });
    }
    return new Set();
  } }) });
  const { row, state } = await h.day();
  assert.ok(cut > 0);
  assert.deepEqual(posts, ['old0', 'old1', 'old2']);
  assert.equal(state.drive_first_load[0].checked, 3);
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_waiting, 1);
  assert.equal(row.check_verified, false);
});

/** A folder as most are: of every ten entries five are stored, four hold no text and one is new text. */
const mixed = (w, state, entries) => {
  delete state.drive_first_load;
  const fresh = [];
  for (let i = 0; i < entries; i++) {
    const id = 'mix' + String(i).padStart(4, '0');
    w.add(id, i % 10 < 5 || i % 10 === 9 ? 'text' : 'code', { at: start - 90 * DAY });
    if (i % 10 < 5) w.stored.set(id, w.partOf({ source_id: id, content: w.content(id) }));
    if (i % 10 === 9) fresh.push(id);
  }
  return fresh;
};
const restore = (w, state, id) => {
  w.add(id, 'text', { at: start - 40 * DAY });
  state.drive_restore_pending['drive:' + id] = { id, reason: 'current_database_unconfirmed' };
};

for (const fault of ['parts', 'family', 'ownership', 'healthy']) test('daily Drive keeps both checks bounded after a save: ' + fault, async t => {
  let proofReads = 0, familyReads = 0, active = 0, peak = 0;
  const work = async run => {
    active++;
    peak = Math.max(peak, active);
    try { return await run(); } finally { active--; }
  };
  const h = owner(t, { prepare(w) { files(w, 'check', fault === 'healthy' ? 30 : 1); },
    engine: w => ({
      sendBatches: input => work(() => w.args.sendBatches(input)),
      readCurrentParts: input => work(async () => {
        proofReads++;
        if (fault === 'parts') throw new Error('part proof failed');
        return w.args.readCurrentParts(input);
      }),
      readDriveFamily: () => work(async () => {
        familyReads++;
        await w.clock.wait(500);
        if (fault === 'family') throw new Error('family read failed');
        if (fault === 'ownership') throw Object.assign(new Error('lost lock'), { code: 'source_ingest_lock_lost' });
        return true;
      }),
    }),
  });
  const { state, row } = await h.day();
  assert.ok(proofReads > 0 && familyReads > 0);
  assert.ok(peak > 1 && peak <= FAST.concurrency);
  assert.equal(active, 0);
  if (fault === 'healthy') {
    assert.equal(h.w.log.length, 30);
    assert.deepEqual(state.drive_pending_removals, {});
    assert.deepEqual(state.drive_failures, {});
    return;
  }
  assert.notEqual(row.check_verified, true);
  assert.equal(h.w.log.length, 1);
  if (fault === 'ownership') {
    assert.equal(state.sync_token, 'c0');
    assert.equal(state.drive_change_page.offset, 0);
  } else {
    assert.equal(state.drive_failures['drive:check0'].retryable, true);
    if (fault === 'parts') assert.equal(state.drive_accepted_parts['drive:check0'], undefined);
    else assert.equal(state.drive_pending_removals['drive:check0'].reason, 'replacement_family_needs_review');
  }
});

const documentFailures = [
  ['D1_ERROR: string or blob too big: SQLITE_TOOBIG', 'row_too_big'],
  ['a reingest cannot downgrade recorded text-source fidelity', 'better_copy_kept'],
  ['Cannot verify duplicate promotion', 'duplicate_unverified'],
  ['The original photo could not be confirmed.', 'photo_unconfirmed'],
];

// Probe F. Supply real rejection words: a missing reason must still count toward an outage.
for (const [count, changes] of [[12, 200], [16, 1500]]) test('Drive keeps loading ' + changes +
  ' new changes beside ' + count + ' document-specific failures', async t => {
  const bad = new Map();
  const { engine, posts } = writeFaults(bad, { errorFor: id => bad.get(id)[0] });
  const h = owner(t, { engine, prepare(w, state) {
    mixed(w, state, 400).forEach((id, i) => {
      if (i < count) bad.set(id, documentFailures[i % documentFailures.length]);
      else w.stored.set(id, w.partOf({ source_id: id, content: w.content(id) }));
    });
    for (let i = 0; i < 60; i++) {
      const id = 'back' + i;
      restore(w, state, id);
      w.stored.set(id, w.partOf({ source_id: id, content: w.content(id) }));
    }
    files(w, 'new', changes);
  } });
  const first = await h.day();
  const arrived = () => [...h.w.stored.keys()].filter(id => id.startsWith('new')).length;
  t.diagnostic(JSON.stringify({ count, changes, arrived: arrived(), attempts: posts.filter(id => bad.has(id)).length,
    streak: first.row.drive_failure_streak, windows: first.windows.length }));
  assert.ok(posts.filter(id => bad.has(id)).length >= 5);
  assert.equal(first.row.drive_failure_streak, undefined);
  assert.ok(arrived() >= Math.min(changes, 900));
  const { state, row } = changes === 200 ? first : await h.day({ hours: 2 });
  assert.equal(row.drive_failure_streak, undefined);
  assert.equal(arrived(), changes);
  assert.deepEqual(state.drive_restore_pending, {});
  assert.equal(state.drive_first_load[0].checked, 460 + changes);
  assert.equal(row.drive_waiting, count);
  assert.notEqual(row.check_verified, true);
  for (const [id, [, reason]] of bad) {
    const pending = state.drive_failures['drive:' + id];
    assert.equal(pending.retryable, true);
    assert.equal(pending.save.reason, reason);
    assert.ok(posts.includes(id));
  }
});

for (const [error, reason] of documentFailures) test('five ' + reason + ' failures in a row leave the next change runnable', async t => {
  const bad = new Set(['file6', 'file5', 'file4', 'file3', 'file2']);
  const { engine, posts } = writeFaults(bad, { concurrency: 1, errorFor: () => error });
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 7); } });
  const { row, state } = await h.day();
  assert.deepEqual(posts.slice(0, 5), [...bad]);
  assert.equal(row.drive_failure_streak, undefined);
  assert.deepEqual(posts.slice(5), ['file1', 'file0']);
  assert.equal(h.w.stored.size, 2);
  assert.equal(row.drive_waiting, 5);
  assert.equal(state.sync_token, 'c7');
  for (const id of bad) assert.equal(state.drive_failures['drive:' + id].save.reason, reason);
});

test('one document-specific rejection neither counts nor clears a run of failed saves', async t => {
  const bad = new Set(Array.from({ length: 8 }, (_, i) => 'file' + i));
  const { engine, posts } = writeFaults(bad, { concurrency: 1, limits: { maxFiles: 3 },
    errorFor: id => id === 'file4' ? documentFailures[0][0] : 'D1_ERROR: missing table' });
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 8); } });
  const { row, state } = await h.day();
  assert.equal(state.drive_failures['drive:file4'].save.reason, 'row_too_big');
  assert.deepEqual(posts, ['file7', 'file6', 'file5', 'file4', 'file3', 'file2']);
  assert.equal(row.drive_failure_streak, 5);
  assert.equal(row.drive_waiting, 6);
  assert.equal(state.drive_change_page.offset, 6);
  assert.equal(state.sync_token, 'c0');
});

test('a full outage stops at five even when six changes can start together', async t => {
  const bad = new Set(Array.from({ length: 60 }, (_, i) => 'fresh' + i));
  const { engine, posts } = writeFaults(bad);
  const h = owner(t, { engine, prepare(w) { files(w, 'fresh', 60); } });
  const { row, state } = await h.day();
  assert.ok(FAST.concurrency > 5);
  assert.equal(row.drive_failure_streak, 5);
  assert.equal(posts.length, 5);
  assert.equal(state.drive_change_page.offset, 5);
  assert.equal(state.sync_token, 'c0');
  assert.equal(Object.keys(state.drive_failures).length, 5);
  bad.clear();
  const next = await h.day({ hours: 24 });
  assert.equal(next.state.sync_token, 'c60');
  assert.equal(h.w.stored.size, 60);
  assert.equal(h.w.log.length, 60);
});

test('a smaller rejected part with an unknown cause still counts toward a shared outage', async t => {
  const attempted = new Set();
  const h = owner(t, {
    prepare(w) { files(w, 'multi', 7); },
    google: drive => ({ ...drive, async toEnvelope(...args) {
      const made = await drive.toEnvelope(...args);
      if (made.envelope) made.envelope.content = 'A long made-up line for the second part. '.repeat(30_000);
      return made;
    } }),
    engine: () => ({ concurrency: 1, async sendBatches(input) {
      let failed = 0;
      for (const group of input.groups) for (const item of group) {
        const id = item.envelope.source_id;
        attempted.add(id.split('#')[0]);
        input.onResult(item, { status: 'failed', code: 'ingest_write_failed', retryable: true, retry_class: 'retry',
          error: id.includes('#part1of') ? documentFailures[0][0] : undefined }, 200);
        failed++;
      }
      return { failed };
    } }),
  });
  const { row, state } = await h.day();
  assert.equal(attempted.size, 5);
  assert.equal(row.drive_failure_streak, 5);
  assert.equal(row.drive_waiting, 5);
  for (const id of attempted) {
    const { save } = state.drive_failures['drive:' + id];
    assert.ok(save.failed_parts > 1);
    assert.equal(save.reason, 'row_too_big');
  }
});

for (const restores of [0, 12]) test('an outage stops the daily although most files need no save, with ' + restores + ' restores waiting', async t => {
  const bad = new Set(), { engine, posts } = writeFaults(bad);
  const h = owner(t, { engine, prepare(w, state) {
    for (const id of mixed(w, state, 400)) bad.add(id);
    for (let i = 0; i < restores; i++) { restore(w, state, 'back' + i); bad.add('back' + i); }
  } });
  const { row, state, told, windows } = await h.day();
  // Every failed try may leave its text in the database for good.
  assert.equal(posts.filter(id => id.startsWith('mix')).length, 5);
  assert.ok(posts.length <= 5 + restores);
  assert.ok(windows.length <= 4);
  assert.equal(h.w.log.length, 0);
  assert.equal(row.status, 'failed');
  assert.equal(row.drive_failure_streak, 5);
  assert.match(told.sentence, /stopped after 5 files failed in a row/i);
  assert.equal(Object.keys(state.drive_failures).filter(uid => state.drive_failures[uid].retryable).length, posts.length);
  bad.clear();
  const next = await h.day({ hours: 24 });
  assert.equal(next.state.drive_first_load[0].checked, 400 + restores);
  assert.equal(h.w.log.length, 40 + restores);
  assert.deepEqual(next.state.drive_restore_pending, {});
});

for (const proof of ['a saved neighbour', 'a saved restore']) test('failed saves with ' + proof + ' between them are no outage', async t => {
  const bad = new Set(), { engine, posts } = writeFaults(bad), restores = proof === 'a saved restore' ? 60 : 0;
  const h = owner(t, { engine, prepare(w, state) {
    mixed(w, state, 400).forEach((id, i) => {
      if (restores ? i % 20 < 4 : i % 2) bad.add(id);
      // Beside the restores nothing else in the folder needs a save.
      else if (restores) w.stored.set(id, w.partOf({ source_id: id, content: w.content(id) }));
    });
    for (let i = 0; i < restores; i++) restore(w, state, 'back' + i);
  } });
  const { row, state } = await h.day();
  assert.equal(bad.size, restores ? 8 : 20);
  assert.equal(new Set(posts).size, posts.length);
  assert.equal(row.drive_failure_streak, undefined);
  assert.equal(row.drive_waiting, bad.size);
  assert.equal(state.drive_first_load[0].checked, 400 + restores);
  assert.deepEqual(state.drive_restore_pending, {});
});

test('a file that failed on three days is tried once a day, however often the daily starts', async t => {
  const { engine, posts } = writeFaults(new Set(['stuck']), { concurrency: 1 });
  const h = owner(t, { engine, prepare(w, state) {
    w.add('stuck', 'text', { at: start - DAY });
    const file = w.files.get('stuck');
    state.drive_failures['drive:stuck'] = { id: 'stuck', code: 'ingest_write_failed', retryable: true, write_failed_days: 3,
      version: w.drive.driveVersion(file, w.drive.folderPathFor(file, { root0: w.files.get('root0') })),
      observed_at: new Date(start - DAY).toISOString() };
  } });
  for (const hours of [0, 2, 2]) {
    const { row } = await h.day({ hours });
    assert.equal(row.drive_waiting, 1, 'the file stays listed');
  }
  assert.deepEqual(posts, ['stuck']);
  await h.day({ hours: 24 });
  assert.deepEqual(posts, ['stuck', 'stuck']);
  // A changed file does not wait for its day.
  await h.day({ before(w, at) { w.add('stuck', 'text', { at, revision: 2 }); w.change('stuck', at); } });
  assert.equal(posts.length, 3);
});

test('a refused file beside a stuck restore does not end the daily', async t => {
  const { engine, posts } = writeFaults(new Set(['back']));
  let secret;
  const h = owner(t, { prepare(w, state) {
    [secret] = mixed(w, state, 400);
    restore(w, state, 'back');
  }, engine: w => ({ ...engine(w), refusalOf: envelope => envelope.source_id === secret ? { reason: 'a secret was found' } : null }) });
  const { row, state, windows } = await h.day();
  const refused = windows.findIndex(window => window.refused);
  assert.ok(refused >= 0 && refused < windows.length - 1);
  assert.equal(state.drive_first_load[0].checked, 401);
  assert.equal(h.w.log.length, 39);
  assert.equal(posts.includes(secret), false, 'the refused file never leaves the computer');
  assert.equal(state.drive_failures['drive:' + secret].code, 'credential_refused');
  assert.equal(state.drive_failures['drive:' + secret].retryable, false);
  assert.equal(row.status, 'partial');
  assert.equal(row.check_verified, false);
});

for (const failures of [1, Infinity]) test('a failed read of removal decisions ' + (failures === 1 ? 'is asked again in the next window' : 'ends the daily when it fails twice in a row'), async t => {
  let reads = 0;
  const h = owner(t, { prepare(w, state) {
    mixed(w, state, 400);
    w.add('gone', 'text');
    w.stored.set('gone', w.partOf({ source_id: 'gone', content: 'kept text' }));
    state.drive_pending_removals['drive:gone'] = { id: 'gone', name: 'gone.txt', reason: 'trashed', observed_at: new Date(start - DAY).toISOString() };
  }, engine: w => ({ readStoredFamilies(uids, options) {
    if (++reads <= failures) throw new Error('inventory unavailable');
    return w.args.readStoredFamilies(uids, options);
  } }) });
  const { row, state, windows } = await h.day();
  // The copy and its decision are never judged without a proven read.
  assert.ok(reads >= 2);
  assert.ok(h.w.stored.has('gone'));
  assert.equal(state.drive_pending_removals['drive:gone'].resolution, undefined);
  assert.notEqual(row.check_verified, true);
  if (failures === 1) {
    assert.ok(windows.length > 2);
    assert.equal(state.drive_removal_recheck_error, undefined);
    assert.equal(state.drive_first_load[0].checked, 401);
    assert.equal(h.w.log.length, 40);
    return;
  }
  assert.equal(windows.length, 2);
  assert.equal(reads, 2);
  assert.ok(state.drive_removal_recheck_error);
  assert.equal(state.drive_incremental_last_run.more_history, false);
  assert.equal(row.drive_stop_reason, 'decision_read_failed');
});

test('a failed save keeps why, how big and how often, never the words of the document', async t => {
  let error, only;
  const long = 'A long made-up line for the second part. '.repeat(30_000);
  const h = owner(t, { prepare(w) { w.add('big', 'text'); w.change('big', start); },
    google: drive => ({ ...drive, async toEnvelope(...args) {
      const made = await drive.toEnvelope(...args);
      if (made.envelope && only) made.envelope.content = long;
      return made;
    } }),
    engine: w => ({ async sendBatches(input) {
      const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
      for (const group of input.groups) for (const item of group) {
        if (!error || only && !item.envelope.source_id.includes(only)) {
          const status = w.accept(item.envelope);
          tally[status]++; input.onResult(item, { status }, 200);
          continue;
        }
        tally.failed++;
        input.onResult(item, { status: 'failed', code: 'ingest_write_failed', retryable: true, retry_class: 'retry', error }, 200);
      }
      return tally;
    } }) });
  const saved = async (text, options) => { error = text; return (await h.day(options)).state.drive_failures['drive:big']; };
  const first = await saved('D1_ERROR: string or blob too big: SQLITE_TOOBIG near "Private sentence"');
  const bytes = Buffer.byteLength(h.w.content('big').trim());
  assert.deepEqual({ ...first.save, part_bytes: Math.abs(first.save.part_bytes - bytes) < 5 }, { reason: 'row_too_big', http_status: 200,
    parts: 1, failed_parts: 1, part_bytes: true, tries: 1, first_failed_at: first.observed_at });
  const again = await saved('Private sentence', { hours: 24 });
  assert.deepEqual([again.save.reason, again.save.tries, again.save.first_failed_at], ['other', 2, first.observed_at]);
  assert.notEqual(again.observed_at, first.observed_at);
  assert.equal(JSON.stringify(h.read()).includes('Private sentence'), false);
  // An older record without these fields proves one try, and that at its last time.
  const legacy = h.read();
  delete legacy.drive_failures['drive:big'].save;
  saveState(h.path, legacy);
  const joined = await saved('D1_ERROR: CHECK constraint failed: verified=1: SQLITE_CONSTRAINT', { hours: 24 });
  assert.deepEqual([joined.save.reason, joined.save.tries, joined.save.first_failed_at], ['activation_unverified', 2, again.observed_at]);
  assert.equal(await saved(undefined, { hours: 24 }), undefined, 'a saved file leaves the list with its record');
  only = '#part1of';
  const changed = await saved('D1_ERROR: D1 DB is overloaded. Requests queued for too long.', { hours: 24, before(w, at) {
    w.add('big', 'text', { at, revision: 2 }); w.change('big', at);
  } });
  assert.equal(changed.save.reason, 'database_busy');
  assert.equal(changed.save.tries, 1);
  assert.equal(changed.save.first_failed_at, changed.observed_at);
  assert.ok(changed.save.parts > 1 && changed.save.failed_parts === 1);
});

test('the reasons kept for a failed save still match the sentences the Brain sends', () => {
  const source = ['store', 'retained-ingest', 'provenance-receipt', 'dedupe'].map(name =>
    readFileSync(new URL(`../worker/src/lib/${name}.js`, import.meta.url), 'utf8')).join('\n') +
    readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  for (const [sentence, reason] of [
    ["a reingest cannot downgrade recorded text-source fidelity", 'better_copy_kept'],
    ["a reingest cannot change the document's recorded provenance family", 'better_copy_kept'],
    ['an existing provenance receipt cannot be removed or replaced with an invalid receipt', 'better_copy_kept'],
    ['Cannot verify duplicate promotion', 'duplicate_unverified'],
    ['Duplicate commit could not be verified', 'duplicate_unverified'],
    ['retained revision changed before checkpoint; retry this document', 'changed_meanwhile'],
    ['retained snapshot read failed; retry this document', 'stage_unverified'],
    ['retained stage readback failed', 'stage_unverified'],
    ['retained revision activation could not be verified; retry this document', 'activation_unverified'],
    ['retained revision readback failed; retry this document', 'activation_unverified'],
    ['The original photo could not be confirmed.', 'photo_unconfirmed'],
    ['The document write failed; retry the same file identity. Accepted text is retained.', 'reason_not_given'],
  ]) {
    assert.ok(source.includes(sentence), sentence);
    assert.equal(saveFailureReason({ status: 'failed', error: sentence }), reason, sentence);
  }
  assert.equal(saveFailureReason({ status: 'failed' }), 'reason_not_given');
  assert.equal(saveFailureReason({ status: 'refused', labels: ['synthetic'] }), 'refused');
  assert.equal(saveFailureReason({ status: 'failed', error: 'D1_ERROR: no such table: chunks: SQLITE_ERROR' }), 'database_error');
  assert.equal(saveFailureReason({ status: 'failed', error: 'something new' }), 'other');
});

import { brain as healthFixture } from './fixtures/daily-health.mjs';
import { dailyHealthCauses, DAILY_MISSED } from '../worker/src/lib/health-causes.js';
import { reportDailyHealth } from '../operations/health-causes.mjs';
import { ownerSystemStatus } from '../worker/src/lib/system-status.js';
import { localDailyMissed } from '../help-evidence.mjs';

test('late morning catch-up clears the missed update and leaves one honest Drive line', async t => {
  const b = healthFixture();
  t.after(() => b.sqlite.close());
  const bad = new Set(['file2']);
  const { engine, posts } = writeFaults(bad, { concurrency: 1 });
  const h = owner(t, { engine, prepare(w) { files(w, 'file', 5); } });
  const schedule = { enabled: true, cron: '1 8 * * *', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const manifest = { operations: { daily_refresh: schedule } };
  const due = new Date(2026, 11, 23, 8, 1);
  h.clock.set(due.getTime() + 4 * 3600000);
  t.mock.method(Date, 'now', h.clock.now);
  const now = () => new Date(h.clock.now());
  const report = async payload => assert.equal((await b.report(payload)).status, 200);
  await report({ result: 'complete', local_version: CURRENT_VERSION, due_at: due.toISOString() });
  assert.equal((await dailyHealthCauses(b.env, true, h.clock.now())).daily_missed, true);
  const missed = { enabled: true, last_run_at: new Date(due.getTime() - DAY).toISOString(), last_result: 'complete' };
  assert.equal(localDailyMissed(manifest, missed, h.clock.now()), 'missed');
  const { daily, row, state } = await h.day({ catchUp: schedule });
  assert.equal(h.ledgers.attempt.slot, due.toISOString());
  assert.equal(h.ledgers.attempt.outcome, 'incomplete');
  assert.equal(posts.length, 5);
  assert.equal(posts.filter(id => id === 'file2').length, 1);
  assert.equal(h.w.stored.size, 4);
  assert.equal(state.drive_failures['drive:file2'].retryable, true);
  assert.equal(row.check_verified, false);
  assert.equal(daily.status, 'partial');
  await reportDailyHealth('/synthetic', manifest, daily, { now, expectedDefinitionHash: h.ledgers.attempt.definition_hash, reportHealth: report });
  assert.equal((await dailyHealthCauses(b.env, true, h.clock.now())).daily_missed, false);
  assert.equal(localDailyMissed(manifest, { enabled: true, last_result: daily.status, last_run_at: daily.completed_at }, h.clock.now()), undefined);
  const page = await ownerSystemStatus(b.env, {
    health: () => ({ status: 'ok' }), diagnose: async () => null, vectorReadiness: async () => null,
    freshness: async () => ({ sources: [{ ...row, name: 'drive', kind: 'drive', zone: null }] }),
  }, { now: h.clock.now() });
  assert.equal(page.source_status_summary.includes(DAILY_MISSED), false);
  assert.equal(page.sources[0].owner_status.tier, "catching_up");
  assert.deepEqual(page.sources.map(s => s.owner_status.sentence), [
    'Google Drive is partly loaded. 4 files came in. 1 more is still waiting and will be tried again at the next update.',
  ]);
  bad.clear();
  await h.day({ hours: 2, catchUp: schedule });
  assert.equal(h.w.stored.size, 5);
  assert.equal(posts.length, 6);
  assert.equal(posts.at(-1), 'file2');
});
