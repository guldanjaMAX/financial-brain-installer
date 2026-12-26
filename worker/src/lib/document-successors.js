import { filterThinkCandidates } from './think-candidate-policy.js';
import { documentAccessSql, scopeSql, filterSql, keywordSearchTerms, retrievalCandidateProjection } from './store-d1.js';
import { customApiVisibilitySql, readWithCustomApiVisibility } from './custom-api-visibility.js';
import { currentMemorySql, legacySchemaMayReadWithoutMemorySupersessions, memorySupersessionIntegrityFailure } from './memory-supersession.js';

// Discovery containers are hints, never proof that a clause was amended.
// Only exact ledger edges bind a correction; titles and semantic similarity
// cannot create a subject identity. All exported neighbors repeat authorization.
export const SUCCESSOR_DISCOVERY_TIMEOUT_MS = 1_000;
export async function discoverDocumentSuccessors(env, rows, { filters = {}, access = null, scope = null, question = "", assess = row => row, boundThinkText = false, onIncompleteProjection } = {}) {
  const ids = [...new Set(rows.map(r => r.doc_uid).filter(Boolean))].slice(0,50);
  if (!ids.length || !env.DB) return rows;
  const f = filterSql(filters, 'c', 2, { named: true });
  const s = scopeSql(scope, 'd', f.nextParam);
  const a = documentAccessSql(access, 'c', 'd', s.nextParam);
  const boundary = pointer => `d.deleted_at IS NULL${f.clause}${s.clause}${a.clause}${customApiVisibilitySql('d',pointer)}`;
  const threadKey = `CASE WHEN json_valid(d.meta) THEN json_extract(d.meta,'$.thread_id') END`;
  const thread = `d.source=seed.source AND seed.discovery_thread_type='text'
    AND length(seed.discovery_thread)>0 AND d.discovery_thread=seed.discovery_thread`;
  // Declared split families use the same exact identity contract as schema 59.
  // They are containers, not an inferred title/version or cross-source claim.
  const family = alias => `CASE WHEN json_valid(${alias}.meta) THEN
    COALESCE(json_extract(${alias}.meta,'$.family_of'),
      CASE WHEN json_type(${alias}.meta,'$.part_of')='text' THEN
        CASE WHEN instr(json_extract(${alias}.meta,'$.part_of'), ${alias}.source || ':')=1
          THEN json_extract(${alias}.meta,'$.part_of') ELSE ${alias}.source || ':' || json_extract(${alias}.meta,'$.part_of') END END)
    END`;
  let expired = false;
  const run = (memoryClause, ledger = true) => readWithCustomApiVisibility(env, pointer => {
    if (expired) throw new Error('successor discovery deadline');
    const correction = ledger ? `EXISTS (SELECT 1 FROM memory_supersessions edge
      WHERE edge.predecessor_doc_uid=seed.doc_uid AND edge.predecessor_content_hash=seed.content_hash
        AND edge.successor_doc_uid=d.doc_uid AND edge.successor_content_hash=d.content_hash)` : '0';
    return env.DB.prepare(`/* successor-discovery */
      WITH seeds AS MATERIALIZED (
        SELECT d.doc_uid,d.source,d.content_hash,d.document_date,d.entity_slug,d.client,
          ${threadKey} AS discovery_thread,
          CASE WHEN json_valid(d.meta) THEN json_type(d.meta,'$.thread_id') END AS discovery_thread_type,
          ${family('d')} AS discovery_family
        FROM documents d WHERE d.doc_uid IN (SELECT value FROM json_each(?1))
          AND EXISTS (SELECT 1 FROM chunks c WHERE c.doc_uid=d.doc_uid AND ${boundary(pointer)})
      ), recent_documents AS MATERIALIZED (
        -- LIMIT on matching output did not bound work: fifty seeds walked
        -- the entire entity's JSON metadata. Bound physical candidates BEFORE
        -- authorization/JSON comparisons. An extra ID only proves truncation.
        SELECT doc_uid,rowid AS physical_rowid FROM documents ORDER BY rowid DESC LIMIT 501
      ), candidate_ids AS MATERIALIZED (
        SELECT doc_uid FROM (SELECT doc_uid FROM recent_documents ORDER BY physical_rowid DESC LIMIT 500)
        ${ledger ? `UNION SELECT edge.successor_doc_uid FROM seeds seed
          CROSS JOIN memory_supersessions edge WHERE edge.predecessor_doc_uid=seed.doc_uid
            AND edge.predecessor_content_hash=seed.content_hash` : ''}
      ), candidate_documents AS MATERIALIZED (
        -- Keep the bounded IDs outermost. SQLite otherwise scans documents
        -- and builds an automatic index on the tiny candidate table.
        -- Parse container identities and check admission once per candidate,
        -- rather than once per seed/candidate pair (metadata can be large).
        SELECT d.*, ${threadKey} AS discovery_thread, ${family('d')} AS discovery_family
        FROM candidate_ids candidate CROSS JOIN documents d ON d.doc_uid=candidate.doc_uid
          JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
        WHERE ${boundary(pointer)}${memoryClause}
      )
      SELECT ${retrievalCandidateProjection(boundThinkText, true, {uri:'d.uri', predecessor_id:'seed.doc_uid'})},
        CASE WHEN (seed.discovery_thread_type='text' AND length(seed.discovery_thread)>0)
          OR seed.discovery_family IS NOT NULL THEN 1 ELSE 0 END AS _discovery_container_required,
        (SELECT count(*) <= 500 FROM recent_documents) AS _discovery_page_exhaustive,
        CASE WHEN ${correction} THEN 'verified_correction'
          WHEN ${thread} THEN 'same_thread_candidate' ELSE 'same_family_candidate' END AS discovery_reason,
        0 AS score
      FROM seeds seed LEFT JOIN candidate_documents d ON d.doc_uid<>seed.doc_uid
        AND d.entity_slug IS seed.entity_slug AND d.client IS seed.client
        AND (${correction} OR (d.date_reliable=1 AND d.document_date>seed.document_date AND (
          (${thread}) OR (d.source=seed.source AND seed.discovery_family IS NOT NULL AND d.discovery_family=seed.discovery_family)
        )))
      LEFT JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
      LEFT JOIN sources src ON src.name=d.source
      ORDER BY d.document_date DESC,d.doc_uid,seed.doc_uid LIMIT 101`)
      .bind(JSON.stringify(ids),...f.params,...s.params,...a.params).all();
  });
  const unavailable = () => rows.map(row => ({...row,selection:{state:'unknown',reason:'discovery_unavailable',
    newer_record:null,operative_record:null,checked_scope:'authorized_links_and_containers',complete:false}}));
  let found, timer;
  try {
    const work = async () => {
      try { return await run(currentMemorySql('d')); }
      catch (error) {
        if (expired) throw error;
        if (!await legacySchemaMayReadWithoutMemorySupersessions(env,error)) throw error;
        return run('',false);
      }
    };
    found = await Promise.race([work(), new Promise((_,reject) => {
      timer=setTimeout(() => { expired=true; reject(new Error('successor discovery deadline')); }, SUCCESSOR_DISCOVERY_TIMEOUT_MS);
    })]);
  } catch (error) {
    if (memorySupersessionIntegrityFailure(error)) throw error;
    // D1 cannot cancel an issued statement. The SQL work bound matters as
    // well as this wait bound. A late failure cannot launch another read.
    return unavailable();
  } finally { clearTimeout(timer); }
  if (found.results?.some(row => row.retrieval_projection_incomplete)) onIncompleteProjection?.();
  // The same snapshot can prove no declared container exists, or that the
  // entire physical page was checked and the seed had no linked neighbor.
  // Exact correction edges are still checked beyond the page.
  const completeSeeds = new Set((found.results || []).filter(row => row._discovery_container_required === 0 ||
    (row._discovery_page_exhaustive === 1 && !row.doc_uid)).map(row => row.predecessor_id));
  const neighbors = filterThinkCandidates((found.results || []).filter(r=>r.doc_uid)
    .map(({_discovery_container_required,_discovery_page_exhaustive,...r})=>({...r,snippet:r.text})),{question}).rows;
  const output = [], seen = new Set();
  const put = row => { if(!seen.has(row.doc_uid)){seen.add(row.doc_uid);output.push(row);} };
  for(const row of rows) {
    const candidates=neighbors.filter(n=>n.predecessor_id===row.doc_uid);
    const newer=candidates[0];
    put({...row,selection:{state:newer?'unresolved':'unknown',
      // The bounded container page cannot certify absence, even if it found
      // no neighbor. Use the existing caution/scoring path, never the
      // projection-incomplete bit (which would withhold the readable seed).
      reason:newer?newer.discovery_reason:completeSeeds.has(row.doc_uid)?'no_verified_successor_found':'discovery_unavailable',
      newer_record:newer?{id:newer.doc_uid,date:newer.document_date!=null && Number.isFinite(Number(newer.document_date))?new Date(Number(newer.document_date)).toISOString():null,date_basis:newer.date_source || 'unverified'}:null,
      operative_record:null,checked_scope:'authorized_links_and_containers',complete:false}});
    // Keep the supporting candidate next to its seed, ahead of unrelated hits.
    // The answer must read both; a timestamp alone never selects governing terms.
    for(const next of candidates.slice(0,2)) {
      const {predecessor_id,discovery_reason,...candidate}=next;
      // Existing rows were assessed before fusion. Reassessing those rows can
      // mistake raw OCR for legacy native text; only new neighbors enter here.
      put({...assess(candidate),selection:{state:'unresolved',reason:discovery_reason,newer_record:null,
        operative_record:null,checked_scope:'authorized_links_and_containers',complete:false}});
    }
  }
  return output;
}

// Old labels remain searchable only as private seeds for exact verified edges.
// This separate bounded lane never exports the historical seed or authorizes a
// title/subject guess. It is disabled once overload recovery is selected.
export async function discoverCorrectionSearchSeeds(env,query,{filters={},scope=null,access=null,boundThinkText=false,onIncompleteProjection}={}) {
  const terms=keywordSearchTerms(query);if(!terms)return [];
  const f=filterSql(filters,'c',2,{ named:true }),s=scopeSql(scope,'d',f.nextParam),a=documentAccessSql(access,'c','d',s.nextParam);
  const boundary=pointer=>`d.deleted_at IS NULL${f.clause}${s.clause}${a.clause}${customApiVisibilitySql('d',pointer)}`;
  try {
    const result=await readWithCustomApiVisibility(env,pointer=>env.DB.prepare(`/* verified-correction-search */
      WITH correction_candidates AS MATERIALIZED (
        SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?1 LIMIT 400
      ), authorized_predecessors AS MATERIALIZED (
        SELECT DISTINCT d.doc_uid,d.content_hash FROM correction_candidates candidate
        JOIN chunks c ON c.id=candidate.rowid JOIN documents d ON d.doc_uid=c.doc_uid
        WHERE ${boundary(pointer)}
      )
      SELECT ${retrievalCandidateProjection(boundThinkText, true, {uri:'d.uri'})},0 AS score
      FROM authorized_predecessors seed
      JOIN memory_supersessions edge ON edge.predecessor_doc_uid=seed.doc_uid AND edge.predecessor_content_hash=seed.content_hash
      JOIN documents d ON d.doc_uid=edge.successor_doc_uid AND d.content_hash=edge.successor_content_hash
      JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
      LEFT JOIN sources src ON src.name=d.source
      WHERE ${boundary(pointer)}${currentMemorySql('d')}
      ORDER BY d.document_date DESC,d.doc_uid LIMIT 50`)
      .bind(terms,...f.params,...s.params,...a.params).all());
    if (result.results?.some(row => row.retrieval_projection_incomplete)) onIncompleteProjection?.();
    return filterThinkCandidates((result.results || []).map(row=>({...row,snippet:row.text})),{question:query}).rows;
  } catch(error) {
    if(await legacySchemaMayReadWithoutMemorySupersessions(env,error))return [];
    throw error;
  }
}
