import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { syncDropbox } from '../connectors/dropbox.mjs';
import { cmdIngestProvider } from '../brain.mjs';
import { sourceInventory } from '../worker/src/lib/store-d1.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';

const NOW = Date.parse('2026-12-07T10:00:00Z');
import { dropboxFixture } from './fixtures/dropbox-team.mjs';

for (const scenario of [
  { name: 'team root', path: '/selected', namespace: '200' },
  { name: 'team folder', path: '/Department/selected', namespace: '200' },
  { name: 'member home', path: '/selected', namespace: '100' },
  { name: 'personal account', team: false, path: '/selected', namespace: '100' },
  { name: 'mounted team folder with equal roots', team: false, path: '/Department/selected', namespace: '100' },
  { name: 'explicit team-folder namespace', path: '/selected', namespace: '300', pathRoot: { '.tag': 'namespace_id', namespace_id: '300' } },
]) {
  test(`installed automatic selection reads, changes and quiet-checks ${scenario.name}`, async t => {
    t.mock.method(console, 'log', () => {});
    const root = mkdtempSync(join(tmpdir(), 'dropbox-team-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const f = await createProductFixture(); t.after(() => f.close());
    const fake = dropboxFixture(scenario);
    let state = {}, delivered = 0;
    const m = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true, source: 'files', root_path: scenario.path, ...(scenario.pathRoot ? { path_root: scenario.pathRoot } : {}) } } };
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(m));
    const options = { ingestNowMs: () => NOW, fetchImpl: fake.fetchImpl,
      withSourceIngestLock: async (_s, task) => task({ assertOwned() {} }),
      oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
        loadProviderSyncState: () => structuredClone(state), saveProviderSyncState: (_p, _s, v) => { state = structuredClone(v); } },
      resolveAdminKey: () => f.env.ADMIN_KEY, resolveBaseUrl: () => 'https://fixture.invalid',
      requestIngestBatch: async ({ docs }) => {
        delivered += docs.length;
        const r = await f.post('/api/admin/brain/ingest/batch', { docs }, { 'X-Admin-Key': f.env.ADMIN_KEY });
        assert.equal(r.status, 200); return r.json();
      },
      postSourceReceipt: async (_b, _k, receipt) => {
        const r = await f.post('/api/admin/brain/source-receipt', receipt, { 'X-Admin-Key': f.env.ADMIN_KEY });
        assert.equal(r.status, 200); return r.json();
      },
      listStoredSourceFamilies: async () => new Set(),
    };
    const run = () => cmdIngestProvider(m, join(root, 'manifest.json'), { from: 'dropbox' }, options);
    const first = await run();
    assert.equal(first.cursor_advanced, true); assert.equal(delivered, 1);
    const { pollDropboxChanges } = await import('../connectors/dropbox-root.mjs');
    assert.equal((await pollDropboxChanges({ cursor: state.cursor, fetchImpl: fake.fetchImpl })).changes, false);
    fake.change();
    assert.equal((await pollDropboxChanges({ cursor: state.cursor, fetchImpl: fake.fetchImpl })).changes, true);
    const changed = await run();
    assert.equal(changed.cursor_advanced, true); assert.equal(delivered, 2);
    const quiet = await run();
    assert.equal(quiet.cursor_advanced, true); assert.equal(delivered, 2, 'quiet check downloads no bodies');
    assert.ok(fake.calls.filter(c => c.endpoint === 'files/list_folder/continue').length >= 2);
    const inventory = (await sourceInventory(f.env, { now: NOW })).rows.find(r => r.source_id === 'files');
    assert.equal(inventory.configuration.cursor.status, 'present');
    assert.equal(inventory.configuration.cursor.custody, 'owner_machine');
    assert.equal(inventory.configuration.scope.status, 'supported');
    assert.deepEqual(inventory.configuration.missing_subfields, []);
    assert.doesNotMatch(JSON.stringify(inventory.configuration), /c200-|c100-|\/selected|Department/);
  });
}

test('same path in different home and team folders requires explicit selection before downloading', async t => {
  const { resolveDropboxPathRoot } = await import('../connectors/dropbox-root.mjs');
  const fake = dropboxFixture({ ambiguous: true });
  await assert.rejects(resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: '/selected', fetchImpl: fake.fetchImpl }),
    e => e.code === 'ambiguous_path');
  assert.equal(fake.calls.filter(c => c.endpoint === 'files/get_metadata').length, 2, 'both candidate folders were actually checked');
  assert.equal(fake.calls.filter(c => c.endpoint === 'files/download').length, 0);
});

test('longpoll carries cursor root implicitly and does not send bearer credentials', async () => {
  const { pollDropboxChanges } = await import('../connectors/dropbox-root.mjs');
  const fake = dropboxFixture({ team: false });
  const first = await syncDropbox({ accessToken: 'synthetic', rootPath: '/selected', fetchImpl: fake.fetchImpl });
  assert.equal((await pollDropboxChanges({ cursor: first.proposed_cursor, fetchImpl: fake.fetchImpl })).changes, false);
  fake.change();
  assert.equal((await pollDropboxChanges({ cursor: first.proposed_cursor, fetchImpl: fake.fetchImpl })).changes, true);
  assert.equal(fake.calls.filter(c => c.endpoint === 'files/list_folder/longpoll').length, 2);
});

for (const batched of [false, true]) test(`a continuation path/not_found keeps its actual cause (${batched ? 'journal' : 'ordinary'} path)`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dropbox-missing-path-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  let requests = 0, checkpoints = 0;
  await assert.rejects(syncDropbox({ accessToken: 'synthetic', cursor: 'saved', pathRoot: { '.tag': 'root', root: '200' },
    ...(batched ? { checkpointPath: join(directory, 'inventory.sqlite'), onBatch: async () => assert.fail('missing folder has no body'),
      onCheckpoint: async () => { checkpoints++; } } : {}),
    fetchImpl: async (url, init) => {
      requests++; assert.ok(url.endsWith('/files/list_folder/continue'));
      assert.deepEqual(JSON.parse(init.body), { cursor: 'saved' });
      return Response.json({ error: { '.tag': 'path', path: { '.tag': 'not_found' } } },
        { status: 409, headers: { 'x-dropbox-request-id': 'request-missing-123' } });
    },
  }), error => {
    assert.equal(error.code, 'path/not_found');
    assert.equal(error.dropbox_request_id, 'request-missing-123');
    assert.match(error.message, /team space/); assert.doesNotMatch(error.message, /cursor expired/);
    return true;
  });
  assert.equal(requests, 1, 'the continuation request actually reached the missing-folder decision');
  if (batched) assert.equal(checkpoints, 1, 'only the initial checkpoint is saved');
});
