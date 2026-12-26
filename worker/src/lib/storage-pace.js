// A daily sample uses the existing (source_name, at) index. The reserved
// name cannot be a connector. Keep only sizes and counts by public kind.
import { atStorageLimit, D1_CAPACITY } from './storage.js';

const DAY = 86400000;
const labels = {
  gmail:'Gmail', drive:'Google Drive', calendar:'Google Calendar', microsoft:'Microsoft 365',
  outlook:'Outlook', 'outlook-calendar':'Outlook calendar', upload:'Files from your computer',
  imap:'Email', dropbox:'Dropbox', notion:'Notion', imessage:'iMessage', whatsapp:'WhatsApp',
  slack:'Slack', 'iphone-backup':'iPhone backup', zoom:'Zoom', granola:'Granola',
  custom_api:'Business data', quickbooks:'QuickBooks', hubspot:'HubSpot',
  bank_activity:'Bank records', 'owner-notes':'Your notes', other:'Other records',
};
const validBytes = bytes => Number.isSafeInteger(bytes) && bytes > 0 && bytes <= D1_CAPACITY;
const count = n => Number.isSafeInteger(n) && n >= 0;
const iso = at => new Date(at).toISOString();

async function measure(db) {
  // Trigger-maintained live counts. No scans of documents, chunks or files.
  const { results, meta } = await db.prepare(`SELECT s.kind,c.source,c.documents
    FROM corpus_stats c LEFT JOIN sources s ON s.name=c.source LIMIT 501`).all();
  if (!validBytes(meta?.size_after) || atStorageLimit(meta) || !Array.isArray(results) || results.length > 500) return;
  const records = {};
  for (const row of results) {
    const kind = row.kind === 'microsoft' && ['outlook','outlook-calendar'].includes(row.source)
      ? row.source : row.kind;
    const key = Object.hasOwn(labels,kind) ? kind : 'other';
    if (!count(row.documents)) return;
    records[key] = (records[key] ?? 0) + row.documents;
    if (!count(records[key])) return;
  }
  return { bytes:meta.size_after, records };
}

export async function sampleStorage(env, at) {
  if (!Number.isSafeInteger(at) || at % DAY !== 0) return;
  try {
    const sample = await measure(env.DB);
    if (!sample) return;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO source_events (source_name,event,at,detail)
        SELECT '@storage','storage_sample_v1',?1,?2 WHERE NOT EXISTS (
          SELECT 1 FROM source_events WHERE source_name='@storage' AND at=?1 AND event='storage_sample_v1')`)
        .bind(iso(at), JSON.stringify(sample)),
      env.DB.prepare(`DELETE FROM source_events WHERE source_name='@storage'
        AND event='storage_sample_v1' AND at < ?`).bind(iso(at - 30 * DAY)),
    ]);
  } catch { /* A missed day leaves a gap. Never hold up the other jobs. */ }
}

export async function readStoragePace(env, now = Date.now()) {
  try {
    const old = await env.DB.prepare(`SELECT at,detail FROM source_events
      WHERE source_name='@storage' AND event='storage_sample_v1' AND at<=? AND at>?
      ORDER BY at DESC LIMIT 1`).bind(iso(now - 28 * DAY),iso(now - 29 * DAY)).first();
    if (!old) return;
    const age = now - Date.parse(old.at);
    if (!(age >= 28 * DAY && age < 29 * DAY)) return;
    const prior = JSON.parse(old.detail);
    if (!validBytes(prior.bytes) || !prior.records || Array.isArray(prior.records) ||
        typeof prior.records !== 'object' || Object.entries(prior.records).some(([k,n]) => !Object.hasOwn(labels,k) || !count(n))) return;
    const current = await measure(env.DB);
    if (!current || current.bytes <= prior.bytes) return;
    const months = (D1_CAPACITY - current.bytes) / (current.bytes - prior.bytes) * (age / DAY) / (365.25 / 12);
    let most = 0, source = null;
    for (const [key,n] of Object.entries(current.records)) {
      const added = n - (prior.records[key] ?? 0);
      if (added > most) { most = added; source = key; }
      else if (added === most && added > 0) source = 'tie';
    }
    return { months, source };
  } catch { return undefined; }
}

export function storagePaceLine(pace) {
  if (!Number.isFinite(pace?.months) || pace.months < 0 || pace.months > Number.MAX_SAFE_INTEGER) return;
  const { months, source } = pace;
  const rounded = Math.round(months);
  const time = months < 1 ? 'less than 1 month' : months < 3 && rounded === 3 ? 'less than 3 months'
    : `about ${rounded} month${rounded === 1 ? '' : 's'}`;
  const leader = source === 'tie' ? ' Two or more sources tied for the most new records.'
    : typeof source === 'string' && Object.hasOwn(labels, source) ? ` ${labels[source]} gained the most records.` : '';
  return `Storage: ${time} left at this pace.${leader}${months < 3 ? ' Space is running low.' : ''}`;
}
