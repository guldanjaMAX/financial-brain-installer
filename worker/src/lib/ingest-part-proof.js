import { pointer } from './dedupe.js';
import { jsonResponse, privateNoStore } from './core.js';
import { chunkGeometry } from './store.js';
import { activeChunkSql } from './retained-ingest.js';

// Only counts leave this owner-only read. Never return OCR text, diagnostics,
// the model, or the original locator. An older receipt with missing counts
// supplies no authority to replace the document.
function picturePages(raw) {
  let ocr;
  try { ocr = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(ocr?.per_page) || !ocr.pages_total || ocr.pages_total !== ocr.per_page.length ||
      ocr.pages_unreadable !== 0 || ocr.pages_omitted || ocr.keeps_typed_text ||
      !ocr.per_page.every((p,i) => p?.page === i+1 && !p.typed && !p.unreadable_marks &&
        (p.status === "blank" || p.status === "read" && Number.isSafeInteger(p.chars) && p.chars > 0))) return null;
  return ocr.per_page.map(p => p.status === "blank" ? 0 : p.chars);
}

// Part proof grants no removal authority. Gmail can also record a witness at
// the exact proof snapshot, so a restored branch cannot reuse a lost cut.
export async function handleIngestPartProof(env, request, { writesPaused = false } = {}) {
  const reply = (body, status = 200) => privateNoStore(jsonResponse(body, status));
  const invalid = () => reply({ error: 'Part readback needs bounded exact source identities.' }, 400);
  if (!request.body) return invalid();
  const reader = request.body.getReader(), chunks = [];
  let length = 0, body;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 32768) { await reader.cancel(); return invalid(); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return invalid(); }
  const pictures = request.headers.get("X-Brain-Picture-Check") === "1";
  const calendarRevision = body?.calendar_revision === true;
  const gmailWitness = Object.hasOwn(body ?? {}, "gmail_previous_cut");
  const fields = calendarRevision ? "calendar_revision,source,source_ids"
    : gmailWitness ? "gmail_previous_cut,source,source_ids" : "source,source_ids";
  if (!body || Object.keys(body).sort().join(',') !== fields ||
      (gmailWitness && body.gmail_previous_cut !== null &&
        (typeof body.gmail_previous_cut !== "string" || !/^[a-f0-9]{32}$/.test(body.gmail_previous_cut))) ||
      typeof body.source !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.source) ||
      !Array.isArray(body.source_ids) || body.source_ids.length < 1 || body.source_ids.length > 50 ||
      body.source_ids.some(id => typeof id !== 'string' || !id || id.length > 500 || /[\u0000-\u001f]/.test(id)) ||
      new Set(body.source_ids).size !== body.source_ids.length) return invalid();
  if (gmailWitness && writesPaused) return reply({ error: 'Saved-mail verification is paused during the Brain update.' }, 503);
  // One transactional snapshot binds the marker and all bounded PK readbacks.
  // Count a capped active range, never the corpus or retained obsolete tails.
  const [marker, rows, witness] = await env.DB.batch([
    env.DB.prepare('SELECT instance,nonce,generation FROM ingest_removal_generation WHERE id=1'),
    env.DB.prepare(`SELECT d.source_id,d.content_hash,
      ${pictures ? `CASE WHEN d.text_source='ocr' AND json_valid(d.meta)
        THEN json_extract(d.meta, '$.ocr') END AS picture,` : ""}
      ${calendarRevision ? `d.document_date, CASE WHEN json_extract(d.meta, '$.status') IS NOT 'cancelled'
        THEN json_extract(d.meta, '$.calendar_revision') END AS calendar_revision,` : ""}
      (SELECT json_object('n',count(*),'distinct_n',count(DISTINCT chunk_ix),'first',min(chunk_ix),'last',max(chunk_ix))
       FROM (SELECT c.chunk_ix FROM chunks c WHERE c.doc_uid=head.doc_uid${activeChunkSql('c','head')} ORDER BY c.chunk_ix LIMIT 513)) AS chunk_range
      FROM json_each(?1) j CROSS JOIN documents d ON d.doc_uid=?2 || ':' || j.value
      JOIN documents head ON head.doc_uid=coalesce(${pointer('d')},d.doc_uid)
        AND head.source=d.source AND head.zone IS d.zone AND head.content_hash=d.content_hash
        AND head.deleted_at IS NULL AND ${pointer('head')} IS NULL
      WHERE d.source=?2 AND d.source_id=j.value AND d.deleted_at IS NULL`).bind(JSON.stringify(body.source_ids),body.source),
    ...(gmailWitness ? [
      env.DB.prepare("SELECT nonce FROM gmail_saved_proof_witness WHERE source=?1").bind(body.source),
      env.DB.prepare(`INSERT INTO gmail_saved_proof_witness (source,nonce)
        SELECT ?1, nonce FROM ingest_removal_generation WHERE id=1
        ON CONFLICT(source) DO UPDATE SET nonce=excluded.nonce
        WHERE gmail_saved_proof_witness.nonce IS NOT excluded.nonce`).bind(body.source),
    ] : []),
  ]);
  const database = marker?.results?.[0];
  if (!database || !/^[a-f0-9]{32}$/.test(database.instance) || !/^[a-f0-9]{32}$/.test(database.nonce) ||
      !Number.isSafeInteger(database.generation) || database.generation < 0) {
    return reply({ error: 'Current database part proof is unavailable.' }, 503);
  }
  const parts = [];
  for (const row of rows.results) {
    const range = JSON.parse(row.chunk_range);
    if (/^[a-f0-9]{64}$/.test(row.content_hash) && range.n > 0 && range.n <= 512 &&
        range.distinct_n === range.n && range.first === 0 && range.last === range.n - 1) {
      parts.push({source_id:row.source_id,content_hash:row.content_hash,chunk_count:range.n,
        ...(pictures ? { picture_pages:picturePages(row.picture) } : {}),
        ...(calendarRevision && /^[a-f0-9]{64}$/.test(row.calendar_revision) ? {
          calendar_revision:row.calendar_revision,document_date:row.document_date,
        } : {})});
    }
  }
  return reply({ source:body.source, database, geometry:chunkGeometry(env), parts,
    ...(gmailWitness ? { previous_cut_preserved: witness?.results?.[0]?.nonce === body.gmail_previous_cut } : {}) });
}
