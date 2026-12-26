import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad, dailyFreshnessRows, describeLoadResult, postSourceReceipt } from '../brain.mjs';
import { normalizeSourceFailureEvidence } from '../worker/src/lib/source-receipt.js';
import { ownerSourceStatus } from '../worker/src/lib/owner-source-status.js';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { recordUnreadInput, unreadInputSummary } from '../ingest/unread-inputs.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { freshnessReport } from '../worker/src/lib/store-d1.js';

// DRIVEFAIL-1212. One synthetic Drive source at the field shape: 6271 files
// set aside, 36 failed, more saved files than one bounded window can re-check.
// The daily check must finish and keep every count. Transport, clock, writer
// and database are injected; nothing here reads a real account.
const NOW = Date.parse('2026-12-11T16:20:00Z');
const DAY = 86400_000;
const REFUSED = 6271, FAILED = 36, POLICY = 'synthetic-policy';
const iso = ms => new Date(ms).toISOString();
const pad = i => String(i).padStart(4, '0');
const unreadRevision = version => JSON.stringify([version, POLICY, false, undefined]);
globalThis.fetch = async () => { throw new Error('network forbidden'); };

// genuine: files that cannot be read (extraction refused).
// replay: files set aside earlier whose unchanged revision appears in the feed again.
// held: files an earlier replay already relabelled as a generic unread hold.
function fixture({ genuine = 0, replay = 0, held = 0 } = {}) {
  assert.equal(genuine + replay + held, FAILED);
  const state = { version: 1, sync_token: 'before', done: {}, drive_accepted_parts: {}, drive_failures: {} };
  for (let i = 0; i < 150; i++) {
    const id = `saved-${pad(i)}`;
    state.done[`drive:${id}`] = 'accepted';
    state.drive_accepted_parts[`drive:${id}`] = { revision: 'accepted', policy_fingerprint: POLICY, parts: [{ source_id: id }] };
  }
  const setAside = id => ({ id, name: `${id}.mp4`, code: 'non_text_media', retryable: false,
    version: `version-${id}`, reason: 'Synthetic media carries no text' });
  for (let i = 0; i < REFUSED; i++) state.drive_failures[`drive:media-${pad(i)}`] = setAside(`media-${pad(i)}`);
  const replayed = Array.from({ length: replay }, (_, i) => `media-again-${pad(i)}`);
  for (const id of replayed) state.drive_failures[`drive:${id}`] = setAside(id);
  for (let i = 0; i < genuine; i++) {
    const id = `corrupt-${pad(i)}`;
    state.drive_failures[`drive:${id}`] = { id, name: `${id}.pdf`, code: 'extraction_refused', failure_class: 'parse',
      retryable: false, version: `version-${id}`, reason: 'Synthetic unreadable document' };
  }
  for (let i = 0; i < held; i++) {
    const id = `media-held-${pad(i)}`;
    recordUnreadInput(state, `drive:${id}`, unreadRevision(`version-${id}`), { skip: setAside(id) }, NOW - DAY);
    state.drive_failures[`drive:${id}`] = { ...setAside(id), code: 'unread_input_held',
      reason: 'Contents remain unread. Supply a copy in a supported readable format.' };
  }
  return harness(state, replayed);
}

function harness(state, replayed = []) {
  let clock = NOW;
  const receipts = [], sent = [], downloads = [];
  const media = id => id.startsWith('media-');
  const args = { state, sourceName: 'drive', policy: { rootFolderIds: ['approved'] }, policyFingerprint: POLICY,
    save() {}, now: () => clock, deadlineAt: NOW + 60_000, flags: {}, display: String, write() {},
    getToken: async () => 'synthetic',
    scannerOn: true, scannerFingerprint: 'synthetic-scanner', sanitize: value => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; },
    readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    drive: { FOLDER_MIME: 'folder',
      listChangePage: async (_get, token) => token === 'before'
        ? { changes: [...replayed, 'fresh'].map(fileId => ({ fileId })), nextToken: 'after', terminal: true }
        : { changes: [], nextToken: token, terminal: true },
      getFileMetadata: async (_get, id) => ({ id, name: media(id) ? `${id}.mp4` : id,
        mimeType: id === 'approved' ? 'folder' : media(id) ? 'video/mp4' : 'text/plain', parents: ['approved'] }),
      changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => `version-${file.id}`,
      isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => {
        downloads.push(file.id);
        if (media(file.id)) return { skip: { code: 'non_text_media', reason: 'Synthetic media carries no text' } };
        return { version: `version-${file.id}`, envelope: { source_type: 'drive', source_id: file.id,
          title: 'Synthetic record', content: 'A synthetic approved record with enough text for the normal batching boundary.', metadata: {} } };
      },
    },
    receipt: async value => receipts.push(value),
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item, { status: 'created' }); }
      return { created: groups.flat().length };
    },
  };
  return { state, receipts, sent, downloads, args, run: () => driveIncrementalCommand(args) };
}

async function daily(t, h, minutes = 45) {
  const product = await createProductFixture();
  t.after(() => product.close());
  const NativeDate = Date;
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [NOW + 1000])); }
    static now() { return NOW + 1000; }
  };
  t.after(() => { globalThis.Date = NativeDate; });
  const post = async (path, body) => {
    const response = await product.post(path, body, { 'X-Admin-Key': product.env.ADMIN_KEY });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const prior = iso(NOW - DAY);
  await post('/api/admin/brain/source-expectation', { source: 'drive', kind: 'drive', expected_refresh_seconds: 86400 });
  await post('/api/admin/brain/source-receipt', { source: 'drive', kind: 'drive', status: 'ready', lane: 'incremental',
    run_id: 'prior', started_at: prior, completed_at: prior, walk_complete: true, complete_sweep: true, provider_check_complete: true,
    files_seen: 1, docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_failed: 0, docs_refused: 0 });
  await post('/api/admin/brain/ingest', { source_type: 'drive', source_id: 'readable',
    title: 'Synthetic control', content: 'This previously accepted record has searchable text for the owner check.' });
  const inventory = async () => {
    const compact = await post('/api/admin/brain/sources', { mode: 'freshness' });
    assert.equal(compact.kind, 'source_freshness');
    const rows = compact.sources;
    const row = rows.find(row => row.name === 'drive');
    return { drive: { ...row, ...row.receipt, state: row.freshness.state } };
  };
  let run = 0;
  h.args.receipt = async receipt => {
    h.receipts.push(receipt);
    await post('/api/admin/brain/source-receipt', { ...receipt, unread_inputs: unreadInputSummary(h.state), run_id: `current-${run}` });
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'drive-founder-facts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ brain: { domain: 'owner.invalid' },
    corpora: { google_drive: { enabled: true, root_folder_ids: ['approved'] } } }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const failures = [];
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'v1-drivefail' }, max_runtime_minutes: minutes,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    writeFailureLog: record => failures.push(record),
    runSource: async (_source, lease) => {
      run++;
      if (h.args.dailyRecent !== undefined) h.args.dailyRecent = lease.dailyRecent;
      return cmdLoad(manifestPath, { flags: { only: 'google_drive' }, lifecycleLockHeld: true,
        allowPartialRefresh: true, log() {}, probes: { google_drive: async () => ({ connected: true }) },
        commands: { ingestRemote: () => h.run() } });
    },
    readFreshness: inventory, now: () => new Date(h.args.now()),
  });
  const freshness = (await freshnessReport(product.env, { now: NOW })).sources.find(source => source.name === 'drive');
  const last = h.receipts.at(-1);
  const observed = { windows: run, daily: result.sources[0].status, freshness: freshness.state,
    receipt: last.status, refused: last.docs_refused, failed: last.docs_failed,
    sweep_error: failures.some(record => /not a successful sweep/.test(record.detail || '')),
    issue_code: failures[0]?.issue_code ?? null, sent: h.sent.length, downloads: h.downloads.length };
  // One line per scenario so base and patched trees can be compared directly.
  process.stderr.write(`FIXTURE ${t.name} ${JSON.stringify(observed)}\n`);
  const [row] = dailyFreshnessRows({ sources: [{ key: 'google_drive', source_names: ['drive'], status: 'ready' }] },
    await post('/api/admin/brain/sources', { mode: 'freshness' }));
  return { observed, source: result.sources[0], failures, row, owner: freshness.owner_status };
}

const finished = ({ observed, source }) => {
  assert.equal(observed.sweep_error, false, 'no "not a successful sweep" record');
  assert.notEqual(observed.daily, 'failed');
  assert.notEqual(observed.freshness, 'broken');
  assert.equal(source.check_verified, true, 'the bounded check reached its end');
  assert.equal(observed.sent, 1, 'only the one new readable file was ingested');
};

test('genuine: 36 unreadable files beside 6271 set aside', async t => {
  const h = fixture({ genuine: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.daily, 'partial');
  assert.equal(d.source.freshness_advanced, true);
  assert.equal(d.observed.refused, REFUSED);
  assert.equal(d.observed.failed, FAILED, 'every unreadable file stays counted');
  assert.equal(d.observed.freshness, 'review');
});

test('replay: 36 unchanged set-aside files appear in the feed again', async t => {
  const h = fixture({ replay: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.refused, REFUSED + FAILED, 'a replay keeps the known set-aside reason');
  assert.equal(d.observed.failed, 0, 'a replay adds no failure');
  assert.equal(d.observed.daily, 'complete');
  assert.equal(d.observed.downloads, 1, 'no set-aside file was downloaded again');
});

test('held: 36 set-aside files already relabelled by an earlier replay', async t => {
  const h = fixture({ held: FAILED });
  const d = await daily(t, h);
  finished(d);
  assert.equal(d.observed.refused, REFUSED + FAILED, 'current metadata restores the set-aside reason');
  assert.equal(d.observed.failed, 0);
  assert.equal(d.observed.daily, 'complete');
  assert.equal(d.observed.downloads, 1, 'no held file was downloaded again');
});

// Replay the summary counts with a finished feed. The queue is a separate
// measurement: old scans, low quality and binary files share a fallback bucket.
function measuredDrive() {
  const h = harness({ version: 1, sync_token: 'before', done: {}, drive_failures: {}, drive_pending_removals: {} });
  const { state, args } = h;
  for (const [code, count, extra] of [
    ['non_text_media', 4962], ['unsupported_extension', 1747], ['shortcut_not_followed', 11],
    ['download_limit', 37], ['quality_refused', 52], ['binary_content', 3],
    ['extraction_refused', 18, { reason: 'no text layer: this is a scanned PDF (2 pages of images).' }],
    ['credential_refused', 51], ['file_unavailable', 4],
  ]) {
    for (let i = 0; i < count; i++) {
      const id = code + i, uid = 'drive:' + id;
      state.drive_failures[uid] = { id, code, version: 'v1', retryable: false, ...extra };
      if (code === 'file_unavailable') state.drive_pending_removals[uid] =
        { id, reason: 'removed_or_access_lost', resolution: 'keep', stored_verified: true };
    }
  }
  state.drive_failures['drive:scan'] = { id: 'scan', code: 'extraction_refused', version: 'v1',
    failure_class: 'no_text_layer', retryable: false };
  for (let i = 0; i < 6; i++) recordUnreadInput(state, 'drive:partial' + i, unreadRevision('v1'), { incomplete: true }, NOW);
  // Drain the manual loader's windows. Out-of-scope events contribute to
  // skips but never enter the unread queue.
  args.deadlineAt = Infinity;
  const changes = Array.from({ length: 757 }, (_, i) => ({ fileId: (i < 67 ? 'new' : 'outside') + i }));
  args.drive.changeScope = async (_, file) => ({ inScope: !file.id.startsWith('outside'), folders: [] });
  args.drive.listChangePage = async (_, token, { pageSize }) => {
    const offset = token === 'before' ? 0 : Number(token);
    return { changes: changes.slice(offset, offset + pageSize), nextToken: String(offset + pageSize),
      terminal: offset + pageSize >= changes.length };
  };
  args.refusalOf = envelope => ['new65', 'new66'].includes(envelope.source_id) ? { reason: 'Synthetic scanner hold' } : null;
  args.sendBatches = async ({ groups, onResult }) => {
    const [item] = groups.flat();
    h.sent.push(item.envelope.source_id);
    const status = item.envelope.source_id === 'new64' ? 'updated' : 'created';
    onResult(item, { status });
    return { [status]: 1 };
  };
  return h;
}

test('a verified Drive check keeps the full unread mix without asking the owner to retry exclusions', async t => {
  const h = measuredDrive();
  const d = await daily(t, h);
  assert.equal(h.downloads.length, 67);
  assert.equal(h.sent.length, 65);
  const run = h.state.drive_incremental_last_run;
  assert.deepEqual([run.created, run.updated, run.unchanged, run.refused], [64, 1, 0, 2]);
  const unread = unreadInputSummary(h.state);
  assert.equal(unread.count, 6841);
  assert.deepEqual(unread.reasons, { scan: 1, too_large: 37, unsupported: 6720, extraction_failed: 73, partial: 6, unavailable: 4 });
  assert.equal(run.skipped, 692);
  const load = describeLoadResult({ ...run, unread_inputs: unread });
  assert.match(load.text, /2 refused, NOT indexed, 692 skipped, 6841 files/);
  assert.equal(load.partial, false);
  assert.equal(d.observed.daily, 'complete');
  assert.equal(d.observed.receipt, 'ready');
  assert.equal(d.source.check_verified, true);
  assert.equal(d.row.docs_refused, 6884);
  assert.equal(d.row.docs_failed, 0);
  assert.equal(d.row.withheld_reasons.drive_file_credential_hold, 53);
  assert.equal(d.row.withheld_reasons.drive_file_low_quality, 52);
  assert.equal(d.row.owner_status.tier, 'ok', d.row.owner_status.sentence);
  assert.equal(d.owner.tier, 'ok', d.owner.sentence);
  assert.equal(h.receipts.at(-1).complete_sweep, false);
  assert.equal(d.row.current_state, 'checked');
  assert.equal(d.row.last_run_outcome, 'partial', 'current refresh never certifies complete history');
  assert.match(d.row.owner_status.sentence, /53 held by the credential safety check/);
  assert.equal(h.sent.includes('new65') || h.sent.includes('new66'), false);
});

for (const retries of [0, 2, 26]) test(`Drive exclusions and ${retries} real retries use separate counts`, async t => {
  const h = fixture({ replay: FAILED });
  const read = h.args.drive.toEnvelope;
  h.args.drive.listChangePage = async (_, token) => ({ terminal: true, nextToken: 'after',
    changes: token === 'before' ? Array.from({ length: retries + 1 }, (_, i) => ({ fileId: i ? 'retry' + i : 'fresh' })) : [] });
  let attempts = 0;
  h.args.drive.toEnvelope = async (get, file) => {
    if (file.id.startsWith('retry')) { attempts++; throw new Error('synthetic item failure'); }
    return read(get, file);
  };
  const d = await daily(t, h);
  assert.ok(attempts >= retries);
  assert.equal(h.sent.length, 1);
  assert.equal(d.observed.refused, REFUSED + FAILED);
  assert.equal(d.observed.failed, retries);
  assert.equal(d.observed.daily, retries ? 'failed' : 'complete');
  assert.equal(d.source.freshness_advanced, !retries);
  assert.equal(d.source.check_verified, !retries);
  assert.equal(d.row.owner_status.tier, retries ? 'needs_you' : 'ok', d.row.owner_status.sentence);
  if (retries) assert.match(d.row.owner_status.sentence, new RegExp(`The full check is not finished yet: ${retries} files could not be loaded in the last run\\.`));
});

for (const moving of [true, false]) test(`queued Drive restores with ${moving ? 'verified progress' : 'a stalled check'}`, async () => {
  const h = harness({ version: 1, sync_token: 'before', done: {} });
  h.state.drive_restore_pending = Object.fromEntries(Array.from({ length: 157 }, (_, i) =>
    ['drive:restore' + i, { id: 'restore' + i, reason: 'current_database_unconfirmed' }]));
  h.state.drive_retry_feed_pending = true;
  let pages = 0;
  h.args.drive.listChangePage = async () => {
    pages++;
    return { changes: moving ? [{ fileId: 'fresh' }] : [], terminal: !moving, nextToken: 'after' };
  };
  h.args.limits = { maxPages: 1 };
  const result = await h.run();
  assert.equal(pages, 1);
  assert.equal(result.recovery_pending, 157);
  assert.equal(h.sent.length, Number(moving));
  assert.equal(result.complete, false);
  assert.equal(describeLoadResult(result).partial, true);
  assert.equal(result.more_history, moving);
  assert.equal(h.receipts.at(-1).checkpoint_pending === true, moving);
  if (!moving) return;
  h.args.drive.listChangePage = async () => ({ changes: [], nextToken: 'end', terminal: true });
  const next = await h.run();
  assert.equal(next.feed_caught_up, true);
  assert.equal(next.recovery_pending, 147);
  assert.equal(next.complete, false);
  assert.equal(next.more_history, true, 'a batch of ten restores cannot close the remaining queue');
  h.args.deadlineAt = Infinity;
  const final = await h.run();
  assert.equal(final.recovery_pending, 0);
  assert.equal(final.complete, true, JSON.stringify(final));
  assert.equal(new Set(h.sent).size, 158);
});

test('a quality refusal stays listed without another automatic read of the same revision', async () => {
  const h = harness({ version: 1, sync_token: 'before', done: {} });
  h.args.drive.listChangePage = async (_, token) => ({ changes: [{ fileId: 'short' }],
    nextToken: token + '-next', terminal: true });
  let reads = 0;
  h.args.drive.toEnvelope = async () => { reads++; return { skip: { code: 'quality_refused', reason: 'Too little text' } }; };
  await h.run();
  const result = await h.run();
  assert.equal(result.skipped, 1);
  assert.equal(result.complete, true);
  assert.equal(reads, 1);
  assert.equal(result.unread_inputs.review, 1);
  assert.equal(h.state.drive_failures['drive:short'].code, 'quality_refused');
});

test('the same totals cannot clear unclassified reads or stale replacements', async () => {
  const h = measuredDrive();
  const { drive_failures: failures, done } = h.state;
  for (let i = 0; i < 3; i++) {
    const failure = failures['drive:binary_content' + i];
    failure.code = 'extraction_refused';
    failure.failure_class = 'parse';
  }
  failures['drive:partial0'] = { id: 'partial0', code: 'unread_input_held', version: 'v1', retryable: false };
  for (let i = 0; i < 6; i++) done['drive:download_limit' + i] = 'older';
  const result = await h.run();
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.created, 64);
  assert.equal(result.unread_inputs.count, 6841);
  assert.equal(Object.keys(failures).length, 6889);
  assert.equal(h.receipts.at(-1).docs_failed, 10);
  assert.equal(result.complete, false);
  assert.equal(describeLoadResult(result).partial, true);
  assert.equal(done['drive:download_limit0'], 'older');
});

// The six size holds also count as refused. Four paired KEEP reviews
// contribute to failures, but not to the ten unreadable replacements.
function retainedDrive(restores = 0) {
  const state = { version: 1, sync_token: 'before', done: {}, drive_failures: {}, drive_pending_removals: {},
    drive_restore_pending: Object.fromEntries(Array.from({ length: restores }, (_, i) =>
      ['drive:restore' + i, { id: 'restore' + i, reason: 'current_database_unconfirmed' }])) };
  for (const [code, count] of [['non_text_media', 7317], ['download_limit', 6], ['extraction_refused', 2],
    ['parse', 1], ['unread_input_held', 1], ['file_unavailable', 4]]) {
    for (let i = 0; i < count; i++) {
      const id = code + i, uid = 'drive:' + id;
      state.drive_failures[uid] = { id, code, retryable: false, version: 'replacement', observed_at: iso(NOW - DAY),
        ...(['extraction_refused', 'parse'].includes(code) ? { failure_class: 'parse' } : {}) };
      if (code === 'file_unavailable') state.drive_pending_removals[uid] =
        { id, reason: 'removed_or_access_lost', resolution: 'keep', stored_verified: true };
      else if (code !== 'non_text_media') state.done[uid] = 'older';
    }
  }
  assert.equal(Object.keys(state.drive_failures).length, 7331);
  const h = harness(state);
  h.args.dailyRecent = true;
  return h;
}

test('daily Drive admits a new file before proof and removal reads can spend the window', async t => {
  const h = retainedDrive(198);
  const { args, state } = h;
  const calls = [];
  let clock = NOW;
  args.now = () => clock;
  args.firstLoadInventory = () => new Set();
  args.drive.listFolderPage = () => assert.fail('history must wait for the next window');
  state.drive_accepted_parts = { 'drive:parse0': { revision: 'older', policy_fingerprint: POLICY, parts: [{ source_id: 'parse0' }] } };
  const read = args.readCurrentParts, page = args.drive.listChangePage;
  args.readCurrentParts = input => {
    if (input.proof) { calls.push('proof'); clock += 20_000; }
    return read(input);
  };
  args.readStoredFamilies = uids => { calls.push('decisions'); clock += 40_000; return new Set(uids); };
  args.drive.listChangePage = (...input) => { calls.push('feed'); return page(...input); };
  const d = await daily(t, h, 1);
  const run = state.drive_incremental_last_run;
  const { recent_pass, pages, scanned, failed, failures, retryable_failures, recovery_pending,
    progress_checked, drive_feed_checked, more_history, complete } = run;
  process.stderr.write('WINDOW ' + JSON.stringify({ calls, recent_pass, pages, scanned, failed, failures,
    retryable_failures, recovery_pending, progress_checked, drive_feed_checked, more_history, complete }) + '\n');
  assert.equal(recent_pass, true);
  assert.equal(recovery_pending, 198);
  assert.equal(failures, 14);
  assert.deepEqual(calls, ['feed', 'proof', 'decisions']);
  assert.deepEqual(h.sent, ['fresh']);
  assert.equal(state.sync_token, 'after');
  assert.equal(run.feed_caught_up, true);
  assert.equal(more_history, true);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  assert.equal(drive_feed_checked, false);
  assert.equal(complete, false);
  assert.equal(d.source.status, 'deferred');
  assert.equal(d.source.reason_code, 'drive_continuation_budget');
  assert.equal(d.source.freshness_advanced, false);
  assert.equal(d.observed.sweep_error, false);
  assert.notEqual(d.observed.freshness, 'broken');
});

test('a quiet first daily Drive page gives queued restores a continuation without claiming coverage', async () => {
  const h = retainedDrive(198);
  const pages = [];
  h.state.drive_retry_feed_pending = true;
  h.args.drive.listChangePage = (_, token) => {
    pages.push(token);
    return { changes: [], nextToken: token, terminal: true };
  };
  const recent = await h.run();
  assert.deepEqual(pages, ['before']);
  assert.equal(recent.recovery_pending, 198);
  assert.equal(recent.more_history, true);
  assert.equal(recent.drive_feed_checked, false);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  h.args.dailyRecent = false;
  const resumed = await h.run();
  assert.equal(resumed.recovery_pending, 188);
  assert.equal(h.sent.length, 10);
  assert.equal(resumed.complete, false);
});

test('a checked daily Drive feed keeps ten older copies visible without failing the source', async t => {
  const h = retainedDrive();
  const older = { ...h.state.done };
  const d = await daily(t, h);
  assert.deepEqual(h.sent, ['fresh']);
  assert.equal(h.state.drive_incremental_last_run.drive_feed_checked, true);
  assert.equal(h.state.drive_incremental_last_run.complete, false);
  assert.equal(d.observed.failed, 10);
  assert.equal(d.observed.refused, 7323);
  for (const uid of Object.keys(older)) {
    assert.equal(h.state.done[uid], 'older');
    assert.equal(h.state.drive_failures[uid].observed_at, iso(NOW - DAY));
  }
  assert.equal(d.source.status, 'partial');
  assert.equal(d.source.check_verified, true);
  assert.equal(d.observed.freshness, 'review');
  assert.equal(h.receipts.at(-1).failure_evidence.retained_old_count, 10);
  assert.deepEqual(h.receipts.at(-1).failure_evidence.reason_counts, { oversize: 6, parse: 3, unread_hold: 1, removal_kept: 4 });
  assert.equal(d.owner.tier, 'ok', d.owner.sentence);
  assert.equal(d.row.owner_status.tier, 'ok', d.row.owner_status.sentence);
  const sentence = 'Google Drive is up to date. 10 files could not be read (6 too large, 4 unreadable); older copies are kept.';
  assert.equal(d.owner.sentence, sentence);
  assert.equal(d.row.owner_status.sentence, sentence);
  process.stderr.write('FOUNDER ' + d.owner.sentence + '\n');
});

test('the daily feed can settle the last queued restore without scheduling it twice', async () => {
  const h = harness({ sync_token: 'before', drive_restore_pending: { 'drive:fresh': { id: 'fresh' } } });
  h.args.dailyRecent = true;
  const page = h.args.drive.listChangePage;
  const writesBeforeFeed = [];
  h.args.drive.listChangePage = (...args) => { writesBeforeFeed.push(h.sent.length); return page(...args); };
  const result = await h.run();
  assert.deepEqual(writesBeforeFeed, [0]);
  assert.deepEqual(h.sent, ['fresh']);
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.recovery_pending, 0);
  assert.equal(result.complete, true);
  assert.equal(result.more_history, false);
});

test('an invalid proof after a daily change preserves the page for recovery', async () => {
  const h = harness({ sync_token: 'before', done: { 'drive:old': 'v1' }, drive_accepted_parts: {
    'drive:old': { revision: 'v1', policy_fingerprint: POLICY, parts: [{ source_id: 'old' }] } } });
  h.args.dailyRecent = true;
  const read = h.args.readCurrentParts;
  let probes = 0;
  h.args.readCurrentParts = input => {
    if (input.proof) { probes++; return { database: {}, parts: [] }; }
    return read(input);
  };
  await assert.rejects(h.run, /progress proof is invalid/);
  assert.equal(probes, 1);
  assert.deepEqual(h.sent, ['fresh']);
  assert.equal(h.state.sync_token, 'before');
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
});

test('unconfirmed, new and retryable failures cannot borrow an old reader hold', async () => {
  for (const [retained, change] of [[false, {}], [true, { observed_at: iso(NOW) }],
    [true, { retryable: true }], [true, { code: 'ingest_write_failed' }]]) {
    const failure = { id: 'held', code: 'unread_input_held', observed_at: iso(NOW - DAY), retryable: false, ...change };
    const h = harness({ sync_token: 'before', done: retained ? { 'drive:held': 'old' } : {}, drive_failures: { 'drive:held': failure } });
    h.state.drive_retry_feed_pending = true;
    const run = await h.run();
    const receipt = h.receipts.at(-1);
    assert.equal(run.feed_caught_up, true);
    assert.equal(receipt.docs_failed, 1);
    assert.equal(receipt.failure_evidence.error_class, 'unknown');
    assert.equal(run.complete, false);
  }
});

test('one daily command gives 198 restores a turn after one quiet feed, then stops polling', async () => {
  const h = retainedDrive(198);
  h.args.deadlineAt = Infinity; // exercise the command's own bounded drain
  h.state.drive_retry_feed_pending = true;
  const remaining = [];
  h.args.drive.listChangePage = (_, token) => {
    remaining.push(Object.keys(h.state.drive_restore_pending).length);
    assert.ok(remaining.length <= 22, 'one feed turn, twenty restore batches and one final proof slice');
    return { changes: [], nextToken: token, terminal: true };
  };
  const result = await h.run();
  assert.equal(h.args.dailyRecent, true);
  assert.deepEqual(remaining.slice(0, 2), [198, 188]);
  assert.equal(result.recovery_pending, 0);
  assert.equal(result.drive_feed_checked, true);
  assert.equal(result.complete, false, 'the ten old holds still count');
  assert.equal(h.sent.length, 198);
  assert.equal(new Set(h.sent).size, 198);
});

test('daily scheduler hands a quiet first pass to a bounded restore window in the same run', async t => {
  const h = retainedDrive(198);
  const turns = [];
  const run = h.run;
  h.run = () => {
    turns.push(h.args.dailyRecent);
    assert.ok(turns.length <= 2);
    return run();
  };
  let clock = NOW;
  h.args.now = () => clock;
  h.args.write = line => { if (turns.length === 2 && line.startsWith("Drive window")) clock += 60_000; };
  h.args.drive.listChangePage = (_, token) => {
    return { changes: [], nextToken: token, terminal: true };
  };
  const d = await daily(t, h, 1);
  assert.deepEqual(turns, [true, false]);
  assert.equal(h.sent.length, 10);
  assert.equal(h.state.drive_incremental_last_run.recovery_pending, 188);
  assert.equal(d.source.status, 'deferred');
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
});

for (const [status, cls] of [[401, 'auth'], [503, 'network']]) {
  test('a failed Drive feed still fails the daily beside old retained holds, HTTP ' + status, async t => {
    const h = retainedDrive();
    let calls = 0;
    h.args.drive.listChangePage = () => {
      calls++;
      throw Object.assign(new Error('synthetic feed error'), { status, needsReauth: status === 401 });
    };
    const d = await daily(t, h);
    assert.equal(calls, 1);
    assert.equal(h.receipts.at(-1).failure_evidence.error_class, cls);
    assert.equal(h.receipts.at(-1).failure_evidence.retained_old_count, 10);
    assert.equal(d.source.status, 'failed');
    // The next daily run repairs a network fault by itself. A sign-in needs the owner.
    assert.equal(d.owner.tier, status === 401 ? 'needs_you' : 'catching_up');
    assert.match(d.owner.sentence, status === 401 ? /^Google Drive needs you to sign in again\./ : /^Google Drive: the last try did not finish\. What came in after .* may not be here yet\./);
    assert.doesNotMatch(d.owner.sentence, /up to date/i);
  });
}

test('invalid proof pins page one of two and the next command sends only the second item', async () => {
  const h = harness({ sync_token: 'before', done: { 'drive:old': 'v1' }, drive_accepted_parts: {
    'drive:old': { revision: 'v1', policy_fingerprint: POLICY, parts: [{ source_id: 'old' }] } } });
  h.args.dailyRecent = true;
  const pages = [];
  h.args.drive.listChangePage = (_, token) => {
    pages.push(token);
    const first = token === 'before';
    return { changes: [{ fileId: first ? 'first' : 'second' }], nextToken: first ? 'middle' : 'end', terminal: !first };
  };
  const read = h.args.readCurrentParts;
  let probes = 0;
  h.args.readCurrentParts = input => {
    if (input.proof) { probes++; return { database: {}, parts: [] }; }
    return read(input);
  };
  await assert.rejects(h.run, /progress proof is invalid/);
  assert.equal(probes, 1);
  assert.deepEqual(pages, ['before']);
  assert.deepEqual(h.sent, ['first']);
  assert.equal(h.state.sync_token, 'before');
  const page = h.state.drive_change_page;
  assert.deepEqual([page.token, page.offset, page.nextToken, page.terminal], ['before', 1, 'middle', false]);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  h.args.readCurrentParts = read;
  const result = await h.run();
  assert.equal(result.pages, 2);
  assert.equal(result.complete, true);
  assert.equal(h.state.sync_token, 'end');
  assert.equal(h.state.drive_change_page, undefined);
  assert.deepEqual(pages, ['before', 'middle']);
  assert.deepEqual(h.sent, ['first', 'second']);
});

test('one new retryable item cannot veto the next daily restore window', async t => {
  const h = retainedDrive(198);
  let clock = NOW, attempts = 0;
  h.args.now = () => clock;
  h.args.write = line => { if (line.startsWith('Drive window')) clock += 60_000; };
  const read = h.args.drive.toEnvelope;
  h.args.drive.toEnvelope = (get, file) => {
    if (file.id !== 'fresh') return read(get, file);
    attempts++;
    throw new Error('synthetic item failure');
  };
  const d = await daily(t, h, 1);
  assert.equal(attempts, 1);
  assert.equal(h.state.drive_failures['drive:fresh'].retryable, true);
  assert.equal(h.state.drive_incremental_last_run.recovery_pending, 198);
  assert.equal(h.state.drive_incremental_last_run.more_history, true);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  assert.equal(d.source.status, 'deferred');
  assert.equal(d.source.reason_code, 'drive_continuation_budget');
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  assert.equal(d.source.freshness_advanced, false);
});

test('a legacy Worker accepts the posted receipt while a current Worker also accepts unread_hold', async () => {
  const h = retainedDrive();
  await h.run();
  const receipt = h.receipts.at(-1);
  const evidence = receipt.failure_evidence;
  const metrics = { status: 'error', kind: 'drive', metricsVersion: 1,
    measuredDocsFailed: receipt.docs_failed, measuredDocsRefused: receipt.docs_refused };
  assert.equal(evidence.reason_counts.unread_hold, 1);
  assert.deepEqual(normalizeSourceFailureEvidence(evidence, metrics), evidence);
  // The old closed reason set rejects unread_hold before validating the totals.
  const oldWorker = detail => {
    for (const key of Object.keys(detail.reason_counts)) {
      if (!['parse', 'oversize', 'removal_kept'].includes(key)) throw new TypeError('unsupported legacy reason');
    }
    return normalizeSourceFailureEvidence(detail, metrics);
  };
  assert.throws(() => oldWorker(evidence), /unsupported legacy reason/);
  const requests = [];
  await postSourceReceipt('https://fixture.invalid', 'synthetic', receipt, async (_, init) => {
    const posted = JSON.parse(init.body);
    requests.push(posted);
    return Response.json(posted);
  });
  assert.equal(requests.length, 1);
  const wire = oldWorker(requests[0].failure_evidence);
  assert.deepEqual(wire, { ...evidence, reason_counts: { oversize: 6, parse: 4, removal_kept: 4 } });
  assert.equal(evidence.reason_counts.unread_hold, 1);
});

test('day two repeated size holds and fewer older copies than kept removals use independent counts', () => {
  const describe = (reason_counts, retained_old_count, failed_documents, repeated) =>
    ownerSourceStatus({ kind: 'drive', state: 'review', checked_at: iso(NOW), failed_documents,
      documents: 100, documents_with_searchable_text: 90, docs_withheld: repeated,
      withheld_reasons: repeated ? { drive_file_too_large: repeated } : null,
      last_failure: { version: 2, operation_class: 'drive_changes_check', error_class: 'file_attention',
        retry_state: 'owner_action', feed_caught_up: true, reason_counts, retained_old_count } }, { now: NOW });
  const repeated = describe({ oversize: 6, parse: 3, unread_hold: 1, removal_kept: 4 }, 10, 10, 6);
  assert.equal(repeated.tier, 'ok');
  assert.equal(repeated.sentence, 'Google Drive is up to date. 10 files could not be read (6 too large, 4 unreadable); older copies are kept.');
  const sizes = describe({ oversize: 6 }, 6, 6, 6);
  assert.equal(sizes.tier, 'ok');
  assert.equal(sizes.sentence, 'Google Drive is up to date. 6 files could not be read (6 too large); older copies are kept.');
  const mixed = describe({ parse: 2, unread_hold: 1, removal_kept: 4 }, 3, 3, 0);
  assert.equal(mixed.tier, 'ok');
  assert.equal(mixed.sentence, 'Google Drive is up to date. 3 files could not be read (3 unreadable); older copies are kept.');
});

test('a saved partial page gets a recovery turn even before the first page completes', async () => {
  const h = retainedDrive(198);
  h.args.limits = { maxFiles: 1 };
  h.args.drive.listChangePage = () => ({ changes: [{ fileId: 'fresh' }, { fileId: 'later' }], nextToken: 'after', terminal: true });
  const result = await h.run();
  assert.deepEqual(h.sent, ['fresh']);
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.equal(result.pages, 0);
  assert.equal(result.recovery_pending, 198);
  assert.equal(result.more_history, true);
  assert.equal(result.drive_feed_checked, false);
});

test('a fresh retryable item does not stop successful restores in later windows', async () => {
  const h = retainedDrive(21);
  h.args.deadlineAt = Infinity;
  const read = h.args.drive.toEnvelope;
  let attempts = 0, pages = 0;
  h.args.drive.toEnvelope = (get, file) => {
    if (file.id !== 'fresh') return read(get, file);
    attempts++;
    throw new Error('synthetic retryable item');
  };
  const page = h.args.drive.listChangePage;
  h.args.drive.listChangePage = (...args) => { assert.ok(++pages <= 4); return page(...args); };
  const result = await h.run();
  assert.ok(attempts >= 1);
  assert.equal(result.recovery_pending, 0);
  assert.equal(result.retryable_failures, 1);
  assert.equal(result.complete, false);
  assert.equal(h.sent.length, 21);
  assert.equal(h.receipts.at(-1).docs_failed, 11);
});

test('an expired first window with a saved page and queued restores cannot certify a check', async () => {
  const h = retainedDrive(198);
  let clock = NOW, calls = 0;
  h.args.now = () => clock;
  h.args.drive.listChangePage = () => {
    calls++;
    clock += 60_000;
    return { changes: [{ fileId: 'later' }], nextToken: 'after', terminal: true };
  };
  const result = await h.run();
  assert.equal(calls, 1);
  assert.equal(h.state.drive_change_page.offset, 0);
  assert.equal(h.state.sync_token, 'before');
  assert.equal(result.more_history, true);
  assert.equal(result.drive_feed_checked, false);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
});

test('a timed out photo beside 26 skipped media files stays listed on a good daily check', async t => {
  const state = { version:1, sync_token:'before', skipped:{}, done:{}, drive_failures:{} };
  for (let i=0;i<26;i++) {
    const id='media-'+i;
    state.drive_failures['drive:'+id]={id,name:id+'.mp4',version:'version-'+id,code:'non_text_media',
      retryable:false,observed_at:iso(NOW-DAY)};
  }
  state.drive_failures['drive:photo']={ id:'photo',name:'sample.png',code:'file_failed',version:'version-photo',
    retryable:true,photo_scan_timeout:true,observed_at:iso(NOW-DAY),scan_days:[2,1].map(n=>iso(NOW-n*DAY).slice(0,10)) };
  const h=harness(state);
  const read=h.args.drive.toEnvelope;
  let calls=0;
  h.args.drive.toEnvelope=(get,file)=>{
    if (file.id!=='photo') return read(get,file);
    calls++;
    throw Object.assign(new Error('synthetic scan timeout'),{photo_scan_timeout:true,code:'NETWORK_UNREACHABLE'});
  };
  const d=await daily(t,h);
  assert.equal(calls,1);
  assert.deepEqual(h.sent,['fresh']);
  assert.equal(d.observed.receipt,'ready');
  assert.equal(d.source.check_verified,true);
  assert.equal(d.row.docs_refused,27);
  assert.equal(d.row.docs_failed,0);
  assert.equal(d.row.owner_status.tier,'ok',d.row.owner_status.sentence);
  assert.equal(d.observed.daily,'complete');
  assert.equal(d.owner.tier,'ok');
  assert.match(d.row.owner_status.sentence,/1 photo scan ran out of time/);
  assert.equal(h.receipts.at(-1).complete_sweep,false);
});

test('a saved exhausted read stays visible with its older copy on a verified daily check', async t => {
  const key='drive:earlier';
  const state={version:1,sync_token:'before',done:{[key]:'old'},drive_failures:{[key]:{
    id:'earlier',name:'sample.pdf',code:'unread_input_held',retryable:false,
    version:'replacement',observed_at:iso(NOW-DAY)}}};
  for(let day=3;day>0;day--) recordUnreadInput(state,key,unreadRevision('replacement'),
    {skip:{code:'extraction_failed'}},NOW-day*DAY);
  const h=harness(state);
  const d=await daily(t,h);
  assert.deepEqual(h.sent,['fresh']);
  assert.equal(d.observed.daily,'complete');
  assert.equal(d.observed.receipt,'ready');
  assert.equal(d.source.check_verified,true);
  assert.equal(d.row.docs_failed,0);
  assert.equal(d.row.withheld_reasons.drive_file_unread,1);
  assert.equal(d.owner.tier,'ok');
  assert.equal(h.state.done[key],'old');
  assert.equal(unreadInputSummary(h.state).review,1);
  assert.equal(h.receipts.at(-1).complete_sweep,false);
});
