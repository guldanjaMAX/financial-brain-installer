import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdIngestLocal, cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import * as ingest from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import worker from '../worker/src/index.js';
import { projectSourceFreshness } from '../worker/src/lib/source-inventory-merge.js';
import { sourceInventory } from '../worker/src/lib/store-d1.js';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';

for (const saved of ['this build', '0.4.80, which saved no hash'])
test(`a read photo interrupted before storage is retried once, then left stored on the next daily run (${saved})`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T12:00:00Z') });
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).hostname, 'fixture.invalid');
    return Response.json({ ocr_acknowledged: 1 });
  });
  const store = ingestPlanStore();
  t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: 'fixture', SESSION_SIGNING_KEY: 'fixture-session' };
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'photo-cut-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'files'), manifest = join(root, 'brain.manifest.json');
  mkdirSync(path);
  writeFileSync(join(path, 'Coffee.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  writeFileSync(join(path, 'notes.zzz'), 'unknown format');
  writeFileSync(join(path, 'receipt.txt'), 'Synthetic office supplies purchase, paid by card. '.repeat(4));
  writeFileSync(manifest, JSON.stringify({ brain: { domain: 'fixture.invalid' }, client: { slug: 'fixture' },
    safety: { ocr: { enabled: false } }, corpora: { local_folder: { enabled: true, path, source: 'documents' } } }));
  let reads = 0, sends = 0;
  const ocr = Object.assign(async () => assert.fail('unexpected PDF'), { maxPages: 40, photo: async bytes => {
    reads++;
    const hash = createHash('sha256').update(bytes).digest('hex');
    return { text: 'Synthetic coffee receipt, total 4.50 dollars paid by card on 2 December.',
      provenance: { text_source: 'ocr', text_reliable: false, pages_read: 1, pages_total: 1, original_binary_sha256: hash },
      ocr_page_request_ids: ['a'.repeat(64)],
      photo_original: { media_type: 'image/png', sha256: hash, content_base64: Buffer.from(bytes).toString('base64') } };
  } });
  let state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint() };
  const posted = [];
  const options = {
    withSourceIngestLock: async (_opts, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state),
      saveState: (_path, next) => { state = structuredClone(next); },
      prepare: (file, opts) => ingest.prepare(file, { ...opts, ocr }) }),
    resolveBaseUrl: async () => 'https://fixture.invalid', resolveAdminKey: () => env.ADMIN_KEY,
    postSourceReceipt: async (_base, _key, body) => {
      posted.push(body);
      const response = await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY }, body: JSON.stringify(body),
      }), env, { waitUntil() {} });
      assert.equal(response.status, 200);
      return response.json();
    },
    listStoredSourceFamilies: async () => store.uids(),
    removalPlanRequest: store.request, removalPlanRuntime: () => 'fixture-runtime', reportBacklog: async () => {},
    sendBatches: async ({ groups, onResult }) => {
      if (groups.flat().some(item => item.envelope?.photo_original) && ++sends === 1) throw new Error('interrupted');
      for (const item of groups.flat()) onResult(item, { status: 'created' });
      return { created: groups.flat().length, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    },
  };
  const plan = { ready: true, enabled: true, identity: { id: 'fixture' }, manifest_path: manifest,
    sources: [{ key: 'local_folder', source_names: ['documents'], run_key: 'local_folder', class: 'machine-pull', owner: 'daily-task', status: 'ready' }] };
  const run = () => runDailyRefresh({ plan, home: root, now: () => new Date(), scheduledInvocation: true,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: () => cmdLoad(manifest, { flags: { only: 'local_folder' }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
      commands: { ingestLocal: (m, p, flags) => cmdIngestLocal(m, p, flags, options) } }),
    readFreshness: async () => {
      const [row] = projectSourceFreshness((await sourceInventory(env, { now: Date.now() })).rows);
      return row ? { documents: { ...row.receipt, kind: row.kind, state: row.freshness.state } } : {};
    },
    writeReceipt() {}, writeFailureLog() {} });
  assert.equal((await run()).status, 'failed');
  assert.equal(sends, 1);
  assert.equal(state.done['Coffee.png'], undefined);
  assert.equal(state.unread_inputs.items['Coffee.png'].reason, 'partial');
  if (saved !== 'this build') delete state.unread_inputs.items['Coffee.png'].stored_hash;
  for (let day = 2; day <= 3; day++) {
    t.mock.timers.tick(86400000);
    const result = await run();
    assert.equal(reads, 2);
    assert.equal(sends, 2);
    assert.ok(state.done['Coffee.png']);
    assert.equal(result.status, 'complete');
    assert.equal(result.sources[0].check_verified, true);
    assert.equal(posted.at(-1).docs_refused, 1);
    assert.equal(posted.at(-1).complete_sweep, false);
  }
});
