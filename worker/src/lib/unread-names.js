// WHICH files and attachments could not be read, not only how many.
//
// Attachments and Dropbox files are named by records the Brain already keeps.
// For other sources the computer that loads them sends at most ten names with
// its receipt. They stay in the owner's own Brain, every load replaces the list
// before it, and they leave with the source.
//
// A name comes from a file or an email, so it is only ever data: cleaned here,
// shown in quotes, never followed.
import { UNREAD_REASONS } from './unread-inputs.js';
import { list, number } from './owner-status-words.js';
import { redact } from './secret-scan.js';

const EVENT = 'unread_names';
export const UNREAD_NAME_LIMIT = 10;

// reason => [how many of them, one of them]
const WORDS = {
  password_protected: ['locked with a password', 'locked with a password'],
  too_large: ['too big', 'too big'],
  scan: ['scans (pictures of text)', 'a scan (a picture of text)'],
  extraction_failed: ['damaged or unreadable', 'damaged or unreadable'],
  partial: ['read only in part', 'read only in part'],
  timeout: ['took too long to read', 'took too long to read'],
  unavailable: ['could not be fetched', 'could not be fetched'],
  too_many: ['in an email with too many attachments', 'in an email with too many attachments'],
  safety: ['kept out for safety', 'kept out for safety'],
  attachment: ['email attachments', 'an email attachment'],
  unsupported: ['of a kind the Brain cannot open', 'a kind of file the Brain cannot open'],
};
export const reasonCounts = reasons => list(Object.keys(WORDS).filter(key => reasons[key]).map(key => `${number(reasons[key])} ${WORDS[key][0]}`));
export const reasonOf = reason => WORDS[reason]?.[1] ?? 'could not be read';

// Control, zero-width and direction marks can make a name read as something else.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const SAFE = { '"': "'", '“': "'", '”': "'", '[': '(', ']': ')', '<': ' ', '>': ' ', '`': "'", '|': ' ' };

/** One short, plain name on one line, or null when nothing readable is left. */
export function plainName(value, limit = 80) {
  if (typeof value !== 'string') return null;
  const name = redact(value.slice(0, 1000).normalize('NFC')).replace(HIDDEN, ' ').replace(/["“”[\]<>`|]/g, mark => SAFE[mark])
    .replaceAll('://', ': ').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  const letters = [...name];
  // Keep the ending: it says what kind of file it is.
  return letters.length <= limit ? name : letters.slice(0, limit - 12).join('').trimEnd() + '…' + letters.slice(-11).join('');
}

// ---------------------------------------- names sent by the loading computer --

/**
 * The short list a receipt may carry, or null when it is not one. Only a name,
 * a known reason and a day are ever kept. A reason this version does not know
 * yet reads "could not be read": a name must never cost a good load its receipt.
 */
export function normalizeUnreadNames(value) {
  if (!Array.isArray(value) || value.length > UNREAD_NAME_LIMIT || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return null;
  return value.map(row => ({ name: plainName(row.name), reason: UNREAD_REASONS.includes(row.reason) ? row.reason : null,
    at: Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : null })).filter(row => row.name);
}

const remove = (db, source) => db.prepare('DELETE FROM source_events WHERE source_name=?1 AND event=?2').bind(source, EVENT);

/** For the receipt's own transaction: out with the old list, in with the new one. */
export function unreadNamesStatements(db, source, at, names) {
  return [remove(db, source), ...(names.length ? [db.prepare(
    'INSERT INTO source_events (source_name,event,at,documents,detail) VALUES (?1,?2,?3,?4,?5)',
  ).bind(source, EVENT, at, names.length, JSON.stringify(names))] : [])];
}

/** A forgotten source keeps no file names behind. */
export const forgetUnreadNames = (db, source) => remove(db, source).run();

export async function readUnreadNames(env, source) {
  const row = await env.DB.prepare('SELECT detail FROM source_events WHERE source_name=?1 AND event=?2 ORDER BY id DESC LIMIT 1')
    .bind(source, EVENT).first();
  // An unreadable list is no list. The count beside it still stands.
  try { return normalizeUnreadNames(JSON.parse(row?.detail ?? '[]')) ?? []; } catch { return []; }
}

// ------------------------------------------- names in records already saved --

const STATUS_REASON = { encrypted: 'password_protected', file_limit: 'too_large', message_limit: 'too_large', text_limit: 'too_large',
  scan_only: 'scan', unreadable: 'extraction_failed', type_mismatch: 'extraction_failed', incomplete: 'partial', fetch_missing: 'unavailable',
  file_count_limit: 'too_many', credential_withheld: 'safety', unsupported: 'unsupported' };
// Months of a very busy mailbox, and still quick enough for every question.
const NEWEST_DOCUMENTS = 20_000;
// Calendar invites, contact cards and signatures hold nothing to read. They
// are counted, but they never push a locked statement off the list.
const MINOR = ['.ics', '.vcf', '.p7s', '.asc', '.sig', 'winmail.dat'].map(end => `lower(name) LIKE '%${end}'`).join(' OR ');
const ATTACHMENTS = `WITH newest AS MATERIALIZED (SELECT rowid AS id FROM documents WHERE document_date<=?1 ORDER BY document_date DESC LIMIT ${NEWEST_DOCUMENTS}),
  unread AS (SELECT * FROM (SELECT d.document_date,json_extract(d.meta,'$.attachment.filename') AS name,json_extract(d.meta,'$.attachment.sender') AS sender,
      json_extract(d.meta,'$.attachment.status') AS status FROM newest n JOIN documents d ON d.rowid=n.id
    WHERE CASE WHEN d.source_id LIKE '%#mime%' THEN d.deleted_at IS NULL AND json_valid(d.meta) AND (d.source_id NOT LIKE '%#part%' OR d.source_id LIKE '%#part1of%') END)
    WHERE status IS NOT NULL AND status NOT IN ('extracted','inline_excluded')),
  placed AS (SELECT *,count(*) OVER (PARTITION BY status,minor) AS total,row_number() OVER (PARTITION BY status,minor ORDER BY document_date DESC) AS place
    FROM (SELECT *,(${MINOR}) IS TRUE AS minor FROM unread))
  SELECT *,(SELECT count(*) FROM newest) AS looked FROM placed WHERE place<=${UNREAD_NAME_LIMIT}`;

/** { total, minor, reasons, names, partial }. `partial` means older mail was not looked at. */
export async function readUnreadAttachments(env, now) {
  const { results } = await env.DB.prepare(ATTACHMENTS).bind(now).all();
  const found = { total: 0, minor: 0, reasons: {}, names: [], partial: results[0]?.looked >= NEWEST_DOCUMENTS };
  for (const row of results) {
    const reason = STATUS_REASON[row.status] ?? 'extraction_failed';
    if (row.minor) { found.minor += row.place === 1 ? row.total : 0; continue; }
    if (row.place === 1) { found.total += row.total; found.reasons[reason] = (found.reasons[reason] ?? 0) + row.total; }
    // A withheld attachment has no name to show: the name itself was the risk.
    if (reason !== 'safety') found.names.push({ name: plainName(row.name) ?? 'an attachment without a name', reason, at: row.document_date,
      sender: plainName(String(row.sender ?? '').replace(/(?!^)<[^>]*>/g, ' ').replace(/["'<>]/g, ' '), 48) });
  }
  // A locked statement matters more to the owner than a kind nobody can open.
  found.names.sort((a, b) => (a.reason === 'unsupported') - (b.reason === 'unsupported') || b.at - a.at);
  found.names.length = Math.min(found.names.length, UNREAD_NAME_LIMIT);
  return found;
}

/** Dropbox saves one short note per unread file, so its names are here already. */
export async function readUnreadDropbox(env, source) {
  const { results } = await env.DB.prepare(`SELECT title,json_extract(meta,'$.dropbox_coverage_gap') AS code,count(*) OVER () AS total FROM documents
    WHERE source=?1 AND deleted_at IS NULL AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.dropbox_coverage_gap') END IS NOT NULL
    ORDER BY ingested_at DESC,doc_uid LIMIT ${UNREAD_NAME_LIMIT}`).bind(source).all();
  return { total: results[0]?.total ?? 0, names: results.map(row => ({ name: plainName(String(row.title).replace(/^Dropbox file not read: /, '')) ?? 'a file without a name',
    reason: { file_too_large: 'too_large', unsupported_file_type: 'unsupported', not_downloadable: 'unavailable' }[row.code] ?? 'extraction_failed' })) };
}
