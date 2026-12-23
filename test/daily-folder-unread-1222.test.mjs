import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { cmdIngestLocal, cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import * as ingest from '../ingest/run.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import worker from '../worker/src/index.js';
import { projectSourceFreshness } from '../worker/src/lib/source-inventory-merge.js';
import { sourceInventory } from '../worker/src/lib/store-d1.js';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';

const START = Date.parse('2026-12-22T12:00:00.000Z'), DAY = 86_400_000;
const sentence = files => `Saved files: ${files} ${files === 1 ? 'file' : 'files'} could not be read. All other files were checked. ` +
  `Open ${files === 1 ? 'that file' : 'each one'} and save it again, or take it out of the folder. The next update will try again.`;

/** Several owner folders through the real loader, receipt route and daily.
 * Only the file reader, the sender and the clock are made up. */
function world(t, folders) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('unmocked network'));
  const store = ingestPlanStore();
  t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: 'fixture-only', SESSION_SIGNING_KEY: 'fixture-session' };
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-folders-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'brain.manifest.json'), names = Object.keys(folders);
  for (const name of names) mkdirSync(join(root, name));
  writeFileSync(manifest, JSON.stringify({ brain: { domain: 'fixture.invalid' }, client: { slug: 'fixture' },
    safety: { ocr: { enabled: false } },
    corpora: { upload: { enabled: true, folders: names.map(name => ({ path: join(root, name), source: name })) } } }));
  const states = new Map(), posted = [];
  let ledger = null;
  const options = {
    withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest,
      loadState: path => structuredClone(states.get(path) ?? { version: 1, done: {}, skipped: {},
        credential_scanner_fingerprint: credentialScannerFingerprint() }),
      saveState: (path, next) => states.set(path, structuredClone(next)),
      walk: directory => {
        const folder = folders[basename(directory)];
        return { files: folder.files.map(rel => ({ rel, name: rel, size: 100, version: 'v1' })), skipped: [], complete: folder.complete !== false };
      },
      prepare: async ({ rel }) => rel.startsWith('broken')
        ? { skip: { path: rel, reason: 'Synthetic refusal', code: 'extraction_failed' } }
        : { hash: `hash-${rel}`, envelope: { source_type: 'upload', source_id: rel, title: rel, content: `Synthetic readable record ${rel}.`,
          ...(rel.startsWith('partly') ? { metadata: { extraction_incomplete: true } } : {}) } } }),
    resolveBaseUrl: async () => 'https://fixture.invalid', resolveAdminKey: () => env.ADMIN_KEY,
    postSourceReceipt: async (_base, _key, body) => {
      posted.push(body);
      const response = await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY }, body: JSON.stringify(body),
      }), env, { waitUntil() {} });
      assert.equal(response.status, 200);
    },
    listStoredSourceFamilies: async () => store.uids(),
    removalPlanRequest: store.request, removalPlanRuntime: () => 'fixture-runtime', reportBacklog: async () => {},
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) onResult(item, { status: 'created' });
      return { created: groups.flat().length, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    },
  };
  return {
    posted,
    /** One quiet morning later, unless this is the first run. */
    async morning() {
      if (posted.length) t.mock.timers.setTime(Date.now() + DAY);
      const result = await runDailyRefresh({
        plan: { ready: true, enabled: true, identity: { id: 'fixture' }, manifest_path: manifest,
          sources: [{ key: 'upload', source_names: names, run_key: 'upload', class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
        home: root, now: () => new Date(), acquireLock: () => ({ assertOwned() {}, release() {} }),
        progressStore: { read: () => structuredClone(ledger), write: value => { ledger = structuredClone(value); } },
        runSource: () => cmdLoad(manifest, { flags: { only: 'upload' }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
          commands: { ingestLocal: (m, p, flags) => cmdIngestLocal(m, p, flags, options) } }),
        readFreshness: async () => Object.fromEntries(projectSourceFreshness((await sourceInventory(env, { now: Date.now() })).rows)
          .map(row => [row.name, { ...row.receipt, kind: row.kind, state: row.freshness.state }])),
      });
      assert.equal(result.sources.length, 1, 'the real daily reached the folder source');
      return { result, source: result.sources[0] };
    },
  };
}

test('one unreadable file leaves its folder partly checked and never hides the other folders', async t => {
  const h = world(t, { contracts: { files: ['good.txt', 'broken-one.pdf'] }, notes: { files: ['good.txt'] } });
  const { result, source } = await h.morning();
  assert.deepEqual([...new Set(h.posted.map(row => row.source))].sort(), ['contracts', 'notes'], 'both folders wrote their own receipt');
  assert.equal(source.status, 'partial');
  assert.equal(result.status, 'partial');
  assert.equal(source.docs_failed, 1);
  assert.equal(source.issue_code, 'EXTRACTION_FAILED');
  assert.equal(source.check_verified, false, 'the retry slot stays open');
  assert.equal(source.reason, sentence(1));
  assert.ok(result.schedule_attention.includes(sentence(1)));
});

test('unreadable files in two folders are counted together', async t => {
  const { source } = await world(t, { contracts: { files: ['good.txt', 'broken-one.pdf', 'broken-two.pdf'] },
    notes: { files: ['good.txt', 'broken-three.pdf'] } }).morning();
  assert.equal(source.status, 'partial');
  assert.equal(source.reason, sentence(3));
});

test('a partly read file beside an unreadable one still proves that the folder was checked', async t => {
  const { source } = await world(t, { contracts: { files: ['partly.xlsx', 'broken-one.pdf'] } }).morning();
  assert.equal(source.status, 'partial', JSON.stringify(source));
  assert.equal(source.reason, sentence(1));
});

test('an unreadable file never excuses another folder that was not fully checked', async t => {
  const { source } = await world(t, { contracts: { files: ['good.txt', 'broken-one.pdf'] },
    notes: { files: ['good.txt'], complete: false } }).morning();
  assert.equal(source.status, 'failed');
  assert.notEqual(source.reason_code, 'local_read_failed');
});

test('the same unreadable file keeps one calm sentence for four mornings', async t => {
  const h = world(t, { contracts: { files: ['good.txt', 'broken-one.pdf'] }, notes: { files: ['good.txt'] } });
  for (let day = 1; day <= 4; day++) {
    const { result, source } = await h.morning();
    assert.equal(source.status, 'partial', `morning ${day}`);
    assert.equal(source.reason, sentence(1), `morning ${day}`);
    assert.equal(result.status, 'partial', `morning ${day}`);
  }
});

test('a folder is fine again on the morning after the owner takes the unreadable file out', async t => {
  const folders = { contracts: { files: ['good.txt', 'broken-one.pdf'] }, notes: { files: ['good.txt'] } };
  const h = world(t, folders);
  assert.equal((await h.morning()).source.status, 'partial');
  folders.contracts.files.pop();
  const { result, source } = await h.morning();
  assert.equal(source.status, 'complete', JSON.stringify(source));
  assert.equal(result.status, 'complete');
});
