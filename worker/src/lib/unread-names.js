// WHICH files and attachments could not be read, not only how many.
//
// Attachments and Dropbox files are named by records the Brain already keeps.
// For other sources the computer that loads them sends at most ten names with
// its receipt. They stay in the owner's own Brain, every load replaces the list
// before it, and they leave with the source.
//
// A name comes from a file or an email, so it is only ever data: cleaned here,
// shown in quotes, never followed.
import { CALENDAR_TYPES, MAIL_REPORT_TYPES, RETURNED_MAIL_TYPES } from './email-attachment-identity.js';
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
  picture: ['pictures', 'a picture', 'picture'],
};
export const reasonCounts = reasons => list(Object.keys(WORDS).filter(key => reasons[key])
  .map(key => `${number(reasons[key])} ${reasons[key] === 1 && WORDS[key][2] || WORDS[key][0]}`));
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
  file_count_limit: 'too_many', credential_withheld: 'safety', unsupported: 'unsupported', picture: 'picture' };
// Months of a very busy mailbox, and still quick enough for every question.
const NEWEST_DOCUMENTS = 20_000;
// Mail reports, calendar entries, contact cards and signatures hold no file
// that somebody has to open. They are counted on their own, by the type that
// the mail gives them. The name is not asked: "Lease.ics" can be a contract.
const typed = (...types) => `type IN ('${types.flat().join("','")}')`;
const REPORT = typed(MAIL_REPORT_TYPES);
const KIND = `CASE WHEN ${REPORT} OR ${typed(RETURNED_MAIL_TYPES)} AND max(${REPORT}) OVER (PARTITION BY source,rtrim(part,'0123456789')) THEN 'report'
  WHEN ${typed(CALENDAR_TYPES, 'text/vcard', 'text/x-vcard', 'text/directory', 'application/pkcs7-signature', 'application/x-pkcs7-signature',
    'application/pgp-signature', 'application/pgp-keys')} THEN 'minor' END`;
// What the type cannot tell. The daily report about a mail domain is a plain zip,
// but its name has a form that no person uses: service!domain!second!second.
// Native D1 rejects a single GLOB with twenty digit classes. Check the
// shape first, then the two ten-digit fields after the service and domain.
const DOMAIN = "substr(name,instr(name,'!')+1)";
const STAMPS = `substr(${DOMAIN},instr(${DOMAIN},'!')+1)`;
const DOMAIN_REPORT = `name GLOB '?*!?*.?*!??????????!??????????[!.]*'
  AND ${STAMPS} GLOB '??????????!??????????[!.]*'
  AND substr(${STAMPS},1,10) NOT GLOB '*[^0-9]*'
  AND substr(${STAMPS},12,10) NOT GLOB '*[^0-9]*'`;
// A signature picture is small and comes back with the mails of one sender, the
// same size and type in at least three messages. Without a sender or a size there
// is no proof, and the picture stays in the number.
const SIGNATURES = `SELECT source,writer,type,size FROM sorted WHERE why='picture' AND writer<>'' AND size BETWEEN 1 AND 100000
  GROUP BY source,writer,type,size HAVING count(DISTINCT mail)>=3`;
// Only for the order of the list, never for the number: an address that takes
// no answer, or the label that Gmail itself gives to automatic mail.
const AUTOMATIC = `max(coalesce(${['noreply', 'donotreply', 'mailerdaemon', 'postmaster@', 'mail delivery']
    .map(words => `instr(writer,'${words}')`).join('+')},0)>0,
  coalesce((SELECT max(${['UPDATES', 'PROMOTIONS', 'SOCIAL'].map(label => `instr(p.meta,'"CATEGORY_${label}"')`).join('+')}) FROM documents p
    WHERE p.doc_uid>=s.source||':'||s.mail AND p.doc_uid<s.source||':'||s.mail||'#q'),0)>0)`;
const ATTACHMENTS = `WITH newest AS MATERIALIZED (SELECT rowid AS id FROM documents WHERE document_date<=?1 ORDER BY document_date DESC LIMIT ${NEWEST_DOCUMENTS}),
  unread AS MATERIALIZED (SELECT * FROM (SELECT d.document_date,d.source,substr(d.source_id,1,instr(d.source_id,'#mime')-1) AS mail,
      substr(d.source_id,1,instr(d.source_id||'#part','#part')-1) AS part,lower(json_extract(d.meta,'$.attachment.mime_type')) AS type,
      json_extract(d.meta,'$.attachment.filename') AS name,json_extract(d.meta,'$.attachment.sender') AS sender,
      json_extract(d.meta,'$.attachment.size') AS size,json_extract(d.meta,'$.attachment.status') AS status FROM newest n JOIN documents d ON d.rowid=n.id
    WHERE CASE WHEN d.source_id LIKE '%#mime%' THEN d.deleted_at IS NULL AND json_valid(d.meta) AND (d.source_id NOT LIKE '%#part%' OR d.source_id LIKE '%#part1of%') END)
    WHERE status IS NOT NULL AND status NOT IN ('extracted','inline_excluded')),
  sorted AS MATERIALIZED (SELECT *,${KIND} AS typed,CASE WHEN status='unsupported' AND type LIKE 'image/%' THEN 'picture' ELSE status END AS why,
    replace(replace(replace(lower(sender),'-',''),'_',''),'.','') AS writer FROM unread),
  judged AS MATERIALIZED (SELECT *,CASE WHEN typed IS NOT NULL THEN typed WHEN ${DOMAIN_REPORT} THEN 'report'
    WHEN why='picture' AND (source,writer,type,size) IN (${SIGNATURES}) THEN 'signature' END AS kind FROM sorted),
  placed AS (SELECT *,count(*) OVER (PARTITION BY kind,why) AS total,max(automatic) OVER () AS any_automatic,
      row_number() OVER (PARTITION BY kind,why ORDER BY automatic,document_date DESC) AS place
    FROM (SELECT *,CASE WHEN kind IS NULL THEN ${AUTOMATIC} END AS automatic FROM judged s)),
  boxes AS (SELECT source,sum(kind IS NULL) AS count,count(DISTINCT CASE WHEN typed IS NULL THEN mail END) AS mails,count(DISTINCT mail) AS all_mails,
      count(DISTINCT CASE WHEN status<>'unsupported' THEN mail END) AS other_mails,sum(typed IS NULL AND status='unsupported') AS unsupported,
      sum(status='unsupported') AS all_unsupported FROM judged GROUP BY source)
  SELECT placed.*,(SELECT count(*) FROM newest) AS looked,(SELECT json_group_array(json_object('source',source,'count',count,'mails',mails,'all_mails',all_mails,
      'other_mails',other_mails,'unsupported',unsupported,'all_unsupported',all_unsupported)) FROM boxes) AS boxes
    FROM (SELECT 1) LEFT JOIN placed ON place<=${UNREAD_NAME_LIMIT}`;

const LEFT_OUT = { report: 'reports', minor: 'minor', signature: 'signatures' };

/**
 * { total, reasons, names, reports, minor, signatures, people_first, partial, of(source) }.
 * `partial` means older mail was not looked at. `of` has the counts of one mailbox for attachmentCount().
 * Beside the number itself those go by the type alone, because that is all the load knows.
 */
export async function readUnreadAttachments(env, now) {
  const { results } = await env.DB.prepare(ATTACHMENTS).bind(now).all();
  const partial = results[0]?.looked >= NEWEST_DOCUMENTS;
  const boxes = new Map(JSON.parse(results[0]?.boxes ?? '[]').map(({ source, ...counts }) => [source, counts]));
  const found = { total: 0, reports: 0, minor: 0, signatures: 0, reasons: {}, names: [], partial,
    of: source => ({ count: 0, mails: 0, all_mails: 0, other_mails: 0, unsupported: 0, all_unsupported: 0, ...boxes.get(source), partial }) };
  for (const row of results.filter(row => row.place)) {
    if (row.kind) { found[LEFT_OUT[row.kind]] += row.place === 1 ? row.total : 0; continue; }
    const reason = STATUS_REASON[row.why] ?? 'extraction_failed';
    if (row.place === 1) { found.total += row.total; found.reasons[reason] = (found.reasons[reason] ?? 0) + row.total; }
    // A withheld attachment has no name to show: the name itself was the risk.
    if (reason !== 'safety') found.names.push({ name: plainName(row.name) ?? 'an attachment without a name', reason, at: row.document_date, automatic: row.automatic,
      sender: plainName(String(row.sender ?? '').replace(/(?!^)<[^>]*>/g, ' ').replace(/["'<>]/g, ' '), 48) });
  }
  // What a person sent comes first. A locked statement matters more to the owner than a picture or a kind nobody can open.
  const last = row => ['unsupported', 'picture'].includes(row.reason);
  found.names.sort((a, b) => a.automatic - b.automatic || last(a) - last(b) || b.at - a.at);
  found.names.length = Math.min(found.names.length, UNREAD_NAME_LIMIT);
  found.people_first = results[0]?.any_automatic === 1 && found.names[0]?.automatic === 0;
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
