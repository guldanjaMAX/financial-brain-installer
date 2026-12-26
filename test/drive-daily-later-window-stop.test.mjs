// A later Drive window that cannot start must not erase what this daily already did.
// Real: daily loop, loader, Drive command, receipts, saved state. Modelled: Google, the Brain, the clock. Made-up files only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import { saveState } from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { canonicalSourceIngestStatePath } from '../operations/source-ingest-lock.mjs';
import { FAST, virtualClock, world } from './fixtures/drive-fast-replay.mjs';

const START = Date.parse('2026-12-24T21:54:35Z'), DAY = 86_400_000;

function daily(t, { refuseAt, how }) {
  const clock = virtualClock(START), w = world({ clock });
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-later-')));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  const manifestPath = join(dir, 'manifest.json'), logged = [], bodies = [];
  writeFileSync(manifestPath, JSON.stringify({ brain:{ domain:'owner.invalid' }, corpora:{ google_drive:{ enabled:true, root_folder_ids:['root0'] } },
    safety:{ ocr:{ enabled:false }, credential_scanner:{ enabled:true } } }));
  const path = canonicalSourceIngestStatePath({ manifestPath, sourceName:'drive' });
  for (let i = 0; i < 3; i++) { w.add('new' + i, 'text', { at:START - DAY }); w.change('new' + i, START - DAY + i); }
  const waiting = Object.fromEntries(Array.from({ length:40 }, (_, i) => ['drive:again' + i, { id:'again' + i, name:'made up', retryable:true, code:'ingest_write_failed' }]));
  saveState(path, { version:1, sync_token:'c0', done:{}, skipped:{}, credential_scanner_fingerprint:credentialScannerFingerprint(true),
    drive_incremental_started_at:'2026-11-30T00:00:00Z', drive_failures:waiting, drive_first_load:[{ id:'root0', shallow:false, checked:0 }] });
  let opened = 0, windows = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, hostname } = new URL(url);
    if (hostname.endsWith('googleapis.com')) return w.google(url);
    const body = init?.body ? JSON.parse(init.body) : null;
    if (pathname.endsWith('/source-receipt')) {
      await clock.wait(500);
      if (body.status === 'indexing' && ++opened === refuseAt) return how();
      bodies.push(body);
      return Response.json({ ...body });
    }
    if (pathname.endsWith('/ingest/batch')) {
      await clock.wait(3000);
      return Response.json({ results:body.docs.map(doc => ({ source_id:doc.source_id, source_type:doc.source_type, status:w.accept(doc) })) });
    }
    return w.args.request(String(url), init);
  });
  for (const name of ['log', 'warn', 'error', 'info']) t.mock.method(console, name, () => {});
  const run = () => clock.run(() => runDailyRefresh({
    plan:{ ready:true, enabled:true, identity:{ id:'later-window' }, manifest_path:manifestPath, max_runtime_minutes:45,
      sources:[{ key:'google_drive', run_key:'google_drive', source_names:['drive'], class:'machine-pull', owner:'daily-task', status:'ready' }] },
    scheduledInvocation:true, now:() => new Date(clock.now()), readFreshness:() => ({}), acquireLock:() => ({ assertOwned() {}, release() {} }),
    writeFailureLog:row => { logged.push(row); },
    runSource:async (source, lease) => { windows++; return cmdLoad(manifestPath, { flags:{ only:source.run_key }, lifecycleLockHeld:true, allowPartialRefresh:true, log() {},
      dailyNow:() => new Date(clock.now()), dailyRecent:lease.dailyRecent, ingestDeadlineAt:lease.deadlineAt, probes:{ google_drive:() => ({ connected:true }) },
      drive:w.drive, driveNow:clock.now, driveMode:FAST, getAccessToken:async () => 'example', resolveBaseUrl:async () => 'https://owner.invalid', resolveAdminKey:() => 'example',
      verifyDriveIncrementalWorker:async () => {}, withSourceIngestLock:async (_input, work) => work({ assertOwned() {} }),
      listStoredSourceFamilies:async ({ uids }) => new Set(uids), listOwnerRemovedFamilies:async () => new Set(), ingestRetrySleep:clock.wait, write() {} }); },
  }));
  return { run, w, logged, bodies, windows:() => windows, state:() => JSON.parse(readFileSync(path, 'utf8')) };
}
const show = (t, h, row) => t.diagnostic(JSON.stringify({ windows:h.windows(), status:row.status, code:row.issue_code, reason_code:row.reason_code,
  cause:row.cause, stop:row.drive_stop_reason, stored:h.w.stored.size, window_error_saved:h.state().drive_incremental_error !== undefined,
  last_window_more:h.state().drive_incremental_last_run?.more_history, log:h.logged }));

for (const [name, how] of [
  ['the Brain refuses its opening receipt', () => Response.json({ error:'made up refusal' }, { status:409 })],
  ['the Brain gives an answer that is not its own', () => Response.json({ ok:true })],
]) test('a later Drive window that cannot start keeps the counts of this daily: ' + name, async t => {
  const h = daily(t, { refuseAt:2, how });
  const { sources:[row] } = await h.run();
  show(t, h, row);
  assert.equal(h.w.stored.size, 3, 'the first window saved its files');
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_files_read, 3);
  assert.equal(row.drive_stop_reason, 'window_stopped');
  assert.match(h.logged[0].attention, /^Google Drive is partly loaded\. 3 files came in.* 40 more are still waiting/u);
  assert.equal(h.logged[0].drive_stop_reason, 'window_stopped');
  assert.equal(h.logged.length, 1);
});

test('a Drive that cannot start at all is still a failed update', async t => {
  const h = daily(t, { refuseAt:1, how:() => Response.json({ error:'made up refusal' }, { status:409 }) });
  const { sources:[row] } = await h.run();
  show(t, h, row);
  assert.equal(row.status, 'failed');
  assert.equal(row.issue_code, 'INGEST_FAILED');
  assert.match(h.logged[0].detail, /could not finish updating.*\(HTTP 409\)$/u, 'the answer of the Brain is named');
});
