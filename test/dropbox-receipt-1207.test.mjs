import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { dropboxFixture } from './fixtures/dropbox-team.mjs';
// The independent fixture can target the supplied base to reproduce the missing
// receipt through the real command and Worker without extraction dependencies.
const root = resolve(process.env.PRODUCT_CONTRACT_ROOT || fileURLToPath(new URL('..', import.meta.url)));
const { cmdIngestProvider, reportAnticipatedCliFailure } = await import(pathToFileURL(join(root, 'brain.mjs')));
const { sourceInventory } = await import(pathToFileURL(join(root, 'worker/src/lib/store-d1.js')));
const { providerSyncResult } = await import(pathToFileURL(join(root, 'connectors/provider-sync.mjs')));
const NOW = Date.parse('2026-12-07T10:00:00Z');

for (const pathRoot of [undefined, { '.tag': 'home' }, { '.tag': 'root', root: '200' }, { '.tag': 'namespace_id', namespace_id: '300' }]) {
  test(`real command and Worker report local Dropbox cursor custody: ${pathRoot?.['.tag'] || 'auto'}`, async t => {
    t.mock.method(console, 'log', () => {});
    const f = await createProductFixture(); t.after(() => f.close());
    const directory = mkdtempSync(join(tmpdir(), 'dropbox-receipt-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
    let state = {}, syncs = 0, saved = 0;
    const receipts = [];
    const m = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true, source: 'files', root_path: '/selected', ...(pathRoot ? { path_root: pathRoot } : {}) } } };
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify(m));
    const fake = dropboxFixture();
    const options = { ingestNowMs: () => NOW, fetchImpl: fake.fetchImpl,
      withSourceIngestLock: async (_scope, work) => work({ assertOwned() {} }),
      oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
        loadProviderSyncState: () => structuredClone(state), saveProviderSyncState: (_p, _s, next) => { saved++; state = structuredClone(next); } },
      resolveAdminKey: () => f.env.ADMIN_KEY, resolveBaseUrl: () => 'https://fixture.invalid',
      sync: async options => {
        syncs++;
        assert.deepEqual(options.pathRoot, pathRoot || { '.tag': 'root', root: '200' });
        return { ...providerSyncResult({ provider: 'dropbox', documents: [], deletions: [], proposedCursor: 'opaque-private-cursor' }),
          provider_check_complete: true };
      },
      requestIngestBatch: async () => assert.fail('quiet check must not ingest documents'),
      listStoredSourceFamilies: async () => new Set(),
      postSourceReceipt: async (_b, _k, receipt) => {
        receipts.push(receipt);
        if (receipt.dropbox_configuration) assert.ok(saved > 0, 'receipt follows local persistence');
        const r = await f.post('/api/admin/brain/source-receipt', receipt, { 'X-Admin-Key': f.env.ADMIN_KEY });
        assert.equal(r.status, 200); return r.json();
      },
    };
    for (let i = 0; i < 2; i++) await cmdIngestProvider(m, join(directory, 'manifest.json'), { from: 'dropbox' }, options);
    assert.equal(syncs, 2); assert.equal(saved, 2);
    const row = (await sourceInventory(f.env, { now: NOW })).rows.find(r => r.source_id === 'files');
    assert.ok(row, 'the real source inventory decision point was reached');
    assert.equal(row.configuration.scope.status, 'supported');
    assert.equal(row.configuration.cursor.status, 'present');
    assert.equal(row.configuration.cursor.custody, 'owner_machine');
    assert.deepEqual(row.configuration.missing_subfields, []);
    assert.doesNotMatch(JSON.stringify(row.configuration), /opaque-private-cursor|\/selected|scope_fingerprint|cursor_fingerprint/);
    const durable = f.sqlite.prepare("SELECT scope, sync_cursor FROM sources WHERE name='files'").get();
    assert.doesNotMatch(JSON.stringify(durable), /opaque-private-cursor|\/selected/);
    assert.equal(row.freshness.coverage.level === 'complete', false, 'a cursor receipt alone cannot certify all history');
  });
}

test('malformed and unfinished cursor receipts reach the real API but change no configuration', async t => {
  const f = await createProductFixture(); t.after(() => f.close());
  const config = { version: 1, path_root: 'root', scope_fingerprint: 'a'.repeat(64), cursor_fingerprint: 'b'.repeat(64) };
  let attempts = 0;
  for (const extra of [
    { status: 'indexing' }, { walk_complete: false }, { provider_check_complete: false }, { docs_failed: 1 },
    { kind: 'drive' }, { dropbox_configuration: { ...config, folder: '/private' } },
  ]) {
    const r = await f.post('/api/admin/brain/source-receipt', { source: 'files', kind: 'dropbox', status: 'ready',
      run_id: 'synthetic_rejected', files_seen: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
      walk_complete: true, provider_check_complete: true, complete_sweep: false,
      dropbox_configuration: config, ...extra }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    attempts++; assert.equal(r.status, 400);
  }
  assert.equal(attempts, 6, 'all six API decisions were reached');
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM sources WHERE name='files'").get().n, 0);
});

test('real Dropbox CLI error rendering includes the tag and request id only in debug', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dropbox-cli-error-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const m = { corpora: { dropbox: { enabled: true, root_path: '/selected', path_root: { '.tag': 'home' } } } };
  const { providerJson } = await import(pathToFileURL(join(root, 'connectors/provider-sync.mjs')));
  const previousDebug = process.env.BRAIN_DEBUG;
  t.after(() => { if (previousDebug === undefined) delete process.env.BRAIN_DEBUG; else process.env.BRAIN_DEBUG = previousDebug; });
  for (const debug of ['0', '1']) {
    process.env.BRAIN_DEBUG = debug;
    let calls = 0, caught;
    try {
      await cmdIngestProvider(m, join(directory, 'manifest.json'), { from: 'dropbox', 'dry-run': true }, {
        oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }), loadProviderSyncState: () => ({}) },
        sync: options => providerJson('dropbox', 'https://fixture.invalid/2/files/list_folder', { maxAttempts: 1,
          accessToken: options.accessToken, fetchImpl: async () => { calls++; return Response.json({ error: { '.tag': 'path', path: { '.tag': 'not_found' } } },
            { status: 409, headers: { 'x-dropbox-request-id': 'request-fixture-123' } }); },
        }),
      });
    } catch (e) { caught = e; }
    assert.equal(calls, 1);
    const lines = [];
    assert.equal(reportAnticipatedCliFailure(caught, { write: s => lines.push(s), support: { enabled: false } }), true);
    const output = lines.join('\n');
    assert.match(output, /folder.*not found/i); assert.match(output, /path\/not_found/);
    assert.doesNotMatch(output, /\[object Object\]|unexpected error|synthetic/);
    if (debug === '1') assert.match(output, /request-fixture-123/); else assert.doesNotMatch(output, /request-fixture-123/);
  }
});

test('changing the discovered namespace with the same configured path cannot reuse a saved cursor', async t => {
  t.mock.method(console, 'log', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'dropbox-binding-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const m = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true, source: 'files', root_path: '/selected' } } };
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(m));
  let active = dropboxFixture({ namespace: '200' }), state = {}, mode = 'team';
  const cursors = [], fingerprints = [];
  const options = { ingestNowMs: () => NOW, fetchImpl: (url, init) => active.fetchImpl(url, init),
    withSourceIngestLock: async (_s, work) => work({ assertOwned() {} }),
    oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
      loadProviderSyncState: () => structuredClone(state), saveProviderSyncState: (_p, _s, value) => { state = structuredClone(value); fingerprints.push(state.configuration_fingerprint); } },
    resolveAdminKey: () => 'synthetic', resolveBaseUrl: () => 'https://fixture.invalid',
    sync: async options => {
      cursors.push(options.cursor);
      assert.equal(options.pathRoot['.tag'], mode === 'team' ? 'root' : 'home');
      return { ...providerSyncResult({ provider: 'dropbox', documents: [], deletions: [], proposedCursor: `cursor-${mode}` }), provider_check_complete: true };
    },
    requestIngestBatch: async () => assert.fail('no synthetic documents'), listStoredSourceFamilies: async () => new Set(),
    postSourceReceipt: async (_b, _k, receipt) => ({ ...receipt, dropbox_coverage_version: 1 }),
  };
  const run = () => cmdIngestProvider(m, join(directory, 'manifest.json'), { from: 'dropbox' }, options);
  await run();
  active = dropboxFixture({ namespace: '100' }); mode = 'home';
  await run(); await run();
  assert.deepEqual(cursors, [null, null, 'cursor-home'], 'a root change re-lists; the unchanged root resumes');
  assert.notEqual(fingerprints[0], fingerprints[1]);
  assert.equal(fingerprints[1], fingerprints[2]);
});

test('the installed coverage gate is reached before Dropbox access or automatic root discovery', async t => {
  t.mock.method(console, 'log', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'dropbox-coverage-gate-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const m = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true } } };
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(m));
  let opens = 0, access = 0, reads = 0, saves = 0, syncs = 0;
  await assert.rejects(cmdIngestProvider(m, join(directory, 'manifest.json'), { from: 'dropbox' }, {
    withSourceIngestLock: async (_s, task) => task({ assertOwned() {} }),
    oauth: { providerAccessToken: async () => { access++; return { accessToken: 'synthetic' }; },
      loadProviderSyncState: () => ({}), saveProviderSyncState: () => { saves++; } },
    fetchImpl: async () => { reads++; assert.fail('an unpaired Worker must not reach provider discovery'); },
    sync: async () => { syncs++; assert.fail('an unpaired Worker must not reach sync'); },
    resolveAdminKey: () => 'synthetic', resolveBaseUrl: () => 'https://fixture.invalid',
    postSourceReceipt: async (_b, _k, receipt) => { if (receipt.status === 'indexing') opens++; return { dropbox_coverage_version: 0 }; },
  }), e => e.code === 'provider_coverage_contract_required');
  assert.equal(opens, 1, 'the actual Worker coverage decision was reached');
  assert.deepEqual([access, reads, saves, syncs], [0, 0, 0, 0]);
});

test('a root-discovery failure closes the opened Worker run and preserves the old local cursor', async t => {
  t.mock.method(console, 'log', () => {});
  const f = await createProductFixture(); t.after(() => f.close());
  const directory = mkdtempSync(join(tmpdir(), 'dropbox-discovery-failure-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const m = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true, source: 'files', root_path: '/selected' } } };
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(m));
  const fake = dropboxFixture(); let metadata = 0, saves = 0, syncs = 0;
  const receipts = [];
  await assert.rejects(cmdIngestProvider(m, join(directory, 'manifest.json'), { from: 'dropbox' }, {
    ingestNowMs: () => NOW, withSourceIngestLock: async (_s, work) => work({ assertOwned() {} }),
    oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
      loadProviderSyncState: () => ({ cursor: 'preserved-local' }), saveProviderSyncState: () => { saves++; } },
    resolveAdminKey: () => f.env.ADMIN_KEY, resolveBaseUrl: () => 'https://fixture.invalid',
    sync: async () => { syncs++; assert.fail('discovery must finish before document reads'); },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/files/get_metadata')) { metadata++; return Response.json({ error: { '.tag': 'missing_scope' } }, { status: 403 }); }
      return fake.fetchImpl(url, init);
    },
    postSourceReceipt: async (_b, _k, receipt) => {
      receipts.push(receipt);
      const r = await f.post('/api/admin/brain/source-receipt', receipt, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(r.status, 200); return r.json();
    },
  }), e => e.code === 'missing_scope');
  assert.equal(metadata, 1); assert.equal(saves, 0); assert.equal(syncs, 0);
  assert.deepEqual(receipts.map(r => r.status), ['indexing', 'error']);
  assert.equal(f.sqlite.prepare("SELECT status FROM sources WHERE name='files'").get().status, 'error');
  assert.ok(receipts.every(r => !r.dropbox_configuration));
});
