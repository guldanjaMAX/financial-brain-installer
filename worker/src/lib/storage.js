// D1 reports bytes on the same statements we already need. The paid
// database ceiling is decimal GB. Never carry one owner's sample to another.
export const D1_CAPACITY = 10_000_000_000;

// The last D1 page ends just short of 10 GB.
export const atStorageLimit = meta => meta?.size_after >= Math.floor(D1_CAPACITY / 4096) * 4096;

export function storagePercent(meta) {
  const bytes = meta?.size_after;
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  return atStorageLimit(meta) ? 100 : Math.floor(bytes * 100 / D1_CAPACITY);
}

export function storageLine(percent) {
  if (Number.isInteger(percent) && percent >= 85 && percent <= 100)
    return `Storage: ${percent}% full`;
}

export function storageWait(percent, work) {
  return percent >= 92 && ['first', 'history', 'photo'].includes(work);
}

export function storageHold(percent) {
  const line = storageLine(percent);
  return Object.assign(new Error(line), { code:'storage_wait', storagePercent:percent, ownerMessage:line, retryable:false });
}

export function refreshWork(row) {
  const history = ['gmail-history-v1','drive-history-v1'].includes(row.cursor_format);
  if (history || row.cursor_format === 'drive-refresh-v1' || row.cursor_format === 'outlook-delta-v1') {
    let cursor;
    try { cursor = JSON.parse(row.cursor); } catch { return null; } // adapter validates it
    // Promoted Drive cursors keep the history format for their change feed.
    if (history && !['ready','catchup'].includes(cursor?.phase)) return 'history';
    if (row.cursor_format === 'drive-refresh-v1' && ['start','walk'].includes(cursor?.phase) && !cursor.firstLoad) return 'first';
    if (row.cursor_format === 'outlook-delta-v1' && cursor?.links?.[cursor.folder] === null &&
        !cursor.rebaselines && cursor.links.every(link => link === null)) return 'first';
  }
  return 'current';
}

export const STORAGE_FULL = "Your Brain's storage is full. Nothing is lost. New records save again as soon as there is room.";
// developers.cloudflare.com/d1/observability/debug-d1/ (per-database limit)
// developers.cloudflare.com/durable-objects/platform/limits/ (SQLite error)
// The CLI also opens local SQLite files. Only the Worker's database
// boundary may treat a native SQLite FULL result (13) as remote storage.
export const isWorkerStorageFull = error => isStorageFull(error, { worker:true });

export function isStorageFull(error, { worker = false } = {}) {
  for (let e=error, depth=0; e && depth<5; e=e.cause, depth++) {
    if (e.code === 'ERR_SQLITE_ERROR') return worker && e.errcode === 13;
    if (e.code === 'storage_full' || e.code === 'SQLITE_FULL') return true;
    const text = typeof e === 'string' ? e : e.message ?? e.error;
    if (typeof text === 'string' && (text === STORAGE_FULL ||
        /\b(?:Exceeded maximum DB size|database or disk is full|SQLITE_FULL)\b/i.test(text))) return true;
  }
  return false;
}
