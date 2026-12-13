import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdIngestRemote, cmdLoad, credentialScannerFingerprint, drivePolicyFingerprint } from '../brain.mjs';
import { batchStream, splitOversized, prefetch } from '../ingest/run.mjs';
import * as drive from '../connectors/google-drive.mjs';
import { requestDriveRepair } from '../operations/drive-repair.mjs';
import { driveIncrementalStatus } from '../operations/drive-incremental.mjs';

const stamp = '2026-11-30T12:00:00.000Z';
const priorPosition = '2026-11-28T06:24:47.613Z';
const content = 'The owner reviewed this synthetic record and approved the next review. This document records the decision and its supporting evidence.';
const file = (id, parents = ['reviewed']) => ({ id, name: `${id}.txt`, mimeType: 'text/plain',
  parents, size: String(content.length), modifiedTime: stamp });

// Uses the injected connector, writer and fixture-key pattern from
// drive-incremental-1114 and drive-owner-path-1130. All provider reads still
// traverse the real Drive connector; only transport and elapsed time are fake.
function fixture(t, { repairReadMs = 0 } = {}) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  let clock = Date.parse(stamp);
  const calls = [], sent = [], receipts = [], windows = [], saves = [];
  const decisions = Object.fromEntries(Array.from({ length: 1635 }, (_, i) => {
    const id = `held-decision-${i}`;
    return [`drive:${id}`, { id, reason: 'removed_or_access_lost', observed_at: priorPosition }];
  }));
  const failures = Object.fromEntries([
    ...Array.from({ length: 5838 }, (_, i) => [`drive:set-aside-${i}`, {
      id: `set-aside-${i}`, code: 'non_text_media', retryable: false, reason: 'Synthetic media has no readable text',
    }]),
    ...Array.from({ length: 12 }, (_, i) => [`drive:failure-${i}`, {
      id: `failure-${i}`, code: 'file_failed', retryable: false, reason: 'Synthetic unresolved extraction failure',
    }]),
  ]);
  const state = { version: 1, sync_token: 'saved-page', skipped: {},
    credential_scanner_fingerprint: credentialScannerFingerprint(true),
    drive_change_token_at: '2026-11-28T00:06:13.504Z', drive_change_feed_position: priorPosition,
    drive_pending_removals: structuredClone(decisions), drive_failures: structuredClone(failures),
    done: { ...Object.fromEntries(Object.keys(decisions).map(uid => [uid, 'accepted-prior'])),
      'drive:updated': 'accepted-prior', 'drive:removed': 'accepted-prior' } };
  // The displayed repair counters cover the later folder walk, not this
  // stored-family pass. A large held pass can therefore print zero counters.
  requestDriveRepair(state, drivePolicyFingerprint({ rootFolderIds: ['reviewed'] }, true, false));
  const held = Array.from({ length: 5000 }, (_, i) => `drive:repair-${String(i).padStart(5, '0')}`);
  const byId = new Map([
    { id: 'reviewed', name: 'Reviewed', mimeType: drive.FOLDER_MIME, parents: [] },
    { id: 'outside', name: 'Outside', mimeType: drive.FOLDER_MIME, parents: [] },
    file('added'), file('updated'), ...held.map(uid => file(uid.slice(6), ['outside'])),
  ].map(entry => [entry.id, entry]));
  const transport = { attempts: 1, fetchImpl: async input => {
    const url = new URL(input), id = decodeURIComponent(url.pathname.split('/').at(-1));
    calls.push({ id, page: url.searchParams.get('pageToken') });
    if (id === 'changes') return Response.json(url.searchParams.get('pageToken') === 'saved-page'
      ? { changes: ['added', 'updated'].map(id => ({ fileId: id, file: byId.get(id), time: stamp }))
        .concat({ fileId: 'removed', removed: true, time: stamp }), newStartPageToken: 'current-page' }
      : { changes: [], newStartPageToken: 'current-page' });
    if (id === 'files') return Response.json({ files: [] });
    if (url.searchParams.get('alt') === 'media') return new Response(content);
    if (id.startsWith('repair-')) clock += repairReadMs;
    assert.ok(byId.has(id), 'unexpected synthetic metadata lookup');
    return Response.json(byId.get(id));
  } };
  const connector = { ...drive,
    getFileMetadata: (get, id, options) => drive.getFileMetadata(get, id, { ...transport, ...options }),
    listChangePage: (get, token, options) => drive.listChangePage(get, token, { ...transport, ...options }),
    listFolderPage: (get, options) => drive.listFolderPage(get, { ...options, opts: transport }),
    changeScope: (get, entry, options) => drive.changeScope(get, entry, { ...options, opts: transport }),
    toEnvelope: (get, entry, options) => drive.toEnvelope(get, entry, options, transport),
  };
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-feed-fairness-')));
  const manifestPath = join(root, 'manifest.json'), keyPath = join(root, '.brain-admin-key');
  const launchctl = join(root, 'launchctl-fixture');
  writeFileSync(launchctl, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
  const manifest = { brain: { domain: 'owner.invalid' }, corpora: {
    google_drive: { enabled: true, root_folder_ids: ['reviewed'] } },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const options = {
    drive: connector, driveNow: () => clock, launchctl,
    getAccessToken: async () => randomBytes(16).toString('hex'),
    resolveBaseUrl: async () => 'https://owner.invalid', resolveAdminKey: () => readFileSync(keyPath, 'utf8'),
    verifyDriveIncrementalWorker: async () => {},
    withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ batchStream, splitOversized, prefetch, loadState: () => state,
      saveState: () => saves.push({ turn: state.drive_repair_feed_turn,
        offset: state.drive_repair?.held_page?.offset, token: state.sync_token }) }),
    listStoredSourceFamilies: async ({ uids, singlePage, pageCursor = '' }) => {
      if (!singlePage) return new Set(uids);
      const page = held.filter(uid => uid > pageCursor).slice(0, 1000);
      return { families: new Set(page), nextCursor: page.at(-1) === held.at(-1) ? null : page.at(-1) };
    },
    listOwnerRemovedFamilies: async () => new Set(), readDriveFamily: async () => true,
    readCurrentIngestParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts,
      database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 } }),
    sendBatches: async ({ groups, onResult }) => {
      const result = { created: 0, updated: 0, unchanged: 0, failed: 0, refused: 0 };
      for (const item of groups.flat()) {
        const status = item.envelope.source_id === 'updated' ? 'updated' : 'created';
        sent.push(item.envelope.source_id); result[status]++; onResult?.(item, { status });
      }
      return result;
    },
    postSourceReceipt: async (_base, _key, receipt) => receipts.push(receipt),
    applyDriveRemovals: () => assert.fail('automatic removal forbidden'),
    reconcileDocumentFamilies: () => assert.fail('automatic family removal forbidden'),
    readAnswerSelfcheck: () => assert.fail('incomplete coverage cannot start answer selfcheck'),
    write: line => { if (line.startsWith('Drive window ')) windows.push(line); },
  };
  return { state, decisions, failures, calls, sent, receipts, windows, saves, options, manifest, manifestPath,
    now: () => clock, run: () => cmdIngestRemote(manifest, manifestPath, { from: 'drive' }, options) };
}

function assertSafety(h, result) {
  for (const [uid, decision] of Object.entries(h.decisions)) assert.deepEqual(h.state.drive_pending_removals[uid], decision);
  for (const [uid, failure] of Object.entries(h.failures)) assert.deepEqual(h.state.drive_failures[uid], failure);
  assert.equal(h.state.done['drive:removed'], 'accepted-prior');
  if (result.feed_caught_up) assert.equal(h.state.drive_pending_removals['drive:removed'].reason, 'removed_or_access_lost');
  assert.equal(result.complete, false, 'fresh additions cannot certify unresolved coverage');
  assert.equal(result.failures, 12);
  assert.equal(result.set_aside, 5838);
  // DRIVEFAIL-1212: unreadable files no longer stop the bounded check. While
  // work remains the receipt is an uncertified checkpoint; the saved failures
  // above stay in local state and are published by the terminal check.
  const last = h.receipts.at(-1);
  if (result.more_history) {
    assert.equal(last.status, 'ready');
    assert.equal(last.checkpoint_pending, true);
    assert.equal(last.provider_check_complete, false);
    assert.equal(last.walk_complete, false);
  } else {
    assert.equal(last.status, 'error');
    assert.equal(last.docs_failed, 12);
  }
}

test('green control: fast held-family repair admits additions and updates beside the same unresolved state', async t => {
  const h = fixture(t);
  h.options.ingestDeadlineAt = h.now() + 60_000;
  const result = await h.run();
  assert.ok(h.calls.some(call => call.id.startsWith('repair-')), 'the repair decision point was reached');
  assert.deepEqual(h.sent, ['added', 'updated']);
  assert.equal(result.pages, 1);
  assert.equal(h.state.sync_token, 'current-page');
  assert.equal(h.state.drive_change_feed_position, stamp);
  assertSafety(h, result);
});

test('slow held-family repair yields to new changes before thirty manual windows expire', async t => {
  const h = fixture(t, { repairReadMs: 1500 });
  const result = await h.run();
  const observation = { windows: h.windows.length, pages: result.pages,
    feedChanges: h.sent.length, heldReads: h.calls.filter(call => call.id.startsWith('repair-')).length,
    repairScanned: h.state.drive_repair.scanned, positionAdvanced: h.state.drive_change_feed_position !== priorPosition };
  t.diagnostic(JSON.stringify(observation));
  assert.ok(observation.heldReads >= 1000, 'the real held-family repair exhausted many windows');
  assert.equal(observation.repairScanned, 0, 'held-family work does not increment folder-walk counters');
  if (result.pages === 0) assert.equal(h.windows.length, 30, 'the unfixed scheduler reproduces thirty zero-page windows');
  assert.ok(result.pages > 0, `new feed was starved: ${JSON.stringify(observation)}`);
  assert.deepEqual(h.sent, ['added', 'updated']);
  assert.equal(h.state.sync_token, 'current-page');
  assert.equal(h.state.drive_change_feed_position, stamp);
  assert.ok(Date.parse(h.state.drive_change_token_at) >= Date.parse(stamp));
  assert.ok(h.state.drive_repair.held_page.offset > 0, 'the repair checkpoint also advances');
  assert.ok(h.saves.some(save => save.turn === true), 'the feed turn is durable before slow repair reads');
  assertSafety(h, result);
});

test('load keeps unresolved Drive coverage partial while its next window reads current changes', async t => {
  const h = fixture(t, { repairReadMs: 60_000 });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  for (let turn = 0; turn < 2; turn++) {
    let sourceResult;
    const loaded = await cmdLoad(h.manifestPath, { flags: { only: 'google_drive' },
      lifecycleLockHeld: true, allowPartialRefresh: true, ingestDeadlineAt: h.now() + 60_000, log() {},
      probes: { google_drive: async () => ({ connected: true }) },
      commands: { ingestRemote: async (manifest, path, flags, options) => {
        sourceResult = await cmdIngestRemote(manifest, path, flags, { ...options, ...h.options });
        return sourceResult;
      } } });
    assert.equal(loaded.partial, 1, 'unresolved coverage is never a successful sweep');
    assert.equal(loaded.more_history, true, 'the caller continues from the saved checkpoint');
    assert.equal(loaded.entries.find(entry => entry.key === 'google_drive').refreshSucceeded, false);
    assertSafety(h, sourceResult);
  }
  assert.ok(h.calls.some(call => call.id.startsWith('repair-')), 'slow repair was actually reached');
  assert.deepEqual(h.sent, ['added', 'updated']);
  assert.equal(h.state.sync_token, 'current-page');
  assert.equal(driveIncrementalStatus(h.state).failures.length, 12);
  assert.equal(driveIncrementalStatus(h.state).set_aside_items.length, 5838);
});
