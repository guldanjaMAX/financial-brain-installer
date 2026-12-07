import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDropboxPathRoot, dropboxMetadata, dropboxPathRootHeaders, pollDropboxChanges } from '../connectors/dropbox-root.mjs';
import { providerJson, providerBytes, providerSyncResult } from '../connectors/provider-sync.mjs';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { normalizeDropboxConfiguration, dropboxConfigurationStorage, maskedDropboxScope, dropboxCursorCustody } from '../worker/src/lib/dropbox-configuration.js';
import { dropboxFixture } from './fixtures/dropbox-team.mjs';
const NOW = Date.parse('2026-12-07T10:00:00Z');

for (const scenario of [
  { name: 'team space', namespace: '200', path: '/selected' },
  { name: 'team folder', namespace: '200', path: '/Department/selected' },
  { name: 'member home', namespace: '100', path: '/selected' },
  { name: 'personal root', team: false, namespace: '100', path: '/selected' },
]) {
  test(`automatic ${scenario.name} metadata, list, continue, bytes and longpoll agree on namespace`, async () => {
    const f = dropboxFixture(scenario);
    const selection = await resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: scenario.path, fetchImpl: f.fetchImpl });
    const headers = dropboxPathRootHeaders(selection.pathRoot);
    assert.equal(selection.binding.namespace_id, scenario.namespace);
    const options = { accessToken: 'synthetic', fetchImpl: f.fetchImpl, method: 'POST', headers };
    await dropboxMetadata({ ...options, path: scenario.path, pathRoot: selection.pathRoot });
    const { data: first } = await providerJson('dropbox', 'https://api.dropboxapi.com/2/files/list_folder', { ...options, body: { path: scenario.path } });
    assert.equal((await pollDropboxChanges({ cursor: first.cursor, fetchImpl: f.fetchImpl })).changes, false);
    f.change();
    assert.equal((await pollDropboxChanges({ cursor: first.cursor, fetchImpl: f.fetchImpl })).changes, true);
    const { data: changed } = await providerJson('dropbox', 'https://api.dropboxapi.com/2/files/list_folder/continue', { ...options, body: { cursor: first.cursor } });
    assert.equal(changed.entries.length, 1);
    const downloaded = await providerBytes('dropbox', 'https://content.dropboxapi.com/2/files/download', {
      ...options, headers: { ...headers, 'Dropbox-API-Arg': JSON.stringify({ path: `rev:${changed.entries[0].rev}` }) },
    });
    assert.ok(downloaded.data.length > 0, 'actual body read reached');
    const { data: quiet } = await providerJson('dropbox', 'https://api.dropboxapi.com/2/files/list_folder/continue', { ...options, body: { cursor: changed.cursor } });
    assert.deepEqual(quiet.entries, []);
    assert.equal(f.calls.filter(c => c.endpoint === 'files/download').length, 1);
  });
}

test('automatic root can select the whole team root while explicit home is preserved', async () => {
  const f = dropboxFixture();
  const selection = await resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: '', fetchImpl: f.fetchImpl });
  assert.deepEqual(selection.pathRoot, { '.tag': 'root', root: '200' });
  const explicit = await resolveDropboxPathRoot({ accessToken: 'synthetic', pathRoot: { '.tag': 'home' }, fetchImpl: f.fetchImpl });
  assert.deepEqual(explicit.pathRoot, { '.tag': 'home' });
  assert.equal(f.calls.length, 1, 'explicit configuration does not trigger discovery');
});

test('ambiguous folder paths reach both metadata decisions and read no body', async () => {
  const f = dropboxFixture({ ambiguous: true });
  await assert.rejects(resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: '/selected', fetchImpl: f.fetchImpl }), e => e.code === 'ambiguous_path');
  assert.equal(f.calls.filter(c => c.endpoint === 'files/get_metadata').length, 2);
  assert.equal(f.calls.filter(c => c.endpoint === 'files/download').length, 0);
});

test('permission failure is not treated as permission to search another root', async () => {
  const f = dropboxFixture(); let metadata = 0;
  await assert.rejects(resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: '/selected', fetchImpl: (url, init) => {
    if (url.endsWith('/files/get_metadata')) { metadata++; return Promise.resolve(Response.json({ error: { '.tag': 'no_permission' } }, { status: 403 })); }
    return f.fetchImpl(url, init);
  } }), e => e.code === 'no_permission');
  assert.equal(metadata, 1, 'the denied candidate was checked; no alternate-root retry');
});

test('official namespace syntax is exact; extra path-root fields cannot be injected', () => {
  assert.equal(JSON.parse(dropboxPathRootHeaders({ '.tag': 'namespace_id', namespace_id: 'ns:abc_1' })['Dropbox-API-Path-Root']).namespace_id, 'ns:abc_1');
  assert.throws(() => dropboxPathRootHeaders({ '.tag': 'root', root: ' 200' }));
  assert.throws(() => dropboxPathRootHeaders({ '.tag': 'home', root: '200' }));
});

test('masked cursor receipt follows the durable local cursor save, including a quiet check', async () => {
  const events = [], receipts = []; let stored = {}, window = 0;
  const fingerprint = 'a'.repeat(64);
  const run = () => runProviderConnector({ provider: 'dropbox', source: 'files', configurationFingerprint: fingerprint,
    dropboxScope: { path_root: 'root' }, now: () => new Date(NOW), runId: `synthetic_${window++}`,
    resolveAccess: async () => ({ accessToken: 'synthetic' }), loadState: () => stored,
    saveState: value => { events.push('saved'); stored = value; },
    sync: async () => ({ ...providerSyncResult({ provider: 'dropbox', documents: [], deletions: [], proposedCursor: 'opaque-local-cursor' }), provider_check_complete: true }),
    sendBatch: async () => assert.fail('a quiet check must not send documents'),
    listStoredFamilies: async () => new Set(),
    postReceipt: async (_b, _k, receipt) => { events.push(receipt.status); receipts.push(receipt); return receipt; },
  });
  await run(); await run();
  const ready = receipts.filter(r => r.status === 'ready');
  assert.equal(ready.length, 2);
  assert.deepEqual(events, ['indexing', 'saved', 'ready', 'indexing', 'saved', 'ready']);
  for (const receipt of ready) {
    assert.ok(normalizeDropboxConfiguration(receipt.dropbox_configuration));
    const value = dropboxConfigurationStorage(receipt.dropbox_configuration);
    assert.equal(maskedDropboxScope(value.scope).status, 'supported');
    assert.equal(dropboxCursorCustody(value.cursor), 'owner_machine');
    assert.doesNotMatch(JSON.stringify(value), /opaque-local-cursor/);
  }
});

test('failed local cursor save never publishes a masked cursor receipt', async () => {
  let saves = 0, syncs = 0; const receipts = [];
  await assert.rejects(runProviderConnector({ provider: 'dropbox', source: 'files', configurationFingerprint: 'a'.repeat(64),
    dropboxScope: { path_root: 'root' }, now: () => new Date(NOW),
    resolveAccess: async () => ({ accessToken: 'synthetic' }), loadState: () => ({}),
    saveState: () => { saves++; throw new Error('synthetic failed persistence'); },
    sync: async () => { syncs++; return providerSyncResult({ provider: 'dropbox', documents: [], deletions: [], proposedCursor: 'opaque' }); },
    sendBatch: async () => assert.fail('unexpected delivery'), listStoredFamilies: async () => new Set(),
    postReceipt: async (_b, _k, r) => { receipts.push(r); },
  }), /synthetic failed persistence/);
  assert.equal(syncs, 1); assert.equal(saves, 1);
  assert.equal(receipts.at(-1).status, 'error');
  assert.ok(receipts.every(r => !r.dropbox_configuration));
});

test('masked receipt schema rejects extra private data and malformed digest evidence', () => {
  const value = { version: 1, scope_fingerprint: 'a'.repeat(64), cursor_fingerprint: 'b'.repeat(64), path_root: 'root' };
  assert.ok(normalizeDropboxConfiguration(value));
  for (const bad of [{ ...value, path: '/private' }, { ...value, cursor_fingerprint: 'cursor' }, { ...value, path_root: 'auto' }, { ...value, version: 2 }]) {
    assert.equal(normalizeDropboxConfiguration(bad), null);
  }
});

test('automatic discovery shares the daily budget rather than starting another provider window', async () => {
  const f = dropboxFixture(); let clock = NOW;
  await assert.rejects(resolveDropboxPathRoot({ accessToken: 'synthetic', rootPath: '/selected', deadlineAt: NOW + 1000,
    nowMs: () => clock, fetchImpl: async (url, init) => { const r = await f.fetchImpl(url, init); clock += 1000; return r; },
  }), e => e.code === 'dropbox_budget_reached');
  assert.equal(f.calls.length, 1, 'account discovery ran and consumed the allowance');
  assert.equal(f.calls[0].endpoint, 'users/get_current_account');
});
