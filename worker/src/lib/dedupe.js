// Only the writer may make a document an alias. Never follow a metadata
// pointer on its own, even for an owner-scoped request.
import { activeChunkSql } from './retained-ingest.js';

const protectedSources = ['bank_activity', 'owner-notes', 'owner_saved_images'];
export const pointer = d => `json_extract(CASE WHEN json_valid(${d}.meta) THEN ${d}.meta END,'$.duplicate_of')`;
export const eligible = d => `${d}.deleted_at IS NULL AND ${d}.content_hash IS NOT NULL
  AND ${d}.content_hash != '' AND ${d}.content_hash NOT LIKE 'pending:%'
  AND ${d}.source NOT IN ('bank_activity','owner-notes','owner_saved_images')
  AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.name=${d}.source
    AND (s.kind IN ('bank_activity','owner-notes','owner_saved_images') OR s.zone IS NOT ${d}.zone))
  AND ${d}.source_original_binding_hash IS NULL
  AND NOT EXISTS (SELECT 1 FROM owner_saved_images image WHERE image.doc_uid=${d}.doc_uid)
  AND coalesce(json_extract(CASE WHEN json_valid(${d}.meta) THEN ${d}.meta END,'$.owner_saved_original'),0)=0
  AND coalesce(json_extract(CASE WHEN json_valid(${d}.meta) THEN ${d}.meta END,'$.connector'),'')<>'custom_api'
  AND NOT EXISTS (SELECT 1 FROM source_original_result_family_members m
    WHERE m.document_revision_id=${d}.document_revision_id)
  AND (${d}.meta IS NULL OR json_valid(${d}.meta))`;
export const sameGroup = (d, c) => `${c}.content_hash=${d}.content_hash AND ${c}.source=${d}.source
  AND ${c}.zone IS ${d}.zone AND ${c}.doc_uid<>${d}.doc_uid`;
export const readableCopy = d => `EXISTS (SELECT 1 FROM documents head
  WHERE head.doc_uid=${pointer(d)} AND ${sameGroup(d,'head')} AND head.deleted_at IS NULL
    AND ${pointer('head')} IS NULL AND EXISTS(SELECT 1 FROM chunks ch
      WHERE ch.doc_uid=head.doc_uid AND ch.chunk_ix=0${activeChunkSql('ch','head')}))`;

// History promotion checks the full, contiguous active range for each file.
export const historyChunks = (expected,d="d") => `EXISTS (SELECT 1 FROM documents head WHERE
  head.doc_uid=coalesce(${pointer(d)},${d}.doc_uid) AND head.deleted_at IS NULL
  AND head.source=${d}.source AND head.zone IS ${d}.zone AND head.content_hash=${d}.content_hash
  AND ${pointer('head')} IS NULL AND (SELECT count(*)=${expected} AND min(ch.chunk_ix)=0
    AND max(ch.chunk_ix)=${expected}-1 FROM chunks ch WHERE ch.doc_uid=head.doc_uid${activeChunkSql('ch','head')}))`;

// A new document has no prior hash and cannot own a copy. For existing
// heads, many documents can share a zone (including NULL). Prefer the live
// hash index while retaining the exact source, zone and pointer checks.
export const hasCopies = d => `EXISTS (SELECT 1 FROM documents a
  WHERE ${d}.content_hash IS NOT NULL
  AND a.content_hash=${d}.content_hash AND a.content_hash!='' AND a.deleted_at IS NULL
  AND a.source=${d}.source AND likely(a.zone IS ${d}.zone) AND ${pointer('a')}=${d}.doc_uid)`;

// Keep the table check in the existing read to preserve refresh statement budgets.
// NULL also keeps same-batch peers out of dedupe until all alias guards can run.
export const hasPeer = `CASE WHEN (SELECT count(*) FROM sqlite_master WHERE type='table'
  AND name IN ('documents','chunks','sources','corpus_stats','source_original_result_family_members','owner_saved_images'))=6
  THEN EXISTS (SELECT 1 FROM documents peer
    WHERE peer.deleted_at IS NULL AND peer.content_hash!='' AND peer.content_hash=?2
      AND peer.source=?3 AND peer.doc_uid<>?1) END`;

export const count=d=>`(SELECT count(*) FROM (SELECT 1 FROM chunks WHERE doc_uid=${d}.doc_uid LIMIT 513))`;
// Match retrievalDocumentKey. A different date needs its own searchable chunks.
export const samePhysical=(d,h)=>`${d}.document_date IS ${h}.document_date
  AND ${count(d)} BETWEEN 1 AND 512 AND ${count(d)}=${count(h)}
  AND coalesce(json_extract(${d}.meta,'$.brain_active_chunk_count'),${count(d)})=${count(d)}
  AND coalesce(json_extract(${h}.meta,'$.brain_active_chunk_count'),${count(h)})=${count(h)}
  AND (SELECT min(chunk_ix)=0 AND max(chunk_ix)=count(*)-1 FROM chunks WHERE doc_uid=${d}.doc_uid)
  AND NOT EXISTS (SELECT 1 FROM chunks x LEFT JOIN chunks y
    ON y.doc_uid=${h}.doc_uid AND y.chunk_ix=x.chunk_ix WHERE x.doc_uid=${d}.doc_uid AND
    (x.chunk_ix<0 OR y.chunk_ix IS NULL OR y.text IS NOT x.text
      OR x.source<>${d}.source OR y.source<>${h}.source OR x.zone IS NOT ${d}.zone OR y.zone IS NOT ${h}.zone
      OR x.bound_document_revision_id IS NOT NULL OR y.bound_document_revision_id IS NOT NULL
      OR x.result_chunk_receipt_hash IS NOT NULL OR y.result_chunk_receipt_hash IS NOT NULL))`;

// New files have no physical text to compare. Verify every piece with the
// canonical writer's title prefix. Existing physical copies go through the
// separately metered cleanup, which requires literal byte-for-byte equality.
export async function existingContent(env, input, prior, pieces, {title, document_date}, successor) {
  // A renamed head remains a single projection. Compare its incoming body
  // with the old stored pieces before transferring them to its successor.
  const transferring = successor && successor.document_date===document_date && prior?.content_hash===input.hash;
  if (!input.hasPeer || input.md.owner_saved_original || input.md.connector==='custom_api' || protectedSources.includes(input.source_type) || input.sourceOriginalIdentity ||
      prior?.source_original_binding_hash || (prior?.physical_chunk_count && prior.content_hash===input.hash && !transferring) || !pieces.length ||
      pieces.length>512) return null;
  const row = await env.DB.prepare(`SELECT h.doc_uid,h.title,h.content_hash,h.document_revision_id,
      (SELECT json_group_array(json_array(chunk_ix,text,source,zone,bound_document_revision_id,result_chunk_receipt_hash))
        FROM (SELECT * FROM chunks WHERE doc_uid=h.doc_uid ORDER BY chunk_ix LIMIT 513)) AS parts,
      h.zone,json_extract(h.meta,'$.brain_active_chunk_count') AS active
    FROM documents h WHERE h.content_hash=?1 AND h.source=?2 AND h.doc_uid${transferring ? '=' : '<>'}?3
      AND h.document_date IS ?4 AND h.zone IS (SELECT zone FROM sources WHERE name=?2)
      AND ${eligible('h')} AND ${pointer('h')} IS NULL
    ORDER BY h.ingested_at,h.doc_uid LIMIT 1`).bind(input.hash,input.source_type,input.docUid,document_date).first();
  if (!row?.parts || (row.active!=null && row.active!==pieces.length)) return null;
  const parts=JSON.parse(row.parts);
  const header=t=>t ? '['+t+']\n\n' : '';
  return parts.length===pieces.length && parts.every(([ix,text,source,zone,bound,receipt],i)=>
    i===ix && !bound && !receipt && source===input.source_type && zone===row.zone &&
    text===header(row.title)+pieces[i].slice(header(title).length)) ? (transferring ? successor : row) : null;
}

// A superseded prepared write must abort the surrounding D1 transaction.
// The guard does not create a receipt or change counters.
export const check = (db,predicate,...args) => db.prepare(`INSERT INTO corpus_stats(source)
  SELECT '' WHERE CASE WHEN ${predicate} THEN 0 ELSE json_extract('{}','dedupe-stale') END`).bind(...args);

export function aliasGuard(db, head, uid, n) {
  return check(db,`EXISTS(SELECT 1 FROM documents h JOIN documents d ON d.doc_uid=?1
    WHERE h.doc_uid=?2 AND h.content_hash=?3 AND h.document_revision_id IS ?4
      AND h.source=d.source AND h.zone IS d.zone AND h.document_date IS d.document_date AND ${pointer('d')}=h.doc_uid
      AND NOT EXISTS (SELECT 1 FROM owner_saved_images image WHERE image.doc_uid=d.doc_uid)
      AND ${eligible('h')} AND ${pointer('h')} IS NULL
      AND (SELECT count(*) FROM chunks WHERE doc_uid=h.doc_uid)=?5
      AND NOT EXISTS(SELECT 1 FROM chunks WHERE doc_uid=d.doc_uid))`,
    uid,head.doc_uid,head.content_hash,head.document_revision_id,n);
}

// Run BEFORE replacing or forgetting a head, in the very same batch. Copy
// the verified geometry, rebuilding only the generated title and filters.
// Queue new IDs through the normal projection outbox, including hashed IDs.
export async function promoteCopies(env, db, uid, excluding, vectorIdFor, now) {
  const omitted=JSON.stringify(excluding);
  const next=await env.DB.prepare(`SELECT a.doc_uid,a.document_date,h.content_hash,h.document_revision_id,
      a.document_revision_id AS successor_revision, ${pointer('a')} IS NULL AS materialized,
      (SELECT count(*) FROM chunks WHERE doc_uid=h.doc_uid) n
    FROM documents h JOIN documents a ON ${sameGroup('h','a')}
    WHERE h.doc_uid=?1 AND ${eligible('h')} AND ${eligible('a')}
      AND (${pointer('a')}=h.doc_uid OR (${pointer('a')} IS NULL AND ${samePhysical('a','h')}))
      AND a.doc_uid NOT IN (SELECT value FROM json_each(?2))
    ORDER BY a.ingested_at,a.doc_uid LIMIT 1`).bind(uid,omitted).first();
  if (!next) return {statements:[]};
  const {doc_uid:to,n}=next;
  if (!(n>0 && n<=512)) throw new Error('Cannot verify duplicate promotion');
  const successor={doc_uid:to,document_date:next.document_date,content_hash:next.content_hash,document_revision_id:next.successor_revision};
  const redirect=db.prepare(`UPDATE documents SET meta=CASE WHEN doc_uid=?2 THEN
        CASE WHEN json_extract(meta,'$.brain_retained_ingest')=1 THEN
          json_set(json_remove(meta,'$.duplicate_of'),'$.brain_active_chunk_count',?4)
        ELSE json_remove(meta,'$.duplicate_of') END
      ELSE json_set(meta,'$.duplicate_of',?2) END
      WHERE content_hash=?3 AND content_hash!='' AND deleted_at IS NULL AND ${pointer('documents')}=?1
      AND source=(SELECT source FROM documents WHERE doc_uid=?2)
      AND zone IS (SELECT zone FROM documents WHERE doc_uid=?2)`).bind(uid,to,next.content_hash,n);
  // A partially cleaned group can already have a fully indexed next copy.
  // Reuse that projection instead of creating another.
  if (next.materialized) {
    const proof=check(db,`EXISTS (SELECT 1 FROM documents h JOIN documents a ON ${sameGroup('h','a')}
      WHERE h.doc_uid=?1 AND a.doc_uid=?2 AND h.content_hash=?3 AND h.document_revision_id IS ?4
        AND ${eligible('h')} AND ${eligible('a')} AND ${pointer('a')} IS NULL AND ${samePhysical('a','h')})`,
      uid,to,next.content_hash,next.document_revision_id);
    return {statements:[proof,redirect],successor};
  }
  const ids=await Promise.all(Array.from({length:n},(_,i)=>vectorIdFor(to+'#'+i)));
  const statements = [
    check(db,`EXISTS (SELECT 1 FROM documents h JOIN documents a ON ${sameGroup('h','a')}
      WHERE h.doc_uid=?1 AND a.doc_uid=?2 AND h.content_hash=?3 AND h.document_revision_id IS ?4
      AND ${eligible('h')} AND ${eligible('a')} AND ${pointer('a')}=h.doc_uid
      AND coalesce(json_extract(h.meta,'$.brain_active_chunk_count'),?5)=?5
      AND NOT EXISTS(SELECT 1 FROM chunks WHERE doc_uid=a.doc_uid)
      AND (SELECT count(*)=?5 AND min(chunk_ix)=0 AND max(chunk_ix)=?5-1 FROM chunks
        WHERE doc_uid=h.doc_uid AND bound_document_revision_id IS NULL AND result_chunk_receipt_hash IS NULL
        AND zone IS h.zone AND source=h.source))`,uid,to,next.content_hash,next.document_revision_id,n),
    db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date,client,
        category,top_folder,platform,zone,vector_id)
      SELECT a.doc_uid||'#'||c.chunk_ix,a.doc_uid,c.chunk_ix,
        CASE WHEN coalesce(c.title,'')<>'' AND instr(c.text,'['||c.title||']'||char(10,10))=1
          THEN (CASE WHEN coalesce(a.title,'')<>'' THEN '['||a.title||']'||char(10,10) ELSE '' END)
            ||substr(c.text,length(c.title)+5) ELSE c.text END,
        a.source,a.title,a.document_date,a.client,a.category,a.top_folder,a.platform,a.zone,
        json_extract(?3,'$['||c.chunk_ix||']')
      FROM documents a JOIN chunks c ON c.doc_uid=?1 WHERE a.doc_uid=?2`).bind(uid,to,JSON.stringify(ids)),
    db.prepare(`INSERT INTO vector_outbox(chunk_uid,vector_id,op,queued_at)
      SELECT chunk_uid,vector_id,'upsert',?2 FROM chunks WHERE doc_uid=?1
      ON CONFLICT(chunk_uid) DO UPDATE SET vector_id=excluded.vector_id,op='upsert',
        queued_at=excluded.queued_at,attempts=0,last_error=NULL`).bind(to,now),
    redirect,
  ];
  return {statements,successor};
}
