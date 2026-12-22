// DRIVEFAST-1221 through the real `brain ingest --from drive` command: the real
// progress file, journal and batch writer. Only the network and clock are modelled.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdIngestRemote, credentialScannerFingerprint } from '../brain.mjs';
import { loadState, saveState } from '../ingest/run.mjs';
import { readSourceCheckpoint } from '../operations/source-progress-checkpoint.mjs';
import { canonicalSourceIngestStatePath } from '../operations/source-ingest-lock.mjs';
import { FAST, sha, virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const NIGHT = Date.parse('2026-12-22T05:00:00Z'), DAY = 86_400_000;

function command(t, { files = 14, photos, ...options } = {}) {
  const clock = virtualClock(NIGHT), w = world({ clock, policy:{ rootFolderIds:['root0'] }, ...options });
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-fast-command-')));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  const manifestPath = join(dir, 'manifest.json'), output = [], bases = new Set();
  const manifest = { brain:{ domain:'owner.invalid' }, corpora:{ google_drive:{ enabled:true, root_folder_ids:['root0'] } },
    safety:{ ocr:{ enabled:true, photos }, credential_scanner:{ enabled:true } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(dir, '.brain-admin-key'), randomBytes(32).toString('hex'), { mode:0o600 });
  const path = canonicalSourceIngestStatePath({ manifestPath, sourceName:'drive' }), journal = `${path}.journal`;
  const seen = { journal:0, batches:0 };
  for (let i = 0; i < files; i++) {
    const id = `text${String(i).padStart(2, '0')}`, at = NIGHT - 10 * DAY + i * 3_600_000;
    w.add(id, 'text', { at }); w.change(id, at);
  }
  saveState(path, { version:1, sync_token:'c0', done:{}, skipped:{}, credential_scanner_fingerprint:credentialScannerFingerprint(true),
    drive_incremental_started_at:'2026-11-30T00:00:00Z', drive_change_feed_position:'2026-12-07T14:23:00.000Z',
    drive_first_load:[{ id:'root0', shallow:false, checked:0 }] });
  let owned = true;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, hostname } = new URL(url);
    if (hostname.endsWith('googleapis.com')) return w.google(url);
    if (existsSync(journal)) seen.journal++;
    bases.add(sha(readFileSync(path)));
    if (pathname.endsWith('/brain/ocr')) {
      const { acknowledge_request_ids: ids } = JSON.parse(init.body);
      return Response.json({ ocr_acknowledged:ids.length });
    }
    if (pathname.endsWith('/ingest/batch')) {
      seen.batches++;
      if (seen.full) return Response.json({ code:'storage_full', retryable:false }, { status:503 });
      await clock.wait(8000);
      const { docs } = JSON.parse(init.body);
      return Response.json({ results:docs.map(doc => ({ source_id:doc.source_id, source_type:doc.source_type, status:w.accept(doc),
        ...(doc.photo_original ? { original_sha256:doc.photo_original.sha256 } : {}) })) });
    }
    if (/\/(ingest-part-proof|drive-family)$/.test(pathname)) return w.args.request(String(url), init);
    return assert.fail(`unexpected request ${pathname}`);
  });
  for (const name of ['log', 'warn', 'error', 'info']) t.mock.method(console, name, (...line) => output.push(line.join(' ')));
  const run = (extra = {}) => clock.run(() => cmdIngestRemote(manifest, manifestPath, { from:'drive' }, {
    drive:w.drive, driveNow:clock.now, driveMode:FAST, getAccessToken:async () => 'example',
    resolveBaseUrl:async () => 'https://owner.invalid', resolveAdminKey:() => 'example', verifyDriveIncrementalWorker:async () => {},
    withSourceIngestLock:async (_input, work) => work({ assertOwned() { if (!owned) throw Object.assign(new Error('Another run owns this source.'), { code:'source_ingest_lock_lost' }); } }),
    listStoredSourceFamilies:async ({ uids }) => new Set(uids), listOwnerRemovedFamilies:async () => new Set(),
    makeOcrCallback:() => w.args.ocr, postSourceReceipt:async () => {}, ingestRetrySleep:clock.wait, write:line => output.push(line), ...extra }));
  return { clock, w, path, journal, manifestPath, output, seen, bases, run, state:() => loadState(path, { strict:true }),
    lose() { owned = false; }, regain() { owned = true; } };
}

test('the command keeps its steps in a journal and leaves one complete file', async t => {
  const h = command(t, { files:120 });
  const windows = () => h.output.filter(line => line.startsWith('Drive window')).length;
  const result = await h.run();
  assert.equal(result.feed_caught_up, true);
  assert.equal(h.w.stored.size, 120);
  assert.equal(h.w.log.filter(row => row.kind === 'write')[0].id, 'text119', 'the newest file is written first');
  assert.ok(h.seen.journal > 100, 'the steps went to the journal');
  assert.ok(h.bases.size <= windows() + 2, `one whole file per window (${h.bases.size} files, ${windows()} windows)`);
  assert.equal(existsSync(h.journal), false);
  const plain = JSON.parse(readFileSync(h.path, 'utf8'));
  assert.deepEqual([plain.sync_token, plain.drive_change_page, Object.keys(plain.done).length], ['c120', undefined, 120], 'readers that open the plain file see everything');
  assert.equal(readSourceCheckpoint({ manifest_path:h.manifestPath }, { key:'drive', source_names:['drive'] }).phase, 'live');
  // Nothing changed: the second run writes no document and keeps the binding save away.
  const batches = h.seen.batches;
  await h.run();
  assert.equal(h.seen.batches, batches);
});

test('the installed command turns all of this on for the real Drive connector', async t => {
  const h = command(t, { files:120 });
  const result = await h.run({ drive:undefined, driveMode:undefined });
  assert.equal(result.feed_caught_up, true);
  assert.equal(h.w.stored.size, 120);
  assert.equal(h.w.log.filter(row => row.kind === 'write')[0].id, 'text119', 'the newest file is written first');
  const starts = h.w.log.filter(row => row.kind === 'write').map(row => row.at);
  assert.ok(starts.filter(at => at === starts[0]).length > 1, 'several files are written side by side');
  assert.ok(h.seen.journal > 100, 'the steps went to the journal');
  assert.equal(existsSync(h.journal), false);
});

test('a run that loses its lease leaves its journal and the next run continues from it', async t => {
  const h = command(t);
  const accept = h.w.stored.set.bind(h.w.stored);
  h.w.stored.set = (id, part) => { const kept = accept(id, part); if (h.w.stored.size === 9) h.lose(); return kept; };
  await assert.rejects(h.run(), error => error.code === 'source_ingest_lock_lost');
  assert.equal(existsSync(h.journal), true, 'a former owner cannot fold its steps into the file');
  const onDisk = Object.keys(JSON.parse(readFileSync(h.path, 'utf8')).done).length, replayed = Object.keys(h.state().done).length;
  assert.ok(replayed > onDisk, `the journal holds later work (${replayed} files, ${onDisk} in the plain file)`);
  assert.equal(h.state().drive_change_page.token, 'c0');
  h.w.stored.set = accept;
  h.regain();
  const result = await h.run();
  assert.equal(result.feed_caught_up, true);
  assert.equal(h.w.stored.size, 14);
  const writes = h.w.log.filter(row => row.kind === 'write');
  for (const id of h.w.stored.keys()) assert.equal(writes.filter(row => row.id === id && row.status !== 'unchanged').length, 1, 'no document is written twice');
  assert.equal(existsSync(h.journal), false);
});

test('a Drive run that reaches its time limit says so in its own words and blames no file', async t => {
  const h = command(t, { files:4 });
  // The limit falls between the download of a file and its write.
  const deadlineAt = NIGHT + 1500, download = h.w.drive.toEnvelope;
  h.w.drive.toEnvelope = async (...args) => { const envelope = await download(...args); await h.clock.wait(Math.max(0, deadlineAt - h.clock.now())); return envelope; };
  const result = await h.run({ ingestDeadlineAt:deadlineAt });
  assert.equal(h.seen.batches, 0, 'the limit was reached before the write');
  assert.equal(result.more_history, true);
  const state = h.state();
  assert.deepEqual([state.drive_failures, state.drive_incremental_error, state.drive_change_page.offset], [{}, undefined, 0]);
  assert.doesNotMatch(h.output.join('\n') + JSON.stringify(state), /gmail/i);
  h.w.drive.toEnvelope = download;
  await h.run();
  assert.equal(h.w.stored.size, 4);
});

test('at 92 percent the feed saves text and holds photos in the queue until there is room', async t => {
  const h = command(t, { files:2 });
  const at = NIGHT - DAY;
  h.w.add('image', 'photo', { at });
  h.w.change('image', at);
  const receipts = [];
  const run = percent => h.run({ postSourceReceipt:async (_base, _key, row) => {
    receipts.push(row);
    return { storage_percent:percent };
  } });
  const held = await run(92);
  assert.equal(held.feed_caught_up, true);
  assert.equal(h.w.stored.size, 2);
  assert.equal(h.state().drive_photo_queue['drive:image'].id, 'image');
  assert.deepEqual(h.state().drive_failures, {});
  assert.equal(receipts.at(-1).delete_action, undefined);
  await run(91);
  assert.equal(h.w.stored.size, 3);
  assert.deepEqual(h.state().drive_failures, {});
  assert.deepEqual(h.state().drive_photo_queue, {});
  await run(91);
  assert.equal(receipts.at(-1).delete_action, 'photo_sources_checked');
});

test('a full database stops a queued photo without a retry or a file failure', async t => {
  const h = command(t, { files:0 });
  const at = NIGHT - DAY;
  h.w.add('image', 'photo', { at });
  h.w.change('image', at);
  const receipts = [];
  h.seen.full = true;
  const full = "Your Brain's storage is full. Nothing is lost. New records save again as soon as there is room.";
  await assert.rejects(h.run({ postSourceReceipt:async (_base, _key, row) => { receipts.push(row); } }),
    error => error.code === 'storage_full' && error.message === full && error.ownerMessage === full);
  assert.equal(h.seen.batches, 1);
  assert.equal(receipts.at(-1).docs_failed, 0);
  assert.deepEqual(h.state().drive_failures, {});
  assert.equal(h.state().drive_photo_queue['drive:image'].id, 'image');
  h.seen.full = false;
  await h.run();
  assert.equal(h.w.stored.size, 1);
  assert.deepEqual(h.state().drive_photo_queue, {});
});

test('the manifest photo choice reaches the journalled Drive loader before a scan', async t => {
  const h = command(t, { files:1, photos:false });
  h.w.add('image','photo');
  h.w.change('image',NIGHT-1000);
  const result = await h.run();
  assert.equal(h.state().sync_token,'c2');
  assert.equal(result.photos_off,1);
  assert.deepEqual([...h.w.stored.keys()],['text00']);
  assert.equal(h.w.seen.download,1);
  assert.equal(h.w.seen.scan || 0,0);
  assert.ok(h.output.join('\n').includes('Photos are left out, as you chose.'));
});
