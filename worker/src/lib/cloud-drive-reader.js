/** Read-only Drive adapter. No writes, cursor commits, logging, token refresh or OCR.
 * The runner supplies readGoogleCloudToken bound to its consent environment.
 * A returned nextCursor is only a candidate: commit it after every item has an outcome.
 */
import { withFirstPartySourceProvenance } from './provenance-receipt.js';
import { documentDate } from './doc-date.js';
import { isLikelyBinary, textQuality } from './quality.js';

const ORIGIN = 'https://www.googleapis.com';
const BASE = '/drive/v3';
const LIMIT = 8 * 1024 * 1024;
const JSON_LIMIT = 1024 * 1024;
const TEXT_LIMIT = 1_000_000;
const TIMEOUT = 15_000;
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const EXPORTS = Object.freeze({
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': XLSX,
  'application/vnd.google-apps.presentation': 'text/plain',
});
const BINARY = new Set(['application/pdf', XLSX, 'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'message/rfc822']);
const TEXT = new Set(['text/plain', 'text/csv', 'text/markdown', 'application/json']);
const FIELDS = 'id,name,mimeType,size,createdTime,modifiedTime,trashed,parents,version';
const idOK = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const tokenOK = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\u0000-\u001f\u007f]/.test(value);
const retry = reason => ({ code: 'Retryable', reason });
const invalid = () => retry('invalid_response');
const notRead = (fileId, reason, folderProof) => ({ outcome: 'not_read', fileId, reason,
  preserveExisting: true, ...(folderProof ? { folderProof } : {}) });
const cancel = response => { if (response.body) void response.body.cancel().catch(() => {}); };
const rootsOK = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 100 &&
  ids.every(id => idOK(id) && id !== 'root') && new Set(ids).size === ids.length;

async function context(deps = {}) {
  if (typeof deps.readGoogleCloudToken !== 'function' || typeof deps.transport !== 'function') {
    return { code: 'TokenUnavailable' };
  }
  try {
    const token = await deps.readGoogleCloudToken();
    if (!token) return { code: 'TokenUnavailable' };
    const granted = typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : [];
    const allowed = ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/gmail.readonly'];
    if (!granted.includes(allowed[0]) || granted.some(scope => !allowed.includes(scope)) ||
        !tokenOK(token.access_token) || !Number.isSafeInteger(token.expires_at)) return { code: 'TokenUnavailable' };
    const now = (deps.now ?? Date.now)();
    if (!Number.isSafeInteger(now)) return { code: 'TokenUnavailable' };
    if (token.expires_at <= now) return { code: 'TokenExpired' };
    return { transport: deps.transport, accessToken: token.access_token };
  } catch { return { code: 'TokenUnavailable' }; }
}

async function bytes(response, limit) {
  if (Number(response.headers.get('Content-Length')) > limit) {
    cancel(response); return { code: 'TooLarge' };
  }
  if (!response.body) return invalid();
  const reader = response.body.getReader();
  const chunks = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { void reader.cancel().catch(() => {}); return { code: 'TooLarge' }; }
      chunks.push(value);
    }
    const data = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
    return { bytes: data };
  } finally { reader.releaseLock(); }
}
function parseJson(result) {
  if (result.code) return result.code === 'TooLarge' ? retry('response_too_large') : result;
  try { return { data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)) }; }
  catch { return invalid(); }
}
function retryAfter(response) {
  const value = response.headers.get('Retry-After');
  return value && (/^\d{1,15}$/.test(value) || /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value))
    ? { retryAfter: value } : {};
}
async function request(path, params, ctx, raw = false) {
  const url = new URL(BASE + path, ORIGIN);
  url.search = new URLSearchParams(params);
  const controller = new AbortController(); let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => {
    resolve(retry('timeout')); controller.abort();
  }, TIMEOUT); });
  const operation = async () => {
    const response = await ctx.transport(url.href, { method: 'GET', redirect: 'manual',
      headers: { Authorization: 'Bearer ' + ctx.accessToken }, signal: controller.signal });
    if (controller.signal.aborted) { cancel(response); return retry('timeout'); }
    if (response.redirected || response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) {
      cancel(response); return { code: 'Permanent', reason: 'redirect' };
    }
    if (response.ok) {
      const result = await bytes(response, raw ? LIMIT : JSON_LIMIT);
      return raw ? result : parseJson(result);
    }
    const status = response.status;
    if (status === 403) {
      const parsed = parseJson(await bytes(response, 32768));
      const reasons = parsed.data?.error?.errors;
      const reason = Array.isArray(reasons) && reasons.length === 1 ? reasons[0]?.reason : null;
      if (['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason)) return { code: 'RateLimited', ...retryAfter(response) };
      if (reason === 'exportSizeLimitExceeded') return { code: 'TooLarge' };
      if (['cannotDownloadFile', 'cannotExportFile', 'fileNotDownloadable', 'insufficientFilePermissions', 'appNotAuthorizedToFile'].includes(reason)) {
        return { code: 'FileUnavailable' };
      }
      return { code: 'PermissionDenied' };
    }
    cancel(response);
    if (status === 401) return { code: 'TokenExpired' };
    if (status === 404) return { code: 'FileUnavailable' };
    if (status === 410) return { code: 'CursorExpired' };
    if (status === 429) return { code: 'RateLimited', ...retryAfter(response) };
    return status === 408 || status >= 500 ? retry('provider_unavailable') : { code: 'Permanent', reason: 'provider_rejected_request' };
  };
  try { return await Promise.race([timeout, operation()]); }
  catch { return retry('transport_failure'); }
  finally { clearTimeout(timer); }
}
function validMetadata(file, id) {
  return file && file.id === id && typeof file.mimeType === 'string' && file.mimeType.length > 0 &&
    typeof file.trashed === 'boolean' && (Array.isArray(file.parents) && file.parents.every(idOK) ||
      file.mimeType === FOLDER && file.parents === undefined) &&
    typeof file.version === 'string' && /^\d{1,30}$/.test(file.version);
}
async function metadata(id, ctx) {
  const result = await request('/files/' + id, { fields: FIELDS, supportsAllDrives: 'true' }, ctx);
  if (result.code) return result;
  return validMetadata(result.data, id) ? { data: { ...result.data, parents: result.data.parents ?? [] } } : invalid();
}

/** Proof is local to a feed window or a single read. Never trust a persisted
 * positive/negative folder cache across ticks: a parent can move independently.
 */
async function prove(file, roots, ctx, cache = new Map()) {
  const pending = file.parents.map(id => ({ id, path: [] })); let visits = 0;
  while (pending.length) {
    const { id, path } = pending.shift();
    if (++visits > 32) return retry('folder_depth_limit');
    if (id === file.id || path.some(node => node.id === id)) return retry('folder_cycle');
    if (!cache.has(id)) cache.set(id, await metadata(id, ctx));
    const result = cache.get(id);
    if (result.code) return result.code === 'FileUnavailable' ? retry('folder_unavailable') : result;
    const parent = result.data;
    if (parent.mimeType !== FOLDER) return retry('invalid_folder');
    if (parent.trashed) continue;
    const next = [...path, { id, parents: [...parent.parents], version: parent.version }];
    if (roots.includes(id)) return { folderProof: { rootFolderId: id, path: next } };
    for (const parentId of parent.parents) pending.push({ id: parentId, path: next });
  }
  return { outcome: 'out_of_scope', fileId: file.id };
}
function sameFile(a, b) {
  return a.id === b.id && a.version === b.version && a.mimeType === b.mimeType &&
    a.trashed === b.trashed && JSON.stringify(a.parents) === JSON.stringify(b.parents);
}

export async function startCursor(deps) {
  const ctx = await context(deps); if (ctx.code) return ctx;
  const result = await request('/changes/startPageToken', { supportsAllDrives: 'true' }, ctx);
  if (result.code) return result;
  // Starting at now does not bootstrap the existing corpus. A baseline walk
  // belongs to the runner, never a silent replacement of an expired cursor.
  return tokenOK(result.data?.startPageToken) ? { startCursor: result.data.startPageToken, requiresBaseline: true } : invalid();
}

export async function listChanges({ cursor, approvedFolderIds, pageSize = 100 } = {}, deps) {
  if (!rootsOK(approvedFolderIds) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    return { code: 'Permanent', reason: 'invalid_scope_or_page_size' };
  }
  if (!tokenOK(cursor)) return { code: 'CursorExpired' };
  const roots = [...approvedFolderIds];
  const ctx = await context(deps); if (ctx.code) return ctx;
  const changes = [], cache = new Map(), seen = new Set([cursor]); let pageToken = cursor;
  for (let page = 0; page < 20; page++) {
    const result = await request('/changes', { pageToken, pageSize, includeRemoved: 'true',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS}))` }, ctx);
    if (result.code) return result;
    const data = result.data;
    if (!data || !Array.isArray(data.changes) || data.changes.length > pageSize) return invalid();
    for (const event of data.changes) {
      if (!idOK(event?.fileId) || event.removed !== undefined && typeof event.removed !== 'boolean') return invalid();
      if (event.removed === true) { changes.push(notRead(event.fileId, 'source_unavailable')); continue; }
      if (!validMetadata(event.file, event.fileId)) return invalid();
      // A folder move changes descendants without their own feed events. No
      // cursor can pass it until the runner has reconciled the subtree.
      if (event.file.mimeType === FOLDER) return retry('folder_reconciliation_required');
      const proof = await prove(event.file, roots, ctx, cache);
      if (proof.code) return proof;
      changes.push(proof.folderProof ? { fileId: event.fileId, outcome: 'changed', folderProof: proof.folderProof } : proof);
    }
    const hasNext = Object.hasOwn(data, 'nextPageToken'), hasEnd = Object.hasOwn(data, 'newStartPageToken');
    if (hasNext === hasEnd) return invalid();
    const next = hasNext ? data.nextPageToken : data.newStartPageToken;
    if (!tokenOK(next)) return invalid();
    if (!hasNext) return { changes, nextCursor: next };
    if (seen.has(next)) return invalid();
    seen.add(next); pageToken = next;
  }
  return retry('changes_page_limit');
}

export async function readFile(id, { approvedFolderIds, sourceName = 'drive' } = {}, deps) {
  if (!idOK(id) || !rootsOK(approvedFolderIds) || typeof sourceName !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(sourceName)) {
    return { code: 'Permanent', reason: 'invalid_identity_or_scope' };
  }
  const roots = [...approvedFolderIds];
  const ctx = await context(deps); if (ctx.code) return ctx;
  const result = await metadata(id, ctx);
  if (result.code) return result.code === 'FileUnavailable' ? notRead(id, 'file_unavailable') : result;
  const file = result.data;
  if (file.trashed) return notRead(id, 'trashed');
  const proof = await prove(file, roots, ctx);
  if (!proof.folderProof) return proof;
  const { folderProof } = proof;
  if (file.mimeType === FOLDER) return notRead(id, 'folder_metadata', folderProof);
  if (file.mimeType === SHORTCUT) return notRead(id, 'shortcut_not_followed', folderProof);
  const type = EXPORTS[file.mimeType] ?? file.mimeType;
  if (!TEXT.has(type) && !BINARY.has(type)) return notRead(id, 'unsupported_type', folderProof);
  if (file.size !== undefined && (typeof file.size !== 'string' || !/^\d{1,30}$/.test(file.size))) return invalid();
  if (file.size !== undefined && BigInt(file.size) > BigInt(LIMIT)) return notRead(id, 'download_limit', folderProof);
  const exported = Object.hasOwn(EXPORTS, file.mimeType);
  const raw = await request('/files/' + id + (exported ? '/export' : ''),
    exported ? { mimeType: type } : { alt: 'media', supportsAllDrives: 'true' }, ctx, true);
  if (raw.code) return raw.code === 'TooLarge' ? notRead(id, 'download_limit', folderProof)
    : raw.code === 'FileUnavailable' ? notRead(id, 'file_unavailable', folderProof) : raw;
  let content;
  try {
    if (TEXT.has(type)) {
      if (isLikelyBinary(raw.bytes)) return notRead(id, 'binary_content', folderProof);
      content = new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes).replace(/\r\n?/g, '\n').trim();
    } else {
      const { extractOwnerUpload } = await import('./upload-extract.js');
      // Images are excluded above. This call can never invoke private OCR.
      const extraction = await extractOwnerUpload({}, { mediaType: type, bytes: raw.bytes });
      if (extraction.metadata?.extraction_note) return notRead(id, 'extraction_incomplete', folderProof);
      content = extraction.content;
    }
  } catch (error) {
    return notRead(id, error?.code === 'owner_upload_pdf_needs_ocr' ? 'scanned_pdf' : 'extraction_failed', folderProof);
  }
  if (new TextEncoder().encode(content).byteLength > TEXT_LIMIT) return notRead(id, 'extracted_text_limit', folderProof);
  if (!textQuality(content).ok) return notRead(id, 'no_readable_text', folderProof);
  // A content fetch can race a file or parent move. Re-read the proof instead
  // of using the listing cache, and never emit an envelope on a changed proof.
  const latest = await metadata(id, ctx);
  if (latest.code) return latest;
  const fresh = await prove(latest.data, roots, ctx);
  if (fresh.code) return fresh;
  if (!sameFile(file, latest.data) || JSON.stringify(folderProof) !== JSON.stringify(fresh.folderProof)) return retry('file_or_scope_changed');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const dd = documentDate({ filename: typeof file.name === 'string' ? file.name : '', contentHead: content.slice(0, 1200) });
  const created = typeof file.createdTime === 'string' ? Date.parse(file.createdTime) : NaN;
  const occurred = dd.value ?? (Number.isFinite(created) ? created : null);
  // The shared extractor proves that some PDF text exists, not that every
  // page had a text layer. Keep the useful text without asserting full coverage.
  const pdfCoverageUnverified = type === 'application/pdf';
  const envelope = withFirstPartySourceProvenance({
    source_type: sourceName, source_id: id, title: typeof file.name === 'string' ? file.name : '', content,
    content_hash: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join(''),
    occurred_at: occurred === null ? null : new Date(occurred).toISOString(),
    date_source: dd.value ? dd.source : occurred === null ? 'none' : 'drive_created', date_reliable: dd.value ? dd.reliable : false,
    uri: ORIGIN + '/drive/v3/files/' + id,
    ...(pdfCoverageUnverified ? { partial_flags: { pdf_page_coverage_unverified: true } } : {}),
    metadata: { platform: 'drive', drive_id: id, mime: file.mimeType, extracted_as: type,
      ...(pdfCoverageUnverified ? { extraction_note: 'Text was extracted, but a text layer on every page was not verified; page coverage is missing.' } : {}),
      root_folder_ids: [folderProof.rootFolderId], parent_folder_id: file.parents[0] ?? null, folder_proof: folderProof },
  }, { textSource: 'native', textReliable: !pdfCoverageUnverified });
  return { outcome: 'ok', envelope, folderProof, ...(pdfCoverageUnverified ? { preserveExisting: true } : {}) };
}
