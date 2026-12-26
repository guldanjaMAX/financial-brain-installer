// Every Drive window starts by asking Google who it is. One lost answer must not end Drive for the day.
// Real: daily loop, loader, Drive command, sign-in refresh, identity read, binding call, receipts, saved state.
// Modelled: Google, the Brain, the clock. Made-up files only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import { saveState } from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { canonicalSourceIngestStatePath } from '../operations/source-ingest-lock.mjs';
import { FAST, virtualClock, busyDrive } from './fixtures/drive-fast-replay.mjs';

const START = Date.parse('2026-12-24T21:54:35Z'), DAY = 86_400_000;

function daily(t, { token = () => null, about = () => null } = {}) {
  const clock = virtualClock(START), w = busyDrive(clock, { from:START - DAY / 2, walkFiles:300 });
  w.until(START);
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-identity-')));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  const manifestPath = join(dir, 'manifest.json'), logged = [], seen = { token:0, about:0, bind:0, windows:0 };
  writeFileSync(manifestPath, JSON.stringify({ brain:{ domain:'owner.invalid' }, corpora:{ google_drive:{ enabled:true, root_folder_ids:w.policy.rootFolderIds } },
    safety:{ ocr:{ enabled:false }, credential_scanner:{ enabled:true } } }));
  const waiting = {};
  for (let i = 0; i < 200; i++) { w.add('again' + i, 'text', { parent:'box' + (i % 60), at:START - 40 * DAY }); waiting['drive:again' + i] = { id:'again' + i, name:'made up', retryable:true, code:'ingest_write_failed' }; }
  const { drive_policy_fingerprint:_scope, ...modelled } = w.state;
  saveState(canonicalSourceIngestStatePath({ manifestPath, sourceName:'drive' }), { ...modelled, credential_scanner_fingerprint:credentialScannerFingerprint(true),
    drive_failures:waiting, drive_account_id:'madeupaccount1', drive_grant_generation:1 });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, hostname } = new URL(url);
    if (hostname === 'oauth2.googleapis.com') { await clock.wait(250); return token(++seen.token, seen.windows) ?? Response.json({ access_token:'made-up-access-' + seen.token, expires_in:3599 }); }
    if (hostname === 'www.googleapis.com' && pathname === '/drive/v3/about') { await clock.wait(250); return about(++seen.about, seen.windows) ?? Response.json({ user:{ permissionId:'madeupaccount1' } }); }
    if (hostname.endsWith('googleapis.com')) return w.google(url);
    const body = init?.body ? JSON.parse(init.body) : null;
    if (pathname.endsWith('/drive-account')) { seen.bind++; return Response.json({ bound:true, source:body.source, account_id:body.account_id, grant_generation:body.grant_generation }); }
    if (pathname.endsWith('/ingest-capabilities')) return Response.json({ retained_revision_protocol:1, bounded_source_receipts:true, schema_version:120, writes_paused:false });
    if (pathname.endsWith('/source-receipt')) { await clock.wait(75); return Response.json({ ...body }); }
    if (pathname.endsWith('/ingest/batch')) { await clock.wait(3000);
      return Response.json({ results:body.docs.map(doc => ({ source_id:doc.source_id, source_type:doc.source_type, status:w.accept(doc) })) }); }
    return w.args.request(String(url), init);
  });
  for (const name of ['log', 'warn', 'error', 'info']) t.mock.method(console, name, () => {});
  t.mock.method(process.stderr, 'write', () => true);
  const run = () => clock.run(() => runDailyRefresh({
    plan:{ ready:true, enabled:true, identity:{ id:'identity-retry' }, manifest_path:manifestPath, max_runtime_minutes:6,
      sources:[{ key:'google_drive', run_key:'google_drive', source_names:['drive'], class:'machine-pull', owner:'daily-task', status:'ready' }] },
    scheduledInvocation:true, now:() => new Date(clock.now()), readFreshness:() => ({}), acquireLock:() => ({ assertOwned() {}, release() {} }),
    writeFailureLog:row => { logged.push(row); },
    runSource:async (source, lease) => { seen.windows++; clock.block(20_000);
      return cmdLoad(manifestPath, { flags:{ only:source.run_key }, lifecycleLockHeld:true, allowPartialRefresh:true, log() {},
        dailyNow:() => new Date(clock.now()), dailyRecent:lease.dailyRecent, ingestDeadlineAt:lease.deadlineAt, probes:{ google_drive:() => ({ connected:true }) },
        drive:w.drive, driveNow:clock.now, driveMode:FAST,
        loadGoogleTokens:() => ({ google:{ refresh_token:'made-up-refresh', client_id:'made-up-client', scopes:['drive'], drive_account_id:'madeupaccount1', grant_generation:1 } }),
        resolveBaseUrl:async () => 'https://owner.invalid', resolveAdminKey:() => 'example',
        withSourceIngestLock:async (_input, work) => work({ assertOwned() {} }),
        listStoredSourceFamilies:async ({ uids }) => new Set(uids), listOwnerRemovedFamilies:async () => new Set(), ingestRetrySleep:clock.wait, write() {} }); },
  }));
  return { run, w, logged, seen, minutes:() => (clock.now() - START) / 60_000 };
}
const refused = status => Response.json({ error:'made up' }, { status });
const dropped = () => { throw new TypeError('fetch failed'); };

test('the day without any lost answer: one sign-in refresh and one identity read a window', async t => {
  const h = daily(t);
  const { sources:[row] } = await h.run();
  t.diagnostic(JSON.stringify({ windows:h.seen.windows, token:h.seen.token, about:h.seen.about, status:row.status, read:row.drive_files_read, minutes:h.minutes() }));
  assert.equal(row.status, 'partial');
  assert.ok(h.seen.windows >= 5);
  assert.deepEqual([h.seen.token, h.seen.about, h.seen.bind], [h.seen.windows, h.seen.windows, h.seen.windows]);
});

for (const [name, fault] of [
  ['Google refuses the identity read once', { about:(n, window) => window === 4 && n === 4 ? refused(503) : null }],
  ['the identity read gets no answer once', { about:(n, window) => window === 4 && n === 4 ? dropped() : null }],
  ['the sign-in refresh gets no answer once', { token:(n, window) => window === 4 && n === 4 ? dropped() : null }],
  ['the first window loses its sign-in refresh once', { token:n => n === 1 ? refused(500) : null }],
]) test('one lost Google answer at the start of a window does not end Drive for the day: ' + name, async t => {
  const plain = daily(t);
  const { sources:[wanted] } = await plain.run();
  t.mock.restoreAll();
  const h = daily(t, fault);
  const { sources:[row] } = await h.run();
  t.diagnostic(JSON.stringify({ windows:h.seen.windows, token:h.seen.token, about:h.seen.about, status:row.status, read:row.drive_files_read, minutes:h.minutes(), log:h.logged.map(l => l.issue_code) }));
  assert.equal(row.status, 'partial');
  assert.equal(row.drive_stop_reason, undefined, 'no window was stopped');
  assert.equal(h.seen.windows, plain.seen.windows, 'Drive kept its whole time');
  assert.equal(row.drive_files_read, wanted.drive_files_read);
  assert.equal(h.w.stored.size, plain.w.stored.size);
  assert.match(h.logged[0].attention, /^Google Drive is partly loaded\./u);
});

test('three lost answers in a row still stop Drive, after three tries and no more', async t => {
  const h = daily(t, { about:(n, window) => window === 1 ? refused(503) : null });
  const { sources:[row] } = await h.run();
  t.diagnostic(JSON.stringify({ windows:h.seen.windows, token:h.seen.token, about:h.seen.about, status:row.status, minutes:h.minutes() }));
  assert.equal(row.status, 'failed');
  assert.equal(row.issue_code, 'INGEST_FAILED');
  assert.deepEqual([h.seen.windows, h.seen.about, h.seen.bind], [1, 3, 0]);
  assert.ok(h.minutes() < 1, 'the tries take seconds');
});

test('a sign-in that Google has ended is not asked again', async t => {
  const h = daily(t, { token:() => Response.json({ error:'invalid_grant' }, { status:400 }) });
  const { sources:[row] } = await h.run();
  t.diagnostic(JSON.stringify({ token:h.seen.token, about:h.seen.about, status:row.status, code:row.issue_code }));
  assert.equal(row.status, 'failed');
  assert.deepEqual([h.seen.token, h.seen.about, h.seen.bind], [1, 0, 0]);
});

test('another Google account is not asked again', async t => {
  const h = daily(t, { about:() => Response.json({ user:{ permissionId:'anotheraccount2' } }) });
  const { sources:[row] } = await h.run();
  t.diagnostic(JSON.stringify({ token:h.seen.token, about:h.seen.about, status:row.status, code:row.issue_code }));
  assert.equal(row.status, 'failed');
  assert.deepEqual([h.seen.token, h.seen.about, h.seen.bind], [1, 1, 0]);
});
