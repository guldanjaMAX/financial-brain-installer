import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad, dailyFreshnessRows, describeLoadResult } from '../brain.mjs';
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

async function daily(t, h) {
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
    plan: { ready: true, enabled: true, identity: { id: 'v1-drivefail' }, max_runtime_minutes: 45,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    writeFailureLog: record => failures.push(record),
    runSource: async () => {
      run++;
      return cmdLoad(manifestPath, { flags: { only: 'google_drive' }, lifecycleLockHeld: true,
        allowPartialRefresh: true, log() {}, probes: { google_drive: async () => ({ connected: true }) },
        commands: { ingestRemote: () => h.run() } });
    },
    readFreshness: inventory, now: () => new Date(NOW),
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
  assert.equal(d.observed.daily, retries ? 'partial' : 'complete');
  assert.equal(d.row.owner_status.tier, retries > 25 ? 'needs_you' : 'ok', d.row.owner_status.sentence);
  if (retries) assert.match(d.row.owner_status.sentence, /waiting to be tried again/);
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
