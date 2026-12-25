// What the owner reads after a daily must match what is really left to do in Drive.
// Real: daily loop, loader, Drive engine, saved state, owner sentence. Modelled: Google, the Brain, the clock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdLoad } from '../brain.mjs';
import { loadState, saveState, loadedStateDigest } from '../ingest/run.mjs';
import { openStateJournal } from '../ingest/state-journal.mjs';
import { readCurrentIngestParts } from '../operations/ingest-part-proof.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { driveFirstLoadProgress, syncDriveFirstLoad } from '../operations/drive-repair.mjs';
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
      const result = await w.run({ ...FAST, state: current, drive, dailyRecent: lease.dailyRecent, deadlineAt: lease.deadlineAt,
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
  const day = async ({ hours = 0, minutes = 30, scheduled = true, before = () => {} } = {}) => {
    clock.block(hours * 3_600_000);
    await before(w, clock.now());
    const from = windows.length;
    const daily = await clock.run(() => runDailyRefresh({
      plan: { ready: true, enabled: true, identity: { id: 'drive-truth' }, manifest_path: manifest, max_runtime_minutes: minutes,
        sources: [source('google_drive'), ...peers.map(name => source(name))] },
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
  return { day, w, clock, windows, tried, bad, path, read };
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
