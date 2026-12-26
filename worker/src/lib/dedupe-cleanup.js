import { prepare } from './commit-boundary.js';
import { saveRefreshState, REFRESH_LEASE_MS } from './refresh-store.js';
import { check, count, eligible, hasCopies, pointer, sameGroup, samePhysical } from './dedupe.js';

const db={prepare};
const clock="CAST(unixepoch('subsec')*1000 AS INTEGER)";
const idle=`NOT EXISTS (SELECT 1 FROM install_state WHERE id=1 AND
    unixepoch(last_upgraded_at)>=unixepoch()-60)
  AND NOT EXISTS (SELECT 1 FROM source_original_result_family_recovery_state WHERE id=1)`;
// Hint that exact content matches are rare. Without statistics SQLite can
// walk the entire NULL date or zone for each candidate. Keep the hash index
// optional and check every candidate against the same eligibility rules.
const head=`(SELECT h.doc_uid FROM documents h WHERE likelihood(h.content_hash=d.content_hash,0.00001)
  AND h.document_date IS d.document_date
  AND h.source=d.source AND h.zone IS d.zone AND ${eligible('h')} AND ${pointer('h')} IS NULL
  ORDER BY h.ingested_at,h.doc_uid LIMIT 1)`;

// Also require contiguous physical ranges, including retained rows. A shorter
// active revision must never donate its hidden tail to a promoted copy.
// D1 stops at 100 nested conditions, and every AND in one unbracketed row nests
// one deeper. The brackets keep the guard in collapse() at 79 instead of 117.
const exact=`(${eligible('d')}) AND (${eligible('h')}) AND ${sameGroup('d','h')}
  AND ${pointer('d')} IS NULL AND ${pointer('h')} IS NULL AND NOT ${hasCopies('d')}
  AND h.doc_uid=${head}
  AND (${samePhysical('d','h')})`;

const cursorSql=`SELECT CAST(detail AS INTEGER) AS position FROM source_events
  WHERE source_name='@dedupe' AND event='dedupe_page' ORDER BY at DESC,id DESC LIMIT 1`;
const pageSize=2048;
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));

// Only row numbers survive the scan. No per-owner configuration or migration.
// A checkpoint after the last successful transaction is advisory: repeating
// a page after interruption cannot double-delete a now chunkless alias.
async function plan(env,start,shouldYield) {
  let position=start,remaining=320;
  const copies=[];
  for(let page=0;page<8 && copies.length<200;page++) {
    if (shouldYield()) return {copies:[],position:start,yielded:true};
    const {results}=await env.DB.prepare(`WITH page AS MATERIALIZED (
        SELECT rowid AS pos,doc_uid FROM documents WHERE rowid>?1 ORDER BY rowid LIMIT ${pageSize}
      ), candidates AS MATERIALIZED (
        SELECT p.pos,d.doc_uid,d.source,d.zone,d.content_hash,d.document_date FROM page p JOIN documents d ON d.rowid=p.pos
        WHERE d.deleted_at IS NULL AND d.content_hash!='' AND ${pointer('d')} IS NULL
          AND EXISTS (SELECT 1 FROM documents peer WHERE likelihood(peer.content_hash=d.content_hash,0.00001)
            AND peer.content_hash!='' AND peer.deleted_at IS NULL AND ${sameGroup('d','peer')}
            AND peer.document_date IS d.document_date AND ${pointer('peer')} IS NULL)
      ), heads AS MATERIALIZED (
        SELECT d.*,${head} AS canonical FROM (SELECT DISTINCT source,zone,content_hash,document_date FROM candidates) d
      )
      SELECT c.pos,c.doc_uid,h.canonical,0 AS boundary FROM candidates c JOIN heads h
        ON h.source=c.source AND h.zone IS c.zone AND h.content_hash=c.content_hash AND h.document_date IS c.document_date
      WHERE h.canonical<>c.doc_uid
      UNION ALL SELECT CASE WHEN count(*)<${pageSize} THEN 0 ELSE max(pos) END,NULL,NULL,1 FROM page
      ORDER BY boundary,pos`)
      .bind(position).all();
    const end=results.pop().pos;
    for(let i=0;i<results.length && copies.length<200;) {
      if (shouldYield()) return {copies:[],position:start,yielded:true};
      const batch=results.slice(i,i+Math.min(16,200-copies.length,remaining));
      i+=batch.length;
      remaining-=batch.length;
      const verified=await env.DB.prepare(`SELECT d.doc_uid,h.doc_uid AS canonical,d.source,
        ${count('d')} AS n FROM json_each(?1) j JOIN documents d ON d.doc_uid=json_extract(j.value,'$.doc_uid')
        JOIN documents h ON h.doc_uid=json_extract(j.value,'$.canonical')
        WHERE ${exact} ORDER BY CAST(j.key AS INTEGER)`).bind(JSON.stringify(batch)).all();
      copies.push(...verified.results);
      position=batch.at(-1).pos;
      if (!remaining) return {copies,position};
      await tick();
    }
    if (copies.length>=200) break;
    position=end;
    if (!end) break;
    await tick();
  }
  return {copies,position};
}

// Like refresh-store's scope expansion, take and release the source lease in
// the same epoch-fenced batch. Do not advance sync cursors or consume provider
// attempts. Unenrolled sources have no refresh row and use the writer fence.
async function collapse(env,{source,doc_uid:uid,canonical,n}) {
  const lease=crypto.randomUUID();
  const receipt=await saveRefreshState(env,[
    check(db,`${idle} AND NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?1 AND expires_at>${clock})
      AND EXISTS(SELECT 1 FROM documents d JOIN documents h ON h.doc_uid=?3
        WHERE d.source=?1 AND d.doc_uid=?2 AND ${count('d')}=?4 AND ${exact})`,source,uid,canonical,n),
    prepare(`UPDATE refresh_sources SET lease_actor=mode,lease_id=?,expires_at=${clock}+?
      WHERE source=?`).bind(lease,REFRESH_LEASE_MS,source),
    prepare(`INSERT INTO refresh_commit_guard SELECT source,generation,lease_id FROM refresh_sources
      WHERE source=? AND lease_id=?`).bind(source,lease),
    prepare(`INSERT INTO vector_outbox(chunk_uid,vector_id,op,queued_at)
      SELECT chunk_uid,coalesce(vector_id,chunk_uid),'delete',${clock} FROM chunks WHERE doc_uid=?
      ON CONFLICT(chunk_uid) DO UPDATE SET vector_id=excluded.vector_id,op='delete',
        queued_at=excluded.queued_at,attempts=0,last_error=NULL`).bind(uid),
    prepare("DELETE FROM chunks WHERE doc_uid=? RETURNING chunk_ix").bind(uid),
    prepare("UPDATE documents SET meta=json_set(coalesce(meta,'{}'),'$.duplicate_of',?) WHERE doc_uid=?")
      .bind(canonical,uid),
    check(db,`EXISTS(SELECT 1 FROM documents WHERE doc_uid=? AND ${pointer('documents')}=?)
      AND NOT EXISTS(SELECT 1 FROM chunks WHERE doc_uid=?)`,uid,canonical,uid),
    prepare('DELETE FROM refresh_commit_guard WHERE source=? AND lease_id=?').bind(source,lease),
    prepare('UPDATE refresh_sources SET lease_actor=NULL,lease_id=NULL,expires_at=0 WHERE source=? AND lease_id=?')
      .bind(source,lease),
  ]);
  if (receipt.results[4]?.results?.length!==n) throw new Error('Duplicate delete receipt incomplete');
}

export async function cleanupDuplicates(env,{confirm=false,shouldYield=()=>false}={}) {
  const dry_run=!confirm;
  const empty={dry_run,chunks:0,copies:0,yielded:true};
  if (env.VECTOR_DRAIN_MODE==='paused-for-upgrade' || shouldYield() ||
      !(await env.DB.prepare(`SELECT 1 AS ok WHERE ${idle}`).first())?.ok) return empty;
  const cursor=await env.DB.prepare(cursorSql).first();
  const page=await plan(env,cursor?.position??0,shouldYield);
  if (page.yielded) return empty;
  const verified=page.copies.reduce((sum,c)=>sum+c.n,0);
  // A verified page is a conservative lower bound on all remaining duplicate
  // chunks. Never round up, split a document, or estimate by document count.
  // Fifty single-copy commits also stay inside the D1 statement budget.
  const limit=Math.min(2048,Math.floor(verified/5));
  let chunks=0,copies=0,yielded=false;
  for (const copy of page.copies) {
    if (chunks+copy.n>limit) continue;
    if (shouldYield()) {yielded=true;break;}
    if (confirm) {
      try {
        await collapse(env,copy);
      } catch (error) {
        // A lease winner, changed peer or new update makes this preview
        // stale. The guard rolled this copy back. Retry from the same page.
        if (![error?.message,error?.cause?.message].some(m=>m?.includes('dedupe-stale'))) throw error;
        yielded=true;
        break;
      }
      await tick();
    }
    chunks+=copy.n;
    copies++;
    if (chunks===limit || copies===50) break;
  }
  if (confirm && !yielded && !shouldYield() && (cursor?.position || page.position)) {
    await saveRefreshState(env,[prepare(`INSERT INTO source_events(source_name,event,at,documents,detail)
      VALUES('@dedupe','dedupe_page',strftime('%Y-%m-%dT%H:%M:%fZ','now'),?,?)`).bind(copies,String(page.position))]);
  }
  return {dry_run,chunks,copies,verified,limit,yielded};
}
