// DRIVEFAST-1221. One night to a current Drive, newest files first, nothing
// lost and nothing skipped silently. Offline: made-up ids and a modelled Google,
// Brain and clock around the real loader, connector, checkpoint and journal.
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as google from '../connectors/google-drive.mjs';
import * as run from '../ingest/run.mjs';
import { driveIncrementalStatus, renderDriveIncrementalStatus } from '../operations/drive-incremental.mjs';
import { ocrSpendHoldError } from '../ingest/ocr-spend.mjs';
import { COST, FAST, busyDrive, daysToCurrent, handRun, sha, virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const { loadState, saveState, loadedStateDigest } = run;
const journalModule = await import('../ingest/state-journal.mjs').catch(() => ({}));
const { openStateJournal, stateJournalPath = path => `${path}.journal` } = journalModule;
const NIGHT = Date.parse('2026-12-22T05:00:00Z'), HOUR = 3_600_000, DAY = 24 * HOUR;
const uid = id => `drive:${id}`;
const plain = value => JSON.parse(JSON.stringify(value));

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'drive-fast-'));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  return dir;
}
/** Start one run the way the command does: read, journal, load, close. */
async function session(w, path, { onSave = () => {}, ...extra } = {}) {
  const state = loadState(path, { strict:true, digest:true });
  // A source without the journal writes the whole file at each step.
  const whole = () => saveState(path, state);
  const journal = openStateJournal ? openStateJournal({ path, state, base:loadedStateDigest(state), persist:value => saveState(path, value, { digest:true }) })
    : { save:whole, checkpoint:whole, pending:() => false, close() {}, stats:{ fullSaves:NaN, appends:0 } };
  const saved = step => () => { onSave('before', state); step(); onSave('after', state); };
  try {
    const result = await w.clock.run(() => w.run({ ...FAST, state, save:saved(journal.save), checkpoint:saved(journal.checkpoint),
      deadlineAt:w.clock.now() + 30 * 60_000, ...extra }));
    if (journal.pending()) journal.checkpoint();
    return { result, state, journal };
  } finally { journal.close(); }
}
const start = (extra = {}) => ({ version:1, sync_token:'c0', done:{}, skipped:{}, drive_failures:{}, drive_pending_removals:{}, drive_restore_pending:{},
  drive_accepted_parts:{}, credential_scanner_fingerprint:'scanner', drive_policy_fingerprint:'scope', drive_incremental_started_at:'2026-11-30T00:00:00Z', ...extra });
const statusOf = (w, id) => w.log.filter(row => row.kind === 'write' && row.id === id).map(row => row.status);

function smallDrive(options = {}) {
  const clock = virtualClock(options.at ?? NIGHT), w = world({ clock, ...options });
  w.folder('box', 'root0');
  const kinds = ['text', 'code', 'doc', 'text', 'media', 'photo', 'text', 'code', 'text', 'text', 'text', 'code'];
  kinds.forEach((kind, i) => { w.add(`${kind}${i}`, kind, { parent:'box' }); w.change(`${kind}${i}`, clock.now() - HOUR + i * 1000); });
  const readable = kinds.map((kind, i) => `${kind}${i}`).filter(id => !/^(code|media)/.test(id));
  return { w, readable, silent:kinds.map((kind, i) => `${kind}${i}`).filter(id => /^(code|media)/.test(id)) };
}

test('a crash at any save of a window loses nothing and writes nothing twice', async t => {
  const dir = folder(t), path = join(dir, 'whole.json');
  const reference = smallDrive();
  saveState(path, start());
  const crashes = [];
  let files = 0, halves = 0;
  const copy = () => { const at = join(dir, `crash${files++}.json`); copyFileSync(path, at);
    if (existsSync(stateJournalPath(path))) copyFileSync(stateJournalPath(path), stateJournalPath(at));
    return at; };
  const { result, state } = await session(reference.w, path, { onSave(moment, current) {
    // Before a save: this step's work is done in the Brain and not yet on disk.
    if (moment === 'before') return crashes.push({ path:copy(), stored:new Map(reference.w.stored) });
    // After it: what a new start reads must be exactly the state in memory.
    assert.deepEqual(plain(loadState(path, { strict:true })), plain(current), 'the saved steps replay to the exact state');
    // And the same line, cut in half by the crash.
    const journal = stateJournalPath(path);
    if (!existsSync(journal)) return undefined;
    const bytes = readFileSync(journal), torn = { path:copy(), stored:new Map(reference.w.stored) };
    const last = bytes.lastIndexOf(10, bytes.length - 2) + 1;
    writeFileSync(stateJournalPath(torn.path), bytes.subarray(0, last + Math.floor((bytes.length - last) / 2)));
    return ++halves % 4 ? undefined : crashes.push(torn);
  } });
  assert.equal(result.feed_caught_up, true);
  assert.equal(existsSync(stateJournalPath(path)), false, 'a finished run leaves one complete file');
  assert.deepEqual([...reference.w.stored.keys()].sort(), [...reference.readable].sort());
  assert.ok(crashes.length > 40, `every step is a crash point (${crashes.length})`);
  let resent = 0;
  for (const crash of crashes) {
    const again = smallDrive({ at:NIGHT + 60_000 });
    for (const [id, part] of crash.stored) again.w.stored.set(id, part);
    const resumed = await session(again.w, crash.path);
    assert.equal(resumed.result.feed_caught_up, true);
    assert.equal(resumed.state.sync_token, 'c12');
    assert.equal(resumed.state.drive_change_page, undefined);
    assert.deepEqual([...again.w.stored.keys()].sort(), [...reference.readable].sort(), 'nothing is lost');
    const repeated = again.w.log.filter(row => row.kind === 'write' && crash.stored.has(row.id));
    assert.ok(repeated.every(row => row.status === 'unchanged'), 'a file the Brain has is never written again');
    assert.ok(repeated.length <= FAST.concurrency, 'only files that were in flight are offered again');
    resent = Math.max(resent, repeated.length);
    assert.deepEqual(Object.keys(resumed.state.drive_failures).sort(), Object.keys(state.drive_failures).sort(), 'set-aside files stay listed');
    assert.deepEqual(Object.keys(resumed.state.done).sort(), Object.keys(state.done).sort());
    assert.deepEqual(resumed.state.drive_photo_queue, {});
  }
  t.diagnostic(JSON.stringify({ 'crash points':crashes.length, 'most files offered again':resent }));
});

test('a second run right after the first reads, scans and writes nothing again', async t => {
  const path = join(folder(t), 'state.json'), { w, readable, silent } = smallDrive();
  saveState(path, start());
  const first = await session(w, path);
  assert.deepEqual(silent.map(id => first.state.drive_failures[uid(id)]?.retryable), silent.map(() => false));
  assert.equal(driveIncrementalStatus(first.state).set_aside_items.length, silent.length, 'files without text are listed as set aside');
  const { download, export:exports, scan, batch } = w.seen, writes = w.log.length;
  const second = await session(w, path);
  assert.deepEqual([w.seen.download, w.seen.export, w.seen.scan, w.seen.batch, w.log.length], [download, exports, scan, batch, writes]);
  assert.equal(second.result.feed_caught_up, true);
  assert.deepEqual(readable.map(id => statusOf(w, id)), readable.map(() => ['created']));
  assert.deepEqual(second.state.done, first.state.done);
  assert.ok(second.journal.stats.fullSaves <= 2, 'one window, one full save, and the closing one');
});

test('one photo that never answers is its own retry and never the end of the run', async t => {
  const path = join(folder(t), 'state.json'), slowPhotos = new Set(['photoB']), clock = virtualClock(NIGHT), w = world({ clock, slowPhotos });
  // The photo comes first in the feed, ahead of every text file.
  for (const [i, id] of ['photoB', 'photoA', 'photoC', 'text1', 'text2', 'text3'].entries()) {
    w.add(id, id.startsWith('photo') ? 'photo' : 'text'); w.change(id, NIGHT - HOUR + i * 1000);
  }
  saveState(path, start());
  const { result, state } = await session(w, path);
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.complete, false, 'an unread photo is not reported as up to date');
  assert.deepEqual([...w.stored.keys()].sort(), ['photoA', 'photoC', 'text1', 'text2', 'text3']);
  assert.ok(Math.max(...w.log.map((row, i) => row.id.startsWith('text') ? i : -1)) < w.log.findIndex(row => row.kind === 'scan'), 'text files come first');
  assert.equal(state.drive_failures[uid('photoB')].retryable, true);
  assert.equal(state.drive_failures[uid('photoB')].code, 'file_failed');
  assert.deepEqual(state.drive_photo_queue, {});
  assert.equal(state.drive_incremental_error, undefined);
  // It rests, then its own retry reads it. No other photo is scanned again.
  const scans = () => w.log.filter(row => row.kind === 'scan').map(row => row.id);
  const before = scans().length;
  await session(w, path);
  assert.equal(scans().length, before, 'it does not take a minute of the very next run');
  slowPhotos.clear();
  clock.set(clock.now() + 7 * HOUR);
  const later = await session(w, path);
  assert.deepEqual(scans().slice(before), ['photoB']);
  assert.ok(w.stored.has('photoB'));
  assert.equal(later.state.drive_failures[uid('photoB')], undefined);
});

/** Forty days of small changes, older than a day, in pages of five. */
function gap(t, { ids = 23, state = {}, ...options } = {}) {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock, ...options });
  for (let i = 0; i < ids; i++) { const id = `text${String(i).padStart(2, '0')}`; w.add(id, 'text', { at:NIGHT - 14 * DAY + i * HOUR }); w.change(id, NIGHT - 14 * DAY + i * HOUR); }
  // The folder walk is done, so every write below is a change of the feed.
  saveState(path, start({ drive_change_feed_position:'2026-12-07T14:23:00.000Z', drive_first_load:[{ id:'root0', shallow:false, checked:0 }], ...state }));
  return { path, clock, w, limits:{ pageSize:5 } };
}
const order = w => w.log.filter(row => row.kind === 'write').map(row => row.id);

test('a reached spending cap holds back the photos and never the text files', async t => {
  const clock = virtualClock(NIGHT), w = busyDrive(clock, { walkFiles:60 });
  w.until(NIGHT);
  let asked = 0;
  const ocr = { maxPages:40, photo:async () => { asked++; await clock.wait(400); throw ocrSpendHoldError(); } };
  await assert.rejects(clock.run(() => w.run({ ...w.fast, ocr, maxMinutes:60 })), error => error.llm_cap_exceeded === true);
  assert.equal(w.state.sync_token, `c${w.feed.length}`, 'every change was settled before the visible stop');
  assert.equal(w.feed.filter(row => /^(text|doc)/.test(row.fileId) && !w.stored.has(row.fileId)).length, 0);
  assert.equal(Object.keys(w.state.drive_photo_queue).length, w.feed.filter(row => row.fileId.startsWith('photo')).length, 'each photo keeps its place');
  assert.ok(asked <= 6, `the cap is not asked again in every window (${asked})`);
  assert.match(renderDriveIncrementalStatus(w.state), /retry after midnight UTC/);
  // The next day the photos are read and the notice goes away.
  clock.set(NIGHT + DAY);
  await clock.run(() => w.run({ ...w.fast, maxMinutes:12 }));
  assert.deepEqual([w.state.drive_photo_queue, w.state.drive_photo_hold_day, w.state.drive_last_spend_hold], [{}, undefined, undefined]);
});

test('the Setup sample reads its photo at once', async t => {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock });
  w.add('scan', 'photo'); w.add('note', 'text');
  const { sync_token:_token, drive_incremental_started_at:_started, ...fresh } = start();
  saveState(path, fresh);
  const { state } = await session(w, path, { bootstrapLimit:3 });
  assert.deepEqual([...w.stored.keys()].sort(), ['note', 'scan']);
  assert.equal(Object.keys(state.drive_photo_queue || {}).length, 0);
});

test('a long gap is worked newest first and its position moves only when the gap is closed', async t => {
  const { path, w, limits } = gap(t);
  const positions = new Set(), tokens = new Set();
  const { result, state } = await session(w, path, { limits:{ ...limits }, concurrency:1, deadlineAt:Infinity, onSave(_moment, current) {
    if (current.drive_change_page) { positions.add(current.drive_change_feed_position); tokens.add(current.sync_token); }
  } });
  assert.deepEqual(order(w), [...order(w)].sort().reverse(), 'newest to oldest');
  assert.equal(order(w).length, 23);
  assert.deepEqual([...positions], ['2026-12-07T14:23:00.000Z'], 'an open gap never looks current');
  assert.deepEqual([...tokens], ['c0']);
  assert.equal(result.feed_caught_up, true);
  assert.equal(state.sync_token, 'c23');
  assert.equal(state.drive_change_feed_position, w.feed.at(-1).time);
});

test('an interrupted gap stays written down, takes new changes first and closes once', async t => {
  const { path, clock, w, limits } = gap(t);
  const first = await session(w, path, { limits:{ ...limits, maxFiles:6 } });
  const page = first.state.drive_change_page;
  assert.equal(first.result.feed_caught_up, undefined);
  assert.deepEqual([page.token, page.nextToken, page.offset, page.changes.length], ['c0', 'c23', 6, 23]);
  assert.equal(first.state.drive_change_feed_position, '2026-12-07T14:23:00.000Z');
  const shown = renderDriveIncrementalStatus(first.state);
  assert.match(shown, /Newest files first: 17 older changes still wait, back to 2026-12-08T05:00:00\.000Z\./);
  assert.doesNotMatch(shown, /Drive is up to date/);
  // The next day a new file arrives, a finished file changes again, and a
  // waiting file changes too.
  clock.set(clock.now() + HOUR);
  w.add('textNew', 'text'); w.change('textNew', clock.now());
  w.add('text22', 'text', { revision:2 }); w.change('text22', clock.now());
  w.add('text03', 'text', { revision:2 }); w.change('text03', clock.now());
  const sent = order(w).length;
  const second = await session(w, path, { limits });
  assert.deepEqual(order(w).slice(sent, sent + 3).sort(), ['text03', 'text22', 'textNew'], 'what is new goes first');
  assert.equal(second.result.feed_caught_up, true);
  assert.equal(second.state.sync_token, 'c26');
  assert.equal(second.state.drive_change_page, undefined);
  assert.equal(w.stored.size, 24);
  assert.deepEqual(statusOf(w, 'text22'), ['created', 'updated']);
  assert.deepEqual(statusOf(w, 'text03'), ['created'], 'its older event adds no second write');
});

test('a list of the gap that fails half way changes nothing', async t => {
  const { path, w, limits } = gap(t);
  const list = w.drive.listChangePage;
  for (const [name, broken, message] of [
    ['a lost connection', async () => { throw Object.assign(new Error('connection lost'), { code:'NETWORK_UNREACHABLE' }); }, /connection lost/],
    ['a repeated page', async (get, token) => ({ changes:[], nextToken:token, terminal:false }), /repeated a change page token/],
  ]) {
    w.drive.listChangePage = (get, token, options) => options.pageSize === 1000 ? broken(get, token, options) : list(get, token, options);
    await assert.rejects(session(w, path, { limits }), message, name);
    const page = loadState(path, { strict:true }).drive_change_page;
    assert.deepEqual([page.token, page.nextToken, page.offset, page.changes.length, page.newest_first], ['c0', 'c5', 0, 5, undefined]);
    assert.equal(w.stored.size, 0);
  }
  w.drive.listChangePage = list;
  const { state } = await session(w, path, { limits });
  assert.equal(state.sync_token, 'c23');
  assert.equal(w.stored.size, 23);
});

test('a file changed twice is stored once, in its newest form', async t => {
  const { path, w, limits } = gap(t, { ids:12 });
  // The same file again at both ends of the gap, and twice inside one page.
  w.add('text00', 'text', { revision:3 }); w.change('text00', NIGHT - 2 * DAY); w.change('text00', NIGHT - 2 * DAY + 1000);
  await session(w, path, { limits });
  assert.equal(w.seen.fileMetadata, 12, 'one look at each file, however often it changed');
  assert.deepEqual(statusOf(w, 'text00'), ['created']);
  assert.equal(w.stored.get('text00').content_hash, w.partOf({ source_id:'text00', content:w.content('text00') }).content_hash);
  // The same without a gap: a page that is read oldest first, side by side.
  const near = smallDrive();
  near.w.change('text0', NIGHT - 1000); near.w.change('text0', NIGHT - 500);
  const second = join(folder(t), 'near.json');
  saveState(second, start());
  await session(near.w, second);
  assert.deepEqual(statusOf(near.w, 'text0'), ['created'], 'never twice in flight, never written twice');
});

test('a copy of a file in flight waits, so the Brain can keep one text for both', async t => {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock });
  w.folder('box', 'root0');
  for (const [id, sum] of [['one', 'a'], ['copy', 'a'], ['other', 'b']]) {
    w.add(id, 'text', { parent:'box' }); w.files.get(id).md5Checksum = sum.repeat(32); w.change(id, NIGHT - HOUR);
  }
  saveState(path, start());
  await session(w, path);
  const [one, copy, other] = ['one', 'copy', 'other'].map(id => w.log.find(row => row.kind === 'write' && row.id === id).at);
  assert.ok(copy - one >= COST.batch, `the copy is written after the first (${copy - one} ms)`);
  assert.ok(Math.abs(other - copy) < COST.batch, 'a different file does not wait');
});

test('moves, removals, lost access and unreadable events in a gap stay visible decisions', async t => {
  const proof = id => ({ revision:'older', policy_fingerprint:'scope', database:{ instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 },
    geometry:{ size:1000, overlap:100 }, parts:[{ source_id:id, content_hash:sha(id), chunk_count:1 }] });
  const kept = ['moved', 'gone', 'denied'];
  const { path, w, limits } = gap(t, { ids:9, state:{ done:Object.fromEntries(kept.map(id => [uid(id), 'older'])),
    drive_accepted_parts:Object.fromEntries(kept.map(id => [uid(id), proof(id)])) } });
  for (const id of kept) w.stored.set(id, { source_id:id, content_hash:sha(id), chunk_count:1 });
  w.add('moved', 'text', { parent:'elsewhere' }); w.change('moved', NIGHT - 3 * DAY);
  w.change('gone', NIGHT - 3 * DAY, { removed:true });
  w.add('back', 'text'); w.change('back', NIGHT - 5 * DAY, { removed:true }); w.change('back', NIGHT - 3 * DAY);
  w.add('denied', 'text'); w.change('denied', NIGHT - 3 * DAY); w.files.delete('denied');
  w.files.set('denied', { ...w.files.get('gone'), id:'denied', name:'denied.txt', mimeType:'text/plain', parents:['root0'], modifiedTime:'2026-12-19T05:00:00Z' });
  w.faults.set('denied', () => Response.json({ error:{ code:404, errors:[{ reason:'notFound' }], message:'File not found' } }, { status:404 }));
  w.change('unnamed', NIGHT - 3 * DAY, { broken:true });
  const { state } = await session(w, path, { limits });
  assert.equal(state.drive_pending_removals[uid('moved')].reason, 'left_configured_roots');
  assert.equal(state.drive_pending_removals[uid('gone')].reason, 'removed_or_access_lost');
  assert.equal(state.drive_pending_removals[uid('denied')].reason, 'removed_or_access_lost');
  for (const id of kept) assert.ok(w.stored.has(id), 'no stored copy is deleted');
  assert.deepEqual(statusOf(w, 'back'), ['created'], 'a file that came back is read');
  assert.equal(state.drive_pending_removals[uid('back')], undefined);
  assert.equal(Object.values(state.drive_failures).filter(row => row.code === 'invalid_change_identity' && row.id === null).length, 1);
  assert.equal(state.sync_token, `c${w.feed.length}`);
});

test('a file kind without text costs no request of its own and is listed as set aside', async t => {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock });
  w.folder('box', 'root0');
  for (let i = 0; i < 50; i++) { w.add(`code${i}`, i % 2 ? 'code' : 'media', { parent:'box' }); w.change(`code${i}`, NIGHT - HOUR); }
  saveState(path, start());
  let journal = 0;
  const { result, state } = await session(w, path, { onSave(moment, current) { if (moment === 'after' && current.drive_change_page?.offset) journal++; } });
  assert.equal(w.seen.fileMetadata, undefined, 'no second look at a kind that cannot hold text');
  assert.equal(w.seen.removals, undefined);
  assert.ok(journal <= 3, `one save settles the page (${journal})`);
  assert.equal(result.feed_caught_up, true);
  assert.equal(Object.keys(state.drive_failures).length, 50);
  assert.equal(driveIncrementalStatus(state).set_aside_items.length, 50);
  assert.equal(state.drive_failures[uid('code0')].code, 'non_text_media');
  assert.equal(state.drive_failures[uid('code1')].code, 'unsupported_extension');
  const { revision, ...file } = w.files.get('code1');
  assert.equal(state.drive_failures[uid('code1')].version, google.driveVersion(file, 'box'.replace('box', 'root0/box')), 'the same version the full read records');
  assert.ok(state.unread_inputs.items[uid('code1')], 'and the same entry in the list of unread files');
  // With a stored copy the current file is still read before any decision.
  w.stored.set('was', { source_id:'was', content_hash:sha('was'), chunk_count:1 });
  w.add('was', 'media', { parent:'box' }); w.change('was', NIGHT);
  const saved = loadState(path, { strict:true });
  saved.done[uid('was')] = 'older';
  saveState(path, saved);
  await session(w, path);
  assert.equal(w.seen.fileMetadata, 1);
  assert.ok(w.stored.has('was'));
});

test('a long row of changes without text goes by in one window', async t => {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock });
  w.folder('box', 'root0');
  for (let i = 0; i < 230; i++) { w.add(`code${i}`, 'code', { parent:'box' }); w.change(`code${i}`, NIGHT - HOUR); }
  w.add('last', 'text', { parent:'box' }); w.change('last', NIGHT - HOUR);
  saveState(path, start());
  const windows = [];
  const { result } = await session(w, path, { write(line) { if (line.startsWith('Drive window')) windows.push(line); } });
  assert.equal(result.feed_caught_up, true);
  assert.deepEqual(statusOf(w, 'last'), ['created']);
  assert.equal(windows.length, 1, windows.join('; '));
});

test('the end of the run inside a file is a saved stop, not a failure of that file', async t => {
  const path = join(folder(t), 'state.json'), { w, readable } = smallDrive();
  saveState(path, start());
  const late = () => Object.assign(new Error('batch 1/1 could not be confirmed: the time for this run ended'), { driveRunWide:true,
    cause:Object.assign(new Error('deadline'), { name:'TimeoutError', reason:'requestDeadline' }) });
  const deadlineAt = NIGHT + 14_000;
  const { result, state } = await session(w, path, { deadlineAt, async sendBatches(input) {
    const tally = await w.args.sendBatches(input).catch(error => { throw error; });
    if (w.clock.now() >= deadlineAt) throw late();
    return tally;
  } });
  assert.equal(result.more_history, true);
  assert.equal(state.drive_incremental_error, undefined);
  assert.deepEqual(Object.values(state.drive_failures).filter(row => row.retryable), [], 'no file is blamed for the clock');
  const next = await session(w, path);
  assert.equal(next.result.feed_caught_up, true);
  assert.deepEqual([...w.stored.keys()].sort(), [...readable].sort());
  for (const id of readable) assert.equal(statusOf(w, id).filter(status => status !== 'unchanged').length, 1);
});

test('a run-wide failure with several files in flight keeps the feed exact', async t => {
  const path = join(folder(t), 'state.json'), clock = virtualClock(NIGHT), w = world({ clock });
  for (let i = 0; i < 10; i++) { w.add(`text${i}`, 'text'); w.change(`text${i}`, NIGHT - HOUR + i); }
  w.faults.set('text4', () => Response.json({ error:{ code:401, message:'Invalid Credentials' } }, { status:401 }));
  saveState(path, start());
  await assert.rejects(session(w, path));
  const stopped = loadState(path, { strict:true });
  assert.equal(stopped.drive_change_page.offset, 4, 'the offset stops at the first change that is not settled');
  assert.ok(stopped.drive_accepted_parts[uid('text5')], 'a file finished ahead of it keeps its proof');
  assert.equal(statusOf(w, 'text9').length, 0, 'nothing new starts after the failure');
  w.faults.clear();
  const resumed = await session(w, path);
  assert.equal(resumed.result.feed_caught_up, true);
  for (let i = 0; i < 10; i++) assert.deepEqual(statusOf(w, `text${i}`), ['created']);
  assert.deepEqual(resumed.state.drive_failures, {});
});

test('a Brain that refuses writes side by side gets them one at a time', async t => {
  const path = join(folder(t), 'state.json'), { w, readable } = smallDrive({ refuseAbove:1 });
  saveState(path, start());
  const { result } = await session(w, path, { deadlineAt:Infinity });
  assert.ok(w.seen.refused >= 1);
  assert.equal(result.feed_caught_up, true);
  assert.deepEqual([...w.stored.keys()].sort(), [...readable].sort());
  for (const id of readable) assert.deepEqual(statusOf(w, id), ['created']);
});

test('the journal replays exact steps and never trusts a file it does not belong to', t => {
  const dir = folder(t), path = join(dir, 'state.json');
  let seed = 7;
  const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const open = (extra = {}) => {
    const state = loadState(path, { strict:true, digest:true });
    return { state, journal:openStateJournal({ path, state, base:loadedStateDigest(state), persist:value => saveState(path, value, { digest:true }), ...extra }) };
  };
  saveState(path, start({ unread_inputs:{ version:1, items:{} }, ingest_removal_plan:{ targets:Array.from({ length:20_000 }, (_, i) => `drive:plan${i}`) } }));
  const { state, journal } = open();
  const row = i => ({ reason:'unsupported', original_available:true, recovery:'readable_copy', coverage:{ complete:false }, revision:`r${i}`,
    attempts:1, status:'review', first_seen_at:i, last_attempt_at:i, next_retry_at:null });
  for (let i = 0; i < 400; i++) {
    const id = uid(`file${random(40)}`);
    [() => { state.done[id] = `v${i}`; }, () => { delete state.done[id]; }, () => { state.skipped[id] = 'reason'; },
      () => { state.drive_failures[id] = { id, i }; }, () => { delete state.drive_failures[id]; }, () => { state.unread_inputs.items[id] = row(i); },
      () => { state.drive_change_page = { token:'c0', changes:Array.from({ length:5 }, (_, n) => ({ fileId:`f${n}` })), offset:0, nextToken:'c5' }; },
      () => { if (state.drive_change_page) state.drive_change_page.offset++; }, () => { delete state.drive_change_page; },
      () => { state.drive_change_feed_position = `p${i}`; }, () => { state.drive_photo_queue = { ...state.drive_photo_queue, [id]:{ id } }; },
      () => { delete state.drive_change_feed_position; }][random(12)]();
    journal.save();
    assert.deepEqual(plain(loadState(path, { strict:true })), plain(state));
  }
  assert.ok(journal.stats.appends > 200 && journal.stats.bytes < 400_000, JSON.stringify(journal.stats));
  state.done['drive:last'] = 'v'; journal.save();
  journal.close();
  assert.equal(Object.getPrototypeOf(state.done), Object.prototype);
  const whole = readFileSync(stateJournalPath(path)), base = readFileSync(path);
  // A changed line ends the replay there; everything above it still counts.
  const damaged = Buffer.from(whole); damaged[whole.length - 5] ^= 1;
  writeFileSync(stateJournalPath(path), damaged);
  assert.equal(loadState(path, { strict:true }).done['drive:last'], undefined);
  // Another writer replaced the file, as an older version of the tool would.
  writeFileSync(stateJournalPath(path), whole);
  assert.equal(loadState(path, { strict:true }).done['drive:last'], 'v');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(base), sync_token:'c99' }));
  const other = loadState(path, { strict:true });
  assert.deepEqual([other.sync_token, other.done['drive:last']], ['c99', undefined], 'a journal of another file is ignored');
  // A full save of the plain writer removes it.
  saveState(path, other);
  assert.equal(existsSync(stateJournalPath(path)), false);
});

test('a journal that cannot be written falls back to full saves and never hides later work', t => {
  const dir = folder(t), path = join(dir, 'state.json');
  saveState(path, start());
  let broken = false, owned = true;
  const state = loadState(path, { strict:true, digest:true });
  const journal = openStateJournal({ path, state, base:loadedStateDigest(state), persist:value => saveState(path, value, { digest:true }), maxBytes:4000,
    assertOwned() { if (!owned) throw Object.assign(new Error('lost'), { code:'source_ingest_lock_lost' }); },
    write(fd, bytes, from, length) {
      if (broken) throw Object.assign(new Error('disk full'), { code:'ENOSPC' });
      return writeSyncHalf(fd, bytes, from, length);
    } });
  state.done['drive:a'] = '1'; journal.save();
  assert.equal(journal.stats.fullSaves, 0);
  broken = true;
  state.done['drive:b'] = '2';
  assert.throws(() => journal.save(), /disk full/);
  assert.deepEqual(Object.keys(loadState(path, { strict:true }).done), ['drive:a']);
  journal.save();
  assert.equal(journal.stats.fullSaves, 1, 'the next save writes the whole file');
  assert.deepEqual(Object.keys(loadState(path, { strict:true }).done), ['drive:a', 'drive:b']);
  broken = false; owned = false;
  state.done['drive:c'] = '3';
  assert.throws(() => journal.save(), /lost/);
  assert.equal(existsSync(stateJournalPath(path)), false, 'a former owner adds nothing');
  owned = true;
  for (let i = 0; i < 100; i++) { state.done[`drive:${i}`] = 'x'.repeat(100); journal.save(); }
  assert.ok(journal.stats.fullSaves > 2, 'a long journal is folded into the file');
  assert.deepEqual(plain(loadState(path, { strict:true })), plain(state));
  journal.close();
});

test('zero through five changes finish within the original window cost', async () => {
  // Measured with this same clock and c3dcbd82, including the final receipt.
  const baseline = {
    text:[9000,27700,45025,59125,73225,87325],
    photo:[9000,33775,63825,87325,104100,128400],
    doc:[9000,28200,46025,60625,75225,89825],
    code:[9000,16250,21725,27200,32675,42375],
    media:[9000,16250,21725,27200,32675,42375],
    mixed:[9000,33775,54425,60300,75175,89775],
  };
  for (const [kind, costs] of Object.entries(baseline)) {
    for (const [n, before] of costs.entries()) {
      const clock = virtualClock(NIGHT), w = world({ clock, state:{
        sync_token:'c0', drive_incremental_started_at:'2026-11-30T00:00:00Z',
      } });
      for (let i = 0; i < n; i++) {
        w.add(kind + i, kind === 'mixed' ? ['photo','text','code','text','doc'][i] : kind);
        w.change(kind + i, NIGHT - 60_000 + i);
      }
      const result = await clock.run(() => w.run({ ...w.fast, maxMinutes:5 }));
      assert.equal(result.feed_caught_up, true);
      assert.equal(w.state.sync_token, 'c' + n);
      assert.equal(Object.keys(w.state.drive_photo_queue || {}).length, 0);
      // Charge the closing whole-file save even on a quiet run.
      assert.ok(clock.now() - NIGHT + COST.save <= before, kind + ' x ' + n);
    }
  }
});

// What the untouched 0.4.80 loader does in the same replay (facts.md: 4 to 5 a
// minute, 60 to 70 second windows, about 13 s for a written file).
const BEFORE = Object.freeze({ changesAMinute:5.3, filesAMinute:3.2, daysWithHandRun:13, today:1 });
test('replay of the measured gap: at least eight times faster, current in days, today first', async t => {
  const after = await handRun('fast');
  t.diagnostic(JSON.stringify(after));
  assert.ok(after['feed changes a minute'] >= 8 * BEFORE.changesAMinute, 'feed changes a minute');
  assert.ok(after['files written a minute'] >= 7 * BEFORE.filesAMinute && after['feed files written a minute'] >= 7.9 * BEFORE.filesAMinute, 'written files a minute');
  assert.equal(after.settled, after.waiting, 'one hand run closes the whole gap');
  assert.equal(after['today findable'], after['today text files']);
  assert.ok(after['today findable after minutes'] < 5);
  assert.ok(after['full saves'] <= after.windows + 1, 'one full save per window');
  const daily = await daysToCurrent('fast'), hand = await daysToCurrent('fast', { hand:30 });
  t.diagnostic(JSON.stringify({ 'days, daily run alone':daily.days, 'days, with one hand run a night':hand.days }));
  assert.ok(daily.days <= 3 && hand.days === 1);
  const slow = await handRun('fast', { slow:true });
  assert.equal(slow.ended, null, 'a photo without an answer does not end the run');
  assert.equal(slow.settled, slow.waiting);
});

function writeSyncHalf(fd, bytes, from, length) {
  // The operating system may take only a part of a line at a time.
  return fsWrite(fd, bytes, from, Math.max(1, Math.ceil(length / 2)));
}
const { writeSync:fsWrite } = await import('node:fs');
