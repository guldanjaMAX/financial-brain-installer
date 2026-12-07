import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import test from 'node:test';
import * as XLSX from '@e965/xlsx';
import { listChanges, readFile, startCursor } from '../src/lib/cloud-drive-reader.js';

const now = 1_800_000_000_000;
const access = randomBytes(24).toString('hex');
const scope = 'https://www.googleapis.com/auth/drive.readonly';
const folderMime = 'application/vnd.google-apps.folder';
const docMime = 'application/vnd.google-apps.document';
const sheetMime = 'application/vnd.google-apps.spreadsheet';
const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const content = 'Synthetic document with enough readable words to verify complete extraction.';
const approvedFolderIds = ['approved'];
const folder = (id = 'approved', parents = []) => ({ id, parents, mimeType: folderMime, trashed: false, version: '1' });
const file = (extra = {}) => ({ id: 'file1', name: 'fixture.txt', parents: ['approved'],
  mimeType: 'text/plain', size: '80', trashed: false, version: '1',
  createdTime: '2026-01-02T00:00:00Z', modifiedTime: '2026-11-27T00:00:00Z', ...extra });
const json = value => Response.json(value);
function pdf(text = '', blankSecondPage = false) {
  const stream = text ? 'BT /F1 12 Tf 50 700 Td (' + text + ') Tj ET' : '';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream'];
  if (blankSecondPage) {
    objects[1] = '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 7 0 R >>',
      '<< /Length 0 >>\nstream\n\nendstream');
  }
  let data = '%PDF-1.4\n'; const offsets = [0];
  for (let i = 0; i < objects.length; i++) { offsets.push(data.length); data += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n'; }
  const start = data.length;
  data += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Root 1 0 R /Size ' + (objects.length + 1) + ' >>\nstartxref\n' + start + '\n%%EOF';
  return new TextEncoder().encode(data);
}
const options = { approvedFolderIds };
function fixture({ meta = file(), folders = { approved: folder() }, body = content, pages = [], token, fault } = {}) {
  const calls = []; let tokens = 0;
  const deps = {
    now: () => now,
    readGoogleCloudToken: async () => { tokens++; return token === undefined
      ? { access_token: access, expires_at: now + 60_000, scope } : token; },
    transport: async (href, init) => {
      const url = new URL(href); calls.push({ url, init });
      assert.equal(url.origin, 'https://www.googleapis.com');
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'manual');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + access);
      if (fault) { const response = await fault(url, calls.length); if (response) return response; }
      if (url.pathname === '/drive/v3/changes/startPageToken') return json({ startPageToken: 'start' });
      if (url.pathname === '/drive/v3/changes') return pages.shift() ?? json({ changes: [], newStartPageToken: 'end' });
      if (url.pathname.endsWith('/export') || url.searchParams.get('alt') === 'media') return new Response(body);
      const id = url.pathname.split('/').at(-1);
      return json(id === meta.id ? meta : folders[id]);
    },
  };
  return { deps, calls, tokens: () => tokens };
}
const read = f => readFile('file1', options, f.deps);
const list = f => listChanges({ cursor: 'start', ...options }, f.deps);
const mediaCalls = f => f.calls.filter(c => c.url.pathname.endsWith('/export') || c.url.searchParams.get('alt') === 'media');
const noCursor = result => assert.equal(Object.hasOwn(result, 'nextCursor'), false);
const notRead = (result, reason) => {
  assert.equal(result.outcome, 'not_read'); assert.equal(result.reason, reason);
  assert.equal(result.preserveExisting, true); assert.equal(Object.hasOwn(result, 'envelope'), false);
};

test('read-only token is opened once, file identity and hash are stable, scope proof is retained', async () => {
  const f = fixture(); const result = await read(f);
  assert.equal(f.tokens(), 1); assert.equal(mediaCalls(f).length, 1);
  assert.equal(result.outcome, 'ok');
  assert.equal(result.envelope.source_type, 'drive'); assert.equal(result.envelope.source_id, 'file1');
  assert.equal(result.envelope.content, content);
  assert.equal(result.envelope.content_hash, createHash('sha256').update(content).digest('hex'));
  assert.equal(result.envelope.occurred_at, '2026-01-02T00:00:00.000Z');
  assert.equal(result.envelope.date_reliable, false);
  assert.equal(result.folderProof.rootFolderId, 'approved');
  assert.deepEqual(result.folderProof.path.map(p => p.id), ['approved']);
  assert.equal(JSON.stringify(result).includes(access), false);
});

test('native Docs export text and Sheets export all worksheets as XLSX', async () => {
  const book = XLSX.utils.book_new();
  for (const label of ['First', 'Second']) XLSX.utils.book_append_sheet(book,
    XLSX.utils.aoa_to_sheet([['Category', 'Amount'], [label, 125]]), label);
  const bytes = new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
  for (const [mime, body, exported] of [[docMime, content, 'text/plain'], [sheetMime, bytes, xlsxMime]]) {
    const f = fixture({ meta: file({ mimeType: mime, size: undefined }), body });
    const result = await read(f); assert.equal(result.outcome, 'ok');
    assert.equal(mediaCalls(f).length, 1);
    assert.equal(mediaCalls(f)[0].url.searchParams.get('mimeType'), exported);
    if (mime === sheetMime) {
      assert.match(result.envelope.content, /Sheet: First/); assert.match(result.envelope.content, /Sheet: Second/);
    }
  }
});

test('text PDF is read; scanned PDF has a named not-read outcome', async () => {
  const source = pdf(content);
  const f = fixture({ meta: file({ mimeType: 'application/pdf' }), body: source });
  const result = await read(f); assert.equal(mediaCalls(f).length, 1); assert.equal(result.outcome, 'ok');
  const scanned = pdf();
  const s = fixture({ meta: file({ mimeType: 'application/pdf' }), body: scanned });
  notRead(await read(s), 'scanned_pdf'); assert.equal(mediaCalls(s).length, 1);
});

test('outside folders are skipped before any content fetch, while approved descendants are read', async () => {
  const f = fixture({ meta: file({ parents: ['outside'] }), folders: { outside: folder('outside') } });
  assert.equal((await read(f)).outcome, 'out_of_scope');
  assert.equal(f.calls.length, 2); assert.equal(mediaCalls(f).length, 0);
  const green = fixture({ meta: file({ parents: ['nested'] }), folders: {
    nested: folder('nested', ['approved']), approved: folder(),
  } });
  const result = await read(green); assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.folderProof.path.map(p => p.id), ['nested', 'approved']);
});

test('scope cycles, incomplete metadata, unavailable roots and deep paths never prove scope', async () => {
  const cases = [
    { folders: { approved: folder('wrong') } },
    { folders: { approved: { ...folder(), trashed: true } } },
    { meta: file({ parents: ['loop'] }), folders: { loop: folder('loop', ['loop']) } },
    { folders: { approved: { ...folder(), version: undefined } } },
    { meta: file({ parents: undefined }) },
    { meta: file({ parents: ['node0'] }), folders: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['node'+i, folder('node'+i, ['node'+(i+1)])])) },
  ];
  for (const input of cases) {
    const f = fixture(input); const result = await read(f);
    assert.ok(f.calls.length > 0); assert.ok(result.code || result.outcome === 'out_of_scope');
    assert.equal(mediaCalls(f).length, 0); assert.equal(Object.hasOwn(result, 'envelope'), false);
  }
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('shortcuts, unsupported files and files over 8 MiB have named outcomes without fetching bytes', async () => {
  for (const [extra, reason] of [
    [{ size: String(10 * 1024 * 1024) }, 'download_limit'],
    [{ mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'outside' } }, 'shortcut_not_followed'],
    [{ mimeType: 'image/png' }, 'unsupported_type'],
    [{ mimeType: folderMime }, 'folder_metadata'],
    [{ trashed: true }, 'trashed'],
  ]) {
    const f = fixture({ meta: file(extra) }); notRead(await read(f), reason);
    assert.ok(f.calls.length > 0); assert.equal(mediaCalls(f).length, 0);
  }
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('stream cap applies with missing or dishonest Content-Length', async () => {
  for (const headers of [{}, { 'Content-Length': '1' }]) {
    let cancelled = 0;
    const f = fixture({ fault: url => url.searchParams.get('alt') === 'media' ? new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(8 * 1024 * 1024 + 1)); }, cancel() { cancelled++; },
    }), { headers }) : null });
    notRead(await read(f), 'download_limit'); assert.equal(mediaCalls(f).length, 1); assert.equal(cancelled, 1);
  }
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('changed file or moved ancestor during content read withholds the envelope', async () => {
  for (const ancestor of [false, true]) {
    const meta = file(); const root = folder();
    const f = fixture({ meta, folders: { approved: root }, fault: url => {
      if (url.searchParams.get('alt') === 'media') { (ancestor ? root : meta).version = '2'; }
    } });
    const result = await read(f); assert.equal(mediaCalls(f).length, 1);
    assert.deepEqual(result, { code: 'Retryable', reason: 'file_or_scope_changed' });
    assert.equal(Object.hasOwn(result, 'envelope'), false);
  }
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('changes pages keep every event, cheap-skip repeated outsiders, and expose a cursor only at the end', async () => {
  const f = fixture({ folders: { outside: folder('outside'), approved: folder() }, pages: [
    json({ changes: [{ fileId: 'file1', file: file() }, { fileId: 'other1', file: file({ id: 'other1', parents: ['outside'] }) }], nextPageToken: 'page2' }),
    json({ changes: [{ fileId: 'other2', file: file({ id: 'other2', parents: ['outside'] }) }, { fileId: 'gone', removed: true }], newStartPageToken: 'end' }),
  ] });
  const result = await list(f); assert.equal(f.tokens(), 1); assert.equal(result.nextCursor, 'end');
  assert.deepEqual(result.changes.map(c => c.outcome), ['changed', 'out_of_scope', 'out_of_scope', 'not_read']);
  notRead(result.changes[3], 'source_unavailable');
  assert.equal(f.calls.filter(c => c.url.pathname.endsWith('/outside')).length, 1);
  assert.equal(mediaCalls(f).length, 0);
  assert.equal(f.calls.filter(c => c.url.pathname === '/drive/v3/changes').length, 2);
});

test('later page failure, malformed event or page token never advances a cursor', async () => {
  for (const last of [new Response(null, { status: 503 }), json({ changes: [{}], newStartPageToken: 'end' }),
    json({ changes: [], nextPageToken: 'page2' }), json({ newStartPageToken: 'end' }),
    json({ changes: [], nextPageToken: 'page3', newStartPageToken: 'end' }),
    json({ changes: [{ fileId: 'file1', file: file({ id: 'wrong' }) }], newStartPageToken: 'end' })]) {
    const f = fixture({ pages: [json({ changes: [], nextPageToken: 'page2' }), last] });
    const result = await list(f); assert.ok(result.code); noCursor(result);
    assert.equal(f.calls.length, 2);
  }
  const f = fixture(); assert.equal((await list(f)).nextCursor, 'end'); assert.equal(f.calls.length, 1);
});

test('a folder event returns a candidate feed token and an explicit descendant obligation', async () => {
  const f = fixture({ pages: [json({ changes: [{ fileId: 'approved', file: folder() }], newStartPageToken: 'end' })] });
  // A move may have no child events. The reader hands off the folder identity
  // so the runner can save its review atomically with the candidate token.
  assert.deepEqual(await list(f), {
    changes: [{ fileId: 'approved', outcome: 'folder' }], nextCursor: 'end',
  });
  assert.equal(f.calls.length, 1, 'feed metadata alone cannot admit or remove descendants');
  assert.equal((await list(fixture())).nextCursor, 'end');
});

test('rate limits, retry-after, revoked sign-in and expired feed tokens are typed without provider text', async () => {
  for (const [status, expected] of [[401, { code: 'TokenExpired' }], [410, { code: 'CursorExpired' }],
    [429, { code: 'RateLimited', retryAfter: '7' }], [503, { code: 'Retryable', reason: 'provider_unavailable' }]]) {
    const f = fixture({ pages: [new Response(access, { status, headers: { 'Retry-After': '7' } })] });
    assert.deepEqual(await list(f), expected); assert.equal(f.calls.length, 1);
  }
  for (const reason of ['rateLimitExceeded', 'userRateLimitExceeded']) {
    const f = fixture({ pages: [json({})], fault: () => new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status: 403 }) });
    assert.deepEqual(await list(f), { code: 'RateLimited' }); assert.equal(f.calls.length, 1);
  }
  const denied = fixture({ fault: () => new Response(access, { status: 403 }) });
  assert.deepEqual(await list(denied), { code: 'PermissionDenied' }); assert.equal(denied.calls.length, 1);
  assert.equal((await list(fixture())).nextCursor, 'end');
});

test('missing, expired, broad-scope and unopenable tokens produce no provider request', async () => {
  for (const token of [null, { access_token: access, expires_at: now, scope },
    { access_token: access, expires_at: now + 60_000, scope: scope + ' https://www.googleapis.com/auth/drive' }]) {
    const f = fixture({ token }); const result = await list(f);
    assert.ok(result.code); assert.equal(f.tokens(), 1); assert.equal(f.calls.length, 0); noCursor(result);
  }
  const f = fixture(); f.deps.readGoogleCloudToken = async () => { throw new Error(access); };
  assert.deepEqual(await list(f), { code: 'TokenUnavailable' }); assert.equal(f.calls.length, 0);
  assert.equal((await list(fixture())).nextCursor, 'end');
});

test('404 and removed changes preserve prior content and cannot claim source deletion', async () => {
  const f = fixture({ fault: () => new Response(null, { status: 404 }) });
  notRead(await read(f), 'file_unavailable'); assert.equal(f.calls.length, 1);
  const l = fixture({ pages: [json({ changes: [{ fileId: 'file1', removed: true }], newStartPageToken: 'end' })] });
  notRead((await list(l)).changes[0], 'source_unavailable'); assert.equal(l.calls.length, 1);
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('redirect and transport exceptions are sanitized without contacting a second origin', async () => {
  for (const fault of [() => Response.redirect('https://outside.invalid/', 302), () => { throw new Error(access); }]) {
    const f = fixture({ fault }); const result = await list(f);
    assert.ok(result.code); assert.equal(f.calls.length, 1); assert.equal(JSON.stringify(result).includes(access), false); noCursor(result);
  }
  assert.equal((await list(fixture())).nextCursor, 'end');
});

test('strict input checks do not trim or normalize identity and valid inputs reach provider', async () => {
  for (const roots of [[], [' approved'], ['approved '], ['root'], ['approved', 'approved']]) {
    const f = fixture(); const result = await readFile('file1', { approvedFolderIds: roots }, f.deps);
    assert.equal(result.code, 'Permanent'); assert.equal(f.calls.length, 0);
  }
  const f = fixture(); assert.equal((await readFile('file1 ', options, f.deps)).code, 'Permanent'); assert.equal(f.calls.length, 0);
  assert.equal((await read(fixture())).outcome, 'ok');
});

test('start cursor is explicit, read only, and does not claim existing files were read', async () => {
  const f = fixture(); assert.deepEqual(await startCursor(f.deps), { startCursor: 'start', requiresBaseline: true });
  assert.equal(f.calls.length, 1); assert.equal(f.tokens(), 1);
});


test('root folder metadata may omit parents but file metadata cannot', async () => {
  const root = folder(); delete root.parents;
  const f = fixture({ folders: { approved: root } });
  assert.equal((await read(f)).outcome, 'ok'); assert.equal(mediaCalls(f).length, 1);
  const outside = fixture({ meta: file({ parents: ['outside'] }), folders: { outside: { ...root, id: 'outside' } } });
  assert.equal((await read(outside)).outcome, 'out_of_scope'); assert.equal(outside.calls.length, 2);
});


test('PDF text extraction does not claim every page was read when page coverage is unproved', async () => {
  const f = fixture({ meta: file({ mimeType: 'application/pdf' }), body: pdf(content, true) });
  const result = await read(f);
  assert.equal(mediaCalls(f).length, 1); assert.equal(result.outcome, 'ok');
  assert.match(result.envelope.content, /Synthetic document/);
  assert.equal(result.envelope.text_reliable, false);
  assert.equal(result.preserveExisting, true);
  assert.equal(result.envelope.partial_flags.pdf_page_coverage_unverified, true);
  assert.match(result.envelope.metadata.extraction_note, /every page/);
  assert.equal((await read(fixture())).envelope.text_reliable, true);
});
