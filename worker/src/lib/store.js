import {isWorkerStorageFull} from "./storage.js";
import { aliasGuard, existingContent, hasCopies, hasPeer, promoteCopies } from './dedupe.js';
import { prepare as prepareWrite } from "./commit-boundary.js";
import { activeChunkSql, retainedIngestRequested, checkpointRetainedIngest, retainedActivationStatements, RetainedIngestAdmissionError } from "./retained-ingest.js";
import { withContentFreshness } from './content-freshness.js';
import { measureQueryStage } from "./query-timing.js";
/**
 * store — one retrieval interface, two backends.
 *
 * The product backend is "d1", which keeps the entire brain inside the single
 * Cloudflare account the client already owns. The Supabase adapter remains only
 * as a migration source, comparison path and temporary rollback while an
 * existing corpus is moved onto the same architecture every client installs.
 *
 * The point of this file is that index.js should never know which. Every
 * difference between the two backends is absorbed here, so migration comparison
 * and temporary rollback do not require a rewrite of the endpoints.
 *
 * SHAPE CONTRACT, honoured by both backends:
 *
 *   search()  -> { results: [{ chunk_uid, source, title, snippet, ts, score }],
 *                  degraded: string|null, degraded_reason: string|null }
 *
 * `degraded` is load-bearing in the same way `ts` is. It is the ONLY field that
 * separates "the corpus holds nothing" from "part of the search never ran", and
 * a zero-result response that drops it lets a consumer state an absence it
 * cannot verify. See worker/src/lib/retrieval-status.js.
 *   ingest()  -> { doc_uid, action: created|unchanged|updated, chunks, queued }
 *   stats()   -> { rows: [{ source_type, total, embedded, last_ingested }] }
 *
 * `ts` is a DOCUMENT date or null, never a file-touch timestamp. A null here
 * is load-bearing: it is what lets the gap engine say "undated" honestly
 * instead of asserting recency it has not earned.
 */

import * as d1 from "./store-d1.js";
import { OWNER_NOTES_SOURCE, readOwnerNoteReceipt } from "./owner-notes.js";
import { embedText, supabaseRpc } from "./supabase.js";
import { sanitizeEnvelope, sanitizeSensitiveLinks } from "./secret-scan.js";
import { scopeIsUnrestricted } from "./grants.js";
import { parseCanonicalEvidenceDate } from "./query-intent.js";
import { evidenceTextBasis } from "./evidence-authority.js";
import {
  attachEvidenceLineage, evidenceLineageFor, evidenceLineageRootIds,
} from "./evidence-lineage.js";
import {
  hasStoredProvenanceMarker,
  normalizeIngestEnvelopeProvenance,
  provenanceAssessmentMarker,
  provenanceReceiptTransitionError,
  storedProvenanceAssessment,
  TEXT_SOURCES,
} from "./provenance-receipt.js";
import { ingestEnvelopeValidationError } from "./ingest-envelope.js";
import {
  customApiLogicalSourceId,
} from "./custom-api-visibility.js";
import {
  deriveSourceOriginalId,
  hashSourceOriginalResultBinding,
  loadSourceOriginalSigningKey,
  normalizeSourceOriginalReceipt,
  SOURCE_ORIGINAL_BINDING_CONTRACT_VERSION,
  SOURCE_ORIGINAL_TENANT_ID,
} from "./source-original-binding.js";
import { readDocumentSummary } from "./documents-summary.js";

export { TEXT_SOURCES } from "./provenance-receipt.js";

export class ProvenanceTransitionError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProvenanceTransitionError";
    this.code = "provenance_transition_refused";
    this.status = 409;
  }
}

export const D1 = "d1";
export const SUPABASE = "supabase";

const exactOccurredAt = (value, dateSource) =>
  dateSource === "calendar:event_start" && typeof value === "string" && value.includes("T") &&
    parseCanonicalEvidenceDate(value) !== null
    ? value
    : null;

export function backendOf(env) {
  const declared = (env.STORAGE || "").toLowerCase();
  if (declared === D1 || declared === SUPABASE) return declared;
  // Infer rather than guess wrong. A worker with a Vectorize binding and no
  // Supabase credentials can only be a D1 install.
  if (env.VECTORIZE && !env.SUPABASE_URL) return D1;
  return SUPABASE;
}

/* ------------------------------------------------------------------ chunking */

// Keep the body below the embedding model's effective 512-token window even
// after the title header is added. The previous 2000/500 geometry made 93% of
// The first large field D1 corpus was long enough to be truncated before embedding.
export const CHUNK_SIZE = 1500;
export const CHUNK_OVERLAP = 300;
// Cloudflare's paid Workers limit counts every statement submitted through a
// D1 batch, not merely one service-binding round trip. Leave ten percent of the
// 1,000-query invocation limit for platform/runtime evolution rather than
// discovering the cap after half a request has durable pending revisions.
export const D1_INGEST_STATEMENT_BUDGET = 900;

export function chunkGeometry(env = {}) {
  const rawSize = Number.parseInt(env.CHUNK_SIZE, 10);
  const rawOverlap = Number.parseInt(env.CHUNK_OVERLAP, 10);
  const size = Number.isFinite(rawSize) ? Math.min(Math.max(rawSize, 256), 1800) : CHUNK_SIZE;
  const overlap = Number.isFinite(rawOverlap) ? Math.min(Math.max(rawOverlap, 0), size - 1) : CHUNK_OVERLAP;
  return { size, overlap };
}

function conservativeChunkCount(content, geometry) {
  const body = String(content || "");
  if (!body.trim()) return 0;
  if (body.length <= geometry.size) return 1;
  return 1 + Math.ceil((body.length - geometry.size) / (geometry.size - geometry.overlap));
}

/**
 * Bound one HTTP batch before its first D1 statement.
 *
 * This intentionally assumes every document changed, every unique-document
 * preflight failed after consuming its reads, every source needs its own stats
 * refresh/readback, and every document needs the larger resumable stage. A
 * bound receipt reserves three additional per-document statements plus one
 * request-wide identity-key read. The estimate is therefore above the normal
 * path while still accepting the ordinary 50-message replay shape.
 */
export function estimateD1IngestStatements(env, envelopes) {
  const geometry = chunkGeometry(env);
  let hasSourceOriginalReceipt = false;
  const perDocument = (envelopes || []).reduce((total, envelope) => {
    const chunks = conservativeChunkCount(envelope?.content, geometry);
    const bound = envelope?.source_original_receipt != null;
    if (bound) hasSourceOriginalReceipt = true;
    return total + (bound ? 12 : 9) + (chunks * 2);
  }, 0);
  return perDocument + (hasSourceOriginalReceipt ? 1 : 0);
}

/**
 * Sliding window, same geometry as the Drive indexer so a document chunked by
 * either path lands the same way and a citation means the same thing.
 *
 * The document's identity is prepended to every chunk BEFORE embedding, so a
 * fragment that says only "we agreed to defer it" still carries what "it" was
 * about. Cheap, and it is the difference between a retrievable chunk and a
 * floating sentence.
 */
export function chunkText(text, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP, header = "", locations = null } = {}) {
  const body = String(text || "");
  if (!body.trim()) return [];
  // Only the reviewed attachment projection enters chunk text. Arbitrary
  // metadata stays private. Offsets are relative to this physical part and
  // labels come from the shared sheet/PDF parser, never a heading regex.
  const located = Array.isArray(locations) && locations.length <= 1000 && locations.every(location =>
    Number.isSafeInteger(location?.start) && Number.isSafeInteger(location?.end) &&
    location.start >= 0 && location.end > location.start && location.end <= body.length &&
    typeof location.label === 'string' && location.label.length <= 128 && !/[\x00-\x1f\x7f]/.test(location.label))
    ? locations : [];
  const out = [];
  const step = Math.max(1, size - overlap);
  for (let start = 0; start < body.length; start += step) {
    const piece = body.slice(start, start + size).trim();
    const context = [...new Set(located.filter(location => location.start < start + size && location.end > start)
      .map(location => `[${location.label}]`))].join(' ');
    if (piece) out.push([header, context, piece].filter(Boolean).join('\n\n'));
    if (start + size >= body.length) break;
  }
  return out;
}

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function prepareD1Envelope(env, submittedEnvelope, {
  sourceOriginalSigningKey = () => loadSourceOriginalSigningKey(env),
} = {}) {
  let envelope = normalizeIngestEnvelopeProvenance(submittedEnvelope);
  // HTTP routes validate earlier for a useful 400 response, but storage is the
  // last common mutation boundary for direct first-party callers too. Never
  // let an internal path persist a malformed provenance claim by accident.
  const validationError = ingestEnvelopeValidationError(envelope);
  if (validationError) throw new TypeError(validationError);
  envelope = withContentFreshness(envelope);
  // Only the writer can define the active range of retained physical chunks.
  if (["brain_active_chunk_count", "duplicate_of"].some(k => Object.hasOwn(envelope.metadata || {}, k))) {
    const metadata = { ...envelope.metadata };
    delete metadata.brain_active_chunk_count;
    delete metadata.duplicate_of;
    envelope = { ...envelope, metadata };
  }
  const { source_type, source_id, content, title } = envelope;
  const docUid = `${source_type}:${source_id}`;
  const md = envelope.metadata || {};
  const owns = (key) => Object.prototype.hasOwnProperty.call(md, key);
  const hasEntity = owns("entity_slug") && typeof md.entity_slug === "string" &&
    /^[a-z0-9][a-z0-9_-]{0,63}$/.test(md.entity_slug);
  const hasClient = owns("client_name") || owns("client");
  const hasCategory = owns("category");
  const hasTopFolder = owns("top_folder");
  const hasPlatform = owns("platform");
  const incomingEntity = hasEntity ? md.entity_slug : null;
  const incomingClient = md.client_name || md.client || null;
  const incomingCategory = md.category || null;
  const incomingTopFolder = md.top_folder || null;
  const incomingPlatform = md.platform || null;
  const docDate = envelope.occurred_at ? Date.parse(envelope.occurred_at) : null;
  // How the text was OBTAINED, as opposed to what it says. The shared boundary
  // makes omission explicit as unknown/false. Storage must never turn an
  // absent producer claim into native/reliable provenance.
  const textSource = TEXT_SOURCES.has(envelope.text_source) ? envelope.text_source : "unknown";
  const textReliable = envelope.text_reliable === true && textSource !== "unknown";
  const geometry = chunkGeometry(env);
  // Geometry is part of storage identity. A deploy that corrects chunk size
  // must re-chunk unchanged documents on their next ingest instead of taking
  // the content-only no-op path forever.
  const hash = await sha256Hex(`chunk-v1:${geometry.size}:${geometry.overlap}\0${content}`);
  const provenanceMarker = await provenanceAssessmentMarker(envelope);
  const prepared = {
    envelope,
    source_type,
    source_id,
    content,
    title,
    docUid,
    md,
    hasEntity,
    hasClient,
    hasCategory,
    hasTopFolder,
    hasPlatform,
    incomingEntity,
    incomingClient,
    incomingCategory,
    incomingTopFolder,
    incomingPlatform,
    textSource,
    textReliable,
    docDate,
    geometry,
    hash,
    provenanceMarker,
  };
  const sourceOriginal = sourceOriginalInput(prepared);
  if (sourceOriginal) {
    const receipt = normalizeSourceOriginalReceipt(sourceOriginal.source_original_receipt);
    const signingKey = await sourceOriginalSigningKey();
    prepared.sourceOriginalIdentity = Object.freeze({
      locator: sourceOriginal.locator,
      receipt,
      original_id: await deriveSourceOriginalId(signingKey, {
        source: source_type,
        locator_kind: receipt.locator_kind,
        locator: sourceOriginal.locator,
      }),
    });
  }
  return prepared;
}

/**
 * Recompute the exact durable content marker for a D1 envelope.
 *
 * This is intentionally narrower than exposing the full prepared write. The
 * conversational owner-note lifecycle uses it only for same-primary
 * read-after-write verification, so a successful HTTP response cannot be
 * mistaken for proof that the intended content reached the intended row.
 */
// Only the refresh builder uses this inert preparation capability. The normal
// HTTP/laptop ingest keeps its existing staging and verification path.
export async function prepareD1RefreshDocument(env, envelope, {digest,observedAt} = {}) {
  if (!/^[a-f0-9]{64}$/.test(digest || '') || !Number.isSafeInteger(observedAt) || observedAt < 0) throw new TypeError('invalid refresh revision');
  const {prepare} = await import('./commit-boundary.js');
  const captured = new WeakMap();
  function statement(sql,args=[]) {
    const s={bind:(...next)=>statement(sql,next),first:()=>env.DB.prepare(sql).bind(...args).first()};
    captured.set(s,{sql,args}); return s;
  }
  const convert=s=>{const entry=captured.get(s);if(!entry)throw new TypeError('uncaptured refresh statement');return prepare(entry.sql).bind(...entry.args);};
  const preparedDB={prepare:sql=>prepare(sql)};
  // Reads use the metered real database; no write method is available here.
  return d1Backend.ingest({...env,DB:{prepare:sql=>statement(sql)}},envelope,
    {atomicRefresh:{digest,observedAt,convert,preparedDB}});
}

export async function expectedD1ContentHash(env, envelope) {
  return (await prepareD1Envelope(env, envelope)).hash;
}

function jsonValue(raw, fallback = {}) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// SQLite json_patch follows JSON Merge Patch semantics. Mirror it here only to
// decide whether the persisted row is truly unchanged; D1 remains the writer.
function mergeJsonPatch(target, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const base = target && typeof target === "object" && !Array.isArray(target)
    ? structuredClone(target)
    : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete base[key];
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      base[key] = mergeJsonPatch(base[key], value);
    } else {
      base[key] = structuredClone(value);
    }
  }
  return base;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const safePriorString = (value) => typeof value === "string" ? sanitizeSensitiveLinks(value) : value;

/**
 * Derive the row D1 will hold after its preserve-when-omitted update rules.
 * Previously the no-op check covered only title and filter columns. A safety
 * transform in URI or arbitrary JSON metadata could therefore be skipped even
 * though the old private URL remained durable and vector-adjacent.
 */
function d1PersistedState(prior, prepared) {
  const current = prior || {};
  const safeTitle = safePriorString(current.title);
  const safeUri = safePriorString(current.uri);
  const safeDateSource = safePriorString(current.date_source);
  const safeEntity = safePriorString(current.entity_slug);
  const safeClient = safePriorString(current.client);
  const safeCategory = safePriorString(current.category);
  const safeTopFolder = safePriorString(current.top_folder);
  const safePlatform = safePriorString(current.platform);

  const priorMeta = jsonValue(current.meta);
  const safePriorMeta = sanitizeEnvelope({ metadata: priorMeta }).metadata || {};
  const priorProvenance = storedProvenanceAssessment({
    ...current,
    source: prepared.source_type,
    source_id: prepared.source_id,
    authority_meta: safePriorMeta,
  });
  const transitionError = provenanceReceiptTransitionError(safePriorMeta, prepared.md, {
    priorTextSource: current.text_source ?? "unknown",
    priorTextReliable: current.text_reliable,
    incomingTextSource: prepared.textSource,
    incomingTextReliable: prepared.textReliable,
    sameContent: current.content_hash === prepared.hash,
    priorProvenanceAssessed: hasStoredProvenanceMarker(current, priorProvenance),
  });
  if (transitionError) throw new ProvenanceTransitionError(transitionError);
  // Provenance is an exact versioned unit, not an extensible merge patch.
  // Remove every prior provenance-bearing field before applying the incoming
  // unit. Otherwise a legacy family marker or lineage object could survive an
  // authoritative reingest and make the newly validated receipt false after it
  // reaches D1.
  const targetBaseMeta = { ...safePriorMeta };
  const provenanceKeys = ["provenance_receipt", "evidence_lineage", "family_of", "part_of"];
  // A photo reference belongs to one revision. A recursive merge would
  // carry its size and media type into a later inline photo or native file.
  if (safePriorMeta.ocr?.original_byte_count != null || prepared.md.ocr?.original_byte_count != null) {
    provenanceKeys.push("ocr");
  }
  for (const key of provenanceKeys) {
    delete targetBaseMeta[key];
  }
  const targetMeta = mergeJsonPatch(targetBaseMeta, prepared.md);
  // When a metadata-only revision reasserts the same semantic receipt with a
  // different object-key order, retain the prior representation. The D1
  // invalidation trigger is intentionally conservative and compares stored
  // JSON values, so this prevents a harmless serialization reorder from
  // demoting an otherwise unchanged receipt.
  for (const key of provenanceKeys) {
    if (Object.prototype.hasOwnProperty.call(safePriorMeta, key) &&
        Object.prototype.hasOwnProperty.call(targetMeta, key) &&
        canonicalJson(safePriorMeta[key]) === canonicalJson(targetMeta[key])) {
      targetMeta[key] = safePriorMeta[key];
    }
  }
  const targetProvenance = storedProvenanceAssessment({
    source: prepared.source_type,
    source_id: prepared.source_id,
    text_source: prepared.textSource,
    text_reliable: prepared.textReliable,
    authority_meta: targetMeta,
  });
  if (!targetProvenance.provenance_assessed ||
      targetProvenance.provenance_status !== prepared.provenanceMarker.provenance_receipt_status ||
      targetProvenance.provenance_reason !== prepared.provenanceMarker.provenance_receipt_reason) {
    throw new TypeError("the persisted provenance unit does not match its validated assessment marker");
  }
  const incomingDateSource = prepared.envelope.date_source ?? (prepared.docDate ? "provided" : null);
  const forceDateSourceSafety = safeDateSource !== current.date_source;
  const replaceDate = Boolean(prepared.envelope.date_reliable) || current.document_date == null;
  const targetDateSource = forceDateSourceSafety
    ? safeDateSource
    : replaceDate ? incomingDateSource : current.date_source ?? null;

  const forceEntitySafety = safeEntity !== current.entity_slug;
  const forceClientSafety = safeClient !== current.client;
  const forceCategorySafety = safeCategory !== current.category;
  const forceTopFolderSafety = safeTopFolder !== current.top_folder;
  const forcePlatformSafety = safePlatform !== current.platform;

  return {
    title: prepared.title != null ? prepared.title : safeTitle ?? null,
    uri: prepared.envelope.uri != null ? prepared.envelope.uri : safeUri ?? null,
    document_date: replaceDate
      ? (Number.isFinite(prepared.docDate) ? prepared.docDate : null)
      : current.document_date ?? null,
    date_source: targetDateSource,
    date_reliable: Math.max(Number(current.date_reliable || 0), prepared.envelope.date_reliable ? 1 : 0),
    entity_slug: prepared.hasEntity ? prepared.incomingEntity : safeEntity ?? null,
    client: prepared.hasClient ? prepared.incomingClient : safeClient ?? null,
    category: prepared.hasCategory ? prepared.incomingCategory : safeCategory ?? null,
    top_folder: prepared.hasTopFolder ? prepared.incomingTopFolder : safeTopFolder ?? null,
    platform: prepared.hasPlatform ? prepared.incomingPlatform : safePlatform ?? null,
    text_source: prepared.textSource,
    text_reliable: prepared.textReliable ? 1 : 0,
    ...prepared.provenanceMarker,
    meta: targetMeta,
    // Bind a safe prior value only when an omitted incoming field would
    // otherwise preserve an already-stored capability URL.
    writeTitle: prepared.title != null ? prepared.title : safeTitle !== current.title ? safeTitle : null,
    writeUri: prepared.envelope.uri != null ? prepared.envelope.uri : safeUri !== current.uri ? safeUri : null,
    writeDateSource: forceDateSourceSafety ? safeDateSource : incomingDateSource,
    forceDateSourceSafety,
    writeEntity: prepared.hasEntity ? prepared.incomingEntity : safeEntity,
    writeClient: prepared.hasClient ? prepared.incomingClient : safeClient,
    writeCategory: prepared.hasCategory ? prepared.incomingCategory : safeCategory,
    writeTopFolder: prepared.hasTopFolder ? prepared.incomingTopFolder : safeTopFolder,
    writePlatform: prepared.hasPlatform ? prepared.incomingPlatform : safePlatform,
    writeHasEntity: prepared.hasEntity || forceEntitySafety,
    writeHasClient: prepared.hasClient || forceClientSafety,
    writeHasCategory: prepared.hasCategory || forceCategorySafety,
    writeHasTopFolder: prepared.hasTopFolder || forceTopFolderSafety,
    writeHasPlatform: prepared.hasPlatform || forcePlatformSafety,
    // The full target preserves unrelated metadata but replaces provenance as
    // one unit, including deletion of stale legacy keys.
    writeMeta: targetMeta,
    replaceMeta: true,
  };
}

function d1MetadataChanged(prior, prepared) {
  if (!prior) return false;
  const target = d1PersistedState(prior, prepared);
  return (
    target.title !== (prior.title ?? null) ||
    target.uri !== (prior.uri ?? null) ||
    target.document_date !== (prior.document_date ?? null) ||
    target.date_source !== (prior.date_source ?? null) ||
    target.date_reliable !== Number(prior.date_reliable || 0) ||
    target.entity_slug !== (prior.entity_slug ?? null) ||
    target.client !== (prior.client ?? null) ||
    target.category !== (prior.category ?? null) ||
    target.top_folder !== (prior.top_folder ?? null) ||
    target.platform !== (prior.platform ?? null) ||
    // A document that was OCR'd and is now readable from a real text layer (or
    // the reverse) must rewrite even when its text happens to hash the same,
    // or the corpus would keep claiming a provenance that is no longer true.
    target.text_source !== (prior.text_source ?? "unknown") ||
    target.text_reliable !== Number(prior.text_reliable ?? 0) ||
    target.provenance_receipt_version !== Number(prior.provenance_receipt_version || 0) ||
    target.provenance_receipt_status !== (prior.provenance_receipt_status ?? null) ||
    target.provenance_receipt_reason !== (prior.provenance_receipt_reason ?? null) ||
    target.provenance_receipt_digest !== (prior.provenance_receipt_digest ?? null) ||
    canonicalJson(target.meta) !== canonicalJson(jsonValue(prior.meta))
  );
}

function pendingRevisionMarker(hash) {
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  const revision = [...nonce].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `pending:${hash}:${revision}`;
}

function documentRevisionId() {
  const nonce = new Uint8Array(32);
  crypto.getRandomValues(nonce);
  const revision = [...nonce].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `rev-v1:${revision}`;
}

function sourceOriginalInput(prepared) {
  const receipt = prepared.envelope.source_original_receipt;
  if (!receipt) return null;
  const partOf = prepared.md.part_of;
  const locator = typeof partOf === "string" ? partOf : prepared.source_id;
  return { locator, source_original_receipt: receipt };
}

async function sourceOriginalBindingForRevision(env, prepared, {
  documentRevisionId: revisionId,
  documentContentHash = prepared.hash,
  provenanceReceiptDigest = prepared.provenanceMarker.provenance_receipt_digest,
} = {}) {
  const original = prepared.sourceOriginalIdentity;
  if (!original) return null;
  const receipt = Object.freeze({
    contract_version: SOURCE_ORIGINAL_BINDING_CONTRACT_VERSION,
    tenant_id: SOURCE_ORIGINAL_TENANT_ID,
    source: prepared.source_type,
    original_id: original.original_id,
    locator_kind: original.receipt.locator_kind,
    document_revision_id: revisionId,
    document_content_hash: documentContentHash,
    provenance_receipt_digest: provenanceReceiptDigest,
    original_content_sha256: original.receipt.original_content_sha256,
    original_byte_count: original.receipt.original_byte_count,
  });
  return Object.freeze({
    receipt,
    binding_hash: await hashSourceOriginalResultBinding(receipt),
  });
}

function sourceOriginalBindingReadbackSql() {
  return `(SELECT json_object(
            'contract_version',bound.contract_version,
            'tenant_id',bound.tenant_id,
            'source',bound.source,
            'original_id',bound.original_id,
            'locator_kind',bound.locator_kind,
            'document_revision_id',bound.document_revision_id,
            'original_content_sha256',bound.original_content_sha256,
            'original_byte_count',bound.original_byte_count,
            'document_content_hash',bound.document_content_hash,
            'provenance_receipt_digest',bound.provenance_receipt_digest,
            'binding_hash',bound.binding_hash)
          FROM source_original_result_bindings AS bound
         WHERE bound.binding_hash=documents.source_original_binding_hash
           AND bound.document_revision_id=documents.document_revision_id
           AND bound.source=documents.source
           AND bound.document_content_hash=documents.content_hash
           AND bound.provenance_receipt_digest=documents.provenance_receipt_digest
           AND documents.deleted_at IS NULL
         LIMIT 1)`;
}

async function storedSourceOriginalBindingMatches(row, expected) {
  const stored = jsonValue(row?.bound_binding_receipt, null);
  if (!stored || stored.binding_hash !== expected.binding_hash) return false;
  const { binding_hash: storedHash, ...storedReceipt } = stored;
  try {
    return storedHash === await hashSourceOriginalResultBinding(storedReceipt) &&
      canonicalJson(storedReceipt) === canonicalJson(expected.receipt);
  } catch {
    return false;
  }
}

async function sourceOriginalBindingChanged(env, prior, prepared) {
  const currentBindingHash = typeof prior?.source_original_binding_hash === "string"
    ? prior.source_original_binding_hash
    : null;
  if (!prepared.sourceOriginalIdentity) return currentBindingHash !== null;
  if (!/^rev-v1:[a-f0-9]{64}$/.test(String(prior?.document_revision_id || ""))) return true;
  const expected = await sourceOriginalBindingForRevision(env, prepared, {
    documentRevisionId: prior.document_revision_id,
  });
  return currentBindingHash !== expected.binding_hash ||
    !await storedSourceOriginalBindingMatches(prior, expected);
}

async function d1RevisionUnchanged(env, prior, prepared) {
  if (!prior || prior.content_hash !== prepared.hash || d1MetadataChanged(prior, prepared)) return false;
  if (await sourceOriginalBindingChanged(env, prior, prepared)) return false;
  // A committed document hash cannot prove readable chunks after recovery.
  // Replaying a missing part must repair its active text, not return unchanged.
  const persisted = d1PersistedState(prior, prepared);
  const effectiveTitle = persisted.title;
  const expectedChunks = chunkText(prepared.content, {
    header: effectiveTitle ? `[${effectiveTitle}]` : "", ...prepared.geometry,
  }).length;
  if (jsonValue(prior.meta).duplicate_of && !prior.physical_chunk_count) {
    const pieces = chunkText(prepared.content, { header: effectiveTitle ? '['+effectiveTitle+']' : '', ...prepared.geometry,
      locations: prepared.md?.extracted_as === 'gmail_attachment' ? prepared.md.attachment?.locations : null });
    const head = await existingContent(env, prepared, prior, pieces, persisted);
    return head?.doc_uid === jsonValue(prior.meta).duplicate_of;
  }
  if (Number(prior.stored_chunk_count) !== expectedChunks) return false;
  if (prepared.sourceOriginalIdentity) {
    // Schema 44 deliberately leaves already-bound schema-43 chunks unclaimed.
    // Force one authoritative reingest rather than letting the content no-op
    // strand NULL receipt columns forever. Counts also catch a missing or extra
    // chunk before the result-family gate is asked to seal it.
    if (Number(prior.bound_chunk_receipt_count) !== expectedChunks) return false;
  }
  return true;
}

function validDeferredRevision(revision) {
  const hashIsValid = /^[a-f0-9]{64}$/.test(revision?.hash || "");
  const markerPrefix = hashIsValid ? `pending:${revision.hash}:` : "";
  const sourceIsValid = typeof revision?.source === "string" && revision.source.length > 0;
  const docUidIsValid = typeof revision?.doc_uid === "string" &&
    sourceIsValid &&
    revision.doc_uid.length > revision.source.length + 1 &&
    revision.doc_uid.startsWith(`${revision.source}:`);
  const revisionIdIsValid = /^rev-v1:[a-f0-9]{64}$/.test(revision?.document_revision_id || "");
  const provenanceDigestIsValid = /^[a-f0-9]{64}$/.test(
    revision?.provenance_receipt_digest || "",
  );
  const binding = revision?.source_original_binding;
  const bindingIsValid = binding === null || (
    binding && typeof binding === "object" && !Array.isArray(binding) &&
    /^sha256:[a-f0-9]{64}$/.test(binding.binding_hash || "") &&
    binding.receipt && typeof binding.receipt === "object" && !Array.isArray(binding.receipt) &&
    binding.receipt.contract_version === SOURCE_ORIGINAL_BINDING_CONTRACT_VERSION &&
    binding.receipt.tenant_id === SOURCE_ORIGINAL_TENANT_ID &&
    binding.receipt.source === revision.source &&
    /^hmac-sha256:[a-f0-9]{64}$/.test(binding.receipt.original_id || "") &&
    binding.receipt.locator_kind === "source_relative_path" &&
    binding.receipt.document_revision_id === revision.document_revision_id &&
    /^[a-f0-9]{64}$/.test(binding.receipt.original_content_sha256 || "") &&
    Number.isSafeInteger(binding.receipt.original_byte_count) &&
    binding.receipt.original_byte_count >= 0 &&
    binding.receipt.document_content_hash === revision.hash &&
    /^[a-f0-9]{64}$/.test(binding.receipt.provenance_receipt_digest || "")
  );
  return Boolean(
    docUidIsValid &&
    revisionIdIsValid &&
    provenanceDigestIsValid &&
    bindingIsValid &&
    typeof revision.pending_marker === "string" &&
    revision.pending_marker.startsWith(markerPrefix) &&
    /^[a-f0-9]{32}$/.test(revision.pending_marker.slice(markerPrefix.length)) &&
    Number.isSafeInteger(revision.ingested_at) &&
    revision.ingested_at > 0
  );
}

function revisionRowMatches(row, revision) {
  return row?.doc_uid === revision.doc_uid && row.source === revision.source &&
    row.content_hash === revision.hash &&
    row.document_revision_id === revision.document_revision_id &&
    row.provenance_receipt_digest === revision.provenance_receipt_digest &&
    row.source_original_binding_hash === (revision.source_original_binding?.binding_hash ?? null) &&
    row.deleted_at === null;
}

function revisionCommitStatement(env, revision) {
  // D1 meta.changes includes writes made by triggers. Schema 45 advances a
  // generation on this UPDATE, so a successful one-row CAS reports two changes.
  // RETURNING proves which row THIS statement won, not a later same-hash writer.
  return env.DB.prepare(
    `UPDATE documents SET content_hash = ?2
     WHERE doc_uid = ?1 AND content_hash = ?3 AND source = ?4
       AND document_revision_id = ?5 AND provenance_receipt_digest = ?6
       AND source_original_binding_hash IS ?7 AND deleted_at IS NULL
     RETURNING doc_uid,source,content_hash,document_revision_id,
               provenance_receipt_digest,source_original_binding_hash,deleted_at`
  ).bind(
    revision.doc_uid, revision.hash, revision.pending_marker, revision.source,
    revision.document_revision_id, revision.provenance_receipt_digest,
    revision.source_original_binding?.binding_hash ?? null,
  );
}

function revisionCommitReturned(result, revision) {
  return Array.isArray(result?.results) && result.results.length === 1 &&
    revisionRowMatches(result.results[0], revision);
}

function statsCommitReturned(result, source) {
  return Array.isArray(result?.results) && result.results.length === 1 &&
    result.results[0]?.source === source;
}

function sourceOriginalBindingInsertStatement(env, revision) {
  const binding = revision.source_original_binding;
  if (!binding) return null;
  const receipt = binding.receipt;
  return env.DB.prepare(
    `INSERT INTO source_original_result_bindings
       (contract_version,tenant_id,source,original_id,locator_kind,
        document_revision_id,original_content_sha256,original_byte_count,
        document_content_hash,provenance_receipt_digest,binding_hash,bound_at)
     SELECT CASE WHEN EXISTS (
              SELECT 1 FROM documents
               WHERE doc_uid=?13 AND document_revision_id=?6
                 AND source=?3 AND content_hash=?9
                 AND provenance_receipt_digest=?10
                 AND source_original_binding_hash=?11
                 AND deleted_at IS NULL
            ) THEN ?1 ELSE 0 END,
            ?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12`
  ).bind(
    receipt.contract_version,
    receipt.tenant_id,
    receipt.source,
    receipt.original_id,
    receipt.locator_kind,
    receipt.document_revision_id,
    receipt.original_content_sha256,
    receipt.original_byte_count,
    receipt.document_content_hash,
    receipt.provenance_receipt_digest,
    binding.binding_hash,
    revision.ingested_at,
    revision.doc_uid,
  );
}

/**
 * Build the source-statistics half of an atomic revision commit.
 *
 * The JSON array uses one bind regardless of batch size, keeping a maximum
 * 50-document request below D1's per-statement bind ceiling. Only document
 * rows that still own the exact pending marker contribute freshness. With no
 * owners, the aggregate's HAVING clause emits no row and corpus_stats is left
 * byte-for-byte unchanged.
 *
 * RETURNING, not meta.changes: this statement is proved the same way the
 * revision CAS is. A future trigger on corpus_stats would inflate D1's
 * trigger-inclusive change count and repeat the schema-45 false negative here,
 * at up to 50 documents per slice instead of one.
 */
function sourceStatsCommitStatement(env, source, revisions) {
  const candidates = JSON.stringify(revisions.map((revision) => [
    revision.doc_uid,
    revision.pending_marker,
    revision.ingested_at,
    revision.document_revision_id,
    revision.provenance_receipt_digest,
    revision.source_original_binding?.binding_hash ?? null,
  ]));
  return env.DB.prepare(
    `WITH candidates AS (
       SELECT json_extract(value, '$[0]') AS doc_uid,
              json_extract(value, '$[1]') AS pending_marker,
              CAST(json_extract(value, '$[2]') AS INTEGER) AS ingested_at,
              json_extract(value, '$[3]') AS document_revision_id,
              json_extract(value, '$[4]') AS provenance_receipt_digest,
              json_extract(value, '$[5]') AS source_original_binding_hash
       FROM json_each(?2)
     ), committing AS (
       SELECT candidates.ingested_at
       FROM candidates
       CROSS JOIN documents INDEXED BY sqlite_autoindex_documents_1
        ON documents.doc_uid = candidates.doc_uid
        AND documents.source = ?1
        AND documents.content_hash = candidates.pending_marker
        AND documents.document_revision_id = candidates.document_revision_id
        AND documents.provenance_receipt_digest = candidates.provenance_receipt_digest
        AND documents.source_original_binding_hash IS candidates.source_original_binding_hash
        AND documents.deleted_at IS NULL
     )
     INSERT INTO corpus_stats (source, last_ingest_at)
     SELECT ?1, MAX(committing.ingested_at)
     FROM committing HAVING COUNT(*) > 0
     ON CONFLICT(source) DO UPDATE SET
       last_ingest_at = MAX(COALESCE(corpus_stats.last_ingest_at, 0), excluded.last_ingest_at)
     RETURNING source`
  ).bind(source, candidates);
}

/* ---------------------------------------------------------------- D1 backend */

const d1Backend = {
  estimateIngestBatchStatements(env, envelopes) {
    return {
      estimated_statements: estimateD1IngestStatements(env, envelopes),
      max_statements: D1_INGEST_STATEMENT_BUDGET,
    };
  },

  async search(env, {
    query, limit, filters = {}, weights = {}, rrfK = 60, access = null, scope = null,
    projectionReadiness = null, supplementalFilters = [], timing = null, readPlan = "standard", boundThinkText = false,
    requireKeywordRead = false,
  }) {
    let loadEmbedding = null;
    // Defer embedding until D1 knows it needs ranking.
    // The explicit bounded-keyword plan is also the unpaid MCP retry path.
    // Starting an embedding before choosing that plan would charge it again.
    if (readPlan !== 'bounded_keyword' && access?.kind !== "grant" && scopeIsUnrestricted(scope)) {
      loadEmbedding = () => embedText(env, query, timing).catch(() => null);
    }
    const r = await d1.search(env, {
      query, loadEmbedding, limit, filters, weights, rrfK, access, scope, projectionReadiness,
      lookupOwnerNote: !boundThinkText && !requireKeywordRead,
      supplementalFilters, timing, readPlan, boundThinkText, requireKeywordRead,
    });
    const mailPlan = r.newestGmail;
    const projected = measureQueryStage(timing, "authority_lineage", () => {
      const rows = mailPlan ? [...r.results, ...r.gmailBackups] : r.results;
      return rows.map((x) => {
        const storedSourceId = x.source_id || (
          x.doc_uid && x.source && x.doc_uid.startsWith(`${x.source}:`)
            ? x.doc_uid.slice(x.source.length + 1)
            : x.doc_uid || x.chunk_uid
        );
        const sourceId = customApiLogicalSourceId(x.authority_meta, storedSourceId);
        const publicRow = {
          chunk_uid: x.chunk_uid,
          doc_uid: x.doc_uid || null,
          source_id: sourceId,
          // Public identity is document-level. A chunk id changes when geometry
          // changes and used to let one document consume most of a result page.
          ref_key: sourceId,
          drive_file_id: x.source === "drive" ? sourceId : null,
          source: x.source,
          source_kind: x.source_kind || null,
          title: x.title,
          snippet: x.text,
          ...(x.google_content_obligation ? {google_content_obligation:x.google_content_obligation} : {}),
          ...(x.microsoft_provider_status ? { microsoft_provider_status: x.microsoft_provider_status } : {}),
          ...(x.retrieval_projection_incomplete !== undefined
            ? {retrieval_projection_incomplete:Boolean(x.retrieval_projection_incomplete)} : {}),
          ...(x.source_excerpts ? { source_excerpts:x.source_excerpts } : {}),
          ...(x.record_observation ? { record_observation:x.record_observation } : {}),
          uri: x.uri || null,
          entity_slug: x.entity_slug ?? null,
          client: x.client ?? null,
          category: x.category ?? null,
          top_folder: x.top_folder ?? null,
          platform: x.platform ?? null,
          ...(x.local_time ? { local_time:x.local_time, local_day:x.local_day } : {}),
          ...(x.whose_file ? { whose_file:x.whose_file } : {}),
          ts: x.document_date ? new Date(Number(x.document_date)).toISOString() : null,
          // Some sources keep a precise event instant in metadata while the
          // citation date intentionally stays on its local calendar day.
          // Metadata is deliberately not part of the public retrieval shape.
          // Emit only the canonical exact instant needed for same-day ordering,
          // never an arbitrary value stored under a provider's `start` key.
          occurred_at: exactOccurredAt(x.occurred_at, x.date_source),
          date_reliable: x.date_reliable === true || x.date_reliable === 1 || x.date_reliable === "1",
          date_source: x.date_source || null,
          // How this evidence was READ. Travels beside how it was DATED,
          // because a reader weighing an answer needs both.
          text_source: x.text_source || "unknown",
          text_reliable: x.text_reliable === undefined || x.text_reliable === null
            ? false
            : x.text_reliable === true || x.text_reliable === 1 || x.text_reliable === "1",
          ...(x.text_basis === "legacy_native"
            ? { text_basis: "legacy_native", provenance_assessed: false }
            : {}),
          ...(evidenceTextBasis(x) === "ocr" ? { scanned: true } : {}),
          // Query-time, claim-specific authority is derived from the durable D1
          // row. It is additive public metadata, kept beside date and text
          // provenance so a citation never presents a tier without its reason.
          authority: x.authority || null,
          ...(x.query_variant ? { query_variant: x.query_variant } : {}),
          ...(x.calendar_status ? { calendar_status: x.calendar_status } : {}),
          // Closed, server-verified origin for conversational owner notes. No
          // arbitrary document metadata crosses this public boundary.
          ...(x.write_provenance ? { write_provenance: x.write_provenance } : {}),
          lineage: x.lineage || evidenceLineageFor(x).lineage,
          score: x.rrf_score,
          selection: x.selection || null,
          evidence_revision: x.evidence_revision || null,
          read_coverage: {document_id:x.doc_uid,revision:x.evidence_revision || null,
            kind:'excerpt',stored_text_complete:false,source_complete:false,thread_complete:false},
        };
        return attachEvidenceLineage(publicRow, { root_ids: evidenceLineageRootIds(x) });
      });
    });
    return {
      results: mailPlan ? projected.slice(0, r.results.length) : projected,
      ...(mailPlan ? { newestGmail:{...mailPlan, backups:projected.slice(r.results.length)} } : {}),
      ...(r.personCalls ? { personCalls:r.personCalls } : {}),
      degraded: r.degraded,
      degraded_reason: r.degraded_reason ?? null,
      retrieval_receipt: r.retrieval_receipt,
      retrieval_projection_incomplete: r.retrieval_projection_incomplete,
      retrieval_coverage: r.retrieval_coverage,
      meaning_search: r.meaning_search,
      ignored_filters: r.ignored_filters,
      counts: r.counts,
    };
  },

  async taxDocumentCandidates(env, {
    entitySlug = null, limit = 20, filters = {}, access = null, scope = null,
  } = {}) {
    return d1.unchunkedTaxDocumentCandidates(env, {
      entitySlug,
      limit,
      filters,
      access,
      scope,
    });
  },

  async ingest(env, envelope, { deferFinalize = false, prepared = null, atomicRefresh = null, prepareRefresh = false } = {}) {
    // A prepared state is accepted only for the same in-memory envelope object.
    // That keeps this internal optimization from becoming a way to pair one
    // document's hash or prior row with another document's content.
    const input = prepared?.envelope === envelope ? prepared : await prepareD1Envelope(env, envelope);
    envelope = input.envelope;
    const {
      source_type, source_id, content, title, docUid, md,
      hasEntity, hasClient, hasCategory, hasTopFolder, hasPlatform,
      incomingEntity, incomingClient, incomingCategory, incomingTopFolder, incomingPlatform,
      docDate, geometry, hash,
    } = input;

    const snapshot = Object.prototype.hasOwnProperty.call(input, "prior")
      ? input.prior
      : await env.DB.prepare(
        `SELECT content_hash, title, uri, document_date, date_source, date_reliable,
                entity_slug, client, category, top_folder, platform, text_source, text_reliable, meta,
                provenance_receipt_version, provenance_receipt_status,
                provenance_receipt_reason, provenance_receipt_digest,
                document_revision_id, source_original_binding_hash,
                (SELECT COUNT(*) FROM (SELECT doc_uid,chunk_ix FROM chunks
                  WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513) receipt_page
                  WHERE 1=1${activeChunkSql("receipt_page", "documents")}) AS stored_chunk_count,
                (SELECT COUNT(*) FROM (
                  SELECT bound_document_revision_id,result_chunk_receipt_hash FROM chunks
                   WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513
                ) receipt_page
                  WHERE receipt_page.bound_document_revision_id=documents.document_revision_id
                    AND receipt_page.result_chunk_receipt_hash IS NOT NULL) AS bound_chunk_receipt_count,
                (SELECT COUNT(*) FROM (SELECT 1 FROM chunks
                  WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513)) AS physical_chunk_count,
                ${hasCopies("documents")} AS has_copies,
                ${hasPeer} AS has_peer,
                ${sourceOriginalBindingReadbackSql()} AS bound_binding_receipt
         FROM (SELECT 1) LEFT JOIN documents ON documents.doc_uid = ?1`
      ).bind(input.docUid,input.hash,input.source_type).first();
    if (input !== prepared) input.hasPeer = snapshot?.has_peer;
    const prior = snapshot?.content_hash == null ? null : snapshot;
    if (Number(prior?.physical_chunk_count ?? prior?.stored_chunk_count) > 512) {
      throw new RetainedIngestAdmissionError('retained_prior_revision_limit');
    }
    // Identical content AND filter identity is a no-op. Folder moves and title
    // changes still have to rewrite chunks because both the embedded header and
    // Vectorize metadata changed. Missing incoming metadata is not a request to
    // erase a richer migration record.
    if (await d1RevisionUnchanged(env, prior, input)) {
      return { doc_uid: docUid, action: "unchanged", chunks: 0, queued: 0 };
    }

    const now = atomicRefresh?.observedAt ?? Date.now();
    const persisted = d1PersistedState(prior, input);
    const retained = retainedIngestRequested(input, prior);
    let pieces = chunkText(content, { header: persisted.title ? `[${persisted.title}]` : "", ...geometry,
      ...(persisted.writeMeta?.extracted_as === 'gmail_attachment'
        ? { locations: persisted.writeMeta.attachment?.locations } : {}),
    });
    const db = atomicRefresh?.preparedDB ?? (prepareRefresh ? {prepare:prepareWrite} : env.DB);
    const {statements:before, successor} = prior?.has_copies
      ? await promoteCopies(env, db, docUid, [], d1.vectorIdFor, now) : {statements:[]};
    const head = await existingContent(env, input, prior, pieces, persisted, successor);
    delete persisted.writeMeta.duplicate_of;
    const aliasProof = [];
    if (head) {
      persisted.writeMeta.duplicate_of = head.doc_uid;
      aliasProof.push(aliasGuard(db,head,docUid,pieces.length));
      pieces = [];
    }
    if (retained) {
      persisted.writeMeta = { ...persisted.writeMeta, brain_retained_ingest: 1, brain_active_chunk_count: pieces.length };
    }

    // `content_hash` is the commit marker for a complete document revision.
    // Move it to a value that can never equal a real SHA-256 before touching the
    // chunks, then commit the real hash only after every required write succeeds.
    // This also covers metadata-only revisions: their content hash is unchanged,
    // but their title/header and filter metadata still require rebuilt chunks.
    // A content-derived pending marker is not enough. Two concurrent requests
    // can carry identical text but different title/filter metadata. If they
    // share `pending:<content-hash>`, both finalizers can claim the same marker
    // even though only one revision's metadata and chunks survived. The random
    // suffix makes ownership of the commit marker revision-specific.
    const pendingHash = atomicRefresh ? `pending:${hash}:${atomicRefresh.digest.slice(0,32)}` : pendingRevisionMarker(hash);
    const revisionId = atomicRefresh ? `rev-v1:${atomicRefresh.digest}` : documentRevisionId();
    const sourceOriginalBinding = await sourceOriginalBindingForRevision(env, input, {
      documentRevisionId: revisionId,
    });
    const documentStatement = (prepareRefresh ? prepareWrite : sql => env.DB.prepare(sql))(
      `INSERT INTO documents (doc_uid, source, source_id, title, uri, document_date,
                              date_source, date_reliable, client, category,
                              top_folder, platform, ingested_at, content_hash, meta,
                              text_source, text_reliable, entity_slug,
                              provenance_receipt_version, provenance_receipt_status,
                              provenance_receipt_reason, provenance_receipt_digest,
                              document_revision_id, source_original_binding_hash)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?22,?23,?24,
               ?26,?27,?28,?29,?30,?31)
       ON CONFLICT(doc_uid) DO UPDATE SET
         title=COALESCE(excluded.title, documents.title),
         uri=COALESCE(excluded.uri, documents.uri),
         document_date=CASE
           WHEN excluded.date_reliable = 1 OR documents.document_date IS NULL THEN excluded.document_date
           ELSE documents.document_date END,
         date_source=CASE
           WHEN ?20 = 1 THEN excluded.date_source
           WHEN excluded.date_reliable = 1 OR documents.document_date IS NULL THEN excluded.date_source
           ELSE documents.date_source END,
         date_reliable=MAX(COALESCE(documents.date_reliable, 0), COALESCE(excluded.date_reliable, 0)),
         entity_slug=CASE WHEN ?25 = 1 THEN excluded.entity_slug ELSE documents.entity_slug END,
         client=CASE WHEN ?16 = 1 THEN excluded.client ELSE documents.client END,
         category=CASE WHEN ?17 = 1 THEN excluded.category ELSE documents.category END,
         top_folder=CASE WHEN ?18 = 1 THEN excluded.top_folder ELSE documents.top_folder END,
         platform=CASE WHEN ?19 = 1 THEN excluded.platform ELSE documents.platform END,
         ingested_at=excluded.ingested_at,
         content_hash=CASE WHEN ${hasCopies("documents")}
           THEN json_extract('{}','dedupe-stale') ELSE excluded.content_hash END,
         -- Last write wins, unlike the filter columns above. Provenance
         -- describes THIS extraction, so preserving an older value would keep
         -- asserting a reading that has since been redone.
         text_source=excluded.text_source,
         text_reliable=excluded.text_reliable,
         provenance_receipt_version=excluded.provenance_receipt_version,
         provenance_receipt_status=excluded.provenance_receipt_status,
         provenance_receipt_reason=excluded.provenance_receipt_reason,
         provenance_receipt_digest=excluded.provenance_receipt_digest,
         document_revision_id=excluded.document_revision_id,
         source_original_binding_hash=excluded.source_original_binding_hash,
         meta=CASE WHEN ?21 = 1 THEN excluded.meta
                   ELSE json_patch(COALESCE(documents.meta, '{}'), excluded.meta) END`
    )
      .bind(
        docUid, source_type, String(source_id), persisted.writeTitle ?? null, persisted.writeUri ?? null,
        Number.isFinite(docDate) ? docDate : null,
        persisted.writeDateSource ?? null,
        envelope.date_reliable ? 1 : 0,
        persisted.writeClient ?? null, persisted.writeCategory ?? null,
        persisted.writeTopFolder ?? null, persisted.writePlatform ?? null,
        now, pendingHash, JSON.stringify(persisted.writeMeta),
        persisted.writeHasClient ? 1 : 0,
        persisted.writeHasCategory ? 1 : 0,
        persisted.writeHasTopFolder ? 1 : 0,
        persisted.writeHasPlatform ? 1 : 0,
        persisted.forceDateSourceSafety ? 1 : 0,
        persisted.replaceMeta ? 1 : 0,
        persisted.text_source,
        persisted.text_reliable,
        persisted.writeEntity ?? null,
        persisted.writeHasEntity ? 1 : 0,
        persisted.provenance_receipt_version,
        persisted.provenance_receipt_status,
        persisted.provenance_receipt_reason,
        persisted.provenance_receipt_digest,
        revisionId,
        sourceOriginalBinding?.binding_hash ?? null
      );

    // Missing incoming metadata preserves the sanitized stored document title.
    // Build the searchable bytes from that same effective value so a schema-43
    // adoption replay cannot leave the document and its chunk receipts split.
    const effectiveTitle = persisted.title;

    // Only an identical-content revision can find its chunks already stored:
    // the hash covers the text and the chunk geometry. Measured 2026-09-23,
    // this is the provenance backfill that re-sent every older-CLI document and
    // re-embedded identical text for days. The rewrite below still runs in
    // full: new revision id, binding, receipt columns and chunk receipt hashes.
    // This flag only lets store-d1 keep a chunk that is already projected with
    // byte-identical text, vector id and metadata, and skip queuing its upsert.
    //
    // A pending marker for the SAME hash also qualifies. It means a revision of
    // this exact content was interrupted, for example by a D1 reset before its
    // batch finalized. Without it, retrying that batch re-embeds every document
    // in it. It is safe for the same reason a stale `prior` is: this is only a
    // shape choice. store-d1 decides per chunk against the live rows inside the
    // write transaction, and whatever the interrupted revision rewrote carries
    // its own queued upsert, which disqualifies that chunk from being skipped.
    const priorContentHash = typeof prior?.content_hash === "string" ? prior.content_hash : "";
    const reuseProjectedVectors = priorContentHash === hash ||
      priorContentHash.startsWith(`pending:${hash}:`);
    const baseChunks = pieces.map((text, i) => ({
      chunk_uid: `${docUid}#${i}`,
      doc_uid: docUid,
      chunk_ix: i,
      text,
      source: source_type,
      title: effectiveTitle ?? null,
      // A replay can restore a former alias without resending its stored date.
      document_date: persisted.document_date,
      // Only raw-bound revisions participate in the immutable result-family
      // receipt. The D1 writer recomputes the exact stored-text commitment.
      bound_document_revision_id: sourceOriginalBinding ? revisionId : null,
    }));

    if (atomicRefresh) {
      // Preparation is inert: the refresh owner commits these canonical writes,
      // its provider authorization and its covered cursor in ONE transaction.
      if (retained || baseChunks.length > 20 || sourceOriginalBinding) throw new TypeError('refresh document exceeds the atomic native-text boundary');
      const stage = await d1.prepareDocumentRevisionStatements({ ...env, DB: atomicRefresh.preparedDB }, {
        documentStatement: atomicRefresh.convert(documentStatement), docUid, chunks: baseChunks,
        expectedContentHash: pendingHash, reuseProjectedVectors, queuedAt:now,
      });
      const revision = {doc_uid:docUid,source:source_type,hash,pending_marker:pendingHash,ingested_at:now,
        document_revision_id:revisionId,provenance_receipt_digest:persisted.provenance_receipt_digest,source_original_binding:null};
      const statements = [...before,...stage.statements,...aliasProof,
        atomicRefresh.convert(sourceStatsCommitStatement(env,source_type,[revision])),
        atomicRefresh.convert(revisionCommitStatement(env,revision)),
        atomicRefresh.preparedDB.prepare(`/* refresh_document_readback */ INSERT INTO corpus_stats(source)
          VALUES(CASE WHEN EXISTS(SELECT 1 FROM documents WHERE doc_uid=?1 AND source=?2
            AND content_hash=?3 AND document_revision_id=?4 AND provenance_receipt_digest=?5
            AND source_original_binding_hash IS NULL AND deleted_at IS NULL)
            AND (SELECT COUNT(*) FROM chunks WHERE doc_uid=?1)=?6
            THEN ?2 ELSE json_extract('{}','refresh-document-readback') END)
          ON CONFLICT(source) DO NOTHING`).bind(docUid,source_type,hash,revisionId,persisted.provenance_receipt_digest,baseChunks.length)];
      return {doc_uid:docUid, action:prior?'updated':'created',chunks:baseChunks.length,queued:baseChunks.length,
        atomic_statements:statements};
    }

    if (prepareRefresh) {
      // Reuse the ordinary envelope, metadata, provenance, chunk and finalizer
      // builders. Nothing is staged before the coordinator's atomic fence.
      if (retained || sourceOriginalBinding || baseChunks.length > 20) {
        throw new Error("refresh revision requires a larger reviewed bridge");
      }
      const inert = { ...env, DB: { prepare: prepareWrite } };
      const stage = await d1.stageDocumentRevision(inert, {
        documentStatement, docUid, chunks: baseChunks,
        expectedContentHash: pendingHash, reuseProjectedVectors, prepareOnly: true, queuedAt: now,
      });
      const revision = {doc_uid:docUid,source:source_type,hash,pending_marker:pendingHash,
        ingested_at:now,document_revision_id:revisionId,provenance_receipt_digest:persisted.provenance_receipt_digest};
      // A CHECK-like SQL error rolls the entire cursor transaction back if a
      // retired row or conflicting revision prevents the canonical finalizer.
      const proof = prepareWrite(`INSERT INTO corpus_stats(source,last_ingest_at)
        SELECT CASE WHEN EXISTS(SELECT 1 FROM documents WHERE doc_uid=? AND content_hash=?
          AND document_revision_id=? AND provenance_receipt_digest=? AND deleted_at IS NULL)
          THEN ? ELSE json_extract('{}','refresh-fence') END,? ON CONFLICT(source) DO NOTHING`)
        .bind(docUid,hash,revisionId,persisted.provenance_receipt_digest,source_type,now);
      return {doc_uid:docUid,action:prior?"updated":"created",chunks:baseChunks.length,refreshWrites:[...before,...stage.statements,...aliasProof,
        sourceStatsCommitStatement(inert,source_type,[revision]),revisionCommitStatement(inert,revision),proof]};
    }

    if (retained) {
      const revision = { doc_uid: docUid, source: source_type, hash, pending_marker: pendingHash,
        ingested_at: now, document_revision_id: revisionId,
        provenance_receipt_digest: persisted.provenance_receipt_digest, source_original_binding: sourceOriginalBinding };
      const stage = await checkpointRetainedIngest(env, { docUid, envelope, chunks: baseChunks, revision, prior, vectorIdFor: d1.vectorIdFor });
      const statements = [...before,...retainedActivationStatements(env, { stage, revision, documentStatement })];
      if (head && prior?.physical_chunk_count) {
        // The retained checkpoint already captured the old physical text.
        // Retire its projection through the normal outbox delete statements.
        const retirement = await d1.prepareDocumentRevisionStatements(env, {
          documentStatement,docUid,chunks:[],expectedContentHash:pendingHash,queuedAt:now,
        });
        statements.push(...retirement.statements.slice(1));
      }
      statements.push(...aliasProof);
      statements.push(sourceStatsCommitStatement(env, source_type, [revision]));
      const cas = statements.length;
      statements.push(revisionCommitStatement(env, revision));
      const binding = sourceOriginalBindingInsertStatement(env, revision);
      if (binding) statements.push(binding);
      const outcome = await env.DB.batch(statements);
      if (!revisionCommitReturned(outcome?.[cas], revision)) throw new Error("retained revision activation could not be verified; retry this document");
      const row = await env.DB.prepare(`SELECT doc_uid,source,content_hash,provenance_receipt_digest,deleted_at,
        document_revision_id,source_original_binding_hash,${sourceOriginalBindingReadbackSql()} AS bound_binding_receipt
        FROM documents WHERE doc_uid=?1`).bind(docUid).first();
      if (!revisionRowMatches(row, revision) || (binding && !await storedSourceOriginalBindingMatches(row, sourceOriginalBinding))) {
        throw new Error("retained revision readback failed; retry this document");
      }
      return { doc_uid: docUid, action: prior ? "updated" : "created", chunks: baseChunks.length, queued: baseChunks.length };
    }

    // Don't leave an alias under a pending marker. A promotion and the
    // alias proof must see the same snapshot as the final commit.
    if (head) {
      const revision = { doc_uid: docUid, source: source_type, hash, pending_marker: pendingHash,
        ingested_at: now, document_revision_id: revisionId,
        provenance_receipt_digest: persisted.provenance_receipt_digest, source_original_binding: null };
      const stage = await d1.prepareDocumentRevisionStatements(env, {
        documentStatement,docUid,chunks:[],expectedContentHash:pendingHash,queuedAt:now,
      });
      const results = await env.DB.batch([...before, ...stage.statements, ...aliasProof,
        sourceStatsCommitStatement(env,source_type,[revision]), revisionCommitStatement(env,revision)]);
      if (!revisionCommitReturned(results.at(-1),revision)) throw new Error('Duplicate commit could not be verified');
      return {doc_uid:docUid,action:prior?'updated':'created',chunks:0,queued:0};
    }

    let chunks = baseChunks;
    let w;
    if (deferFinalize && d1.canStageDocumentRevision(baseChunks.length + Math.ceil(before.length/2))) {
      // Small changed documents are the dominant email/message migration case.
      // Stage one document per D1 transaction so a bad row cannot roll back a
      // neighbour. Chunk INSERT ... SELECT statements read the just-merged
      // document metadata inside that transaction, preserving rich migrated
      // filters without the previous extra service-binding read.
      w = await d1.stageDocumentRevision(env, {
        before, documentStatement,
        docUid,
        chunks: baseChunks,
        expectedContentHash: pendingHash,
        reuseProjectedVectors,
      });
    } else {
      // Larger documents cannot fit their chunk and outbox statements under
      // our conservative 100-statement transaction slice. Keep the original
      // resumable sequence rather than couple its fate to another file.
      if (before.length) await env.DB.batch([...before,documentStatement]);
      else await documentStatement.run();

      // Replace rather than merge. A shorter revision must not leave the tail
      // of the previous version behind, answering from text that is gone.
      await d1.replaceDocumentChunks(env, docUid, {
        expectedContentHash: pendingHash,
        retainProjectedChunks: reuseProjectedVectors ? baseChunks : null,
      });

      // Use the merged document row for chunks too. Otherwise the document
      // could preserve a migrated `medical` category while its replacement
      // vectors silently lost that filter.
      const merged = await env.DB.prepare(
        `SELECT client, category, top_folder, platform FROM documents
         WHERE doc_uid = ?1 AND content_hash = ?2`
      ).bind(docUid, pendingHash).first();
      if (!merged) {
        throw new Error("ingest revision was superseded before chunk write; retry this document");
      }
      chunks = baseChunks.map((chunk) => ({
        ...chunk,
        client: merged.client || null,
        category: merged.category || null,
        top_folder: merged.top_folder || null,
        platform: merged.platform || null,
      }));
      w = await d1.upsertChunks(env, chunks, {
        expectedContentHash: pendingHash,
        reuseProjectedVectors,
      });
    }

    const out = {
      doc_uid: docUid,
      action: prior ? "updated" : "created",
      chunks: chunks.length,
      queued: w.queued,
    };

    if (deferFinalize) {
      // A batch may defer only the two source-wide/final writes. The document
      // remains under its unique `pending:<hash>:<revision>` marker until its
      // source statistics and revision markers commit together. A crash or
      // rejected batch is still retryable through the ordinary ingest path.
      return {
        ...out,
        deferred_revision: {
          doc_uid: docUid,
          source: source_type,
          hash,
          pending_marker: pendingHash,
          ingested_at: now,
          document_revision_id: revisionId,
          provenance_receipt_digest: persisted.provenance_receipt_digest,
          source_original_binding: sourceOriginalBinding,
        },
      };
    }

    // Record candidate-bound freshness and commit this exact revision in one D1
    // transaction. Physical counters are row-maintained. The statement is marker-bound, so a superseded
    // request neither advances freshness nor changes counts. Stats runs first
    // while the marker exists; the following exact CAS is guaranteed to see
    // the same transaction snapshot or the whole batch rolls back.
    const revision = {
      doc_uid: docUid,
      source: source_type,
      hash,
      pending_marker: pendingHash,
      ingested_at: now,
      document_revision_id: revisionId,
      provenance_receipt_digest: persisted.provenance_receipt_digest,
      source_original_binding: sourceOriginalBinding,
    };
    const finalizationStatements = [
      sourceStatsCommitStatement(env, source_type, [revision]),
      revisionCommitStatement(env, revision),
    ];
    const bindingStatement = sourceOriginalBindingInsertStatement(env, revision);
    if (bindingStatement) finalizationStatements.push(bindingStatement);
    const remoteNote = source_type === OWNER_NOTES_SOURCE && md.recorded_via === "remote_mcp";
    const commit = Promise.resolve(env.DB.batch(finalizationStatements)).then(finalization =>
      statsCommitReturned(finalization?.[0], source_type) &&
      revisionCommitReturned(finalization?.[1], revision) &&
      (!bindingStatement || Number(finalization?.[2]?.meta?.changes) === 1));
    const committed = remoteNote ? await readOwnerNoteReceipt(() => commit, md.recorded_via, async () => {
      // The transaction can land even if its reply never arrives. Require the
      // same no-op proof as an exact retry AND this write's unique revision.
      // If still pending, keep waiting for the original commit in waitUntil.
      const [check] = await d1Backend.preflightIngestBatch(env, [envelope]).catch(() => []);
      return (check?.unchanged && check.prepared.prior.document_revision_id === revisionId) || commit;
    }) : await commit;
    if (!committed) {
      throw new Error("ingest revision was superseded before commit; retry this document");
    }

    // RETURNING precedes AFTER triggers and is not a current-head readback.
    // Recheck every revision, including unbound messages, after the transaction.
    const readHead = () => env.DB.prepare(
      `SELECT doc_uid,source,content_hash,provenance_receipt_digest,deleted_at,
              document_revision_id,source_original_binding_hash,
              ${sourceOriginalBindingReadbackSql()} AS bound_binding_receipt
         FROM documents WHERE doc_uid=?1`
    ).bind(docUid).first();
    const readback = remoteNote
      ? await readOwnerNoteReceipt(readHead, md.recorded_via)
      : await readHead();
    if (!revisionRowMatches(readback, revision) || (bindingStatement &&
        !await storedSourceOriginalBindingMatches(readback, sourceOriginalBinding))) {
      throw new Error("ingest revision binding could not be verified; retry this document");
    }

    return out;
  },

  /**
   * Read the prior rows for a unique-document HTTP batch in one D1 round trip.
   * Hashing and metadata comparison are byte-for-byte the same helpers used by
   * single ingest. Changed documents carry the prepared prior into `ingest`;
   * unchanged documents need no write at all.
   */
  async preflightIngestBatch(env, envelopes) {
    if (!envelopes.length) return [];
    let signingKeyPromise = null;
    const sourceOriginalSigningKey = () => {
      signingKeyPromise ||= loadSourceOriginalSigningKey(env);
      return signingKeyPromise;
    };
    const prepared = await Promise.all(envelopes.map((envelope) =>
      prepareD1Envelope(env, envelope, { sourceOriginalSigningKey })));
    const priorResults = await env.DB.batch(prepared.map((input) => env.DB.prepare(
      `SELECT content_hash, title, uri, document_date, date_source, date_reliable,
              entity_slug, client, category, top_folder, platform, text_source, text_reliable, meta,
              provenance_receipt_version, provenance_receipt_status,
              provenance_receipt_reason, provenance_receipt_digest,
              document_revision_id, source_original_binding_hash,
              (SELECT COUNT(*) FROM (SELECT doc_uid,chunk_ix FROM chunks
                  WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513) receipt_page
                  WHERE 1=1${activeChunkSql("receipt_page", "documents")}) AS stored_chunk_count,
              (SELECT COUNT(*) FROM (
                  SELECT bound_document_revision_id,result_chunk_receipt_hash FROM chunks
                   WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513
                ) receipt_page
                  WHERE receipt_page.bound_document_revision_id=documents.document_revision_id
                    AND receipt_page.result_chunk_receipt_hash IS NOT NULL) AS bound_chunk_receipt_count,
                (SELECT COUNT(*) FROM (SELECT 1 FROM chunks
                  WHERE doc_uid=documents.doc_uid ORDER BY chunk_ix LIMIT 513)) AS physical_chunk_count,
                ${hasCopies("documents")} AS has_copies,
                ${hasPeer} AS has_peer,
              ${sourceOriginalBindingReadbackSql()} AS bound_binding_receipt
       FROM (SELECT 1) LEFT JOIN documents ON documents.doc_uid = ?1`
    ).bind(input.docUid,input.hash,input.source_type)));

    if (!Array.isArray(priorResults) || priorResults.length !== prepared.length) {
      throw new Error("D1 batch preflight returned an incomplete result set");
    }

    return Promise.all(prepared.map(async (input, index) => {
      const rows = priorResults[index]?.results;
      if (!Array.isArray(rows)) throw new Error("D1 batch preflight returned an invalid row set");
      const prior = rows[0]?.content_hash == null ? null : rows[0];
      input.hasPeer = rows[0]?.has_peer;
      const state = { ...input, prior };
      return {
        unchanged: await d1RevisionUnchanged(env, prior, input),
        doc_uid: input.docUid,
        prepared: state,
      };
    }));
  },

  /**
   * Finish changed documents using only exact candidate identities. Source-wide
   * counts belong to the bounded report, never to ingest finalization.
   *
   * Each source is finalized independently. D1 executes its statistics refresh
   * and revision-marker updates as one transaction. If it fails, those
   * documents keep their pending hashes and are safe to retry, while another
   * source in the same request can still succeed. The exact CAS statement must
   * return exactly its winning row; final-hash readback alone is never proof
   * because a same-content revision can carry different metadata.
   */
  async finalizeIngestBatch(env, revisions) {
    const outcomes = revisions.map(() => ({ ok: false, error: "ingest finalization failed; retry this document" }));
    const bySource = new Map();

    // A repeated marker is not a legitimate second revision and makes its
    // timestamp ambiguous. Exclude every copy rather than guess which supplied
    // freshness value belongs to the marker.
    const markerCounts = new Map();
    for (const revision of revisions) {
      if (!validDeferredRevision(revision)) continue;
      markerCounts.set(revision.pending_marker, (markerCounts.get(revision.pending_marker) || 0) + 1);
    }

    for (let index = 0; index < revisions.length; index++) {
      const revision = revisions[index];
      if (!validDeferredRevision(revision) || markerCounts.get(revision.pending_marker) !== 1) continue;
      const group = bySource.get(revision.source) || [];
      group.push({ ...revision, index });
      bySource.set(revision.source, group);
    }

    for (const [source, sourceGroup] of bySource) {
      // A bound revision adds one immutable-ledger statement after its exact
      // content-hash CAS. Partition only when that would push one D1
      // transaction over the established 100-statement slice.
      const transactionGroups = [];
      let group = [];
      let statementCount = 1;
      for (const revision of sourceGroup) {
        const weight = revision.source_original_binding ? 2 : 1;
        if (group.length && statementCount + weight > 100) {
          transactionGroups.push(group);
          group = [];
          statementCount = 1;
        }
        group.push(revision);
        statementCount += weight;
      }
      if (group.length) transactionGroups.push(group);

      for (const transactionGroup of transactionGroups) {
        try {
          // One JSON bind carries every marker/timestamp into the statistics
          // CTE and every other statement stays revision-specific.
          const statements = [sourceStatsCommitStatement(env, source, transactionGroup)];
          const statementIndexes = transactionGroup.map((revision) => {
            const cas = statements.length;
            statements.push(revisionCommitStatement(env, revision));
            const bindingStatement = sourceOriginalBindingInsertStatement(env, revision);
            const binding = bindingStatement ? statements.length : null;
            if (bindingStatement) statements.push(bindingStatement);
            return { cas, binding };
          });
          const batchResults = await env.DB.batch(statements);
          if (!Array.isArray(batchResults) || batchResults.length !== statements.length) {
            throw new Error("D1 batch finalization returned an incomplete result set");
          }

          const placeholders = transactionGroup.map((_, index) => `?${index + 1}`).join(",");
          const { results } = await env.DB.prepare(
            `SELECT doc_uid,source,content_hash,provenance_receipt_digest,deleted_at,
                    document_revision_id,source_original_binding_hash,
                    ${sourceOriginalBindingReadbackSql()} AS bound_binding_receipt
               FROM documents WHERE doc_uid IN (${placeholders})`
          ).bind(...transactionGroup.map((revision) => revision.doc_uid)).all();
          const committed = new Map((results || []).map((row) => [row.doc_uid, row]));
          // Statement 0 owns no document, so it condemns none. Its `committing`
          // JOIN carries exactly the CAS predicates -- doc uid, source, pending
          // marker, revision id, provenance digest, nullable binding hash and
          // deleted_at IS NULL -- and it runs first in the same transaction. So
          // a legitimate miss (no candidate still owns its marker) already
          // fails that document's own RETURNING proof below, and folding this
          // statement into every outcome only lets one anomaly on it condemn up
          // to 50 documents whose own commit is proved. What is left when the
          // proof fails is freshness bookkeeping, not document truth: stats()
          // counts documents and chunks from the live tables and reads only
          // last_ingest_at from this cache. Counts belong to the bounded report;
          // the next ingest only MAX()es the timestamp forward.
          for (let groupIndex = 0; groupIndex < transactionGroup.length; groupIndex++) {
            const revision = transactionGroup[groupIndex];
            const indexes = statementIndexes[groupIndex];
            const row = committed.get(revision.doc_uid);
            const changedThisMarker = revisionCommitReturned(batchResults[indexes.cas], revision);
            // Still a change count, and safe today only because no trigger
            // writes on source_original_result_bindings -- 0043's and 0046's
            // are RAISE guards. It is at least scoped to its own document. If a
            // writing trigger ever lands on that table, prove it from a
            // returned row the way the revision CAS above is proved.
            const bindingCommitted = indexes.binding === null ||
              Number(batchResults[indexes.binding]?.meta?.changes) === 1;
            const bindingVerified = !revision.source_original_binding ||
              await storedSourceOriginalBindingMatches(row, revision.source_original_binding);
            outcomes[revision.index] = changedThisMarker && bindingCommitted &&
              revisionRowMatches(row, revision) && bindingVerified
              ? { ok: true }
              : { ok: false, error: "ingest revision could not be verified; retry this document" };
          }
        } catch (error) {
          if (isWorkerStorageFull(error)) throw error;
          // Do not quote D1 errors into a per-document receipt. Some platform
          // errors include bound values; the retry instruction is sufficient
          // and keeps source identifiers or content out of the response.
        }
      }
    }

    return outcomes;
  },

  async stats(env) {
    return readDocumentSummary(env);
  },
};

/* ----------------------------------------------------------- Supabase backend */

const supabaseBackend = {
  async search(env, { query, limit, filters = {}, weights = {}, rrfK = 60, access = null, scope = null, timing = null }) {
    if (access?.kind === "grant" || !scopeIsUnrestricted(scope)) {
      return {
        results: [],
        degraded: "document-access-unavailable",
        degraded_reason: access?.kind === "grant"
          ? "exact-document-scope-requires-d1"
          : "zone-scope-requires-d1",
        ignored_filters: [],
      };
    }
    let embedding;
    try {
      embedding = await embedText(env, query, timing);
    } catch {
      const rows = await measureQueryStage(timing, "keyword", () => supabaseRpc(env, "notes_fts_documents", {
        query_text: query, match_count: limit,
        filter_category: filters.category || null, filter_client: filters.client || null,
      }));
      return {
        results: (rows || []).map((r) => ({
          chunk_uid: r.d1_key, ref_key: r.d1_key, source: "curated",
          title: r.title, snippet: String(r.content || "").slice(0, 900),
          ts: r.meeting_date || null, score: null,
          date_reliable: null, date_source: null,
          text_source: "unknown", text_reliable: false,
          client: r.client_name || null, category: r.category || null,
          top_folder: r.top_folder || null, platform: r.platform || null,
        })),
        degraded: "fts", degraded_reason: "keyword-search-unavailable", ignored_filters: [],
      };
    }
    const matches = await measureQueryStage(timing, "legacy_hybrid", () => supabaseRpc(env, "notes_unified_hybrid_search", {
      query_text: query, query_embedding: embedding, match_count: limit, rrf_k: rrfK,
      filter_source: filters.source || null, filter_top_folder: filters.top_folder || null,
      filter_category: filters.category || null, filter_client: filters.client || null,
      filter_from: filters.from || null, filter_to: filters.to || null,
      filter_platform: filters.platform || null,
      weight_curated: weights.curated ?? 1.0, weight_drive: weights.drive ?? 1.0,
      weight_message: weights.message ?? 1.0,
    }));
    return {
      results: (matches || []).map((r) => ({
        chunk_uid: r.ref_key, ref_key: r.ref_key, source: r.source, title: r.title,
        snippet: r.snippet, ts: r.ts || null, score: r.rrf_score,
        date_reliable: null, date_source: null,
        text_source: "unknown", text_reliable: false,
        client: r.client || null, category: r.category || null,
        top_folder: r.top_folder || null, platform: r.platform || null,
      })),
      degraded: null, degraded_reason: null, ignored_filters: [],
    };
  },

  async taxDocumentCandidates() {
    // The rollback adapter has no document-level inventory contract. Returning
    // unknown prevents it from turning a missing chunk result into proof that
    // an exact tax filing is absent.
    return { results: [], complete: false, unavailable: true };
  },

  async ingest(env, envelope) {
    void env;
    void envelope;
    throw new Error(
      "Supabase corpus ingest is refused because its RPC cannot prove normalized provenance parity",
    );
  },

  async stats(env) {
    const rows = await supabaseRpc(env, "notes_brain_documents_summary", {});
    return { rows: rows || [] };
  },
};

/* -------------------------------------------------------------------- facade */

export function storeFor(env) {
  return backendOf(env) === D1 ? d1Backend : supabaseBackend;
}

/** Internal bounded coordinator builder; ordinary ingest keeps its existing path. */
export async function prepareRefreshDocument(env, envelope) {
  return d1Backend.ingest(env, envelope, {prepareRefresh:true});
}
