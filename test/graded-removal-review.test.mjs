import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLoad } from '../brain.mjs';
import { driveIncrementalCommand, runDriveIncremental, renderDriveIncrementalStatus } from '../operations/drive-incremental.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { settleWaitingRemovals, removalObservation } from '../operations/removal-review-policy.mjs';
import { driveFailureDetail, driveFileAttentionPresentation, normalizeSourceFailureEvidence } from '../worker/src/lib/source-receipt.js';
import { inventoryOwnerSourceStatus } from '../worker/src/lib/owner-source-status.js';
import { freshnessReport, sourceInventory } from '../worker/src/lib/store-d1.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAY = 86400_000;
const iso = ms => new Date(ms).toISOString();
globalThis.fetch = async () => { throw new Error('network forbidden'); };

function fixture({ age = 0, poison = false, failure = null, repeatRemoval = true } = {}) {
  let clock = NOW;
  const state = { version: 1, sync_token: 'before', done: { 'drive:held': 'accepted-old' },
    drive_pending_removals: { 'drive:held': { id: 'held', reason: 'removed_or_access_lost', observed_at: iso(NOW - age) } } };
  const calls = [], saved = [], receipts = [], sent = [];
  const files = [...(poison ? ['poison'] : []), 'first', 'second'];
  const args = { state, sourceName: 'drive', policy: { rootFolderIds: ['approved'] }, policyFingerprint: 'synthetic-policy',
    save: () => saved.push(structuredClone(state)), now: () => clock, deadlineAt: NOW + 60_000,
    flags: {}, display: String, write() {}, getToken: async () => 'synthetic',
    scannerOn: true, scannerFingerprint: 'synthetic-scanner', sanitize: value => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; },
    readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    drive: { FOLDER_MIME: 'folder',
      listChangePage: async () => {
        calls.push('page');
        if (failure) throw Object.assign(new Error('synthetic feed stop'), failure);
        return { changes: files.map(id => ({ fileId: id })).concat(repeatRemoval ? [{ fileId: 'held', removed: true }] : []),
          nextToken: state.sync_token === 'before' ? 'after' : `${state.sync_token}-next`, terminal: true };
      },
      getFileMetadata: async (_get, id) => { calls.push(`metadata:${id}`); return { id, name: id, mimeType: id === 'approved' ? 'folder' : 'text/plain', parents: ['approved'] }; },
      changeScope: async () => ({ inScope: true, rootIds: ['approved'], folders: [] }),
      folderPathFor: () => '', exclusionReason: () => null, driveVersion: file => `version-${file.id}`,
      isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => {
        calls.push(`extract:${file.id}`);
        if (file.id === 'poison') throw new Error('synthetic unreadable item');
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
  return { state, saved, receipts, sent, calls, args, advance: ms => { clock += ms; args.deadlineAt = clock + 60_000; },
    run: () => driveIncrementalCommand(args) };
}

test('probe: a seven-day removal resolves KEEP through the real command while useful files land', async () => {
  const h = fixture({ age: 7 * DAY, poison: true });
  const result = await h.run();
  assert.equal(h.calls.filter(call => call === 'extract:poison').length, 1, 'poison decision reached');
  assert.deepEqual(h.sent, ['first', 'second'], 'later independent writes reached the ordinary writer');
  assert.equal(h.state.sync_token, 'after');
  assert.equal(h.state.done['drive:held'], 'accepted-old');
  assert.equal(result.complete, false, 'unreadable and retained copies cannot certify coverage');
  assert.equal(result.drive_feed_checked, true);
  assert.equal(h.receipts.at(-1).failure_evidence.error_class, 'file_attention');
  assert.equal(h.receipts.at(-1).failure_evidence.reason_counts.item_retry, 1);
  assert.equal(result.pending_removals, 0);
  assert.equal(result.retained_removals, 1);
  assert.equal(h.saved.at(-1).drive_pending_removals['drive:held'].resolution, 'keep');
  assert.match(renderDriveIncrementalStatus(h.state), /kept.*7 days/i);
});

for (const mode of ['waiting', 'kept', 'poison'])
test(`probe: ${mode} removal work is partial through load, daily and durable source inventory`, async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  // The inventory API snapshots new Date(), not only Date.now(). Keep both
  // sides of the daily/source comparison on this receipt's fixed clock.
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
  const inventory = async () => {
    const rows = (await post('/api/admin/brain/sources', {})).sources;
    const row = rows.find(row => row.name === 'drive');
    return { drive: { ...row, ...row.receipt, state: row.freshness.state } };
  };
  const h = fixture({ age: mode === 'kept' ? 7 * DAY : 0, poison: mode === 'poison' });
  h.args.receipt = async receipt => {
    h.receipts.push(receipt);
    await post('/api/admin/brain/source-receipt', { ...receipt, run_id: 'current' });
  };
  let runs = 0;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'graded-load-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ brain: { domain: 'owner.invalid' },
    corpora: { google_drive: { enabled: true, root_folder_ids: ['approved'] } } }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const daily = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'v1-graded' }, max_runtime_minutes: 45,
      sources: [{ key: 'google_drive', run_key: 'google_drive', source_names: ['drive'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => {
      runs++;
      return cmdLoad(manifestPath, { flags: { only: 'google_drive' }, lifecycleLockHeld: true,
        allowPartialRefresh: true, log() {}, probes: { google_drive: async () => ({ connected: true }) },
        commands: { ingestRemote: () => h.run() } });
    },
    readFreshness: inventory, now: () => new Date(NOW),
  });
  assert.equal(runs, 1, 'actual source decision reached');
  assert.deepEqual(h.sent, ['first', 'second']);
  assert.equal(h.state.done['drive:held'], 'accepted-old');
  if (mode === 'poison') {
    assert.equal(h.calls.filter(call => call === 'extract:poison').length, 1);
    assert.equal(h.receipts.at(-1).failure_evidence.reason_counts.item_retry, 1);
    assert.equal(daily.status, 'partial', 'a failed read beside checked files never fails the whole daily run');
    assert.match(daily.sources[0].reason, /retry/);
  } else assert.equal(daily.status, 'partial');
  assert.equal(daily.sources[0].status, 'partial');
  assert.equal(daily.sources[0].freshness_advanced, true);
  assert.equal(daily.sources[0].check_verified, true);
  assert.match(daily.sources[0].reason, /retained|removal|kept/i);
  const row = (await inventory()).drive;
  assert.equal(row.receipt.last_check_at, iso(NOW));
  assert.equal(row.freshness.coverage.live_updates.state, 'current');
  assert.equal(row.freshness.coverage.history.state, 'needs_attention');
  assert.equal(row.receipt.latest_run.walk_complete, false);
  assert.equal(row.receipt.complete_history_through, prior, 'the partial check cannot advance the previous full sweep');
  const freshness = (await freshnessReport(product.env, { now: NOW })).sources.find(source => source.name === 'drive');
  assert.equal(freshness.state, 'review');
  assert.equal(freshness.coverage.live_updates.state, 'current');
  assert.equal(freshness.coverage.history.state, 'needs_attention');
  if (mode === 'kept') {
    assert.match(row.freshness.reason, /KEEP after 7 days; nothing deleted/);
    assert.equal(h.state.drive_pending_removals['drive:held'].resolution, 'keep');
  }
});

for (const kept of [false, true])
test(`a paired unavailable file ${kept ? 'completes after KEEP' : 'is told without asking for anything'} on the owner row`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const db = await createProductFixture();
  t.after(() => db.close());
  const post = async (route, body) => {
    const response = await db.post('/api/admin/brain/' + route, body, { 'X-Admin-Key': db.env.ADMIN_KEY });
    assert.equal(response.status, 200, route);
  };
  await post('source-expectation', { source: 'drive', kind: 'drive', expected_refresh_seconds: 86400 });
  await post('ingest', { source_type: 'drive', source_id: 'held', title: 'Synthetic record',
    content: 'Readable synthetic text retained from before the removal review.' });
  const h = fixture({ age: kept ? 7 * DAY : 0, repeatRemoval: false });
  const failure = { id: 'held', code: 'file_unavailable', retryable: false };
  h.state.drive_failures = { 'drive:held': failure };
  h.args.receipt = async receipt => { h.receipts.push(receipt); await post('source-receipt', { ...receipt, run_id: 'current' }); };
  const result = await h.run();
  const receipt = h.receipts.at(-1);
  const row = (await sourceInventory(db.env, { now: NOW })).rows.find(row => row.name === 'drive');
  const owner = inventoryOwnerSourceStatus(row, { now: NOW });
  t.diagnostic(`${owner.label}: ${owner.sentence}`);
  assert.deepEqual(h.sent, ['first', 'second']);
  assert.equal(result.feed_caught_up, true);
  assert.deepEqual(h.state.drive_failures['drive:held'], failure);
  assert.equal(result.retained_removals, Number(kept));
  assert.equal(result.pending_removals, Number(!kept));
  assert.equal(receipt.docs_failed, 0);
  assert.equal(receipt.complete_sweep, false);
  assert.equal(row.storage.readable_documents, 1);
  assert.equal(result.complete, kept);
  assert.equal(receipt.walk_complete, kept);
  assert.equal(owner.label, 'OK');
  if (!kept) {
    // The copy stays whatever the owner does, so nobody is asked to review it.
    assert.equal(owner.sentence, 'Google Drive is up to date. 1 file was deleted in Google Drive, or is no longer shared with you or chosen for your Brain. Your Brain keeps its copy. You do not have to do anything.');
    assert.doesNotMatch(owner.sentence, /removal review|set aside/i);
    assert.doesNotMatch(owner.sentence, /ask your installer to check the refresh/i);
    assert.doesNotMatch(owner.sentence, /Newer records may be missing. Say|The last update did not finish/i);
  }
});

test('waiting clock survives repeated misses and two serialized restarts, with an exact seven-day boundary', async () => {
  const h = fixture({ age: 6 * DAY });
  await h.run();
  assert.equal(h.state.drive_pending_removals['drive:held'].first_observed_at, iso(NOW - 6 * DAY));
  for (const elapsed of [DAY - 1, 1]) {
    Object.assign(h.state, JSON.parse(JSON.stringify(h.saved.at(-1))));
    h.advance(elapsed);
    const result = await h.run();
    assert.equal(result.retained_removals, Number(elapsed === 1));
    assert.equal(result.pending_removals, Number(elapsed !== 1));
    assert.equal(h.state.done['drive:held'], 'accepted-old');
  }
  const resolvedAt = h.state.drive_pending_removals['drive:held'].resolved_at;
  h.advance(DAY);
  await h.run();
  assert.equal(h.state.drive_pending_removals['drive:held'].resolved_at, resolvedAt, 'KEEP is not reopened by another removal signal');
  assert.equal(h.calls.filter(call => call === 'page').length, 4, 'all real feed decisions were reached');
});

for (const observed of [undefined, 'invalid', iso(NOW + DAY)])
test(`unknown or future observation receives no elapsed-time credit: ${String(observed)}`, () => {
  const decisions = { 'drive:held': { id: 'held', reason: 'trashed', observed_at: observed } };
  let saves = 0;
  settleWaitingRemovals({ decisions, sourceName: 'drive', now: NOW, save: () => { saves++; } });
  assert.equal(saves, 1, 'the durable initialization decision was reached');
  assert.equal(decisions['drive:held'].first_observed_at, iso(NOW));
  assert.equal(decisions['drive:held'].resolution, undefined);
});

test('family, folder, unknown and foreign decisions are retained without automatic settlement', () => {
  const decisions = Object.fromEntries(['replacement_family_needs_review', 'folder_change_needs_descendant_review', 'unknown']
    .map((reason, i) => [`drive:item-${i}`, { id: `item-${i}`, reason, observed_at: iso(NOW - 8 * DAY) }]));
  decisions['foreign:held'] = { id: 'held', reason: 'trashed', observed_at: iso(NOW - 8 * DAY) };
  const before = structuredClone(decisions);
  let saves = 0;
  settleWaitingRemovals({ decisions, sourceName: 'drive', now: NOW, save: () => { saves++; } });
  assert.equal(Object.keys(decisions).length, 4, 'four nonempty decisions inspected');
  assert.deepEqual(decisions, before);
  assert.equal(saves, 0);
});

test('failed KEEP persistence restores the pending decision and retry is idempotent', () => {
  const decisions = { 'drive:held': { id: 'held', reason: 'trashed', observed_at: iso(NOW - 8 * DAY) } };
  const before = structuredClone(decisions);
  let saves = 0;
  assert.throws(() => settleWaitingRemovals({ decisions, sourceName: 'drive', now: NOW,
    save: () => { saves++; throw new Error('synthetic checkpoint stop'); } }), /checkpoint stop/);
  assert.equal(saves, 1, 'durable settlement boundary reached');
  assert.deepEqual(decisions, before);
  settleWaitingRemovals({ decisions, sourceName: 'drive', now: NOW, save: () => { saves++; } });
  settleWaitingRemovals({ decisions, sourceName: 'drive', now: NOW, save: () => { saves++; } });
  assert.equal(saves, 2);
  assert.equal(decisions['drive:held'].resolution, 'keep');
});

for (const failure of [{ status: 401 }, { status: 429 }, { code: 'NETWORK_UNREACHABLE' }])
test(`shared provider failure stays a stop with held copies: ${JSON.stringify(failure)}`, async () => {
  const h = fixture({ age: 8 * DAY, failure });
  await assert.rejects(h.run(), /synthetic feed stop/);
  assert.equal(h.calls.filter(call => call === 'page').length, 1, 'provider boundary reached');
  assert.equal(h.state.sync_token, 'before');
  assert.equal(h.state.done['drive:held'], 'accepted-old');
  assert.equal(h.sent.length, 0);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  assert.notEqual(h.receipts.at(-1).failure_evidence.error_class, 'file_attention');
});

test('a KEEP cannot approve coverage or hide a failed writer, unknown review or invalid evidence', () => {
  const h = fixture({ age: 8 * DAY });
  const detail = driveFailureDetail(h.state, { feedCaughtUp: true });
  assert.equal(detail.error_class, 'file_attention', 'closed removal evidence reached');
  assert.throws(() => normalizeSourceFailureEvidence(detail, { kind: 'drive', status: 'error', metricsVersion: 1,
    measuredDocsFailed: 1, measuredDocsRefused: 0 }), /unmeasured/);
  assert.equal(driveFailureDetail({ ...h.state, drive_pending_removals: { 'drive:held': { id: 'held', reason: 'unknown' } } },
    { feedCaughtUp: true }).error_class, 'unknown');
  assert.equal(driveFileAttentionPresentation({ ...detail, feed_caught_up: false }, {
    error: 'INGEST_FAILED', lane: 'incremental', started_at: iso(NOW), finished_at: iso(NOW) }, NOW), null);
  assert.equal(removalObservation({ id: 'held', reason: 'trashed', resolution: 'keep' },
    { id: 'held ', reason: 'trashed', observed_at: iso(NOW) }).resolution, undefined, 'identifiers stay exact');
});
