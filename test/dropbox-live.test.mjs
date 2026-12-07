import assert from 'node:assert/strict';
import test from 'node:test';
import { syncDropbox } from '../connectors/dropbox.mjs';
import { normalizeProviderResult, runProviderConnector } from '../connectors/provider-runtime.mjs';
import { PROVIDER_FILE_MAX_BYTES } from '../connectors/provider-file.mjs';

const body = 'The reviewed project plan records delivery dates, approved costs, and the next milestone.';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const file = (path, extras = {}) => ({ '.tag': 'file', path_lower: path, name: path.split('/').at(-1),
  id: `id:${path}`, rev: 'a1', size: body.length, ...extras });
const deleted = path => ({ '.tag': 'deleted', path_lower: path });
function fixture(pages, download = () => new Response(body)) {
  const calls = { lists: [], downloads: [] };
  return { calls, options: { accessToken: 'synthetic', rootPath: '/selected', fetchImpl: async (url, init) => {
    if (url.includes('files/list_folder')) {
      calls.lists.push(JSON.parse(init.body));
      assert.ok(pages.length, 'unexpected list request');
      return json(pages.shift());
    }
    calls.downloads.push(JSON.parse(init.headers['Dropbox-API-Arg']));
    return download(init);
  } } };
}
const page = (entries, cursor = 'next', has_more = false) => ({ entries, cursor, has_more });

test('oversized and unsupported files remain named coverage gaps without body downloads', async () => {
  const f = fixture([page([file('/selected/large.pdf', { size: PROVIDER_FILE_MAX_BYTES + 1 }),
    file('/selected/movie.mp4'), file('/selected/plan.txt')])], init => {
      const arg = JSON.parse(init.headers['Dropbox-API-Arg']);
      return arg.path.includes('large') ? new Response(new Uint8Array(PROVIDER_FILE_MAX_BYTES + 1)) : new Response(body);
    });
  const result = await syncDropbox(f.options);
  assert.equal(f.calls.lists.length, 1);
  assert.equal(result.documents.length, 1);
  assert.equal(f.calls.downloads.length, 1);
  assert.equal(result.snapshot_source_ids.length, 3);
  assert.equal(result.cursor_can_advance, false);
  assert.match(result.warnings.join(' '), /file_too_large/);
});

test('stream byte overflow without a size declaration does not discard readable siblings', async () => {
  let downloads = 0;
  const f = fixture([page([file('/selected/large.txt', { size: undefined }), file('/selected/plan.txt')])],
    () => ++downloads === 1 ? new Response(new Uint8Array(PROVIDER_FILE_MAX_BYTES + 1)) : new Response(body));
  const result = await syncDropbox(f.options);
  assert.equal(downloads, 2);
  assert.equal(result.documents.length, 1);
  assert.equal(result.cursor_can_advance, false);
});

test('pagination keeps the last observation of a repeated path and pins its revision', async () => {
  const f = fixture([page([file('/selected/plan.txt')], 'p2', true),
    page([file('/selected/plan.txt', { rev: 'a2' })])]);
  const result = normalizeProviderResult('dropbox', await syncDropbox(f.options));
  assert.equal(f.calls.lists.length, 2);
  assert.deepEqual(f.calls.lists[1], { cursor: 'p2' });
  assert.equal(f.calls.downloads.length, 1);
  assert.deepEqual(f.calls.downloads[0], { path: 'rev:a2' });
  assert.equal(result.documents[0].metadata.revision, 'a2');
});

for (const [label, entries, live] of [
  ['file then deletion', [file('/selected/plan.txt'), deleted('/selected/plan.txt')], false],
  ['deletion then file', [deleted('/selected/plan.txt'), file('/selected/plan.txt')], true],
]) test(label + ' resolves in provider order', async () => {
  const f = fixture([page(entries)]);
  const result = normalizeProviderResult('dropbox', await syncDropbox(f.options));
  assert.equal(f.calls.lists.length, 1);
  assert.equal(result.documents.length, live ? 1 : 0);
  assert.equal(result.deletions.length, live ? 0 : 1);
  assert.equal(f.calls.downloads.length, live ? 1 : 0);
});

test('deleted parent discards earlier child observations but retains recreated children', async () => {
  const f = fixture([page([file('/selected/old.txt'), deleted('/selected'), file('/selected/new.txt')])]);
  const result = await syncDropbox(f.options);
  assert.equal(f.calls.lists.length, 1);
  assert.deepEqual(result.snapshot_source_ids, ['path:/selected/new.txt']);
  assert.equal(result.documents.length, 1);
});

for (const malformed of [{ cursor: 'bad', has_more: false },
  { entries: [], cursor: 'bad' }, page([{ '.tag': 'file', name: 'lost.txt' }])]) {
  test('malformed inventory cannot authorize snapshot absence: ' + JSON.stringify(malformed), async () => {
    const f = fixture([malformed]);
    await assert.rejects(syncDropbox(f.options), error => error.code === 'invalid_inventory');
    assert.equal(f.calls.lists.length, 1);
    assert.equal(f.calls.downloads.length, 0);
  });
}

test('non-downloadable files are inventoried and keep coverage incomplete', async () => {
  const f = fixture([page([file('/selected/cloud.txt', { is_downloadable: false })])]);
  const result = await syncDropbox(f.options);
  assert.equal(f.calls.lists.length, 1);
  assert.equal(f.calls.lists[0].path, '/selected');
  assert.equal(f.calls.lists[0].include_non_downloadable_files, true);
  assert.equal(f.calls.downloads.length, 0);
  assert.equal(result.cursor_can_advance, false);
  assert.match(result.warnings[0], /not_downloadable/);
});

test('folder tombstones reach an exact review plan for descendants, without deleting or saving a cursor', async () => {
  const f = fixture([page([deleted('/selected/gone'), file('/selected/gone/recreated.txt')])]);
  let plan = null, inventoryCalls = 0, saves = 0, removals = 0, sends = 0;
  const receipts = [];
  await assert.rejects(runProviderConnector({
    provider: 'dropbox', source: 'files', configurationFingerprint: 'fixture',
    runId: 'sync_fixture', now: () => new Date('2026-12-06T12:00:00Z'),
    resolveAccess: async () => ({ accessToken: 'synthetic' }),
    loadState: () => ({ configuration_fingerprint: 'fixture', cursor: 'old' }),
    saveState: () => saves++,
    sync: ({ cursor }) => syncDropbox({ ...f.options, cursor }),
    postReceipt: async (_b, _k, receipt) => receipts.push(receipt),
    listStoredFamilies: async () => { inventoryCalls++; return new Set([
      'files:path:/selected/gone/old.txt', 'files:path:/selected/gone/deep/old.txt',
      'files:path:/selected/gone/recreated.txt', 'files:path:/selected/goneish/keep.txt',
    ]); },
    sendBatch: async ({ docs }) => { sends++; return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'updated' })) }; },
    removeDocuments: async () => { removals++; },
    reviewRemovals: async review => { plan = review; throw Object.assign(new Error('review'), { code: 'provider_removal_review_required' }); },
  }), error => error.code === 'provider_removal_review_required');
  assert.equal(f.calls.lists.length, 1);
  assert.equal(inventoryCalls, 1);
  assert.equal(sends, 1);
  assert.ok(plan, 'exact review decision reached');
  assert.deepEqual(plan.uids.sort(), ['files:path:/selected/gone/deep/old.txt', 'files:path:/selected/gone/old.txt']);
  assert.equal(saves, 0);
  assert.equal(removals, 0);
  assert.equal(receipts.at(-1).status, 'error');
});

test('provider rate failure reaches the request and is not converted to a content gap', async () => {
  let attempts = 0;
  await assert.rejects(syncDropbox({ accessToken: 'synthetic', fetchImpl: async () => {
    attempts++; return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
  } }), error => error.outcome.kind === 'retryable');
  assert.equal(attempts, 1);
});

test('92,900 metadata entries paginate without downloading unsupported bodies or widening the selected root', async () => {
  const count = 92_900;
  const pages = [];
  for (let start = 0; start < count; start += 2000) {
    const end = Math.min(count, start + 2000);
    pages.push(page(Array.from({ length: end - start }, (_, i) => file(`/selected/item-${start + i}.bin`)),
      `page-${end}`, end < count));
  }
  const f = fixture(pages);
  const result = await syncDropbox(f.options);
  assert.equal(f.calls.lists.length, 47);
  assert.equal(f.calls.lists[0].path, '/selected');
  assert.ok(f.calls.lists.slice(1).every(request => Object.keys(request).join() === 'cursor'));
  assert.equal(f.calls.downloads.length, 0);
  assert.equal(result.snapshot_source_ids.length, count);
  assert.equal(result.cursor_can_advance, false);
  assert.match(result.warnings[0], /^92900 Dropbox/);
});

test('Unicode path fallback uses an ASCII-safe Dropbox argument header', async () => {
  let header;
  const f = fixture([page([file('/selected/caf\u00e9.txt', { id: undefined, rev: undefined })])], init => {
    header = init.headers['Dropbox-API-Arg']; return new Response(body);
  });
  const result = await syncDropbox(f.options);
  assert.equal(f.calls.downloads.length, 1);
  assert.match(header, /\\u00e9/);
  assert.ok(!/[^\x00-\x7e]/u.test(header));
  assert.equal(result.documents.length, 1);
});
