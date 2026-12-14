/** Unattended report agents receive write admission, never native money custody. */
import { ingestEnvelopeValidationError } from './ingest-envelope.js';
import { normalizeIngestEnvelopeProvenance } from './provenance-receipt.js';
import { sanitizeEnvelope, hasSensitiveTransportIdentity } from './secret-scan.js';

export const SOURCE_INGEST_ROUTE = '/api/agent/brain/ingest/batch';
export const SOURCE_INGEST_MAX_BODY_BYTES = 1_048_576;
const FIELDS = ['source_type', 'source_id_prefix', 'client_label', 'entity_slug'];
const CONTROL = /[\u0000-\u001f\u007f]/;
export function parseSourceIngest(value) {
  try { if (typeof value === 'string') value = JSON.parse(value); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== FIELDS.length || FIELDS.some(key => typeof value[key] !== 'string')) return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.source_type) ||
      value.source_id_prefix.length > 200 ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/$/.test(value.source_id_prefix) ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.entity_slug) ||
      !value.client_label || value.client_label.length > 120 || CONTROL.test(value.client_label) ||
      value.client_label !== value.client_label.trim()) return null;
  return Object.fromEntries(FIELDS.map(key => [key, value[key]]));
}

export async function sourceIngestSourceAllowed(env, source) {
  const row = await env.DB.prepare('SELECT kind FROM sources WHERE name=?1').bind(source).first();
  return row?.kind === 'upload' || row?.kind === 'custom_api';
}

export async function sourceIngestPriorAllowed(env, docs, binding) {
  const identities = [...new Set(docs.map(doc => `${doc.source_type}:${doc.source_id}`))];
  const { results } = await env.DB.prepare(`SELECT doc_uid, client, entity_slug, text_reliable, date_reliable
    FROM documents WHERE doc_uid IN (${identities.map(() => '?').join(',')})`).bind(...identities).all();
  if (!Array.isArray(results)) throw new Error('source binding read unavailable');
  // The shared upsert intentionally retains verified dates. An untrusted agent
  // must not inherit those flags, or relabel another entity's existing evidence.
  return results.every(row => identities.includes(row.doc_uid) && row.client === binding.client_label &&
    row.entity_slug === binding.entity_slug && Number(row.text_reliable) === 0 && Number(row.date_reliable) === 0);
}

/** Bound the actual stream, including metadata and titles, before JSON parsing. */
export async function readSourceIngestBody(request, photoAllowance = 0) {
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  const chunks = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > SOURCE_INGEST_MAX_BODY_BYTES + photoAllowance) { await reader.cancel(); return { status: 413 }; }
      chunks.push(value);
    }
    const buffer = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.byteLength; }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
    if (bytes > SOURCE_INGEST_MAX_BODY_BYTES && (body?.kind !== 'photo' ||
        typeof body.content_base64 !== 'string' || bytes - body.content_base64.length > SOURCE_INGEST_MAX_BODY_BYTES)) return { status: 413 };
    return { body };
  } catch { return { status: 400 }; }
}

export function scopedIngestEnvelopes(body, binding) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => key !== 'docs') || !Array.isArray(body.docs) || !body.docs.length) return { status: 400 };
  if (body.docs.length > 50) return { status: 413 };
  const docs = [];
  for (const raw of body.docs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || hasSensitiveTransportIdentity(raw) ||
        raw.source_type !== binding.source_type || typeof raw.source_id !== 'string' ||
        !raw.source_id.startsWith(binding.source_id_prefix) || raw.source_id.length <= binding.source_id_prefix.length ||
        raw.source_id.length > 512 || raw.source_id !== raw.source_id.trim() || CONTROL.test(raw.source_id) ||
        Object.hasOwn(raw, 'source_original_receipt') || raw.text_reliable === true || raw.date_reliable === true ||
        raw.metadata?.client_name !== binding.client_label || raw.metadata?.entity_slug !== binding.entity_slug ||
        (raw.metadata?.client !== undefined && raw.metadata.client !== binding.client_label)) return { status: 403 };
    // Agent reports cannot attest another record's lineage, physical family or
    // extraction quality. Keep ordinary report metadata; provenance is synthesized
    // conservatively by the shared normalizer, as for any unverified upload.
    if (['evidence_lineage', 'provenance_receipt', 'family_of', 'part_of', 'part', 'part_count'].some(key => Object.hasOwn(raw.metadata, key))) return { status: 403 };
    const doc = normalizeIngestEnvelopeProvenance(sanitizeEnvelope({ ...raw, date_reliable: false, text_reliable: false }));
    if (doc.source_type !== raw.source_type || doc.source_id !== raw.source_id ||
        doc.metadata.client_name !== binding.client_label || doc.metadata.entity_slug !== binding.entity_slug ||
        ingestEnvelopeValidationError(doc)) return { status: 403 };
    docs.push(doc);
  }
  return { docs };
}

/** No database error, corpus summary or prior revision text leaves this door. */
export function sourceIngestReceipt(body) {
  return Object.fromEntries(['created', 'updated', 'unchanged', 'refused', 'failed', 'total'].map(key => [key, body[key]]).concat([
    ['results', body.results.map(row => Object.fromEntries(
      ['source_type', 'source_id', 'status', 'chunks', 'doc_uid', 'labels', 'code', 'retryable', 'retry_class'].filter(key => row[key] !== undefined).map(key => [key, row[key]]),
    ))],
  ]));
}
