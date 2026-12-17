import {splitOversized} from './gmail-shared/envelope-batching.mjs';
import {activeChunkSql} from './retained-ingest.js';
import {prepare} from './commit-boundary.js';
import {chunkGeometry} from './store.js';

export const ATTACHMENT_STAGED_MAX_BYTES=850_000;
export const attachmentStatuses=new Set(['extracted','inline_excluded','unsupported','file_limit','message_limit',
  'file_count_limit','type_mismatch','encrypted','scan_only','unreadable','incomplete','credential_withheld','text_limit','fetch_missing']);

// Older scheduled readers covered the Gmail event but recorded missing
// attachments in this ledger. Recover two known omissions alongside each
// provider page. Completed typed skips remain visible without repeat downloads.
export async function gmailAttachmentRecoveryIds(env,source) {
  const rows=await env.DB.prepare(`/* gmail_attachment_recovery */ SELECT h.item_id FROM refresh_history_items h
    LEFT JOIN documents d ON d.doc_uid=(SELECT p.doc_uid FROM documents p WHERE p.source=h.source AND p.deleted_at IS NULL
      AND (p.source_id=h.item_id OR json_extract(p.meta,'$.part_of') IN (h.item_id,h.source||':'||h.item_id))
      ORDER BY length(p.source_id),p.source_id LIMIT 1)
    WHERE h.source=? AND h.state='blocked' AND h.obligation='GMAIL_CLOUD_ATTACHMENTS_PENDING'
      AND NOT EXISTS(SELECT 1 FROM owner_removals r WHERE r.family_uid=h.source||':'||h.item_id AND r.restored_at IS NULL)
      AND (json_type(d.meta,'$.gmail_attachment_manifest') IS NOT 'array'
        OR json_type(d.meta,'$.gmail_attachment_outcomes') IS NOT 'array'
        OR json_array_length(d.meta,'$.gmail_attachment_outcomes')<>json_array_length(d.meta,'$.gmail_attachment_manifest')
        OR EXISTS(SELECT 1 FROM json_each(d.meta,'$.gmail_attachment_outcomes') o WHERE json_extract(o.value,'$.complete') IS NOT 1))
    ORDER BY h.epoch,h.item_id LIMIT 2`).bind(source).all();
  return (rows.results??[]).map(x=>x.item_id).filter(id=>/^[A-Za-z0-9_-]{1,256}$/.test(id));
}
export function attachmentParts(envelope,geometry={size:1500,overlap:300}) {
  const maximum=Math.min(20_000,geometry.size+19*(geometry.size-geometry.overlap));
  return splitOversized(envelope,maximum,{minimumChars:1});
}
export function attachmentProofPredicate(proofs) {
  return `?1=(SELECT count(*) FROM json_each(?2) p JOIN documents d ON d.source=?3
    AND d.source_id=json_extract(p.value,'$.source_id') AND d.content_hash=json_extract(p.value,'$.hash') AND d.deleted_at IS NULL
    WHERE json_extract(p.value,'$.chunks')>0
      AND json_extract(p.value,'$.chunks')=(SELECT count(*) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
      AND 0=(SELECT min(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
      AND json_extract(p.value,'$.chunks')-1=(SELECT max(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')}))`;
}
/** The promotion transaction must recheck every child, not just the email's
 * body proof. This SQL uses no external identities, binds or provider state. */
export function gmailAttachmentFamilyCurrentSql(d='d',{allowSkipped=false}={}) {
  const allowed=(allowSkipped?[...attachmentStatuses]:['extracted','inline_excluded']).map(s=>"'"+s+"'").join(',');
  return `/* gmail_attachment_family_current */ (json_type(${d}.meta,'$.gmail_attachment_manifest') IS NULL OR (
    json_type(${d}.meta,'$.gmail_attachment_manifest')='array'
    AND json_array_length(${d}.meta,'$.gmail_attachment_manifest')>0
    AND json_type(${d}.meta,'$.gmail_attachment_outcomes')='array'
    AND json_array_length(${d}.meta,'$.gmail_attachment_outcomes')=json_array_length(${d}.meta,'$.gmail_attachment_manifest')
    AND NOT EXISTS(SELECT 1 FROM json_each(${d}.meta,'$.gmail_attachment_outcomes') o
      WHERE json_extract(o.value,'$.complete') IS NOT 1
      OR COALESCE(json_extract(o.value,'$.status'),'') NOT IN (${allowed})
      OR json_type(o.value,'$.proofs') IS NOT 'array'
      OR (json_extract(o.value,'$.status')='inline_excluded' AND json_array_length(o.value,'$.proofs')<>0)
      OR (json_extract(o.value,'$.status')<>'inline_excluded' AND (json_array_length(o.value,'$.proofs')<1
        OR EXISTS(SELECT 1 FROM json_each(o.value,'$.proofs') p WHERE NOT EXISTS(
          SELECT 1 FROM documents ad WHERE ad.source=${d}.source AND ad.source_id=json_extract(p.value,'$.source_id')
            AND ad.content_hash=json_extract(p.value,'$.hash') AND ad.deleted_at IS NULL
            AND json_extract(ad.meta,'$.family_of')=${d}.source||':'||${d}.source_id
            AND json_extract(ad.meta,'$.attachment.parent_message_id')=${d}.source_id
            AND json_extract(p.value,'$.chunks')>0
            AND json_extract(p.value,'$.chunks')=(SELECT count(*) FROM chunks ac WHERE ac.doc_uid=ad.doc_uid${activeChunkSql('ac','ad')})
            AND 0=(SELECT min(ac.chunk_ix) FROM chunks ac WHERE ac.doc_uid=ad.doc_uid${activeChunkSql('ac','ad')})
            AND json_extract(p.value,'$.chunks')-1=(SELECT max(ac.chunk_ix) FROM chunks ac WHERE ac.doc_uid=ad.doc_uid${activeChunkSql('ac','ad')}))))))))`;
}
export function attachmentProofGuard(source,proofs) {
  return prepare(`/* gmail_attachment_readback_guard */ INSERT INTO sources(name,kind,status,created_at)
    VALUES(CASE WHEN ${attachmentProofPredicate(proofs)} THEN ?3 ELSE json_extract('{}','gmail-attachment-readback') END,
      'gmail','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(proofs.length,JSON.stringify(proofs),source);
}
export async function attachmentProofCurrent(env,source,proofs) {
  if(!Array.isArray(proofs)||!proofs.length||proofs.length>5000||proofs.some(p=>
    typeof p?.source_id!=='string'||!Number.isSafeInteger(p.chunks)||p.chunks<1||!/^[a-f0-9]{64}$/.test(p.hash??'')))return false;
  return (await env.DB.prepare(`SELECT ${attachmentProofPredicate(proofs)} AS valid`).bind(proofs.length,JSON.stringify(proofs),source).first())?.valid===1;
}
/** Only scanned text and typed metadata live in this private sidecar. Raw
 * attachment bytes, provider tokens and filenames never enter the cursor. */
export async function gmailAttachmentContext(env,source,id,position) {
  const removed=await env.DB.prepare('SELECT 1 removed FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind(source+':'+id).first();
  if(removed)return {removed:true};
  const row=await env.DB.prepare(`SELECT source_id,meta FROM documents WHERE source=?1 AND deleted_at IS NULL
    AND (source_id=?2 OR json_extract(meta,'$.part_of') IN (?2,?3)) ORDER BY source_id=?2 DESC,source_id LIMIT 1`).bind(source,id,source+':'+id).first();
  if(!row)return null;
  let meta;try{meta=JSON.parse(row.meta);}catch{return null;}
  if(!position) {
    const outcomes=meta.gmail_attachment_outcomes;
    const complete=Array.isArray(meta.gmail_attachment_manifest)&&Array.isArray(outcomes)&&outcomes.length===meta.gmail_attachment_manifest.length&&
      outcomes.every(x=>x&&x.complete===true&&attachmentStatuses.has(x.status)&&Array.isArray(x.proofs))&&
      (outcomes.every(x=>x.status==='inline_excluded')||await attachmentProofCurrent(env,source,outcomes.flatMap(x=>x.proofs)));
    return {meta,complete,anchor:row.source_id};
  }
  const manifest=meta.gmail_attachment_manifest;
  if(!Array.isArray(manifest)||manifest.length!==position.total||meta.gmail_attachment_revision!==position.revision)return null;
  const descriptor=manifest[position.index];
  if(!descriptor)return null;
  const outcome=meta.gmail_attachment_outcomes?.[position.index];
  const retained=outcome && outcome.complete===true && attachmentStatuses.has(outcome.status) &&
    (outcome.status==='inline_excluded'||await attachmentProofCurrent(env,source,outcome.proofs));
  const staged=meta.gmail_attachment_staged;
  if(position.part>0 && (!staged||staged.index!==position.index||staged.parts?.length!==position.parts))return null;
  return {meta,descriptor,anchor:row.source_id,geometry:chunkGeometry(env),delivery:meta.gmail_attachment_context,
    retained:!!retained,outcome,
    ...(position.part>0?{stagedPart:staged.parts[position.part],stagedStatus:staged.status,stagedSize:staged.size}:{})};
}
export function attachmentMetadataStatement(source,id,outcomes,staged) {
  return prepare(`/* gmail_attachment_progress */ UPDATE documents SET meta=json_set(meta,
    '$.gmail_attachment_outcomes',json(?3),'$.gmail_attachment_staged',json(?4))
    WHERE source=?1 AND source_id=?2 AND deleted_at IS NULL`).bind(source,id,JSON.stringify(outcomes),JSON.stringify(staged));
}

// The laptop receives only the next acquisition/reading. Do not serialize the
// full private staged remainder back on every unit or duplicate sibling text.
export function publicAttachmentContext(context) {
  if(!context)return null;
  if(context.removed)return {removed:true};
  const {descriptor,delivery,geometry,retained,outcome,stagedPart,stagedStatus,stagedSize,complete}=context;
  return {descriptor,delivery,geometry,retained,
    ...(outcome?{outcome:{status:outcome.status,size:outcome.size}}:{}),
    ...(stagedPart?{stagedPart,stagedStatus,stagedSize}:{}),
    ...(complete?{complete:true,meta:{gmail_attachment_revision:context.meta.gmail_attachment_revision}}:{})};
}
