import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

// Preserve the supplied offline guard for standalone and ordered-chain runs.
import child from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';

const denied = kind => () => { throw new Error(`Offline audit blocked ${kind}`); };
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) child[key] = denied('child process');
net.connect = net.createConnection = denied('network');
net.Socket.prototype.connect = denied('socket');
tls.connect = denied('TLS');
http.request = http.get = https.request = https.get = denied('HTTP');
dgram.createSocket = denied('UDP');
globalThis.fetch = denied('fetch');
syncBuiltinESMExports();
globalThis.GMAILWALK_OFFLINE_GUARD = true;

assert.equal(globalThis.GMAILWALK_OFFLINE_GUARD, true, 'offline guard must precede product imports');
assert.equal(process.env.BRAIN_NO_WRANGLER_LOGIN, '1');
const scratch = mkdtempSync(fileURLToPath(new URL('../.gmail-recovery-progress-', import.meta.url)));
after(() => rmSync(scratch, { recursive: true, force: true }));
process.env.HOME = resolve(scratch, 'home');
mkdirSync(process.env.HOME);
assert.ok(process.env.HOME.startsWith(scratch + sep), 'HOME must stay inside the scratch fixture');

const { runDailyRefresh } = await import('../operations/daily-refresh-run.mjs');
const { revalidateIngestProgress } = await import('../operations/ingest-part-proof.mjs');
const { openGmailBatchWindow, readGmailBatchWindow } = await import('../operations/gmail-batch-window.mjs');
const { default: worker } = await import('../worker/src/index.js');
const { runLoadRemovalLeg } = await import('../operations/load-removal-review.mjs');
const { DriveRemovalReviewRequired } = await import('../operations/drive-removal-plan.mjs');

const { readSourceCheckpoint } = await import('../operations/source-progress-checkpoint.mjs');
const fixedTime = Date.parse('2026-12-11T18:00:00Z');
const source = { key: 'gmail', run_key: 'gmail', source_names: ['gmail'], class: 'machine-pull', owner: 'daily-task', status: 'ready' };
let fixtureNumber = 0;

function checkpointFixture() {
  const dir = resolve(scratch, 'fixture-' + ++fixtureNumber);
  mkdirSync(dir, { recursive: true });
  const manifest = resolve(dir, 'manifest.json');
  writeFileSync(manifest, '{}');
  const state = { history_id: '100', done: { 'gmail:synthetic': '99' },
    gmail_recovery: { version: 1, pages_completed: 32, page_token: 'synthetic-page-32',
      anchor_history_id: '110', complete: false, review_stored: true } };
  const save = () => writeFileSync(resolve(dir, '.brain-ingest-gmail.json'), JSON.stringify(state));
  save();
  const plan = { ready: true, enabled: true, identity: { id: 'synthetic-install' },
    manifest_path: manifest, sources: [source], max_runtime_minutes: 720 };
  return { state, save, plan, read: () => readSourceCheckpoint(plan, source) };
}

async function dailyFixture({ advance = true, quota = false, cause = null, windowMs = 1000, minutes = 720 } = {}) {
  let calls = 0, clock = fixedTime, owned = 0, released = 0;
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'synthetic-install' },
      manifest_path: resolve(scratch, 'synthetic-manifest.json'), sources: [source], max_runtime_minutes: minutes },
    acquireLock: () => ({ assertOwned: () => owned++, release: () => released++ }),
    runSource: async (_source, lease) => {
      assert.ok(Number.isFinite(lease.deadlineAt));
      calls++; clock += windowMs;
      return { more_history: true, gmail_quota_paused: quota,
        entries: [{ key: 'gmail', ...(cause ? { cause } : {}) }] };
    },
    readFreshness: async () => ({}),
    readCheckpoint: async () => ({ checkpoint_revision: 'sha256:' + String(advance ? calls : 0).padStart(64, '0'), phase: 'history', queued_work: null }),
    now: () => new Date(clock),
  });
  assert.ok(calls > 0, 'the real daily decision loop must be reached');
  assert.ok(owned > 0);
  assert.equal(released, 1);
  return { result, calls };
}

test('daily loop runs 32 progressing Gmail windows and preserves partial status', async () => {
  const { result, calls } = await dailyFixture();
  assert.equal(calls, 32);
  assert.equal(result.sources[0].windows_completed, 32);
  assert.equal(result.sources[0].more_history, true);
  assert.equal(result.sources[0].freshness_advanced, false);
  assert.equal(result.status, 'partial');
});

test('daily runtime budget stops additional windows', async () => {
  const { result, calls } = await dailyFixture({ minutes: 45, windowMs: 496000 });
  assert.equal(calls, 6);
  assert.equal(result.sources[0].windows_completed, 6);
});

test('daily quota pause and unchanged checkpoint stop after an attempted window', async () => {
  assert.equal((await dailyFixture({ quota: true })).calls, 1);
  assert.equal((await dailyFixture({ advance: false })).calls, 1);
});

test('committed recovery page changes the real checkpoint revision', () => {
  const fixture = checkpointFixture();
  const before = fixture.read();
  assert.notEqual(before.checkpoint_revision, null, 'read must reach the saved state');
  fixture.state.gmail_recovery.pages_completed++;
  fixture.state.gmail_recovery.page_token = 'synthetic-page-33';
  fixture.save();
  const after = fixture.read();
  assert.notEqual(after.checkpoint_revision, before.checkpoint_revision);
  assert.equal(after.phase, 'history');
});

test('progress audit continuation changes the real checkpoint revision', () => {
  const fixture = checkpointFixture();
  fixture.state.gmail_progress_recheck = { complete: false, after: 'gmail:synthetic-a', verified: { 'gmail:synthetic-a': 'proof-a' } };
  fixture.save();
  const before = fixture.read();
  assert.notEqual(before.checkpoint_revision, null);
  fixture.state.gmail_progress_recheck.after = 'gmail:synthetic-b';
  fixture.state.gmail_progress_recheck.verified['gmail:synthetic-b'] = 'proof-b';
  fixture.save();
  assert.notEqual(fixture.read().checkpoint_revision, before.checkpoint_revision);
});

test('timestamps and observed database cuts alone are not forward progress', () => {
  const fixture = checkpointFixture();
  fixture.state.gmail_progress_recheck = { complete: false, after: null, verified: {}, database: { nonce: 'synthetic-old' } };
  fixture.save();
  const before = fixture.read();
  assert.notEqual(before.checkpoint_revision, null);
  fixture.state.gmail_last_batch_at = '2026-12-11T18:01:00Z';
  fixture.state.gmail_progress_recheck.database.nonce = 'synthetic-new';
  fixture.save();
  assert.equal(fixture.read().checkpoint_revision, before.checkpoint_revision);
});

test('unrelated Drive checkpoint keeps its shipped digest and phase', () => {
  const fixture = checkpointFixture();
  const drive = { key: 'google_drive', run_key: 'google_drive', source_names: ['drive'] };
  writeFileSync(resolve(fixture.plan.manifest_path, '../.brain-ingest-drive.json'), JSON.stringify({
    done: { 'drive:synthetic': 'revision' }, sync_token: 'synthetic-cursor',
  }));
  // Exact projection captured on the unpatched base, independent of this reader.
  assert.deepEqual(readSourceCheckpoint(fixture.plan, drive), {
    checkpoint_revision: 'sha256:92fd1915b92b6c04baaf3e66666ab738ff7df4f0dead330fb1bb7c8fb7848723', phase: 'live', queued_work: null,
  });
});

test('real daily loop continues when only committed recovery pages move', async () => {
  const fixture = checkpointFixture();
  let calls = 0;
  const result = await runDailyRefresh({ plan: fixture.plan,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readFreshness: async () => ({}), readCheckpoint: fixture.read,
    now: () => new Date(fixedTime),
    runSource: async () => {
      calls++;
      fixture.state.gmail_recovery.pages_completed++;
      fixture.state.gmail_recovery.page_token = 'synthetic-page-' + calls;
      fixture.save();
      return { more_history: true, entries: [{ key: 'gmail' }] };
    },
  });
  assert.ok(calls > 0, 'source must have been attempted');
  assert.equal(fixture.state.gmail_recovery.pages_completed, 32 + calls);
  assert.equal(calls, 32);
  assert.equal(result.sources[0].windows_completed, 32);
});

test('bootstrap window holds old history and stages next recovery position', () => {
  const policy = 'a'.repeat(64);
  const state = { history_id: '100' };
  const window = openGmailBatchWindow(state, { historyId: '110', mode: 'bootstrap', ids: ['synthetic'], deletedIds: [], hasMore: true,
    recovery: { version: 1, anchor_history_id: '110', policy_fingerprint: policy, page_token: 'next', pages_completed: 33, complete: false } }, policy);
  assert.equal(window.remaining_ids.length, 1);
  assert.equal(state.history_id, '100');
  assert.equal(readGmailBatchWindow(state, policy).recovery.pages_completed, 33);
  assert.equal(readGmailBatchWindow(state, 'b'.repeat(64)), null);
});

test('real progress recheck retains pending work and resumes verified families', async () => {
  const policy = 'a'.repeat(64), database = { instance: 'b'.repeat(32), nonce: 'c'.repeat(32), generation: 1 };
  const geometry = { size: 1000, overlap: 100 };
  const state = { done: {}, gmail_accepted_parts: {} };
  for (let i = 0; i < 120; i++) {
    const id = 'synthetic-' + String(i).padStart(3, '0'), key = 'gmail:' + id;
    state.done[key] = 'revision';
    state.gmail_accepted_parts[key] = { revision: 'revision', policy_fingerprint: policy, geometry,
      parts: [{ source_id: id, content_hash: 'd'.repeat(64), chunk_count: 1 }] };
  }
  let reads = 0, saves = 0;
  const check = maxEntries => revalidateIngestProgress({ state, source: 'gmail', proofs: { ...state.gmail_accepted_parts },
    checkpointKey: 'gmail_progress_recheck', policyFingerprint: policy, batchGmail: true, maxEntries,
    read: async ({ proof }) => { reads++; return { database, geometry, parts: proof.parts }; },
    invalidate: () => assert.fail('all supplied parts exist'), save: () => saves++ });
  assert.equal(await check(50), false);
  assert.equal(state.gmail_progress_recheck.complete, false);
  assert.equal(Object.keys(state.gmail_progress_recheck.verified).length, 50);
  assert.equal(await check(Infinity), true);
  assert.equal(Object.keys(state.gmail_progress_recheck.verified).length, 120);
  assert.ok(reads >= 3);
  assert.ok(saves >= 3);
});

async function receiptFixture(docsFailed) {
  const calls = [];
  const DB = {
    prepare(sql) {
      const statement = { sql, args: [], bind(...args) { this.args = args; return this; },
        async first() {
          calls.push({ kind: 'first', sql });
          assert.match(sql, /RETURNING lower\(trim\(kind\)\) AS kind/);
          return { kind: 'gmail' };
        } };
      return statement;
    },
    async batch(statements) { calls.push(...statements.map(s => ({ kind: 'batch', ...s }))); return statements.map(() => ({ success: true })); },
  };
  // Generated synthetic authentication is never stored or printed.
  const ADMIN_KEY = randomBytes(32).toString('hex');
  const response = await worker.fetch(new Request('https://audit.invalid/api/admin/brain/source-receipt', {
    method: 'POST', headers: { 'X-Admin-Key': ADMIN_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'gmail', kind: 'gmail', status: 'ready', lane: 'sweep', run_id: 'synthetic_run',
      started_at: '2026-12-11T18:00:00Z', completed_at: '2026-12-11T18:01:00Z',
      files_seen: 500, docs_added: 0, docs_updated: 0, docs_unchanged: 500 - docsFailed,
      docs_refused: 0, docs_failed: docsFailed, walk_complete: false, provider_check_complete: false, complete_sweep: false,
      detail: 'gmail sweep catching up; skipped=0; policy_skipped=0; coverage_gaps=0; unreadable=0; more_history=1' }),
  }), { STORAGE: 'd1', ADMIN_KEY, DB }, {});
  assert.equal(response.status, 200);
  assert.ok(calls.some(c => c.kind === 'first'), 'source-kind decision must be reached');
  assert.ok(calls.some(c => c.kind === 'batch'), 'receipt writes must be planned');
  return { body: await response.json(), calls };
}

test('real Worker receipt route permits ready before walk completion without a complete-sweep stamp', async () => {
  const { body, calls } = await receiptFixture(0);
  assert.equal(body.status, 'ready');
  const sourceWrite = calls.find(c => c.kind === 'batch' && c.sql.includes("VALUES (?1,?2,'ready'"));
  assert.ok(sourceWrite);
  assert.equal(sourceWrite.args[4], 0, 'complete-sweep binding remains false');
  const runWrite = calls.find(c => c.kind === 'batch' && c.sql.includes('INSERT INTO sync_runs'));
  assert.ok(runWrite);
  assert.equal(runWrite.args[5], 0, 'walk_complete remains false');
  assert.equal(runWrite.args[22], 0, 'provider check remains incomplete');
});

test('real Worker receipt route overrides ready when a part failed', async () => {
  const { body, calls } = await receiptFixture(1);
  assert.equal(body.status, 'error');
  assert.ok(calls.some(c => c.kind === 'batch' && c.sql.includes("VALUES (?1,?2,'error'")));
});

test('a nonempty Gmail removal review cannot auto-apply in the load path', async () => {
  let runs = 0, applies = 0;
  const error = new DriveRemovalReviewRequired('synthetic nonempty review');
  error.removal_review = { source: 'gmail', kind: 'gmail', stored_documents_to_remove: 1,
    source_removals: 1, replacement_family_reviews: 0, source_stored_documents: 500,
    fingerprint: 'e'.repeat(64) };
  await assert.rejects(runLoadRemovalLeg({ source: 'gmail', kind: 'gmail', dryRun: false,
    run: async () => { runs++; throw error; }, apply: async () => { applies++; } }),
    caught => caught === error);
  assert.equal(runs, 1, 'the nonempty review decision must be reached');
  assert.equal(applies, 0);
});
