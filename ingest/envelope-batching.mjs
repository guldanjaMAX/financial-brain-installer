/**
 * Lightweight envelope splitting and request batching.
 *
 * Migration tools use the same wire limits as ordinary ingest, but they do not
 * extract files. Keeping this module free of the format registry prevents a
 * migration-only process from loading PDF, spreadsheet, archive, or email
 * packages it will never call. Its only shared dependency is the normalized
 * provenance contract used by the Worker boundary.
 */

import { normalizeIngestEnvelopeProvenance } from "../worker/src/lib/provenance-receipt.js";

/** Maximum content characters allowed in one document envelope. */
export const MAX_DOC_CHARS = 400_000;

/**
 * Split a document that cannot fit safely in one Worker request.
 *
 * Parts keep the original identity in their ids ("path#part2of3") so a
 * citation still points at the source document. Characters are the slicing
 * unit, but bytes are the request constraint, so multibyte text receives a
 * proportionally smaller character ceiling.
 */
export function splitOversized(envelope, maxChars = MAX_DOC_CHARS, {minimumChars=20_000} = {}) {
  // Establish the family before a part suffix changes storage identity. Every
  // split, retry and later chunk can then carry the original durable root.
  const rootedEnvelope = normalizeIngestEnvelopeProvenance(envelope);
  const text = rootedEnvelope.content || "";
  const bytes = new TextEncoder().encode(text).byteLength;
  const ratio = text.length ? bytes / text.length : 1;
  const effective = ratio > 1.05 ? Math.max(minimumChars, Math.floor(maxChars / ratio)) : maxChars;
  // effective already accounts for bytes. Multiplying the ratio back can
  // round below bytes at the exact ceiling and invent a #part1of1 family.
  if (text.length <= effective) return [rootedEnvelope];

  const parts = [];
  for (let i = 0; i < text.length; i += effective) parts.push(text.slice(i, i + effective));

  return parts.map((content, i) => ({
    ...rootedEnvelope,
    source_id: `${rootedEnvelope.source_id}#part${i + 1}of${parts.length}`,
    title: `${rootedEnvelope.title || rootedEnvelope.source_id} (part ${i + 1} of ${parts.length})`,
    content,
    metadata: {
      ...(rootedEnvelope.metadata || {}),
      ...(Array.isArray(rootedEnvelope.metadata?.attachment?.locations) ? {
        attachment: { ...rootedEnvelope.metadata.attachment,
          locations: rootedEnvelope.metadata.attachment.locations
            .filter(location => location.start < (i + 1) * effective && location.end > i * effective)
            .map(location => ({ ...location, start: Math.max(0, location.start - i * effective),
              end: Math.min(content.length, location.end - i * effective) })),
        },
      } : {}),
      part: i + 1,
      part_count: parts.length,
      part_of: rootedEnvelope.source_id,
    },
  }));
}

/** Measure the JSON bytes that actually travel over the wire. */
export function envelopeBytes(envelope) {
  return Buffer.byteLength(JSON.stringify(envelope), "utf8");
}

/**
 * Mirror of the worker's conservative D1 statement estimate for one envelope
 * (worker/src/lib/store.js: 9 fixed statements plus 2 per sliding-window
 * chunk at the default 1500/300 geometry). A bound receipt uses 12 fixed
 * statements plus one shared identity-key read. This per-envelope helper
 * charges that shared read every time, which is safely conservative when a
 * local batch contains more than one bound file. Deliberately duplicated
 * rather than imported: this module stays dependency-free by design, and a
 * test imports the worker's real estimator to prove the single-file case.
 */
export function estimatedStatements(envelope) {
  const body = String(envelope?.content || "");
  const chunks = !body.trim()
    ? 0
    : body.length <= 1500
      ? 1
      : 1 + Math.ceil((body.length - 1500) / 1200);
  return (envelope?.source_original_receipt != null ? 13 : 9) + chunks * 2;
}

/**
 * Group wrapped envelopes below every Worker request ceiling.
 *
 * maxStatements packs to ten percent under the worker's own 900-statement
 * budget, so estimator drift fails SMALL (a slightly shorter batch) instead
 * of large (a refused 413 wall). Found live: a two-day Drive catch-up packed
 * fifty chunky documents — 1,666 estimated statements — into one call the
 * worker rightly refused. Document count and bytes alone cannot see chunk
 * weight. splitOversized caps any single document at ~677 statements, so one
 * item always fits a batch alone.
 */
export function batches(items, { maxDocs = 50, maxBytes = 900_000, maxStatements = 810 } = {}) {
  const out = [];
  let cur = [];
  let bytes = 0;
  let statements = 0;
  for (const it of items) {
    const n = envelopeBytes(it.envelope);
    const s = estimatedStatements(it.envelope);
    if (cur.length && (cur.length >= maxDocs || bytes + n > maxBytes || statements + s > maxStatements)) {
      out.push(cur);
      cur = [];
      bytes = 0;
      statements = 0;
    }
    cur.push(it);
    bytes += n;
    statements += s;
  }
  if (cur.length) out.push(cur);
  return out;
}
