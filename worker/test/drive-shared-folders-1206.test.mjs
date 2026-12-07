import test from 'node:test';
import assert from 'node:assert/strict';
import { listFolder, readFile, listChanges } from '../src/lib/cloud-drive-reader.js';
import { createDriveProducer, initialDriveCursor, parseDriveScope } from '../src/lib/drive-refresh.js';

// Every provider call terminates here. These are API-contract simulations, not
// proof of a Workspace administrator's policy or Google's event delivery.
globalThis.fetch = async () => { throw new Error('Network disabled by offline probe'); };
const epoch = Date.parse('2026-12-06T12:00:00Z');
const scope = 'https://www.googleapis.com/auth/drive.readonly';
const folderMime = 'application/vnd.google-apps.folder';
const root = 'external_root';
const folder = (id, parents = []) => ({ id, name: 'Synthetic folder', parents,
  mimeType: folderMime, trashed: false, version: '1' });
const item = (id, parents = [root], version = '1') => ({ id, parents, version,
  name: 'Synthetic document', mimeType: 'text/plain', trashed: false,
  createdTime: '2026-01-01T00:00:00Z', modifiedTime: '2026-12-06T12:00:00Z' });
const text = version => `Synthetic evidence for revision ${version}. The approved project has a scheduled review and a recorded decision with supporting details.`;
function fixture() {
  const files = new Map([folder(root), folder('nested', [root]),
    item('existing'), item('nested_item', ['nested'])].map(f => [f.id, f]));
  const children = new Map([[root, ['existing', 'nested']], ['nested', ['nested_item']]]);
  const feeds = new Map([['before', { changes: [], newStartPageToken: 'after' }]]);
  const calls = [];
  let denied = false, incomplete = false;
  const deps = {
    now: () => epoch,
    readGoogleCloudToken: async () => ({ access_token: 'synthetic_token', scope, expires_at: epoch + 60000 }),
    transport: async (href, init) => {
      const u = new URL(href); calls.push(u);
      assert.equal(u.origin, 'https://www.googleapis.com');
      assert.equal(init.method, 'GET');
      if (u.pathname.endsWith('/startPageToken')) return Response.json({ startPageToken: 'before' });
      if (u.pathname.endsWith('/changes')) {
        assert.ok(feeds.has(u.searchParams.get('pageToken')), 'expected feed decision reached');
        return Response.json(feeds.get(u.searchParams.get('pageToken')));
      }
      if (u.pathname.endsWith('/files')) {
        const match = u.searchParams.get('q')?.match(/^'([^']+)' in parents and trashed = false$/);
        assert.ok(match, 'enumerates an exact approved parent, never all visible files');
        assert.notEqual(match[1], 'root', 'shared root is not in the recipient My Drive');
        const ids = children.get(match[1]) ?? [];
        const offset = Number(u.searchParams.get('pageToken') ?? 0);
        return Response.json({ files: ids[offset] ? [files.get(ids[offset])] : [],
          ...(offset + 1 < ids.length ? { nextPageToken: String(offset + 1) } : {}),
          ...(incomplete ? { incompleteSearch: true } : {}) });
      }
      const id = u.pathname.split('/').at(-1);
      assert.ok(files.has(id), 'all metadata and content IDs belong to the synthetic fixture');
      if (u.searchParams.get('alt') === 'media') return new Response(text(files.get(id).version));
      if (denied && id === root) return Response.json({ error: {} }, { status: 403 });
      return Response.json(files.get(id));
    },
  };
  return { deps, calls, files, feeds, children,
    deny: () => { denied = true; }, incomplete: () => { incomplete = true; } };
}
const options = { approvedFolderIds: [root] };
const contentCalls = h => h.calls.filter(u => u.searchParams.has('alt') || u.pathname.endsWith('/export'));

test('exact externally shared folder ID is accepted and listed outside My Drive', async () => {
  const parsed = parseDriveScope(JSON.stringify({ root_folder_ids: [root] }));
  assert.deepEqual(parsed.roots, [root]);
  const h = fixture();
  const page = await listFolder({ folderId: root }, h.deps);
  assert.equal(page.entry.id, 'existing');
  assert.equal(page.nextPageToken, '1');
  const listing = h.calls.find(u => u.pathname.endsWith('/files'));
  assert.ok(listing, 'listing decision reached');
  assert.equal(listing.searchParams.get('supportsAllDrives'), 'true');
  assert.equal(listing.searchParams.get('includeItemsFromAllDrives'), 'true');
  assert.equal(listing.searchParams.has('corpora'), false, 'cloud reader uses Google default user corpus');
});

test('production producer walks existing shared-folder descendants before delta', async () => {
  const h = fixture();
  const producer = createDriveProducer({ source: 'drive', scope: { roots: [root], excluded: [] },
    readToken: h.deps.readGoogleCloudToken, now: h.deps.now });
  let cursor = initialDriveCursor();
  const imported = [];
  for (let n = 0; n < 10; n++) {
    const result = await producer.nextProposal({ cursor, budget: { page() {}, request: h.deps.transport } });
    cursor = result.nextCursor;
    if (result.proposal.read?.outcome === 'ok') imported.push(result.proposal.read.envelope.source_id);
    if (result.complete) break;
  }
  assert.deepEqual(imported, ['existing', 'nested_item']);
  assert.equal(JSON.parse(cursor).phase, 'delta');
  assert.equal(JSON.parse(cursor).feed, 'after');
  assert.equal(contentCalls(h).length, 2);
  assert.ok(h.calls[0].pathname.endsWith('/startPageToken'), 'watermark captured before baseline');
});

for (const [id, version] of [['added_later', '1'], ['existing', '2']]) {
  test(`delta and actual reader accept ${id === 'existing' ? 'an edited' : 'a new'} shared child`, async () => {
    const h = fixture(); const entry = item(id, [root], version); h.files.set(id, entry);
    h.feeds.set('before', { changes: [{ fileId: id, file: entry }], newStartPageToken: 'after' });
    const page = await listChanges({ cursor: 'before', ...options }, h.deps);
    assert.equal(page.changes[0].outcome, 'changed');
    assert.equal(page.nextCursor, 'after');
    const result = await readFile(id, options, h.deps);
    assert.equal(result.outcome, 'ok');
    assert.equal(result.envelope.content, text(version));
    assert.equal(result.folderProof.rootFolderId, root);
    const feed = h.calls.find(u => u.pathname.endsWith('/changes'));
    assert.ok(feed, 'change decision reached');
    assert.equal(feed.searchParams.has('restrictToMyDrive'), false);
    assert.equal(feed.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(contentCalls(h).length, 1);
  });
}

test('a shortcut is encountered but never used to authorize its target', async () => {
  const h = fixture(); h.files.set('shortcut', { ...item('shortcut'),
    mimeType: 'application/vnd.google-apps.shortcut',
    shortcutDetails: { targetId: 'outside_target', targetMimeType: folderMime } });
  const result = await readFile('shortcut', options, h.deps);
  assert.equal(result.reason, 'shortcut_not_followed');
  assert.ok(h.calls.some(u => u.pathname.endsWith('/shortcut')), 'shortcut decision reached');
  assert.equal(h.calls.some(u => u.pathname.endsWith('/outside_target')), false);
  assert.equal(contentCalls(h).length, 0);
});

test('root permission denial reaches metadata and cannot read document bytes', async () => {
  const h = fixture(); h.deny();
  const result = await readFile('existing', options, h.deps);
  assert.equal(result.outcome, 'not_read');
  assert.equal(result.reason, 'permission_denied');
  assert.ok(h.calls.some(u => u.pathname.endsWith('/' + root)), 'permission decision reached');
  assert.equal(contentCalls(h).length, 0);
});

test('incomplete enumeration reaches listing but supplies no successful page', async () => {
  const h = fixture(); h.incomplete();
  const result = await listFolder({ folderId: root }, h.deps);
  assert.equal(result.code, 'Retryable');
  assert.equal(Object.hasOwn(result, 'nextPageToken'), false);
  assert.ok(h.calls.some(u => u.pathname.endsWith('/files')), 'incomplete-list decision reached');
});

test('a folder-change proposal carries an incomplete obligation and leaves later feed work reachable', async () => {
  const h = fixture(); const newFolder = folder('new_folder', [root]);
  const later = item('later');
  h.files.set(newFolder.id, newFolder);
  h.files.set(later.id, later);
  h.feeds.set('before', { changes: [{ fileId: newFolder.id, file: newFolder }], nextPageToken: 'later' });
  h.feeds.set('later', { changes: [{ fileId: later.id, file: later }], newStartPageToken: 'after' });
  const cursor = JSON.stringify({ ...JSON.parse(initialDriveCursor()), phase: 'delta', feed: 'before' });
  const producer = createDriveProducer({ source: 'drive', scope: { roots: [root], excluded: [] },
    readToken: h.deps.readGoogleCloudToken, now: h.deps.now });
  const budget = { page() {}, request: h.deps.transport };
  const result = await producer.nextProposal({ cursor, budget });
  assert.equal(result.proposal.from, cursor);
  assert.equal(result.complete, false);
  assert.deepEqual(result.proposal.page.changes, [{ fileId: newFolder.id, outcome: 'folder' }]);
  assert.equal(JSON.parse(result.nextCursor).feed, 'later');
  assert.equal(contentCalls(h).length, 0);
  const following = await producer.nextProposal({ cursor: result.nextCursor, budget });
  assert.equal(following.proposal.read.envelope.source_id, 'later');
  assert.equal(JSON.parse(following.nextCursor).feed, 'after');
});
