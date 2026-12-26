import { jsonResponse, privateNoStore } from './core.js';

/** Read one physical base and at most one part candidate in one snapshot.
 * Ambiguous legacy parts also hold coverage: absence, rather than a guessed
 * family expansion or deletion preview, is the proof this narrow check needs.
 */
export async function handleDriveFamily(env, request) {
  const reply = (body, status = 200) => privateNoStore(jsonResponse(body, status));
  const invalid = () => reply({ error: 'Drive family readback needs one exact source and file identity.' }, 400);
  if (!request.body) return invalid();
  const reader = request.body.getReader(), chunks = [];
  let length = 0, body;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 1024) { await reader.cancel(); return invalid(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return invalid(); }
  const split = Number.isSafeInteger(body?.part_count) && body.part_count >= 2 &&
    Number.isSafeInteger(body.after) && body.after >= 0 && body.after <= body.part_count;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).sort().join(',') !== (split ? 'after,file_id,part_count,source' : 'file_id,source') ||
      typeof body.source !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.source) ||
      typeof body.file_id !== 'string' || !/^[A-Za-z0-9_-]{1,250}$/.test(body.file_id)) return invalid();
  const uid = `${body.source}:${body.file_id}`;
  if (split) {
    // Seek a bounded page, including any obsolete or ambiguous sibling. The
    // caller compares this cut with the exact hashes and active chunk ranges.
    const prefix = uid + '#part';
    const start = body.after ? prefix + body.after + 'of' + body.part_count : prefix;
    const [marker, base, page] = await env.DB.batch([
      env.DB.prepare('SELECT instance,nonce,generation FROM ingest_removal_generation WHERE id=1'),
      env.DB.prepare('SELECT doc_uid FROM documents WHERE doc_uid=?1 LIMIT 1').bind(uid),
      env.DB.prepare(`SELECT /* drive_family_parts */ doc_uid,source,source_id,deleted_at,
        json_extract(meta,'$.part_of') AS parent, json_extract(meta,'$.part_count') AS total,
        json_extract(meta,'$.part') AS n, json_type(meta,'$.family_of') AS other
        FROM documents WHERE doc_uid ${body.after ? '>' : '>='} ?1 AND doc_uid < ?2
        ORDER BY doc_uid LIMIT 51`).bind(start,uid+'#paru'),
    ]);
    const rows = page.results.slice(0,50);
    const valid = base.results.length === 0 && rows.every(r => r.source === body.source &&
      r.deleted_at === null && r.parent === body.file_id && r.total === body.part_count && r.other === null &&
      Number.isSafeInteger(r.n) && r.n > 0 && r.n <= body.part_count &&
      r.source_id === body.file_id+'#part'+r.n+'of'+body.part_count && r.doc_uid === body.source+':'+r.source_id);
    return reply({ source:body.source, file_id:body.file_id, base_doc_uid:uid, database:marker.results[0],
      parts:valid ? rows.map(r=>r.n) : null, more:page.results.length > 50 });
  }
  const row = await env.DB.prepare(`SELECT /* drive_family_base */ doc_uid,source,source_id,deleted_at,meta,
    (SELECT doc_uid FROM documents WHERE doc_uid >= ?2 AND doc_uid < ?3 ORDER BY doc_uid LIMIT 1) AS part_candidate
    FROM documents WHERE doc_uid = ?1 LIMIT 1`).bind(uid, `${uid}#part`, `${uid}#paru`).first();
  let meta;
  try { meta = JSON.parse(row?.meta); } catch { /* unknown provenance holds coverage */ }
  const same = row?.doc_uid === uid && row.source === body.source && row.source_id === body.file_id &&
    row.deleted_at === null && !row.part_candidate && meta && typeof meta === 'object' && !Array.isArray(meta) &&
    !Object.hasOwn(meta, 'part_of') && !Object.hasOwn(meta, 'family_of');
  return reply({ source: body.source, file_id: body.file_id, base_doc_uid: uid, same_identity_single_part: Boolean(same) });
}
