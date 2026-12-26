// Only the owner-key laptop route can ask for this repair. Never send saved
// bodies to the Mac or accept a replacement body from its shorter history.
import { prepare } from './commit-boundary.js';
import { saveRefreshState } from './refresh-store.js';
import { hasSensitiveLink, scanEnvelope } from './secret-scan.js';
import { storagePercent, storageWait } from './storage.js';
import { MEMBERS_NAMED, SAVED_TEXT_PAGE, peopleOf } from './text-participants.js';

const label = s => typeof s === 'string' && s.length > 0 && s.length <= 512 &&
  s === s.trim() && !/[\x00-\x1f\x7f]/.test(s) && !hasSensitiveLink(s);
const invalid = () => { throw new TypeError('Invalid saved text page.'); };

// Match writers first on the Mac without returning their saved names. Each
// fingerprint is scoped to a single session, just like the exact chat lookup.
async function writerKey(id, writer) {
  const bytes = new TextEncoder().encode(JSON.stringify([id, writer]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
}

function session(row) {
  if (row.platform !== 'sms' && row.platform !== 'imessage' ||
      row.date_source !== 'migration:conversation_session_start' || !label(row.source_id) ||
      row.doc_uid !== 'imessage:' + row.source_id) return null;
  if (!/^[0-9a-f]{64}$/.test(row.content_hash)) invalid();
  const meta = JSON.parse(row.meta);
  const thread = meta?.thread_id;
  if (!label(thread) || thread === 'unknown' || thread.startsWith('ambiguous:') || meta.chat_attribution ||
      row.uri !== 'message-thread:' + thread + '#session:' + row.source_id ||
      meta.first_message_id !== row.source_id || meta.platform !== row.platform ||
      meta.grouped_as !== 'bounded_conversation_session' || !Array.isArray(meta.participants) ||
      !meta.participants.length || meta.participants.length > 56 || !meta.participants.every(label) || meta.duplicate_of ||
      meta.brain_retained_ingest || meta.part_of || !label(row.title)) return null;
  if (scanEnvelope({ id: row.source_id, thread }).shouldRefuse) return null;
  return { id: row.source_id, thread, participants: meta.participants };
}

function rename(row, saved, { members, omitted }) {
  const { participants } = saved;
  const { names, all } = peopleOf({ participants, members }, omitted);
  if (!names.some(name => !participants.includes(name))) return null;
  const suffix = / · \d{4}-\d\d-\d\d$/.exec(row.title)?.[0];
  if (!suffix) return null;
  const prefix = row.title.slice(0, -suffix.length);
  const named = prefix !== peopleOf({ participants }).short;
  const title = (named ? prefix + ' · ' : '') + all + suffix;
  if (scanEnvelope({ title, metadata: { participants: names } }).shouldRefuse) invalid();

  // Abort the entire transaction on a concurrent edit, retirement, missing
  // chunk or unfamiliar framing. Only the transport prefix changes. The hash
  // covers the original conversation including its original writer list.
  const uid = row.doc_uid;
  const oldHeader = '[' + row.title + ']\n\n';
  const header = '[' + title + ']\n\n';
  const people = JSON.stringify(names);
  return { uid, title, people, statements: [
    prepare(`UPDATE documents SET title=?,meta=json_set(meta,'$.participants',json(?))
      WHERE doc_uid=? AND content_hash=? AND meta=? AND title=? AND uri=? AND deleted_at IS NULL
      AND source='imessage' AND source_id=? AND platform=? AND date_source=?
      AND EXISTS(SELECT 1 FROM sources WHERE name='imessage' AND kind='imessage')
      AND EXISTS(SELECT 1 FROM chunks WHERE doc_uid=documents.doc_uid AND chunk_ix=0)
      AND NOT EXISTS(SELECT 1 FROM chunks WHERE doc_uid=documents.doc_uid AND
        (source!='imessage' OR title IS NOT documents.title OR substr(text,1,length(?))!=?
         OR bound_document_revision_id IS NOT NULL OR vector_id IS NULL))
      RETURNING doc_uid,title,json_extract(meta,'$.participants') AS people`)
      .bind(title, people, uid, row.content_hash, row.meta, row.title, row.uri,
        row.source_id, row.platform, row.date_source, oldHeader, oldHeader),
    // Like the refresh fence, a bad JSON path rolls back the batch. No later
    // statement may run if the exact document above was no longer present.
    // Byte offsets also preserve embedded zeroes in an old body. SQLite
    // text substrings can otherwise end at the first zero.
    prepare(`UPDATE chunks SET title=?,text=CAST(?||substr(CAST(text AS BLOB),length(CAST(? AS BLOB))+1) AS TEXT)
      WHERE doc_uid=CASE WHEN changes()=1 THEN ? ELSE json_extract('{}','text-conflict') END
      RETURNING chunk_uid`).bind(title, header, oldHeader, uid),
    prepare(`INSERT INTO vector_outbox(chunk_uid,vector_id,op,queued_at)
      SELECT chunk_uid,vector_id,'upsert',CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM chunks WHERE doc_uid=?
      ON CONFLICT(chunk_uid) DO UPDATE SET vector_id=excluded.vector_id,op='upsert',
        queued_at=excluded.queued_at,attempts=0,last_error=NULL RETURNING chunk_uid`).bind(uid),
  ] };
}

export async function savedTextRefresh(env, body, respond) {
  const list = body.action === 'text-page';
  const fields = list ? 'action,after,source' : 'action,after,rows,source';
  if (Object.keys(body).sort().join() !== fields || !(body.after === '' || label(body.after))) invalid();
  if (!await env.DB.prepare("SELECT 1 FROM sources WHERE name='imessage' AND kind='imessage'").first()) invalid();
  const page = await env.DB.prepare(`SELECT doc_uid,source_id,platform,date_source,uri,title,meta,content_hash
    FROM documents WHERE source='imessage' AND source_id>? AND deleted_at IS NULL
    AND EXISTS(SELECT 1 FROM sources WHERE name='imessage' AND kind='imessage')
    ORDER BY source_id LIMIT ?`).bind(body.after, SAVED_TEXT_PAGE + 1).all();
  if (storageWait(storagePercent(page.meta), 'history')) return respond({code:'storage_wait'},409);
  const rows = page.results.slice(0, SAVED_TEXT_PAGE);
  const next = page.results.length > SAVED_TEXT_PAGE ? rows.at(-1).source_id : null;
  const records = rows.map(row => ({ row, saved: session(row) })).filter(item => item.saved);
  if (list) {
    const pageRows = await Promise.all(records.map(async ({ saved: { id, thread, participants } }) => ({
      id, thread, writers: await Promise.all(participants.map(name => writerKey(id, name))),
    })));
    return respond({ code: 'text-page', rows: pageRows, next });
  }
  if (!Array.isArray(body.rows) || body.rows.length !== records.length) invalid();
  const changes = [];
  for (const [i, { row, saved }] of records.entries()) {
    const entry = body.rows[i];
    if (!entry || Object.keys(entry).sort().join() !== 'id,members,omitted,thread' ||
        entry.id !== saved.id || entry.thread !== saved.thread ||
        !Array.isArray(entry.members) || entry.members.length > MEMBERS_NAMED ||
        !entry.members.every(label) || new Set(entry.members).size !== entry.members.length ||
        !Number.isSafeInteger(entry.omitted) || entry.omitted < 0 ||
        (entry.omitted && entry.members.length !== MEMBERS_NAMED)) invalid();
    const edit = rename(row, saved, entry);
    if (edit) changes.push(edit);
  }
  if (changes.length) {
    const result = await saveRefreshState(env, changes.flatMap(edit => edit.statements));
    if (result.outcome !== 'committed') invalid();
    for (const [i, edit] of changes.entries()) {
      const [doc, chunks, queue] = result.results.slice(i * 3, i * 3 + 3);
      const stored = doc.results[0];
      if (stored?.doc_uid !== edit.uid || stored.title !== edit.title || stored.people !== edit.people ||
          !chunks.results.length || queue.results.length !== chunks.results.length ||
          !chunks.results.every(c => queue.results.some(q => q.chunk_uid === c.chunk_uid))) invalid();
    }
  }
  return respond({ code: 'text-members', next, ids: records.map(({ saved }) => saved.id), updated: changes.length });
}
