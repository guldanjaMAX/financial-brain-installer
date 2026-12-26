import { retryCounts } from "./refresh-item-retry.js";
import { embeddingThrottled } from "./supabase.js";
import { cryptoStep } from "./crypto-boundary.js";
import { promoteCopies, readableCopy, pointer } from './dedupe.js';
import { singleAttemptEnv, waitForD1 } from './d1-turns.js';
import { OUTLOOK_ATTACHMENT_NOTE } from './cloud-sync-status.js';
import { emailAttachmentPart } from './email-attachment-identity.js';
import { maskedDropboxScope, dropboxCursorCustody } from "./dropbox-configuration.js";
import { attachmentCount, lateGap, lateSourceLabels, ownerSourceStatus, sourceStatusLabels } from "./owner-source-status.js";
import { savedSources } from "./owner-status-sources.js";
import { readUnreadAttachments } from "./unread-names.js";
import { sourceHealthProjection } from './health-causes.js';
import { gmailUnreadOwnerCopy, parseUnreadInputs, unreadInputsFields, unreadInputsOwnerCopy, unreadInputsPrevious, unreadInputsRemedy } from "./unread-inputs.js";
import { INDEXING_STUCK_MS, SOURCE_ARRIVAL_COLUMNS, goodLoadSql, mailLoad, needsRepair, sourceArrivals } from './source-arrivals.js';
import { judgeSource, stateClock, stateSentence } from './source-state.js';
import { GOOGLE_CONTENT_PENDING, attachGoogleContentCounts, googleContentSummary, attachGoogleContentDebt } from './google-content-debt.js';
import { attachMicrosoftRetainedStatus } from "./microsoft-retained-status.js";
import { sourceSignIns, signInCopy, reconnectUrl, signInProvider } from './provider-signin.js';
import { calendarCancellationPresentation } from './calendar-cancellation.js';
import { activeChunkSql } from "./retained-ingest.js";
import { documentEvidenceRevision } from './document-read-coverage.js';
import { discoverDocumentSuccessors, discoverCorrectionSearchSeeds } from './document-successors.js';
import { sourceFamilyIndexReady } from "./source-family-index.js";
import { collapseTitleFamilies, titleFamily, domainExpansion, queryNames, containsName, metadataNameVariant } from './retrieval-expansion.js';
import { measureQueryStage, startQueryStage, searchFailureCategory } from "./query-timing.js";
import { limitedEnv } from './d1-turns.js';
import { searchClock } from './answer-budget.js';
export { searchFailureCategory } from "./query-timing.js";
/**
 * store-d1 — retrieval over Cloudflare alone: D1 for text and keywords,
 * Vectorize for vectors, fusion in the Worker.
 *
 * WHY NOT SUPABASE
 *
 * The install model gives every client their own Cloudflare account. A Supabase
 * dependency means a second vendor to create, and its free tier pauses after
 * inactivity, so a brain queried a few times a week is asleep when it is
 * wanted. This keeps the whole brain inside one account the client owns.
 *
 * THE ONE THING POSTGRES GAVE US THAT THIS DOES NOT
 *
 * A single SQL statement returned both result lists, ranked and fused, with
 * consistent reads. Here they are two systems reached over two network calls,
 * with no transaction between them and no read-after-write guarantee. Every
 * awkward part of this file traces back to that.
 *
 * FUSION IS RRF, NOT SCORE BLENDING
 *
 * Vectorize returns cosine similarity (0..1, higher better). D1 returns bm25
 * (negative, more negative is better). Those scales are not comparable, not the
 * same range, not even the same sign direction, and neither is calibrated
 * across corpora. Any alpha * cosine + (1 - alpha) * normalised_bm25 scheme
 * requires normalising two distributions nobody can observe globally. RRF
 * throws cross-system magnitudes away and uses rank position only, which makes
 * the incomparability disappear. FTS magnitude is consulted only within its
 * own result list to recognize a clearly isolated lexical champion; it is never
 * blended with cosine similarity. Same arithmetic the Postgres version used;
 * the only difference is gathering the lists over two calls instead of one
 * query.
 */

import {
  currentEvidenceCandidates, hasExplicitCurrentIntent, parseCanonicalEvidenceDate, recordObservation,
} from "./query-intent.js";
import { MAIL_KINDS, storedMail } from "./mail-listing.js";
import { NEWEST_MAIL_WINDOW, mailQuestion } from "./mail-question.js";
import {
  UNREADABLE_SOURCE_CHUNK, authorityFor, hasUnreadableMark,
} from "./evidence-authority.js";
import { quickBooksOpenItemsRequest } from "./quickbooks-open-items.js";
import {
  annotateLineageFamilyTokens, attachEvidenceLineage, evidenceLineageFor,
} from "./evidence-lineage.js";
import {
  PUBLIC_INSTALL_SMOKE_CHUNK,
  PUBLIC_INSTALL_SMOKE_DOC_UID,
  PUBLIC_INSTALL_SMOKE_ID,
  PUBLIC_INSTALL_SMOKE_METADATA,
  PUBLIC_INSTALL_SMOKE_SOURCE,
  PUBLIC_INSTALL_SMOKE_TITLE,
  publicInstallSmokeContentHash,
} from "./install-smoke.js";
import { driveFileAttentionPresentation, gmailUnreadableCountSql, parseProviderWithheldReason, parseStoredSourceFailureEvidence, onlyPartlyRead, storedWithMissingParts, providerNoChangeCheckAt, providerWithheldCheckAt, localReadProgressAt, providerSetAsideOwnerCopy, sourceReceiptOwnerMessage, sourceCheckpointPending, DRIVE_CHECKPOINT_PENDING, DROPBOX_CHECKPOINT_PENDING, DRIVE_FOLDER_REVIEW_PENDING, gmailSetAsideFields, gmailSetAsideSql, parseGmailSetAside, GOOGLE_REFRESH_KINDS, googleRefreshRecovery, normalizeSourceReceiptIssueCode, SOURCE_RECEIPT_ISSUE_CODES } from "./source-receipt.js";
import { helpProviderForSource, parseStoredHelpProvider } from "./help-provider-diagnostics.js";
import { parseLocalCloudWaiting, localCloudWaitingFields } from "./local-cloud-waiting.js";
import { sourceCoverageFromEvidence } from "./source-coverage.js";
import { zoomSourceStatus } from "./zoom-deliveries.js";
import { scopeIsUnrestricted } from "./grants.js";
import { probeStalledVectorFence, isUnconfirmedVectorProbe } from "./vector-fence-probe.js";
import { OWNER_NOTES_SOURCE, ownerNoteObservation, publicOwnerNoteProvenance } from "./owner-note-contract.js";
import { REMEMBER_LIMITS } from "./remember-contract.js";
import {
  legacyNativeStoredAssessment,
  storedProvenanceAssessment,
  storedProvenanceMarkerAssessment,
} from "./provenance-receipt.js";
import {
  currentMemorySql, legacySchemaMayReadWithoutMemorySupersessions,
  memorySupersessionIntegrityFailure,
} from "./memory-supersession.js";
import {
  DEFAULT_DIAGNOSE_CHUNK_PAGE_BUDGET,
  DEFAULT_DIAGNOSE_CHUNK_PAGE_SIZE,
  DEFAULT_DIAGNOSE_STATEMENT_BUDGET,
  DIAGNOSE_MUTATION_MARKER_SQL,
  mutationMarker,
  mutationMarkerChanges,
  publicMutationMarker,
  scanChunkPages,
} from "./diagnose-scan.js";
import { deriveSourceOriginalId, loadSourceOriginalSigningKey } from "./source-original-binding.js";
import { sourceOriginalChunkReceiptHash } from "./source-original-chunk.js";
import {
  CUSTOM_API_CONFIG_REASONS, customApiLogicalSourceId, customApiMoveMessage,
  customApiOwnerMessage, customApiRedirectMessage, customApiVisibilitySql,
  readWithCustomApiVisibility,
} from "./custom-api-visibility.js";
import { customApiConfigFromEnv, customApiSourceNameClashes } from "./custom-api.js";
import { RETRIEVAL_HINT_MAX } from "./retrieval-routing.js";
import { startPersonCalls, placePersonCalls } from "./person-calls.js";
import { meetingView } from './think-candidate-policy.js';
import { whoseFile } from "./file-owner.js";

const RRF_K = 60;
const LEXICAL_CHAMPION_RATIO = 4;
const LEXICAL_CHAMPION_TARGET_RANK = 5;
const CURRENT_INTENT_RRF_WEIGHT = 1.25;
const SOURCE_HINT_RRF_WEIGHT = 2;
// An owner-confirmed operative value is an explicit decision, not another vote
// in the historical pile. It gets its own bounded lane only after the ordinary
// current-intent and subject-match guard has selected it.
const OPERATIVE_CURRENT_RRF_WEIGHT = 2;
// Whole chunk evidence keeps trailing clauses and complete figures available.
const HISTORICAL_SOURCE_LABELS = Object.freeze({
  drive: "Google Drive",
  gmail: "Gmail",
  imap: "email",
  calendar: "calendar",
  dropbox: "Dropbox",
  microsoft: "Microsoft 365",
  imessage: "iMessage",
  whatsapp: "WhatsApp",
  zoom: "Zoom",
  slack: "Slack",
  notion: "Notion",
  hubspot: "HubSpot",
  quickbooks: "QuickBooks",
  plaid: "Plaid",
  custom_api: "custom business API",
  upload: "uploaded file",
  "iphone-backup": "iPhone backup",
  "owner-notes": "conversational owner notes",
});

// Migration 0020 populated legacy text columns with native/1. Those columns
// are not extraction proof unless the same row carries a valid receipt.
const assessStoredProvenance = (row) => {
  // Real D1 projections always carry one of these metadata aliases, including
  // an explicit null. A few pure ranking tests intentionally pass a reduced
  // row shape; absence of the projection is not the same as a stored row with
  // no receipt. The latter is gated to unknown below.
  const projected = ["authority_meta", "_authority_meta", "meta", "metadata"]
    .some((key) => Object.prototype.hasOwnProperty.call(row || {}, key));
  if (!projected) return row;
  const stored = storedProvenanceAssessment(row);
  const legacy = legacyNativeStoredAssessment(row, stored);
  return { ...row, ...stored, ...(legacy || {}) };
};

function historicalSourceLabel(kind) {
  return HISTORICAL_SOURCE_LABELS[String(kind || "")] || "connected";
}

/**
 * Vectorize caps a vector id at 64 BYTES.
 *
 * Chunk ids are derived from the document path, so any realistically-named file
 * blows through it: "Financial/2026/Q3 Statements/Wells Fargo Business Checking
 * Statement 2026-07.pdf#12" is 89 bytes. The upsert then throws, the drain stops
 * on it, and every chunk behind it in the queue is stranded.
 *
 * What made it dangerous rather than merely broken: ingest still reported
 * documents created, /health still returned ok, setup still said the brain was
 * live, and keyword search still answered. The only signal anywhere was a
 * backlog number that stopped going down. A client hitting this concludes the
 * retrieval is mediocre, not that something failed.
 *
 * So the id sent to Vectorize is a hash. It stays stable across runs, always
 * fits, and the readable chunk_uid remains the join key everywhere else.
 */
export const VECTOR_ID_MAX_BYTES = 64;
export const VECTOR_METADATA_MAX_BYTES = 64;

export async function vectorIdFor(chunkUid) {
  const bytes = new TextEncoder().encode(chunkUid);
  if (bytes.length <= VECTOR_ID_MAX_BYTES) return chunkUid;
  const digest = await cryptoStep(() => crypto.subtle.digest("SHA-256", bytes));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  // Prefixed so a stray id in a log is recognisable as ours rather than opaque.
  return `h:${hex.slice(0, 60)}`;
}

/**
 * Encode an exact-match metadata value without relying on Vectorize's silent
 * 64-byte truncation. The same function is used when vectors are written and
 * when a filter is queried, so long values remain exact rather than sharing a
 * prefix with an unrelated value.
 */
export async function metadataTokenFor(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= VECTOR_METADATA_MAX_BYTES) return text;
  const digest = await cryptoStep(() => crypto.subtle.digest("SHA-256", bytes));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `h:${hex.slice(0, 60)}`;
}

// Vectorize caps topK at 100 when neither metadata nor values are returned, and
// 50 otherwise. Metadata prefilters and D1 FTS5 keep this from being equivalent
// to a corpus-size cutoff. The full eval set, not a guessed chunk threshold,
// decides whether candidate depth is sufficient.
const VECTOR_TOPK_MAX = 100;
export const D1_QUERY_BIND_LIMIT = 100;
export const SOURCE_FAMILY_UID_FILTER_MAX = D1_QUERY_BIND_LIMIT - 3;
export const SOURCE_FAMILY_CURSOR_MAX_BYTES = 16 * 1024;

export class UnpageableSourceFamilyIdentityError extends Error {
  constructor() {
    super("source-family inventory cannot emit a resumable page boundary");
    this.name = "UnpageableSourceFamilyIdentityError";
    this.code = "unpageable_family_identity";
  }
}
// Keep one transaction reviewable and bounded independently of the documented
// 1,000-query invocation limit. This is our conservative internal slice, not a
// claimed D1 per-batch platform ceiling. Each chunk needs two statements.
export const D1_TRANSACTION_SLICE_STATEMENTS = 100;
// Ranking prefixes must not change because one route asked for 8 results and
// another asked for 12. Both retrieval systems always contribute the same
// bounded candidate depth; `limit` is applied only after fusion.
export const RETRIEVAL_CANDIDATE_DEPTH = VECTOR_TOPK_MAX;

// A completed hybrid search may stay useful while a very small, newly queued
// slice is projecting. These limits classify that bounded catch-up state only;
// exact semantic readiness remains the stricter empty-queue contract below.
export const PROJECTION_CATCHUP_MAX_PENDING_RATIO = 0.01;
export const PROJECTION_CATCHUP_MAX_PENDING = 50_000;
export const PROJECTION_CATCHUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const PROJECTION_CATCHUP_REASONS = new Set([
  "vector_work_queued",
  "accepted_mutation_processing",
  "accepted_mutation_needs_confirmation",
]);

/**
 * Whether incomplete projection is a bounded coverage gap rather than a failed
 * retrieval modality. The clock is injected so age boundaries never depend on
 * wall time in tests.
 */
export function projectionCatchupEligible(projection, { now = Date.now() } = {}) {
  if (!projection || projection.ready === true || projection.projection_status !== "pending" ||
      !PROJECTION_CATCHUP_REASONS.has(projection.reason)) return false;
  const expected = Number(projection.expected_vectors);
  const actual = Number(projection.actual_vectors);
  const pending = Number(projection.proportional_pending ?? projection.pending);
  const pendingExact = projection.proportional_pending_exact === true ||
    projection.pending_is_capped !== true;
  const oldest = Number(projection.oldest_queued_at);
  const observedAt = Number(now);
  if (![expected, actual, pending, oldest, observedAt].every(Number.isFinite) ||
      ![expected, actual, pending, oldest].every(Number.isSafeInteger) ||
      expected <= 0 || actual < 0 || actual > expected || pending <= 0 ||
      !pendingExact || pending > PROJECTION_CATCHUP_MAX_PENDING) return false;
  const age = observedAt - oldest;
  if (age < 0 || age >= PROJECTION_CATCHUP_MAX_AGE_MS) return false;
  return pending / expected < PROJECTION_CATCHUP_MAX_PENDING_RATIO &&
    (expected - actual) / expected < PROJECTION_CATCHUP_MAX_PENDING_RATIO;
}

// Query availability is narrower than the existing catch-up classification.
// Exact health, promotion and write fences continue to require `ready`.
export function projectionQueryCatchupEligible(projection, { now = Date.now() } = {}) {
  if (!projectionCatchupEligible(projection, { now })) return false;
  const expected = projection.expected_vectors;
  const actual = projection.actual_vectors;
  const pending = projection.proportional_pending ?? projection.pending;
  if (![expected, actual, pending, projection.oldest_queued_at].every(Number.isSafeInteger)) return false;
  const bound = Math.min(500, expected * 0.001);
  return actual > 0 && pending <= bound && expected - actual <= bound;
}

function projectionDegradation(projection, now) {
  if (projection?.reason === "vector_count_mismatch") return "projection-count-mismatch";
  return projectionCatchupEligible(projection, { now }) ? "projection-catching-up" : "projection-incomplete";
}

export const SEARCH_READINESS_TIMEOUT_MS = 2_000;
// D1 has one lane. In a big Brain the word search of the same question holds it
// for longer than that, and these small reads are next in line.
const READINESS_AFTER_WORDS_MS = 1_000;
async function searchProjectionReadiness(env, now, words = null) {
  const controller = new AbortController(), began = Date.now();
  let timer, done = false;
  try {
    const deadline = new Promise((_, reject) => {
      const giveUpAfter = (ms) => {
        if (!done) timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Vectorize readiness timed out"));
        }, ms);
      };
      const afterWords = () => giveUpAfter(Math.max(READINESS_AFTER_WORDS_MS,
        began + SEARCH_READINESS_TIMEOUT_MS - Date.now()));
      if (words) words.then(afterWords, afterWords); else giveUpAfter(SEARCH_READINESS_TIMEOUT_MS);
    });
    return await Promise.race([vectorReadiness(env, { now, signal: controller.signal }), deadline]);
  } finally { done = true; clearTimeout(timer); }
}

/**
 * Reciprocal rank fusion.
 *
 * score(d) = sum over lists of  weight / (k + rank(d))
 *
 * A document absent from a list contributes nothing rather than a penalty,
 * which is what lets a strong keyword hit with no vector match still surface.
 */
export function fuseRRF(lists, { k = RRF_K, keyOf = (item) => item?.chunk_uid } = {}) {
  const scores = new Map();
  const seen = new Map();
  let sequence = 0;
  for (const { items, weight = 1.0, itemWeight = () => 1.0 } of lists) {
    items.forEach((item, i) => {
      const uid = keyOf(item);
      if (!uid) return;
      const multiplier = Number(itemWeight(item));
      const contribution = Number(weight) * (Number.isFinite(multiplier) ? Math.max(0, multiplier) : 1) / (k + i + 1);
      if (!Number.isFinite(contribution) || contribution <= 0) return;
      scores.set(uid, (scores.get(uid) || 0) + contribution);
      const prior = seen.get(uid);
      if (!prior || contribution > prior.contribution) {
        seen.set(uid, { item, contribution, sequence: prior?.sequence ?? sequence++ });
      }
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || seen.get(a[0]).sequence - seen.get(b[0]).sequence)
    .map(([uid, score]) => ({ ...seen.get(uid).item, rrf_score: score }));
}

/** Public retrieval is document-ranked even though both indexes store chunks. */
export function retrievalDocumentKey(row) {
  return row?.content_hash
    ? `${row.source || ""}|${row.content_hash}|${row.document_date ?? "undated"}`
    : row?.doc_uid || `${row?.source || ""}|${row?.source_id || row?.title || row?.chunk_uid}`;
}

export function collapseRankedDocuments(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    const key = retrievalDocumentKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function boundedEvidencePart(value, query) {
  // Whole chunks preserve a trailing clause and never cut through a figure.
  // The answer route reads remaining authorized chunks and reports partial reads.
  return String(value || "").replace(/\s+/g, " ").trim();
}

/**
 * One document can match keywords in one chunk and semantics in another. RRF
 * ranks the document, so its public evidence must preserve both independent
 * reasons it ranked. The composition preserves complete chunks and
 * remains deterministic; identical chunks are emitted only once.
 */
function composeDocumentEvidence(vectorRow, keywordRow, query) {
  const row = keywordRow || vectorRow;
  const incomplete = vectorRow?.retrieval_projection_incomplete || keywordRow?.retrieval_projection_incomplete;
  const openEntity = quickBooksOpenItemsRequest(query);
  if (openEntity && !incomplete && row?.source_kind === "quickbooks" && row.date_source === "quickbooks:balance_snapshot" &&
      String(row.source_id || "").startsWith(`${openEntity.toLowerCase()}:`) && row.authority_document_head) {
    // Keyword/semantic overlap can center an excerpt inside the
    // title and cut off the native opening. For this exact inventory request,
    // preserve the already-authorized same-document head, within the existing
    // answer budget. This supplies evidence only; the renderer still binds the
    // entire opening, reliable provenance and latest observation before use.
    return { ...row, text: String(row.authority_document_head).replace(/\s+/g, " ").trim() };
  }
  if (!keywordRow) return vectorRow;
  if (!vectorRow) return keywordRow;

  const composed = composeBoundedDocumentEvidence(vectorRow, keywordRow, query);
  if (incomplete) composed.retrieval_projection_incomplete = 1;
  return hasUnreadableMark(keywordRow.text) || hasUnreadableMark(vectorRow.text)
    ? { ...composed, [UNREADABLE_SOURCE_CHUNK]: true }
    : composed;
}

function composeBoundedDocumentEvidence(vectorRow, keywordRow, query) {

  const keywordText = boundedEvidencePart(keywordRow.text, query);
  const vectorText = boundedEvidencePart(vectorRow.text, query);
  if (!keywordText) return { ...keywordRow, text: vectorText };
  if (!vectorText || keywordRow.chunk_uid === vectorRow.chunk_uid || keywordText === vectorText) {
    return { ...keywordRow, text: keywordText };
  }
  return {
    ...keywordRow,
    text: `Keyword-matched excerpt:\n${keywordText}\n\nSemantic excerpt from the same document:\n${vectorText}`,
    // Presentation labels help search readers, but are never source prose.
    source_excerpts: [keywordText, vectorText],
  };
}

/**
 * Translate the supported filters into a SQL fragment.
 *
 * All public filters have real D1 columns. Dropping a filter is worse than
 * rejecting it: the answer comes back looking narrowed when it never was.
 */
export const D1_FILTERS = ["source", "entity_slug", "client", "category", "top_folder", "platform", "from", "to"];
export const D1_UNSUPPORTED = [];
const D1_ACCEPTED_FILTERS = new Set([...D1_FILTERS, "vector_client"]);

function retrievalFilterError(code, message, filter = null) {
  const error = new TypeError(message);
  error.code = code;
  if (filter) error.filter = filter;
  return error;
}

/**
 * Validate at the storage boundary before either retrieval modality starts.
 *
 * HTTP callers are checked earlier for a useful 400, but direct first-party
 * callers must not be able to turn a misspelled or malformed scope into an
 * unfiltered query. `vector_client` is the one private exception: it is an
 * entity-scoped candidate hint created by index.js and D1 still applies the
 * authoritative `entity_slug` predicate during hydration.
 */
function validatedFilterDates(filters = {}) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) {
    throw retrievalFilterError("invalid_filters", "retrieval filters must be an object");
  }
  const unknown = unsupportedFilters(filters);
  if (unknown.length) {
    throw retrievalFilterError(
      "unsupported_filter",
      "retrieval contains a filter this backend cannot apply",
      unknown[0],
    );
  }

  for (const key of D1_ACCEPTED_FILTERS) {
    if (!Object.prototype.hasOwnProperty.call(filters, key)) continue;
    const value = filters[key];
    if (typeof value !== "string" || !value.trim()) {
      throw retrievalFilterError(
        "invalid_filter_value",
        `retrieval filter ${key} must be a non-empty string`,
        key,
      );
    }
  }

  const parseBound = (key) => {
    if (!Object.prototype.hasOwnProperty.call(filters, key)) return null;
    const value = filters[key];
    const parsed = parseCanonicalEvidenceDate(value);
    if (parsed === null) {
      throw retrievalFilterError(
        "invalid_date_filter",
        `retrieval filter ${key} must be YYYY-MM-DD or an RFC 3339 instant`,
        key,
      );
    }
    return parsed;
  };
  const from = parseBound("from");
  const to = parseBound("to");
  if (from !== null && to !== null && from > to) {
    throw retrievalFilterError(
      "reversed_date_range",
      "retrieval filter from must not be after to",
    );
  }
  return { from, to };
}

// Private to a verified receipt request. Never accept this as a caller filter.
export const MAIL_CHANNEL = Symbol('mail channel');
// The laptop stores an Outlook message's local calendar day in document_date.
// Both listing and authorized reread join documents d. Use the original Graph instant.
export const mailArrivalSql = `CASE WHEN d.date_source='microsoft:provider_timestamp' AND d.source_id LIKE 'outlook:message:%'
  THEN CASE WHEN d.date_reliable=1 AND json_valid(d.meta) THEN CASE
    WHEN json_extract(d.meta,'$.original_received_at') GLOB '[0-9]*T*:*:*Z'
    THEN CAST(round(unixepoch(json_extract(d.meta,'$.original_received_at'),'subsec')*1000) AS INTEGER) END END
  ELSE d.document_date END`;
export function narrowingFilterSql(filters, alias, nextParam, { named = false } = {}) {
  const dates = validatedFilterDates(filters);
  // `named` is for a statement that already names its records. SQLite has no
  // row counts here (no ANALYZE), so it could pick the filter's index and walk
  // a whole source to find fifty known ids. The unary plus changes no
  // comparison. It only takes the filter's index out of that choice.
  const own = named ? `+${alias}` : alias;
  const parts = [];
  const params = [];
  const add = (frag, val) => { parts.push(frag.replace("?N", "?" + nextParam++)); params.push(val); };
  if (filters.source && filters[MAIL_CHANNEL]) {
    // A registered source name still narrows the read. Otherwise the channel
    // means mail bodies only. Repeat this test during authorized screening.
    const key = '?' + nextParam++;
    parts.push(`(${alias}.source=${key} OR (NOT EXISTS (SELECT 1 FROM sources WHERE name=${key})
      AND ${alias}.source IN (SELECT name FROM sources WHERE kind IN (${filters[MAIL_CHANNEL].map(kind => `'${kind}'`).join(',')}))))`);
    params.push(filters.source);
  } else if (filters.source) add(`${own}.source = ?N`, filters.source);
  // Business scope lives on documents. Both retrieval paths hydrate chunks
  // through D1, so this exact predicate is the authority even when Vectorize
  // was queried with the equivalent client pre-filter for candidate recall.
  if (filters.entity_slug) {
    add(`EXISTS (SELECT 1 FROM documents scope_d WHERE scope_d.doc_uid = ${alias}.doc_uid AND scope_d.entity_slug = ?N)`, filters.entity_slug);
  }
  if (filters.client) add(`${own}.client = ?N`, filters.client);
  if (filters.category) add(`${own}.category = ?N`, filters.category);
  if (filters.top_folder) add(`${own}.top_folder = ?N`, filters.top_folder);
  if (filters.platform) add(`${own}.platform = ?N`, filters.platform);
  // A date filter must not swallow undated rows silently, but it must not keep
  // them either: "since June" cannot be answered by a document with no date.
  // They are excluded, and the undated count is what the gap engine reports.
  // Preserve the date index. Local midnight encoded as UTC can differ by more than a day.
  if (filters[MAIL_CHANNEL] && alias === 'd') {
    if (dates.from !== null) add('d.document_date >= ?N', dates.from - 2 * 86400000);
    if (dates.to !== null) add('d.document_date <= ?N', dates.to + 2 * 86400000);
  }
  const stamp = filters[MAIL_CHANNEL] ? mailArrivalSql : `${own}.document_date`;
  if (dates.from !== null) add(`${stamp} >= ?N`, dates.from);
  if (dates.to !== null) add(`${stamp} <= ?N`, dates.to);
  return { clause: parts.length ? " AND " + parts.join(" AND ") : "", parts, params, nextParam };
}

export function filterSql(filters = {}, alias = "c", nextParam = 3, options = {}) {
  const narrowed = narrowingFilterSql(filters, alias, nextParam, options);
  if (alias === "c") narrowed.clause = activeChunkSql(alias) + narrowed.clause;
  return narrowed;
}

/** Exact D1 authority for a scoped principal. */
export function documentAccessSql(access, chunkAlias = "c", documentAlias = "d", nextParam = 3) {
  if (!access || access.kind !== "grant") return { clause: "", params: [], nextParam };
  if (!access.grantId || !access.entitySlug) {
    // An unreadable or empty grant is never interpreted as an unscoped read.
    return { clause: " AND 1 = 0", params: [], nextParam };
  }
  const grantParameter = `?${nextParam++}`;
  const entityParameter = `?${nextParam++}`;
  return {
    clause:
      ` AND ${documentAlias}.entity_slug = ${entityParameter}` +
      ` AND EXISTS (` +
      `SELECT 1 FROM document_access_documents access_doc ` +
      `WHERE access_doc.grant_id = ${grantParameter} ` +
      `AND access_doc.document_id = ${chunkAlias}.doc_uid ` +
      `AND access_doc.entity_slug = ${documentAlias}.entity_slug ` +
      `AND access_doc.revoked_at IS NULL)`,
    params: [access.grantId, access.entitySlug],
    nextParam,
  };
}

/** A coarse capability grant's zone boundary, applied where chunk text is read. */
export function scopeSql(scope, alias = "c", nextParam = 1) {
  if (scopeIsUnrestricted(scope)) return { clause: "", params: [], nextParam };
  const include = Array.isArray(scope.zones) ? scope.zones.filter(Boolean) : [];
  const exclude = Array.isArray(scope.exclude) ? scope.exclude.filter(Boolean) : [];
  if (scope.all === true) {
    // Reaching this branch with no usable exclusion means the scope was
    // malformed. It must read nothing rather than silently become `all`.
    if (!exclude.length) return { clause: " AND 1 = 0", params: [], nextParam };
    const outList = exclude.map(() => `?${nextParam++}`).join(",");
    return {
      clause:
        ` AND ${alias}.source IN (` +
        `SELECT name FROM sources ` +
        `WHERE zone IS NOT NULL AND trim(zone) != '' AND zone NOT IN (${outList}))`,
      params: exclude,
      nextParam,
    };
  }
  if (!include.length) return { clause: " AND 1 = 0", params: [], nextParam };
  const params = [];
  const inList = include.map(() => `?${nextParam++}`).join(",");
  params.push(...include);
  let clause = ` AND ${alias}.source IN (SELECT name FROM sources WHERE zone IN (${inList}))`;
  if (exclude.length) {
    const outList = exclude.map(() => `?${nextParam++}`).join(",");
    params.push(...exclude);
    clause += ` AND ${alias}.source NOT IN (SELECT name FROM sources WHERE zone IN (${outList}))`;
  }
  return { clause, params, nextParam };
}

/** Which requested filters this backend cannot honour. */
export function unsupportedFilters(filters = {}) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) return ["filters"];
  return Object.keys(filters).filter((key) => !D1_ACCEPTED_FILTERS.has(key)).sort();
}

const VECTOR_STRING_FILTERS = ["source", "client", "category", "top_folder", "platform"];

/** Build the metadata stored with one vector. D1 remains the exact authority. */
export async function vectorMetadataFor(row) {
  const metadata = {};
  for (const key of VECTOR_STRING_FILTERS) {
    const token = await metadataTokenFor(row[key]);
    if (token !== null) metadata[key] = token;
  }
  const date = Number(row.document_date);
  if (row.document_date !== null && row.document_date !== undefined && Number.isFinite(date)) {
    metadata.document_date = date;
  }
  // Not indexed and never used as a public filter. This is the durable receipt
  // that distinguishes an old vector with the same id from the exact outbox
  // generation just accepted by Vectorize's asynchronous mutation API.
  const generation = Number(row.generation);
  if (Number.isSafeInteger(generation) && generation > 0) {
    metadata.outbox_generation = String(generation);
  }
  return metadata;
}

/** Build the pre-filter Vectorize applies before selecting topK candidates. */
export async function vectorFilterFor(filters = {}) {
  const dates = validatedFilterDates(filters);
  const filter = {};
  for (const key of VECTOR_STRING_FILTERS) {
    const token = await metadataTokenFor(filters[key]);
    if (token !== null) filter[key] = { $eq: token };
  }
  // Entity scope is authoritative only in D1 today. `vector_client` is a
  // private candidate hint, never a D1 predicate and never accepted from the
  // public request body. Scoped search remains explicitly degraded until a
  // canonical entity metadata index is built and reprojected.
  if (filters.vector_client && !filters.client) {
    const token = await metadataTokenFor(filters.vector_client);
    if (token !== null) filter.client = { $eq: token };
  }
  const range = {};
  if (dates.from !== null) range.$gte = dates.from;
  if (dates.to !== null) range.$lte = dates.to;
  if (Object.keys(range).length) filter.document_date = range;
  return filter;
}

/** Keyword search over D1's FTS5 index, ranked by bm25. */
/**
 * Words carrying no retrieval signal, kept deliberately short.
 *
 * This is a PERFORMANCE list, not a linguistic one. Every entry is a word whose
 * posting list is a large fraction of any English corpus, so walking it costs
 * real time and changes the ranking by approximately nothing. Anything a user
 * might actually be searching FOR stays out of this list, however common: "tax",
 * "pay", "cost", "account" and their like are load bearing.
 */
const FTS_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "did", "do", "does",
  "for", "from", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its",
  "me", "my", "of", "on", "or", "our", "out", "so", "that", "the", "their", "them",
  "then", "there", "these", "they", "this", "to", "up", "us", "was", "we", "were",
  "what", "when", "where", "which", "who", "why", "will", "with", "would", "you", "your",
  // Question framing. These are how people phrase a question rather than what
  // they are asking about, and they are as common in prose as the words above.
  "about", "any", "can", "could", "get", "got", "just", "know", "like", "said",
  "say", "says", "should", "some", "tell", "than", "very",
]);

const KEYWORD_INITIAL_CANDIDATES = 400;
// Bound the speculative page. If visibility removes too many hits, the
// exact eligible query below still owns the result and the requested limit.
const KEYWORD_MAX_CANDIDATES = 800;
const KEYWORD_RECOVERY_CANDIDATES = 400;
// A filter used to join `chunks` while ranking. That opened the wide text row
// of every hit: on a Brain with a million chunks, 8 to 18 seconds for one
// question in a database that runs one statement at a time. A filter is now a
// set of chunk ids, read from its column's own index and compared with the
// rowid FTS5 already holds. Only columns with such an index belong here.
const KEYWORD_SET_COLUMNS = ["source", "client", "category", "top_folder", "platform", "document_date"];
// Building a larger set costs more than it saves. That filter then waits for
// the page, which looks through this many times the requested rows, best first.
// Chunk ids come from one index. Each document has to be opened for its key.
const KEYWORD_SET_CHUNKS = 150_000;
const KEYWORD_SET_DOCUMENTS = 10_000;
const KEYWORD_WIDE_PAGES = 50;

function keywordCandidateLimit(value) {
  // Only a code-built, bounded integer may become SQL text. A literal keeps
  // the exact same binding budget as the old query, including 98-zone scopes.
  if (!Number.isSafeInteger(value) || value < 1 || value > KEYWORD_MAX_CANDIDATES) {
    throw new RangeError("invalid keyword candidate limit");
  }
  return String(value);
}

function keywordQueryPlan(query) {
  // User text is never an FTS expression. Tokenize punctuation and controls
  // before quoting, including NUL (SQLite otherwise sees an unterminated term).
  // Keep apostrophes inside a word so names retain their existing phrase match.
  const raw = String(query || "").match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu) || [];
  // Common framing walks corpus-sized posting lists without useful ranking
  // signal (the earlier 900,000-chunk replay measured seconds of extra work).
  const content = raw.filter(t => !FTS_STOPWORDS.has(t.toLowerCase()));
  // FTS OR and BM25 already tolerate question framing. Bound both the number
  // of posting lists and bound-text size, retaining the all-stopword fallback.
  // Omit an overlong token whole rather than inventing a truncated identity.
  const seen = new Set();
  const use = [];
  let truncated = false;
  for (const term of content.length ? content : raw) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    if (new TextEncoder().encode(term).length > 128) { truncated = true; continue; }
    if (use.length === 16) { truncated = true; break; }
    seen.add(key);
    use.push(term);
  }
  return { terms: use.map(t => `"${t}"`).join(" OR "), truncated };
}

export function keywordSearchTerms(query) {
  return keywordQueryPlan(query).terms;
}

/** The rules of one keyword search as sets of chunk ids. */
function keywordIdSets(filter, scope, access) {
  // One set per column, because two columns in one set would open the rows
  // again. Both ends of a date range are the same column.
  const sets = KEYWORD_SET_COLUMNS
    .map(column => filter.parts.filter(part => part.startsWith(`c.${column} `)).join(" AND "))
    .filter(Boolean)
    .map(rule => ({ ids: `SELECT c.id FROM chunks c WHERE 1 = 1 AND ${rule}`,
      sample: `SELECT 1 FROM chunks c WHERE ${rule}`, most: KEYWORD_SET_CHUNKS }));
  const ofDocuments = (from, uid, rules) => sets.push({
    ids: `SELECT c.id FROM ${from} CROSS JOIN chunks c ON c.doc_uid = ${uid} WHERE 1 = 1${rules}`,
    sample: `SELECT 1 FROM ${from} WHERE 1 = 1${rules}`, most: KEYWORD_SET_DOCUMENTS });
  // Entity and zone belong to the document. A chunk holds only a copy of the
  // source, which must not decide who may read it.
  const entity = /scope_d\.(entity_slug = \?\d+)/.exec(filter.clause)?.[1];
  const [grant, grantEntity] = [/grant_id = \?\d+/, /entity_slug = \?\d+/].map(rule => rule.exec(access.clause)?.[0]);
  const rules = (entity ? ` AND d.${entity}` : "") + scope.clause + (grant ? "" : access.clause);
  if (rules) ofDocuments("documents d", "d.doc_uid", rules);
  // A grant has its own short list, however large its entity is.
  if (grant) ofDocuments("document_access_documents listed", "listed.document_id",
    ` AND listed.${grant} AND listed.${grantEntity} AND listed.revoked_at IS NULL`);
  return sets;
}

/**
 * Let the ranking statement itself choose which sets to use, so that one
 * search stays one turn in the database. Few hits need no set: the page reads
 * them all. A set only decides what is ranked. The page repeats every rule, and
 * `pages` is how many times the requested rows the ranking hands over to it.
 */
function keywordSetChoice(sets, limit) {
  // A rule without an index of its own is decided by the page alone.
  if (!sets.length) return { predicates: "", pages: String(KEYWORD_WIDE_PAGES) };
  const wide = KEYWORD_WIDE_PAGES * limit;
  const small = sets.map((set, i) => `CASE WHEN many
        THEN (SELECT count(*) <= ${set.most} FROM (${set.sample} LIMIT ${set.most + 1})) ELSE 0 END AS small_${i}`);
  return {
    plan: `keyword_hits AS MATERIALIZED (
      SELECT count(*) > ${wide} AS many FROM (SELECT 1 FROM chunks_fts WHERE chunks_fts MATCH ?1 LIMIT ${wide + 1})
    ), keyword_plan AS MATERIALIZED (
      SELECT ${small.join(", ")} FROM keyword_hits
    ), `,
    predicates: sets.map((set, i) => `
        AND CASE WHEN (SELECT small_${i} FROM keyword_plan) THEN ${inKeywordSet(set)} ELSE 1 END`).join(""),
    // With every filter applied, a long page still meets a retired row now and
    // then. A second one spares it a second ranking.
    pages: `(SELECT CASE WHEN ${sets.map((_, i) => `small_${i}`).join(" AND ")}
        THEN ${limit < 50 ? 1 : 2} ELSE ${KEYWORD_WIDE_PAGES} END FROM keyword_plan)`,
  };
}
// Without the plus, FTS5 is searched again for every id in the set.
const inKeywordSet = set => `+chunks_fts.rowid IN (${set.ids})`;

// Omit an oversized field before it crosses the binding. A partial projection
// cannot establish authority or clear the admission screen.
const RETRIEVAL_EVIDENCE_FIELDS = new Set(['text', 'title', 'authority_meta', 'authority_document_head']);
const retrievalOversized = (alias, value) =>
  `length(CAST((${value}) AS BLOB)) > ${RETRIEVAL_EVIDENCE_FIELDS.has(alias) ? 24000 : 4096}`;
// Calendar connectors keep every invitee's address in metadata
// (attendee_emails, attendee_domains), so a meeting with a few hundred
// invitees exceeds the bound. A Granola export keeps one speaker/source/start
// entry per transcript segment and a copy of the attendee list under granola
// (granola.segments, granola.attendees), so a meeting of about half an hour
// exceeds it too. No reader of projected metadata uses any of these lists:
// authority, lineage, provenance, tax scope, calendar status and name matching
// read other keys (name matching reads the top-level attendees, which stays),
// and the sensitive-record screen sees only the row derived from those keys
// plus the read text. Oversized metadata therefore crosses without the four
// lists, under the same bound, and derives the same row. Metadata still over
// the bound without them is omitted as before. The cheap length test comes
// first, so metadata under the bound is not parsed for this projection.
const retrievalMetadata = value => `CASE WHEN ${retrievalOversized('authority_meta', value)} AND json_valid(${value})
  THEN json_remove(${value}, '$.attendee_emails', '$.attendee_domains', '$.granola.segments', '$.granola.attendees')
  ELSE ${value} END`;

function retrievalTextProjection(bounded, fields) {
  const entries = Object.entries(fields).map(([alias, value]) =>
    [alias, bounded && alias === 'authority_meta' ? retrievalMetadata(value) : value]);
  const oversized = ([alias, value]) => retrievalOversized(alias, value);
  const projections = entries.map(([alias, value]) => bounded
    ? `CASE WHEN ${retrievalOversized(alias, value)} THEN NULL ELSE ${value} END AS ${alias}`
    : value.endsWith('.' + alias) ? value : `${value} AS ${alias}`);
  if (bounded) projections.push(`CASE WHEN ${entries.map(oversized).join(' OR ')}
    THEN 1 ELSE 0 END AS retrieval_projection_incomplete`);
  return projections.join(', ');
}

const retrievalHead = `(SELECT head.text FROM chunks head
  WHERE head.doc_uid = d.doc_uid AND head.chunk_ix = 0 LIMIT 1)`;

const retrievalOccurredAt = `CASE WHEN d.date_source = 'calendar:event_start' AND json_valid(d.meta)
  THEN json_extract(d.meta, '$.start') END`;

// Keep all variable-width fields behind the same binding guard, including
// legacy identities and values extracted from JSON.
function retrievalRecordFields(metadata) {
  return {
    title:metadata + '.title', authority_meta:'d.meta',
    source:'d.source', source_kind:"COALESCE(src.kind, 'unregistered')",
    client:metadata + '.client', category:metadata + '.category', top_folder:metadata + '.top_folder',
    platform:metadata + '.platform', source_id:'d.source_id', entity_slug:'d.entity_slug',
    date_source:'d.date_source', text_source:'d.text_source',
    document_date:metadata + '.document_date', date_reliable:'d.date_reliable', text_reliable:'d.text_reliable',
    note_saved_at:`CASE WHEN d.source='${OWNER_NOTES_SOURCE}' THEN d.ingested_at END`,
  };
}

export function retrievalCandidateProjection(bounded, documentFields = false, extra = {}) {
  return retrievalTextProjection(bounded, {
    chunk_uid:'c.chunk_uid', doc_uid:'c.doc_uid', text:'c.text', content_hash:'d.content_hash',
    authority_document_head:documentFields ? 'c.text' : retrievalHead,
    ...retrievalRecordFields(documentFields ? 'd' : 'c'),
    ...extra,
  });
}

// A failed mailbox comparison leaves only ordinary ranked matches. Neither
// attachments nor uncommitted bodies may stand in for a received message.
function rankedMailBody(row) {
  if (!MAIL_KINDS.includes(row.source_kind) || !row.content_hash || row.content_hash.startsWith('pending:')) return false;
  if (row.source_kind === 'microsoft') return /^outlook:message:/.test(row.source_id || '');
  try {
    const meta = JSON.parse(row.authority_meta);
    return meta?.extracted_as === row.source_kind && !meta.gmail_attachment_body_pending;
  } catch { return false; }
}

export async function searchKeyword(env, query, { limit, filters = {}, access = null, scope = null, readPlan = "standard", boundThinkText = false, exactOwnerNote = false, citationCheck = false } = {}) {
  const terms = keywordSearchTerms(query);
  if (!terms && !exactOwnerNote) return [];

  const f = narrowingFilterSql(filters, "c", 3);
  const sc = scopeSql(scope, "d", f.nextParam);
  const a = documentAccessSql(access, "c", "d", sc.nextParam);
  const narrowing = f.clause + sc.clause + a.clause;
  const sets = keywordIdSets(f, sc, a);
  const projection = (score) => `
    SELECT ${retrievalCandidateProjection(boundThinkText, false, {uri:'d.uri', occurred_at:retrievalOccurredAt})},
           ${score} AS score`;
  // Drive the joins from FTS or its materialized page. In recovery, a corpus
  // index must not become the outer loop for a broad source or date filter.
  const corpusJoins = (rowid) => `
    CROSS JOIN chunks c ON c.id = ${rowid}
    CROSS JOIN documents d ON d.doc_uid = c.doc_uid`;
  const joins = (rowid) => `${corpusJoins(rowid)}
    LEFT JOIN sources src ON src.name = d.source`;
  const visibility = (memoryClause, withCurrentPointer) =>
    `${activeChunkSql("c", "d")}${customApiVisibilitySql("d", withCurrentPointer)}${memoryClause}`;

  // For a newest-title check or a current question, stream FTS backwards
  // before both limits. Historical lookups keep their original page, and so does
  // the second look ("oldest") of the title check. Within either page the title
  // check applies newestCitation's tie-breaks: a whole Drive batch can share a
  // timestamp. Either sample can omit eligible hits, so the caller still
  // reports unknown coverage.
  const newestFirst = readPlan === "bounded_keyword" &&
    (citationCheck ? citationCheck !== "oldest" : hasExplicitCurrentIntent(query));
  const recoveryOrder = citationCheck
    ? "coalesce(d.document_date, d.ingested_at) DESC, d.ingested_at DESC, d.doc_uid, top.rowid"
    : newestFirst ? "top.rowid DESC" : "top.rowid";
  const recoverySql = (memoryClause, withCurrentPointer) => `
    WITH keyword_recovery_candidates AS MATERIALIZED (
      SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?1${newestFirst ? " ORDER BY rowid DESC" : ""} LIMIT ${KEYWORD_RECOVERY_CANDIDATES}
    )
    ${projection("0")}
    FROM keyword_recovery_candidates top${joins("top.rowid")}
    WHERE d.deleted_at IS NULL${narrowing}${visibility(memoryClause, withCurrentPointer)}
    ORDER BY ${recoveryOrder} LIMIT ?2`;

  const sql = (candidateLimit, rankJoins, rankPredicates, pagePredicates, { plan = "", pages = "" } = {}) => `
    WITH ${plan}keyword_candidates AS MATERIALIZED (
      SELECT chunks_fts.rowid AS rowid, bm25(chunks_fts) AS score
      FROM chunks_fts${rankJoins}
      WHERE chunks_fts MATCH ?1${rankPredicates}
      ORDER BY score, rowid LIMIT ${candidateLimit}${pages && ` * ${pages}`}
    ), keyword_matches AS (
      ${projection("top.score")}, top.rowid AS _keyword_rowid
      FROM keyword_candidates top${joins("top.rowid")}
      WHERE 1 = 1${pagePredicates}
      ORDER BY top.score, top.rowid LIMIT ?2
    )
    SELECT keyword_matches.*,
           (SELECT count(*) FROM keyword_candidates)${pages && ` / ${pages}`} AS _keyword_candidate_count
    FROM (SELECT 1) LEFT JOIN keyword_matches ON 1 = 1
    ORDER BY score, _keyword_rowid`;

  const run = async (memoryClause) => {
    const execute = async (withCurrentPointer) => {
      // Receipt ids aren't indexed as text, and a title can have no FTS
      // tokens. Keep exact hits under the same visibility and reading rules.
      if (exactOwnerNote) {
        return env.DB.prepare(`
          ${projection("0")}
          FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
          LEFT JOIN sources src ON src.name=d.source
          WHERE d.source='${OWNER_NOTES_SOURCE}' AND d.deleted_at IS NULL
            AND d.content_hash NOT LIKE 'pending:%' AND (d.doc_uid=?1 OR d.title=?1)
            ${narrowing}${visibility(memoryClause, withCurrentPointer)}
          ORDER BY (d.doc_uid=?1) DESC, d.ingested_at DESC, d.rowid DESC LIMIT ?2`)
          .bind(query, limit, ...f.params, ...sc.params, ...a.params).all();
      }
      const params = [terms, limit, ...f.params, ...sc.params, ...a.params];
      if (readPlan === "bounded_keyword") {
        return env.DB.prepare(recoverySql(memoryClause, withCurrentPointer)).bind(...params).all();
      }
      const visible = visibility(memoryClause, withCurrentPointer);
      const rankedPage = async (...shape) => {
        const response = await env.DB.prepare(sql(...shape)).bind(...params).all();
        const page = response.results || [];
        // The outer join preserves the count even if every candidate was
        // excluded. Never mistake that sentinel for an eligible chunk.
        const results = page.filter(row => row.chunk_uid !== null || row.retrieval_projection_incomplete).map((row) => {
          const { _keyword_candidate_count, _keyword_rowid, ...result } = row;
          return result;
        });
        return { results, candidateCount: page[0]?._keyword_candidate_count };
      };
      if (Number.isSafeInteger(limit) && limit > 0 && limit <= KEYWORD_MAX_CANDIDATES) {
        // An eligible full page is exact in (score, rowid) order. Defer
        // revision and current-document checks to this bounded page, so a
        // broad source need not inspect every matched document's metadata.
        const candidates = narrowing ? limit : Math.min(KEYWORD_MAX_CANDIDATES, Math.max(KEYWORD_INITIAL_CANDIDATES, 10 * limit));
        const choice = narrowing ? keywordSetChoice(sets, limit) : { predicates: "" };
        const page = await rankedPage(narrowing ? "?2" : keywordCandidateLimit(candidates), "", choice.predicates, narrowing + visible, choice);
        if (page.results.length >= limit || page.candidateCount !== candidates) return page;
      }
      // Too many of the best rows were ruled out. Rank everything inside the
      // filters, still without opening a row per hit, and read down that list.
      if (narrowing) return rankedPage("-1", "", sets.map(set => ` AND ${inKeywordSet(set)}`).join(""), narrowing + visible);
      // Rank only eligible rows and materialize at most the requested page.
      // This also preserves SQLite's zero/negative LIMIT semantics for direct
      // store callers. Public search supplies a fixed positive candidate depth.
      return rankedPage("?2", corpusJoins("chunks_fts.rowid"), visible, "");
    };
    return readWithCustomApiVisibility(env, execute, { probe: readPlan !== "bounded_keyword" });
  };
  let response;
  try {
    response = await run(currentMemorySql("d"));
  } catch (error) {
    if (!await legacySchemaMayReadWithoutMemorySupersessions(env, error)) throw error;
    response = await run("");
  }
  const { results } = response;
  return results || [];
}

// Metadata candidates are bounded and carry the same source, zone, exact-document,
// visibility and supersession restrictions as keyword reads. No global names
// directory or log of private spellings is created.
async function nameVariantMetadata(env, { filters, access, scope, boundThinkText, names }) {
  const f = filterSql(filters, "d", 1);
  const sc = scopeSql(scope, "d", f.nextParam);
  const a = documentAccessSql(access, "d", "d", sc.nextParam);
  // Match oversized fields inside the authorized page. The bit is a recall
  // hint only. Omitted metadata still cannot clear the sensitive-record check.
  const fields = {doc_uid:'d.doc_uid', client:'d.client', title:'d.title', authority_meta:'d.meta'};
  const nameMatches = boundThinkText ? names.map((name, index) => {
    // Preserve exact word boundaries for ordinary names. A longer name cannot
    // fit D1's 50-byte GLOB pattern bound, so use a conservative recall hint
    // only for omitted oversized metadata; hydration still checks authority.
    const matches = value => name.length + 14 <= 50
      ? `(' ' || lower(${value}) || ' ') GLOB ?${a.nextParam + index}`
      : `instr(lower(${value}), ?${a.nextParam + index}) > 0`;
    const matchesMeta = ['sender','from','attendees','participants'].map(key =>
      matches(`json_extract(d.meta, '$.${key}')`)).join(' OR ');
    return `CASE
      WHEN ${retrievalOversized('title', fields.title)} AND ${matches(fields.title)} THEN 1
      WHEN ${retrievalOversized('client', fields.client)} AND ${matches(fields.client)} THEN 1
      WHEN ${retrievalOversized('authority_meta', fields.authority_meta)} AND json_valid(d.meta) THEN
        CASE WHEN ${matchesMeta} THEN 1 ELSE 0 END
      ELSE 0 END AS name_match_${index}`;
  }) : [];
  const run = (memoryClause) => readWithCustomApiVisibility(env, (withCurrentPointer) =>
    env.DB.prepare(`/* name-variant-metadata */
      SELECT ${[retrievalTextProjection(boundThinkText, fields), ...nameMatches].join(', ')}
        FROM documents d WHERE d.deleted_at IS NULL
        ${f.clause}${sc.clause}${a.clause}${customApiVisibilitySql("d", withCurrentPointer)}${memoryClause}
        ORDER BY d.rowid DESC LIMIT 500`)
      .bind(...f.params, ...sc.params, ...a.params,
        ...(boundThinkText ? names.map(name => name.length + 14 <= 50
          ? '*[^a-z]' + name.toLowerCase() + '[^a-z]*' : name.toLowerCase()) : [])).all());
  try { return (await run(currentMemorySql("d"))).results || []; }
  catch (error) {
    if (!await legacySchemaMayReadWithoutMemorySupersessions(env, error)) throw error;
    return (await run("")).results || [];
  }
}

async function hydrateNameMetadata(env, candidates, options) {
  const ids = [...new Set(candidates.map(row => row.doc_uid).filter(Boolean))].slice(0, 10);
  if (!ids.length) return [];
  const f = filterSql(options.filters, "d", ids.length + 1, { named: true });
  const sc = scopeSql(options.scope, "d", f.nextParam);
  const a = documentAccessSql(options.access, "c", "d", sc.nextParam);
  const run = memoryClause => readWithCustomApiVisibility(env, withCurrentPointer => env.DB.prepare(`
    /* name-variant-hydration */
    SELECT ${retrievalCandidateProjection(options.boundThinkText, true)}
    FROM chunks c JOIN documents d ON d.doc_uid=c.doc_uid
      LEFT JOIN sources src ON src.name=d.source
    WHERE c.chunk_ix=0 AND d.doc_uid IN (${ids.map((_, i) => `?${i + 1}`).join(',')})
      AND d.deleted_at IS NULL ${f.clause}${sc.clause}${a.clause}${customApiVisibilitySql("d", withCurrentPointer)}${memoryClause}`)
    .bind(...ids,...f.params,...sc.params,...a.params).all());
  let response;
  try { response = await run(currentMemorySql("d")); }
  catch (error) {
    if (!await legacySchemaMayReadWithoutMemorySupersessions(env, error)) throw error;
    response = await run("");
  }
  const rows = response.results || [];
  if (options.boundThinkText &&
      (rows.length !== candidates.length || rows.some(row => row.retrieval_projection_incomplete))) {
    options.onIncompleteProjection();
  }
  return rows;
}

/**
 * Find document rows that cannot participate in chunk search at all.
 *
 * An exact structured entity boundary uses the entity index. An ordinary owner
 * question has no such boundary, so it inspects a bounded page of all
 * zero-chunk rows and returns an explicit truncation state. That fallback is
 * necessary for older encrypted files whose rows have neither entity_slug nor
 * today's empty-content hash. The caller treats truncation as unknown coverage,
 * so this lookup can never license a false corpus-absence claim. Every ordinary
 * retrieval boundary is repeated here because even aggregate gap reporting
 * must not reveal that a document exists outside the principal's grant or
 * zones.
 */
export async function unchunkedTaxDocumentCandidates(env, {
  entitySlug = null,
  limit = 20,
  filters = {},
  access = null,
  scope = null,
} = {}) {
  const boundedLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const pageLimit = boundedLimit + 1;

  const entityBound = Boolean(entitySlug);
  const f = filterSql(filters, "d", entityBound ? 3 : 2);
  const sc = scopeSql(scope, "d", f.nextParam);
  const a = documentAccessSql(access, "d", "d", sc.nextParam);
  const selectorSql = entityBound ? "AND d.entity_slug = ?1" : "";
  const limitParameter = entityBound ? "?2" : "?1";
  const binds = entityBound ? [entitySlug, pageLimit] : [pageLimit];
  const sql = (withCurrentPointer) =>
    `/* unchunked-tax-document-candidates */
     SELECT ${retrievalTextProjection(true, {doc_uid:'d.doc_uid', uri:'d.uri', ...retrievalRecordFields('d')})}
       FROM documents d
       LEFT JOIN sources src ON src.name = d.source
      WHERE d.deleted_at IS NULL
        ${selectorSql}
        AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_uid = d.doc_uid)
        ${f.clause}${sc.clause}${a.clause}${customApiVisibilitySql("d", withCurrentPointer)}
      ORDER BY d.ingested_at DESC
      LIMIT ${limitParameter}`;
  const execute = (withCurrentPointer) => env.DB.prepare(sql(withCurrentPointer))
    .bind(...binds, ...f.params, ...sc.params, ...a.params).all();
  const response = await readWithCustomApiVisibility(env, execute);
  const { results } = response;
  const page = (results || []).map(assessStoredProvenance);
  const eligible = page.slice(0, boundedLimit)
    .filter(row => !row.retrieval_projection_incomplete)
    .map(({retrieval_projection_incomplete, ...row}) => ({...row, has_chunks:false}));
  return { results:eligible, complete: page.length <= boundedLimit && eligible.length === page.length };
}

/** Vector search over Vectorize, hydrated and filtered in D1. */
export async function searchVector(env, embedding, { limit, filters = {}, scope = null, timing = null, boundThinkText = false, onIncompleteProjection, read = run => run() } = {}) {
  const topK = Math.min(limit, VECTOR_TOPK_MAX);
  const vectorFilter = await vectorFilterFor(filters);
  const hasFilter = Object.keys(vectorFilter).length > 0;

  // Vectorize applies metadata filters BEFORE topK. D1 repeats the same filter
  // during hydration as the exact authority and as protection against index
  // drift. If an upgraded install is missing a metadata index, the fallback
  // widens the candidate pool before D1 narrows it.
  const query = (withFilter) =>
    measureQueryStage(timing, "vector_query", () => env.VECTORIZE.query(embedding, {
      topK: !withFilter && hasFilter ? VECTOR_TOPK_MAX : topK,
      returnValues: false,
      // Metadata is deliberately not returned. It halves topK from 100 to 50, and
      // everything needed is in D1 anyway, keyed by the same chunk_uid.
      returnMetadata: "none",
      ...(withFilter && hasFilter ? { filter: vectorFilter } : {}),
    }));

  let res;
  try {
    res = await query(true);
  } catch {
    // The metadata index may not exist on this install. Falling back to an
    // unfiltered query keeps search working, because `source` is re-applied in
    // the hydration WHERE below regardless.
    res = await query(false);
  }

  const ids = (res?.matches || []).map((m) => m.id);
  if (!ids.length) return [];

  // Think resolves hashed IDs in the authorized hydration query so the
  // variable-width chunk key never crosses a separate mapping binding.
  const hashed = ids.filter((i) => i.startsWith("h:"));
  let hashMap = new Map();
  if (hashed.length && !boundThinkText) {
    const ph = hashed.map((_, i) => "?" + (i + 1)).join(",");
    const { results: mapped } = await read(() => env.DB.prepare(
      `SELECT chunk_uid, vector_id FROM chunks WHERE vector_id IN (${ph})`
    ).bind(...hashed).all());
    hashMap = new Map((mapped || []).map((r) => [r.vector_id, r.chunk_uid]));
  }
  const resolved = ids.map((i) => hashMap.get(i) || i);

  // D1 permits 100 bound values per statement. A full Vectorize page already
  // contains 100 ids, so adding even one exact-authority filter used to make
  // hydration fail and search silently degrade to keyword-only. Partition ids
  // after reserving bind slots for every filter, then restore Vectorize order.
  const f0 = filterSql(filters, "c", 1);
  const filterParameterCount = f0.params.length + scopeSql(scope, "d", f0.nextParam).params.length;
  const hydrationBatchSize = Math.max(1, D1_QUERY_BIND_LIMIT - filterParameterCount);
  const results = [];
  for (let start = 0; start < resolved.length; start += hydrationBatchSize) {
    const batch = resolved.slice(start, start + hydrationBatchSize);
    const slots = batch.map((_, i) => "?" + (i + 1));
    const hashedSlots = boundThinkText ? slots.filter((_, i) => batch[i].startsWith("h:")) : [];
    const hashedPredicate = hashedSlots.length ? `c.vector_id IN (${hashedSlots.join(",")})` : null;
    const match = `c.chunk_uid IN (${slots.join(",")})`;
    const extras = {uri:'d.uri', occurred_at:retrievalOccurredAt,
      ...(hashedPredicate ? {retrieval_vector_id:`CASE WHEN ${hashedPredicate} THEN c.vector_id END`} : {})};
    const f = filterSql(filters, "c", batch.length + 1, { named: true });
    const sc = scopeSql(scope, "d", f.nextParam);
    const sql = (memoryClause, withCurrentPointer = true) =>
      `SELECT ${retrievalCandidateProjection(boundThinkText, false, extras)}
       FROM chunks c JOIN documents d ON d.doc_uid = c.doc_uid
       LEFT JOIN sources src ON src.name = d.source
       WHERE ${hashedPredicate ? `(${match} OR ${hashedPredicate})` : match}${f.clause}${sc.clause}${customApiVisibilitySql("d", withCurrentPointer)}${memoryClause}`;
    const run = async (memoryClause) => {
      const execute = (withCurrentPointer) => env.DB.prepare(sql(memoryClause, withCurrentPointer))
        .bind(...batch, ...f.params, ...sc.params)
        .all();
      return readWithCustomApiVisibility(env, execute);
    };
    let response;
    try {
      response = await read(() => run(currentMemorySql("d")));
    } catch (error) {
      if (!await legacySchemaMayReadWithoutMemorySupersessions(env, error)) throw error;
      response = await run("");
    }
    const { results: hydrated } = response;
    results.push(...(hydrated || []));
  }

  if (results.some(row => row.retrieval_projection_incomplete)) onIncompleteProjection?.();
  const byUid = new Map();
  const byVector = new Map();
  for (const {retrieval_vector_id: vectorId, ...row} of results) {
    byUid.set(row.chunk_uid, row);
    if (vectorId) byVector.set(vectorId, row);
  }
  // A vector whose chunk is missing from D1 means the two systems have drifted.
  // Dropping it silently would hide that, so it is counted by the caller.
  return resolved.map((id) => byVector.get(id) || byUid.get(id)).filter(Boolean);
}


function warnSearchStageFailure(stage, error) {
  console.warn(JSON.stringify({
    event: "search_stage_failed",
    stage,
    error: searchFailureCategory(error),
  }));
}

/**
 * Hybrid search: both lists, fused.
 *
 * Pulls a wider candidate pool than the caller asked for, because fusion can
 * only promote a document that appears in one of the lists.
 */
export async function search(env, {
  query, embedding, loadEmbedding, limit = 10, filters = {}, weights = {}, rrfK = RRF_K, access = null, scope = null,
  projectionReadiness = null, supplementalFilters = [], now = Date.now(), timing = null, readPlan = "standard", boundThinkText = false,
  requireKeywordRead = false, lookupOwnerNote = false,
}) {
  // Refuse malformed or schema-skewed scope before the first D1 or Vectorize
  // call. If each modality caught this independently, the invalid scope could
  // be misreported as an ordinary provider outage instead of being rejected.
  validatedFilterDates(filters);
  if (!["standard", "bounded_keyword"].includes(readPlan)) {
    throw retrievalFilterError("invalid_read_plan", "retrieval read plan is invalid");
  }
  if (!Array.isArray(supplementalFilters) || supplementalFilters.length > RETRIEVAL_HINT_MAX) {
    throw retrievalFilterError("invalid_supplemental_filters", "supplemental retrieval filters are invalid");
  }
  for (const hint of supplementalFilters) validatedFilterDates(hint);
  // Search owns every repeat: the two keyword plans, and one more try for each
  // stage that D1 refused (onceMore). Readiness keeps its single read. Nothing
  // else may replay independently under pressure.
  env = singleAttemptEnv(env);
  // Reading mail by the time it came in is independent of relevance. Do it
  // before FTS, embedding, vector queries and successor discovery. Only the
  // small readiness check still contributes indexing diagnostics.
  let newestGmail;
  const request = boundThinkText && !requireKeywordRead && readPlan === "standard" &&
    mailQuestion(query, { now, timeZone:env.BRAIN_TIMEZONE, source:filters.source, from:filters.from, to:filters.to });
  if (request) {
    let latest;
    const list = () => storedMail(env, { filters, access, scope, request });
    try {
      // Retry only a rejected read. A still-running statement remains subject
      // to the route deadline and must not start another comparison.
      latest = await list().catch(error => {
        if (memorySupersessionIntegrityFailure(error)) throw error;
        return list();
      });
    } catch (error) {
      if (memorySupersessionIntegrityFailure(error)) throw error;
      newestGmail = { failed:true };
    }
    // With no mailbox and no mail, a search by sender and period can
    // still find an uploaded record. Keep it a document, never a mailbox
    // result. An empty connected mailbox or a scoped read stays conclusive.
    const searchUploads = latest?.status.mine && latest.status.mailboxes?.length === 0 &&
      latest.status.total === 0 && !latest.status.waitingTotal && !latest.rows.length &&
      request.sender && request.all && !request.provider && !request.inbox && !request.unread &&
      !request.reply && !Object.keys(filters).length;
    if (latest && !searchUploads) {
      const scoped = access?.kind === "grant" || !scopeIsUnrestricted(scope);
      const projection = scoped ? null : await (projectionReadiness ??
        measureQueryStage(timing, "projection_readiness", () => searchProjectionReadiness(env, now))
          .catch(() => ({ ready:false })));
      const pending = projection && projection.ready !== true &&
        (projection.query_ready !== true || projectionQueryCatchupEligible(projection, { now }));
      const rows = await attachGoogleContentDebt(env, latest.rows.map(assessStoredProvenance));
      return projectSearchPage(env, rows, { query, filters, limit, now, projection, newestGmail:latest.status,
        finishAuthority:startQueryStage(timing, "authority_lineage"),
        degraded:scoped ? "scoped-vector" : pending ? "vector" : null,
        degradedReason:scoped ? (access?.kind === "grant" ? "document-scope-keyword-only" : "zone-scope-keyword-only")
          : pending ? projectionDegradation(projection, now) : null,
        counts:{keyword:0, vector:0, hinted_keyword:0, hinted_vector:0},
      });
    }
  }
  // "My last call with Casey" is about time. Compare start times beside the
  // ranked search, which can lose this morning's call below older notes.
  const personCalls = readPlan === "standard" && !requireKeywordRead ? startPersonCalls(env, {
    query, filters, access, scope, now, bounded:boundThinkText, deps:{
      filterSql:narrowingFilterSql, scopeSql, accessSql:documentAccessSql, projection:retrievalCandidateProjection,
      prepare:rows => attachGoogleContentDebt(env, rows.map(assessStoredProvenance)) } }) : null;
  if (loadEmbedding) embedding = loadEmbedding();
  const pool = RETRIEVAL_CANDIDATE_DEPTH;
  let retrievalProjectionIncomplete = keywordQueryPlan(query).truncated;
  const onIncompleteProjection = () => { retrievalProjectionIncomplete = true; };
  const fusionK = Math.min(Math.max(Number(rrfK) || RRF_K, 1), 1e3);

  // From here on every read of this search shares one end (answer-budget.js).
  const clock = searchClock(env);
  env = limitedEnv(env, clock.run);
  const failedStages = new Set();
  const warnStage = (stage, error) => {
    if (failedStages.has(stage)) return;
    failedStages.add(stage);
    warnSearchStageFailure(stage, error);
  };
  const settleModality = (stage, promise) => promise.then(
    (results) => { clock.found(results); return { attempted: true, results, error: null }; },
    (error) => {
      warnStage(stage, error);
      return { attempted: true, results: [], error };
    },
  );
  // A 7429 means that D1 had no room and ran nothing. Asking once more after a
  // short pause saves half a search when two people ask at the same moment. The
  // first keyword read has its smaller plan for this (below). All other reads of
  // a stage share one repeat. A timeout is not repeated: that read may still run.
  const askedAgain = new Set();
  const onceMore = async (stage, run) => {
    try { return await run(); } catch (error) {
      if (askedAgain.has(stage) || memorySupersessionIntegrityFailure(error) ||
          searchFailureCategory(error).category !== "d1_overloaded") throw error;
      askedAgain.add(stage);
      console.warn(JSON.stringify({ event: "d1_pressure", code: 7429, attempt: 1 }));
      await waitForD1(150, 350);
      return run();
    }
  };
  const vectorLane = filters => settleModality("vector", measureQueryStage(timing, "vector", () =>
    searchVector(env, resolvedEmbedding, { limit: pool, filters, scope, timing, boundThinkText, onIncompleteProjection,
      read: run => onceMore("vector", run) })));
  let recovery = readPlan === "bounded_keyword";
  let retrievalCoverage;
  const runKeyword = plan => settleModality("keyword",
    measureQueryStage(timing, "keyword", () => searchKeyword(env, query, {
      limit: pool, filters, access, scope, readPlan: plan, boundThinkText, citationCheck: requireKeywordRead,
    })));
  const keywordAttemptPromise = (async () => {
    let attempt = await runKeyword(readPlan);
    // Only classified overload/timeouts admit an alternate plan. Schema and
    // correction-authority failures retain their existing protected behavior.
    const failure = attempt.error && searchFailureCategory(attempt.error).category;
    if (!recovery && !memorySupersessionIntegrityFailure(attempt.error) && ["d1_overloaded", "d1_timeout"].includes(failure)) {
      recovery = true;
      // Space simultaneous readers after an admission refusal. A timeout
      // has already consumed wall time. Never add another database attempt.
      if (failure === "d1_overloaded") {
        await waitForD1(150, 350);
      }
      attempt = await runKeyword("bounded_keyword");
    }
    if (recovery) retrievalCoverage = {
      plan: "bounded_keyword", attempted:readPlan==='bounded_keyword'?['bounded_keyword']:['standard','bounded_keyword'], state: attempt.error ? "failed" : "completed",
      truncation: "unknown", relevant_coverage: "unknown",
    };
    return attempt;
  })();
  const resolvedEmbedding = access?.kind !== "grant" && scopeIsUnrestricted(scope)
    ? await (clock.run?.(() => embedding) ?? Promise.resolve(embedding)).catch(() => null)
    : null;
  const vectorEligible = Boolean(resolvedEmbedding) && access?.kind !== "grant" && scopeIsUnrestricted(scope);
  // Wait for the base decision before launching optional lanes. Once recovery
  // is selected, no hints, spelling or synonym queries replay expensive work.
  const hintAttemptsPromise = keywordAttemptPromise.then(base => recovery ? [] :
    Promise.all(supplementalFilters.map(async hint => {
      const [keyword, vector] = await Promise.all([
        settleModality("keyword", measureQueryStage(timing, "keyword", () => onceMore("keyword", () =>
          searchKeyword(env, query, { limit: pool, filters: hint, access, scope, boundThinkText })))),
        vectorEligible
          ? vectorLane(hint)
          : Promise.resolve({ attempted: false, results: [], error: null }),
      ]);
      return { keyword, vector };
    })));
  const [keywordAttempt, vectorAttempt, projection, hintAttempts] = await Promise.all([
    keywordAttemptPromise,
    vectorEligible
      ? vectorLane(filters)
      : Promise.resolve({ attempted: false, results: [], error: null }),
    // Vectorize may return some old/current candidates while a newer accepted
    // changeset is still processing. Non-empty semantic results therefore do
    // not prove the complete D1 corpus is query-visible. Reuse the exact
    // readiness contract that gates health and acceptance so every answer
    // advertises partial projection instead of looking fully healthy.
    vectorEligible
      ? projectionReadiness === null
        ? measureQueryStage(timing, "projection_readiness", () => searchProjectionReadiness(env, now, hintAttemptsPromise)).catch((error) => {
          warnStage("projection_readiness", error);
          return { ready: false };
        })
        : Promise.resolve(projectionReadiness)
      : Promise.resolve(null),
    hintAttemptsPromise,
  ]);
  clock.halvesDone();
  // Ordinary FTS or Vectorize failures remain independent degraded modalities.
  // The correction ledger is shared authority for both, so losing it on schema
  // 37 must stop the whole read instead of becoming a clean empty result.
  const integrityFailure = [
    keywordAttempt.error,
    vectorAttempt.error,
    ...hintAttempts.flatMap((attempt) => [attempt.keyword.error, attempt.vector.error]),
  ]
    .find((error) => memorySupersessionIntegrityFailure(error));
  if (integrityFailure) throw integrityFailure;
  // A citation proof needs to distinguish a failed keyword read from no match.
  if (requireKeywordRead && keywordAttempt.error) throw keywordAttempt.error;
  const expansionRows = [];
  let expansionFailed = false;
  const extraKeyword = async (text, depth = pool, exactOwnerNote = false) => {
    const attempt = await settleModality("keyword", measureQueryStage(timing, "keyword", () => onceMore("keyword", () =>
      searchKeyword(env, text, { limit: depth, filters, access, scope, boundThinkText, exactOwnerNote }))));
    if (memorySupersessionIntegrityFailure(attempt.error)) throw attempt.error;
    if (attempt.error) expansionFailed = true;
    if (attempt.results.some(row => row.retrieval_projection_incomplete)) onIncompleteProjection();
    return attempt.results;
  };
  const exactNote = row => row.source === OWNER_NOTES_SOURCE && (row.doc_uid === query || row.title === query);
  if (!recovery && !keywordAttempt.error && lookupOwnerNote && query.length <= REMEMBER_LIMITS.title &&
      (!filters.source || filters.source === OWNER_NOTES_SOURCE) && !keywordAttempt.results.some(exactNote)) {
    const [note] = await extraKeyword(query, 1, true);
    if (note && exactNote(note)) keywordAttempt.results.unshift(note);
  }
  // A corrected memory may no longer match the old label at all. Search only
  // exact verified correction edges from a bounded, authorized historical seed
  // page; never republish the suppressed predecessor as current evidence.
  if (!recovery && !keywordAttempt.error && keywordAttempt.results.length===0) {
    try { expansionRows.push(...await onceMore("keyword", () => discoverCorrectionSearchSeeds(env,query,{filters,access,scope,boundThinkText,onIncompleteProjection}))); }
    catch(error) {
      if(memorySupersessionIntegrityFailure(error)) throw error;
      expansionFailed=true;
    }
  }
  const synonyms = domainExpansion(query);
  if (!recovery && !keywordAttempt.error && synonyms.length) {
    expansionRows.push(...await extraKeyword(synonyms.join(' ')));
  }
  let metadata = null;
  let metadataIncomplete = false;
  const nameHydrationOptions = { filters, access, scope, boundThinkText, onIncompleteProjection };
  const names = recovery || keywordAttempt.error ? [] : queryNames(query);
  for (const [index, name] of names.entries()) {
    if ([...keywordAttempt.results, ...vectorAttempt.results].some(row => containsName(row, name))) continue;
    // A bag-of-words miss does not prove the name is absent. Try the exact
    // token separately before considering a spelling change.
    const exact = keywordAttempt.results.length ? await extraKeyword(name) : [];
    if (exact.some(row => containsName(row, name))) { expansionRows.push(...exact); continue; }
    if (expansionFailed) continue;
    if (metadata === null) {
      try {
        metadata = await onceMore("keyword", () => nameVariantMetadata(env, { filters, access, scope, boundThinkText, names }));
        metadataIncomplete = metadata.some(row => row.retrieval_projection_incomplete);
      }
      catch (error) {
        if (memorySupersessionIntegrityFailure(error)) throw error;
        expansionFailed = true; metadata = [];
      }
    }
    retrievalProjectionIncomplete ||= metadataIncomplete;
    const exactMetadata = metadata.filter(row => containsName(row, name) ||
      (row.retrieval_projection_incomplete && row['name_match_' + index]));
    if (exactMetadata.length) {
      try {
        const hydrated = await onceMore("keyword", () => hydrateNameMetadata(env, exactMetadata, nameHydrationOptions));
        const omitted = new Set(exactMetadata.filter(row => row.retrieval_projection_incomplete).map(row => row.doc_uid));
        expansionRows.push(...hydrated.map(row => omitted.has(row.doc_uid)
          ? {...row, retrieval_projection_incomplete:1} : row));
      }
      catch (error) {
        if (memorySupersessionIntegrityFailure(error)) throw error;
        expansionFailed = true;
      }
      continue;
    }
    if (metadataIncomplete) continue;
    const variant = metadataNameVariant(name, [...metadata, ...keywordAttempt.results, ...vectorAttempt.results]);
    if (!variant) continue;
    const matched = await extraKeyword(variant.matched);
    try {
      const hydrated = await onceMore("keyword", () => hydrateNameMetadata(env,
        metadata.filter(row => containsName(row, variant.matched)), nameHydrationOptions));
      matched.push(...hydrated);
    } catch (error) {
      if (memorySupersessionIntegrityFailure(error)) throw error;
      expansionFailed = true;
    }
    expansionRows.push(...matched.filter(row => containsName(row, variant.matched))
      .map(row => ({ ...row, query_variant: variant })));
  }
  retrievalProjectionIncomplete ||= [keywordAttempt.results, vectorAttempt.results, expansionRows,
    ...hintAttempts.flatMap(({keyword, vector}) => [keyword.results, vector.results])]
    .some(rows => rows.some(row => row.retrieval_projection_incomplete));
  const finishAuthority = startQueryStage(timing, "authority_lineage");
  const kw = keywordAttempt.results.map(assessStoredProvenance);
  const expanded = expansionRows.map(assessStoredProvenance);
  const vec = vectorAttempt.results.map(assessStoredProvenance);
  // A hint lane looks where the main lanes did not reach. When D1 refused it
  // twice, that part was not searched, and the reader has to know.
  const refused = lane => hintAttempts.some(attempt =>
    searchFailureCategory(attempt[lane].error).category === "d1_overloaded");
  const keywordFailed = (keywordAttempt.attempted && Boolean(keywordAttempt.error)) || expansionFailed || refused("keyword");
  const vectorFailed = (vectorAttempt.attempted && Boolean(vectorAttempt.error)) || refused("vector");

  // Empty is a valid result from either modality. A zero-row success must never
  // be guessed into an outage, just as a caught query error must never be
  // guessed into a clean empty corpus. The settled outcomes above carry the
  // distinction explicitly.
  //
  // The first branch fires on every freshly installed brain while its index is
  // still projecting, which is exactly when the owner asks their first
  // questions, so this is the ordinary state of a new install rather than a
  // rare fault. `degraded_reason` names WHICH of the two it was, because "still
  // building, ask again shortly" and "the vector query failed" call for
  // different sentences downstream. Single-modality failures keep the existing
  // wire values older clients already read; `retrieval` is reserved for the new
  // explicit state where both attempted modalities failed.
  let degraded = null;
  let degradedReason = null;
  if (keywordFailed && vectorFailed) {
    degraded = "retrieval";
    degradedReason = "keyword-and-vector-query-failed";
  } else if (keywordFailed) {
    degraded = "fts";
    degradedReason = "keyword-query-failed";
  } else if (vectorFailed) {
    degraded = "vector";
    degradedReason = "vector-query-failed";
  } else if (access?.kind === "grant") {
    degraded = "scoped-vector";
    degradedReason = "document-scope-keyword-only";
  } else if (!scopeIsUnrestricted(scope)) {
    degraded = "scoped-vector";
    degradedReason = "zone-scope-keyword-only";
  } else if (resolvedEmbedding && projection?.ready !== true &&
      (projection?.query_ready !== true || projectionQueryCatchupEligible(projection, { now }))) {
    degraded = "vector";
    degradedReason = projectionDegradation(projection, now);
  } else if (!resolvedEmbedding) {
    degraded = "no-embedding";
    degradedReason = "embedding-unavailable";
  }
  if (!keywordFailed && !vectorFailed &&
      filters.entity_slug && access?.kind !== "grant" && scopeIsUnrestricted(scope)) {
    degraded = "vector";
    degradedReason = "entity-vector-authority-unindexed";
  }

  if (recovery) {
    degraded = "bounded-keyword";
    degradedReason = retrievalCoverage.state === "completed"
      ? "bounded-keyword-recovery" : "bounded-keyword-recovery-failed";
  }

  // Collapse BEFORE assigning rank positions. Otherwise ten chunks from one
  // file consume ten ranks, and keyword evidence in one chunk cannot combine
  // with semantic evidence from another chunk in the same document.
  const kwDocuments = collapseRankedDocuments(kw);
  const vecDocuments = collapseRankedDocuments(vec);
  // A hint is a rescue lane for source-specific evidence buried outside the
  // ordinary pools, not another vote for documents already ranked there. If a
  // base candidate received the hint weight again, merely saying "meeting"
  // could undo current/latest ordering inside an otherwise healthy result set.
  const baseDocumentKeys = new Set(
    [...kwDocuments, ...vecDocuments].map(retrievalDocumentKey),
  );
  const hintedKeywordDocuments = [{ keyword: { results: expanded } }, ...hintAttempts].map((attempt) =>
    collapseRankedDocuments(attempt.keyword.results.map(assessStoredProvenance))
      .filter((row) => !baseDocumentKeys.has(retrievalDocumentKey(row)))
  );
  const hintedVectorDocuments = hintAttempts.map((attempt) =>
    collapseRankedDocuments(attempt.vector.results.map(assessStoredProvenance))
      .filter((row) => !baseDocumentKeys.has(retrievalDocumentKey(row)))
  );

  const boundedWeight = (value, fallback = 1) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(Math.max(number, 0), 10) : fallback;
  };
  const sourceWeight = (row) => Object.prototype.hasOwnProperty.call(weights, row?.source)
    ? boundedWeight(weights[row.source])
    : 1;

  // FTS5's score ratio is meaningful inside one query even though its absolute
  // magnitude is not comparable across corpora or with Vectorize similarity.
  // A bounded third rank list can retain a clearly isolated lexical document
  // without blending those incompatible scores.
  const vectorWeight = boundedWeight(weights.vector);
  const lexicalWeight = boundedWeight(weights.keyword);
  const firstKeyword = kwDocuments[0] || null;
  const firstKeywordMagnitude = Math.abs(Number(firstKeyword?.score));
  const firstKeywordKey = firstKeyword ? retrievalDocumentKey(firstKeyword) : null;
  const nextKeywordDocument = firstKeywordKey === null
    ? null
    : kwDocuments.find((row) => retrievalDocumentKey(row) !== firstKeywordKey) || null;
  const nextKeywordMagnitude = Math.abs(Number(nextKeywordDocument?.score));
  const hasSelectiveKeywordChampion =
    limit >= LEXICAL_CHAMPION_TARGET_RANK &&
    lexicalWeight > 0 &&
    sourceWeight(firstKeyword) > 0 &&
    Number.isFinite(firstKeywordMagnitude) &&
    nextKeywordDocument !== null &&
    Number.isFinite(nextKeywordMagnitude) &&
    nextKeywordMagnitude > 0 &&
    firstKeywordMagnitude >= nextKeywordMagnitude * LEXICAL_CHAMPION_RATIO;

  const rankLists = [
    { items: vecDocuments, weight: vectorWeight, itemWeight: sourceWeight },
    { items: kwDocuments, weight: lexicalWeight, itemWeight: sourceWeight },
    ...hintedVectorDocuments.map((items) => ({
      items, weight: SOURCE_HINT_RRF_WEIGHT * vectorWeight, itemWeight: sourceWeight,
    })),
    ...hintedKeywordDocuments.map((items) => ({
      items, weight: SOURCE_HINT_RRF_WEIGHT * lexicalWeight, itemWeight: sourceWeight,
    })),
  ];
  const currentInputs = [
    ...(vectorWeight > 0 ? vecDocuments : []),
    ...(lexicalWeight > 0 ? kwDocuments : []),
    ...(vectorWeight > 0 ? hintedVectorDocuments.flat() : []),
    ...(lexicalWeight > 0 ? hintedKeywordDocuments.flat() : []),
  ];
  const currentDocuments = collapseRankedDocuments(
    currentEvidenceCandidates(query, currentInputs, { filters, owner: env.BRAIN_OWNER }),
  );
  if (currentDocuments.length) {
    rankLists.push({ items: currentDocuments, weight: CURRENT_INTENT_RRF_WEIGHT, itemWeight: sourceWeight });
  }
  const operativeCurrentDocuments = currentDocuments.filter((row) => {
    const authority = authorityFor(row, { query, current: true, owner: env.BRAIN_OWNER, now: Date.now(), timeZone: env.BRAIN_TIMEZONE });
    return authority.operative && authority.authoritative;
  });
  if (operativeCurrentDocuments.length) {
    rankLists.push({
      items: operativeCurrentDocuments,
      weight: OPERATIVE_CURRENT_RRF_WEIGHT,
      itemWeight: sourceWeight,
    });
  }
  let fused = fuseRRF(rankLists, { k: fusionK, keyOf: retrievalDocumentKey });
  if (hasSelectiveKeywordChampion) {
    const rankedDocuments = fused;
    const championDocumentRank = rankedDocuments.findIndex(
      (row) => retrievalDocumentKey(row) === firstKeywordKey,
    );
    if (championDocumentRank >= LEXICAL_CHAMPION_TARGET_RANK) {
      const championChunk = fused.find((row) => retrievalDocumentKey(row) === firstKeywordKey);
      const cutoff = rankedDocuments[LEXICAL_CHAMPION_TARGET_RANK - 1];
      const requiredContribution = Number(cutoff?.rrf_score) - Number(championChunk?.rrf_score) + 1e-12;
      const championSourceWeight = sourceWeight(firstKeyword) || 1;
      const championBoostWeight = Math.min(
        lexicalWeight,
        Math.max(0, requiredContribution * (fusionK + 1) / championSourceWeight),
      );
      if (Number.isFinite(championBoostWeight) && championBoostWeight > 0) {
        fused = fuseRRF([
          ...rankLists,
          { items: [firstKeyword], weight: championBoostWeight, itemWeight: sourceWeight },
        ], { k: fusionK, keyOf: retrievalDocumentKey });
      }
    }
  }

  // RRF combines document scores, but an answer still needs concrete evidence.
  // Preserve both best chunks when the modalities found different passages in
  // the same document. Choosing either one unconditionally fixes one failure by
  // creating its mirror: a name-only keyword header can erase the semantic fact,
  // just as a generic vector chunk can erase an exact billing statement.
  const vectorRepresentatives = new Map();
  if (vectorWeight > 0) {
    for (const row of [...vecDocuments, ...hintedVectorDocuments.flat()]) {
      const key = retrievalDocumentKey(row);
      if (!vectorRepresentatives.has(key)) vectorRepresentatives.set(key, row);
    }
  }
  const keywordRepresentatives = new Map();
  if (lexicalWeight > 0) {
    for (const row of [...kwDocuments, ...hintedKeywordDocuments.flat()]) {
      const key = retrievalDocumentKey(row);
      if (!keywordRepresentatives.has(key)) keywordRepresentatives.set(key, row);
    }
  }
  fused = fused.map((row) => {
    const key = retrievalDocumentKey(row);
    const representative = composeDocumentEvidence(
      vectorRepresentatives.get(key), keywordRepresentatives.get(key), query,
    );
    return representative
      ? { ...row, ...representative, rrf_score: row.rrf_score }
      : row;
  });

  const variantByDocument = new Map(expanded.filter(row => row.query_variant).map(row => [retrievalDocumentKey(row), row.query_variant]));
  fused = fused.map(row => variantByDocument.has(retrievalDocumentKey(row))
    ? { ...row, query_variant: variantByDocument.get(retrievalDocumentKey(row)) } : row);
  // Discover before title collapse or either public ranking-window slice.
  // A related candidate may be outside every relevance pool.
  fused = recovery
    ? fused.map(row => ({...row,selection:{state:'unknown',reason:'bounded_recovery',newer_record:null,
        operative_record:null,checked_scope:'authorized_keyword_candidates',complete:false}}))
    : (await discoverDocumentSuccessors(env, fused, { filters, access, scope, question:query,
      assess:assessStoredProvenance, boundThinkText, onIncompleteProjection }));
  // Saved mail may stand in while the list is unavailable, but a ranked
  // fallback never establishes order and a file about email is no mail.
  if (newestGmail?.failed) fused = fused.filter(rankedMailBody).slice(0, NEWEST_MAIL_WINDOW);
  // Gmail receipts are already grouped by message. For other questions,
  // title collapse sees every row (unchanged membership): the newest
  // same-title file takes its family's best slot. Linked rows are never
  // hoisted above better-ranked documents; a linked row that collapse removed
  // stays, directly after the row that took its family slot.
  fused = await attachMicrosoftRetainedStatus(env, fused, { access, scope });
  fused = await attachGoogleContentDebt(env, fused, { kept: access === null && scopeIsUnrestricted(scope) });
  const collapsed = newestGmail ? fused : collapseTitleFamilies(fused, query);
  const kept = new Set(collapsed.map(row => row.doc_uid));
  const removedLinked = fused.filter(row => row.selection?.state === 'unresolved' && !kept.has(row.doc_uid));
  fused = removedLinked.length ? collapsed.flatMap(row => {
    const key = titleFamily(row)?.key;
    return [row, ...(key ? removedLinked.filter(other => titleFamily(other)?.key === key) : [])];
  }) : collapsed;
  if (lookupOwnerNote) {
    // FTS sees chunks before their document's final commit marker lands.
    fused = fused.filter(row => row.source !== OWNER_NOTES_SOURCE || !row.content_hash?.startsWith("pending:"));
    fused.sort((a, b) => Number(exactNote(b)) - Number(exactNote(a)));
  }
  const placed = placePersonCalls(fused, await personCalls, { bounded:boundThinkText });
  const page = await projectSearchPage(env, placed.rows, { query, filters, access, scope, limit, now, projection, newestGmail, finishAuthority,
    degraded, degradedReason, retrievalCoverage, retrievalProjectionIncomplete,
    counts: {
      keyword: kw.length,
      vector: vec.length,
      hinted_keyword: hintedKeywordDocuments.reduce((sum, rows) => sum + rows.length, 0),
      hinted_vector: hintedVectorDocuments.reduce((sum, rows) => sum + rows.length, 0),
    },
  });
  return placed.calls ? { ...page, personCalls:placed.calls } : page;
}

async function projectSearchPage(env, fused, { query, filters, access, scope, limit, now, projection, newestGmail, finishAuthority,
  degraded, degradedReason, retrievalCoverage, retrievalProjectionIncomplete, counts }) {
  // Only the owner is told whose file it is. A call that names no reader gets nothing.
  const forOwner = access === null && scopeIsUnrestricted(scope);
  const documents = [];
  for (const row of fused) {
    // content_hash is an internal dedupe key, not part of the authenticated
    // search response contract or a stable source identifier for clients.
    const authority = authorityFor(row, { query, current: hasExplicitCurrentIntent(query), owner: env.BRAIN_OWNER, now: Date.now(), timeZone: env.BRAIN_TIMEZONE });
    const lineage = evidenceLineageFor(row, { trustedSourceRecord: authority.owner_confirmed === true });
    const {
      content_hash: _internalContentHash,
      authority_meta: _internalAuthorityMeta,
      _authority_meta: _internalLegacyAuthorityMeta,
      authority_document_head: _internalAuthorityDocumentHead,
      _authority_document_head: _internalLegacyAuthorityDocumentHead,
      [UNREADABLE_SOURCE_CHUNK]: _internalUnreadableSourceChunk,
      scanned: _unverifiedScanned,
      note_saved_at: noteSavedAt,
      kept_copy: keptCopy,
      ...publicRow
    } = row;
    const writeProvenance = publicOwnerNoteProvenance(
      row.source,
      row.authority_meta ?? row._authority_meta,
    );
    const noteSaved = ownerNoteObservation(row.source, noteSavedAt, env.BRAIN_TIMEZONE);
    const publicSourceId = customApiLogicalSourceId(
      row.authority_meta ?? row._authority_meta,
      publicRow.source_id,
    );
    const whose = forOwner ? whoseFile(row, { owner: env.BRAIN_OWNER, kept: keptCopy }) : null;
    documents.push(attachEvidenceLineage(meetingView({
      ...publicRow,
      ...calendarCancellationPresentation(row),
      ...(/^calendar:(?:event_start|all_day_start)$/.test(row.date_source || '')
        ? { record_observation:recordObservation(row) } : {}),
      ...(noteSaved ? { record_observation:noteSaved } : {}),
      source_id: publicSourceId,
      evidence_revision: await documentEvidenceRevision(row.doc_uid, row.content_hash),
      ...(authority.scanned === true ? { scanned: true } : {}),
      ...(whose ? { whose_file: whose } : {}),
      authority,
      lineage: lineage.lineage,
      ...(writeProvenance ? { write_provenance: writeProvenance } : {}),
    }), lineage));
  }
  await annotateLineageFamilyTokens(documents);
  finishAuthority();

  const primaryCount = newestGmail ? (newestGmail.count ?? 1) : limit;
  return {
    results: documents.slice(0, Math.min(limit, primaryCount)),
    // Backups are only for the authorized reread if all leading bodies are
    // set aside. They never enter the ordinary ranking or answer prompt.
    ...(newestGmail ? { newestGmail, gmailBackups:documents.slice(primaryCount) } : {}),
    ...(retrievalProjectionIncomplete ? { retrieval_projection_incomplete:true } : {}),
    degraded,
    degraded_reason: degradedReason,
    ...(retrievalCoverage ? { retrieval_coverage: retrievalCoverage } : {}),
    ...((degradedReason === "projection-catching-up" || degradedReason === "projection-incomplete")
      ? {
          retrieval_receipt: "keyword_only_indexing",
          meaning_search: {
            ...(projectionQueryCatchupEligible(projection, { now }) ? { query_ready: true, pending: projection.pending } : {}),
            visible: Number.isSafeInteger(projection?.actual_vectors) && projection.actual_vectors >= 0
              ? projection.actual_vectors
              : null,
            total: Number.isSafeInteger(projection?.expected_vectors) && projection.expected_vectors >= 0
              ? projection.expected_vectors
              : null,
          },
        }
      : {}),
    ignored_filters: unsupportedFilters(filters),
    counts,
  };
}

/**
 * Identical-content revisions reuse vectors that are already projected.
 *
 * WHY THIS EXISTS. Measured live on 2026-09-23: documents loaded by an older
 * CLI carry no source-original binding, so the first 0.4.8 re-send rewrites
 * every one of them even though its content_hash is identical (store.js,
 * d1RevisionUnchanged). That rewrite deleted and re-inserted every chunk and
 * queued one outbox upsert per chunk, so the drain re-embedded byte-identical
 * text at 50 to 100 chunks a minute: about 350,000 chunks and 3.5 to 5 days for
 * one owner, 1.15 million chunks and about 11 days for another, with every
 * answer flagged degraded for the whole window. The D1 rewrite is still wanted,
 * because it is the provenance backfill. The re-embedding is not.
 *
 * WHY SKIPPING IS SAFE. The drain sends Vectorize three things per chunk: the
 * embedding of chunks.text, which already carries the "[title]" header; the id
 * vectorIdFor(chunk_uid); and vectorMetadataFor(), which is source, client,
 * category, top_folder, platform and document_date plus outbox_generation. None
 * of those depends on the document revision, the source-original binding,
 * text_source or the provenance receipt. outbox_generation is read back only to
 * confirm a live outbox row, and search hydrates every hit from D1 with
 * returnMetadata "none". So a chunk whose text, vector id and filter columns are
 * byte-identical, and which has no outbox row, is already exactly what a
 * re-embed would produce. "No outbox row means projected" is the same fact
 * markProjectionVerifiedIfExact relies on to mark the whole projection
 * verified, so this adds no new trust assumption. There is also no per-revision
 * projection record to update: the result-family seal asks only for a verified
 * projection, an empty queue and count parity, all of which an unqueued
 * identical rewrite leaves exactly as they were.
 *
 * WHY THE ROW IS KEPT RATHER THAN RE-INSERTED. The skip decision needs the old
 * row to compare against. And on the resumable large-document path, deleting
 * an identical row without queuing its delete would leave an orphan vector if
 * the request died before re-inserting it. So an identical, projected row is
 * retained and updated in place with its new revision receipt. Every other row
 * keeps today's path exactly: queue a delete, delete, re-insert, queue upsert.
 */

// The retention predicate compares each stored row with ONE title, source and
// document date, and derives chunk identity from chunk_ix. That is exact only
// for the shape store.js builds: one document, chunk_uid "<doc_uid>#<ix>",
// indexes 0..n-1 in order, and a shared title, source and date. Any other
// caller shape keeps today's full rewrite rather than guessing.
function projectedChunkShape(docUid, chunks) {
  if (typeof docUid !== "string" || !docUid || !Array.isArray(chunks) || !chunks.length) return null;
  const [head] = chunks;
  if (typeof head?.source !== "string" || !head.source) return null;
  const sameShape = chunks.every((chunk, index) =>
    chunk?.doc_uid === docUid && chunk.chunk_ix === index &&
    chunk.chunk_uid === `${docUid}#${index}` &&
    (chunk.title ?? null) === (head.title ?? null) &&
    chunk.source === head.source &&
    (chunk.document_date ?? null) === (head.document_date ?? null));
  if (!sameShape) return null;
  return {
    chunkCount: chunks.length,
    title: head.title ?? null,
    source: head.source,
    documentDate: head.document_date ?? null,
  };
}

// True for a stored `chunks` row that an identical-content revision may keep in
// place: it is one of the incoming chunk ids, every stored field the rewrite
// would otherwise change except the text and the receipt already matches, its
// vector id already has the shape vectorIdFor produces, and nothing is queued
// for it. The text is compared per chunk by the write-phase statement below,
// which is the only authority that may skip an upsert. This predicate only
// decides which rows survive to be compared, so a row it keeps wrongly is
// re-queued, never stranded. `filterSource` mirrors how each path writes the
// four filter columns: the atomic stage copies documents.* verbatim, while the
// resumable path binds `merged.x || null`, which NULLIF reproduces for TEXT.
function retainedProjectedChunkSql({ marker, count, title, source, documentDate, filterSource }) {
  const filter = (column) => filterSource === "verbatim" ? `owner.${column}` : `NULLIF(owner.${column}, '')`;
  return `(EXISTS (
       SELECT 1 FROM documents AS owner
        WHERE owner.doc_uid = chunks.doc_uid
          AND owner.content_hash = ${marker}
          AND owner.deleted_at IS NULL
          AND chunks.chunk_ix < ${count}
          AND chunks.chunk_uid = chunks.doc_uid || '#' || chunks.chunk_ix
          AND chunks.title IS ${title}
          AND chunks.source IS ${source}
          AND chunks.document_date IS ${documentDate}
          AND chunks.client IS ${filter("client")}
          AND chunks.category IS ${filter("category")}
          AND chunks.top_folder IS ${filter("top_folder")}
          AND chunks.platform IS ${filter("platform")}
          AND ((length(CAST(chunks.chunk_uid AS BLOB)) <= ${VECTOR_ID_MAX_BYTES}
                AND chunks.vector_id = chunks.chunk_uid)
            OR (length(CAST(chunks.chunk_uid AS BLOB)) > ${VECTOR_ID_MAX_BYTES}
                AND substr(chunks.vector_id, 1, 2) = 'h:' AND length(chunks.vector_id) = 62)))
     AND NOT EXISTS (
       SELECT 1 FROM vector_outbox AS queued WHERE queued.chunk_uid = chunks.chunk_uid))`;
}

// The one decision that may skip an upsert. It runs immediately BEFORE the
// chunk write, inside the same transaction, and compares the stored row with
// exactly the values that write is about to store: the embedded text, the
// vector id, and every field vectorMetadataFor projects. It also requires that
// nothing is queued for the chunk, because a queued row means Vectorize may not
// hold the stored bytes yet. Any difference, a missing row, or a stale marker
// makes it false, and the statement queues the upsert exactly as before.
function unchangedProjectionSql({ chunkUid, vectorId, docUid, marker, chunkIx, text, source, documentDate, filters }) {
  return `(EXISTS (
       SELECT 1 FROM chunks AS stored
         JOIN documents AS owner ON owner.doc_uid = stored.doc_uid
        WHERE stored.chunk_uid = ${chunkUid}
          AND stored.doc_uid = ${docUid}
          AND stored.chunk_ix = ${chunkIx}
          AND owner.content_hash = ${marker}
          AND owner.deleted_at IS NULL
          AND stored.text = ${text}
          AND stored.source IS ${source}
          AND stored.document_date IS ${documentDate}
          AND stored.vector_id IS ${vectorId}
          AND stored.client IS ${filters.client}
          AND stored.category IS ${filters.category}
          AND stored.top_folder IS ${filters.top_folder}
          AND stored.platform IS ${filters.platform})
     AND NOT EXISTS (
       SELECT 1 FROM vector_outbox AS queued WHERE queued.chunk_uid = ${chunkUid}))`;
}

// Parameters: ?1 chunk_uid, ?2 vector_id, ?3 queued_at, ?4 doc_uid, ?5 marker.
// The remaining parameters belong to the caller's unchanged-projection clause.
// RETURNING is the receipt: see provedNoOutboxWrite.
const reusableProjectionOutboxSql = (unchangedClause) =>
  `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at)
   SELECT ?1,?2,'upsert',?3
   WHERE EXISTS (
     SELECT 1 FROM documents WHERE doc_uid = ?4 AND content_hash = ?5
   )
     AND NOT ${unchangedClause}
   ON CONFLICT(chunk_uid) DO UPDATE SET
     vector_id=excluded.vector_id, op='upsert', queued_at=?3,
     attempts=0, last_error=NULL
   RETURNING chunk_uid`;

// A retained row is UPDATEd by the chunk upsert instead of being re-inserted,
// so chunks_ai never runs for it. Naming `source` in the conflict update fires
// chunks_zone_source_au, which re-derives the row's zone from sources exactly
// as chunks_ai does for an inserted row. The value itself is unchanged.
const REUSED_CHUNK_ZONE_REFRESH = ",\n             source = excluded.source";

// An empty RETURNING set is the only receipt that proves a conditional upsert
// was skipped. Anything else, including a malformed result, is reported as
// queued, so the ingest receipt can overstate pending vector work but never
// hide it. RETURNING, not meta.changes: D1 derives meta.changes from a
// total_changes() delta, and when this statement opens its savepoint FTS5
// flushes the index terms the previous chunk write left pending, so a skipped
// upsert reported a positive count under D1's semantics on this branch (4, for
// a statement that queued nothing). The revision CAS is proved the same way.
const provedNoOutboxWrite = (result) =>
  Array.isArray(result?.results) && result.results.length === 0;

/**
 * Write a chunk to both systems, D1 first, via the outbox.
 *
 * Order matters and is not arbitrary. D1 is the system of record: a chunk that
 * exists in D1 without a vector is findable by keyword and repairable. A vector
 * with no D1 row is an orphan that returns an id pointing at nothing.
 *
 * `reuseProjectedVectors` is set only by an identical-content revision (see
 * the block above). It needs the pending-marker guard and the exact chunk shape
 * store.js builds; without either it is ignored and every chunk is queued.
 */
export async function upsertChunks(env, chunks, {
  expectedContentHash = null,
  reuseProjectedVectors = false,
} = {}) {
  if (!chunks.length) return { written: 0, queued: 0 };
  const now = Date.now();
  const guarded = typeof expectedContentHash === "string" && expectedContentHash.length > 0;
  const reuse = reuseProjectedVectors === true && guarded &&
    projectedChunkShape(chunks[0]?.doc_uid, chunks) !== null;

  const stmts = [];
  const conditionalOutbox = new Set();
  for (const c of chunks) {
    // Computed at write time so a search hit can be resolved back to its chunk
    // even when the id had to be hashed to fit Vectorize's 64-byte ceiling.
    c.vector_id = await vectorIdFor(c.chunk_uid);
    const boundRevisionId = c.bound_document_revision_id ?? null;
    const chunkReceiptHash = boundRevisionId === null
      ? null
      : await sourceOriginalChunkReceiptHash({
          document_revision_id: boundRevisionId,
          chunk_ix: c.chunk_ix,
          title: c.title ?? null,
          text: c.text,
        });
    const chunkStatement = env.DB.prepare(
      guarded
        ? `INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, title, document_date, client, category, top_folder, platform, vector_id,
                               bound_document_revision_id,result_chunk_receipt_hash)
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14
           WHERE EXISTS (
             SELECT 1 FROM documents WHERE doc_uid = ?2 AND content_hash = ?15
           )
           ON CONFLICT(chunk_uid) DO UPDATE SET
             text = excluded.text, title = excluded.title,
             document_date = excluded.document_date,
             client = excluded.client, category = excluded.category,
             top_folder = excluded.top_folder, platform = excluded.platform,
             vector_id = excluded.vector_id,
             bound_document_revision_id = excluded.bound_document_revision_id,
             result_chunk_receipt_hash = excluded.result_chunk_receipt_hash${reuse ? REUSED_CHUNK_ZONE_REFRESH : ""}`
        : `INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, title, document_date, client, category, top_folder, platform, vector_id,
                               bound_document_revision_id,result_chunk_receipt_hash)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
           ON CONFLICT(chunk_uid) DO UPDATE SET
             text = excluded.text, title = excluded.title,
             document_date = excluded.document_date,
             client = excluded.client, category = excluded.category,
             top_folder = excluded.top_folder, platform = excluded.platform,
             vector_id = excluded.vector_id,
             bound_document_revision_id = excluded.bound_document_revision_id,
             result_chunk_receipt_hash = excluded.result_chunk_receipt_hash`
    ).bind(
      c.chunk_uid, c.doc_uid, c.chunk_ix, c.text, c.source, c.title ?? null,
      c.document_date ?? null, c.client ?? null, c.category ?? null,
      c.top_folder ?? null, c.platform ?? null, c.vector_id,
      boundRevisionId, chunkReceiptHash,
      ...(guarded ? [expectedContentHash] : [])
    );

    if (reuse) {
      // The decision reads the stored row, so it must run before the chunk
      // write replaces it. Both statements sit in the same 100-statement slice
      // (pairs never straddle one), so the pair commits or rolls back together.
      // It binds exactly the values the chunk write binds, including
      // `merged.x || null` for the filters, so "unchanged" means unchanged.
      const outboxStatement = env.DB.prepare(reusableProjectionOutboxSql(unchangedProjectionSql({
        chunkUid: "?1", vectorId: "?2", docUid: "?4", marker: "?5", chunkIx: "?6",
        text: "?7", source: "?8", documentDate: "?9",
        filters: { client: "?10", category: "?11", top_folder: "?12", platform: "?13" },
      }))).bind(
        c.chunk_uid, c.vector_id, now, c.doc_uid, expectedContentHash, c.chunk_ix,
        c.text, c.source, c.document_date ?? null,
        c.client ?? null, c.category ?? null, c.top_folder ?? null, c.platform ?? null,
      );
      conditionalOutbox.add(stmts.length);
      stmts.push(outboxStatement);
      stmts.push(chunkStatement);
      continue;
    }
    stmts.push(chunkStatement);

    const outboxStatement = env.DB.prepare(
      guarded
        ? `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at)
           SELECT ?1,?2,'upsert',?3
           WHERE EXISTS (
             SELECT 1 FROM documents WHERE doc_uid = ?4 AND content_hash = ?5
           )
           ON CONFLICT(chunk_uid) DO UPDATE SET
             vector_id=excluded.vector_id, op='upsert', queued_at=?3,
             attempts=0, last_error=NULL`
        : `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at)
           VALUES (?1,?2,'upsert',?3)
           ON CONFLICT(chunk_uid) DO UPDATE SET
             vector_id=excluded.vector_id, op='upsert', queued_at=?3,
             attempts=0, last_error=NULL`
    ).bind(
      c.chunk_uid, c.vector_id, now,
      ...(guarded ? [c.doc_uid, expectedContentHash] : [])
    );
    stmts.push(outboxStatement);
  }
  // A split document can still contain more than 50 chunks. Keep each internal
  // transaction in a conservative 100-statement slice; the pending marker makes
  // an interrupted later slice recoverable on ordinary retry.
  let skipped = 0;
  for (let start = 0; start < stmts.length; start += D1_TRANSACTION_SLICE_STATEMENTS) {
    const results = await env.DB.batch(stmts.slice(start, start + D1_TRANSACTION_SLICE_STATEMENTS));
    if (!reuse) continue;
    for (let offset = 0; offset < D1_TRANSACTION_SLICE_STATEMENTS; offset++) {
      if (conditionalOutbox.has(start + offset) && provedNoOutboxWrite(results?.[offset])) skipped++;
    }
  }
  return { written: chunks.length, queued: chunks.length - skipped };
}

/**
 * A small changed document can stage its complete pending revision in one D1
 * transaction instead of four service-binding round trips. The three fixed
 * statements are the document upsert plus the old-vector queue and chunk
 * delete; every new chunk adds its durable row and outbox row.
 *
 * Larger documents stay on the original resumable path. The 100-statement
 * boundary is our conservative internal transaction slice, distinct from
 * Cloudflare's documented 1,000-query invocation limit. Keeping the fallback
 * means an installer never rejects a valid document merely to gain throughput.
 */
export function canStageDocumentRevision(chunkCount) {
  return Number.isSafeInteger(chunkCount) &&
    chunkCount >= 0 &&
    3 + (chunkCount * 2) <= D1_TRANSACTION_SLICE_STATEMENTS;
}

const hasVerifiedWrite = (result) =>
  Number.isSafeInteger(result?.meta?.changes) && result.meta.changes > 0;

// The delete half of an identical-content revision. It is today's pair (queue a
// Vectorize delete for each stored chunk, then remove the rows) except that rows
// retainedProjectedChunkSql accepts are neither queued nor removed. Both
// statements evaluate the same predicate inside one D1 transaction, so they
// cannot disagree about a row: every removed row has its delete queued first,
// and the delete statement's own queue rows make its non-retained rows fail the
// predicate's "nothing queued" clause when the DELETE runs.
function retainingRevisionDeleteStatements(env, {
  docUid, expectedContentHash, queuedAt, shape, filterSource,
}) {
  return [
    env.DB.prepare(
      `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
       SELECT chunk_uid, COALESCE(vector_id, chunk_uid), 'delete', ?2, 0, NULL
       FROM chunks
       WHERE doc_uid = ?1
         AND EXISTS (
           SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?3
         )
         AND NOT ${retainedProjectedChunkSql({
           marker: "?3", count: "?4", title: "?5", source: "?6", documentDate: "?7", filterSource,
         })}
       ON CONFLICT(chunk_uid) DO UPDATE SET
         vector_id=excluded.vector_id, op='delete', queued_at=excluded.queued_at,
         attempts=0, last_error=NULL`
    ).bind(
      docUid, queuedAt, expectedContentHash,
      shape.chunkCount, shape.title, shape.source, shape.documentDate,
    ),
    env.DB.prepare(
      `DELETE FROM chunks WHERE doc_uid = ?1
       AND EXISTS (
         SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?2
       )
       AND NOT ${retainedProjectedChunkSql({
         marker: "?2", count: "?3", title: "?4", source: "?5", documentDate: "?6", filterSource,
       })}`
    ).bind(
      docUid, expectedContentHash,
      shape.chunkCount, shape.title, shape.source, shape.documentDate,
    ),
  ];
}

/**
 * Atomically stage one document revision under its unique pending marker.
 *
 * The caller deliberately invokes this once per document. Combining multiple
 * documents into one transaction would save more round trips, but one poison
 * row would then roll back unrelated documents and destroy the batch route's
 * per-document failure-isolation contract.
 *
 * `reuseProjectedVectors` is set only by an identical-content revision; see
 * the block above upsertChunks. It keeps the statement count and the single
 * transaction exactly as they are, so the 48-chunk staging bound is unchanged.
 */
export async function prepareDocumentRevisionStatements(env, {
  documentStatement,
  docUid,
  chunks,
  expectedContentHash,
  reuseProjectedVectors = false,
  queuedAt = Date.now(),
}) {
  if (!documentStatement || typeof docUid !== "string" || !docUid ||
      typeof expectedContentHash !== "string" || !expectedContentHash ||
      !Array.isArray(chunks) || !canStageDocumentRevision(chunks.length)) {
    throw new Error("document revision is not eligible for atomic D1 staging");
  }

  const shape = reuseProjectedVectors === true ? projectedChunkShape(docUid, chunks) : null;
  const statements = shape ? [
    documentStatement,
    // The atomic stage copies documents.* into each chunk verbatim.
    ...retainingRevisionDeleteStatements(env, {
      docUid, expectedContentHash, queuedAt, shape, filterSource: "verbatim",
    }),
  ] : [
    documentStatement,
    env.DB.prepare(
      `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
       SELECT chunk_uid, COALESCE(vector_id, chunk_uid), 'delete', ?2, 0, NULL
       FROM chunks
       WHERE doc_uid = ?1
         AND EXISTS (
           SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?3
         )
       ON CONFLICT(chunk_uid) DO UPDATE SET
         vector_id=excluded.vector_id, op='delete', queued_at=excluded.queued_at,
         attempts=0, last_error=NULL`
    ).bind(docUid, queuedAt, expectedContentHash),
    env.DB.prepare(
      `DELETE FROM chunks WHERE doc_uid = ?1
       AND EXISTS (
         SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?2
       )`
    ).bind(docUid, expectedContentHash),
  ];

  const requiredWriteIndexes = [0];
  const conditionalOutboxIndexes = [];
  for (const chunk of chunks) {
    chunk.vector_id = await vectorIdFor(chunk.chunk_uid);
    const boundRevisionId = chunk.bound_document_revision_id ?? null;
    const chunkReceiptHash = boundRevisionId === null
      ? null
      : await sourceOriginalChunkReceiptHash({
          document_revision_id: boundRevisionId,
          chunk_ix: chunk.chunk_ix,
          title: chunk.title ?? null,
          text: chunk.text,
        });
    const chunkStatement = env.DB.prepare(
      `INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, title, document_date, client, category, top_folder, platform, vector_id,
                           bound_document_revision_id,result_chunk_receipt_hash)
       SELECT ?1,?2,?3,?4,?5,?6,?7,
              documents.client, documents.category, documents.top_folder, documents.platform, ?8,?9,?10
       FROM documents
       WHERE documents.doc_uid = ?2 AND documents.content_hash = ?11
       ON CONFLICT(chunk_uid) DO UPDATE SET
         text = excluded.text, title = excluded.title,
         document_date = excluded.document_date,
         client = excluded.client, category = excluded.category,
         top_folder = excluded.top_folder, platform = excluded.platform,
         vector_id = excluded.vector_id,
         bound_document_revision_id = excluded.bound_document_revision_id,
         result_chunk_receipt_hash = excluded.result_chunk_receipt_hash${shape ? REUSED_CHUNK_ZONE_REFRESH : ""}`
    ).bind(
      chunk.chunk_uid, chunk.doc_uid, chunk.chunk_ix, chunk.text, chunk.source,
      chunk.title ?? null, chunk.document_date ?? null, chunk.vector_id,
      boundRevisionId, chunkReceiptHash,
      expectedContentHash
    );

    if (shape) {
      // Decide before the chunk write replaces the stored row. The chunk write
      // copies documents.* into the filter columns, so compare against the same
      // document row. A skipped upsert changes zero rows, which is why it is
      // not a required write: the chunk write right after it, guarded by the
      // same marker inside the same transaction, still proves ownership.
      conditionalOutboxIndexes.push(statements.length);
      statements.push(env.DB.prepare(reusableProjectionOutboxSql(unchangedProjectionSql({
        chunkUid: "?1", vectorId: "?2", docUid: "?4", marker: "?5", chunkIx: "?6",
        text: "?7", source: "?8", documentDate: "?9",
        filters: {
          client: "owner.client", category: "owner.category",
          top_folder: "owner.top_folder", platform: "owner.platform",
        },
      }))).bind(
        chunk.chunk_uid, chunk.vector_id, queuedAt, chunk.doc_uid, expectedContentHash,
        chunk.chunk_ix, chunk.text, chunk.source, chunk.document_date ?? null,
      ));
      requiredWriteIndexes.push(statements.length);
      statements.push(chunkStatement);
      continue;
    }
    requiredWriteIndexes.push(statements.length);
    statements.push(chunkStatement);

    requiredWriteIndexes.push(statements.length);
    statements.push(env.DB.prepare(
      `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at)
       SELECT ?1,?2,'upsert',?3
       WHERE EXISTS (
         SELECT 1 FROM documents WHERE doc_uid = ?4 AND content_hash = ?5
       )
       ON CONFLICT(chunk_uid) DO UPDATE SET
         vector_id=excluded.vector_id, op='upsert', queued_at=?3,
         attempts=0, last_error=NULL`
    ).bind(chunk.chunk_uid, chunk.vector_id, queuedAt, chunk.doc_uid, expectedContentHash));
  }

  return { statements, requiredWriteIndexes, conditionalOutboxIndexes };
}

export async function stageDocumentRevision(env, input) {
  const { statements, requiredWriteIndexes, conditionalOutboxIndexes } = await prepareDocumentRevisionStatements(env, input);
  const chunks = input.chunks;
  // The refresh coordinator commits these inert writes with its cursor fence.
  if (input.prepareOnly === true) return { statements };

  const before = input.before || [];
  const results = (await env.DB.batch([...before,...statements])).slice(before.length);
  if (!Array.isArray(results) || results.length !== statements.length) {
    throw new Error("atomic D1 staging returned an incomplete result set");
  }
  if (requiredWriteIndexes.some((index) => !hasVerifiedWrite(results[index]))) {
    // D1 includes trigger effects in meta.changes, so a successful guarded
    // write may report more than one row. Zero or a malformed count still means
    // ownership was not proven and must never receive a successful receipt.
    throw new Error("atomic D1 staging could not verify revision ownership");
  }

  const skipped = conditionalOutboxIndexes
    .filter((index) => provedNoOutboxWrite(results[index])).length;
  return { written: chunks.length, queued: chunks.length - skipped };
}

/**
 * Queue every current vector for a document and remove its D1 chunks in one D1
 * transaction. A following upsert for a retained chunk uid changes that queue
 * row back to `upsert`; chunks removed by a shorter revision remain `delete`.
 *
 * `retainProjectedChunks` is the incoming chunk list of an identical-content
 * revision (see the block above upsertChunks). Stored rows that are already
 * projected with the same fields are kept for the following upsertChunks call
 * to compare and update in place, so this resumable path never deletes a row
 * whose delete it did not queue. It needs the pending-marker guard.
 */
export async function replaceDocumentChunks(env, docUid, {
  expectedContentHash = null,
  retainProjectedChunks = null,
} = {}) {
  const now = Date.now();
  const guarded = typeof expectedContentHash === "string" && expectedContentHash.length > 0;
  const shape = guarded && retainProjectedChunks ? projectedChunkShape(docUid, retainProjectedChunks) : null;
  if (shape) {
    // The resumable path binds `merged.x || null` into each chunk's filters.
    await env.DB.batch(retainingRevisionDeleteStatements(env, {
      docUid, expectedContentHash, queuedAt: now, shape, filterSource: "merged",
    }));
    return;
  }
  await env.DB.batch([
    env.DB.prepare(
      guarded
        ? `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
           SELECT chunk_uid, COALESCE(vector_id, chunk_uid), 'delete', ?2, 0, NULL
           FROM chunks
           WHERE doc_uid = ?1
             AND EXISTS (
               SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?3
             )
           ON CONFLICT(chunk_uid) DO UPDATE SET
             vector_id=excluded.vector_id, op='delete', queued_at=excluded.queued_at,
             attempts=0, last_error=NULL`
        : `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
           SELECT chunk_uid, COALESCE(vector_id, chunk_uid), 'delete', ?2, 0, NULL
           FROM chunks WHERE doc_uid = ?1
           ON CONFLICT(chunk_uid) DO UPDATE SET
             vector_id=excluded.vector_id, op='delete', queued_at=excluded.queued_at,
             attempts=0, last_error=NULL`
    ).bind(docUid, now, ...(guarded ? [expectedContentHash] : [])),
    env.DB.prepare(
      guarded
        ? `DELETE FROM chunks WHERE doc_uid = ?1
           AND EXISTS (
             SELECT 1 FROM documents WHERE doc_uid = ?1 AND content_hash = ?2
           )`
        : "DELETE FROM chunks WHERE doc_uid = ?1"
    ).bind(docUid, ...(guarded ? [expectedContentHash] : [])),
  ]);
}

/** Keep Vectorize deletion and its D1 CAS cleanup in conservative 100-row slices. */
const DELETE_BATCH = 100;

// The HTTP drain has a 180-second client deadline and both HTTP and cron paths
// are capped at ten 100-row batches. Twenty minutes is deliberately longer
// than one supported invocation while still making an abruptly terminated
// owner self-heal without operator access. This is a safety lease, not a lock
// that can remain held forever.
export const DRAIN_LEASE_TTL_MS = 20 * 60 * 1000;

// Cloudflare counts every statement submitted through D1, including each
// statement inside DB.batch(), toward the documented 1,000-query Worker
// invocation limit. Keep the drain below a stricter internal budget so its
// compare-and-swap lease release always has reserved headroom.
export const DRAIN_D1_QUERY_BUDGET = 900;
const DRAIN_LEASE_ACQUIRE_QUERIES = 1;
const DRAIN_LEASE_RELEASE_QUERIES = 1;
// Fence read plus either exact-cut update, or probe renewal, intent and receipt.
const DRAIN_PROJECTION_VERIFY_QUERIES = 4;
const DRAIN_INITIAL_DEPTH_QUERIES = 1;
const DRAIN_BATCH_SIZE_MAX = 100;
export const DRAIN_IN_FLIGHT_BATCH_WINDOW = 3;
export const VECTOR_RETRY_MAX_ATTEMPTS = 5;
const VECTOR_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

function vectorRetryDelay(attempt) {
  return VECTOR_RETRY_DELAYS_MS[Math.min(Math.max(attempt - 1, 0), VECTOR_RETRY_DELAYS_MS.length - 1)];
}

/**
 * Record one failed attempt per row: bump the attempt count, push the next
 * eligible time out along the backoff ladder, and quarantine the row once it
 * has spent its attempts.
 *
 * This replaced a bare `attempts = attempts + 1` on the outbox row. Counting
 * attempts without also recording WHEN the row may be tried again is what let
 * a single failing row be re-selected as the head of every batch, so the whole
 * queue advanced at that row's failure rate.
 */
async function scheduleVectorFailures(env, rows, {
  failureCode,
  error,
  now = Date.now(),
} = {}) {
  if (!rows.length) return { scheduled: 0, quarantined: 0 };
  const detail = String(error || "vector operation failed").slice(0, 300);
  const statements = [];
  let quarantined = 0;
  for (const row of rows) {
    const receiptWriteIncomplete = failureCode === "receipt_write_incomplete";
    // A provider-accepted mutation whose D1 receipt is incomplete is a
    // bookkeeping failure, not another provider rejection. Keep it immediately
    // retryable and do not climb the provider backoff/quarantine ladder for
    // every member of the accepted slice. The retry table predates this class
    // and requires attempts >= 1, so the first marker uses one without growing
    // on repeated receipt failures.
    const attempt = receiptWriteIncomplete
      ? Math.max(1, Number(row.attempts || 0))
      : Math.max(0, Number(row.attempts || 0)) + 1;
    // A visibility mismatch is a systemic confirmation artifact, never a
    // property of the row: quarantining on it strands healthy rows behind an
    // operator ceremony after any stall lasting a few cycles. The backoff
    // ladder still applies (capped at its last rung), so these rows retry
    // forever instead of dying.
    const quarantineAt = failureCode !== "visibility_mismatch" && !receiptWriteIncomplete &&
      attempt >= VECTOR_RETRY_MAX_ATTEMPTS ? now : null;
    if (quarantineAt !== null) quarantined++;
    const nextAttemptAt = receiptWriteIncomplete
      ? now
      : quarantineAt === null ? now + vectorRetryDelay(attempt) : now;
    statements.push(env.DB.prepare(
      `INSERT INTO vector_outbox_retry_state
         (chunk_uid,generation,attempts,next_attempt_at,last_attempt_at,quarantined_at,failure_code,last_error)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(chunk_uid,generation) DO UPDATE SET
         attempts=excluded.attempts,
         next_attempt_at=excluded.next_attempt_at,
         last_attempt_at=excluded.last_attempt_at,
         quarantined_at=excluded.quarantined_at,
         failure_code=excluded.failure_code,
         last_error=excluded.last_error`
    ).bind(
      row.chunk_uid, row.generation, attempt, nextAttemptAt, now,
      quarantineAt, failureCode, detail,
    ));
    statements.push(env.DB.prepare(
      `UPDATE vector_outbox SET attempts=?, last_error=?
       WHERE chunk_uid=? AND generation=?`
    ).bind(attempt, detail, row.chunk_uid, row.generation));
  }
  await env.DB.batch(statements);
  return { scheduled: rows.length - quarantined, quarantined };
}

// One two-phase slice either submits or confirms. Submission receipts and
// legacy hashed-id remaps are set-based through json_each. Confirmation still
// uses one CAS for an accepted row or three statements for a refused row: one
// receipt-clear CAS plus the retry-state upsert and outbox bookkeeping update.
// The reservation must retain that real per-row worst case. Reserving
// before provider work keeps the lease release inside the invocation budget.
export function drainBatchQueryUpperBound(batchSize = DRAIN_BATCH_SIZE_MAX) {
  const boundedBatchSize = Number.isInteger(batchSize)
    ? Math.min(DRAIN_BATCH_SIZE_MAX, Math.max(1, batchSize))
    : DRAIN_BATCH_SIZE_MAX;
  // One fixed set cleanup removes retry history only for rows whose exact
  // confirmation CAS won. This replaces the old whole retry-table sweep.
  return 13 + (3 * boundedBatchSize);
}

const drainLeaseChanges = (result) => Number(
  result?.meta?.changes ?? result?.changes ?? 0
);

/**
 * Atomically claim the one Vectorize-writer lease for this brain.
 *
 * The opaque owner is returned only to the in-memory caller so release can use
 * compare-and-swap. Busy receipts deliberately contain only aggregate timing;
 * neither an API response nor a log ever needs the owner token.
 */
export async function acquireDrainLease(env, {
  ownerToken = crypto.randomUUID(),
  now = Date.now(),
  ttlMs = DRAIN_LEASE_TTL_MS,
} = {}) {
  if (typeof ownerToken !== "string" || !ownerToken || ownerToken.length > 200) {
    throw new Error("vector drain lease owner is invalid");
  }
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 ||
      ttlMs > DRAIN_LEASE_TTL_MS) {
    throw new Error("vector drain lease timing is invalid");
  }
  const expiresAt = now + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error("vector drain lease expiry is invalid");
  }

  let claimed;
  try {
    claimed = await env.DB.prepare(
      `UPDATE install_state
       SET vector_drain_lease_owner = ?1,
           vector_drain_lease_expires_at = ?2
       WHERE id = 1
         AND schema_version >= 12
         AND (vector_drain_lease_owner IS NULL
              OR vector_drain_lease_expires_at IS NULL
              OR vector_drain_lease_expires_at <= ?3)`
    ).bind(ownerToken, expiresAt, now).run();
  } catch {
    throw new Error("vector drain lease could not be acquired");
  }
  if (drainLeaseChanges(claimed) === 1) {
    return { acquired: true, ownerToken, expiresAt };
  }

  // Do not read or return the current owner's token. The aggregate held/expiry
  // state is enough to distinguish a legitimate busy lease from a missing or
  // malformed install row, which must fail closed rather than start a drain.
  let state;
  try {
    state = await env.DB.prepare(
      `SELECT CASE WHEN vector_drain_lease_owner IS NULL THEN 0 ELSE 1 END AS held,
              CASE WHEN schema_version >= 12 THEN 1 ELSE 0 END AS schema_ready,
              vector_drain_lease_expires_at AS expires_at
       FROM install_state WHERE id = 1`
    ).first();
  } catch {
    throw new Error("vector drain lease state could not be verified");
  }
  if (!state || Number(state.schema_ready) !== 1 || Number(state.held) !== 1) {
    throw new Error("vector drain lease state is unavailable");
  }
  const observedExpiry = Number(state.expires_at);
  const retryAfterMs = Number.isSafeInteger(observedExpiry)
    ? Math.max(1_000, Math.min(DRAIN_LEASE_TTL_MS, observedExpiry - now))
    : DRAIN_LEASE_TTL_MS;
  return {
    acquired: false,
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
  };
}

/** Release only the lease still owned by this invocation. */
export async function releaseDrainLease(env, ownerToken) {
  if (typeof ownerToken !== "string" || !ownerToken) return false;
  let released;
  try {
    released = await env.DB.prepare(
      `UPDATE install_state
       SET vector_drain_lease_owner = NULL,
           vector_drain_lease_expires_at = NULL
       WHERE id = 1 AND vector_drain_lease_owner = ?1`
    ).bind(ownerToken).run();
  } catch {
    throw new Error("vector drain lease could not be released; it will expire automatically");
  }
  return drainLeaseChanges(released) === 1;
}

/** Renew and prove the same lease immediately before a Vectorize mutation. */
export async function renewDrainLease(env, ownerToken, {
  now = Date.now(),
  ttlMs = DRAIN_LEASE_TTL_MS,
} = {}) {
  if (typeof ownerToken !== "string" || !ownerToken || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > DRAIN_LEASE_TTL_MS) {
    throw new Error("vector drain lease renewal input is invalid");
  }
  const expiresAt = now + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) throw new Error("vector drain lease renewal expiry is invalid");
  let renewed;
  try {
    renewed = await env.DB.prepare(
      `UPDATE install_state
          SET vector_drain_lease_expires_at = ?3
        WHERE id = 1 AND schema_version >= 12
          AND vector_drain_lease_owner = ?1
          AND vector_drain_lease_expires_at > ?2`
    ).bind(ownerToken, now, expiresAt).run();
  } catch {
    throw new Error("vector drain lease could not be renewed before provider write");
  }
  if (drainLeaseChanges(renewed) !== 1) {
    throw new Error("vector drain lease ownership or expiry was lost before provider write");
  }
  return { expiresAt };
}

const VECTOR_MUTATION_ID_MAX_CHARS = 200;

function acceptedMutationId(receipt) {
  const id = receipt?.mutationId;
  if (typeof id !== "string" || !id || id.length > VECTOR_MUTATION_ID_MAX_CHARS ||
      /[\u0000-\u001f\u007f]/.test(id)) {
    throw new Error("Vectorize did not return a valid asynchronous mutation receipt");
  }
  return id;
}

export const recordSubmittedMutationChunkRemapSql =
  `UPDATE chunks AS c SET vector_id=json_extract(m.value,'$.v')
     FROM json_each(?1) AS m
     JOIN chunks AS target
       ON target.chunk_uid=json_extract(m.value,'$.u')
     JOIN vector_outbox AS o
       ON o.chunk_uid=json_extract(m.value,'$.u')
      AND o.generation=json_extract(m.value,'$.g')
      AND o.op='upsert'
    WHERE c.id=target.id
      AND (target.vector_id IS NULL OR target.vector_id<>json_extract(m.value,'$.v'))`;

export const recordSubmittedMutationOutboxReceiptSql =
  `UPDATE vector_outbox AS o
      SET submitted_mutation_id=?2,submitted_at=?3,last_error=NULL
    WHERE o.rowid IN (
      SELECT target.rowid
        FROM json_each(?1) AS m
        CROSS JOIN vector_outbox AS target
          ON target.chunk_uid=json_extract(m.value,'$.u')
       WHERE target.generation=json_extract(m.value,'$.g')
         AND target.op=json_extract(m.value,'$.o')
         AND target.submitted_mutation_id IS NULL
         AND (target.op='upsert' OR
              COALESCE(target.vector_id,target.chunk_uid)=json_extract(m.value,'$.v'))
         AND (target.op='delete' OR EXISTS (
           SELECT 1 FROM chunks c
            WHERE c.chunk_uid=target.chunk_uid
              AND c.vector_id=json_extract(m.value,'$.v')
         ))
    )`;

/** Store the provider receipt before any affected outbox row can be confirmed. */
async function recordSubmittedMutation(env, rows, op, receipt, submittedAt = Date.now()) {
  const mutationId = acceptedMutationId(receipt);
  if (!Number.isSafeInteger(submittedAt) || submittedAt < 0) {
    throw new Error("the vector mutation submission time is invalid");
  }
  const fence = await env.DB.prepare(
    `UPDATE install_state
        SET vector_projection_mutation_id = ?1,
            vector_projection_submitted_at = ?2
      WHERE id = 1 AND schema_version >= 12`
  ).bind(mutationId, submittedAt).run();
  if (drainLeaseChanges(fence) !== 1) {
    throw new Error("the vector mutation receipt could not be recorded durably");
  }

  if (!rows.length) return { mutationId, submitted: 0 };
  if (!["upsert", "delete"].includes(op)) {
    throw new Error("the vector mutation operation is invalid");
  }
  const mapping = rows.map((row) => ({
    u: row.chunk_uid,
    v: row.vector_id || row.chunk_uid,
    g: row.generation,
    o: op,
  }));
  if (new Set(mapping.map((row) => row.u)).size !== mapping.length) {
    throw new Error("the vector mutation row identities are not unique");
  }
  const mappingJson = JSON.stringify(mapping);
  if (new TextEncoder().encode(mappingJson).length > 1_800_000) {
    throw new Error("the vector mutation identity receipt is too large");
  }

  const statements = [];
  if (op === "upsert") {
    // Persist the actual provider id before the accepted row receipt. The
    // inequality guard avoids firing chunks_au for an already-correct id.
    statements.push(env.DB.prepare(recordSubmittedMutationChunkRemapSql).bind(mappingJson));
  }
  statements.push(env.DB.prepare(recordSubmittedMutationOutboxReceiptSql)
    .bind(mappingJson, mutationId, submittedAt));
  const changes = await env.DB.batch(statements);
  if (!Array.isArray(changes) || changes.length !== statements.length) {
    throw new Error("the vector mutation row receipts were ambiguous");
  }

  // chunks_au makes D1's meta.changes unsuitable as proof of the mapping.
  // Read back the complete set, including each generation and provider id.
  const rowReceipt = await env.DB.prepare(
    `SELECT count(*) AS n
       FROM json_each(?1) m JOIN vector_outbox o
         ON o.chunk_uid=json_extract(m.value,'$.u')
        AND o.generation=json_extract(m.value,'$.g')
      WHERE o.op=?4 AND o.submitted_mutation_id=?2 AND o.submitted_at=?3
        AND (o.op='upsert' OR
             COALESCE(o.vector_id,o.chunk_uid)=json_extract(m.value,'$.v'))
        AND (o.op='delete' OR EXISTS (
          SELECT 1 FROM chunks c
           WHERE c.chunk_uid=o.chunk_uid
             AND c.vector_id=json_extract(m.value,'$.v')
        ))`
  ).bind(mappingJson, mutationId, submittedAt, op).first();
  const submitted = Number(rowReceipt?.n);
  if (!Number.isSafeInteger(submitted) || submitted !== rows.length) {
    throw new Error("the vector mutation row receipts were ambiguous");
  }
  return { mutationId, submitted };
}

async function projectionFenceState(env) {
  const state = await env.DB.prepare(
    `SELECT vector_projection_mutation_id AS mutation_id,
            vector_projection_submitted_at AS submitted_at
       FROM install_state WHERE id = 1 AND schema_version >= 12`
  ).first();
  if (!state) throw new Error("vector visibility receipt state is unavailable");
  if (state.mutation_id === null || state.mutation_id === undefined || state.mutation_id === "") {
    return { mutationId: null, submittedAt: null };
  }
  const mutationId = String(state.mutation_id);
  if (isUnconfirmedVectorProbe({ mutationId })) throw new Error("the vector ordering probe submission is unconfirmed; keep writes paused for supervised recovery");
  const submittedAt = Number(state.submitted_at);
  if (!mutationId || mutationId.length > VECTOR_MUTATION_ID_MAX_CHARS ||
      /[\u0000-\u001f\u007f]/.test(mutationId) || !Number.isSafeInteger(submittedAt) || submittedAt < 0) {
    throw new Error("vector visibility receipt state is invalid");
  }
  return { mutationId, submittedAt };
}

const VECTOR_FENCE_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * True when the index has processed at least up to the recorded fence.
 *
 * The watermark id is opaque, so a differing id alone is ambiguous: not yet
 * ours, or already past ours. Requiring exact equality turned that ambiguity
 * into a permanent stall the moment any mutation this fence did not record
 * processed after ours - a crash between the provider accepting a changeset
 * and the fence write landing, or any out-of-band mutation. The watermark can
 * then never equal the recorded id again, so every drain cycle waits forever
 * while ingest keeps queueing behind it. The brain stays up, answers
 * questions, and reports healthy the entire time.
 *
 * The mutation log is totally ordered and FIFO-applied, which is the
 * precondition for a single high-water mark to mean anything at all, so a
 * processed mutation dated a full skew margin after our recorded submission
 * proves ours is behind it. Row-level truth still comes from the getByIds
 * proofs in confirmSubmittedVectors: a delete is only ever confirmed by
 * absence, so an open fence confirms nothing by itself.
 *
 * Returns true (covered), false (not yet), or null when the provider response
 * carries no usable watermark shape - each caller keeps its own contract
 * error for that case.
 */
function fenceWatermarkCovers(fence, info) {
  if (isUnconfirmedVectorProbe(fence)) return false;
  const processed = info?.processedUpToMutation;
  // A brand-new index legitimately reports no processed watermark while its
  // first accepted changeset is still pending. That is "not yet", not a
  // malformed response. Other shapes still fail closed.
  if (processed === null || processed === undefined || processed === "") return false;
  if (typeof processed !== "string" && typeof processed !== "number") return null;
  if (String(processed) === fence.mutationId) return true;
  const processedAt = Date.parse(String(info?.processedUpToDatetime ?? ""));
  return Number.isFinite(processedAt) &&
    Number.isSafeInteger(fence.submittedAt) &&
    processedAt >= fence.submittedAt + VECTOR_FENCE_CLOCK_SKEW_MS;
}

async function projectionFenceProcessed(env, fence, lease) {
  if (!fence?.mutationId) return true;
  const description = await env.VECTORIZE.describe();
  const covered = fenceWatermarkCovers(fence, description);
  if (covered === null) {
    throw new Error("Vectorize did not expose its processed mutation watermark");
  }
  if (!covered && lease) {
    await probeStalledVectorFence(env, { fence, description, lease, renewLease: renewDrainLease });
    // Probe acceptance is not confirmation. A later invocation observes its
    // processed receipt before any normal write or outbox acknowledgement.
  }
  return covered;
}

const OUTBOX_DISPLAY_LIMIT = 10_001;

const BOUNDED_OUTBOX_SUMMARY_SQL = `
  WITH bounded AS MATERIALIZED (
    SELECT op, queued_at, submitted_mutation_id
      FROM vector_outbox
     WHERE queued_at >= -9223372036854775808
     ORDER BY queued_at
     LIMIT ${OUTBOX_DISPLAY_LIMIT}
  )
  SELECT count(*) AS n,
         (SELECT queued_at FROM vector_outbox
           WHERE queued_at >= -9223372036854775808 ORDER BY queued_at LIMIT 1) AS oldest,
         sum(CASE WHEN op = 'upsert' THEN 1 ELSE 0 END) AS upserts,
         sum(CASE WHEN op = 'delete' THEN 1 ELSE 0 END) AS deletes,
         sum(CASE WHEN submitted_mutation_id IS NOT NULL THEN 1 ELSE 0 END) AS submitted
    FROM bounded`;

const OUTBOX_EXISTS_SQL = `
  SELECT EXISTS(
    SELECT 1 FROM vector_outbox
     WHERE queued_at >= -9223372036854775808 LIMIT 1
  ) AS has_rows`;

const PROPORTIONAL_OUTBOX_COUNT_SQL = `
  /* proportional-projection-backlog */
  SELECT count(*) AS n
    FROM (
      SELECT 1 FROM vector_outbox
       WHERE queued_at >= -9223372036854775808
       LIMIT ?1
    )`;

// corpus_stats is exact for live documents. Soft-deleted documents deliberately
// retain their chunks. Drive the exceptional add-back from the source-sized
// statistics table so idx_documents_live can seek (source, deleted_at) for each
// source instead of scanning every document to find the deleted minority.
const EXACT_PROJECTED_CHUNKS_SQL = `
  COALESCE((SELECT SUM(chunks) FROM corpus_stats), 0) +
  COALESCE((
    SELECT count(*)
      FROM corpus_stats s
      CROSS JOIN documents d INDEXED BY idx_documents_live
        ON d.source = s.source AND d.deleted_at IS NOT NULL
      JOIN chunks c INDEXED BY idx_chunks_doc ON c.doc_uid = d.doc_uid
  ), 0)`;

const boundedOutboxReceipt = (row) => {
  const pending = Number(row?.n || 0);
  if (!Number.isSafeInteger(pending) || pending < 0 || pending > OUTBOX_DISPLAY_LIMIT) {
    throw new Error("the bounded vector backlog receipt is invalid");
  }
  const upserts = Number(row?.upserts || 0);
  const deletes = Number(row?.deletes || 0);
  const submitted = Number(row?.submitted || 0);
  const oldest = row?.oldest === null || row?.oldest === undefined
    ? null
    : Number(row.oldest);
  if (![upserts, deletes, submitted].every((value) =>
    Number.isSafeInteger(value) && value >= 0 && value <= pending) ||
      upserts + deletes !== pending) {
    throw new Error("the bounded vector backlog components are invalid");
  }
  if (pending > 0 && (!Number.isSafeInteger(oldest) || oldest < 0)) {
    throw new Error("the bounded vector backlog age receipt is invalid");
  }
  const capped = pending === OUTBOX_DISPLAY_LIMIT;
  return {
    pending,
    pending_is_capped: capped,
    pending_display: capped ? "10,000+" : String(pending),
    upserts,
    deletes,
    submitted,
    component_counts_exact: !capped,
    oldest_queued_at: oldest,
  };
};

async function outboxHasRows(env) {
  const row = await env.DB.prepare(OUTBOX_EXISTS_SQL).first();
  const hasRows = Number(row?.has_rows);
  if (hasRows !== 0 && hasRows !== 1) {
    throw new Error("the vector backlog existence receipt is invalid");
  }
  return hasRows === 1;
}

/** Mark the full projection verified only across one exact, empty-queue cut. */
async function markProjectionVerifiedIfExact(env, lease, {
  expectedVectorCount = null,
} = {}) {
  const description = await env.VECTORIZE.describe();
  const vectorCount = Number(
    description?.vectorCount ?? description?.vectorsCount ?? description?.count,
  );
  if (!Number.isSafeInteger(vectorCount) || vectorCount < 0) return false;
  const expected = expectedVectorCount === null ? null : Number(expectedVectorCount);
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) return false;
  if (expected !== null && vectorCount !== expected) return false;
  const fence = await projectionFenceState(env);
  const processed = fence.mutationId === null
    ? true
    : fenceWatermarkCovers(fence, description) === true;
  if (!processed) {
    if (lease) {
      await probeStalledVectorFence(env, { fence, description, lease, renewLease: renewDrainLease });
    }
    // Even an empty outbox must wait for its durable global ordering fence.
    // Probe acceptance never certifies the provider's current projection.
    return false;
  }
  const result = await env.DB.prepare(
    `UPDATE install_state
        SET vector_projection_status = 'verified',
            vector_projection_bootstrap_base_count = ?2
      WHERE id = 1 AND schema_version >= 12
        AND vector_projection_status = 'pending'
        AND (vector_projection_bootstrap_high_water IS NULL OR
             vector_projection_bootstrap_cursor = vector_projection_bootstrap_high_water)
        AND COALESCE(vector_projection_mutation_id, '') = ?1
        AND NOT EXISTS (
          SELECT 1 FROM vector_outbox
           WHERE queued_at >= -9223372036854775808 LIMIT 1
        )
        AND ?2 = CASE WHEN ?3 = 1 THEN ?4
          ELSE ${EXACT_PROJECTED_CHUNKS_SQL} END`
  ).bind(
    fence.mutationId || "",
    vectorCount,
    expected !== null ? 1 : 0,
    expected ?? 0,
  ).run();
  return drainLeaseChanges(result) === 1;
}

/**
 * Confirm provider-visible effects for one previously accepted changeset.
 *
 * The processed watermark is an ordering fence for deletes and for generations
 * replaced while an older mutation was in flight. getByIds then proves the
 * exact upsert generation, rather than accepting an old vector with the same id.
 */
const VECTOR_GET_BY_IDS_LIMIT = 20;

async function confirmSubmittedVectors(env, rows, lease) {
  if (!rows.length) return { confirmed: 0, confirmedDeletes: 0, confirmedUpserts: 0, retrying: 0, waiting: 0 };
  const fence = await projectionFenceState(env);
  if (!await projectionFenceProcessed(env, fence, lease)) {
    return { confirmed: 0, confirmedDeletes: 0, confirmedUpserts: 0, retrying: 0, waiting: rows.length };
  }

  // A legacy/bootstrap outbox row may still carry the long chunk_uid even
  // though this Worker deterministically hashed it for Vectorize. Do not trust
  // that stale upsert field for visibility or CAS. Deletes must keep using the
  // exact historical stored id because their chunk row may already be gone.
  rows = await Promise.all(rows.map(async (row) => ({
    ...row,
    provider_vector_id: row.op === "upsert"
      ? await vectorIdFor(row.chunk_uid)
      : row.vector_id || row.chunk_uid,
  })));
  const ids = [...new Set(rows.map((row) => row.provider_vector_id))];
  const visible = [];
  for (let start = 0; start < ids.length; start += VECTOR_GET_BY_IDS_LIMIT) {
    let page;
    try {
      page = await env.VECTORIZE.getByIds(ids.slice(start, start + VECTOR_GET_BY_IDS_LIMIT));
    } catch (error) {
      throw new Error(`the vector index could not verify accepted changes: ${String(error?.message || error).slice(0, 240)}`);
    }
    if (!Array.isArray(page)) {
      // Do not acknowledge an earlier page until every requested id has an
      // unambiguous readback receipt.
      throw new Error("the vector index returned an invalid visibility receipt");
    }
    visible.push(...page);
  }
  const byId = new Map(visible.map((vector) => [vector?.id, vector]));
  let confirmed = [];
  let retrying = [];
  for (const row of rows) {
    const vectorId = row.provider_vector_id;
    const vector = byId.get(vectorId);
    const exactGeneration = String(vector?.metadata?.outbox_generation ?? "") === String(row.generation);
    if ((row.op === "delete" && !vector) || (row.op === "upsert" && exactGeneration)) {
      confirmed.push(row);
    } else {
      retrying.push(row);
    }
  }

  if (confirmed.length) {
    const changes = await env.DB.batch(confirmed.map((row) => row.op === "delete"
      ? env.DB.prepare(
        `DELETE FROM vector_outbox
          WHERE chunk_uid = ?1 AND op = 'delete'
            AND COALESCE(vector_id, chunk_uid) = ?2 AND generation = ?3
            AND submitted_mutation_id = ?4`
      ).bind(row.chunk_uid, row.provider_vector_id, row.generation, row.submitted_mutation_id)
      : env.DB.prepare(
        `DELETE FROM vector_outbox
          WHERE chunk_uid = ?1 AND op = 'upsert' AND generation = ?2
            AND submitted_mutation_id = ?3`
      ).bind(row.chunk_uid, row.generation, row.submitted_mutation_id)));
    if (!Array.isArray(changes) || changes.length !== confirmed.length) {
      throw new Error("the vector confirmation receipts were ambiguous");
    }
    confirmed = confirmed.filter((_, index) => drainLeaseChanges(changes[index]) === 1);
    if (confirmed.length) {
      const confirmedIds = JSON.stringify(confirmed.map((row) => row.chunk_uid));
      await env.DB.prepare(
        `DELETE FROM vector_outbox_retry_state AS stale
          WHERE stale.chunk_uid IN (SELECT value FROM json_each(?1))
            AND NOT EXISTS (
              SELECT 1 FROM vector_outbox current
               WHERE current.chunk_uid=stale.chunk_uid
                 AND current.generation=stale.generation
            )`
      ).bind(confirmedIds).run();
    }
  }
  if (retrying.length) {
    const detail = "accepted Vectorize mutation was processed but the exact vector state was not query-visible; retrying";
    // Clear the submitted receipt first, then record the failure against only
    // the rows whose compare-and-swap actually won. chunk_uid is the outbox
    // primary key, so (chunk_uid, generation, submitted_mutation_id) already
    // identifies the row exactly and the op/vector_id branches added nothing.
    const changes = await env.DB.batch(retrying.map((row) => env.DB.prepare(
      `UPDATE vector_outbox
          SET submitted_mutation_id = NULL, submitted_at = NULL
        WHERE chunk_uid = ? AND generation = ? AND submitted_mutation_id = ?`
    ).bind(row.chunk_uid, row.generation, row.submitted_mutation_id)));
    if (!Array.isArray(changes) || changes.length !== retrying.length) {
      throw new Error("the vector retry receipts were ambiguous");
    }
    retrying = retrying.filter((_, index) => drainLeaseChanges(changes[index]) === 1);
    await scheduleVectorFailures(env, retrying, {
      failureCode: "visibility_mismatch",
      error: detail,
      now: lease.now(),
    });
  }
  return {
    confirmed: confirmed.length,
    confirmedDeletes: confirmed.filter((row) => row.op === "delete").length,
    confirmedUpserts: confirmed.filter((row) => row.op === "upsert").length,
    retrying: retrying.length,
    waiting: 0,
  };
}

async function submitQueuedDeletes(env, rows, lease) {
  if (!rows.length) return { mutationId: null, submitted: 0 };
  let providerAccepted = false;
  try {
    await renewDrainLease(env, lease.ownerToken, { now: lease.now() });
    const receipt = await env.VECTORIZE.deleteByIds(rows.map((row) => row.vector_id || row.chunk_uid));
    providerAccepted = true;
    return await recordSubmittedMutation(env, rows, "delete", receipt);
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    await scheduleVectorFailures(env, rows, {
      failureCode: providerAccepted ? "receipt_write_incomplete" : "delete_provider_failure",
      error: detail,
      now: lease.now(),
    }).catch(() => {});
    const wrapped = new Error(providerAccepted
      ? `the vector index accepted this delete batch but its D1 receipt was incomplete: ${detail}`
      : `the vector index could not durably accept this delete batch: ${detail}`);
    wrapped.code = providerAccepted ? "receipt_write_incomplete" : "delete_provider_failure";
    wrapped.vectorDeleteFailed = !providerAccepted;
    wrapped.vectorReceiptWriteIncomplete = providerAccepted;
    throw wrapped;
  }
}

/**
 * Drain the outbox into Vectorize.
 *
 * Separate from the write on purpose. Vectorize acknowledges a write before the
 * index reflects it (seconds for a small upsert, minutes for a large batch), so
 * pretending the write completed inline would make read-after-write look
 * broken. Draining separately makes the lag a visible queue instead.
 */
// Retry classes that may ride in a full batch. visibility_mismatch means the
// mutation was accepted but its effect was not yet query-visible: a systemic
// condition, never a property of the row - the fence stall that creates these
// rows en masse would otherwise serialize the whole queue to one row per
// cycle behind them. embedding_failure is already isolated per-row inside the
// embed loop below. Every other class (provider batch rejections, and legacy
// rows carrying no recorded class) keeps the exclusive head slice, which is
// how one poison row proves itself alone.
const VECTOR_BATCH_SAFE_RETRY_CODES = new Set([
  "visibility_mismatch",
  "embedding_failure",
  "receipt_write_incomplete",
]);
const headRetryNeedsIsolation = (row) =>
  Number(row?.attempts || 0) > 0 &&
  !VECTOR_BATCH_SAFE_RETRY_CODES.has(String(row?.failure_code || ""));

async function drainOutboxBatch(env, {
  embed,
  embedBatch,
  batchSize = 100,
  embedGroup = 50,
  lease,
  inFlightMutationIds = new Set(),
  skipUpserts = false,
  deletePriority = null,
} = {}) {
  const remainingReceipt = async (known = 0) => {
    const hasRemaining = await outboxHasRows(env);
    return {
      has_remaining: hasRemaining,
      remaining: hasRemaining ? Math.max(1, Number(known || 0)) : 0,
      remaining_is_lower_bound: hasRemaining,
    };
  };
  const confirmAcceptedRows = async (rows) => {
    const confirmed = await confirmSubmittedVectors(env, rows, lease);
    return {
      drained: confirmed.confirmed,
      deleted: confirmed.confirmedDeletes,
      upserted: confirmed.confirmedUpserts,
      submitted: 0,
      waiting: confirmed.waiting,
      failed: confirmed.retrying,
      ...await remainingReceipt(confirmed.waiting + confirmed.retrying),
      errors: confirmed.retrying ? ["accepted vector state was not visible and was re-queued"] : [],
      observed_mutation_ids: [...new Set(rows.map((row) => row.submitted_mutation_id))],
    };
  };
  // First finish the second phase of accepted asynchronous mutations. A newer
  // enqueue clears its submitted receipt through the generation trigger, so a
  // stale confirmation can never acknowledge the newer operation.
  // Check the receipt index in the same snapshot. With no accepted rows,
  // LIMIT 0 avoids walking every pending row in queued_at order. Otherwise
  // preserve the original confirmation order and batch bound.
  const { results: submittedRows } = await env.DB.prepare(
    `SELECT o.chunk_uid, COALESCE(o.vector_id, c.vector_id, o.chunk_uid) AS vector_id,
            o.op, o.queued_at, o.generation, o.submitted_mutation_id, o.submitted_at,
            COALESCE(s.attempts, o.attempts, 0) AS attempts
       FROM vector_outbox o LEFT JOIN chunks c ON c.chunk_uid = o.chunk_uid
       LEFT JOIN vector_outbox_retry_state s
         ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
      WHERE o.submitted_mutation_id IS NOT NULL
        AND o.queued_at >= -9223372036854775808
      ORDER BY o.queued_at
      LIMIT CASE WHEN EXISTS (
        SELECT 1 FROM vector_outbox WHERE submitted_mutation_id IS NOT NULL
      ) THEN ?1 ELSE 0 END`
  ).bind(batchSize).all();
  const submittedByThisInvocation = submittedRows?.length && submittedRows.every((row) =>
    inFlightMutationIds.has(row.submitted_mutation_id));
  if (submittedRows?.length &&
      (!submittedByThisInvocation || inFlightMutationIds.size >= DRAIN_IN_FLIGHT_BATCH_WINDOW)) {
    return confirmAcceptedRows(submittedRows);
  }

  // An accepted mutation can lose its per-row marker if a newer ingest replaces
  // every affected generation. The global fence must still process before any
  // newer provider write is accepted, or the older result could land last.
  const fence = await projectionFenceState(env);
  const fenceWasSubmittedHere = fence.mutationId && inFlightMutationIds.has(fence.mutationId);
  if (!fenceWasSubmittedHere && !await projectionFenceProcessed(env, fence, lease)) {
    return {
      drained: 0, deleted: 0, upserted: 0, submitted: 0,
      waiting: 1, failed: 0, errors: [],
      ...await remainingReceipt(1),
    };
  }

  // Delete first. Without an operation-leading index, proving that an all-upsert
  // queue has no delete is one full ordered walk. Pay that cost at most once per
  // invocation and reuse the negative answer for every later batch. A concurrent
  // external enqueue is deliberately left for the next leased tick. Only a
  // delete enqueued by this invocation may invalidate this cache; no current
  // drain path enqueues one.
  let deletePending = [];
  if (!deletePriority?.checked || deletePriority.hasEligibleDeletes) {
    const { results: deleteCandidates } = await env.DB.prepare(
      `/* drain-delete-priority */
       SELECT o.chunk_uid, COALESCE(o.vector_id, o.chunk_uid) AS vector_id,
              o.queued_at, o.generation, COALESCE(s.attempts,o.attempts,0) AS attempts,
              s.failure_code
         FROM vector_outbox o
         LEFT JOIN vector_outbox_retry_state s
           ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
        WHERE o.op = 'delete' AND o.queued_at >= -9223372036854775808
          AND o.submitted_mutation_id IS NULL
          AND s.quarantined_at IS NULL
          AND COALESCE(s.next_attempt_at,0) <= ?1
        ORDER BY o.queued_at LIMIT ?2`
    ).bind(lease.now(), batchSize + 1).all();
    deletePending = (deleteCandidates || []).slice(0, batchSize);
    if (deletePriority) {
      deletePriority.checked = true;
      deletePriority.hasEligibleDeletes = (deleteCandidates || []).length > batchSize;
    }
  }
  if (deletePending?.length) {
    const selected = headRetryNeedsIsolation(deletePending[0])
      ? deletePending.slice(0, 1)
      : deletePending;
    const submission = await submitQueuedDeletes(env, selected, lease);
    const submitted = submission.submitted;
    return {
      drained: 0, deleted: 0, upserted: 0, submitted, waiting: submitted,
      failed: 0, errors: [],
      ...await remainingReceipt(submitted),
      submission_mutation_id: submission.mutationId,
    };
  }

  // A residue-only re-projection owns every queued upsert row; the paused drain
  // only clears what that walk cannot page (deletes, and rows already submitted).
  if (skipUpserts) {
    if (submittedRows?.length) return confirmAcceptedRows(submittedRows);
    return {
      drained: 0, deleted: 0, upserted: 0, submitted: 0, waiting: 0,
      failed: 0, errors: [],
      ...await remainingReceipt(0),
    };
  }
  const { results: pending } = await env.DB.prepare(
    `SELECT o.chunk_uid, o.queued_at, o.generation,
            COALESCE(s.attempts,o.attempts,0) AS attempts,
            s.failure_code,
            c.text, c.source, c.doc_uid, c.document_date,
            c.client, c.category, c.top_folder, c.platform
     FROM vector_outbox o JOIN chunks c ON c.chunk_uid = o.chunk_uid
     LEFT JOIN vector_outbox_retry_state s
       ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
     WHERE o.op = 'upsert' AND o.queued_at >= -9223372036854775808
       AND o.submitted_mutation_id IS NULL
       AND s.quarantined_at IS NULL
       AND COALESCE(s.next_attempt_at,0) <= ?1
     ORDER BY o.queued_at LIMIT ?2`
  )
    .bind(lease.now(), batchSize)
    .all();

  if (!pending?.length) {
    if (submittedRows?.length) return confirmAcceptedRows(submittedRows);
    return {
      drained: 0, deleted: 0, upserted: 0, submitted: 0, waiting: 0,
      failed: 0, errors: [],
      ...await remainingReceipt(0),
    };
  }

  // Bisection: once the head row is retrying for a reason the provider owns,
  // it takes the slice alone. Sending it back inside a full batch would make
  // its next rejection reject its healthy neighbours too, which is how one bad
  // row stalls a whole queue instead of proving itself.
  const selectedPending = headRetryNeedsIsolation(pending[0])
    ? pending.slice(0, 1)
    : pending;
  const vectors = [];
  const idToChunk = new Map();
  // Capture every selected token before embedding starts. A poison row can
  // fail before it becomes a vector, but its failure receipt still needs the
  // exact generation CAS. Building this map only after a successful embed
  // would silently leave those rows at attempts=0 forever.
  const chunkGeneration = new Map(
    selectedPending.map((row) => [row.chunk_uid, row.generation])
  );
  const poisoned = [];
  // A provider hold applies to the invocation. Nothing has been submitted
  // yet. Leave every generation queued without charging it a failed attempt.
  const throttled = async () => ({
    drained:0, deleted:0, upserted:0, submitted:0, waiting:0, failed:0,
    errors:[], provider_hold:true, ...await remainingReceipt(selectedPending.length),
  });

  // Embed in groups when the caller can. One round trip per group instead of one
  // per chunk is the difference between 1,200 chunks/hour and a number that
  // finishes while the client is still on the call.
  //
  // A failed group falls back to embedding its members one at a time. That keeps
  // the poison-isolation guarantee exactly as it was: a single bad chunk
  // quarantines itself rather than taking the other 49 down with it.
  const embedded = new Array(selectedPending.length).fill(undefined);
  if (embedBatch) {
    for (let i = 0; i < selectedPending.length; i += embedGroup) {
      const group = selectedPending.slice(i, i + embedGroup);
      try {
        const out = await embedBatch(group.map((r) => r.text));
        if (!Array.isArray(out) || out.length !== group.length) {
          throw new Error(`embedBatch returned ${out?.length ?? 0} vectors for ${group.length} texts`);
        }
        out.forEach((v, k) => { embedded[i + k] = v; });
      } catch (error) {
        if (embeddingThrottled(error)) return throttled();
        for (let k = 0; k < group.length; k++) {
          try {
            embedded[i + k] = await embed(group[k].text);
          } catch (e) {
            if (embeddingThrottled(e)) return throttled();
            poisoned.push({ chunk_uid: group[k].chunk_uid, error: String(e.message || e).slice(0, 200) });
          }
        }
      }
    }
  }

  for (let idx = 0; idx < selectedPending.length; idx++) {
    const row = selectedPending[idx];
    let values = embedded[idx];
    if (values === undefined) {
      if (embedBatch && poisoned.some((p) => p.chunk_uid === row.chunk_uid)) continue;
      try {
        values = await embed(row.text);
      } catch (e) {
        if (embeddingThrottled(e)) return throttled();
        // One unembeddable chunk must not strand every chunk behind it. Record the
        // failure against that row and carry on; the queue keeps draining.
        poisoned.push({ chunk_uid: row.chunk_uid, error: String(e.message || e).slice(0, 200) });
        continue;
      }
    }
    const vid = await vectorIdFor(row.chunk_uid);
    idToChunk.set(vid, row.chunk_uid);
    vectors.push({
      id: vid,
      values,
      metadata: await vectorMetadataFor(row),
    });
  }

  let submitted = 0;
  let submissionMutationId = null;
  if (vectors.length) {
    let providerAccepted = false;
    try {
      await renewDrainLease(env, lease.ownerToken, { now: lease.now() });
      const receipt = await env.VECTORIZE.upsert(vectors);
      providerAccepted = true;
      const submittedRows = vectors.map((vector) => ({
        chunk_uid: idToChunk.get(vector.id),
        generation: chunkGeneration.get(idToChunk.get(vector.id)),
        vector_id: vector.id,
      }));
      const submission = await recordSubmittedMutation(env, submittedRows, "upsert", receipt);
      submitted = submission.submitted;
      submissionMutationId = submission.mutationId;
    } catch (e) {
      // Acceptance and its D1 receipt are one phase. If either fails, leave the
      // row queued so a later idempotent upsert creates a newer ordering fence.
      const err = String(e.message || e).slice(0, 300);
      await scheduleVectorFailures(env, vectors.map((vector) => ({
        chunk_uid: idToChunk.get(vector.id),
        generation: chunkGeneration.get(idToChunk.get(vector.id)),
        attempts: selectedPending.find((row) => row.chunk_uid === idToChunk.get(vector.id))?.attempts || 0,
      })), {
        failureCode: providerAccepted ? "receipt_write_incomplete" : "upsert_provider_failure",
        error: err,
        now: lease.now(),
      }).catch(() => {});
      const e2 = new Error(providerAccepted
        ? `the vector index accepted this batch but its D1 receipt was incomplete: ${err}`
        : `the vector index could not durably accept this batch: ${err}`);
      e2.code = providerAccepted ? "receipt_write_incomplete" : "upsert_provider_failure";
      e2.vectorUpsertFailed = !providerAccepted;
      e2.vectorReceiptWriteIncomplete = providerAccepted;
      throw e2;
    }
  }

  // A poisoned row never entered the accepted mutation and stays fresh in the
  // queue. Accepted rows also stay queued, now in submitted state, until a later
  // invocation observes the exact generation through getByIds().
  if (poisoned.length) {
    await Promise.all(poisoned.map((poison) => scheduleVectorFailures(env, [{
      chunk_uid: poison.chunk_uid,
      generation: chunkGeneration.get(poison.chunk_uid),
      attempts: selectedPending.find((row) => row.chunk_uid === poison.chunk_uid)?.attempts || 0,
    }], {
      failureCode: "embedding_failure",
      error: poison.error,
      now: lease.now(),
    })));
  }

  return {
    drained: 0,
    deleted: 0,
    upserted: 0,
    submitted,
    waiting: submitted,
    deferred: poisoned.length,
    failed: poisoned.length,
    ...await remainingReceipt(submitted + poisoned.length),
    errors: poisoned.slice(0, 3).map((p) => p.error),
    submission_mutation_id: submissionMutationId,
  };
}

async function drainOutboxWithLease(env, options, lease) {
  await requireVectorRetryStateTable(env);
  const rawMaxBatches = Number(options.maxBatches ?? 1);
  const maxBatches = Number.isInteger(rawMaxBatches)
    ? Math.min(10, Math.max(1, rawMaxBatches))
    : 1;
  const rawBatchSize = Number(options.batchSize ?? DRAIN_BATCH_SIZE_MAX);
  const batchSize = Number.isInteger(rawBatchSize)
    ? Math.min(DRAIN_BATCH_SIZE_MAX, Math.max(1, rawBatchSize))
    : DRAIN_BATCH_SIZE_MAX;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const maxInvocationMs = Number.isSafeInteger(options.maxInvocationMs)
    ? Math.min(DRAIN_LEASE_TTL_MS - 60_000, Math.max(1_000, options.maxInvocationMs))
    : 10 * 60 * 1_000;
  const startedAt = lease.startedAt;

  const initialHasRemaining = await outboxHasRows(env);
  let result = {
    drained: 0, deleted: 0, upserted: 0, submitted: 0, waiting: 0, failed: 0,
    remaining: initialHasRemaining ? 1 : 0,
    remaining_is_lower_bound: initialHasRemaining,
    has_remaining: initialHasRemaining,
    errors: [], busy: false,
  };
  let reservedQueries = DRAIN_LEASE_ACQUIRE_QUERIES + DRAIN_LEASE_RELEASE_QUERIES +
    DRAIN_PROJECTION_VERIFY_QUERIES + DRAIN_INITIAL_DEPTH_QUERIES;
  const batchQueryUpperBound = drainBatchQueryUpperBound(batchSize);
  const rawQueryBudget = Number(options.d1QueryBudget ?? DRAIN_D1_QUERY_BUDGET);
  const queryBudget = Number.isInteger(rawQueryBudget)
    ? Math.min(DRAIN_D1_QUERY_BUDGET, Math.max(0, rawQueryBudget))
    : DRAIN_D1_QUERY_BUDGET;
  const inFlightMutations = new Map();
  const deletePriority = { checked: false, hasEligibleDeletes: false };
  for (let batch = 0; batch < maxBatches; batch++) {
    if (now() - startedAt >= maxInvocationMs) break;
    // Never begin provider work unless every possible D1 receipt/remap for
    // that batch fits alongside the already-reserved lease release. This
    // prevents a Vectorize write from landing only to hit D1's invocation
    // query limit before its durable acknowledgement can be recorded.
    if (reservedQueries + batchQueryUpperBound > queryBudget) break;
    reservedQueries += batchQueryUpperBound;
    const part = await drainOutboxBatch(env, {
      ...options,
      batchSize,
      inFlightMutationIds: new Set(inFlightMutations.keys()),
      lease: { ownerToken: lease.ownerToken, now },
      deletePriority,
    });
    result.drained += Number(part.drained || 0);
    result.deleted += Number(part.deleted || 0);
    result.upserted += Number(part.upserted || 0);
    result.submitted += Number(part.submitted || 0);
    if (part.submission_mutation_id && part.submitted > 0) {
      inFlightMutations.set(part.submission_mutation_id, Number(part.submitted));
    }
    if (part.observed_mutation_ids?.length) {
      if (part.waiting > 0 && part.observed_mutation_ids.length === 1 &&
          inFlightMutations.has(part.observed_mutation_ids[0])) {
        inFlightMutations.set(part.observed_mutation_ids[0], Number(part.waiting));
      } else if (part.waiting === 0) {
        for (const mutationId of part.observed_mutation_ids) inFlightMutations.delete(mutationId);
      }
    }
    const trackedWaiting = [...inFlightMutations.values()]
      .reduce((total, count) => total + count, 0);
    result.waiting = trackedWaiting || Number(part.waiting || 0);
    result.failed += Number(part.failed || 0);
    result.remaining = Number(part.remaining || 0);
    result.remaining_is_lower_bound = part.remaining_is_lower_bound === true;
    result.has_remaining = part.has_remaining === true;
    result.errors.push(...(part.errors || []).slice(0, Math.max(0, 3 - result.errors.length)));
    if (!result.has_remaining && options.disableBootstrapAdvance !== true) {
      const bootstrap = await bootstrapVectorProjectionPage(env, { now: now() });
      result.remaining = bootstrap.pending;
      result.has_remaining = bootstrap.pending > 0;
      result.remaining_is_lower_bound = bootstrap.pending > 0;
      if (bootstrap.pending > 0) {
        result.waiting = 0;
        continue;
      }
    }
    // One immediate confirmation check is useful when a small changeset has
    // already become visible. Once that check reports waiting, stop rather
    // than spinning inside one Worker invocation. A later manual/cron call
    // confirms it without another embedding bill.
    if (!result.has_remaining) break;
    if (part.waiting && !part.submitted) break;
    if (part.provider_hold) { result.provider_hold=true; break; }
    // Moving a bad row out of the eligible set is progress only after its
    // exact-generation retry receipt is durable. The normal caps still apply.
    if (!part.drained && !part.submitted && !part.deferred) break;
  }

  if (!result.has_remaining) {
    result.projection_verified = await markProjectionVerifiedIfExact(env, lease);
  }
  return result;
}

/**
 * Drain one bounded invocation under an exclusive D1-backed Vectorize lease.
 *
 * HTTP and cron entrypoints may request up to ten batches, but maxBatches is a
 * latency preference only: the internal query budget can stop the invocation
 * sooner. The lease spans every batch actually attempted, so another cron or
 * manual request can neither read nor write Vectorize until this owner releases
 * it. If the owner disappears, the migration's timestamp makes the lease
 * reclaimable without deleting or acknowledging any outbox row.
 */
export async function drainOutbox(env, options = {}) {
  // Upgrade cutovers deploy this exact code in a paused mode before changing
  // the lease schema. Return before even acquiring D1 state so the paused
  // Worker is a provable zero-writer compatibility bridge for old installs.
  if (env?.VECTOR_ROLLBACK_FENCE === "1" || (env?.VECTOR_DRAIN_MODE === "paused-for-upgrade" &&
      options.allowPausedBootstrap !== true)) {
    return {
      drained: 0, deleted: 0, upserted: 0, submitted: 0, waiting: 0, failed: 0,
      remaining: 0, errors: [], busy: false, paused: true,
    };
  }
  const now = typeof options.now === "function" ? options.now : Date.now;
  const startedAt = now();
  const lease = await acquireDrainLease(env, { now: startedAt });
  if (!lease.acquired) {
    let hasRemaining;
    try {
      hasRemaining = await outboxHasRows(env);
    } catch {
      throw new Error("vector drain is busy and its remaining backlog could not be verified");
    }
    return {
      drained: 0,
      deleted: 0,
      upserted: 0,
      submitted: 0,
      waiting: 0,
      failed: 0,
      remaining: hasRemaining ? 1 : 0,
      remaining_is_lower_bound: hasRemaining,
      has_remaining: hasRemaining,
      errors: [],
      busy: true,
      retry_after_seconds: lease.retryAfterSeconds,
    };
  }

  let result;
  let operationError = null;
  try {
    result = await drainOutboxWithLease(env, options, {
      ownerToken: lease.ownerToken,
      now,
      startedAt,
    });
  } catch (error) {
    operationError = error;
  }

  let released = false;
  let releaseError = null;
  try {
    released = await releaseDrainLease(env, lease.ownerToken);
    if (!released) {
      releaseError = new Error("vector drain lease ownership was lost before release");
    }
  } catch (error) {
    releaseError = error;
  }

  if (operationError) {
    if (releaseError && operationError && typeof operationError === "object") {
      operationError.leaseReleaseFailed = true;
    }
    throw operationError;
  }
  if (releaseError) throw releaseError;
  return result;
}

/** How far the vector index is behind the text. Surfaced by health and report. */
/**
 * Re-queue every chunk for embedding, rebuilding Vectorize from D1.
 *
 * D1 holds the chunk TEXT, so the vector store is fully reconstructible without
 * the original source files. That matters more than it sounds:
 *
 *  - `brain rollback` restores D1 and cannot rewind Vectorize, so the two
 *    stores silently desynchronise. This is the resync.
 *  - Vectorize has no backup, no export and no point-in-time restore. D1 is the
 *    only copy of the text, and this is what turns that into a recovery path.
 *  - A metadata index added after ingest does not apply to vectors already
 *    written. Verified 2026-08-18: re-upserting the SAME vector id after the
 *    index exists DOES make it filterable, so this repairs that too, without
 *    the client needing the original folder in the state it was in.
 *
 * Deliberately reuses the outbox rather than writing vectors directly, so the
 * drain's batching, poison quarantine and vector_id write-back all apply
 * unchanged. INSERT OR IGNORE keeps it safe to run twice.
 */
/** Chunks past this are near the embedding model's 512-token ceiling and risk silent truncation. */
const CHUNK_CHAR_WARN = 1800;
const q1 = async (env, sql, ...bind) => {
  const st = env.DB.prepare(sql);
  return await (bind.length ? st.bind(...bind) : st).first();
};
const qAll = async (env, sql, ...bind) => {
  const st = env.DB.prepare(sql);
  const r = await (bind.length ? st.bind(...bind) : st).all();
  return r?.results || [];
};

/**
 * Post-install diagnostic: what is missing, what is stored wrong, what is stored
 * wastefully.
 *
 * This exists because every failure this product has actually had was SILENT.
 * The vector queue stalled while every health probe passed. A metadata index was
 * absent while search kept answering. Scanned PDFs indexed as empty documents.
 * Each time the brain reported itself well and was quietly wrong, and the
 * client's conclusion was "the retrieval is mediocre" rather than "something
 * broke".
 *
 * The most important check here is chunks-in-D1 versus vectors-in-Vectorize.
 * Nothing compared those two numbers before, and that comparison alone would
 * have caught the field stall on day one.
 *
 * Every finding carries an action. A diagnostic that reports a number without
 * saying what to do about it has only relocated the problem.
 */
/**
 * Never prescribe an action the state that produced the message forbids.
 *
 * A paused brain refuses reindex, drain, and forget with 503, and the pause only
 * lifts when the update completes. Advising one from inside that state is a closed
 * loop: the operator reads a remedy, runs it, is refused, and has learned
 * nothing. Four separate messages did this, and one client followed them across
 * four update attempts over 97 hours.
 *
 * The rule is simple. If the brain is paused, say so and name what can actually
 * be done from here.
 */
export function remedyForState(env, remedy, { pausedRemedy = null } = {}) {
  if (env?.VECTOR_DRAIN_MODE !== "paused-for-upgrade") return remedy;
  const recovery = typeof pausedRemedy === "string" && pausedRemedy
    ? pausedRemedy
    : "Run `brain update <manifest>` to resume the durable paused work.";
  return "This brain is paused for an upgrade, so corpus mutations including ingest, source registration, " +
    "zone assignment, reindex, drain, and forget all return 503 until it finishes. " +
    `${recovery} The update ` +
    "is the only supported projection writer while this barrier holds. If the update " +
    "reports this same finding again without progress, keep the brain paused and report " +
    "that update failure for reviewed repair. Do not clear the pause or run reindex, drain, or forget by hand.";
}

export async function diagnose(env, {
  sampleLimit = 10,
  duplicateChunkScanLimit = 100_000,
  chunkPageSize = DEFAULT_DIAGNOSE_CHUNK_PAGE_SIZE,
  chunkPageBudget = DEFAULT_DIAGNOSE_CHUNK_PAGE_BUDGET,
  statementBudget = DEFAULT_DIAGNOSE_STATEMENT_BUDGET,
} = {}) {
  const findings = [];
  const unavailableChecks = [];
  const skippedChecks = new Set();
  const incompleteReasons = new Set();
  let statements = 0;
  let budgetExhausted = false;
  let reportComplete = true;

  if (!Number.isSafeInteger(statementBudget) || statementBudget < 2) {
    throw new Error("diagnose statementBudget must be a whole number of at least 2");
  }

  class DiagnoseStatementBudgetError extends Error {
    constructor() {
      super("the diagnostic statement budget was exhausted");
      this.name = "DiagnoseStatementBudgetError";
    }
  }

  // One statement is always held back for the closing mutation marker. Without
  // that read, a report that used its whole budget could not tell whether the
  // corpus changed while the earlier pages were being counted.
  const query = async (method, sql, bind, { closingMarker = false } = {}) => {
    const ceiling = closingMarker ? statementBudget : statementBudget - 1;
    if (statements >= ceiling) throw new DiagnoseStatementBudgetError();
    statements++;
    const prepared = env.DB.prepare(sql);
    const bound = bind.length ? prepared.bind(...bind) : prepared;
    if (method === "first") return await bound.first();
    const result = await bound.all();
    return result?.results || [];
  };
  const one = (sql, ...bind) => query("first", sql, bind);
  const all = (sql, ...bind) => query("all", sql, bind);
  const closingMarker = (sql, ...bind) => query("first", sql, bind, { closingMarker: true });
  const add = (f) => findings.push(f);
  const chunkDependentIds = new Set([
    "store_agreement", "zone_projection", "chunk_document_source_mismatch",
    "orphan_chunks", "blank_chunks", "chunk_outliers", "oversized_chunks",
    "duplicate_chunks",
  ]);
  const addChunkDependent = (f) => findings.push({ ...f, chunkScanDependent: true });
  const markIncomplete = (reason) => {
    reportComplete = false;
    incompleteReasons.add(reason);
  };
  const safe = async (id, fn) => {
    if (budgetExhausted) {
      skippedChecks.add(id);
      unavailableChecks.push(id);
      return null;
    }
    try { return await fn(); } catch (e) {
      const exhausted = e instanceof DiagnoseStatementBudgetError;
      if (exhausted) budgetExhausted = true;
      markIncomplete(exhausted ? "statement_budget_exhausted" : `check_failed:${id}`);
      // The opening marker is internal machinery for the eight public chunk
      // checks below. Those logical checks are named unavailable together if
      // the scan cannot be bracketed; do not leak a twentieth pseudo-check.
      if (id !== "chunk_scan_marker") unavailableChecks.push(id);
      add({ id, area: "meta", severity: "warn", title: `check "${id}" could not run`,
        observable: false, incomplete: true,
        detail: String(e.message || e).slice(0, 200),
        action: "This result proves no repair cause. Retry after the database recovers. If it persists, have a technician inspect this exact failed check before changing the corpus or schema." });
      return null;
    }
  };

  const openingRow = await safe("chunk_scan_marker", () => one(DIAGNOSE_MUTATION_MARKER_SQL));
  let mutationStart = null;
  let highWaterId = null;
  if (openingRow) {
    try {
      mutationStart = mutationMarker(openingRow);
      highWaterId = Number(openingRow.high_water_id);
      if (!Number.isSafeInteger(highWaterId) || highWaterId < 0) {
        throw new Error("diagnose returned an invalid chunk high-water id");
      }
    } catch (error) {
      markIncomplete("invalid_opening_marker");
      add({ id: "chunk_scan_marker", area: "meta", severity: "warn",
        observable: false, incomplete: true,
        title: "the opening corpus marker could not be read",
        detail: String(error.message || error).slice(0, 200),
        action: "Run `brain upgrade`, then rerun this diagnostic." });
    }
  }

  const totalRow = await safe("totals", () => readWithCustomApiVisibility(env, (withCurrentPointer) => one(
    `SELECT (SELECT count(*) FROM documents WHERE deleted_at IS NULL${customApiVisibilitySql("documents", withCurrentPointer)}) AS documents,
            (SELECT count(*) FROM sources) AS sources`,
  ), { probe: false }));
  const totalValue = (value, name) => {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0) {
      throw new Error(`diagnose returned an invalid ${name} total`);
    }
    return number;
  };
  let documents = null;
  let sources = null;
  if (totalRow) {
    try {
      documents = totalValue(totalRow.documents, "document");
      sources = totalValue(totalRow.sources, "source");
    } catch (error) {
      markIncomplete("invalid_totals");
      unavailableChecks.push("totals");
      add({ id: "totals", area: "meta", severity: "warn", observable: false, incomplete: true,
        title: "the document totals could not be verified",
        detail: String(error.message || error).slice(0, 200),
        action: "Run `brain upgrade`, then rerun this diagnostic." });
    }
  }

  let chunkScan = {
    complete: false,
    pageSize: chunkPageSize,
    pages: 0,
    highWaterId,
    coveredThroughId: 0,
    reason: "opening_marker_unavailable",
    counts: null,
  };
  if (mutationStart && highWaterId !== null) {
    chunkScan = await scanChunkPages(one, {
      highWaterId,
      pageSize: chunkPageSize,
      pageBudget: chunkPageBudget,
      chunkCharWarn: CHUNK_CHAR_WARN,
      canReadPage: () => statements < statementBudget - 1,
    });
  }
  if (!chunkScan.complete) {
    if (chunkScan.reason === "statement_budget_exhausted") budgetExhausted = true;
    markIncomplete(chunkScan.reason);
    add({ id: "chunk_scan", area: "meta", severity: "warn", observable: false, incomplete: true,
      title: "the bounded chunk audit did not finish",
      detail: `It covered chunk ids through ${chunkScan.coveredThroughId ?? 0} of the fixed high-water ${chunkScan.highWaterId ?? "unknown"}. Reason: ${chunkScan.reason}. Partial counts were not treated as complete.`,
      action: "Wait for active loading to finish, then rerun `brain diagnose <manifest>`. If this repeats, update the installer before relying on a clean result." });
  }

  const totals = {
    documents,
    chunks: chunkScan.complete ? chunkScan.counts.total : null,
    sources,
  };

  /* ---------------- COVERAGE: what did not make it in ---------------- */

  await safe("empty_documents", async () => {
    const n = Number((await one(
      `SELECT count(*) n FROM documents d LEFT JOIN chunks c ON c.doc_uid = d.doc_uid
       WHERE d.deleted_at IS NULL AND c.chunk_uid IS NULL AND NOT ${readableCopy("d")}`))?.n || 0);
    if (!n) return;
    const rows = await all(
      `SELECT d.doc_uid, d.title, d.uri FROM documents d
       LEFT JOIN chunks c ON c.doc_uid = d.doc_uid
       WHERE d.deleted_at IS NULL AND c.chunk_uid IS NULL AND NOT ${readableCopy("d")} LIMIT ?1`, sampleLimit);
    add({ id: "empty_documents", area: "coverage", severity: "crit", count: n,
      title: `${n} document(s) were indexed but hold no text`,
      detail: "The brain believes it has these and can never answer from them. Almost always a scanned PDF with no text layer, or a format that extracted nothing.",
      samples: rows.map((r) => r.title || r.uri || r.doc_uid),
      action: remedyForState(env, "If OCR is off, turn it on (safety.ocr.enabled) and re-ingest; these are the documents it exists for. If it is already on, these were refused for a stated reason, so read the ingest report and remove them rather than leaving the document count overstating what the brain knows.") });
  });

  // How much of this corpus was read by a machine off a picture. An owner
  // reading an answer deserves to know the shape of the evidence underneath it,
  // and this is the only place that number is visible in aggregate.
  await safe("ocr_coverage", async () => {
    const row = await one(
      // Aliased ocr_full, not full: FULL is a reserved word in SQLite (FULL
      // OUTER JOIN) and the bare alias is a syntax error.
      `SELECT SUM(CASE WHEN text_source = 'ocr' THEN 1 ELSE 0 END) ocr_full,
              SUM(CASE WHEN text_source = 'ocr_partial' THEN 1 ELSE 0 END) ocr_partial
         FROM documents WHERE deleted_at IS NULL`);
    const full = Number(row?.ocr_full || 0);
    const partial = Number(row?.ocr_partial || 0);
    if (!full && !partial) return;
    add({ id: "ocr_coverage", area: "coverage", severity: "info", count: full + partial,
      title: `${full + partial} document(s) were read by OCR rather than from a text layer`,
      detail: partial
        ? `${partial} of them had pages that could not be read; those pages are marked inline in the text rather than dropped. Answers resting on any of these are marked and score lower.`
        : "Answers resting on these are marked as OCR-sourced and score lower, because a machine read them off a picture.",
      action: "Nothing to fix. Spot-check a few figures against the original paper if the ledger will rely on them." });
  });

  await safe("undated", async () => {
    const n = Number((await one("SELECT count(*) n FROM documents WHERE deleted_at IS NULL AND document_date IS NULL"))?.n || 0);
    if (!n) return;
    const pct = totals.documents ? Math.round((n / totals.documents) * 100) : 0;
    add({ id: "undated", area: "coverage", severity: pct >= 34 ? "warn" : "info", count: n,
      title: `${n} document(s) (${pct}%) carry no date`,
      detail: "Recency cannot be judged for these, so any question about what is most recent silently rests only on the dated remainder.",
      action: pct >= 34
        ? "Worth fixing: over a third of the corpus is invisible to any recency judgement."
        : "Usually fine. The gap engine already says so when it matters." });
  });

  await safe("unregistered_sources", async () => {
    const rows = await all(
      `SELECT d.source, count(*) n FROM documents d
       LEFT JOIN sources s ON s.name = d.source
       WHERE d.deleted_at IS NULL AND s.name IS NULL GROUP BY d.source`);
    for (const r of rows) add({ id: "unregistered_source", area: "coverage", severity: "warn", count: Number(r.n),
      title: `${r.n} document(s) sit under an unregistered source "${r.source}"`,
      detail: "They exist in the brain but no source owns them, so `brain forget` cannot remove them and freshness reporting cannot see them.",
      action: remedyForState(env, `Register it: brain sources <manifest> --add ${r.source}`) });
  });

  await safe("empty_sources", async () => {
    const rows = await all(
      `SELECT s.name FROM sources s
       LEFT JOIN documents d ON d.source = s.name AND d.deleted_at IS NULL
       GROUP BY s.name HAVING count(d.doc_uid) = 0`);
    for (const r of rows) add({ id: "empty_source", area: "coverage", severity: "warn",
      title: `source "${r.name}" is registered but holds nothing`,
      detail: "Either it was never loaded, or a load failed and left no trace.",
      action: remedyForState(env, "Run its ingest, or remove the registration so it stops implying coverage that does not exist.") });
  });

  await safe("zone_assignment", async () => {
    const row = await one(
      `SELECT count(*) AS sources,
              sum(CASE WHEN zone IS NULL OR trim(zone) = '' THEN 1 ELSE 0 END) AS unzoned,
              sum(CASE WHEN zone IS NOT NULL AND trim(zone) != '' THEN 1 ELSE 0 END) AS zoned
         FROM sources`);
    const sources = Number(row?.sources || 0);
    const unzoned = Number(row?.unzoned || 0);
    const zoned = Number(row?.zoned || 0);
    // An owner-only brain does not need zones. Once one source is assigned,
    // however, a partial assignment is an access-readiness gap rather than an
    // implicit decision that the remaining sources belong to the owner only.
    if (!zoned) return;
    if (unzoned) {
      add({ id: "zone_assignment", area: "coverage", severity: "warn", count: unzoned,
        title: `${unzoned} of ${sources} source(s) have no zone assignment`,
        detail: "Unzoned sources remain owner-only and are excluded from every named zone grant. A partially zoned corpus can therefore look complete to the owner while a scoped person cannot search most of it.",
        action: remedyForState(env, "Run `brain sources <manifest>` to review the registered sources, then assign each intended source with `brain zone <manifest> --source NAME --zone ZONE`.") });
      return;
    }
    add({ id: "zone_assignment", area: "coverage", severity: "ok", count: sources,
      title: `all ${sources} registered source(s) have a zone assignment`,
      detail: "Every registered source participates in the coarse grant boundary.", action: null });
  });

  await safe("zone_projection", async () => {
    const row = await one(
      `SELECT
         (SELECT count(*)
            FROM documents d JOIN sources s ON s.name = d.source
           WHERE d.deleted_at IS NULL AND d.zone IS NOT s.zone) AS documents,
         (SELECT count(*) FROM sources
           WHERE zone IS NOT NULL AND trim(zone) != '') AS zoned_sources`);
    if (!Number(row?.zoned_sources || 0)) return;
    if (!chunkScan.complete) {
      skippedChecks.add("zone_projection");
      return;
    }
    const documents = Number(row?.documents || 0);
    const chunks = chunkScan.counts.zoneMismatch;
    if (!documents && !chunks) return;
    addChunkDependent({ id: "zone_projection", area: "integrity", severity: "warn", count: documents + chunks,
      title: `zone projection is behind for ${documents} document(s) and ${chunks} chunk(s)`,
      detail: "Access still follows the registered source's zone, so this drift does not widen a scoped grant. The denormalized document and chunk fields are not ready to become authorization inputs until the legacy rows are repaired.",
      action: remedyForState(env, "Keep retrieval source-authoritative. Rerun `brain zone <manifest> --source NAME --zone ZONE` for each assigned source; every pass repairs at most 1,000 documents and 1,000 chunks. Repeat until the command reports no pending rows, then rerun `brain diagnose <manifest>`.") });
  });

  if (chunkScan.complete && chunkScan.counts.sourceMismatch) {
    const count = chunkScan.counts.sourceMismatch;
    addChunkDependent({ id: "chunk_document_source_mismatch", area: "integrity", severity: "warn", count,
      title: `${count} chunk(s) disagree with their owning document's source`,
      detail: "Authorization follows the document source, so this drift does not widen access. Source filters and provenance can still be misleading until the chunk projection is repaired.",
      action: remedyForState(env, "Reingest the affected registered source. If the mismatch remains, run `brain update <manifest>` before relying on source-filtered results.") });
  } else if (!chunkScan.complete) {
    skippedChecks.add("chunk_document_source_mismatch");
  }

  /* ---------------- INTEGRITY: is it stored correctly ---------------- */

  await safe("store_agreement", async () => {
    if (!chunkScan.complete) {
      skippedChecks.add("store_agreement");
      return;
    }
    const queue = await one(
      `SELECT sum(CASE WHEN op = 'upsert' THEN 1 ELSE 0 END) upserts,
              sum(CASE WHEN op = 'delete' THEN 1 ELSE 0 END) deletes,
              (SELECT vector_projection_status FROM install_state WHERE id = 1) projection_status
       FROM vector_outbox`);
    const pendingUpserts = totalValue(queue?.upserts ?? 0, "pending vector upsert");
    const pendingDeletes = totalValue(queue?.deletes ?? 0, "pending vector delete");
    const projectionStatus = String(queue?.projection_status || "");

    // Provider acceptance and provider visibility are separate states. While
    // an outbox row or an unverified projection remains, Vectorize can change
    // between describe() and this D1 read without any corpus row changing. A
    // count comparison in that interval can falsely call accepted work an
    // orphan or a missing vector. The backlog and projection receipts already
    // name that unsettled state; compare stores only at a verified empty cut.
    if (pendingUpserts || pendingDeletes || projectionStatus !== "verified") {
      addChunkDependent({ id: "store_agreement", area: "integrity", severity: "warn",
        observable: false,
        title: "the two stores cannot be compared while vector work is unsettled",
        detail: `D1 holds ${totals.chunks} chunk(s), with ${pendingUpserts} upsert(s) and ${pendingDeletes} delete(s) still queued. The projection state is ${projectionStatus || "unavailable"}. A Vectorize count during this interval is not an exact snapshot of either side.`,
        action: remedyForState(env, "Let the current vector work finish, then rerun `brain diagnose <manifest>`.") });
      return;
    }

    let vectors = null;
    try {
      const d = await env.VECTORIZE.describe();
      const v = Number(d?.vectorCount ?? d?.vectorsCount ?? d?.count);
      if (Number.isSafeInteger(v) && v >= 0) vectors = v;
    } catch { /* older binding without describe() */ }
    const expected = totals.chunks;

    if (vectors === null) {
      markIncomplete("vector_count_unavailable");
      skippedChecks.add("store_agreement");
      unavailableChecks.push("store_agreement");
      addChunkDependent({ id: "store_agreement", area: "integrity", severity: "warn",
        observable: false, incomplete: true,
        title: "the vector count could not be read from Vectorize",
        detail: `D1 holds ${totals.chunks} chunk(s) at a verified empty-queue cut. The vector store could not be asked how many it holds, so the two cannot be compared.`,
        action: "Rerun this check. If it repeats, update the installer before relying on a clean result." });
      return;
    }
    const drift = Math.abs(vectors - expected);
    if (drift === 0) {
      addChunkDependent({ id: "store_agreement", area: "integrity", severity: "ok",
        title: `both stores agree: ${vectors} vector(s) for ${expected} embedded chunk(s)`,
        detail: "The text store and the vector store hold the same corpus.", action: null });
      return;
    }
    const missing = vectors < expected;
    addChunkDependent({ id: "store_agreement", area: "integrity", severity: "crit", count: drift,
      title: `the two stores disagree by ${drift} vector(s)`,
      detail: `D1 says ${totals.chunks} chunk(s) at a verified empty-queue cut, and Vectorize holds ${vectors}. ` + (missing
        ? "Vectors are MISSING: those chunks still answer keyword queries and are invisible to meaning-based search, which reads as poor retrieval rather than as a fault."
        : "There are MORE vectors than chunks: deleted documents likely left theirs behind, and they still compete for retrieval slots."),
      action: remedyForState(env, missing
        ? "Run `brain reindex <manifest> --yes`. It rebuilds the index from D1 and needs no source files."
        : "Reindex cannot enumerate unknown provider-only IDs. Use a reviewed recovery to recreate and rebind this brain's Vectorize index with all metadata indexes, then run `brain reindex <manifest> --yes` and verify exact readiness.") });
  });

  await safe("backlog", async () => {
    const row = await one(
      `SELECT count(*) n, min(queued_at) oldest, max(queued_at) newest,
              sum(CASE WHEN op = 'upsert' THEN 1 ELSE 0 END) upserts,
              sum(CASE WHEN op = 'delete' THEN 1 ELSE 0 END) deletes
       FROM vector_outbox`);
    const n = Number(row?.n || 0);
    if (!n) return;
    const now = Date.now();
    const mins = row?.oldest ? Math.floor((now - Number(row.oldest)) / 60000) : null;

    // Lease release clears its expiry, so a missing lease is not history.
    // The projection fence retains the last accepted mutation timestamp even
    // after release. Report that durable evidence separately from a currently
    // held lease; neither proves exact provider visibility or future progress.
    const state = await one(
      `SELECT CASE WHEN vector_drain_lease_owner IS NULL THEN 0 ELSE 1 END AS held,
              vector_drain_lease_expires_at AS expires,
              vector_projection_submitted_at AS submitted_at
         FROM install_state WHERE id = 1`);
    const active = Number(state?.held) === 1 && Number(state?.expires) > now;
    const submittedAt = state?.submitted_at === null || state?.submitted_at === undefined
      ? null : Number(state.submitted_at);
    const submissionAge = Number.isSafeInteger(submittedAt) && submittedAt >= 0 && submittedAt <= now
      ? Math.floor((now - submittedAt) / 60000) : null;
    const recentSubmission = submissionAge !== null && submissionAge <= 30;
    const arriving = row?.newest ? (now - Number(row.newest)) <= 15 * 60 * 1000 : false;
    const needsAttention = mins !== null && mins > 30 && !active && !recentSubmission;
    const evidence = submissionAge === null
      ? "no vector submission timestamp is available"
      : `last vector submission ${submissionAge} min ago`;
    const activity = active
      ? "An active drain request holds the writer lease"
      : recentSubmission
        ? "Recent vector work was submitted and the writer lease has been released"
        : "No active drain lease was observed in this check";

    add({ id: "backlog", area: "integrity", severity: needsAttention ? "crit" : "warn", count: n,
      title: `${n} vector operation(s) are waiting (${Number(row?.upserts || 0)} upsert, ${Number(row?.deletes || 0)} delete)${mins !== null ? `, oldest ${mins} min ago` : ""}`,
      detail: `${activity}; ${evidence}. ` +
        (arriving ? "Documents are still arriving. " : "") +
        "Pending upserts remain keyword-only and pending deletes may leave stale candidates. " +
        (needsAttention
          ? "The age of this backlog needs attention; this snapshot alone cannot prove the scheduled drain has stopped."
          : "The queue and exact vector visibility still need to converge."),
      // Active or arriving means the scheduled background drain is already the
      // one doing this work; a manual `brain drain` would only compete with it
      // for the same lease (measured 31/min looped vs. 61/min sustained idle),
      // so that branch must not offer it as an alternative to waiting.
      action: remedyForState(env, active || arriving
        ? "Let the active work finish, then check again. It clears on its own in the background, and running `brain drain` by hand does not speed it up."
        : "Run `brain drain <manifest>` and check the next receipt. If the backlog stops progressing, check this Worker's scheduled trigger.") });
  });

  await safe("quarantined", async () => {
    const n = Number((await one(
      `SELECT count(*) n FROM vector_outbox o
       JOIN vector_outbox_retry_state s ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
       WHERE s.quarantined_at IS NOT NULL`))?.n || 0);
    if (!n) return;
    const rows = await all(
      `SELECT o.chunk_uid, s.attempts, s.last_error FROM vector_outbox o
       JOIN vector_outbox_retry_state s ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
       WHERE s.quarantined_at IS NOT NULL ORDER BY s.attempts DESC LIMIT ?1`, sampleLimit);
    add({ id: "quarantined", area: "integrity", severity: "crit", count: n,
      title: `${n} vector operation(s) failed and were set aside`,
      detail: "Upsert failures stay invisible to meaning search; delete failures leave stale vectors consuming candidates. Both remain queued for repair.",
      samples: rows.map((r) => `${r.chunk_uid}: ${String(r.last_error || "").slice(0, 90)}`),
      action: remedyForState(env,
        "Read the errors above. Once the cause is fixed, use the operator vector-retry preview and confirmation to release the affected generations, then run `brain drain <manifest>`.",
        { pausedRemedy: "Read the errors above. Once the cause is fixed, use the operator vector-retry preview and confirmation to release the affected generations, then run `brain update <manifest>` to resume the paused bootstrap." }) });
  });

  await safe("vector_retries", async () => {
    // Attempts record history, not quarantine. Only the current generation's
    // retry state can say whether a row is held or waiting on its backoff.
    const row = await one(
      `SELECT count(*) n,
              sum(CASE WHEN s.next_attempt_at>?1 THEN 1 ELSE 0 END) delayed
         FROM vector_outbox o LEFT JOIN vector_outbox_retry_state s
           ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
        WHERE COALESCE(s.attempts,o.attempts,0)>0 AND s.quarantined_at IS NULL`, Date.now());
    const n = Number(row?.n || 0);
    if (!n) return;
    const delayed = Number(row?.delayed || 0);
    add({ id: "vector_retries", area: "integrity", severity: "info", count: n,
      title: `${n} vector operation(s) are awaiting another attempt`,
      detail: `${delayed} are waiting for their recorded retry delay; ${n - delayed} have no remaining recorded delay. Exact vector visibility is still pending, and a previous attempt alone does not mean the operation needs repair.`,
      // A previous attempt alone does not mean the operation needs repair (see
      // the detail above): this is ordinary retry backoff, not a stall, so the
      // remedy must not send the reader to a manual `brain drain` loop either.
      action: remedyForState(env, "Let the scheduled drain retry eligible work; it retries automatically in the background, and running `brain drain` by hand does not speed it up. If progress stalls, inspect the next drain result.") });
  });

  if (chunkScan.complete && chunkScan.counts.orphaned) {
    const n = chunkScan.counts.orphaned;
    addChunkDependent({ id: "orphan_chunks", area: "integrity", severity: "crit", count: n,
      title: `${n} chunk(s) belong to no document`,
      detail: "They can still be retrieved and cited, but the document behind the citation is gone.",
      action: remedyForState(env, "Report this, it should not happen. `brain reindex <manifest> --yes` will not clear it on its own.") });
  } else if (!chunkScan.complete) {
    skippedChecks.add("orphan_chunks");
  }

  if (chunkScan.complete && chunkScan.counts.blank) {
    const n = chunkScan.counts.blank;
    addChunkDependent({ id: "blank_chunks", area: "integrity", severity: "warn", count: n,
      title: `${n} chunk(s) hold no text`,
      detail: "Each occupies a vector and can be returned as a hit while carrying nothing.",
      action: remedyForState(env, "Re-ingest the documents they came from.") });
  } else if (!chunkScan.complete) {
    skippedChecks.add("blank_chunks");
  }

  await safe("duplicate_documents", async () => {
    // Sampling the largest groups made the displayed count look exact while it
    // silently omitted every duplicate group below the sample limit. Aggregate
    // the complete grouped result, and keep private identities out of the
    // finding. This stays cheap because documents stores one content hash per
    // document rather than full chunk bodies.
    const summary = await one(
      `SELECT count(*) groups, COALESCE(sum(n - 1), 0) extra
       FROM (
         SELECT content_hash, count(*) n FROM documents
         WHERE deleted_at IS NULL AND content_hash IS NOT NULL AND content_hash != ''
         AND ${pointer("documents")} IS NULL GROUP BY content_hash HAVING count(*) > 1
       )`);
    const extra = Number(summary?.extra || 0);
    if (extra) add({ id: "duplicate_documents", area: "integrity", severity: "warn", count: extra,
      title: `${extra} duplicate document(s) are stored more than once`,
      detail: `${Number(summary?.groups || 0)} exact-content group(s) contain redundant documents under different identities. Each copy competes for the same retrieval slots, so one can push out a different and better source.`,
      action: "Daily cleanup checks for identical chunks within each source and zone. Preview a page with brain dedupe <manifest> --dry-run. Protected evidence and differing chunks stay separate." });
  });

  /* ---------------- EFFICIENCY: is it stored well ---------------- */

  await safe("chunk_outliers", async () => {
    if (!chunkScan.complete) {
      skippedChecks.add("chunk_outliers");
      return;
    }
    if (totals.chunks > duplicateChunkScanLimit) {
      addChunkDependent({ id: "chunk_outliers", area: "efficiency", severity: "info",
        observable: false,
        title: "exact per-document chunk outliers are not observable at this scale",
        detail: `The exact grouping check is bounded to ${duplicateChunkScanLimit} chunks, and this corpus has ${totals.chunks}. Running it here would add another whole-corpus pass after the bounded integrity scan.`,
        action: "No fault was inferred. Review unusually large source files during ingest; a future maintained aggregate will make this exact check scale safely." });
      return;
    }
    const rows = await all(
      `SELECT d.title, d.uri, count(*) n FROM chunks c JOIN documents d ON d.doc_uid = c.doc_uid
       WHERE d.deleted_at IS NULL GROUP BY c.doc_uid ORDER BY n DESC LIMIT ?1`, sampleLimit);
    if (!rows.length) return;
    const top = Number(rows[0].n);
    const share = totals.chunks ? Math.round((top / totals.chunks) * 100) : 0;
    // A share threshold is meaningless on a small corpus: three documents with
    // one chunk each makes the largest 33% of everything. Firing there would
    // warn on every healthy small install, which is how a client learns to
    // ignore this report entirely.
    if (totals.chunks >= 50 && share >= 20) addChunkDependent({ id: "chunk_outliers", area: "efficiency", severity: "warn", count: top,
      title: `one document produced ${top} chunks, ${share}% of the entire corpus`,
      detail: "Usually a spreadsheet. It crowds out every other document in retrieval and dominates cost, while rarely being what anyone is actually asking about.",
      samples: rows.slice(0, 5).map((r) => `${r.n} chunks: ${(r.title || r.uri || "?").slice(0, 60)}`),
      action: remedyForState(env, "Consider loading a summary instead of the raw sheet, or excluding it.") });
  });

  if (chunkScan.complete && chunkScan.counts.oversized) {
    const n = chunkScan.counts.oversized;
    const pct = totals.chunks ? Math.round((n / totals.chunks) * 100) : 0;
    addChunkDependent({ id: "oversized_chunks", area: "efficiency", severity: pct >= 20 ? "warn" : "info", count: n,
      title: `${n} chunk(s) (${pct}%) are long enough to be truncated before embedding`,
      detail: `The embedding model reads about 512 tokens. Past roughly ${CHUNK_CHAR_WARN} characters the rest is silently cut, so the tail is stored but never searchable by meaning.`,
      action: "Not urgent, and invisible in every other way. Worth knowing before blaming retrieval quality." });
  } else if (!chunkScan.complete) {
    skippedChecks.add("oversized_chunks");
  }

  await safe("duplicate_chunks", async () => {
    if (!chunkScan.complete) {
      skippedChecks.add("duplicate_chunks");
      return;
    }
    // Exact GROUP BY over every full chunk body exceeds D1's query budget on a
    // large corpus. A timed-out diagnostic used to become a generic warning,
    // which made a healthy large install look broken while proving nothing
    // about duplicates. Stay explicit about the unavailable measurement until
    // chunk text hashes make the check bounded and indexable.
    if (totals.chunks > duplicateChunkScanLimit) {
      addChunkDependent({ id: "duplicate_chunks", area: "efficiency", severity: "info",
        observable: false,
        title: "exact duplicate chunk measurement is not observable at this scale",
        detail: `The exact full-text grouping check is bounded to ${duplicateChunkScanLimit} chunks, and this corpus has ${totals.chunks}. Running it here could exhaust D1's query budget without returning evidence.`,
        action: "Use the duplicate-document result today. A future chunk text-hash migration will make this exact check scale safely." });
      return;
    }
    const rows = await all(
      "SELECT count(*) n FROM (SELECT text FROM chunks GROUP BY text HAVING count(*) > 1 LIMIT 5000)");
    const groups = Number(rows?.[0]?.n || 0);
    if (groups > 10) addChunkDependent({ id: "duplicate_chunks", area: "efficiency", severity: "info", count: groups,
      title: `${groups}+ groups of identical chunk text`,
      detail: "Repeated headers, footers or boilerplate. Each copy is embedded and stored separately and can occupy a retrieval slot.",
      action: remedyForState(env, "Harmless at small scale. Worth trimming on a large corpus.") });
  });

  let mutationEnd = null;
  try {
    mutationEnd = mutationMarker(await closingMarker(DIAGNOSE_MUTATION_MARKER_SQL));
  } catch (error) {
    const reason = error instanceof DiagnoseStatementBudgetError
      ? "statement_budget_exhausted"
      : "closing_marker_unavailable";
    markIncomplete(reason);
    chunkScan.complete = false;
    chunkScan.reason = reason;
    add({ id: "chunk_scan_marker", area: "meta", severity: "warn",
      observable: false, incomplete: true,
      title: "the closing corpus marker could not be read",
      detail: "The diagnostic cannot prove that its pages describe one stable corpus. No partial count was treated as a clean result.",
      action: "Wait for active loading to finish, then rerun `brain diagnose <manifest>`." });
  }

  const changedMarkers = mutationStart && mutationEnd
    ? mutationMarkerChanges(mutationStart, mutationEnd)
    : [];
  if (changedMarkers.length) {
    markIncomplete("corpus_changed_during_diagnosis");
    chunkScan.complete = false;
    chunkScan.reason = "corpus_changed_during_diagnosis";
    add({ id: "chunk_scan", area: "meta", severity: "warn",
      observable: false, incomplete: true,
      title: "the corpus changed while it was being checked",
      detail: "The opening and closing mutation markers differ. Counts from different moments were not combined into a clean result.",
      action: "Let the current load, update, or deletion finish, then rerun `brain diagnose <manifest>`." });
  }

  if (!chunkScan.complete) {
    for (const id of chunkDependentIds) {
      skippedChecks.add(id);
      unavailableChecks.push(id);
    }
    // A page-derived count may have been valid when it was read, but it is not
    // an exact report of one corpus after a concurrent mutation was observed.
    for (let index = findings.length - 1; index >= 0; index--) {
      if (findings[index].chunkScanDependent) findings.splice(index, 1);
    }
    totals.chunks = null;
  }
  const stableMarkerBracket = Boolean(mutationStart && mutationEnd && changedMarkers.length === 0);
  if (!stableMarkerBracket) {
    // These totals came from separate statements inside the same bracket. If
    // either marker is missing or changed, none is a current count receipt.
    totals.documents = null;
    totals.sources = null;
    unavailableChecks.push("totals");
  }

  const publicFindings = findings.map(({ chunkScanDependent: _internal, ...finding }) => finding);
  const count = (s) => publicFindings.filter((f) => f.severity === s).length;
  const unavailable = [...new Set(unavailableChecks)].sort();
  const scan = {
    complete: reportComplete && chunkScan.complete,
    pageSize: chunkScan.pageSize,
    pages: chunkScan.pages,
    statements,
    highWaterId: chunkScan.highWaterId,
    coveredThroughId: chunkScan.coveredThroughId,
    mutationStart: publicMutationMarker(mutationStart),
    mutationEnd: publicMutationMarker(mutationEnd),
    changedMarkers,
    reason: reportComplete && chunkScan.complete ? null : [...incompleteReasons][0] || chunkScan.reason,
  };
  const complete = scan.complete && unavailable.length === 0;
  return {
    complete,
    scan: { ...scan, complete },
    totals,
    findings: publicFindings,
    skippedChecks: [...skippedChecks].sort(),
    unavailable_checks: unavailable,
    summary: {
      crit: count("crit"), warn: count("warn"), info: count("info"), ok: count("ok"),
      unavailable: unavailable.length,
    },
    verdict: !complete
      ? "incomplete"
      : count("crit")
        ? "problems"
        : count("warn")
          ? "usable_with_gaps"
          : "healthy",
  };
}

/**
 * Coverage staleness: what the brain has not LOOKED at recently.
 *
 * The gap engine already reports the age of what a query retrieved. That is
 * content staleness, and it is the easier half. This is the other half: a source
 * that is never re-read looks exactly like a source with nothing new in it, so
 * the brain cannot tell "nothing has changed" from "I stopped checking in July".
 * Every signal we had was blind to it.
 *
 * Two deliberate refusals to overclaim:
 *
 *  - A source with no expected_refresh_seconds makes NO staleness claim. A
 *    one-off folder upload is not stale, it is finished, and warning about it
 *    every day would train the client to ignore the warning that matters.
 *  - A source we cannot reach on our own (a folder on a laptop) is reported as
 *    manual rather than broken. Calling it stale would be blaming the client for
 *    a limit of the architecture.
 */
const SOURCE_REVIEW_ISSUE_CODE = "SAFETY_REVIEW_REQUIRED";
const AUTOMATABLE_SOURCE_KINDS = new Set(["drive", "gmail", "calendar", "custom_api"]);
const REFRESHABLE_SOURCE_KINDS = new Set([
  "drive", "gmail", "imap", "calendar", "imessage", "whatsapp", "zoom",
  "quickbooks", "slack", "notion", "microsoft", "dropbox", "hubspot", "plaid", "custom_api",
]);

function sourceOwnerRemedy(source, concern = "refresh") {
  const kind = String(source?.kind || "").toLowerCase();
  const full = {
    drive: "Reconnect Google if access has expired, then run a complete Drive sync.",
    gmail: "Reconnect Google if access has expired, then run a complete Gmail sync.",
    calendar: "Reconnect Google if access has expired, then restart the complete Calendar read for the configured historical scope.",
    imap: "Check the mailbox connection, then run a complete mailbox read from the beginning.",
    imessage: "On the owner Mac, confirm Full Disk Access, then restart the complete Messages read. That records a complete sweep of the selected local Messages database end to end, and nothing beyond it. A conversation still in progress is held rather than cut, so the sweep's date range ends at the newest message already delivered and the run names how many conversations are still open; ordinary capture delivers those once quiet. Load a reviewed iPhone backup or export when older, deleted, or attachment-only history matters.",
    whatsapp: "Keep the phone linked for new messages and load an owner-provided export for any history from before the link date.",
    microsoft: "Reconnect Microsoft 365 if access has expired, then let Outlook finish reading its selected folders and configured calendar window; check Sources for progress.",
    dropbox: "Reconnect Dropbox if access has expired, then run a complete Dropbox sync.",
    slack: "Reconnect Slack if access has expired, then traverse every accessible channel without bounded thread limits. Removed or inaccessible conversations remain an explicit connector limitation.",
    notion: "Reconnect Notion if access has expired, share the intended pages with the integration, then traverse those pages without block limits. Pages removed from integration access remain an explicit limitation.",
    hubspot: "Reconnect HubSpot if access has expired, then capture every intended object type. Permanently deleted objects remain an explicit connector limitation.",
    quickbooks: "Reconnect the intended QuickBooks company if access has expired, then capture every intended entity type. Deleted records remain an explicit connector limitation. For QuickBooks Desktop, open QuickBooks on the connected PC so the next scheduled read can run.",
    zoom: "Reconnect Zoom if access has expired, then run a complete Zoom sync.",
    plaid: "Reconnect the intended financial institutions, resolve any account that needs attention, then run the bank sync again.",
    custom_api: "Check the custom API key and endpoint contract, then run the custom API pull again.",
    upload: `Re-run the whole folder for source "${source?.name}" from beginning to end, then resolve every unreadable or unsupported file it reports.`,
    "iphone-backup": "Create a current, readable iPhone backup and load that whole snapshot again from beginning to end. Load important attachment-only content separately when a message row has no searchable text.",
  }[kind];
  if (full) return full;
  return concern === "refresh"
    ? "Check this source's connection and schedule, then run its normal refresh again."
    : "Run a complete source load with no item or date limit, then resolve every reported skip or failure.";
}

/** What a gap knows beside the state of its source. The state itself has one sentence in every place (source-state.js). */
const BESIDE = Symbol("beside the state");

function gapWithRemedy(source, concern, gap) {
  const remedy = sourceOwnerRemedy(source, concern);
  return { ...gap, remedy, detail: `${gap.detail} Next: ${remedy}` };
}

function timestampMs(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function latestGoogleRefreshFailure(source, run) {
  if (!GOOGLE_REFRESH_KINDS.has(source.kind) || !run?.error || run.error === GOOGLE_CONTENT_PENDING) return null;
  const attempt = timestampMs(run.finished_at);
  const last = timestampMs(source.last_ingest_at);
  return Number.isFinite(attempt) && (!Number.isFinite(last) || attempt >= last)
    ? normalizeSourceReceiptIssueCode(run.error) : null;
}

async function cloudGoogleRefreshFailures(env, sourceNames = null) {
  if (env.CLOUD_GOOGLE_ENABLED !== "1") return new Map();
  // A saved source receipt can predate a failure before the next cloud page
  // commits. Read only the fenced outcome and whether consent still exists.
  const sourceFilter = sourceNames?.length ? ` AND source IN (${sourceNames.map(() => "?").join(",")})` : "";
  const statement = env.DB.prepare(`WITH consent AS (
    SELECT EXISTS(SELECT 1 FROM google_cloud_connections
      WHERE tenant_id='primary' AND token_sealed IS NOT NULL) AS connected
  ) SELECT source, CASE WHEN NOT connected THEN 'AUTH_REQUIRED'
      WHEN kind='gmail' AND last_failure_code IS NOT NULL THEN last_failure_code ELSE 'INGEST_FAILED' END AS code
    FROM refresh_sources CROSS JOIN consent WHERE mode='cloud' AND kind IN ('gmail','drive')
      AND (outcome IN ('retry','held') OR NOT connected)${sourceFilter}`);
  const result = await (sourceFilter ? statement.bind(...sourceNames) : statement).all();
  if (!Array.isArray(result?.results)) throw new Error("cloud Google freshness is unavailable");
  return new Map(result.results.map(row => [row.source, normalizeSourceReceiptIssueCode(row.code)]));
}

function missingCoverageRunColumns(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return [
    "docs_refused", "docs_failed", "metrics_version",
    "confirmed_from", "confirmed_through", "target_from", "target_through",
  ].some((column) => new RegExp(
    `(?:no such column|unknown column)\\s*:?\\s*(?:[a-z0-9_]+\\.)?[\"'\\x60]?${column}[\"'\\x60]?\\b`,
    "i",
  ).test(message));
}

function missingFailureEvidenceColumn(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return /(?:no such column|unknown column)\s*:?\s*(?:[a-z0-9_]+\.)?["'\x60]?failure_evidence["'\x60]?\b/i
    .test(message);
}

function missingSyncRunsTable(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return /no such table|does not exist/.test(message) && message.includes("sync_runs");
}

function missingCustomApiJobsTable(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return /no such table|does not exist/.test(message) && message.includes("custom_api_jobs");
}

async function activeCustomApiJobStarts(env, rows) {
  const needsReceipt = (rows || []).some((row) =>
    String(row?.kind || "").toLowerCase() === "custom_api" &&
    String(row?.status || "").toLowerCase() === "indexing" &&
    !Number.isFinite(timestampMs(row?.indexing_started_at)));
  if (!needsReceipt) return new Map();
  try {
    const result = await env.DB.prepare(
      `SELECT source,MIN(created_at) AS started_at
         FROM custom_api_jobs
        WHERE status IN ('staged','applying','promoting','promoted')
        GROUP BY source`
    ).all();
    return new Map((result?.results || []).map((row) => [String(row.source), row.started_at]));
  } catch (error) {
    if (missingCustomApiJobsTable(error)) return new Map();
    throw error;
  }
}

async function currentCustomApiReceipts(env, rows) {
  if (!(rows || []).some((row) =>
    String(row?.kind || "").toLowerCase() === "custom_api" && row?.stale_reason)) return new Map();
  try {
    const result = await env.DB.prepare(
      `SELECT source,display_name,last_issue_code,last_refused_rows
         FROM custom_api_schedule_state`
    ).all();
    return new Map((result?.results || []).map((row) => [String(row.source), {
      displayName: typeof row.display_name === "string" && row.display_name ? row.display_name : null,
      issueCode: typeof row.last_issue_code === "string" ? row.last_issue_code : null,
      refusedRows: Number(row.last_refused_rows || 0),
    }]));
  } catch (error) {
    if (missingCustomApiJobsTable(error)) return new Map();
    throw error;
  }
}

function customApiEventDetail(detail) {
  if (typeof detail !== "string" || !detail.startsWith("{")) return null;
  try { return JSON.parse(detail); } catch { return null; }
}

// Project owner-only move evidence alongside the exact source status it describes.
const CUSTOM_API_ENDPOINT_EVENT_COLUMNS = `
  CASE WHEN s.kind='custom_api' THEN
    (SELECT e.at FROM source_events e WHERE e.source_name=s.name
      AND e.event IN ('ingest','error') ORDER BY e.at DESC,e.id DESC LIMIT 1)
  END AS custom_api_attempt_at,
  CASE WHEN s.kind='custom_api' AND s.last_ingest_at IS NOT NULL THEN
    (SELECT e.detail FROM source_events e
      WHERE e.source_name=s.name AND e.event='ingest' AND e.at=s.last_ingest_at
        AND e.documents IS NOT NULL ORDER BY e.id DESC LIMIT 1)
  END AS custom_api_ingest_detail,
  CASE WHEN s.kind='custom_api' AND s.stale_reason IN ('CONFIG_ENDPOINT_REDIRECT','REDIRECT_REFUSED') THEN
    (SELECT e.detail FROM source_events e
      WHERE e.source_name=s.name AND e.event='error' ORDER BY e.at DESC, e.id DESC LIMIT 1)
  END AS custom_api_error_detail,`;

function customApiEndpointStatus(row) {
  const items = customApiEventDetail(row.custom_api_ingest_detail)?.custom_api_endpoint_moves;
  const error = customApiEventDetail(row.custom_api_error_detail);
  const moves = Array.isArray(items) && items.length && items.every((item) =>
    typeof item?.endpoint === "string" && typeof item.old_path === "string" && typeof item.new_path === "string");
  const address = error?.issue_code === row.stale_reason && typeof error?.redirect_address === "string";
  return {
    ...(moves ? { endpoint_moves: items } : {}),
    ...(address ? { redirect_address: error.redirect_address } : {}),
  };
}

/**
 * The source row says what the connector last reported; sync_runs says whether
 * an `indexing` report still belongs to a live attempt. Keeping this separate
 * from schedule staleness matters: a failed hourly sync is broken immediately,
 * not only after its freshness window expires, while a healthy six-minute run
 * must not flash red just because it is currently in progress.
 */
function operationalFreshness(s, now) {
  const status = String(s.status || "").toLowerCase();
  const started = timestampMs(s.indexing_started_at);
  const indexingMs = Number.isFinite(started) ? Math.max(0, now - started) : null;

  if (status === 'pending' && s.kind === 'microsoft' &&
      ((s.name === 'outlook' && s.stale_reason === 'OUTLOOK_REFRESH_PENDING') ||
       (s.name === 'outlook-calendar' && s.stale_reason === 'OUTLOOK_CALENDAR_REFRESH_PENDING'))) {
    return { state: 'indexing', reason: null, indexingMs };
  }
  if (s.name === 'outlook' && s.kind === 'microsoft' && s.stale_reason === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ' && ['ready','pending'].includes(status)) {
    return { state: status === 'ready' ? null : 'indexing', reason: OUTLOOK_ATTACHMENT_NOTE, indexingMs };
  }
  if (s.stale_reason === GOOGLE_CONTENT_PENDING) {
    return { state: "indexing", reason: googleContentSummary(s), indexingMs };
  }
  if (s.stale_reason === DRIVE_FOLDER_REVIEW_PENDING) {
    return { state: "stale", reason: "Some Drive files or folders still need checking. Other changes can be saved while this is pending.", indexingMs };
  }
  if (s.stale_reason === DROPBOX_CHECKPOINT_PENDING) {
    return { state: "stale", reason: "Dropbox is still loading and saved its progress", indexingMs };
  }
  if (sourceCheckpointPending(s.stale_reason)) {
    return { state: "stale", reason: "Drive is still loading and has saved its checkpoint", indexingMs };
  }
  if (s.kind === "imessage" && s.stale_reason === "IMESSAGE_OPEN_CONVERSATIONS") {
    return { state: "stale", reason: "Messages capture saved open conversations locally; their text is waiting for delivery after six quiet hours or the day boundary", indexingMs };
  }
  if (s.stale_reason === "NO_VERIFIED_WORK") {
    return {
      state: "review",
      reason: "the latest refresh finished without accepting, updating or confirming any record, so this source is not shown as current",
      indexingMs,
    };
  }
  if (String(s.stale_reason || "").trim().toUpperCase() === SOURCE_REVIEW_ISSUE_CODE) {
    return {
      state: "review",
      reason: sourceReceiptOwnerMessage(SOURCE_REVIEW_ISSUE_CODE),
      indexingMs,
    };
  }
  if (String(s.stale_reason || "").trim().toUpperCase() === "INPUT_REFUSED" &&
      Number(s.custom_api_refused_rows || 0) > 0) {
    const count = Number(s.custom_api_refused_rows);
    return {
      state: "broken",
      reason: `${count} ${count === 1 ? "row was" : "rows were"} not refreshed because the latest source response could not be read safely`,
      indexingMs,
    };
  }
  if (s.stale_reason) {
    if (String(s.kind || "").toLowerCase() === "custom_api") {
      return {
        state: "broken",
        reason: customApiOwnerMessage(
          Object.hasOwn(CUSTOM_API_CONFIG_REASONS, s.stale_reason) ? s.stale_reason
            : String(s.custom_api_issue_code || s.stale_reason).trim().toUpperCase(),
          s.custom_api_display_name || "custom business API",
        ),
        indexingMs,
      };
    }
    return { state: "broken", reason: sourceReceiptOwnerMessage(s.stale_reason), indexingMs };
  }
  if (status === "error") {
    return { state: "broken", reason: "the last sync reported an error", indexingMs };
  }
  if (status !== "indexing") return { state: null, reason: null, indexingMs };

  // New connector runs always open sync_runs through source-receipt. An
  // indexing row without one is therefore an interrupted legacy/control-plane
  // run, not evidence that work is still alive.
  if (!Number.isFinite(started)) {
    return {
      state: "broken",
      reason: "indexing is marked active but has no open sync run",
      indexingMs: null,
    };
  }
  if (indexingMs > INDEXING_STUCK_MS) {
    const hours = Math.floor(indexingMs / 3600000);
    const retry = String(s.kind || "").toLowerCase() === "drive"
      ? "; a new Drive refresh replaces it"
      : "";
    return {
      state: "broken",
      reason: `indexing started ${new Date(started).toISOString()} and has not completed for ${hours} hour(s)${retry}`,
      indexingMs,
    };
  }
  return { state: "indexing", reason: null, indexingMs };
}

/**
 * Interpret the latest lifecycle event carried by a source read. Schedule and
 * zone events are deliberately absent from the SQL that supplies these fields:
 * they change operating metadata, not whether the owner retired the source.
 */
export function sourceRetirementState(row) {
  const retiredAtMs = timestampMs(row?.retired_at);
  const retiredAt = Number.isFinite(retiredAtMs)
    ? new Date(retiredAtMs).toISOString()
    : null;
  return { retired: retiredAt !== null, retiredAt };
}

const gmailIngestDetailSql = `CASE WHEN s.kind = 'gmail' THEN (
  SELECT e.detail FROM source_events e WHERE e.source_name = s.name AND e.event = 'ingest'
  ORDER BY e.at DESC, e.id DESC LIMIT 1
) END AS gmail_ingest_detail`;
const gmailPreviousGoodSql = `CASE WHEN s.kind = 'gmail' AND s.status = 'error' THEN (
  SELECT CASE WHEN prev.error IS NULL AND prev.metrics_version = 1 AND prev.docs_failed = 0 THEN prev.finished_at END
    FROM sync_runs prev WHERE prev.source = s.name
    ORDER BY prev.started_at DESC, prev.run_id DESC LIMIT 1 OFFSET 1
) END AS gmail_previous_good`;

// Only the first failed read following a recent, confirmed write gets a
// scheduled retry in the owner view. Both failures remain on the ledger.
function gmailRetryFields(source, run, failure, now) {
  const previous = timestampMs(source.gmail_previous_good);
  const start = timestampMs(run?.started_at);
  const finish = timestampMs(run?.finished_at);
  return source.kind === "gmail" && source.status === "error" && source.stale_reason === "INGEST_FAILED" &&
    run?.error === "INGEST_FAILED" && run.metrics_version === 1 && run.docs_failed === 0 &&
    failure?.http_status === 400 && failure.operation_class === "gmail_saved_mail_check" &&
    failure.checkpoint_readback === "verified" && failure.cursor_preservation !== "unverified" &&
    previous === timestampMs(source.last_ingest_at) && previous < start && start <= finish && finish <= now &&
    now - previous <= Math.min(source.expected_refresh_seconds * 1500, 48 * 3600000)
    ? { gmail_retry_pending: true } : {};
}

// Event insertion order is the lifecycle authority. MAX(id) preserves that
// rule without making SQLite sort every event for a long-lived source.
// Files dropped into the app have no remote corpus to walk: each is here because
// the app wrote it, so together they are the whole history, as owner notes are.
// Without this one dropped file marked every later search as incomplete, and no
// command could clear it. "upload" is also the usual name for a loaded folder;
// a loader's run or document, or a photo still waiting to be read, keeps the
// stored receipt (or its absence) as the answer.
const completeHistorySql = `COALESCE(s.last_complete_sweep_at, CASE WHEN s.name='upload' AND s.kind='upload' AND s.status='ready'
               AND NOT EXISTS (SELECT 1 FROM sync_runs own_run WHERE own_run.source=s.name)
               AND NOT EXISTS (SELECT 1 FROM documents own_doc WHERE own_doc.source=s.name AND own_doc.deleted_at IS NULL
                 AND (CASE WHEN json_valid(own_doc.meta) THEN json_extract(own_doc.meta,'$.owner_upload_payload_hash') END IS NULL
                   OR json_extract(own_doc.meta,'$.extraction_method')='pending'))
             THEN s.last_ingest_at END)`;

export const sourceFreshnessSql = ({
  ordered = false,
  includeUploadHistory = true,
  includeDetails = false,
  includeStorageCounts = false,
  includeCustomApiJobs = false,
  includeGmailOmissions = true,
  includeGmailSetAside = false,
  includeCurrentCustomApi = true,
  sourceCount = 0,
} = {}) => `
  ${includeStorageCounts ? `WITH source_storage AS (
    SELECT d.source, COUNT(*) AS stored_documents,
           MAX(CASE WHEN d.date_reliable=1 AND typeof(d.document_date)='integer'
             AND d.document_date BETWEEN -62135596800000 AND 253402300799999 THEN ${mailArrivalSql} END) AS newest_item_at,
           SUM(EXISTS (SELECT 1 FROM chunks c WHERE c.doc_uid=d.doc_uid AND trim(c.text) <> '')) AS text_documents
      FROM documents d
     WHERE d.deleted_at IS NULL${customApiVisibilitySql('d', includeCurrentCustomApi)}${freshnessSourceFilter('d.source', sourceCount)}
     GROUP BY d.source
  )` : ''}
  SELECT inventory.*${includeStorageCounts ? `,
         COALESCE(storage.stored_documents,0) AS stored_documents,
         storage.newest_item_at,
         COALESCE(storage.text_documents,0) AS text_documents` : ''}
    FROM (
      SELECT s.name, s.kind, s.zone, s.status, s.last_ingest_at, ${includeUploadHistory ? completeHistorySql : "s.last_complete_sweep_at"} AS last_complete_sweep_at,
             s.expected_refresh_seconds, s.stale_reason, s.document_count, s.cursor_updated_at,${SOURCE_ARRIVAL_COLUMNS},
             ${includeDetails
               ? `${gmailIngestDetailSql}, ${includeGmailOmissions ? gmailPreviousGoodSql : "NULL AS gmail_previous_good"},
                 ${includeGmailOmissions ? `CASE WHEN s.kind = 'gmail' THEN ${gmailUnreadableCountSql} END`
                   : "NULL"} AS gmail_unreadable_count,
                 ${includeGmailSetAside ? gmailSetAsideSql + "," : ""} ${CUSTOM_API_ENDPOINT_EVENT_COLUMNS}`
               : ""}
             ${includeCustomApiJobs
               ? `(SELECT sr.started_at FROM sync_runs sr WHERE sr.source = s.name AND typeof(sr.started_at) <> 'text'
                     ORDER BY sr.started_at DESC LIMIT 1) AS last_run_at,
                   COALESCE(
                   (SELECT MIN(sr.started_at)
                      FROM sync_runs sr
                     WHERE sr.source = s.name AND sr.finished_at IS NULL),
                   (SELECT MIN(job.created_at)
                      FROM custom_api_jobs job
                     WHERE s.kind = 'custom_api'
                       AND job.source = s.name
                       AND job.status IN ('staged','applying','promoting','promoted'))
                 )`
               : `(SELECT MIN(sr.started_at)
                    FROM sync_runs sr
                   WHERE sr.source = s.name AND sr.finished_at IS NULL)`} AS indexing_started_at,
             (SELECT CASE WHEN e.event='retired' THEN e.at ELSE NULL END
                FROM source_events e
               WHERE e.id = (
                 SELECT MAX(latest.id)
                   FROM source_events latest
                  WHERE latest.source_name = s.name
                    AND latest.event IN ('retired','unretired','ingest','error','registered','forget')
               )) AS retired_at,
             1 AS registered
        FROM sources s${freshnessSourceFilter('s.name', sourceCount, 'WHERE')}
      UNION ALL
      SELECT source_inventory.source AS name,
             'unregistered' AS kind, NULL AS zone, 'unregistered' AS status,
             NULL AS last_ingest_at, NULL AS last_complete_sweep_at,
             NULL AS expected_refresh_seconds, NULL AS stale_reason,
             NULL AS document_count, NULL AS cursor_updated_at, NULL AS last_saved_at, NULL AS last_moved_at,
             ${includeDetails
               ? `NULL AS gmail_ingest_detail, NULL AS gmail_previous_good, NULL AS gmail_unreadable_count,
                  ${includeGmailSetAside ? "NULL AS gmail_set_aside," : ""}
                  NULL AS custom_api_attempt_at, NULL AS custom_api_ingest_detail, NULL AS custom_api_error_detail,`
               : ""}
             ${includeCustomApiJobs ? "NULL AS last_run_at," : ""} NULL AS indexing_started_at,
             NULL AS retired_at,
             0 AS registered
        FROM document_source_inventory source_inventory
        LEFT JOIN sources registered_source
          ON registered_source.name = source_inventory.source
       WHERE registered_source.name IS NULL${freshnessSourceFilter('source_inventory.source', sourceCount)}
    ) inventory${includeStorageCounts ? ' LEFT JOIN source_storage storage ON storage.source=inventory.name' : ''}${ordered ? " ORDER BY inventory.name" : ""}`;

function freshnessSourceFilter(column, sourceCount, conjunction = 'AND') {
  if (!sourceCount) return '';
  const placeholders = Array.from({ length: sourceCount }, (_, index) => `?${index + 1}`);
  return ` ${conjunction} ${column} IN (${placeholders.join(',')})`;
}

function assessCoverageRows(rows, {
  now,
  allowedSources = null,
  activeCustomJobs = new Map(),
  customApiReceipts = new Map(),
} = {}) {
  const allowed = allowedSources === null
    ? null
    : new Set((Array.isArray(allowedSources) ? allowedSources : []).map((source) => String(source)));
  const gaps = [];
  let total = 0;
  let stale = 0;
  let unscheduled = 0;
  for (const s of rows) {
    if (allowed && !allowed.has(String(s.name))) continue;
    if (s.registered === 0 || s.registered === false || String(s.registered) === "0") {
      gaps.push(gapWithRemedy(s, "history", {
        type: "source_unregistered",
        source: s.name,
        detail: `Records stored under "${s.name}" have no source-registry entry. Their connector, complete-history status, and access zone are unproven, so a missing result cannot be treated as proof that those records contain no answer.`,
      }));
      continue;
    }
    total++;
    if (!Number.isSafeInteger(total)) throw new Error("source count exceeds the safe integer range");
    const last = s.last_ingest_at ? Date.parse(s.last_ingest_at) : NaN;
    const ageSec = Number.isFinite(last) ? Math.floor((now - last) / 1000) : null;
    // The full check can be months old while records come in every day.
    const { arriving: comes, coming, newest, saved } = sourceArrivals({ ...s, indexing_started_at: s.indexing_started_at ?? activeCustomJobs.get(String(s.name)) ?? null }, now);
    // Without a schedule no next load goes on by itself, so the advice to load it again stays.
    const arriving = comes && Number(s.expected_refresh_seconds) > 0;
    const newestSec = newest === null ? ageSec : Math.floor((now - newest) / 1000);
    const days = newestSec === null ? null : Math.floor(newestSec / 86400);
    const stillArriving = arriving ? { still_arriving: true } : {};
    const comesIn = arriving && (coming ? `New records from the "${s.name}" source do come in; the newest was saved ${refreshDuration(Math.floor((now - saved) / 1000))} ago.`
      : `The "${s.name}" source is still being checked; the last run that got something done was ${refreshDuration(newestSec)} ago.`);
    // "Reconnect" and "load it all again" are no advice for a source that does bring records in.
    const advise = (concern, gap) => arriving && !needsRepair(s.stale_reason)
      ? { ...gap, remedy: "No action needed. The next loads go on with what still waits." } : gapWithRemedy(s, concern, gap);
    const retirement = sourceRetirementState(s);
    if (retirement.retired) {
      if (!s.last_complete_sweep_at) {
        const count = Number(s.document_count || 0);
        const recordLabel = count === 1 ? "record" : "records";
        gaps.push({
          type: "history_unproven",
          source: s.name,
          detail: `The "${s.name}" source is historical, retired by the owner on ${retirement.retiredAt.slice(0, 10)}. Its ${count} stored ${recordLabel} stay searchable and it is no longer refreshed; its history was never proven complete, so a missing result is not proof that those records hold no answer.`,
          remedy: "No action needed.",
        });
      }
      continue;
    }
    const customApiReceipt = customApiReceipts.get(String(s.name)) || null;
    const customApiRefusedRows = customApiReceipt?.refusedRows || 0;
    const operational = operationalFreshness({
      ...s,
      custom_api_refused_rows: customApiRefusedRows,
      custom_api_issue_code: customApiReceipt?.issueCode || null,
      custom_api_display_name: customApiReceipt?.displayName || null,
      indexing_started_at: s.indexing_started_at ?? activeCustomJobs.get(String(s.name)) ?? null,
    }, now);
    // Zero-work receipts must also stop aggregate-only update readers, even
    // while the previous successful date is inside the schedule grace period.
    const contentPending = s.stale_reason === GOOGLE_CONTENT_PENDING;
    if (contentPending) gaps.push({type:"cloud_content_pending",source:s.name,
      detail: googleContentSummary(s)+" Attachment/body or file extraction and current-state evidence is missing. The missing dollar impact is unknown.",
      missing:"Complete readings and current provider state for the saved item obligations.",
      remedy:"Keep background refresh running; reconcile the saved unread or unavailable items against their originals."});
    const checkpointPending = sourceCheckpointPending(s.stale_reason);
    const messagesPending = s.kind === "imessage" && s.stale_reason === "IMESSAGE_OPEN_CONVERSATIONS";
    let sourceIsStale = s.stale_reason === "NO_VERIFIED_WORK" || contentPending || checkpointPending || messagesPending;
    if (messagesPending) {
      gaps.push({
        type: "coverage_stale",
        source: s.name,
        detail: `${operational.reason}. These conversations may contain corrections to older figures; their dollar impact is unknown until delivery.`,
        missing: "The text saved in still-open Messages conversations has not been delivered or checked against the answer.",
        remedy: "No permission change is needed for this queue. Leave capture running until the conversations close and the next receipt confirms delivery.",
      });
    }
    if (checkpointPending) {
      // Nothing came in and no run moved for longer than its rhythm: it does not load any more,
      // so no answer may say that it is still loading. The code below is what makes them say it.
      const halted = !arriving && Number(s.expected_refresh_seconds) > 0 && newestSec > s.expected_refresh_seconds * 1.5;
      gaps.push({
        type: "coverage_stale",
        source: s.name,
        ...(!halted && s.kind === "drive" && ["ready", "indexing"].includes(s.status) && s.stale_reason === DRIVE_CHECKPOINT_PENDING
          ? { reason_code: DRIVE_CHECKPOINT_PENDING } : {}),
        days_since_ingest: days,
        ...(halted ? { expected_every_days: Math.round(s.expected_refresh_seconds / 86400) || null } : stillArriving),
        detail: `${operational.reason}. Material after the checkpoint may be missing.`,
        [BESIDE]: `${s.stale_reason === DRIVE_FOLDER_REVIEW_PENDING ? operational.reason + " " : ""}Material after the checkpoint may be missing.`,
        ...(s.stale_reason === DRIVE_FOLDER_REVIEW_PENDING ? {
          missing: "The latest content or access for some Drive files is still unverified. Saved copies may be older.",
          remedy: "Check sharing for files you still want the Brain to refresh.",
        } : { remedy: "No action needed." }),
      });
    }

    if (operational.state === "broken") {
      sourceIsStale = true;
      gaps.push(advise("refresh", {
        type: "sync_broken",
        source: s.name,
        days_since_ingest: days,
        ...stillArriving,
        // Without a schedule no next load repairs this. The words "stopped updating" are what lowers the score of an answer.
        detail: comes
          ? `${arriving ? `${comesIn} The latest run did not finish` : `The latest run of the "${s.name}" source stopped updating before its end`}: ${String(operational.reason).replace(/\.$/, "")}. Records that wait or could not be read may be missing.`
          : `The "${s.name}" source stopped updating${days === null ? "" : ` ${days} day(s) ago`}: ${operational.reason}. Anything added since is not in the brain.`,
        [BESIDE]: `${String(operational.reason).replace(/^./, first => first.toUpperCase()).replace(/\.$/, "")}.${comes ? " Records that wait or could not be read may be missing." : ""}`,
      }));
    }
    if (operational.state === "review") {
      gaps.push(gapWithRemedy(s, "refresh", {
        type: "sync_review",
        source: s.name,
        days_since_ingest: days,
        detail: String(s.stale_reason || "").trim().toUpperCase() === SOURCE_REVIEW_ISSUE_CODE
          ? `The ${historicalSourceLabel(s.kind)} source is paused for safety review: ${operational.reason}. Its coverage is not complete until the owner resolves that review.`
          : `The latest ${historicalSourceLabel(s.kind)} refresh finished without accepting, updating or confirming any record, so this source is not shown as current.`,
      }));
    }

    const syncInProgress = operational.state === "indexing";
    if (syncInProgress) {
      gaps.push(advise("refresh", {
        type: "sync_in_progress",
        source: s.name,
        days_since_ingest: days,
        detail: `The ${historicalSourceLabel(s.kind)} source is currently updating. Records accepted before this run remain usable, but material still being discovered may be absent from results, so a missing result is provisional.`,
        [BESIDE]: "Records that are already here remain usable, but material still being discovered may be absent from results, so a missing result is provisional.",
      }));
    }

    const expected = Number(s.expected_refresh_seconds) || null;
    if (!expected) {
      if (!s.last_complete_sweep_at) {
        const hasRecords = Number(s.document_count || 0) > 0;
        gaps.push(gapWithRemedy(s, "history", {
          type: "history_unproven",
          source: s.name,
          detail: hasRecords
            ? `The ${historicalSourceLabel(s.kind)} source has usable records, but its declared history is not yet proven complete. A missing result may still be outside confirmed coverage.`
            : `The ${historicalSourceLabel(s.kind)} source is registered, but no complete history sweep has been confirmed. A missing result cannot be treated as proof that its declared records contain no answer.`,
        }));
      } else if (!operational.state && REFRESHABLE_SOURCE_KINDS.has(String(s.kind || "").toLowerCase())) {
        gaps.push(gapWithRemedy(s, "refresh", {
          type: "refresh_unscheduled",
          source: s.name,
          days_since_ingest: days,
          detail: `The ${historicalSourceLabel(s.kind)} source has a complete point-in-time sweep, but no refresh schedule is recorded. Material added after${Number.isFinite(last) ? ` ${new Date(last).toISOString().slice(0, 10)}` : " that sweep"} may be missing from the brain.`,
        }));
      }
      if (sourceIsStale) stale++;
      else unscheduled++;
      continue; // no refresh expectation, so no staleness claim made
    }

    if (ageSec === null) {
      sourceIsStale = true;
      gaps.push(advise("refresh", {
        type: "never_synced",
        source: s.name,
        ...stillArriving,
        detail: arriving
          ? `${comesIn} Its first full load is not finished, so records that still wait may be missing.`
          : `The "${s.name}" source is expected to refresh but has never completed one, so its contents may be missing entirely.`,
      }));
    }

    // 1.5x before complaining: a cron that runs daily and is six hours late is
    // working. Warning at the first minute past due is how alerts get ignored.
    if (!checkpointPending && ageSec !== null && ageSec > expected * 1.5) {
      sourceIsStale = true;
      const heldForReview = operational.state === "review" &&
        String(s.stale_reason || "").trim().toUpperCase() === SOURCE_REVIEW_ISSUE_CODE;
      gaps.push(advise("refresh", {
        type: "coverage_stale",
        source: s.name,
        days_since_ingest: days,
        expected_every_days: Math.round(expected / 86400) || null,
        ...(heldForReview ? { held_for_review: true } : {}),
        ...stillArriving,
        detail: arriving && !heldForReview
          ? `${comesIn} Its last full check, from beginning to end, was ${refreshDuration(ageSec)} ago, so records that still wait may be missing.`
          : heldForReview
          ? `The "${s.name}" source is held for review. Its last complete refresh finished ${days} day(s) ago. Records loaded since then may already be in the brain, but newer material is not guaranteed until the review is resolved.`
          : `The "${s.name}" source was last read ${refreshDuration(newestSec)} ago and is expected to refresh about every ${refreshDuration(expected)}. Material added since then is not in the brain, and would not show up as a missing answer.`,
      }));
    }

    if (!s.last_complete_sweep_at) {
      const hasRecords = arriving || Number(s.document_count || 0) > 0;
      gaps.push(advise("history", {
        type: "history_unproven",
        source: s.name,
        detail: hasRecords
          ? `The ${historicalSourceLabel(s.kind)} source has usable records, but its declared history is not yet proven complete. A missing result may still be outside confirmed coverage.`
          : `The ${historicalSourceLabel(s.kind)} source is registered, but no complete history sweep has been confirmed. A missing result cannot be treated as proof that its declared records contain no answer.`,
      }));
    }
    if (sourceIsStale) stale++;
  }
  return { gaps, unavailable: false, counts: { total, stale, unscheduled } };
}

// Cadence and age share units so a short refresh never reads as a fraction of an hour.
function refreshDuration(seconds) {
  const [unit, scale] = seconds < 3600 ? ["minute", 60] : seconds < 86400 ? ["hour", 3600] : ["day", 86400];
  return `${Math.max(1, Math.round(seconds / scale))} ${unit}(s)`;
}

// A file-only pass cannot replace a mailbox receipt. Show the last measured
// counts, never an inferred total or a promise that all files were enumerated.
function gmailFileProgress(source, run) {
  const detail = run?.mail_detail;
  if (!run?.run_id || run.metrics_version !== 1 || !run.finished_at ||
      !detail?.endsWith(` run_id=${run.run_id}`)) return null;
  const counts = /; gmail_files=(\d{1,10}),(\d{1,10}),(\d{1,10}); /.exec(detail);
  const older = detail.includes('; attachment_backfill_pending=1; ');
  if (!counts && !older) return null;
  let missing = 'Older Gmail attachments were still loading at the last mail check.';
  if (counts) {
    const [read, waiting, unread] = counts.slice(1).map(Number);
    if (!waiting && !unread && !older) return null;
    // The load counts logos and mail reports as well. How many attachments could not be read is said by the status alone.
    missing = `Gmail attachments found at the last check: ${read} read, ${waiting} waiting.` + (unread ? ' Some were not read.' : '') +
      (older ? ' Older files were still loading.' : '');
  }
  if (run.error) missing += ' The mail check did not finish.';
  return { type: 'history_unproven', source, reason_code: 'gmail_attachment_progress', detail: missing, missing };
}

/**
 * last_ingest_at moves only when a whole Drive pass finishes, which can take months while every new
 * file comes in. This finds the latest later run that read Google's change list to its end
 * (feed_checked_at) or that stored files and saved its place (feed_saved_at). A run that failed
 * early is neither. Newest first over idx_sync_runs_source: one row on most days, never over 2,000.
 */
async function driveFeedProgress(env, source, now) {
  // After a whole pass last_ingest_at is the date itself.
  if (source.status === "ready" && !source.stale_reason) return {};
  let row;
  try {
    const { results } = await env.DB.prepare(`SELECT finished_at, caught_up FROM (
        SELECT finished_at, error, walk_complete, metrics_version, docs_added + docs_updated + docs_unchanged AS accepted,
               started_at, provider_check_complete = 1 OR COALESCE(CASE WHEN json_valid(failure_evidence) THEN
                 json_extract(failure_evidence,'$.operation_class') = 'drive_changes_check' AND
                 json_extract(failure_evidence,'$.feed_caught_up') = 1 END, 0) AS caught_up
          FROM sync_runs WHERE source=?1 AND started_at>?2 ORDER BY started_at DESC LIMIT 2000)
      WHERE finished_at>=started_at AND finished_at<=?3 AND
        (caught_up OR error IS NULL AND walk_complete=0 AND metrics_version=1 AND accepted>0) LIMIT 1`)
      .bind(source.name, timestampMs(source.last_ingest_at) || 0, now).all();
    row = results?.[0];
  } catch (error) {
    // A Brain whose tables are still being updated keeps the older date.
    if (!missingSyncRunsTable(error) && !/no such column/i.test(String(error?.message || error))) throw error;
  }
  const at = timestampMs(row?.finished_at);
  return Number.isFinite(at) ? { [row.caught_up ? "feed_checked_at" : "feed_saved_at"]: new Date(at).toISOString() } : {};
}

/**
 * One unreadable file or email closes every load of a folder or mailbox as an error, and last_ingest_at
 * then stands still while all new records come in. This finds the latest later run that read to the end
 * and missed only such items (feed_checked_at), or that stored records before it broke off (feed_saved_at).
 * A run that stored nothing and proves nothing is neither. Newest first over idx_sync_runs_source.
 */
async function heldLoadProgress(env, source, now) {
  // After a clean load last_ingest_at is the date itself.
  if (source.status === "ready" && !source.stale_reason) return {};
  let runs;
  try {
    ({ results: runs } = await env.DB.prepare(`SELECT finished_at, walk_complete, provider_check_complete, files_seen, docs_added, docs_updated, docs_unchanged, docs_failed, refusal_reason, error
      FROM sync_runs WHERE source=?1 AND started_at>?2 AND finished_at>=started_at AND finished_at<=?3 AND metrics_version=1
      ORDER BY started_at DESC LIMIT 100`).bind(source.name, timestampMs(source.last_ingest_at) || 0, now).all());
  } catch (error) {
    // A Brain whose tables are still being updated keeps the older date.
    if (missingSyncRunsTable(error) || missingCoverageRunColumns(error)) return {};
    throw error;
  }
  for (const run of runs || []) {
    const stored = run.docs_added + run.docs_updated > 0;
    const { extraction_failed = 0, timeout = 0 } = parseUnreadInputs(run.refusal_reason)?.reasons ?? {};
    // Files that are only online leave the walk open, although every file on the computer was read.
    const walked = run.walk_complete === 1 || parseLocalCloudWaiting(run.refusal_reason, source.kind)?.bounded === false;
    // A mailbox that fails on mail and stores none may be refusing all of it. And a run that saw mail, took none
    // of it and did not prove its end has checked nothing.
    const checked = walked && (!run.error || run.error === "INGEST_FAILED") && (source.kind === "upload"
      ? (stored || run.docs_unchanged > 0) && extraction_failed + timeout > 0 && run.docs_failed <= extraction_failed + timeout
      : stored || run.docs_failed === 0 && (run.docs_unchanged > 0 || run.files_seen === 0 && !run.refusal_reason || run.provider_check_complete === 1));
    if (checked || stored) return { [checked ? "feed_checked_at" : "feed_saved_at"]: new Date(run.finished_at).toISOString() };
  }
  return {};
}

/** Where each kind keeps the proof that new records still come in. */
const loadProgress = (env, source, now) => source.kind === "drive" ? driveFeedProgress(env, source, now)
  : ["upload", "gmail", "imap"].includes(source.kind) ? heldLoadProgress(env, source, now) : {};

async function coverageGapAssessment(env, { now = Date.now(), allowedSources = null, includeSources = false } = {}) {
  let rows;
  try {
    const r = await env.DB.prepare(sourceFreshnessSql({ includeUploadHistory: false })).all();
    const cloudFailures = await cloudGoogleRefreshFailures(env);
    rows = (r?.results || []).map(row => cloudFailures.has(row.name)
      ? { ...row, stale_reason: cloudFailures.get(row.name) } : row);
  } catch {
    return { gaps: [], unavailable: true, counts: null };
  }
  // The answer inventory must stay independent of document volume. Only
  // inspect a selected upload with no sweep, against the same ingest receipt.
  const upload = rows.find(s => s.name === "upload" && s.kind === "upload" && s.status === "ready" &&
    s.last_complete_sweep_at == null && s.last_ingest_at && (allowedSources === null || allowedSources.includes(s.name)));
  if (upload) {
    try {
      const history = await env.DB.prepare(`SELECT ${completeHistorySql} AS completed FROM sources s
        WHERE s.name=? AND s.last_ingest_at=? AND s.last_complete_sweep_at IS NULL`)
        .bind(upload.name, upload.last_ingest_at).first();
      if (history?.completed === upload.last_ingest_at) upload.last_complete_sweep_at = history.completed;
    } catch { /* Without proof the history stays unverified. */ }
  }
  const activeCustomJobs = await activeCustomApiJobStarts(env, rows);
  const customApiReceipts = await currentCustomApiReceipts(env, rows);
  rows = await attachGoogleContentCounts(env, rows);
  let progressRead = true;
  try {
    for (const row of rows) if (allowedSources === null || allowedSources.includes(row.name)) Object.assign(row, await loadProgress(env, row, now));
  } catch { progressRead = false; }
  const assessment = assessCoverageRows(rows, { now, allowedSources, activeCustomJobs, customApiReceipts });
  if (!progressRead) return { gaps: assessment.gaps, unavailable: true, counts: assessment.counts, sources: [] };
  const failedCounts = new Map();
  // A current check can accept siblings while earlier evidence stays omitted.
  // A prior sweep cannot override the latest measured hold at answer scoring.
  for (const source of rows.filter(row => ["imessage", "calendar", "gmail", "drive", "dropbox", "upload"].includes(row.kind) &&
      (allowedSources === null || allowedSources.includes(row.name)))) {
    let run, latestUnread, dropboxGaps = 0;
    try {
      run = await env.DB.prepare(`SELECT docs_refused, docs_failed, refusal_reason, metrics_version, walk_complete, error, finished_at
        ${source.kind === "gmail" ? `, run_id, (SELECT detail FROM source_events
          WHERE source_name=?1 AND event IN ('ingest','error') ORDER BY at DESC, id DESC LIMIT 1) AS mail_detail` : ""}
        FROM sync_runs WHERE source=?1 ORDER BY started_at DESC, rowid DESC LIMIT 1`).bind(source.name).first();
      if (source.kind === "gmail" && !sourceRetirementState(source).retired) {
        if (olderMailWaiting(run?.mail_detail,run)) {
          const missing = "Some older mail is still waiting to be read.";
          assessment.gaps.push({type:"history_unproven", source:source.name, reason_code:"gmail_older_waiting", detail:missing, missing});
        }
        const files = gmailFileProgress(source.name, run);
        if (files) assessment.gaps.push(files);
      }
      if (Number(run?.metrics_version) >= 1) failedCounts.set(source.name, Number(run.docs_failed) || 0);
      const failure = latestGoogleRefreshFailure(source, run);
      if (failure && !sourceRetirementState(source).retired &&
          !assessment.gaps.some(gap => gap.source === source.name && gap.type === "sync_broken")) {
        assessment.gaps.push(gapWithRemedy(source, "refresh", {
          type: "sync_broken", source: source.name,
          detail: `The latest ${historicalSourceLabel(source.kind)} refresh did not finish. Saved records remain available.`,
          [BESIDE]: "Saved records remain available.",
        }));
      }
      latestUnread = parseUnreadInputs(run?.refusal_reason);
      // A saved page can be operationally healthy while a prior complete
      // sweep says nothing about corrections in the unfinished mailbox.
      if (source.kind === "gmail" && !olderMailWaiting(run?.mail_detail,run) && source.last_complete_sweep_at && run?.metrics_version === 1 && run.walk_complete === 0 &&
          run.finished_at != null && !run.error && !latestUnread && !run.docs_refused && !run.docs_failed) {
        assessment.gaps.push({ type: "history_unproven", source: source.name,
          detail: "Gmail is still checking saved mail and older messages.",
          missing: "Unchecked mail may contain additional facts or corrections.",
          remedy: "Let the next Gmail refresh continue from its saved progress." });
      }
      if (source.kind === "dropbox") {
        // A delta or quiet check cannot settle a previously unread revision.
        // Read the durable gap records themselves, so even a newer sweep
        // receipt cannot certify retained old multipart text as complete.
        const held = await env.DB.prepare(`SELECT COUNT(*) AS count FROM documents WHERE source=?1 AND deleted_at IS NULL
          AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.dropbox_coverage_gap') END IS NOT NULL`)
          .bind(source.name).first();
        dropboxGaps = Number(held?.count || 0);
        // Withheld bodies have no gap document. Preserve their receipt (and
        // unresolved failed windows) across quiet deltas until a later full
        // sweep, while the named records above remain independent evidence.
        const sweepMs = Date.parse(source.last_complete_sweep_at || "");
        const omission = await env.DB.prepare(`SELECT docs_refused, docs_failed, refusal_reason, metrics_version,
            walk_complete, error, finished_at FROM sync_runs WHERE source=?1 AND finished_at>?2
            AND (docs_refused>0 OR docs_failed>0 OR walk_complete=0 OR error IS NOT NULL)
          ORDER BY finished_at DESC, rowid DESC LIMIT 1`)
          .bind(source.name, Number.isFinite(sweepMs) ? sweepMs : 0).first();
        if (omission && Number(omission.metrics_version) >= 1) run = omission;
      }
      if (["gmail", "calendar"].includes(source.kind)) {
        // Gmail bodies are immutable and quiet windows count only their own
        // attempts. Keep a saved omission until a later complete mailbox walk
        // proves coverage under the current policy; a zero-work check cannot.
        // Calendar's typed safety state can settle exact edited events, but
        // earlier unclassified omissions have no such reconciliation witness.
        const sweepMs = Date.parse(source.last_complete_sweep_at || "");
        const retainedOmission = source.kind === "gmail"
          ? "refusal_reason GLOB 'provider_withheld_v1:*'"
          : "(refusal_reason IS NULL OR refusal_reason NOT GLOB 'provider_withheld_v1:*')";
        const held = await env.DB.prepare(`SELECT docs_refused, docs_failed, refusal_reason, metrics_version, walk_complete
          FROM sync_runs WHERE source=?1 AND finished_at>?2 AND docs_refused>0 AND docs_failed=0
            AND metrics_version=1 AND ${retainedOmission}
          ORDER BY finished_at DESC, rowid DESC LIMIT 1`)
          .bind(source.name, Number.isFinite(sweepMs) ? sweepMs : 0).first();
        if (held && (source.kind === "calendar" || parseProviderWithheldReason(held.refusal_reason, "gmail", held.docs_refused))) run = held;
      }
    } catch {
      return { gaps: assessment.gaps, unavailable: true, counts: assessment.counts, sources: [] };
    }
    // Accepted work proves delivery of that page, not the unread tail. A
    // bounded/flush-only pass cannot borrow a prior sweep to certify current
    // figures while newer corrections may still be waiting in the database.
    const unread = latestUnread || parseUnreadInputs(run?.refusal_reason);
    // Only the walk that established this folder's completed sweep can
    // confine its warning to the records carrying the missing page marks.
    const storedPartial = storedWithMissingParts(source.kind, unread) &&
      source.last_complete_sweep_at && timestampMs(source.last_complete_sweep_at) === timestampMs(run?.finished_at) &&
      onlyPartlyRead(source.kind, { ...run, unread_inputs: unread });
    if (unread && !storedPartial) {
      const detail = (source.kind === "gmail" ? gmailUnreadOwnerCopy : unreadInputsOwnerCopy)(unread);
      assessment.gaps.push({ type: "history_unproven", reason_code: "unread_inputs", source: source.name,
        detail, missing: `${detail} The unread contents may contain additional facts or corrections; their effect on this answer is unknown.`,
        remedy: unreadInputsRemedy(unread) });
    }
    const cloudWaiting = parseLocalCloudWaiting(run?.refusal_reason, source.kind);
    if (cloudWaiting) {
      // This precise missing-evidence line replaces the generic history line
      // for the same folder; waiting must not multiply owner-facing warnings.
      assessment.gaps = assessment.gaps.filter(gap => gap.source !== source.name || gap.type !== "history_unproven");
      assessment.gaps.push({ type: "history_unproven", reason_code: "local_cloud_waiting", source: source.name,
        detail: cloudWaiting.metadata_unavailable
          ? "Some files are not yet available to read, so this answer uses the ones checked on this computer."
          : cloudWaiting.files || cloudWaiting.folders
          ? "Some files are still in the cloud, so this answer uses the ones on this computer."
          : "This answer uses the files checked so far on this computer.",
        missing: "The remaining files in this folder have not been read.",
        remedy: "Make the files you need available on this computer, then load the selected folder again." });
    }
    if (source.kind === "upload") continue;
    if (source.kind === "dropbox" && dropboxGaps > 0) {
      assessment.gaps.push({ type: "history_unproven", reason_code: "dropbox_unread_files", source: source.name,
        detail: `${dropboxGaps} Dropbox file(s) have no readable contents for their saved revision. Readable files remain available; a current folder check does not resolve these omissions.`,
        missing: `${dropboxGaps} Dropbox file(s) were not read. Their named coverage records identify the missing revisions; retained older copies may be out of date.`,
        remedy: "Keep the saved checkpoint, resolve the named unread files and let a later check verify their readable revisions." });
    }
    if (source.kind === "imessage" && Number(run?.metrics_version) >= 1 && Number(run.walk_complete) !== 1) {
      assessment.gaps.push({ type: "coverage_stale", source: source.name,
        detail: "The latest measured Messages capture has not completed its current local walk. Later messages may contain corrections to older figures; their dollar impact is unknown until they are read and delivered.",
        missing: "The Messages rows outside the latest completed walk have not been checked against the answer.",
        remedy: "Leave scheduled capture running until a later receipt confirms the current local walk is complete." });
    }
    if (Number(run?.metrics_version) >= 1 && (Number(run.docs_refused) > 0 || Number(run.docs_failed) > 0 || run.refusal_reason ||
        (source.kind === "dropbox" && (Number(run.walk_complete) !== 1 || run.error)))) {
      const messages = source.kind === "imessage";
      const label = source.kind === "calendar" ? "Calendar" : source.kind === "drive" ? "Google Drive" : source.kind === "dropbox" ? "Dropbox" : "Gmail";
      assessment.gaps.push({ type: "history_unproven", source: source.name,
        detail: messages
          ? "Messages capture can continue, but its latest measured receipt retains unresolved rows or earlier history. Older complete-sweep evidence does not establish current completeness; the missing or stale dollar impact is unknown."
          : `${label}'s saved checks do not prove every omission or failed item was reconciled. An earlier complete read does not prove current completeness; their possible dollar impact is unknown.`,
        missing: messages
          ? "Review the saved capture gaps and reconcile the affected earlier Messages evidence against its originals."
          : `Review the saved ${label} omissions and reconcile missing or retained older records against their originals.`,
        remedy: messages ? "Keep the existing checkpoint and have support review the local capture evidence."
          : "Keep the existing checkpoint, resolve the omitted items and let the next check verify them." });
    }
  }
  const inScope = rows.filter(row => allowedSources === null || allowedSources.includes(row.name));
  const speaking = new Set(assessment.gaps.filter(gap => lateGap(gap) || gap[BESIDE]).map(gap => gap.source));
  const states = includeSources ? await loadStates(env, inScope.filter(row => speaking.has(row.name)).map(row => row.name), now) : new Map();
  return {...assessment,
    sources:inScope
      .map(row => ({name:row.name,...(states.get(row.name) ? {load_state:states.get(row.name)} : {}),kind:row.kind,last_ingest_at:row.last_ingest_at,last_complete_sweep_at:row.last_complete_sweep_at,
        last_saved_at:row.last_saved_at,last_moved_at:row.last_moved_at,expected_refresh_seconds:row.expected_refresh_seconds,stale_reason:row.stale_reason,
        indexing_started_at:row.indexing_started_at ?? activeCustomJobs.get(String(row.name)) ?? null,
        // The items a run left waiting are also in its failed count. Say them once.
        ...(row.content_pending_count > 0 ? {waiting:row.content_pending_count} : {failed:failedCounts.get(row.name) || 0}),
        ...(row.kind === "upload" && !(Number(row.expected_refresh_seconds) > 0) ? {loaded_once:true} : {}),
        ...(row.feed_checked_at ? {feed_checked_at:row.feed_checked_at} : row.feed_saved_at ? {feed_saved_at:row.feed_saved_at} : {})}))};
}

/**
 * A gap about the state of a source opens with the one sentence for that state, as the line in front of a search does.
 * Behind it stands what only the gap knows. Before, one reply called a Drive that waits for its service "stopped updating".
 * An answer is as sure as before: the words "stopped updating" lowered it, and now the gap says so itself.
 */
function sayStates(gaps, sources, timeZone) {
  const labels = lateSourceLabels(sources), when = stateClock(timeZone), rows = new Map(sources.map(row => [row.name, row]));
  for (const gap of gaps) {
    const beside = gap[BESIDE], row = rows.get(gap.source), state = row?.load_state;
    delete gap[BESIDE];
    if (!beside || !state) continue;
    const next = gap.remedy && gap.detail.endsWith(` Next: ${gap.remedy}`) ? `Next: ${gap.remedy}` : "";
    if (/stopped updating/.test(gap.detail)) gap.lowers_confidence = true;
    gap.detail = [stateSentence(state, labels.get(row), row.kind, { when }), state.id === "waits" ? "" : beside, next].filter(Boolean).join(" ");
  }
}

export async function coverageGapReport(env, options = {}) {
  const report = await coverageGapAssessment(env, options);
  sayStates(report.gaps, report.sources || [], env.BRAIN_TIMEZONE);
  return { gaps: report.gaps, unavailable: report.unavailable, ...(options.includeSources ? {sources:report.sources || []} : {}) };
}

/** Aggregate-only freshness for the public health receipt. */
export async function sourceFreshnessCounts(env, { now = Date.now(), includeCauses = false, externalSources = {}, onError, onSize } = {}) {
  try {
    let result;
    try {
      // Counts need the active-job timestamp, not custom API receipt wording.
      // Folding that timestamp into this registry read keeps current-schema
      // public health at one D1 statement even on custom API decision arms.
      result = await env.DB.prepare(sourceFreshnessSql({ includeCustomApiJobs: true })).all();
    } catch (error) {
      if (!missingCustomApiJobsTable(error)) { onError?.(error); return { unavailable: true }; }
      // A partially migrated install has no custom API jobs to preserve. Its
      // bounded compatibility retry keeps every older source classification.
      result = await env.DB.prepare(sourceFreshnessSql()).all();
    }
    onSize?.(result?.meta);
    const cloudFailures = await cloudGoogleRefreshFailures(env);
    const rows = (result?.results || []).map(row => cloudFailures.has(row.name)
      ? { ...row, stale_reason: cloudFailures.get(row.name) } : row);
    if (includeCauses) return sourceHealthProjection(rows, assessCoverageRows, now, externalSources);
    const assessment = assessCoverageRows(rows, { now });
    const { total, stale, unscheduled } = assessment.counts || {};
    if (![total, stale, unscheduled].every((value) =>
      Number.isSafeInteger(value) && value >= 0) || stale + unscheduled > total) {
      return { unavailable: true };
    }
    return { total, stale, unscheduled };
  } catch (error) {
    onError?.(error);
    return { unavailable: true };
  }
}

/** Compatibility helper for callers that only need known gaps. */
export async function coverageGaps(env, options = {}) {
  return (await coverageGapReport(env, options)).gaps;
}

export function sourceRefreshContinuation(source, run, failure, now) {
  const interval = Number(source.expected_refresh_seconds) * 1000;
  const finished = timestampMs(run?.finished_at);
  if (!(interval > 0 && finished <= now && now - finished <= interval * 1.5)) return null;
  if (run.error === "RATE_LIMITED" || (run.error === "INGEST_FAILED" && failure?.checkpoint_readback === "verified" &&
      ["present_preserved", "absent_preserved"].includes(failure.cursor_preservation) &&
      (failure.http_status === 429 || ["rate_limit_exceeded", "user_rate_limit_exceeded"].includes(failure.provider_reason)))) {
    return "rate_limited";
  }
  // A previous run's continuation must never hide a newer incomplete run.
  if (source.kind === "gmail" && !run.error && run.run_id &&
      Number(run.walk_complete) === 0 && Number(run.metrics_version) === 1 &&
      run.docs_failed === 0 && Number.isSafeInteger(run.docs_refused) && run.docs_refused >= 0 &&
      source.gmail_ingest_detail?.endsWith(` run_id=${run.run_id}`)) {
    const unread = parseUnreadInputs(run.refusal_reason);
    if (unread && (unread.retrying || unread.reasons.attachment !== unread.count)) return null;
    const withheld = parseProviderWithheldReason(run.refusal_reason, "gmail", run.docs_refused);
    if (run.docs_refused ? withheld?.reasons.credential_detected !== run.docs_refused
      : unreadInputsPrevious(run.refusal_reason)) return null;
    if (source.gmail_ingest_detail.includes(`; more_history=1; withheld_for_secrets=${run.docs_refused} `)) return "catching_up";
    if (source.gmail_ingest_detail.includes("; saved_mail_check=1 ") &&
        (!run.docs_refused || source.gmail_ingest_detail.includes(`; withheld_for_secrets=${run.docs_refused}; saved_mail_check=1 `))) return "checking_saved_mail";
  }
  return null;
}

// Presentation only. Require the same matched, incomplete receipt as the
// continuation, and date the head check from its start, not a later save.
function olderMailWaiting(detail,run) {
  if (!run?.run_id || run.error || !run.finished_at || run.metrics_version !== 1 || run.docs_failed !== 0 ||
      Number(run.walk_complete) !== 0 || !detail?.endsWith(` run_id=${run.run_id}`) || !detail.includes("; more_history=1;")) return 0;
  const count = Number(/; older_waiting=([1-9]\d{0,14}); /u.exec(detail)?.[1]);
  return Number.isSafeInteger(count) ? count : 0;
}

function newestMailCheck(source, run, continuation) {
  const count = continuation === "catching_up" && olderMailWaiting(source.gmail_ingest_detail,run);
  const waiting = count ? {gmail_older_waiting:count} : {};
  if (continuation === "catching_up" && source.gmail_ingest_detail?.includes("; storage_wait=1; unreadable="))
    return { gmail_storage_wait: true };
  if (continuation !== "catching_up" || run.docs_refused !== 0 ||
      !source.gmail_ingest_detail?.includes("; newest_mail=1; unreadable=")) return waiting;
  if (source.gmail_ingest_detail.includes("; newest_check=")) {
    const started = /; newest_check=([^;]+); newest_mail=1;/u.exec(source.gmail_ingest_detail)?.[1];
    if (!started || inventoryTimestamp(started) !== started || Date.parse(started) > timestampMs(run.started_at)) return waiting;
    return { ...waiting, gmail_newest_checked_at: started };
  }
  if (!(run.docs_added + run.docs_updated > 0)) return waiting;
  return { ...waiting, gmail_newest_checked_at: inventoryTimestamp(run.started_at) };
}

// Help's successful observation may live outside generic sync_runs. Join exact
// source and kind; a newer failed ingest timestamp is never a success receipt.
async function successfulSourceObservations(env, rows, now) {
  const observations = new Map();
  const keep = (name, kind, value) => {
    const time = timestampMs(value);
    if (!rows.some(row => row.name === name && row.kind === kind) || !Number.isFinite(time) || time > now) return;
    const prior = observations.get(name);
    if (!prior || time > Date.parse(prior)) observations.set(name, new Date(time).toISOString());
  };
  if (rows.some(row => row.kind === 'custom_api')) {
    try {
      const result = await env.DB.prepare(`SELECT a.source,a.last_success_at FROM custom_api_schedule_state a
        JOIN custom_api_jobs j ON j.source=a.source AND j.verified_at=a.last_success_at AND j.status='verified'
        JOIN custom_api_current_jobs c ON c.source=j.source AND c.job_id=j.job_id
        WHERE json_extract(j.stats_json,'$.refused_rows')=0`).all();
      for (const row of result.results ?? []) keep(row.source, 'custom_api', row.last_success_at);
    } catch { /* Older or unavailable receipt stores leave success unproven. */ }
  }
  try {
    const result = await env.DB.prepare('SELECT source,kind,last_success_at FROM refresh_sources WHERE last_success_at IS NOT NULL').all();
    for (const row of result.results ?? []) keep(row.source, row.kind, row.last_success_at);
  } catch { /* No generic run is invented when cloud observations are unavailable. */ }
  return observations;
}

// Bank feeds and store jobs publish their checks directly. Cloud Calendar
// and Outlook can also finish without writing a document sync run.
function registryCheck(row, run, now) {
  const at = timestampMs(row.last_ingest_at);
  if (!Number.isFinite(at) || at > now) return null;
  if (["bank_activity", "custom_api"].includes(row.kind) ||
      (!run && ["calendar", "microsoft"].includes(row.kind))) return new Date(at).toISOString();
  // A retry can replace a run under the same ID. Never let its timestamp
  // alone validate an invalid terminal receipt.
  if (timestampMs(row.last_walk_at) !== at) return null;
  return at < timestampMs(run?.started_at) ? new Date(at).toISOString() : null;
}

// A recording delivery never proves a rolling reconciliation. Preserve an
// explicit error, retirement or review even when a prior check is recent.
function zoomObservation(row, status, state) {
  if (row.name !== "zoom" || row.kind !== "zoom" || !status ||
      ["broken", "review", "indexing", "unregistered"].includes(state)) return null;
  if (status.state === "checked") return { state: "ok", reason: "Meeting recordings were checked for changes." };
  if (status.state === "stale") return { state: "stale", reason: "The check for meeting recordings is overdue." };
  if (status.state === "not_configured" && !status.last_check_at) return null;
  return { state: "review", reason: "The latest check for meeting recordings is unconfirmed." };
}

// The owner status question must not force a full corpus or chunk census.
// Start with the newest indexed dates, then discard hidden and unreliable
// records. A source outside this window gets no date, never an ingest proxy.
export async function recentSourceItemDates(env) {
  const result = await readWithCustomApiVisibility(env, async present => env.DB.prepare(`
    WITH recent AS MATERIALIZED (
      SELECT rowid AS id FROM documents INDEXED BY idx_documents_date ORDER BY document_date DESC LIMIT 5000
    )
    SELECT d.source, MAX(${mailArrivalSql}) AS newest FROM recent
      CROSS JOIN documents d ON d.rowid=recent.id
      WHERE d.deleted_at IS NULL AND d.date_reliable=1 AND typeof(d.document_date)='integer'
        AND d.document_date BETWEEN -62135596800000 AND 253402300799999${customApiVisibilitySql("d", present)}
      GROUP BY d.source`).all(), { probe: false });
  return new Map((result.results || []).map(row => [row.source, inventoryTimestamp(row.newest)]));
}

/**
 * What the judge of a source has to know and no source row says. The Brain loads cloud Outlook and its calendar
 * once a day itself, without a schedule in their rows. No computer has to be on for a source that it loads itself.
 * And a source that has nothing yet is only late when it was connected some days ago.
 */
async function loadPlans(env, rows, now) {
  const plans = { cloud: new Map(), connected: new Map() };
  const read = async (sql, keep) => { try { for (const row of (await env.DB.prepare(sql).all()).results ?? []) keep(row); } catch { /* Then the row alone decides. */ } };
  if (rows.some(row => row.kind === "microsoft" && !(Number(row.expected_refresh_seconds) > 0) || !(timestampMs(row.last_ingest_at) > now - 2 * 86400000))) {
    await read("SELECT source,kind,last_attempt_at FROM refresh_sources WHERE mode='cloud'", row => plans.cloud.set(row.source, row));
  }
  if (rows.some(row => row.registered !== 0 && !row.setup_issue && !row.last_ingest_at && !row.last_saved_at && !row.last_moved_at)) {
    await read("SELECT name,created_at FROM sources WHERE last_ingest_at IS NULL LIMIT 500", row => plans.connected.set(row.name, row.created_at));
  }
  return plans;
}

/**
 * The state of each source for the readers that have rows of their own (the source inventory, the lines in front of
 * a search). They take it from the one report, so they cannot judge a source in another way. Unknown when the report
 * cannot be read: then those readers say less, and never something else.
 */
export async function loadStates(env, names, now, known = {}) {
  // D1 binds at most 100 values.
  const report = names.length ? await freshnessReport(env, { ...known, now, sourceNames: names.length <= 90 ? names : null, includeStorageCounts: false }).catch(() => null) : null;
  return new Map((report?.sources ?? []).map(source => [source.name, source.load_state]));
}

/** Source status for health views and bounded, supplemental answer metadata.
 * `attachments` counts what could not be read in the saved mail. An answer has no time for that and only says that there is some. */
export async function freshnessReport(env, { now = Date.now(), sourceNames = null, includeStorageCounts = true, zoomCounts,
  attachments = sourceNames ? null : readUnreadAttachments } = {}) {
  if (sourceNames?.length === 0) return { sources: [] };
  const sourceCount = sourceNames?.length || 0;
  const readAll = sql => {
    const statement = env.DB.prepare(sql);
    return (sourceCount ? statement.bind(...sourceNames) : statement).all();
  };
  let rows;
  let storageCountsUnavailable = !includeStorageCounts;
  const readRows = async (withStorageCounts) => {
    const read = async (includeGmailOmissions, includeCurrentCustomApi) => {
      const result = await readAll(sourceFreshnessSql({ ordered: true, includeDetails: true,
        includeStorageCounts: withStorageCounts, includeGmailOmissions, includeGmailSetAside: true, includeCurrentCustomApi, sourceCount }));
      if (result?.success === false || !Array.isArray(result?.results)) throw new Error('source freshness read unavailable');
      return result.results;
    };
    const readWithVisibility = (includeGmailOmissions) => withStorageCounts
      ? readWithCustomApiVisibility(env, present => read(includeGmailOmissions, present), { probe: false })
      : read(includeGmailOmissions, false);
    try {
      return await readWithVisibility(true);
    } catch (error) {
      if (!missingCoverageRunColumns(error)) throw error;
      return readWithVisibility(false);
    }
  };
  try {
    rows = await readRows(includeStorageCounts);
  } catch {
    if (!includeStorageCounts) return { sources: [], unavailable: true };
    // The document inventory is supplemental. Keep the registry and its
    // actionable refresh receipts readable when storage counts are unavailable.
    storageCountsUnavailable = true;
    try {
      rows = await readRows(false);
    } catch {
      return { sources: [], unavailable: true };
    }
  }
  rows = await attachGoogleContentCounts(env, rows);
  // One number for every view. While a new load runs, or after one that failed, the last finished load still knows what
  // it found. A read that fails makes no zero and never costs the report.
  const [unreadMail, lastLoads] = attachments && rows.some(row => row.kind === "gmail")
    ? await Promise.all([attachments, savedSources].map(async read => { try { return await read(env, now); } catch { return null; } })) : [];
  let customConfig;
  let setupIssue;
  try {
    if (!sourceCount) customConfig = customApiConfigFromEnv(env);
  } catch (error) {
    setupIssue = error.code;
  }
  const customSource = customConfig && rows.find((row) =>
    row.name === customConfig.source && Number(row.registered) !== 0);
  if (customApiSourceNameClashes(customSource)) setupIssue = "CONFIG_SOURCE_NAME_CLASH";
  const activeCustomJobs = await activeCustomApiJobStarts(env, rows);
  const customApiReceipts = await currentCustomApiReceipts(env, rows);
  if (customConfig && !customSource) {
    const event = await env.DB.prepare(
      "SELECT detail FROM source_events WHERE source_name=?1 ORDER BY id DESC LIMIT 1"
    ).bind(customConfig.source).first();
    if (event?.detail === "CONFIG_SOURCE_IDENTITY_UNVERIFIED") setupIssue = event.detail;
  }
  if (setupIssue) {
    // Setup can fail before a source is registered. Report it without assigning
    // the failed setup or its status to a different connector's registry row.
    rows = [...rows, {
      name: customConfig ? `${customConfig.source} (custom API setup)` : "custom API setup",
      kind: "custom_api", status: "error", stale_reason: setupIssue, setup_issue: true,
    }];
  }
  const cloudFailures = await cloudGoogleRefreshFailures(env, sourceNames);
  const retries = rows.some(s => ['gmail','microsoft','calendar'].includes(s.kind))
    ? await retryCounts(env).catch(() => new Map()) : new Map();
  const sourceSuccesses = await successfulSourceObservations(env, rows, now);
  const zoomStatus = rows.some(s => s.name === "zoom" && s.kind === "zoom")
    ? zoomCounts ?? await zoomSourceStatus(env, { now }).catch(() => null) : null;
  const latestRuns = new Map();
  try {
    let result;
    // Current source receipts store Unix milliseconds. Older integrations can
    // have ISO text in the same columns. SQLite julianday(integer) reads a
    // day number and would silently lose every current success receipt.
    const runTime = column => `CASE WHEN typeof(${column}) IN ('integer','real') THEN ${column}
      ELSE unixepoch(${column},'subsec')*1000 END`;
    const started = runTime("started_at");
    const finished = runTime("finished_at");
    // A measured walk can still lack its provider boundary. A check cannot
    // be later than the observation actually committed by the receipt route.
    const registered = runTime("registry.last_ingest_at");
    const lastGood = `strftime('%Y-%m-%dT%H:%M:%fZ',
      MAX(CASE WHEN walk_complete=1 AND metrics_version=1 AND docs_failed=0 AND error IS NULL
        AND (${finished})>=(${started}) AND round(${finished})<=round(${registered}) THEN (${finished}) END)
      OVER (PARTITION BY source)/1000.0,'unixepoch') AS last_good_run_at,
      MAX(CASE WHEN ${goodLoadSql('sr', `round(${registered})`, 'registry.kind')} THEN sr.finished_at END) OVER (PARTITION BY source) AS last_load_run_at`;
    const selectedRuns = freshnessSourceFilter('sr.source', sourceCount, 'WHERE');
    const currentRunSql =
      `SELECT run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
              docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
              confirmed_from,confirmed_through,target_from,target_through,refusal_reason,error,
              failure_evidence,last_good_run_at,last_load_run_at
         FROM (
           SELECT sr.*,
                  ${lastGood},
                  ROW_NUMBER() OVER (PARTITION BY source ORDER BY (${started}) DESC, run_id DESC) AS source_rank
             FROM sync_runs sr LEFT JOIN sources registry ON registry.name=sr.source${selectedRuns}
         )
        WHERE source_rank=1`;
    const coverageRunSql =
      `SELECT source,lane,started_at,finished_at,walk_complete,files_seen,
              docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
              confirmed_from,confirmed_through,target_from,target_through,refusal_reason,error,last_good_run_at,last_load_run_at
         FROM (
           SELECT sr.*,
                  ${lastGood},
                  ROW_NUMBER() OVER (PARTITION BY source ORDER BY (${started}) DESC, run_id DESC) AS source_rank
             FROM sync_runs sr LEFT JOIN sources registry ON registry.name=sr.source${selectedRuns}
         )
        WHERE source_rank=1`;
    const legacyRunSql =
      `SELECT source,lane,started_at,finished_at,walk_complete,files_seen,
              docs_added,docs_updated,docs_unchanged,refusal_reason,error
         FROM (
           SELECT sr.*,
                  ROW_NUMBER() OVER (PARTITION BY source ORDER BY (${started}) DESC, run_id DESC) AS source_rank
             FROM sync_runs sr${selectedRuns}
         )
        WHERE source_rank=1`;
    try {
      result = await readAll(currentRunSql);
    } catch (error) {
      if (missingFailureEvidenceColumn(error)) {
        try {
          // Schema 38 remains readable while migration 0040 is pending. The
          // missing evidence is unknown; all existing coverage counters and
          // ranges keep their exact same-run meaning.
          result = await readAll(coverageRunSql);
        } catch (coverageError) {
          if (!missingCoverageRunColumns(coverageError)) throw coverageError;
          result = await readAll(legacyRunSql);
        }
      } else if (missingCoverageRunColumns(error)) {
        result = await readAll(legacyRunSql);
      } else {
        throw error;
      }
    }
    for (const run of result?.results || []) {
      if (typeof run?.source === "string" && run.source) latestRuns.set(run.source, run);
    }
  } catch (error) {
    // Legacy or partially migrated installs still receive the older freshness
    // view. Coverage falls back to unknown instead of breaking the whole read.
    if (!missingSyncRunsTable(error)) throw error;
  }
  let signIns = new Map(), signInsUnavailable = false;
  if (rows.some(row => signInProvider(row.kind))) {
    try { signIns = await sourceSignIns(env); }
    catch { signInsUnavailable = true; }
  }
  const labels = sourceStatusLabels(rows);
  const feeds = new Map();
  for (const row of rows) if (!sourceRetirementState(row).retired) {
    feeds.set(row.name, await loadProgress(env, row, now));
    Object.assign(row, feeds.get(row.name));
  }
  const plans = await loadPlans(env, rows, now);
  // Kinds we can refresh without the client's machine being on.
  return {
    ...(storageCountsUnavailable ? { storage_counts_unavailable: true } : {}),
    ...(signInsUnavailable ? { provider_signin_unavailable: true } : {}),
    sources: rows.map((s) => {
      const unregistered = s.registered === 0 || s.registered === false || String(s.registered) === "0";
      const last = s.last_ingest_at ? Date.parse(s.last_ingest_at) : NaN;
      const expected = Number(s.expected_refresh_seconds) || null;
      const automatable = AUTOMATABLE_SOURCE_KINDS.has(String(s.kind));
      const retirement = sourceRetirementState(s);
      const latestRun = latestRuns.get(s.name) || null;
      // A mailbox has one clock for its last good load, here and in the mail list.
      const load = ["gmail", "imap", "microsoft"].includes(s.kind) && !unregistered ? mailLoad({ run: latestRun?.last_load_run_at,
        whole: 1, cloud: sourceSuccesses.get(s.name), ingest: s.last_ingest_at, cursor: s.cursor_updated_at }, now) : null;
      const effectiveIndexingStartedAt = s.indexing_started_at ?? activeCustomJobs.get(String(s.name)) ?? null;
      const arrivals = sourceArrivals({ ...s, indexing_started_at: effectiveIndexingStartedAt,
        ...(load?.proven ? { last_ingest_at: Math.max(load.proven, timestampMs(s.last_ingest_at) || 0) } : {}) }, now, cloudFailures.get(s.name) ?? s.stale_reason);
      const days = arrivals.newest === null ? null : Math.floor((now - arrivals.newest) / 86400000);
      // The full check is late, but records do come in or a run got something done.
      const checkLate = !unregistered && !retirement.retired && expected !== null &&
        (arrivals.full === null || (now - arrivals.full) / 1000 > expected * 1.5);
      const stillArriving = arrivals.arriving && checkLate;
      const customApiReceipt = customApiReceipts.get(String(s.name)) || null;
      const customApiRefusedRows = customApiReceipt?.refusedRows || 0;
      const operational = operationalFreshness({
        ...s,
        indexing_started_at: effectiveIndexingStartedAt,
        custom_api_refused_rows: customApiRefusedRows,
        custom_api_issue_code: customApiReceipt?.issueCode || null,
        custom_api_display_name: customApiReceipt?.displayName || null,
      }, now);
      // The last sign of life after that check, also of a source that has stopped since. Without a
      // schedule no check is late, but one that failed leaves the date of the full one behind too.
      const lastArrival = (checkLate || !unregistered && !retirement.retired && expected === null && operational.state === "broken") &&
        arrivals.newest > (arrivals.full ?? 0) ? inventoryTimestamp(arrivals.newest) : null;
      let state = unregistered ? "unregistered" : "ok";
      let reason = unregistered ? "the source registry entry is missing" : operational.reason;
      if (!unregistered && retirement.retired) {
        state = "manual";
        reason = `historical: kept and searchable, not refreshed (retired by the owner on ${retirement.retiredAt.slice(0, 10)})`;
      } else if (!unregistered && operational.state) state = operational.state;
      else if (!unregistered && !expected) {
        state = automatable ? "unscheduled" : "manual";
        if (s.kind === "upload") reason = `not watched; changes only when files are loaded again; ${Number.isFinite(last) ? `last loaded ${new Date(last).toISOString().slice(0, 10)}` : "no files loaded yet"}`;
        else reason = `no refresh scheduled; ${Number.isFinite(last) ? `last read ${new Date(last).toISOString().slice(0, 10)}` : "no read recorded"}`;
      }
      else if (stillArriving) { state = "indexing"; reason = "new records do come in; the full check is not finished"; }
      else if (!unregistered && !Number.isFinite(last)) state = "never_synced";
      else if (!unregistered && (now - last) / 1000 > expected * 1.5) state = "stale";
      const zoom = !retirement.retired && zoomObservation(s, zoomStatus, state);
      if (zoom) ({ state, reason } = zoom);
      // Store pulls use source_events, independently of document sync_runs.
      const lastAttempt = timestampMs(s.kind === "custom_api" ? s.custom_api_attempt_at : latestRun?.started_at);
      const lastFailure = latestRun?.error
        ? parseStoredSourceFailureEvidence(latestRun.failure_evidence, {
            status: "error", kind: s.kind,
            metricsVersion: Number(latestRun.metrics_version) === 1 ? 1 : 0,
            measuredDocsFailed: Number(latestRun.metrics_version) === 1 ? latestRun.docs_failed : null,
            measuredDocsRefused: latestRun.docs_refused,
          }) : null;
      const attention = !unregistered && !retirement.retired && s.kind === "drive" &&
        s.status === "error" && s.stale_reason === "INGEST_FAILED"
        ? driveFileAttentionPresentation(lastFailure, latestRun, now, expected || 86400) : null;
      if (attention) { state = attention.state; reason = attention.reason; }
      const cloudFailure = cloudFailures.get(s.name);
      const refreshFailure = cloudFailure === "INGEST_FAILED" && operational.state === "broken" && s.stale_reason
        ? normalizeSourceReceiptIssueCode(s.stale_reason)
        : cloudFailure || latestGoogleRefreshFailure(s, latestRun);
      if (refreshFailure && !unregistered && !retirement.retired && !attention && state !== "review" &&
          (cloudFailure || state !== "indexing")) {
        state = "broken";
        reason = sourceReceiptOwnerMessage(refreshFailure);
      }
      const repairAction = googleRefreshRecovery(s.kind, state, refreshFailure || s.stale_reason, lastFailure);
      const gmailSetAside = gmailSetAsideFields(parseGmailSetAside(s.gmail_set_aside));
      const withheld = parseProviderWithheldReason(latestRun?.refusal_reason, s.kind, latestRun?.docs_refused);
      if (!unregistered && !retirement.retired && !operational.state && s.status === "ready" &&
          latestRun && Number(latestRun.walk_complete) === 1 && !latestRun.error && latestRun.docs_failed === 0 &&
          Number.isFinite(last) && timestampMs(latestRun.finished_at) === last) {
        const setAsideCopy = withheld && providerSetAsideOwnerCopy({ docs_withheld: withheld.count, withheld_reasons: withheld.reasons });
        reason = `ran ${new Date(last).toISOString()}${setAsideCopy ? `; ${setAsideCopy}` : ""}`;
      }
      const redirects = customApiEndpointStatus(s);
      if (state === "ok" && gmailSetAside.gmail_set_aside_count) {
        reason = `ok, ${gmailSetAside.gmail_set_aside_count} set aside`;
      }
      if (state === "broken" && redirects?.redirect_address) reason = customApiRedirectMessage(redirects.redirect_address);
      if (redirects?.endpoint_moves) reason = [reason, ...redirects.endpoint_moves.map(customApiMoveMessage)].filter(Boolean).join(" ");
      if (!storageCountsUnavailable && Number.isSafeInteger(s.stored_documents)) {
        const storage = s.stored_documents === 0 ? 'No records are stored for this source.'
          : `${s.stored_documents} stored ${s.stored_documents === 1 ? 'record' : 'records'}. ${s.text_documents} ${s.text_documents === 1 ? 'has' : 'have'} text available to search.`;
        reason = [reason, storage].filter(Boolean).join(' ');
      }
      if (s.name === 'outlook' && s.kind === 'microsoft' && s.stale_reason === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ') reason = [reason, OUTLOOK_ATTACHMENT_NOTE].filter(Boolean).join(' ');
      const providerCode = parseStoredHelpProvider(helpProviderForSource(s.kind), latestRun?.failure_evidence)?.code;
      // Bank activity has no document run. Its receipt holds the slowest
      // connection's last successful sync, as the source inventory reads it.
      const successfulTimes = [latestRun?.last_good_run_at, sourceSuccesses.get(s.name),
        s.kind === "bank_activity" ? s.last_ingest_at : null]
        .map(timestampMs).filter(time => Number.isFinite(time) && time <= now);
      const successfulAt = successfulTimes.length ? new Date(Math.max(...successfulTimes)).toISOString() : null;
      const signIn = signIns.get(s.name);
      const needsSignIn = signIn?.needsYou && !unregistered && !retirement.retired;
      if (needsSignIn) { state = 'needs_you'; reason = signInCopy(signIn.detail.provider); }
      const report = {
        name: s.name, kind: s.kind, state,
        ...(s.stale_reason===GOOGLE_CONTENT_PENDING?{content_pending_count:s.content_pending_count,continuation:"catching_up"}:{}),
        reason_code: needsSignIn ? 'AUTH_EXPIRED' : refreshFailure || s.stale_reason || latestRun?.error || (state === "ok" ? "CHECK_OK" : "NOT_RECORDED"),
        ...(repairAction ? { repair_action: repairAction } : {}),
        ...(cloudFailure && repairAction ? { refresh_mode: "cloud" } : {}),
        ...(signIn ? { sign_in: signIn.detail } : {}),
        ...(needsSignIn ? { reconnect_url: reconnectUrl(signIn.detail.provider) } : {}),
        ...(providerCode ? { provider_error_code: providerCode } : {}),
        ...redirects,
        // Null is a real, owner-only unassigned state for registered sources.
        // Unregistered is distinguished by `state`; ownerSystemStatus converts
        // both into explicit public states without exposing this raw slug.
        zone: typeof s.zone === "string" && s.zone.trim() ? s.zone.trim() : null,
        source_status: String(s.status || "").toLowerCase() === "ready" && customApiRefusedRows > 0
          ? "ready_with_warnings"
          : String(s.status || "") || null,
        ...(attention ? { drive_partial_failed_count: latestRun.docs_failed } : {}),
        refused_rows: customApiRefusedRows,
        failed_documents: latestRun?.metrics_version === 1 ? latestRun.docs_failed : null,
        documents: storageCountsUnavailable ? null : s.stored_documents ?? Number(s.document_count || 0),
        ...(storageCountsUnavailable ? { documents_with_searchable_text: null }
          : Number.isSafeInteger(s.text_documents) ? { documents_with_searchable_text: s.text_documents } : {}),
        days_since_ingest: days,
        ...(lastArrival ? { last_arrival_at: lastArrival } : {}),
        // The search reply calls this one stopped. No other place may say that it still loads.
        ...(checkLate && arrivals.quiet && !zoom ? { quiet: true } : {}),
        ...(stillArriving ? { still_arriving: arrivals.coming ? "saving" : arrivals.running ? "running" : "checking",
          last_saved_at: inventoryTimestamp(arrivals.saved), last_moved_at: inventoryTimestamp(arrivals.moved) } : {}),
        expected_every_days: expected ? Math.max(1, Math.round(expected / 86400)) : null,
        // A failed or legacy run cannot advance this successful-run observation.
        last_attempt_at: Number.isFinite(lastAttempt) && lastAttempt <= now
          ? new Date(lastAttempt).toISOString() : null,
        last_attempt_code: !latestRun?.error ? null :
          SOURCE_RECEIPT_ISSUE_CODES.includes(latestRun.error) ? latestRun.error : "other",
        last_attempt_refused: latestRun?.metrics_version === 1 ? latestRun.docs_refused : null,
        last_good_run_at: successfulAt,
        ...(load?.at ? { last_load_at: inventoryTimestamp(load.at) } : {}),
        last_check_at: zoom ? zoomStatus.last_check_at : stillArriving && !arrivals.running && arrivals.moved !== null || load?.proven
          ? inventoryTimestamp(Math.max(stillArriving && !arrivals.running ? arrivals.moved ?? 0 : 0, load?.proven ?? 0,
            timestampMs(registryCheck(s, latestRun, now) || successfulAt) || 0))
          : registryCheck(s, latestRun, now) || successfulAt,
        newest_item_at: inventoryTimestamp(s.newest_item_at),
        last_complete_sweep_at: s.last_complete_sweep_at || null,
        indexing_started_at: Number.isFinite(timestampMs(effectiveIndexingStartedAt))
          ? new Date(timestampMs(effectiveIndexingStartedAt)).toISOString()
          : null,
        hours_indexing: operational.indexingMs === null
          ? null
          : Math.floor(operational.indexingMs / 3600000),
        reason,
        ...(s.setup_issue ? { setup_issue: true } : {}),
        ...(s.kind === "gmail" && latestRun?.error === "AUTH_EXPIRED" ? { issue_code: "AUTH_EXPIRED" } : {}),
        ...(s.kind === "custom_api" && Object.hasOwn(CUSTOM_API_CONFIG_REASONS, s.stale_reason)
          ? { issue_code: s.stale_reason } : {}),
        automatable,
      };
      const continuation = ["ok", "stale", "broken", "review", "never_synced"].includes(state)
        ? sourceRefreshContinuation(s, latestRun, lastFailure, now) : null;
      // A failed run updates freshness, but carries no new omission evidence.
      const unreadable = s.gmail_unreadable_count;
      const projected = {
        ...report,
        ...gmailSetAside,
        // The full status answer reads the source, not the short sentence.
        // Pass the same validated counts, never names or a raw receipt.
        ...(withheld?.reasons.drive_file_old_word ? { docs_withheld:withheld.count, withheld_reasons:withheld.reasons } : {}),
        ...localCloudWaitingFields(latestRun?.refusal_reason, s.kind),
        ...unreadInputsFields(latestRun?.refusal_reason),
        ...(s.kind === "gmail" ? { unread_attachments: attachmentCount(unreadMail?.of(s.name) ?? null,
          parseUnreadInputs(lastLoads ? lastLoads.get(s.name)?.last_reason : latestRun?.refusal_reason), parseGmailSetAside(s.gmail_set_aside)?.reasons) } : {}),
        ...(Number.isSafeInteger(unreadable) && unreadable > 0 ? { gmail_unreadable_count: unreadable } : {}),
        ...(s.kind === "gmail" && latestRun?.run_id && !latestRun.error &&
          Number(latestRun.walk_complete) === 1 && Number(latestRun.metrics_version) === 1 &&
          latestRun.docs_failed === 0 && latestRun.docs_refused === 0 &&
          timestampMs(latestRun.finished_at) === last && s.status === "ready"
          ? { gmail_verified_run_id: latestRun.run_id } : {}),
        last_failure: lastFailure,
        ...feeds.get(s.name),
        ...(state === "broken" && !cloudFailure ? gmailRetryFields(s, latestRun, lastFailure, now) : {}),
        ...(continuation ? { continuation } : {}),
        ...newestMailCheck(s, latestRun, continuation),
        ...(continuation === "rate_limited"
          ? { retry_observed_at: new Date(timestampMs(latestRun.finished_at)).toISOString() } : {}),
        coverage: sourceCoverageFromEvidence({
          ...report,
          ...(continuation ? { continuation } : {}),
          // Overdue display must not promote a held source's evidence state.
          state: attention ? "review" : report.state,
          live_updates_current: attention?.state === 'review',
          ...(stillArriving ? { continuation: "catching_up", last_arrival_at: inventoryTimestamp(arrivals.running ? arrivals.moved : arrivals.newest) } : {}),
          last_ingest_at: s.last_ingest_at || null,
          expected_every_days: expected ? Math.max(1, Math.round(expected / 86400)) : null,
        }, {
          latestRun,
          // Per-source outbox counts would scan a large derived queue on every
          // owner read. Keep this unknown until priority lanes materialize a
          // cheap aggregate; ownerSystemStatus settles it conservatively from
          // the exact whole-brain visibility check.
          projectionPending: null,
        }),
      };
      // Keep the current state vocabulary. A completed page can still have
      // individual unread items. Never add two counts of the same hold.
      if (retries.has(s.name)) projected.item_retries = retries.get(s.name);
      const waiting = projected.item_retries || (zoom && zoomStatus.unidentified);
      if (waiting) projected.content_pending_count = Math.max(projected.content_pending_count || 0, waiting);
      const zoomChecked = zoom ? timestampMs(zoomStatus.last_check_at) || null : null;
      const load_state = judgeSource(projected, zoomChecked ? { full: zoomChecked, saved: null, moved: null, newest: zoomChecked, arriving: false } : arrivals, {
        now, rhythm: expected ? expected * 1000 : zoom || plans.cloud.get(s.name)?.kind === "microsoft" ? 86400000 : null, cloud: plans.cloud.has(s.name),
        checked: zoom ? null : timestampMs(successfulAt), attempted: plans.cloud.get(s.name)?.last_attempt_at,
        open: timestampMs(effectiveIndexingStartedAt), created: plans.connected.get(s.name), timeZone: env.BRAIN_TIMEZONE });
      if (load_state) projected.load_state = load_state;
      // sync_runs uses millisecond clocks; normalize only this owner projection.
      const ownerFileCheck = lastFailure?.error_class === "file_attention" && latestRun
        ? driveFileAttentionPresentation(lastFailure, { ...latestRun,
            started_at: Number.isFinite(timestampMs(latestRun.started_at)) ? new Date(timestampMs(latestRun.started_at)).toISOString() : null,
            finished_at: Number.isFinite(timestampMs(latestRun.finished_at)) ? new Date(timestampMs(latestRun.finished_at)).toISOString() : null,
          }, now, expected || 86400) : null;
      return { ...projected, owner_status: ownerSourceStatus({ ...projected,
        only_partly_read: onlyPartlyRead(s.kind, { ...latestRun, ...unreadInputsFields(latestRun?.refusal_reason) }),
        ...(zoom ? { checked_at: zoomStatus.last_check_at, unidentified: zoomStatus.unidentified } : {}),
        ...(ownerFileCheck?.state === "review" ? { checked_at: new Date(timestampMs(latestRun.finished_at)).toISOString() } : {}),
        ...(withheld ? { docs_withheld: withheld.count, withheld_reasons: withheld.reasons } : {}),
      }, { now, label: labels.get(s) }) };
    }),
  };
}

/**
 * A bounded, owner-only inventory of the source evidence D1 actually holds.
 *
 * One SELECT produces the complete snapshot so paging never combines the
 * registry from one moment with document counts from another. This query is
 * intentionally read-only: callers can safely run it during Optimize without
 * changing a source receipt, sync cursor, corpus row, or credential record.
 *
 * The inventory reports only fields the current schema can prove. It does not
 * infer people, entities, tax years, or financial coverage from a source name.
 */
export const SOURCE_INVENTORY_MAX_ROWS = 10_000;

export const SOURCE_RECOVERY_MAX_PAGE_SIZE = 250;

const SOURCE_PROVIDER_BY_KIND = Object.freeze({
  calendar: "google",
  drive: "google",
  dropbox: "dropbox",
  gmail: "google",
  hubspot: "hubspot",
  imessage: "apple",
  microsoft: "microsoft",
  notion: "notion",
  "owner-notes": "local",
  plaid: "plaid",
  qbo: "intuit",
  quickbooks: "intuit",
  slack: "slack",
  upload: "local",
  whatsapp: "meta",
  zoom: "zoom",
  "iphone-backup": "apple",
});

const SAFE_SCOPE_FIELDS = Object.freeze([
  "calendar_ids",
  "channel_ids",
  "drive_ids",
  "exclude",
  "folder_ids",
  "include",
  "label_ids",
  "root_folder_ids",
  "roots",
  "since",
  "site_ids",
  "team_ids",
]);
const ROOT_SCOPE_FIELDS = Object.freeze(["root_folder_ids", "folder_ids", "roots"]);

function maskedSourceScope(value) {
  if (typeof value !== "string" || !value.trim()) {
    return {
      status: "unavailable",
      masked: true,
      format: null,
      recorded_fields: [],
      configured_root_count: null,
    };
  }
  let parsed;
  try { parsed = JSON.parse(value); } catch {
    return {
      status: "partial",
      masked: true,
      format: "opaque",
      recorded_fields: [],
      configured_root_count: null,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "partial",
      masked: true,
      format: "json_non_object",
      recorded_fields: [],
      configured_root_count: null,
    };
  }
  const recordedFields = SAFE_SCOPE_FIELDS.filter((field) => Object.hasOwn(parsed, field));
  const rootFields = ROOT_SCOPE_FIELDS.filter((field) => Object.hasOwn(parsed, field));
  const rootArrays = rootFields.map((field) => parsed[field]);
  const rootsAreCountable = rootArrays.length > 0 && rootArrays.every(Array.isArray);
  return {
    status: recordedFields.length ? (rootsAreCountable || rootFields.length === 0 ? "supported" : "partial") : "partial",
    masked: true,
    format: "json_object",
    recorded_fields: recordedFields,
    configured_root_count: rootsAreCountable
      ? rootArrays.reduce((count, roots) => count + roots.length, 0)
      : null,
  };
}

function coverageStatus(total, covered) {
  if (!total || !covered) return "unavailable";
  return covered === total ? "complete" : "partial";
}

function earliestInventoryTimestamp(entries) {
  const recorded = entries
    .map(([field, value]) => [field, timestampMs(value)])
    .filter(([, millis]) => Number.isFinite(millis))
    .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]));
  if (!recorded.length) return { at: null, evidence: [] };
  const at = recorded[0][1];
  return {
    at: new Date(at).toISOString(),
    evidence: recorded.filter(([, millis]) => millis === at).map(([field]) => field),
  };
}

const PROVENANCE_MARKER_SQL = `CASE WHEN
  d.provenance_receipt_version = 1
  AND d.provenance_receipt_status IN ('complete','partial','unavailable')
  AND (
    (d.provenance_receipt_status = 'complete' AND d.provenance_receipt_reason = 'lineage_and_text_recorded')
    OR (d.provenance_receipt_status = 'partial' AND d.provenance_receipt_reason IN ('text_provenance_unavailable','lineage_unavailable'))
    OR (d.provenance_receipt_status = 'unavailable' AND d.provenance_receipt_reason = 'provenance_unavailable')
  )
  AND length(COALESCE(d.provenance_receipt_digest,'')) = 64
  AND d.provenance_receipt_digest = lower(d.provenance_receipt_digest)
  AND lower(d.provenance_receipt_digest) NOT GLOB '*[^0-9a-f]*'
  AND json_valid(d.meta)
  AND json_type(d.meta,'$.provenance_receipt') = 'object'
  AND json_extract(d.meta,'$.provenance_receipt.version') = d.provenance_receipt_version
  AND json_extract(d.meta,'$.provenance_receipt.status') = d.provenance_receipt_status
  AND json_extract(d.meta,'$.provenance_receipt.reason') = d.provenance_receipt_reason
THEN 1 ELSE 0 END`;

const FAMILY_UID_SQL = `CASE
  WHEN (${PROVENANCE_MARKER_SQL}) = 1
   AND json_valid(d.meta)
   AND json_type(d.meta,'$.family_of') = 'text'
   AND length(json_extract(d.meta,'$.family_of')) > 0
    THEN json_extract(d.meta,'$.family_of')
  WHEN (${PROVENANCE_MARKER_SQL}) = 1
   AND json_valid(d.meta)
   AND json_type(d.meta,'$.part_of') = 'text'
   AND length(json_extract(d.meta,'$.part_of')) > 0
    THEN CASE
      WHEN substr(json_extract(d.meta,'$.part_of'), 1, length(d.source) + 1) = d.source || ':'
        THEN json_extract(d.meta,'$.part_of')
      ELSE d.source || ':' || json_extract(d.meta,'$.part_of')
    END
  ELSE d.doc_uid
END`;

const LINEAGE_SHAPE_SQL = `CASE WHEN
  json_valid(meta)
  AND json_type(meta,'$.evidence_lineage') = 'object'
  AND json_type(meta,'$.evidence_lineage.version') = 'integer'
  AND json_extract(meta,'$.evidence_lineage.version') = 1
  AND json_type(meta,'$.evidence_lineage.kind') = 'text'
  AND json_extract(meta,'$.evidence_lineage.kind') IN ('source_record','derived_record','agent_derived')
  AND NOT EXISTS (
    SELECT 1 FROM json_each(json_extract(meta,'$.evidence_lineage')) lineage_field
     WHERE lineage_field.key NOT IN ('version','kind','root_ids')
  )
  AND (
    json_type(meta,'$.evidence_lineage.root_ids') IS NULL
    OR (
      json_type(meta,'$.evidence_lineage.root_ids') = 'array'
      AND json_array_length(json_extract(meta,'$.evidence_lineage.root_ids')) <= 16
      AND NOT EXISTS (
        SELECT 1 FROM json_each(json_extract(meta,'$.evidence_lineage.root_ids')) lineage_root
         WHERE lineage_root.type != 'text'
            OR length(trim(lineage_root.value)) = 0
            OR length(lineage_root.value) > 512
      )
    )
  )
  AND (
    json_extract(meta,'$.evidence_lineage.kind') != 'derived_record'
    OR (
      json_type(meta,'$.evidence_lineage.root_ids') = 'array'
      AND json_array_length(json_extract(meta,'$.evidence_lineage.root_ids')) > 0
    )
  )
  AND (
    json_extract(meta,'$.evidence_lineage.kind') != 'source_record'
    OR json_type(meta,'$.evidence_lineage.root_ids') IS NULL
    OR json_array_length(json_extract(meta,'$.evidence_lineage.root_ids')) <= 1
  )
THEN 1 ELSE 0 END`;

/**
 * The per-document CTEs both source statements open with.
 *
 * Inventory runtime calls use `bounded`: the materialized rowid page precedes
 * JSON and chunk work. The unbounded shape is retained for recovery (a separate
 * endpoint) and historical SQL regression comparisons, never inventory runtime.
 *
 * `brain sources` failed on a large brain with an opaque 503 while strictly
 * heavier aggregates over the same rows still returned. The cause was memory,
 * not time: D1 holds a materialised CTE in RAM, and these CTEs pushed two
 * corpus-sized payloads through them to produce one row per source. Every live
 * document's `meta` JSON crossed three materialisations, and every chunk's
 * full text crossed the sorter that counted chunks per document. Both are
 * gone: each `meta`-derived flag is decided in `live_documents`, each
 * downstream CTE names the narrow columns it forwards, and
 * `chunk_per_document` groups over the chunk index rather than over documents
 * joined to chunks.
 *
 * Measured on a schema-46-shaped SQLite at the shape that failed — 200,000
 * documents, nine chunks each, a kilobyte of metadata each — the statements
 * below cost 73 MB and 97 MB where the shipped ones cost 1.23 GB and 1.59 GB.
 * The cost now tracks neither metadata size nor chunk-text size; what is left
 * is about 0.4 KB per document, so it is still linear in corpus size and the
 * regression test bounds it at the corpus that failed rather than at a
 * comfortable one.
 *
 * `live_documents` keeps its `MATERIALIZED` hint precisely because it is narrow
 * now: it is what holds the corpus scan and the per-row JSON work to one pass
 * while three later CTEs read it. The hints on the wide CTEs in this block —
 * `attributed_documents` and `document_flags`, each read exactly once — are
 * gone, and they stay gone; that is not a general rule about hints, and
 * `sourceRecoverySql` keeps its own two for the reason documented there. Every
 * statement still returns the same rows in the same order.
 */
const inventoryDocumentCtesSql = ({ includeCurrentCustomApi = true, bounded = false } = {}) => `
  WITH ${bounded ? `inventory_document_page AS MATERIALIZED (
    SELECT rowid AS inventory_rowid, * FROM documents
     WHERE rowid > ?2 ORDER BY rowid LIMIT ?3
  ),` : ""} live_documents AS MATERIALIZED (
    SELECT ${bounded ? "d.inventory_rowid" : "d.rowid"} AS document_rowid,
           d.doc_uid,
           d.source AS physical_source,
           d.source_id,
           CASE WHEN d.date_reliable=1 AND typeof(d.document_date)='integer'
             AND d.document_date BETWEEN -62135596800000 AND 253402300799999 THEN ${mailArrivalSql} END AS item_date,
           d.ingested_at,
           d.text_source,
           d.text_reliable,
           d.provenance_receipt_version,
           d.provenance_receipt_status,
           d.provenance_receipt_reason,
           d.provenance_receipt_digest,
           ${PROVENANCE_MARKER_SQL} AS provenance_marker_valid,
           ${FAMILY_UID_SQL} AS family_doc_uid,
           -- Each lineage flag keeps its receipt gate in front of the JSON
           -- work, exactly where it sat before. That is not only cheaper on a
           -- corpus whose pre-0.4.8 rows are unassessed by design; the lineage
           -- shape test reads json_each, which raises on unparsable metadata
           -- and on a root_ids value that is not an array, so evaluating it
           -- ahead of the gate would widen the set of rows that can abort the
           -- whole statement.
           CASE WHEN (${PROVENANCE_MARKER_SQL})=1 AND json_valid(d.meta)
                     AND json_type(d.meta,'$.evidence_lineage')='object' THEN 1 ELSE 0 END AS declared_lineage,
           CASE WHEN (${PROVENANCE_MARKER_SQL})=1 THEN ${LINEAGE_SHAPE_SQL} ELSE 0 END AS recognized_lineage,
           CASE WHEN (${PROVENANCE_MARKER_SQL})=1 AND json_valid(d.meta) AND (
             (json_type(d.meta,'$.family_of')='text' AND length(trim(json_extract(d.meta,'$.family_of'))) > 0)
             OR (json_type(d.meta,'$.part_of')='text' AND length(trim(json_extract(d.meta,'$.part_of'))) > 0)
           ) THEN 1 ELSE 0 END AS family_lineage
      FROM ${bounded ? "inventory_document_page" : "documents"} d
     WHERE d.deleted_at IS NULL${customApiVisibilitySql("d", includeCurrentCustomApi)}
  ),
  attributed_documents AS (
    SELECT live_documents.document_rowid,
           live_documents.doc_uid,
           live_documents.physical_source,
           live_documents.source_id,
           live_documents.item_date,
           live_documents.ingested_at,
           live_documents.text_source,
           live_documents.text_reliable,
           live_documents.provenance_receipt_version,
           live_documents.provenance_receipt_status,
           live_documents.provenance_receipt_reason,
           live_documents.provenance_receipt_digest,
           live_documents.provenance_marker_valid,
           live_documents.family_doc_uid,
           live_documents.declared_lineage,
           live_documents.recognized_lineage,
           live_documents.family_lineage,
           CASE
             WHEN instr(family_doc_uid, ':') BETWEEN 2 AND 65
              AND substr(family_doc_uid, 1, instr(family_doc_uid, ':') - 1) GLOB '[a-z0-9]*'
              AND substr(family_doc_uid, 1, instr(family_doc_uid, ':') - 1) NOT GLOB '*[^a-z0-9_-]*'
               THEN substr(family_doc_uid, 1, instr(family_doc_uid, ':') - 1)
             ELSE physical_source
           END AS inventory_source
      FROM live_documents
  ),
  -- Grouped on chunks itself rather than on the documents joined to it. The
  -- join-then-group shape could not use idx_chunks_doc for its grouping, so it
  -- sorted, and the sorter carried every chunk's full text: at the product's
  -- 1500-byte CHUNK_SIZE that was the largest cost in the statement, several
  -- times what the metadata ever was. Grouping over the index reads each chunk
  -- once, decides the blank test before the row is forwarded, and keeps only
  -- two integers per document. Documents with no chunks are still counted: the
  -- join below is a LEFT JOIN and both columns are coalesced.
  chunk_per_document AS (
    SELECT doc_uid,
           COUNT(chunk_uid) AS chunk_count,
           COALESCE(SUM(CASE WHEN trim(text) != '' THEN 1 ELSE 0 END),0) AS nonblank_chunk_count
      FROM chunks
     ${bounded ? "WHERE doc_uid IN (SELECT doc_uid FROM live_documents)" : ""}
     GROUP BY doc_uid
  ),
  document_flags AS (
    SELECT a.document_rowid,
           a.doc_uid,
           a.physical_source,
           a.source_id,
           a.item_date,
           a.ingested_at,
           a.text_source,
           a.text_reliable,
           a.provenance_receipt_version,
           a.provenance_receipt_status,
           a.provenance_receipt_reason,
           a.provenance_receipt_digest,
           a.provenance_marker_valid,
           a.family_doc_uid,
           a.inventory_source,
           COALESCE(c.chunk_count,0) AS chunk_count,
           COALESCE(c.nonblank_chunk_count,0) AS nonblank_chunk_count,
           CASE WHEN a.provenance_marker_valid=1 AND trim(COALESCE(a.source_id,'')) != '' THEN 1 ELSE 0 END AS has_source_identity,
           CASE WHEN a.provenance_marker_valid=1
                     AND lower(COALESCE(a.text_source,'')) IN ('native','ocr','ocr_partial') THEN 1 ELSE 0 END AS has_extraction_method,
           CASE WHEN a.provenance_marker_valid=1
                     AND lower(COALESCE(a.text_source,'')) IN ('native','ocr','ocr_partial')
                     AND a.text_reliable IN (0,1) THEN 1 ELSE 0 END AS has_text_reliability,
           a.declared_lineage,
           a.recognized_lineage,
           a.family_lineage,
           CASE WHEN a.provenance_marker_valid=1 AND (
             a.provenance_receipt_status='complete'
             OR a.provenance_receipt_reason='text_provenance_unavailable'
           ) THEN 1 ELSE 0 END AS has_lineage
      FROM attributed_documents a
      LEFT JOIN chunk_per_document c ON c.doc_uid=a.doc_uid
  )`;

// Seek the most recent start through (source,started_at), then resolve only
// that start's ties. LIMIT precedes aggregation/sorting: a pathological tied
// start is refused by the marker rather than turning into a lifetime scan.
export const inventoryLatestRunsSql = `WITH heads AS MATERIALIZED (
  SELECT s.name, (SELECT json_group_array(run_id) FROM (
    SELECT run_id FROM sync_runs INDEXED BY idx_sync_runs_source
      WHERE source=s.name AND started_at=(
        SELECT MAX(started_at) FROM sync_runs INDEXED BY idx_sync_runs_source WHERE source=s.name)
      LIMIT 5001)) AS candidates FROM sources s
) SELECT sr.*, CASE WHEN json_array_length(h.candidates)>5000 THEN 1 ELSE 0 END AS inventory_head_unproven
  FROM heads h JOIN sync_runs sr ON sr.run_id=(SELECT MAX(value) FROM json_each(h.candidates))
  ORDER BY h.name`;

// A mixed Drive receipt records accepted work even when the bounded walk
// leaves per-file gaps. Systemic stops do not publish accepted-work counters.
const drivePartialReceiptSql = (alias = "") => `
  ${alias}lane='incremental' AND ${alias}error='INGEST_FAILED'
  AND ${alias}walk_complete=0
  AND ${alias}metrics_version=1 AND ${alias}docs_failed>0 AND (${alias}refusal_reason IS NULL OR ${alias}refusal_reason GLOB 'unread_inputs_v1:*')
  AND (${alias}docs_added>0 OR ${alias}docs_updated>0 OR ${alias}docs_unchanged>0)`;

// Exported so the scale regression can run this exact statement against a
// synthetic corpus and diff its rows with the 0.4.8 SQL it replaced.
export const sourceInventorySql = ({
  includeFailureEvidence = true,
  includeProviderCheck = true,
  includeGmailSetAside = false,
  includeCurrentCustomApi = true,
  bounded = false,
  pagedReceipts = false,
} = {}) => `${inventoryDocumentCtesSql({ includeCurrentCustomApi, bounded })},
  ${pagedReceipts ? `inventory_event_page AS MATERIALIZED (
    SELECT id,source_name,event,at FROM source_events WHERE id > ?4 ORDER BY id LIMIT 5000
  ), inventory_run_page AS MATERIALIZED (
    SELECT * FROM sync_runs WHERE rowid > ?5 ORDER BY rowid LIMIT 5000
  ),` : ""}
  source_names AS (
    SELECT name FROM sources
    UNION
    SELECT inventory_source AS name FROM attributed_documents
  ),
  document_rollup AS (
    SELECT inventory_source AS source,
           COUNT(*) AS physical_documents,
           COUNT(DISTINCT family_doc_uid) AS logical_documents,
           ${bounded ? "json_group_array(DISTINCT family_doc_uid) AS inventory_families," : ""}
           MIN(ingested_at) AS first_stored_ingest_at,
           MAX(ingested_at) AS last_stored_ingest_at,
           MAX(item_date) AS newest_item_at,
           SUM(chunk_count) AS chunks,
           SUM(CASE WHEN nonblank_chunk_count > 0 THEN 1 ELSE 0 END) AS readable_documents,
           SUM(CASE WHEN nonblank_chunk_count = 0 THEN 1 ELSE 0 END) AS unreadable_documents,
           SUM(CASE WHEN chunk_count = 0 THEN 1 ELSE 0 END) AS empty_documents,
           SUM(CASE WHEN chunk_count > 0 AND nonblank_chunk_count = 0 THEN 1 ELSE 0 END) AS blank_only_documents,
           SUM(CASE WHEN has_text_reliability=1 AND text_reliable=1 THEN 1 ELSE 0 END) AS text_reliable_documents,
           SUM(CASE WHEN has_text_reliability=1 AND text_reliable=0 THEN 1 ELSE 0 END) AS text_unreliable_documents,
           SUM(CASE WHEN has_text_reliability=0 THEN 1 ELSE 0 END) AS text_reliability_unknown_documents,
           SUM(CASE WHEN has_extraction_method=1 AND lower(COALESCE(text_source,''))='native' THEN 1 ELSE 0 END) AS native_text_documents,
           SUM(CASE WHEN has_extraction_method=1 AND lower(COALESCE(text_source,''))='ocr' THEN 1 ELSE 0 END) AS ocr_documents,
           SUM(CASE WHEN has_extraction_method=1 AND lower(COALESCE(text_source,''))='ocr_partial' THEN 1 ELSE 0 END) AS ocr_partial_documents,
           SUM(CASE WHEN has_extraction_method=0 THEN 1 ELSE 0 END) AS unknown_text_source_documents,
           SUM(CASE WHEN nonblank_chunk_count=0 AND (has_extraction_method=0
                     OR lower(COALESCE(text_source,'')) NOT IN ('ocr','ocr_partial')) THEN 1 ELSE 0 END) AS likely_ocr_candidates,
           SUM(CASE WHEN nonblank_chunk_count=0 AND has_extraction_method=1
                     AND lower(COALESCE(text_source,'')) IN ('ocr','ocr_partial') THEN 1 ELSE 0 END) AS ocr_retry_candidates,
           SUM(has_source_identity) AS source_identity_documents,
           SUM(CASE WHEN provenance_marker_valid=0 THEN 1 ELSE 0 END) AS unassessed_provenance_documents,
           SUM(declared_lineage) AS declared_lineage_documents,
           SUM(recognized_lineage) AS recognized_lineage_documents,
           SUM(CASE WHEN declared_lineage=1 AND recognized_lineage=0 THEN 1 ELSE 0 END) AS unrecognized_lineage_documents,
           SUM(family_lineage) AS family_lineage_documents,
           SUM(has_lineage) AS recorded_lineage_documents,
           SUM(CASE WHEN provenance_marker_valid=1 AND provenance_receipt_status='complete'
                    THEN 1 ELSE 0 END) AS complete_provenance_documents,
           SUM(CASE WHEN nonblank_chunk_count=0
                     OR (has_extraction_method=1 AND lower(COALESCE(text_source,''))='ocr_partial')
                     OR provenance_marker_valid=0
                     OR has_source_identity=0 OR has_extraction_method=0 OR has_text_reliability=0
                     OR has_lineage=0
                     OR (declared_lineage=1 AND recognized_lineage=0)
                    THEN 1 ELSE 0 END) AS recovery_candidate_documents
      FROM document_flags
     GROUP BY inventory_source
  ),
  source_events_rollup AS (
    SELECT source_name AS source,
           MIN(CASE WHEN event='ingest' THEN at END) AS first_ingest_event_at,
           MAX(CASE WHEN event='ingest' THEN at END) AS last_ingest_event_at
      FROM ${pagedReceipts ? "inventory_event_page" : "source_events"}
     GROUP BY source_name
  ),
  run_rollup AS (
    SELECT source,
           MIN(started_at) AS first_run_started_at,
           -- The current-end proof survives later failures and bounded
           -- pages. Held Messages rows require explicit end-of-walk proof.
           MAX(CASE WHEN metrics_version=1 AND walk_complete=1 AND docs_failed=0
                     AND ((docs_refused=0 AND refusal_reason IS NULL) OR ${includeProviderCheck ? "provider_check_complete" : "0"}=1)
                     AND error IS NULL AND finished_at>=started_at THEN finished_at END) AS last_walk_at,
           -- A bounded run may successfully ingest every item it attempted
           -- without proving a whole-source walk. Keep that operational
           -- success distinct from the latest-run and history-completeness
           -- fields below. Refused files are visible coverage gaps, not retryable
           -- run failures. An unmeasured refusal remains fail-closed.
           MAX(CASE WHEN finished_at IS NOT NULL AND error IS NULL
                         AND (walk_complete=1 OR NOT EXISTS (
                           SELECT 1 FROM sources WHERE name=runs.source AND kind='dropbox'))
                         AND (refusal_reason IS NULL OR refusal_reason GLOB 'unread_inputs_v1:*' OR (metrics_version=1 AND docs_refused>0 AND docs_failed=0))
                         AND COALESCE(docs_failed,0)=0
                         AND (metrics_version<>1 OR docs_added>0 OR docs_updated>0 OR docs_unchanged>0)
                    THEN finished_at END) AS last_successful_run_at,
           MAX(CASE WHEN ${drivePartialReceiptSql()} THEN finished_at END) AS last_drive_partial_at
      FROM ${pagedReceipts ? "inventory_run_page" : "sync_runs"} runs
     GROUP BY source
  ),
  latest_withholding AS (
    SELECT source,finished_at,docs_refused,refusal_reason FROM (
      SELECT source,finished_at,docs_refused,refusal_reason,
             ROW_NUMBER() OVER (PARTITION BY source ORDER BY started_at DESC,run_id DESC) AS source_rank
        FROM ${pagedReceipts ? "inventory_run_page" : "sync_runs"}
       WHERE finished_at IS NOT NULL AND refusal_reason GLOB 'provider_withheld_v1:*'
    ) WHERE source_rank=1
  ),
  latest_runs AS (
    SELECT run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
           docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
           confirmed_from,confirmed_through,target_from,target_through,proposed_deletes,
           delete_action,refusal_reason,error,
           ${includeFailureEvidence ? "failure_evidence" : "NULL AS failure_evidence"},
           ${includeProviderCheck ? "provider_check_complete" : "0 AS provider_check_complete"}
      FROM (
        SELECT sr.*,
               ROW_NUMBER() OVER (
                 PARTITION BY source ORDER BY started_at DESC, run_id DESC
               ) AS source_rank
          FROM ${pagedReceipts ? `(${inventoryLatestRunsSql})` : "sync_runs"} sr
      )
     WHERE source_rank=1
  )
  SELECT n.name,
         COALESCE(s.kind,'unregistered') AS kind,
         s.zone,
         s.status,
         s.created_at,
         s.last_ingest_at,
         s.last_complete_sweep_at,
         s.scope,
         s.sync_cursor,
         s.cursor_updated_at,
         s.expected_refresh_seconds,
         s.stale_reason,${SOURCE_ARRIVAL_COLUMNS},
         ${includeGmailSetAside ? [gmailSetAsideSql, gmailIngestDetailSql, gmailPreviousGoodSql].join(",") + "," : ""}
         s.document_count AS reported_logical_documents,
         CASE WHEN s.name IS NULL THEN 0 ELSE 1 END AS registered,
         COALESCE(d.physical_documents,0) AS physical_documents,
         COALESCE(d.logical_documents,0) AS logical_documents,
         ${bounded ? "d.inventory_families," : ""}
         d.first_stored_ingest_at,
         d.last_stored_ingest_at,
         d.newest_item_at,
         COALESCE(d.readable_documents,0) AS readable_documents,
         COALESCE(d.unreadable_documents,0) AS unreadable_documents,
         COALESCE(d.empty_documents,0) AS empty_documents,
         COALESCE(d.blank_only_documents,0) AS blank_only_documents,
         COALESCE(d.text_reliable_documents,0) AS text_reliable_documents,
         COALESCE(d.text_unreliable_documents,0) AS text_unreliable_documents,
         COALESCE(d.text_reliability_unknown_documents,0) AS text_reliability_unknown_documents,
         COALESCE(d.native_text_documents,0) AS native_text_documents,
         COALESCE(d.ocr_documents,0) AS ocr_documents,
         COALESCE(d.ocr_partial_documents,0) AS ocr_partial_documents,
         COALESCE(d.unknown_text_source_documents,0) AS unknown_text_source_documents,
         COALESCE(d.likely_ocr_candidates,0) AS likely_ocr_candidates,
         COALESCE(d.ocr_retry_candidates,0) AS ocr_retry_candidates,
         COALESCE(d.source_identity_documents,0) AS source_identity_documents,
         COALESCE(d.unassessed_provenance_documents,0) AS unassessed_provenance_documents,
         COALESCE(d.declared_lineage_documents,0) AS declared_lineage_documents,
         COALESCE(d.recognized_lineage_documents,0) AS recognized_lineage_documents,
         COALESCE(d.unrecognized_lineage_documents,0) AS unrecognized_lineage_documents,
         COALESCE(d.family_lineage_documents,0) AS family_lineage_documents,
         COALESCE(d.recorded_lineage_documents,0) AS recorded_lineage_documents,
         COALESCE(d.complete_provenance_documents,0) AS complete_provenance_documents,
         COALESCE(d.recovery_candidate_documents,0) AS recovery_candidate_documents,
         COALESCE(d.chunks,0) AS chunks,
         e.first_ingest_event_at,
         e.last_ingest_event_at,
         rr.first_run_started_at,
         rr.last_walk_at,
         rr.last_successful_run_at,
         rr.last_drive_partial_at,
         r.run_id AS run_id,
         r.lane AS run_lane,
         r.started_at AS run_started_at,
         r.finished_at AS run_finished_at,
         r.walk_complete AS run_walk_complete,
         r.provider_check_complete AS run_provider_check_complete,
         r.files_seen AS run_files_seen,
         r.docs_added AS run_docs_added,
         r.docs_updated AS run_docs_updated,
         r.docs_unchanged AS run_docs_unchanged,
         r.docs_refused AS run_docs_refused,
         r.docs_failed AS run_docs_failed,
         r.metrics_version AS run_metrics_version,
         r.confirmed_from AS run_confirmed_from,
         r.confirmed_through AS run_confirmed_through,
         r.target_from AS run_target_from,
         r.target_through AS run_target_through,
         r.proposed_deletes AS run_proposed_deletes,
         r.delete_action AS run_delete_action,
         r.failure_evidence AS run_failure_evidence,
         r.refusal_reason AS run_refusal_reason,
         w.finished_at AS withheld_at,
         w.docs_refused AS withheld_refused,
         w.refusal_reason AS withheld_reason,
         CASE
           WHEN r.source IS NULL THEN NULL
           WHEN r.finished_at IS NULL THEN 'in_progress'
           WHEN s.kind='drive' AND ${drivePartialReceiptSql("r.")} THEN 'partial'
           WHEN r.error IS NOT NULL OR COALESCE(r.docs_failed,0)>0 THEN 'failed'
           WHEN r.refusal_reason GLOB 'unread_inputs_v1:*' THEN 'partial'
           WHEN s.kind='upload' AND r.refusal_reason GLOB 'local_cloud_waiting_v1:*' THEN 'partial'
           WHEN r.metrics_version=1 AND COALESCE(r.docs_added,0)=0
             AND COALESCE(r.docs_updated,0)=0 AND COALESCE(r.docs_unchanged,0)=0
             THEN CASE WHEN r.docs_refused>0 OR r.refusal_reason IS NOT NULL THEN 'refused' ELSE 'empty' END
           WHEN r.refusal_reason IS NOT NULL
             AND NOT (r.metrics_version=1 AND r.docs_refused>0 AND r.docs_failed=0) THEN 'refused'
           WHEN COALESCE(r.walk_complete,0)<>1
             OR COALESCE(r.docs_refused,0)>0 THEN 'partial'
           ELSE 'completed'
         END AS run_outcome,
         CASE WHEN r.error IS NULL THEN 0 ELSE 1 END AS run_had_error,
         r.error AS run_error_code,
         CASE WHEN r.refusal_reason IS NULL OR r.refusal_reason GLOB 'unread_inputs_v1:*' OR (s.kind='upload' AND r.refusal_reason GLOB 'local_cloud_waiting_v1:*') THEN 0 ELSE 1 END AS run_was_refused,
         COUNT(*) OVER () AS inventory_total
    FROM source_names n
    LEFT JOIN sources s ON s.name=n.name
    LEFT JOIN document_rollup d ON d.source=n.name
    LEFT JOIN source_events_rollup e ON e.source=n.name
    LEFT JOIN run_rollup rr ON rr.source=n.name
    LEFT JOIN latest_runs r ON r.source=n.name
    LEFT JOIN latest_withholding w ON w.source=n.name
   ORDER BY n.name ASC
   LIMIT ?1`;

function inventoryTimestamp(value) {
  const millis = timestampMs(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

const inventoryCount = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
};

const inventoryNullableCount = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
};

/** Legacy v3 callers also use bounded SQL; modern clients page over HTTP. */
export async function sourceInventory(env, options = {}) {
  const now = options.now ?? Date.now();
  const maxRows = options.maxRows ?? SOURCE_INVENTORY_MAX_ROWS;
  if (!Number.isFinite(now) || now < 0 || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > SOURCE_INVENTORY_MAX_ROWS) {
    throw new TypeError("source inventory options are invalid");
  }
  const { sourceInventoryScanPage, missingInventoryFence } = await import("./source-inventory-scan.js");
  const { createInventoryAccumulator } = await import("./source-inventory-merge.js");
  // A legacy source-page client cannot resume internal work. One invocation
  // performs at most one work page (including adaptive chunk probes).
  let page;
  try { page = await sourceInventoryScanPage(env, { now }); }
  catch (error) {
    if (!missingInventoryFence(error)) throw error;
    // Pre-45 databases cannot fabricate a mutation fence. Bound every input
    // before their single-query historical aggregate, including chunk text.
    for (const [table, ceiling] of [["documents", 5000], ["source_events", 5000], ["sync_runs", 5000], ["chunks", 50000]]) {
      const proof = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT rowid FROM ${table} LIMIT ?1)`)
        .bind(ceiling + 1).first();
      if (!proof || !Number.isSafeInteger(proof.n) || proof.n > ceiling) throw Object.assign(
        new Error("source inventory needs the bounded schema"), { code: "source_inventory_too_large" });
    }
    const legacy = await sourceInventorySlice(env, { ...options, documentPage: { after: 0, limit: 5000 } });
    return { rows: legacy.rows, total: legacy.total };
  }
  if (!page.complete) throw Object.assign(
    new Error("source inventory requires a client that supports work pages"), { code: "source_inventory_upgrade_required" });
  const accumulator = createInventoryAccumulator();
  accumulator.add({ sources: page.rows, families: page.families, retirements: page.retirements });
  const rows = accumulator.finish();
  if (rows.length > maxRows) throw Object.assign(
    new Error("source inventory exceeds the safe row limit"), { code: "source_inventory_too_large" });
  return { rows, total: rows.length };
}

/** Return every source row for one bounded D1 snapshot, in stable id order. */
export async function sourceInventorySlice(env, {
  now = Date.now(),
  maxRows = SOURCE_INVENTORY_MAX_ROWS,
  documentPage = { after: 0, limit: 5000 },
  receiptPage = null,
} = {}) {
  if (!Number.isFinite(now) || now < 0) throw new TypeError("source inventory time is invalid");
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > SOURCE_INVENTORY_MAX_ROWS) {
    throw new TypeError("source inventory row limit is invalid");
  }

  if (!documentPage || !Number.isSafeInteger(documentPage.after) || documentPage.after < 0 ||
      !Number.isSafeInteger(documentPage.limit) || documentPage.limit < 0 || documentPage.limit > 5000) {
    throw new TypeError("source inventory document page is invalid");
  }
  if (receiptPage && (![receiptPage.events, receiptPage.runs].every(value => Number.isSafeInteger(value) && value >= 0))) {
    throw new TypeError("source inventory receipt page is invalid");
  }
  const binds = [maxRows + 1, documentPage.after, documentPage.limit,
    ...(receiptPage ? [receiptPage.events, receiptPage.runs] : [])];
  const readInventory = async (includeCurrentCustomApi) => {
    let includeFailureEvidence = true;
    let includeProviderCheck = true;
    for (;;) {
      try {
        return await env.DB.prepare(sourceInventorySql({
          includeCurrentCustomApi, includeFailureEvidence, includeProviderCheck,
          includeGmailSetAside: true,
          bounded: true, pagedReceipts: !!receiptPage,
        })).bind(...binds).all();
      } catch (error) {
        // Older schemas remain readable, but cannot certify a new Calendar
        // check. Only exact missing-column failures enter a bounded retry.
        if (includeFailureEvidence && missingFailureEvidenceColumn(error)) includeFailureEvidence = false;
        else if (includeProviderCheck && /no such column:\s*(?:\w+\.)?provider_check_complete\b/i.test(String(error?.message))) {
          includeProviderCheck = false;
        } else throw error;
      }
    }
  };
  // Custom-source version tables arrive after the v3 inventory contract. An
  // older schema has no custom documents, so its reader stays exact without
  // referencing tables that do not exist yet.
  const result = await readWithCustomApiVisibility(env, readInventory, { probe: false });
  const rawRows = await attachGoogleContentCounts(env, Array.isArray(result?.results) ? result.results : []);
  // After a switch to cloud refresh, local runs remain in sync_runs. Use
  // the exact source/kind success receipt, never a cloud attempt or lease.
  const handovers = rawRows.filter(row => row.run_id && ["calendar", "microsoft"].includes(row.kind));
  const cloudChecks = handovers.length ? await successfulSourceObservations(env, handovers, now) : new Map();
  const zoomStatus = rawRows.some(row => row.name === "zoom" && row.kind === "zoom" && Number(row.registered) === 1)
    ? await zoomSourceStatus(env, { now }) : null;
  // Retirement is an append-only event decision by id, not event timestamp.
  // Page that history too, and apply its final decision only after collection.
  const retirementSql = receiptPage
    ? `WITH events AS MATERIALIZED (
        SELECT id,source_name,event,at FROM source_events WHERE id > ?1 ORDER BY id LIMIT 5000
      ) SELECT source_name,id AS event_id,CASE WHEN event='retired' THEN at ELSE NULL END AS retired_at
        FROM events JOIN sources s ON s.name=events.source_name
        WHERE id IN (SELECT MAX(id) FROM events
          WHERE event IN ('retired','unretired','ingest','error','registered','forget') GROUP BY source_name)`
    : `SELECT s.name AS source_name,
            (SELECT CASE WHEN e.event='retired' THEN e.at ELSE NULL END
               FROM source_events e
              WHERE e.id=(SELECT MAX(latest.id) FROM source_events latest
                 WHERE latest.source_name=s.name
                   AND latest.event IN ('retired','unretired','ingest','error','registered','forget'))) AS retired_at
       FROM sources s`;
  const retirementStatement = env.DB.prepare(retirementSql);
  const retirementResult = await (receiptPage ? retirementStatement.bind(receiptPage.events) : retirementStatement).all();
  const retirements = new Map((receiptPage ? [] : retirementResult?.results || []).map((row) => [
    String(row.source_name), sourceRetirementState(row),
  ]));
  const activeCustomJobs = await activeCustomApiJobStarts(env, rawRows.map((row) => ({
    name: row.name,
    kind: row.kind,
    status: row.status,
    indexing_started_at: row.run_finished_at === null ? row.run_started_at : null,
  })));
  const customApiReceipts = await currentCustomApiReceipts(env, rawRows);
  const total = rawRows.length ? inventoryCount(rawRows[0].inventory_total) : 0;
  if (total > maxRows || rawRows.length > maxRows) {
    const error = new Error("source inventory exceeds the safe row limit");
    error.code = "source_inventory_too_large";
    throw error;
  }

  const rows = rawRows.map((row) => {
    const registered = row.registered === 1 || row.registered === true || String(row.registered) === "1";
    const sourceId = String(row.name || "");
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(sourceId)) {
      const error = new Error("source inventory contains an invalid source identity");
      error.code = "source_inventory_invalid_source";
      throw error;
    }
    const physicalDocuments = inventoryCount(row.physical_documents);
    const logicalDocuments = inventoryCount(row.logical_documents);
    const last = timestampMs(row.last_ingest_at);
    const openedAt = (row.run_finished_at === null ? row.run_started_at : null) ?? activeCustomJobs.get(sourceId) ?? null;
    const arrivals = sourceArrivals({ ...row, indexing_started_at: openedAt }, now);
    const days = arrivals.newest === null ? null : Math.floor((now - arrivals.newest) / 86400000);
    const expectedSeconds = Number(row.expected_refresh_seconds) > 0
      ? Math.floor(Number(row.expected_refresh_seconds))
      : null;
    const customApiReceipt = customApiReceipts.get(sourceId) || null;
    const operational = operationalFreshness({
      ...row,
      indexing_started_at: openedAt,
      custom_api_refused_rows: customApiReceipt?.refusedRows || 0,
      custom_api_issue_code: customApiReceipt?.issueCode || null,
      custom_api_display_name: customApiReceipt?.displayName || null,
    }, now);
    const automatable = AUTOMATABLE_SOURCE_KINDS.has(String(row.kind || "").toLowerCase());
    const retirement = retirements.get(sourceId) || { retired: false, retiredAt: null };
    const stillArriving = arrivals.arriving && registered && !retirement.retired && expectedSeconds !== null &&
      (arrivals.full === null || (now - arrivals.full) / 1000 > expectedSeconds * 1.5);
    let state = registered ? "ok" : "unregistered";
    let reason = registered ? operational.reason : "the source registry entry is missing";
    if (registered && retirement.retired) {
      state = "manual";
      reason = `historical: kept and searchable, not refreshed (retired by the owner on ${retirement.retiredAt.slice(0, 10)})`;
    } else if (registered && operational.state) state = operational.state;
    else if (registered && !expectedSeconds) {
      state = automatable ? "unscheduled" : "manual";
      if (row.kind === "upload") reason = `not watched; changes only when files are loaded again; ${Number.isFinite(last) ? `last loaded ${new Date(last).toISOString().slice(0, 10)}` : "no files loaded yet"}`;
      else reason = `no refresh scheduled; ${Number.isFinite(last) ? `last read ${new Date(last).toISOString().slice(0, 10)}` : "no read recorded"}`;
    }
    else if (stillArriving) { state = "indexing"; reason = "new records do come in; the full check is not finished"; }
    else if (registered && !Number.isFinite(last)) state = "never_synced";
    else if (registered && (now - last) / 1000 > expectedSeconds * 1.5) state = "stale";

    const latestRun = row.run_lane === null || row.run_lane === undefined
      ? null
      : {
          run_id: row.run_id || null,
          lane: String(row.run_lane),
          started_at: inventoryTimestamp(row.run_started_at),
          finished_at: inventoryTimestamp(row.run_finished_at),
          walk_complete: row.run_walk_complete === 1 || row.run_walk_complete === true,
          provider_check_complete: row.run_provider_check_complete === 1 || row.run_provider_check_complete === true,
          files_seen: inventoryCount(row.run_files_seen),
          docs_added: inventoryCount(row.run_docs_added),
          docs_updated: inventoryCount(row.run_docs_updated),
          docs_unchanged: inventoryCount(row.run_docs_unchanged),
          docs_refused: inventoryNullableCount(row.run_docs_refused),
          docs_failed: inventoryNullableCount(row.run_docs_failed),
          metrics_version: inventoryNullableCount(row.run_metrics_version),
          confirmed_from: inventoryTimestamp(row.run_confirmed_from),
          confirmed_through: inventoryTimestamp(row.run_confirmed_through),
          target_from: inventoryTimestamp(row.run_target_from),
          target_through: inventoryTimestamp(row.run_target_through),
          proposed_deletes: inventoryCount(row.run_proposed_deletes),
          delete_action: typeof row.run_delete_action === "string" && row.run_delete_action
            ? row.run_delete_action
            : null,
          outcome: row.run_outcome || null,
          ...localCloudWaitingFields(row.run_refusal_reason, row.kind),
          ...unreadInputsFields(row.run_refusal_reason),
        };
    const lastWithheld = parseProviderWithheldReason(row.withheld_reason, row.kind, row.withheld_refused);
    const withheld = parseProviderWithheldReason(row.run_refusal_reason, row.kind, latestRun?.docs_refused);
    if (latestRun && withheld) {
      latestRun.docs_withheld = withheld.count;
      latestRun.withheld_reasons = withheld.reasons;
      if (row.status === "ready" && !row.run_had_error && latestRun.docs_failed === 0 &&
          latestRun.walk_complete && latestRun.provider_check_complete && withheld.count === latestRun.docs_refused) {
        latestRun.outcome = "partial";
      }
    }
    const cloudAt = cloudChecks.get(sourceId);
    const cloudCheck = timestampMs(cloudAt) > Math.max(timestampMs(row.last_walk_at) || 0,
      timestampMs(row.last_successful_run_at) || 0) ? cloudAt : null;
    if (cloudCheck && state === "ok" && registered && !retirement.retired && row.status === "ready") {
      reason = `ran ${cloudCheck}`;
    }
    const withheldCheckAt = cloudCheck ? null : providerWithheldCheckAt(row.kind, latestRun);
    const quietCheckAt = cloudCheck ? null : providerNoChangeCheckAt(row.kind, latestRun);
    const zoom = !retirement.retired && zoomObservation(row, zoomStatus, state);
    if (zoom) ({ state, reason } = zoom);
    const waitingForMessages = row.kind === "imessage" && row.stale_reason === "IMESSAGE_OPEN_CONVERSATIONS";
    if (registered && !retirement.retired && row.status === "ready" && !operational.state && quietCheckAt) {
      const age = now - Date.parse(quietCheckAt);
      state = !expectedSeconds ? (automatable ? "unscheduled" : "manual")
        : age >= 0 && age <= expectedSeconds * 1000 * 1.5 ? "ok" : "stale";
      reason = "checked, no changes";
    }
    if (registered && !retirement.retired && row.status === "ready" && withheldCheckAt) {
      const age = now - Date.parse(withheldCheckAt);
      state = age >= 0 && age <= (expectedSeconds || 86400) * 1000 * 1.5 ? "ok" : "stale";
      reason = `ran ${withheldCheckAt}; ${providerSetAsideOwnerCopy(latestRun)}`;
    }
    const lastFailure = row.run_had_error
      ? parseStoredSourceFailureEvidence(row.run_failure_evidence, {
          status: "error",
          kind: String(row.kind || "").trim().toLowerCase(),
          metricsVersion: latestRun.metrics_version,
          measuredDocsFailed: latestRun.metrics_version === 1 ? latestRun.docs_failed : null,
          measuredDocsRefused: latestRun.docs_refused,
        })
      : null;
    const attention = registered && !retirement.retired && row.kind === "drive" &&
      row.status === "error" && row.stale_reason === "INGEST_FAILED"
      ? driveFileAttentionPresentation(lastFailure, {...latestRun, error: row.run_had_error ? row.stale_reason : null}, now, expectedSeconds || 86400) : null;
    if (attention) { state = attention.state; reason = attention.reason; }
    const refreshFailure = latestGoogleRefreshFailure(row, { ...latestRun, error: row.run_error_code });
    if (refreshFailure && registered && !retirement.retired && !attention && !["indexing", "review"].includes(state)) {
      state = "broken";
      reason = sourceReceiptOwnerMessage(refreshFailure);
    }
    const repairAction = googleRefreshRecovery(row.kind, state, refreshFailure || row.stale_reason, lastFailure);
    const gmailContinuation = row.kind === "gmail" && row.status === "ready" && !retirement.retired &&
      !row.run_had_error && latestRun && !latestRun.provider_check_complete &&
      sourceRefreshContinuation(row, { ...latestRun, refusal_reason: row.run_refusal_reason }, lastFailure, now);
    const freshness = {
      ...(waitingForMessages ? { reason_code: row.stale_reason } : {}),
      ...(state === "broken" ? gmailRetryFields(row, { ...latestRun, error: row.run_error_code }, lastFailure, now) : {}),
      ...(gmailContinuation ? { continuation: gmailContinuation } : {}),
      ...newestMailCheck(row, latestRun, gmailContinuation),
      ...(row.stale_reason===GOOGLE_CONTENT_PENDING?{content_pending_count:row.content_pending_count,continuation:"catching_up"}:{}),
      ...(row.kind === "drive" && row.status === "ready" && state === "stale" &&
        row.stale_reason === DRIVE_CHECKPOINT_PENDING ? { reason_code: DRIVE_CHECKPOINT_PENDING } : {}),
      state,
      reason,
      ...(repairAction ? { repair_action: repairAction, reason_code: refreshFailure || normalizeSourceReceiptIssueCode(row.stale_reason) } : {}),
      days_since_ingest: days,
      ...(stillArriving ? { still_arriving: arrivals.coming ? "saving" : arrivals.running ? "running" : "checking",
        last_saved_at: inventoryTimestamp(arrivals.saved), last_moved_at: inventoryTimestamp(arrivals.moved) } : {}),
      expected_refresh_seconds: expectedSeconds,
      expected_every_days: expectedSeconds ? Math.max(1, Math.round(expectedSeconds / 86400)) : null,
      last_ingest_at: inventoryTimestamp(row.last_ingest_at),
      last_complete_sweep_at: inventoryTimestamp(row.last_complete_sweep_at),
      indexing_started_at: row.run_finished_at === null ? inventoryTimestamp(row.run_started_at) : null,
      hours_indexing: operational.indexingMs === null
        ? null
        : Math.floor(operational.indexingMs / 3600000),
      automatable,
    };
    freshness.coverage = sourceCoverageFromEvidence({
      kind: String(row.kind || "unregistered"),
      content_pending_count:row.content_pending_count,
      continuation: stillArriving ? "catching_up" : freshness.continuation,
      ...(stillArriving ? { last_arrival_at: inventoryTimestamp(arrivals.running ? arrivals.moved : arrivals.newest) } : {}),
      state: attention ? "review" : state,
      live_updates_current: attention?.state === 'review',
      documents: logicalDocuments,
      last_ingest_at: freshness.last_ingest_at,
      last_complete_sweep_at: freshness.last_complete_sweep_at,
      expected_every_days: freshness.expected_every_days,
      indexing_started_at: freshness.indexing_started_at,
    }, {
      latestRun: latestRun
        ? {
            ...latestRun,
            error: row.run_had_error === 1 || String(row.run_had_error) === "1" ? "present" : null,
            refusal_reason: row.run_was_refused === 1 || String(row.run_was_refused) === "1" ? "present" : null,
          }
        : null,
      projectionPending: null,
    });

    const kind = String(row.kind || "unregistered");
    const provider = SOURCE_PROVIDER_BY_KIND[kind.toLowerCase()] || null;
    const scopeReceipt = (kind === "dropbox" ? maskedDropboxScope(row.scope) : null) || maskedSourceScope(row.scope);
    const cursorPresent = registered && typeof row.sync_cursor === "string" && row.sync_cursor.length > 0;
    const firstIngest = earliestInventoryTimestamp([
      ["stored_document", row.first_stored_ingest_at],
      ["source_event", row.first_ingest_event_at],
      ["sync_run", row.first_run_started_at],
    ]);
    const sourceIdentityDocuments = inventoryCount(row.source_identity_documents);
    const extractionMethodDocuments = physicalDocuments - inventoryCount(row.unknown_text_source_documents);
    const extractionReliabilityDocuments = physicalDocuments - inventoryCount(row.text_reliability_unknown_documents);
    const recordedLineageDocuments = inventoryCount(row.recorded_lineage_documents);
    const completeProvenanceDocuments = inventoryCount(row.complete_provenance_documents);
    const unassessedProvenanceDocuments = inventoryCount(row.unassessed_provenance_documents);
    const provenanceEvidenceDocuments = Math.max(
      sourceIdentityDocuments,
      extractionMethodDocuments,
      extractionReliabilityDocuments,
      recordedLineageDocuments,
    );
    const provenanceMissing = [];
    if (unassessedProvenanceDocuments > 0) provenanceMissing.push("validated_provenance_receipt");
    if (sourceIdentityDocuments < physicalDocuments) provenanceMissing.push("source_record_id");
    if (extractionMethodDocuments < physicalDocuments) provenanceMissing.push("extraction_method");
    if (extractionReliabilityDocuments < physicalDocuments) provenanceMissing.push("text_reliability");
    if (recordedLineageDocuments < physicalDocuments) provenanceMissing.push("derivation_lineage");
    if (inventoryCount(row.unrecognized_lineage_documents) > 0) {
      provenanceMissing.push("recognized_lineage_contract");
    }
    const configurationMissing = [];
    if (scopeReceipt.status !== "supported") configurationMissing.push("scope_receipt");
    if (registered && !cursorPresent) configurationMissing.push("sync_cursor_receipt");

    return {
      source_id: sourceId,
      name: sourceId,
      kind,
      registered,
      zone: typeof row.zone === "string" && row.zone.trim() ? row.zone.trim() : null,
      connector: {
        kind,
        provider,
        provider_identity_status: provider ? "supported" : "unavailable",
      },
      configuration: {
        scope: scopeReceipt,
        cursor: {
          status: registered ? (cursorPresent ? "present" : "absent") : "unavailable",
          masked: true,
          ...(kind === "dropbox" && dropboxCursorCustody(row.sync_cursor) ? { custody: "owner_machine" } : {}),
          updated_at: inventoryTimestamp(row.cursor_updated_at),
        },
        status: !registered || configurationMissing.length
          ? (registered ? "partial" : "unavailable")
          : "complete",
        missing_subfields: configurationMissing,
      },
      storage: {
        physical_documents: physicalDocuments,
        logical_documents: logicalDocuments,
        chunks: inventoryCount(row.chunks),
        readable_documents: inventoryCount(row.readable_documents),
        unreadable_documents: inventoryCount(row.unreadable_documents),
        basis: "document rows are attributed by a validated family_of or part_of receipt when present, otherwise by doc_uid; readable means at least one nonblank stored chunk",
      },
      readability: {
        status: coverageStatus(physicalDocuments, physicalDocuments - inventoryCount(row.unreadable_documents)),
        readable_documents: inventoryCount(row.readable_documents),
        unreadable_documents: inventoryCount(row.unreadable_documents),
        empty_documents: inventoryCount(row.empty_documents),
        blank_only_documents: inventoryCount(row.blank_only_documents),
        text_reliable_documents: inventoryCount(row.text_reliable_documents),
        text_unreliable_documents: inventoryCount(row.text_unreliable_documents),
        text_reliability_unknown_documents: inventoryCount(row.text_reliability_unknown_documents),
        native_text_documents: inventoryCount(row.native_text_documents),
        ocr_documents: inventoryCount(row.ocr_documents),
        ocr_partial_documents: inventoryCount(row.ocr_partial_documents),
        unknown_text_source_documents: inventoryCount(row.unknown_text_source_documents),
        scan_only_documents: null,
        scan_only_status: "unavailable",
        likely_ocr_candidates: inventoryCount(row.likely_ocr_candidates),
        ocr_retry_candidates: inventoryCount(row.ocr_retry_candidates),
        basis: "scan-only is not recorded; OCR candidates are selected only from stored text and extraction receipts",
      },
      provenance: {
        status: physicalDocuments === 0 || provenanceEvidenceDocuments === 0
          ? "unavailable"
          : completeProvenanceDocuments === physicalDocuments
            ? "complete"
            : "partial",
        complete_documents: completeProvenanceDocuments,
        partial_or_unavailable_documents: Math.max(0, physicalDocuments - completeProvenanceDocuments),
        source_identity: {
          status: coverageStatus(physicalDocuments, sourceIdentityDocuments),
          recorded_documents: sourceIdentityDocuments,
          missing_documents: Math.max(0, physicalDocuments - sourceIdentityDocuments),
        },
        extraction: {
          status: coverageStatus(physicalDocuments, Math.min(extractionMethodDocuments, extractionReliabilityDocuments)),
          method_recorded_documents: extractionMethodDocuments,
          method_missing_documents: Math.max(0, physicalDocuments - extractionMethodDocuments),
          reliability_recorded_documents: extractionReliabilityDocuments,
          reliability_missing_documents: Math.max(0, physicalDocuments - extractionReliabilityDocuments),
        },
        lineage: {
          status: coverageStatus(physicalDocuments, recordedLineageDocuments),
          recorded_documents: recordedLineageDocuments,
          missing_documents: Math.max(0, physicalDocuments - recordedLineageDocuments),
          declared_contract_documents: inventoryCount(row.declared_lineage_documents),
          recognized_contract_documents: inventoryCount(row.recognized_lineage_documents),
          family_marker_documents: inventoryCount(row.family_lineage_documents),
        },
        missing_subfields: provenanceMissing,
      },
      recovery_plan: {
        status: inventoryCount(row.recovery_candidate_documents) ? "review_needed" : "no_candidates",
        candidate_documents: inventoryCount(row.recovery_candidate_documents),
        reason_counts: {
          no_stored_chunks: inventoryCount(row.empty_documents),
          blank_only_chunks: inventoryCount(row.blank_only_documents),
          ocr_partial_review: inventoryCount(row.ocr_partial_documents),
          extraction_method_missing: inventoryCount(row.unknown_text_source_documents),
          text_reliability_missing: inventoryCount(row.text_reliability_unknown_documents),
          source_record_id_missing: Math.max(0, physicalDocuments - sourceIdentityDocuments),
          derivation_lineage_missing: Math.max(0, physicalDocuments - recordedLineageDocuments),
          lineage_contract_unrecognized: inventoryCount(row.unrecognized_lineage_documents),
          provenance_receipt_unassessed: unassessedProvenanceDocuments,
        },
        blocking_signals: [
          ...(inventoryCount(row.unreadable_documents) ? ["records_without_readable_text"] : []),
          ...(inventoryCount(row.ocr_partial_documents) ? ["partial_ocr_receipts"] : []),
          ...(provenanceMissing.length ? ["incomplete_provenance_receipts"] : []),
        ],
        priority: inventoryCount(row.unreadable_documents)
          ? "high"
          : inventoryCount(row.recovery_candidate_documents)
            ? "review"
            : "none",
        priority_basis: inventoryCount(row.unreadable_documents)
          ? "stored records without nonblank searchable text"
          : inventoryCount(row.recovery_candidate_documents)
            ? "stored OCR or provenance receipts require review"
            : "no stored recovery condition was found",
        read_only: true,
      },
      receipt: registered
        ? {
            ...(row.stale_reason===GOOGLE_CONTENT_PENDING?{content_pending_count:row.content_pending_count}:{}),
            status: typeof row.status === "string" && row.status ? row.status : null,
            registered_at: inventoryTimestamp(row.created_at),
            first_ingest_observed_at: firstIngest.at,
            first_ingest_evidence: firstIngest.evidence,
            first_stored_ingest_at: inventoryTimestamp(row.first_stored_ingest_at),
            last_stored_ingest_at: inventoryTimestamp(row.last_stored_ingest_at),
            newest_item_at: inventoryTimestamp(row.newest_item_at),
            last_ingest_receipt_at: inventoryTimestamp(row.last_ingest_at),
            // Bank activity freshness is the slowest successful connection sync,
            // independently fenced from derived document writes.
            last_successful_run_at: inventoryTimestamp(kind === 'bank_activity' ? row.last_ingest_at
              : kind === "drive" ? Math.max(row.last_successful_run_at, row.last_drive_partial_at) || null
                : row.last_successful_run_at),
            // A bounded Messages page can deliver records without reaching
            // the current end. A held but completed walk proves the opposite.
            last_check_at: kind === "imessage" && latestRun?.metrics_version === 1
              ? (timestampMs(row.last_walk_at) <= now ? inventoryTimestamp(row.last_walk_at) : null)
              : zoom ? zoomStatus.last_check_at : sourceCheckpointPending(row.stale_reason)
              ? inventoryTimestamp(row.last_ingest_at)
              : attention?.checked_at || cloudCheck || quietCheckAt || withheldCheckAt ||
                localReadProgressAt(kind, latestRun) || registryCheck(row, latestRun, now) || inventoryTimestamp(row.last_successful_run_at),
            ...(sourceId === "zoom" && kind === "zoom" && zoomStatus ? { zoom: zoomStatus } : {}),
            complete_history_through: inventoryTimestamp(row.last_complete_sweep_at),
            reported_logical_documents: inventoryCount(row.reported_logical_documents),
            logical_matches_reported: inventoryCount(row.reported_logical_documents) === logicalDocuments,
            latest_run: latestRun,
            ...gmailSetAsideFields(parseGmailSetAside(row.gmail_set_aside)),
            ...(lastWithheld ? { last_withheld: {
              at: inventoryTimestamp(row.withheld_at), count: lastWithheld.count, reasons: lastWithheld.reasons,
            } } : {}),
          }
        : null,
      last_failure: lastFailure,
      freshness,
    };
  });

  if (rows.length !== total) {
    throw new Error("source inventory did not return the complete bounded snapshot");
  }
  if (documentPage.after === 0 && !receiptPage?.events && !receiptPage?.runs) {
    const states = await loadStates(env, rows.filter(row => row.registered).map(row => row.name), now, { zoomCounts: zoomStatus ?? undefined });
    for (const row of rows) if (states.get(row.name)) row.freshness.load_state = states.get(row.name);
  }
  const families = documentPage ? await inventoryFamilyDigests(env, rawRows) : undefined;
  return { total, rows, ...(documentPage ? { families } : {}),
    ...(receiptPage ? { retirements: (retirementResult?.results || []).map(row =>
      [row.source_name, row.event_id, sourceRetirementState(row).retiredAt]) } : {}) };
}

async function inventoryFamilyDigests(env, rawRows) {
  const key = await sourceRecoveryPrivacyKey(env);
  const families = [];
  for (const row of rawRows) {
    for (const family of JSON.parse(row.inventory_families || "[]")) {
      families.push([row.name, await opaqueInventoryRecordId(key, family)]);
    }
  }
  return families;
}

const sourceRecoveryMarkerSql = `
  SELECT i.schema_version AS schema_version,
         i.session_generation AS session_generation,
         i.outbox_generation AS outbox_generation,
         COALESCE((SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL),0) AS live_documents,
         COALESCE((SELECT MAX(rowid) FROM documents),0) AS document_high_water,
         COALESCE((SELECT SUM(rowid) FROM documents WHERE deleted_at IS NULL),0) AS document_rowid_sum,
         COALESCE((SELECT MAX(ingested_at) FROM documents WHERE deleted_at IS NULL),0) AS latest_document_ingest,
         COALESCE((SELECT SUM((rowid * (ingested_at % 1000003)) % 2147483629)
                    FROM documents WHERE deleted_at IS NULL),0) AS ingest_position_marker,
         COALESCE((SELECT SUM(CASE lower(COALESCE(text_source,''))
                           WHEN 'native' THEN 1 WHEN 'ocr' THEN 3 WHEN 'ocr_partial' THEN 7 ELSE 13 END)
                    FROM documents WHERE deleted_at IS NULL),0) AS extraction_marker,
         COALESCE((SELECT SUM(rowid * CASE lower(COALESCE(text_source,''))
                           WHEN 'native' THEN 1 WHEN 'ocr' THEN 3 WHEN 'ocr_partial' THEN 7 ELSE 13 END)
                    FROM documents WHERE deleted_at IS NULL),0) AS extraction_position_marker,
         COALESCE((SELECT SUM(CASE WHEN text_reliable=1 THEN 1 WHEN text_reliable=0 THEN 3 ELSE 7 END)
                    FROM documents WHERE deleted_at IS NULL),0) AS reliability_marker,
         COALESCE((SELECT SUM(rowid * CASE WHEN text_reliable=1 THEN 1 WHEN text_reliable=0 THEN 3 ELSE 7 END)
                    FROM documents WHERE deleted_at IS NULL),0) AS reliability_position_marker,
         COALESCE((SELECT SUM(length(COALESCE(meta,'')) + length(source) + length(source_id))
                    FROM documents WHERE deleted_at IS NULL),0) AS provenance_shape_marker,
         COALESCE((SELECT SUM(rowid * (
                           CASE WHEN trim(COALESCE(source_id,'')) != '' THEN 1 ELSE 3 END
                           + CASE WHEN json_valid(meta) AND json_type(meta,'$.evidence_lineage')='object' THEN 5 ELSE 11 END
                           + CASE WHEN json_valid(meta) AND (
                               (json_type(meta,'$.family_of')='text' AND length(trim(json_extract(meta,'$.family_of'))) > 0)
                               OR (json_type(meta,'$.part_of')='text' AND length(trim(json_extract(meta,'$.part_of'))) > 0)
                             ) THEN 17 ELSE 23 END
                           + CASE WHEN ${LINEAGE_SHAPE_SQL}=1 THEN 29 ELSE 31 END
                         )) FROM documents WHERE deleted_at IS NULL),0) AS provenance_position_marker,
         COALESCE((SELECT SUM(
                           COALESCE(provenance_receipt_version,0) * 3
                           + length(COALESCE(provenance_receipt_status,'')) * 5
                           + length(COALESCE(provenance_receipt_reason,'')) * 7
                           + length(COALESCE(provenance_receipt_digest,'')) * 11
                         ) FROM documents WHERE deleted_at IS NULL),0) AS provenance_assessment_marker,
         COALESCE((SELECT SUM(rowid * (
                           COALESCE(provenance_receipt_version,0) * 3
                           + length(COALESCE(provenance_receipt_status,'')) * 5
                           + length(COALESCE(provenance_receipt_reason,'')) * 7
                           + length(COALESCE(provenance_receipt_digest,'')) * 11
                         )) FROM documents WHERE deleted_at IS NULL),0) AS provenance_assessment_position_marker,
         COALESCE((SELECT COUNT(*) FROM chunks),0) AS chunks,
         COALESCE((SELECT MAX(id) FROM chunks),0) AS chunk_high_water,
         COALESCE((SELECT SUM(id) FROM chunks),0) AS chunk_id_sum,
         COALESCE((SELECT COUNT(*) FROM chunks WHERE trim(text) != ''),0) AS nonblank_chunks,
         COALESCE((SELECT SUM(id) FROM chunks WHERE trim(text) != ''),0) AS nonblank_chunk_id_sum,
         COALESCE((SELECT COUNT(*) FROM sources),0) AS sources,
         COALESCE((SELECT SUM(rowid * (
                           length(name) * 3 + length(kind) * 5 + length(COALESCE(zone,'')) * 7
                           + length(status) * 11 + length(COALESCE(sync_cursor,'')) * 13
                         )) FROM sources),0) AS source_position_marker,
         COALESCE((SELECT MAX(id) FROM source_events),0) AS source_event_high_water
    FROM install_state i
   WHERE i.id=1`;

/**
 * Shared one-pass candidate derivation for the recovery plan.
 *
 * The previous statement reused one materialised candidate set for page rows,
 * global totals, grouping, JSON aggregation, and a cursor probe. That was
 * locally efficient but exceeded D1's 30-second statement clock at 193,270
 * candidates. Page selection and the at-most-250 source summaries now run as
 * separate statements. Each statement scans the corpus once and remains
 * bracketed by the same opening and closing snapshot markers.
 */
const sourceRecoveryCandidatesSql = ({ includeCurrentCustomApi = true } = {}) => `${inventoryDocumentCtesSql({ includeCurrentCustomApi })},
  candidate_rows AS MATERIALIZED (
    SELECT f.*,
           COALESCE(s.kind,'unregistered') AS source_kind,
           s.zone AS source_zone,
           CASE WHEN s.name IS NULL THEN 0 ELSE 1 END AS registered,
           CASE WHEN f.chunk_count=0 THEN 1 ELSE 0 END AS reason_no_stored_chunks,
           CASE WHEN f.chunk_count>0 AND f.nonblank_chunk_count=0 THEN 1 ELSE 0 END AS reason_blank_only_chunks,
           CASE WHEN f.has_extraction_method=1 AND lower(COALESCE(f.text_source,''))='ocr_partial' THEN 1 ELSE 0 END AS reason_ocr_partial_review,
           CASE WHEN f.provenance_marker_valid=0 THEN 1 ELSE 0 END AS reason_provenance_receipt_unassessed,
           CASE WHEN f.has_extraction_method=0 THEN 1 ELSE 0 END AS reason_extraction_method_missing,
           CASE WHEN f.has_text_reliability=0 THEN 1 ELSE 0 END AS reason_text_reliability_missing,
           CASE WHEN f.has_source_identity=0 THEN 1 ELSE 0 END AS reason_source_record_id_missing,
           CASE WHEN f.has_lineage=0 THEN 1 ELSE 0 END AS reason_derivation_lineage_missing,
           CASE WHEN f.declared_lineage=1 AND f.recognized_lineage=0 THEN 1 ELSE 0 END AS reason_lineage_contract_unrecognized
      FROM document_flags f
      LEFT JOIN sources s ON s.name=f.inventory_source
     WHERE (?1 IS NULL OR f.inventory_source=?1)
       AND (
         f.nonblank_chunk_count=0
         OR (f.has_extraction_method=1 AND lower(COALESCE(f.text_source,''))='ocr_partial')
         OR f.provenance_marker_valid=0
         OR f.has_source_identity=0
         OR f.has_extraction_method=0
         OR f.has_text_reliability=0
         OR f.has_lineage=0
         OR (f.declared_lineage=1 AND f.recognized_lineage=0)
       )
  )`;

// Recovery is deliberately a plan, not one corpus-sized statement. The page
// and per-source reason summary each derive candidates in one bounded query.
// This prevents D1's 30-second statement clock from combining page selection,
// global totals, source grouping, and JSON aggregation into one all-or-nothing
// request on a large Brain.
const sourceRecoverySummarySqlFor = (options) => `${sourceRecoveryCandidatesSql(options)}
  ,source_groups AS MATERIALIZED (
    SELECT inventory_source AS source_id,
           source_kind,
           source_zone AS zone,
           COUNT(*) AS candidate_documents,
           SUM(reason_no_stored_chunks) AS no_stored_chunks,
           SUM(reason_blank_only_chunks) AS blank_only_chunks,
           SUM(reason_ocr_partial_review) AS ocr_partial_review,
           SUM(reason_provenance_receipt_unassessed) AS provenance_receipt_unassessed,
           SUM(reason_extraction_method_missing) AS extraction_method_missing,
           SUM(reason_text_reliability_missing) AS text_reliability_missing,
           SUM(reason_source_record_id_missing) AS source_record_id_missing,
           SUM(reason_derivation_lineage_missing) AS derivation_lineage_missing,
           SUM(reason_lineage_contract_unrecognized) AS lineage_contract_unrecognized
      FROM candidate_rows
     GROUP BY inventory_source,source_kind,source_zone
  ),
  global_summary AS (
    SELECT COUNT(*) AS recovery_source_group_total,
           COALESCE(SUM(candidate_documents),0) AS recovery_total,
           COALESCE(SUM(no_stored_chunks),0) AS total_no_stored_chunks,
           COALESCE(SUM(blank_only_chunks),0) AS total_blank_only_chunks,
           COALESCE(SUM(ocr_partial_review),0) AS total_ocr_partial_review,
           COALESCE(SUM(provenance_receipt_unassessed),0) AS total_provenance_receipt_unassessed,
           COALESCE(SUM(extraction_method_missing),0) AS total_extraction_method_missing,
           COALESCE(SUM(text_reliability_missing),0) AS total_text_reliability_missing,
           COALESCE(SUM(source_record_id_missing),0) AS total_source_record_id_missing,
           COALESCE(SUM(derivation_lineage_missing),0) AS total_derivation_lineage_missing,
           COALESCE(SUM(lineage_contract_unrecognized),0) AS total_lineage_contract_unrecognized
      FROM source_groups
  ),
  paged_source_groups AS (
    SELECT *
      FROM source_groups
     WHERE (?2 IS NULL OR source_id>?2)
     ORDER BY source_id
     LIMIT (?3 - 1)
  )
    SELECT paged_source_groups.*,global_summary.*,0 AS summary_only
      FROM paged_source_groups CROSS JOIN global_summary
    UNION ALL
    SELECT NULL,NULL,NULL,0,0,0,0,0,0,0,0,0,0,
           global_summary.*,1 AS summary_only
      FROM global_summary
     ORDER BY summary_only DESC,source_id`;
export const sourceRecoverySummarySql = sourceRecoverySummarySqlFor();

const sourceRecoverySqlFor = (options) => `${sourceRecoveryCandidatesSql(options)}
  SELECT candidate_rows.document_rowid,
         candidate_rows.doc_uid,
         candidate_rows.physical_source,
         candidate_rows.source_id,
         candidate_rows.ingested_at,
         -- Read for the returned page only. The JS boundary re-derives each
         -- record's receipt from its stored metadata, so the metadata has to
         -- reach it, but a scalar subquery keyed on the rowid fetches at most
         -- one page of them instead of carrying every candidate's metadata
         -- through the corpus-sized CTEs above.
         (SELECT meta FROM documents WHERE rowid=candidate_rows.document_rowid) AS meta,
         candidate_rows.text_source,
         candidate_rows.text_reliable,
         candidate_rows.provenance_receipt_version,
         candidate_rows.provenance_receipt_status,
         candidate_rows.provenance_receipt_reason,
         candidate_rows.provenance_receipt_digest,
         candidate_rows.provenance_marker_valid,
         candidate_rows.family_doc_uid,
         candidate_rows.inventory_source,
         candidate_rows.chunk_count,
         candidate_rows.nonblank_chunk_count,
         candidate_rows.has_source_identity,
         candidate_rows.has_extraction_method,
         candidate_rows.has_text_reliability,
         candidate_rows.declared_lineage,
         candidate_rows.recognized_lineage,
         candidate_rows.family_lineage,
         candidate_rows.has_lineage,
         candidate_rows.source_kind,
         candidate_rows.source_zone,
         candidate_rows.registered,
         candidate_rows.reason_no_stored_chunks,
         candidate_rows.reason_blank_only_chunks,
         candidate_rows.reason_ocr_partial_review,
         candidate_rows.reason_provenance_receipt_unassessed,
         candidate_rows.reason_extraction_method_missing,
         candidate_rows.reason_text_reliability_missing,
         candidate_rows.reason_source_record_id_missing,
         candidate_rows.reason_derivation_lineage_missing,
         candidate_rows.reason_lineage_contract_unrecognized
    FROM candidate_rows
   WHERE document_rowid>?2
   ORDER BY document_rowid ASC
   LIMIT ?3`;
export const sourceRecoverySql = sourceRecoverySqlFor();

export function sourceRecoveryPlan({
  source = null,
  afterRowId = 0,
  afterSourceId = null,
  limit = 100,
  // False only on a pre-0048 schema, which has no custom API documents.
  customApiPointerTables = true,
} = {}) {
  const options = { includeCurrentCustomApi: customApiPointerTables };
  return Object.freeze([
    Object.freeze({
      kind: "source_summary",
      sql: customApiPointerTables ? sourceRecoverySummarySql : sourceRecoverySummarySqlFor(options),
      // One independent global-summary row plus up to page-size + 1 source
      // groups. The extra group is the truncation probe.
      binds: Object.freeze([source, afterSourceId, SOURCE_RECOVERY_MAX_PAGE_SIZE + 2]),
    }),
    Object.freeze({
      kind: "candidate_page",
      sql: customApiPointerTables ? sourceRecoverySql : sourceRecoverySqlFor(options),
      binds: Object.freeze([source, afterRowId, limit + 1]),
    }),
  ]);
}

function normalizedRecoveryMarker(row) {
  if (!row || typeof row !== "object") throw new Error("source recovery marker is unavailable");
  const marker = {};
  for (const field of [
    "schema_version", "session_generation", "outbox_generation", "live_documents", "document_high_water", "document_rowid_sum",
    "latest_document_ingest", "ingest_position_marker", "extraction_marker", "extraction_position_marker",
    "reliability_marker", "reliability_position_marker", "provenance_shape_marker", "provenance_position_marker",
    "provenance_assessment_marker", "provenance_assessment_position_marker",
    "chunks", "chunk_high_water", "chunk_id_sum", "nonblank_chunks", "nonblank_chunk_id_sum",
    "sources", "source_position_marker", "source_event_high_water",
  ]) {
    const value = Number(row[field]);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`source recovery marker has an invalid ${field}`);
    }
    marker[field] = value;
  }
  return marker;
}

async function sourceRecoveryMarker(env) {
  return normalizedRecoveryMarker(await env.DB.prepare(sourceRecoveryMarkerSql).first());
}

async function sourceRecoveryPrivacyKey(env) {
  const secret = String(env?.SESSION_SIGNING_KEY || "");
  if (!secret) throw new Error("source recovery privacy key is unavailable");
  const encoder = new TextEncoder();
  return cryptoStep(() => crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  ));
}

async function opaqueInventoryRecordId(key, docUid) {
  const encoder = new TextEncoder();
  const digest = await cryptoStep(() => crypto.subtle.sign(
    "HMAC", key, encoder.encode(`financial-brain-source-record-v1\u0000${String(docUid)}`),
  ));
  return `hmac-sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Return one bounded page of records that need provenance or OCR review.
 *
 * No title, URI, provider id, source-local path, content, metadata, or raw
 * document uid crosses this boundary. The opaque digest is a stable way to
 * compare a later approved repair receipt with this preview, not a write
 * capability. The opening and closing markers refuse a page that overlaps a
 * corpus change.
 */
export async function sourceRecoveryCandidates(env, {
  source = null,
  afterRowId = 0,
  afterSourceId = null,
  limit = 100,
} = {}) {
  const normalizedSource = source === null ? null : String(source);
  if (normalizedSource !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalizedSource)) {
    throw new TypeError("source recovery filter needs a normalized source name");
  }
  if (!Number.isSafeInteger(afterRowId) || afterRowId < 0) {
    throw new TypeError("source recovery cursor is invalid");
  }
  if (afterSourceId !== null &&
      (typeof afterSourceId !== "string" ||
       !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(afterSourceId))) {
    throw new TypeError("source recovery source-group cursor is invalid");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SOURCE_RECOVERY_MAX_PAGE_SIZE) {
    throw new TypeError("source recovery page size is invalid");
  }

  const openingMarker = await sourceRecoveryMarker(env);
  const { summaryResult, result } = await readWithCustomApiVisibility(env, async (customApiPointerTables) => {
    const [summaryStep, pageStep] = sourceRecoveryPlan({
      source: normalizedSource,
      afterRowId,
      afterSourceId,
      limit,
      customApiPointerTables,
    });
    return {
      summaryResult: await env.DB.prepare(summaryStep.sql)
        .bind(...summaryStep.binds)
        .all(),
      result: await env.DB.prepare(pageStep.sql)
        .bind(...pageStep.binds)
        .all(),
    };
  }, { probe: false });
  const closingMarker = await sourceRecoveryMarker(env);
  if (JSON.stringify(openingMarker) !== JSON.stringify(closingMarker)) {
    const error = new Error("source recovery inventory changed during the read");
    error.code = "source_recovery_changed";
    throw error;
  }

  const rawRows = Array.isArray(result?.results) ? result.results : [];
  const rawGroups = Array.isArray(summaryResult?.results) ? summaryResult.results : [];
  if (rawGroups.length > SOURCE_RECOVERY_MAX_PAGE_SIZE + 2) {
    throw new Error("source recovery source summary exceeds its declared bound");
  }
  const summaryRows = rawGroups.filter((row) => Number(row?.summary_only) === 1);
  const returnedGroupRows = rawGroups.filter((row) => Number(row?.summary_only) === 0);
  if (summaryRows.length !== 1 || summaryRows.length + returnedGroupRows.length !== rawGroups.length) {
    throw new Error("source recovery global summary is unavailable");
  }
  const summaryRow = summaryRows[0];
  const groupRows = returnedGroupRows.slice(0, SOURCE_RECOVERY_MAX_PAGE_SIZE);
  const sourceGroupsTruncated = returnedGroupRows.length > SOURCE_RECOVERY_MAX_PAGE_SIZE;
  const sourceGroupsCursor = sourceGroupsTruncated && groupRows.length
    ? String(groupRows[groupRows.length - 1]?.source_id || "")
    : null;
  const pageRows = rawRows.slice(0, limit);
  const reasonFields = Object.freeze([
    "no_stored_chunks", "blank_only_chunks", "ocr_partial_review",
    "provenance_receipt_unassessed", "extraction_method_missing",
    "text_reliability_missing", "source_record_id_missing",
    "derivation_lineage_missing", "lineage_contract_unrecognized",
  ]);
  const total = inventoryCount(summaryRow.recovery_total);
  const reasonCounts = Object.fromEntries(reasonFields.map((reason) => [
    reason,
    inventoryCount(summaryRow[`total_${reason}`]),
  ]));
  const globalBlockingSignals = [
    ...(reasonCounts.no_stored_chunks || reasonCounts.blank_only_chunks
      ? ["records_without_readable_text"]
      : []),
    ...(reasonCounts.ocr_partial_review ? ["partial_ocr_receipts"] : []),
    ...(reasonCounts.provenance_receipt_unassessed || reasonCounts.extraction_method_missing ||
        reasonCounts.text_reliability_missing || reasonCounts.source_record_id_missing ||
        reasonCounts.derivation_lineage_missing || reasonCounts.lineage_contract_unrecognized
      ? ["incomplete_provenance_receipts"]
      : []),
  ];
  const sourceGroups = groupRows.map((group) => {
    const sourceId = String(group?.source_id || "");
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(sourceId)) {
      throw new Error("source recovery source summary contains an invalid source identity");
    }
    const reasons = Object.fromEntries(reasonFields.map((reason) => [
      reason,
      inventoryCount(group[reason]),
    ]));
    const blockingSignals = [
      ...(reasons.no_stored_chunks || reasons.blank_only_chunks ? ["records_without_readable_text"] : []),
      ...(reasons.ocr_partial_review ? ["partial_ocr_receipts"] : []),
      ...(reasons.provenance_receipt_unassessed || reasons.extraction_method_missing || reasons.text_reliability_missing ||
          reasons.source_record_id_missing || reasons.derivation_lineage_missing ||
          reasons.lineage_contract_unrecognized ? ["incomplete_provenance_receipts"] : []),
    ];
    return {
      source_id: sourceId,
      source_kind: String(group.source_kind || "unregistered"),
      zone: typeof group.zone === "string" && group.zone.trim() ? group.zone.trim() : null,
      candidate_documents: inventoryCount(group.candidate_documents),
      reason_counts: reasons,
      blocking_signals: blockingSignals,
      priority: blockingSignals.includes("records_without_readable_text") ? "high" : "review",
      priority_basis: blockingSignals.includes("records_without_readable_text")
        ? "stored records without nonblank searchable text"
        : "stored OCR or provenance receipts require review",
    };
  });
  const sourceGroupTotal = inventoryCount(summaryRow.recovery_source_group_total);
  const privacyKey = pageRows.length ? await sourceRecoveryPrivacyKey(env) : null;
  const candidates = await Promise.all(pageRows.map(async (row) => {
    const sourceId = String(row.inventory_source || "");
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(sourceId)) {
      const error = new Error("source recovery inventory contains an invalid source identity");
      error.code = "source_inventory_invalid_source";
      throw error;
    }
    const chunkCount = inventoryCount(row.chunk_count);
    const nonblankChunks = inventoryCount(row.nonblank_chunk_count);
    const storedAssessment = await storedProvenanceMarkerAssessment({
      ...row,
      source: row.physical_source,
    });
    const provenanceAssessed = storedAssessment.provenance_assessed === true &&
      storedAssessment.provenance_marker_valid === true;
    const extractionMethod = provenanceAssessed &&
      ["native", "ocr", "ocr_partial"].includes(storedAssessment.text_source)
      ? storedAssessment.text_source
      : "unknown";
    const hasSourceIdentity = provenanceAssessed &&
      (row.has_source_identity === 1 || String(row.has_source_identity) === "1");
    const hasExtractionMethod = provenanceAssessed &&
      (row.has_extraction_method === 1 || String(row.has_extraction_method) === "1");
    const hasTextReliability = provenanceAssessed &&
      (row.has_text_reliability === 1 || String(row.has_text_reliability) === "1");
    const declaredLineage = provenanceAssessed &&
      (row.declared_lineage === 1 || String(row.declared_lineage) === "1");
    const recognizedLineage = provenanceAssessed &&
      (row.recognized_lineage === 1 || String(row.recognized_lineage) === "1");
    const familyLineage = provenanceAssessed &&
      (row.family_lineage === 1 || String(row.family_lineage) === "1");
    const hasLineage = provenanceAssessed &&
      (row.has_lineage === 1 || String(row.has_lineage) === "1");
    const missingFields = [];
    if (!provenanceAssessed) missingFields.push("validated_provenance_receipt");
    if (!hasSourceIdentity) missingFields.push("source_record_id");
    if (!hasExtractionMethod) missingFields.push("extraction_method");
    if (!hasTextReliability) missingFields.push("text_reliability");
    if (!hasLineage) missingFields.push("derivation_lineage");
    if (declaredLineage && !recognizedLineage) missingFields.push("recognized_lineage_contract");
    const reasons = [];
    if (chunkCount === 0) reasons.push("no_stored_chunks");
    else if (nonblankChunks === 0) reasons.push("blank_only_chunks");
    if (extractionMethod === "ocr_partial") reasons.push("ocr_partial_review");
    if (!provenanceAssessed) reasons.push("provenance_receipt_unassessed");
    if (!hasExtractionMethod) reasons.push("extraction_method_missing");
    if (!hasTextReliability) reasons.push("text_reliability_missing");
    if (!hasSourceIdentity) reasons.push("source_record_id_missing");
    if (!hasLineage) reasons.push("derivation_lineage_missing");
    if (declaredLineage && !recognizedLineage) reasons.push("lineage_contract_unrecognized");
    const recordId = await opaqueInventoryRecordId(privacyKey, row.doc_uid);
    const likelyOcrCandidate = nonblankChunks === 0 && !["ocr", "ocr_partial"].includes(extractionMethod);
    const ocrRetryCandidate = nonblankChunks === 0 && ["ocr", "ocr_partial"].includes(extractionMethod);
    return {
      record_id: recordId,
      locator: { kind: "opaque_document_digest", value: recordId, reversible: false },
      source_id: sourceId,
      source_kind: String(row.source_kind || "unregistered"),
      registered: row.registered === 1 || String(row.registered) === "1",
      zone: typeof row.source_zone === "string" && row.source_zone.trim() ? row.source_zone.trim() : null,
      ingested_at: inventoryTimestamp(row.ingested_at),
      text: {
        extraction_method: extractionMethod,
        text_reliable: hasTextReliability ? storedAssessment.text_reliable : null,
        chunks: chunkCount,
        nonblank_chunks: nonblankChunks,
        content_state: nonblankChunks > 0 ? "readable" : (chunkCount > 0 ? "blank_only" : "empty"),
        scan_only_status: "unavailable",
      },
      ocr: {
        likely_candidate: likelyOcrCandidate,
        retry_candidate: ocrRetryCandidate,
        partial_review: extractionMethod === "ocr_partial",
        basis: likelyOcrCandidate
          ? "no nonblank stored text and no recorded prior OCR"
          : ocrRetryCandidate
            ? "no nonblank stored text after recorded OCR"
            : extractionMethod === "ocr_partial"
              ? "the ingestion receipt records partial OCR"
              : null,
      },
      provenance: {
        status: provenanceAssessed
          ? storedAssessment.provenance_status
          : "unavailable",
        receipt_validation_status: provenanceAssessed ? "validated" : "unassessed",
        source_identity_status: hasSourceIdentity ? "complete" : "unavailable",
        extraction_status: hasExtractionMethod && hasTextReliability
          ? "complete"
          : (hasExtractionMethod || hasTextReliability ? "partial" : "unavailable"),
        lineage_status: hasLineage ? "complete" : "unavailable",
        lineage_basis: recognizedLineage
          ? "recognized_contract"
          : familyLineage
            ? "recorded_family_marker"
            : declaredLineage
              ? "unrecognized_contract"
              : "not_recorded",
        missing_subfields: missingFields,
      },
      reasons,
      plan: {
        mode: "preview_only",
        suggested_next_step: likelyOcrCandidate
          ? "review_original_for_ocr"
          : ocrRetryCandidate
            ? "review_empty_ocr_result"
            : extractionMethod === "ocr_partial"
              ? "review_partial_ocr_result"
              : "recover_provenance_receipt",
      },
    };
  }));

  return {
    total,
    rows: candidates,
    truncated: rawRows.length > limit,
    nextAfterRowId: rawRows.length > limit && pageRows.length
      ? inventoryCount(pageRows[pageRows.length - 1].document_rowid)
      : null,
    marker: openingMarker,
    summary: {
      status: total ? "review_needed" : "no_candidates",
      read_only: true,
      candidate_documents: total,
      candidate_source_groups: sourceGroupTotal,
      source_groups_returned: sourceGroups.length,
      source_groups_truncated: sourceGroupsTruncated,
      source_groups_cursor: sourceGroupsCursor,
      source_group_details: sourceGroupsTruncated
        ? "continue_from_source_groups_cursor"
        : "complete",
      candidate_pages_at_max_size: Math.ceil(total / SOURCE_RECOVERY_MAX_PAGE_SIZE),
      maximum_page_size: SOURCE_RECOVERY_MAX_PAGE_SIZE,
      priority: globalBlockingSignals.includes("records_without_readable_text")
        ? "high"
        : total
          ? "review"
          : "none",
      blocking_signals: globalBlockingSignals,
      reason_counts: reasonCounts,
      source_groups: sourceGroups,
    },
  };
}

// Ninety-nine ids plus the queued_at value exactly fit the installer's shared
// 100-bind D1 ceiling. Keep this independent from the drain's 100-row batch.
export const VECTOR_BOOTSTRAP_PAGE_SIZE = 99;

/**
 * Advance one crash-resumable legacy projection page.
 *
 * The migration only records a high-water mark. Each call enqueues at most 99
 * rows in one INSERT..SELECT and advances the epoch-bound cursor in the same
 * D1 transaction. Callers must drain the current page to exact visibility
 * before asking for another, which caps bootstrap queue growth and makes a
 * 736k-chunk upgrade resumable without one trigger-amplified migration.
 */
export async function bootstrapVectorProjectionPage(env, {
  pageSize = VECTOR_BOOTSTRAP_PAGE_SIZE,
  now = Date.now(),
} = {}) {
  const limit = Number.isInteger(pageSize)
    ? Math.min(VECTOR_BOOTSTRAP_PAGE_SIZE, Math.max(1, pageSize))
    : VECTOR_BOOTSTRAP_PAGE_SIZE;
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("vector bootstrap time is invalid");

  const state = await env.DB.prepare(
    `SELECT vector_projection_status AS status,
            vector_projection_bootstrap_epoch AS epoch,
            vector_projection_bootstrap_cursor AS cursor,
            vector_projection_bootstrap_high_water AS high_water,
            (${EXACT_PROJECTED_CHUNKS_SQL}) AS chunks,
            (SELECT count(*) FROM (
              SELECT 1 FROM vector_outbox
               WHERE queued_at >= -9223372036854775808
               ORDER BY queued_at LIMIT ${OUTBOX_DISPLAY_LIMIT}
            )) AS pending
       FROM install_state WHERE id = 1 AND schema_version >= 12`
  ).first();
  if (!state || !["verified", "pending", "bootstrap_required"].includes(String(state.status))) {
    throw new Error("vector bootstrap state is unavailable");
  }
  const epoch = Number(state.epoch);
  const chunks = Number(state.chunks);
  const pending = Number(state.pending);
  if (![epoch, chunks, pending].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("vector bootstrap counts are invalid");
  }
  if (state.status !== "bootstrap_required") {
    return {
      bootstrap: true,
      complete: true,
      chunks,
      page_chunks: 0,
      queued: 0,
      already_queued: pending,
      pending,
      epoch,
    };
  }
  if (pending > 0) {
    return {
      bootstrap: true,
      complete: false,
      blocked_on_drain: true,
      chunks,
      page_chunks: 0,
      queued: 0,
      already_queued: pending,
      pending,
      epoch,
    };
  }

  const cursor = state.cursor === null || state.cursor === undefined ? "" : String(state.cursor);
  const highWater = state.high_water === null || state.high_water === undefined
    ? ""
    : String(state.high_water);
  if (chunks > 0 && !highWater) {
    throw new Error("vector bootstrap cursor is invalid");
  }
  const { results: candidates } = await env.DB.prepare(
    `SELECT chunk_uid FROM chunks
      WHERE chunk_uid > ?1 AND chunk_uid <= ?2
      ORDER BY chunk_uid LIMIT ?3`
  ).bind(cursor, highWater, limit + 1).all();
  if (!Array.isArray(candidates)) throw new Error("vector bootstrap page is invalid");
  const page = candidates.slice(0, limit);
  const hasMore = candidates.length > limit;
  const nextCursor = hasMore ? String(page.at(-1)?.chunk_uid || "") : highWater;
  if (page.length && !nextCursor) throw new Error("vector bootstrap page cursor is invalid");
  const nextStatus = hasMore ? "bootstrap_required" : "pending";

  const statements = [];
  if (page.length) {
    const pageIds = page.map((row) => String(row?.chunk_uid || ""));
    if (pageIds.some((id) => !id)) {
      throw new Error("vector bootstrap page identity is invalid");
    }
    const placeholders = pageIds.map((_, index) => `?${index + 1}`).join(",");
    statements.push(env.DB.prepare(
      `INSERT INTO vector_outbox
         (chunk_uid, vector_id, op, queued_at, attempts, last_error)
       SELECT c.chunk_uid, COALESCE(c.vector_id, c.chunk_uid), 'upsert', ?${pageIds.length + 1}, 0, NULL
         FROM chunks c
        WHERE c.chunk_uid IN (${placeholders})
       ON CONFLICT(chunk_uid) DO UPDATE SET
         vector_id=excluded.vector_id, op='upsert', queued_at=excluded.queued_at,
         attempts=0, last_error=NULL`
    ).bind(...pageIds, now));
  }
  statements.push(env.DB.prepare(
    `UPDATE install_state
        SET vector_projection_status = ?5,
            vector_projection_bootstrap_cursor = ?4
      WHERE id = 1 AND schema_version >= 12
        AND vector_projection_status = 'bootstrap_required'
        AND vector_projection_bootstrap_epoch = ?1
        AND COALESCE(vector_projection_bootstrap_cursor, '') = ?2
        AND COALESCE(vector_projection_bootstrap_high_water, '') = ?3`
  ).bind(epoch, cursor, highWater, nextCursor, nextStatus));
  const results = await env.DB.batch(statements);
  if (!Array.isArray(results) || results.length !== statements.length ||
      drainLeaseChanges(results.at(-1)) !== 1) {
    throw new Error("vector bootstrap epoch changed; retry from durable state");
  }
  const after = await env.DB.prepare(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM vector_outbox
        WHERE queued_at >= -9223372036854775808
        ORDER BY queued_at LIMIT ${OUTBOX_DISPLAY_LIMIT}
     )`
  ).first();
  const afterPending = Number(after?.n);
  if (!Number.isSafeInteger(afterPending) || afterPending < 0) {
    throw new Error("vector bootstrap outbox receipt is invalid");
  }
  return {
    bootstrap: true,
    complete: !hasMore,
    blocked_on_drain: false,
    chunks,
    page_chunks: page.length,
    queued: afterPending,
    already_queued: 0,
    pending: afterPending,
    epoch,
  };
}

export const ACCELERATED_BOOTSTRAP_PAGE_SIZE = 1000;
export const ACCELERATED_BOOTSTRAP_WINDOW = 3;
const ACCELERATED_BOOTSTRAP_CONCURRENCY = 6;
const ACCELERATED_BOOTSTRAP_PROTOCOL = "bootstrap-v2";
// A residue-only re-projection epoch walks only chunks that still hold a queued
// upsert row instead of the whole corpus. Its marker is
// install_state.vector_projection_residue_epoch (migration 0036), set to the
// epoch it opened and left in place afterwards as the durable record that that
// epoch WAS a residue epoch (the anti-reopen guard reads it).
//
// THE INVARIANT THE DESIGN RESTS ON. Openness is a CONJUNCTION: the column
// equals vector_projection_bootstrap_epoch AND the status is
// bootstrap_required. That pair must never coincide by accident, because a
// brain that wrongly reads as an open residue walk would page its OUTBOX
// instead of its corpus, silently omitting every chunk with no queued row and
// never verifying. It holds because only two paths write bootstrap_required
// onto an existing brain: resetVectorProjectionBootstrap, which advances the
// epoch in the same statement so a stale column cannot match, and the open
// itself, which sets the column, the epoch and the status together in one
// fenced batch. (cmdMigrate's install_state upsert also names that status, but
// only in its INSERT arm; its ON CONFLICT clause updates just the slug and the
// schema and gate versions, so it cannot move an existing brain's epoch.)
//
// It is deliberately NOT the protocol column: every shipped Worker branches on that column, and the
// legacy branch deletes queued upserts before it refuses, so an interrupted
// residue epoch re-run from an older kit would have lost the queue. An older
// Worker never reads the residue column. Meeting an OPEN residue epoch it sees
// an ordinary v2 walk: it drains the queued rows through its paused drain, then
// walks the whole range and re-embeds them (wasteful, never lossy; measured
// against main: every vector present, nothing deleted), and its final receipt
// fails its own base-count invariant once, after which a re-run completes.
export const RESIDUE_REPROJECTION_SCHEMA = 36;
// Residue behaviour applies only while the residue walk is actually OPEN: the
// column names this epoch and the status is bootstrap_required. Once the walk
// has ended, every queued row drains the ordinary way, so a later small queue
// can never be skipped.
function residueWalkOpen(state) {
  return state.status === "bootstrap_required" &&
    state.residue_epoch !== null && state.residue_epoch !== undefined &&
    Number.isSafeInteger(Number(state.residue_epoch)) && Number(state.residue_epoch) === state.epoch;
}

async function mapBounded(values, limit, operation) {
  const output = new Array(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      output[index] = await operation(values[index], index);
    }
  });
  await Promise.all(workers);
  return output;
}

async function bootstrapStateV2(env) {
  const state = await env.DB.prepare(
    `SELECT schema_version, vector_projection_status AS status,
            vector_projection_bootstrap_epoch AS epoch,
            vector_projection_bootstrap_cursor AS cursor,
            vector_projection_bootstrap_high_water AS high_water,
            vector_projection_bootstrap_protocol AS protocol,
            vector_projection_bootstrap_base_count AS base_count
       FROM install_state WHERE id = 1`
  ).first();
  if (!state || Number(state.schema_version) < 13) {
    throw new Error("the accelerated vector bootstrap schema is not active");
  }
  const epoch = Number(state.epoch);
  const baseCount = Number(state.base_count);
  if (!Number.isSafeInteger(epoch) || epoch < 0 ||
      !Number.isSafeInteger(baseCount) || baseCount < 0) {
    throw new Error("the accelerated vector bootstrap state is invalid");
  }
  // The residue column arrives in migration 0036; older fixtures and brains
  // simply have no residue epoch.
  let residueEpoch = null;
  if (Number(state.schema_version) >= RESIDUE_REPROJECTION_SCHEMA) {
    const residue = await env.DB.prepare(
      "SELECT vector_projection_residue_epoch AS residue_epoch FROM install_state WHERE id = 1"
    ).first();
    residueEpoch = residue?.residue_epoch === null || residue?.residue_epoch === undefined
      ? null
      : Number(residue.residue_epoch);
  }
  return {
    ...state,
    epoch,
    baseCount,
    residue_epoch: residueEpoch,
    cursor: state.cursor === null || state.cursor === undefined ? "" : String(state.cursor),
    highWater: state.high_water === null || state.high_water === undefined ? "" : String(state.high_water),
  };
}

async function acceleratedBootstrapReceipt(env, phase, blocked = null, options = null) {
  const state = await bootstrapStateV2(env);
  const [counts, queue, batches, readiness] = await Promise.all([
    env.DB.prepare("SELECT count(*) AS n FROM chunks").first(),
    // `remaining` (below) is a CHUNK count: total chunks minus the base plus
    // confirmed batches, and the base/confirmed math treats every live-chunk
    // upsert row as "pending" regardless of quarantine (RESIDUE_UNPROJECTED_
    // FROM_SQL does not filter on it), so a quarantined upsert is already
    // correctly reflected in `remaining` and belongs in `queued` too. A DELETE
    // row or an ORPHAN upsert (chunk already gone) is neither, and outside
    // legacy_drain phase that now matters: residue mode never blocks the walk
    // on such a row (it is surfaced instead via blocked_on/blocked_rows), so
    // one left in the outbox while phase is waiting/building would otherwise
    // inflate queued+submitted past remaining and the CLI's own reconcile
    // check would die with no name and no remedy. During legacy_drain the
    // opposite is deliberate: a zero-chunk corpus can still have many deletes
    // to drain, and the CLI exempts that phase from the check for exactly
    // that reason, so this exclusion must not apply there.
    env.DB.prepare(
      `SELECT count(*) AS n,
              sum(CASE WHEN o.submitted_mutation_id IS NULL AND (?1=0 OR (o.op='upsert' AND c.chunk_uid IS NOT NULL))
                      THEN 1 ELSE 0 END) AS queued,
              sum(CASE WHEN o.submitted_mutation_id IS NOT NULL AND (?1=0 OR (o.op='upsert' AND c.chunk_uid IS NOT NULL))
                      THEN 1 ELSE 0 END) AS submitted,
              sum(CASE WHEN o.op='upsert' AND c.chunk_uid IS NOT NULL THEN 1 ELSE 0 END) AS pending_upserts,
              sum(CASE WHEN s.quarantined_at IS NOT NULL THEN 1 ELSE 0 END) AS failed,
              sum(CASE WHEN s.quarantined_at IS NULL AND COALESCE(s.attempts,o.attempts,0)>0 THEN 1 ELSE 0 END) AS retrying
         FROM vector_outbox o
         LEFT JOIN chunks c ON c.chunk_uid=o.chunk_uid
         LEFT JOIN vector_outbox_retry_state s
           ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation`
    ).bind(phase === "legacy_drain" ? 0 : 1).first(),
    env.DB.prepare(
      `SELECT COALESCE(sum(CASE WHEN status='confirmed' THEN row_count ELSE 0 END),0) AS confirmed,
              sum(CASE WHEN status IN ('queued','submitted') THEN 1 ELSE 0 END) AS in_flight
         FROM vector_bootstrap_batches WHERE epoch=?1`
    ).bind(state.epoch).first(),
    vectorReadiness(env),
  ]);
  const total = Number(counts?.n);
  const historicalConfirmed = state.status === "verified"
    ? state.baseCount
    : state.baseCount + Number(batches?.confirmed || 0);
  const pendingUpserts = Number(queue?.pending_upserts || 0);
  const queued = Number(queue?.queued || 0);
  const submitted = Number(queue?.submitted || 0);
  const failed = Number(queue?.failed || 0);
  const retrying = Number(queue?.retrying || 0);
  const inFlight = Number(batches?.in_flight || 0);
  if (![total, historicalConfirmed, pendingUpserts, queued, submitted, failed, retrying, inFlight].every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  ) || pendingUpserts > total || inFlight > ACCELERATED_BOOTSTRAP_WINDOW) {
    throw new Error("the accelerated vector bootstrap receipt is invalid");
  }
  // Confirmed batch rows describe the earlier corpus cut. Ordinary writes can
  // replace or delete those chunks before the next upgrade pause, so that old
  // count must not certify a current chunk whose upsert is still outstanding.
  // Deletes are separate cleanup work: a zero-chunk corpus can still have many
  // vectors waiting to be deleted. Keep their queued/submitted counts explicit.
  // A pending projection stays in this phase even after its queue clears while
  // the provider count catches up. No history, cursor, or epoch is rewritten.
  const currentCorpusReceipt = phase === "legacy_drain" || state.status === "pending";
  const confirmed = currentCorpusReceipt
    ? Math.min(historicalConfirmed, total - pendingUpserts)
    : historicalConfirmed;
  if (confirmed > total) {
    throw new Error("the accelerated vector bootstrap receipt is invalid");
  }
  const complete = state.status === "verified" && confirmed === total &&
    queued === 0 && submitted === 0 && inFlight === 0 && failed === 0 &&
    readiness.ready === true && readiness.expected_vectors === total &&
    readiness.actual_vectors === total;
  return {
    protocol: ACCELERATED_BOOTSTRAP_PROTOCOL,
    // A queue-empty bulk bootstrap may await the provider count while pending.
    // Clamp to the current corpus without inventing a return to legacy work.
    phase: complete ? "complete" : phase,
    epoch: state.epoch,
    total,
    confirmed,
    queued,
    submitted,
    remaining: total - confirmed,
    in_flight_batches: inFlight,
    failed,
    // Kept distinct from current-generation quarantine: provider visibility
    // retries remain eligible after backoff and do not require operator repair.
    retrying,
    complete,
    vector_ready: readiness.ready === true,
    expected_vectors: total,
    actual_vectors: readiness.actual_vectors,
    // The fields below exist only for a CLI that declared receipt contract 2.
    // A 0.4.1-kit CLI validates receipts against an exact field list, so a new
    // Worker must answer it in the old shape.
    ...(Number(options?.contract) >= 2 && residueWalkOpen(state)
      ? { reprojected_residue: await residueReprojectedRows(env, state) }
      : {}),
    ...(Number(options?.contract) >= 2 && blocked && ["quarantine", "fence", "cleanup"].includes(blocked.blocked_on)
      ? { blocked_on: blocked.blocked_on, blocked_rows: Number(blocked.blocked_rows) || 0 }
      : {}),
  };
}

/** The queued chunks this residue epoch re-embeds: the count its receipt row recorded at the open. */
async function residueReprojectedRows(env, state) {
  const row = await env.DB.prepare(
    "SELECT rows FROM vector_projection_events WHERE kind=?1 AND epoch_after=?2 ORDER BY id DESC LIMIT 1"
  ).bind(RESIDUE_REPROJECTION_EVENT, state.epoch).first();
  const rows = Number(row?.rows);
  return Number.isSafeInteger(rows) && rows >= 0 ? rows : 0;
}

async function activateAcceleratedBootstrap(env, state) {
  if (state.protocol === ACCELERATED_BOOTSTRAP_PROTOCOL) return state;
  if (state.protocol !== null && state.protocol !== undefined && state.protocol !== "") {
    throw new Error("the vector bootstrap protocol is not supported by this Worker");
  }
  const pending = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
  if (Number(pending?.n || 0) !== 0) return null;
  const result = await env.DB.prepare(
    `UPDATE install_state
        SET vector_projection_bootstrap_protocol=?2,
            vector_projection_bootstrap_base_count=(
              SELECT count(*) FROM chunks
               WHERE chunk_uid <= COALESCE(vector_projection_bootstrap_cursor,'')
            ),
            vector_projection_bootstrap_high_water=(SELECT MAX(chunk_uid) FROM chunks)
      WHERE id=1 AND schema_version>=13
        AND vector_projection_bootstrap_epoch=?1
        AND vector_projection_status='bootstrap_required'
        AND vector_projection_bootstrap_protocol IS NULL
        AND NOT EXISTS (SELECT 1 FROM vector_outbox)`
  ).bind(state.epoch, ACCELERATED_BOOTSTRAP_PROTOCOL).run();
  if (drainLeaseChanges(result) !== 1) {
    throw new Error("the accelerated vector bootstrap could not establish its durable boundary");
  }
  return bootstrapStateV2(env);
}

async function queueAcceleratedBootstrapBatch(env, state, now, lease = null) {
  if (residueWalkOpen(state)) return queueResidueBatch(env, state, lease);
  const { results: candidates } = await env.DB.prepare(
    `SELECT chunk_uid FROM chunks
      WHERE chunk_uid>?1 AND chunk_uid<=?2
      ORDER BY chunk_uid LIMIT ?3`
  ).bind(state.cursor, state.highWater, ACCELERATED_BOOTSTRAP_PAGE_SIZE + 1).all();
  if (!Array.isArray(candidates)) throw new Error("the accelerated bootstrap page is invalid");
  const page = candidates.slice(0, ACCELERATED_BOOTSTRAP_PAGE_SIZE);
  if (!page.length) return false;
  const endCursor = String(page.at(-1)?.chunk_uid || "");
  if (!endCursor) throw new Error("the accelerated bootstrap cursor is invalid");
  const sequence = await env.DB.prepare(
    "SELECT COALESCE(max(batch_no),0)+1 AS n FROM vector_bootstrap_batches WHERE epoch=?1"
  ).bind(state.epoch).first();
  const batchNo = Number(sequence?.n);
  if (!Number.isSafeInteger(batchNo) || batchNo < 1) {
    throw new Error("the accelerated bootstrap batch identity is invalid");
  }
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO vector_bootstrap_batches
         (epoch,batch_no,start_cursor,end_cursor,row_count,status)
       VALUES (?1,?2,?3,?4,?5,'queued')`
    ).bind(state.epoch, batchNo, state.cursor, endCursor, page.length),
    env.DB.prepare(
      `INSERT INTO vector_outbox
         (chunk_uid,vector_id,op,queued_at,attempts,last_error)
       SELECT chunk_uid,COALESCE(vector_id,chunk_uid),'upsert',?3,0,NULL
         FROM chunks WHERE chunk_uid>?1 AND chunk_uid<=?2
         ORDER BY chunk_uid`
    ).bind(state.cursor, endCursor, now),
    // Generation assignment clears old bootstrap tags. Attach the exact fresh
    // generations only after every insert trigger has run.
    env.DB.prepare(
      `UPDATE vector_outbox SET bootstrap_epoch=?3,bootstrap_batch=?4
        WHERE chunk_uid>?1 AND chunk_uid<=?2 AND submitted_mutation_id IS NULL`
    ).bind(state.cursor, endCursor, state.epoch, batchNo),
    env.DB.prepare(
      `UPDATE install_state SET vector_projection_bootstrap_cursor=?3
        WHERE id=1 AND schema_version>=13
          AND vector_projection_status='bootstrap_required'
          AND vector_projection_bootstrap_epoch=?1
          AND COALESCE(vector_projection_bootstrap_cursor,'')=?2`
    ).bind(state.epoch, state.cursor, endCursor),
  ]);
  if (!Array.isArray(results) || results.length !== 4 ||
      drainLeaseChanges(results[0]) !== 1 ||
      drainLeaseChanges(results[2]) !== page.length ||
      drainLeaseChanges(results[3]) !== 1) {
    throw new Error("the accelerated bootstrap batch receipt was ambiguous");
  }
  return true;
}

/**
 * Residue mode: claim the next page of the residue, tag exactly those rows, and
 * write one ledger row for them, in a single fenced transaction.
 *
 * Progress is the ledger's last end_cursor, not install_state's cursor, which
 * stays parked at the high water so an older Worker never pages. Each request
 * therefore does bounded work (one SELECT of at most RESIDUE_PAGE_SIZE rows,
 * one tag UPDATE of the same rows, one INSERT) no matter how large the residue.
 */
async function queueResidueBatch(env, state, lease) {
  if (!lease || typeof lease.ownerToken !== "string" || typeof lease.now !== "function") {
    throw new Error("the residue re-projection walk requires the drain lease");
  }
  const ledger = await env.DB.prepare(
    `SELECT COALESCE(MAX(end_cursor),'') AS cursor, COALESCE(MAX(batch_no),0) AS batch_no
       FROM vector_bootstrap_batches WHERE epoch=?1`
  ).bind(state.epoch).first();
  const from = String(ledger?.cursor ?? "");
  const batchNo = Number(ledger?.batch_no) + 1;
  if (!Number.isSafeInteger(batchNo) || batchNo < 1) {
    throw new Error("the residue re-projection batch identity is invalid");
  }
  const { results: page } = await env.DB.prepare(
    `SELECT o.chunk_uid ${RESIDUE_PAGEABLE_FROM_SQL}
        AND o.chunk_uid>?1
      ORDER BY o.chunk_uid LIMIT ?2`
  ).bind(from, RESIDUE_PAGE_SIZE).all();
  if (!Array.isArray(page)) throw new Error("the residue re-projection page is invalid");
  if (!page.length) return false;
  const to = String(page.at(-1)?.chunk_uid || "");
  if (!to) throw new Error("the residue re-projection cursor is invalid");
  const uids = page.map((row) => row.chunk_uid);
  const uidsJson = JSON.stringify(uids);
  if (new TextEncoder().encode(uidsJson).length > 1_800_000) {
    throw new Error("the residue re-projection page identity is too large");
  }
  const fenceNow = lease.now();
  const fence = `EXISTS (SELECT 1 FROM install_state i WHERE i.id=1
                          AND i.vector_projection_bootstrap_epoch=?epoch
                          AND i.vector_projection_residue_epoch=?epoch
                          AND i.vector_drain_lease_owner=?owner
                          AND i.vector_drain_lease_expires_at>?at)`;
  // vector-retry is deliberately NOT fenced by the drain lease (it must be
  // runnable while a paused update is looping, since that is the remedy the
  // update's own quarantine refusal names), so it can release a row between
  // this page's SELECT above and this batch committing below. Binding the tag
  // UPDATE to the exact chunk_uid set this page selected (not a range) caps
  // what it can ever match to those rows, and deriving row_count from what the
  // tag ACTUALLY matched (read back in the same transaction, not the
  // pre-batch page.length) means the two numbers the confirm path relies on
  // can never disagree, however that race resolves.
  const results = await env.DB.batch([
    // The tag touches neither vector_id, op nor queued_at, so no generation
    // trigger fires and the queued generation the provider will prove is intact.
    env.DB.prepare(
      `UPDATE vector_outbox SET bootstrap_epoch=?1,bootstrap_batch=?2
        WHERE chunk_uid IN (SELECT value FROM json_each(?3))
          AND op='upsert' AND submitted_mutation_id IS NULL
          AND EXISTS (SELECT 1 FROM chunks c WHERE c.chunk_uid=vector_outbox.chunk_uid)
          AND NOT EXISTS (SELECT 1 FROM vector_outbox_retry_state q
                           WHERE q.chunk_uid=vector_outbox.chunk_uid AND q.generation=vector_outbox.generation
                             AND q.quarantined_at IS NOT NULL)
          AND ${fence.replaceAll("?epoch", "?1").replaceAll("?owner", "?4").replaceAll("?at", "?5")}`
    ).bind(state.epoch, batchNo, uidsJson, lease.ownerToken, fenceNow),
    env.DB.prepare(
      `INSERT INTO vector_bootstrap_batches
         (epoch,batch_no,start_cursor,end_cursor,row_count,status)
       SELECT ?1,?2,?3,?4,
              (SELECT count(*) FROM vector_outbox WHERE bootstrap_epoch=?1 AND bootstrap_batch=?2),
              'queued'
        WHERE ${fence.replaceAll("?epoch", "?1").replaceAll("?owner", "?5").replaceAll("?at", "?6")}
          AND (SELECT count(*) FROM vector_outbox WHERE bootstrap_epoch=?1 AND bootstrap_batch=?2) > 0`
    ).bind(state.epoch, batchNo, from, to, lease.ownerToken, fenceNow),
  ]);
  if (!Array.isArray(results) || results.length !== 2 || drainLeaseChanges(results[1]) !== 1) {
    throw new Error("the residue re-projection lost its drain lease before queueing a page; nothing was queued");
  }
  return true;
}

async function embedAcceleratedBatch(rows, { embed, embedBatch, embedGroup = 50 }) {
  if (!Number.isInteger(embedGroup) || embedGroup < 1 || embedGroup > 100) {
    throw new Error("the accelerated bootstrap embedding group is invalid");
  }
  const groups = [];
  for (let start = 0; start < rows.length; start += embedGroup) {
    groups.push({ start, rows: rows.slice(start, start + embedGroup) });
  }
  const embeddedGroups = await mapBounded(
    groups,
    ACCELERATED_BOOTSTRAP_CONCURRENCY,
    async (group) => {
      try {
        const output = await embedBatch(group.rows.map((row) => row.text));
        if (!Array.isArray(output) || output.length !== group.rows.length) {
          throw new Error("Workers AI returned an incomplete embedding batch");
        }
        return output;
      } catch {
        const output = [];
        for (const row of group.rows) output.push(await embed(row.text));
        return output;
      }
    },
  );
  return embeddedGroups.flat();
}

async function submitAcceleratedBootstrapBatch(env, batch, lease, options) {
  const { results: rows } = await env.DB.prepare(
    `SELECT o.chunk_uid,o.generation,c.text,c.source,c.doc_uid,c.document_date,
            c.client,c.category,c.top_folder,c.platform
       FROM vector_outbox o JOIN chunks c ON c.chunk_uid=o.chunk_uid
      WHERE o.bootstrap_epoch=?1 AND o.bootstrap_batch=?2
        AND o.op='upsert' AND o.submitted_mutation_id IS NULL
      ORDER BY o.chunk_uid`
  ).bind(batch.epoch, batch.batch_no).all();
  if (!Array.isArray(rows) || rows.length !== Number(batch.row_count)) {
    throw new Error("the accelerated bootstrap queued batch is incomplete");
  }
  const values = await embedAcceleratedBatch(rows, options);
  if (values.length !== rows.length) throw new Error("the accelerated bootstrap embeddings are incomplete");
  const vectors = [];
  const mapping = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const vectorId = await vectorIdFor(row.chunk_uid);
    mapping.push({ u: row.chunk_uid, v: vectorId, g: row.generation });
    vectors.push({ id: vectorId, values: values[index], metadata: await vectorMetadataFor(row) });
  }
  if (new Set(mapping.map((row) => row.v)).size !== mapping.length) {
    throw new Error("the accelerated bootstrap vector identities are not unique");
  }
  const mappingJson = JSON.stringify(mapping);
  if (new TextEncoder().encode(mappingJson).length > 1_800_000) {
    throw new Error("the accelerated bootstrap identity receipt is too large");
  }
  await renewDrainLease(env, lease.ownerToken, { now: lease.now() });
  const providerReceipt = await env.VECTORIZE.upsert(vectors);
  const mutationId = acceptedMutationId(providerReceipt);
  const submittedAt = lease.now();
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE install_state
          SET vector_projection_mutation_id=?1,vector_projection_submitted_at=?2
        WHERE id=1 AND schema_version>=13`
    ).bind(mutationId, submittedAt),
    env.DB.prepare(
      `UPDATE chunks AS c SET vector_id=(
         SELECT json_extract(value,'$.v') FROM json_each(?1)
          WHERE json_extract(value,'$.u')=c.chunk_uid
       ) WHERE EXISTS (
         SELECT 1 FROM json_each(?1) m JOIN vector_outbox o
           ON o.chunk_uid=json_extract(m.value,'$.u')
          AND o.generation=json_extract(m.value,'$.g')
          AND o.bootstrap_epoch=?2 AND o.bootstrap_batch=?3
          WHERE o.chunk_uid=c.chunk_uid
       )`
    ).bind(mappingJson, batch.epoch, batch.batch_no),
    env.DB.prepare(
      `UPDATE vector_outbox
          SET submitted_mutation_id=?3,submitted_at=?4,last_error=NULL
        WHERE bootstrap_epoch=?1 AND bootstrap_batch=?2
          AND op='upsert' AND submitted_mutation_id IS NULL`
    ).bind(batch.epoch, batch.batch_no, mutationId, submittedAt),
    env.DB.prepare(
      `UPDATE vector_bootstrap_batches
          SET status='submitted',mutation_id=?3,submitted_at=?4
        WHERE epoch=?1 AND batch_no=?2 AND status='queued'
          AND (SELECT count(*) FROM vector_outbox
                WHERE bootstrap_epoch=?1 AND bootstrap_batch=?2
                  AND submitted_mutation_id=?3)=row_count`
    ).bind(batch.epoch, batch.batch_no, mutationId, submittedAt),
  ]);
  if (!Array.isArray(results) || results.length !== 4 ||
      drainLeaseChanges(results[0]) !== 1 ||
      drainLeaseChanges(results[2]) !== rows.length ||
      drainLeaseChanges(results[3]) !== 1) {
    throw new Error("the accelerated bootstrap mutation receipt was ambiguous");
  }
  // D1 derives its rough meta.changes indication from sqlite3_total_changes(),
  // and chunks_au also rewrites the external FTS row for every chunks UPDATE.
  // It therefore cannot prove how many vector_id values reached desired state.
  // Read back the complete mapping instead. The install fence, outbox
  // transition, and batch transition remain exact ownership receipts above
  // because each changes one guarded row set with no triggers.
  const mappingReceipt = await env.DB.prepare(
    `SELECT count(*) AS n
       FROM json_each(?1) m JOIN chunks c
         ON c.chunk_uid=json_extract(m.value,'$.u')
      WHERE c.vector_id=json_extract(m.value,'$.v')`
  ).bind(mappingJson).first();
  const mapped = Number(mappingReceipt?.n);
  if (!Number.isSafeInteger(mapped) || mapped !== rows.length) {
    throw new Error("the accelerated bootstrap mutation receipt was ambiguous");
  }
  return rows.length;
}

async function confirmAcceleratedBootstrapBatch(env, batch, now) {
  const { results: rows } = await env.DB.prepare(
    `SELECT o.chunk_uid,o.generation,o.submitted_mutation_id,
            c.vector_id AS stored_vector_id
       FROM vector_outbox o JOIN chunks c ON c.chunk_uid=o.chunk_uid
      WHERE o.bootstrap_epoch=?1 AND o.bootstrap_batch=?2
      ORDER BY o.chunk_uid`
  ).bind(batch.epoch, batch.batch_no).all();
  if (!Array.isArray(rows) || rows.length !== Number(batch.row_count) ||
      rows.some((row) => row.submitted_mutation_id !== batch.mutation_id)) {
    throw new Error("the accelerated bootstrap submitted batch is incomplete");
  }
  const expected = await Promise.all(rows.map(async (row) => ({
    ...row,
    vector_id: await vectorIdFor(row.chunk_uid),
  })));
  // A request can be interrupted after the transactional submission but before
  // its mapping readback. Re-prove the D1 mapping on every resume so provider
  // visibility can never acknowledge an unresolvable hashed vector identity.
  if (expected.some((row) => row.stored_vector_id !== row.vector_id)) {
    throw new Error("the accelerated bootstrap submitted batch is incomplete");
  }
  const pages = [];
  for (let start = 0; start < expected.length; start += VECTOR_GET_BY_IDS_LIMIT) {
    pages.push(expected.slice(start, start + VECTOR_GET_BY_IDS_LIMIT));
  }
  const exactPages = await mapBounded(
    pages,
    ACCELERATED_BOOTSTRAP_CONCURRENCY,
    async (page) => {
      const visible = await env.VECTORIZE.getByIds(page.map((row) => row.vector_id));
      if (!Array.isArray(visible)) throw new Error("the vector index returned an invalid bootstrap visibility receipt");
      const byId = new Map(visible.map((vector) => [vector?.id, vector]));
      return page.every((row) =>
        String(byId.get(row.vector_id)?.metadata?.outbox_generation ?? "") === String(row.generation));
    },
  );
  // Retain only one boolean per page. getByIds includes full vector values, so
  // retaining 1,000 responses at once would spend most of a Worker's memory on
  // data whose only purpose is this metadata equality check.
  if (!exactPages.every(Boolean)) return false;
  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM vector_outbox
        WHERE bootstrap_epoch=?1 AND bootstrap_batch=?2
          AND submitted_mutation_id=?3`
    ).bind(batch.epoch, batch.batch_no, batch.mutation_id),
    env.DB.prepare(
      `UPDATE vector_bootstrap_batches SET status='confirmed',confirmed_at=?4
        WHERE epoch=?1 AND batch_no=?2 AND status='submitted' AND mutation_id=?3`
    ).bind(batch.epoch, batch.batch_no, batch.mutation_id, now),
  ]);
  if (!Array.isArray(results) || results.length !== 2 ||
      drainLeaseChanges(results[0]) !== rows.length || drainLeaseChanges(results[1]) !== 1) {
    throw new Error("the accelerated bootstrap confirmation receipt was ambiguous");
  }
  return true;
}

/**
 * Re-project legacy vectors in provider-sized, disjoint batches while every
 * ordinary corpus writer remains blocked by the upgrade compatibility Worker.
 */
/**
 * The brain's own schema version, for /health.
 *
 * Whether a brain may take a published update is decided by this integer, not
 * by its version string: a brain built from a working branch records a LOWER
 * version while running a HIGHER schema. Until 2026-09-03 the only way to read
 * it was to be at the owner's machine running `brain status`, so the guard
 * depended on a person remembering to look. An unauthenticated integer saying
 * which migrations ran leaks nothing the version string does not, and makes
 * every brain in the field checkable with one request.
 *
 * Fail-soft: any error returns null, because /health must answer even when D1
 * cannot.
 */
export async function installedSchemaVersion(env, { onError } = {}) {
  try {
    const row = await env.DB.prepare("SELECT schema_version FROM install_state WHERE id = 1").first();
    const version = Number(row?.schema_version);
    return Number.isSafeInteger(version) && version > 0 ? version : null;
  } catch (error) {
    onError?.(error);
    return null;
  }
}

/**
 * Clear vector-outbox residue that no bootstrap batch owns, while paused.
 *
 * The legacy branch of acceleratedVectorBootstrap already drains its residue
 * under allowPausedBootstrap. The bootstrap-v2 branch did not, and on
 * 2026-09-04 that asymmetry stranded a live 926,323-chunk brain: ONE chunk
 * queued by ordinary ingest in the moment before the pause could never be
 * projected, so the outbox never emptied, markProjectionVerifiedIfExact could
 * never take its exact cut, the status never reached 'verified', the
 * base-count escape hatch below never fired, and convergence compared a stale
 * base from an earlier epoch against a grown chunk count for the rest of time.
 *
 * Draining the outbox is projection work, not a corpus write. VECTOR_DRAIN_MODE
 * is untouched and every ordinary corpus writer stays blocked, exactly as in
 * the legacy branch.
 *
 * Only residue is eligible. While any batch of the current epoch is queued or
 * submitted, its outbox rows belong to submitAcceleratedBootstrapBatch and
 * confirmAcceleratedBootstrapBatch, whose exact per-batch receipts a general
 * drain would invalidate by deleting rows they still count.
 */
// One paused drain call clears at most this many outbox rows. A stale pending
// residue above it is re-walked at bulk speed instead of drained at 100 per
// provider confirmation. See the caller for the live incident this encodes.
// Rows a residue-only walk cannot page: DELETE rows, rows the paused drain had
// already submitted, upsert rows whose chunk is gone, and QUARANTINED upserts.
// Everything else in the outbox is a queued upsert for a live chunk, which the
// walk re-projects. Quarantine stays a blocker on purpose: the provider has
// already refused that row repeatedly, so folding it into a 1,000-row batch
// would fail the whole batch on every request without naming the cause. The
// existing loud refusal, with its vector-retry remedy, is the better outcome,
// and it keeps the recomputed base count from ever calling such a row projected.
const RESIDUE_PAGEABLE_SQL = `o.op='upsert' AND o.submitted_mutation_id IS NULL
          AND c.chunk_uid IS NOT NULL AND s.quarantined_at IS NULL`;
// Rows the drain can never clear on its own: quarantined rows of ANY op and
// upsert rows whose chunk is gone. They neither block the open nor join the
// walk; the walk works around them and the update ends by name once only they
// remain (and vector-retry releases the quarantined ones).
const RESIDUE_UNDRAINABLE_SQL = `(s.quarantined_at IS NOT NULL OR (o.op='upsert' AND c.chunk_uid IS NULL))`;
// Rows the residue walk must not run beside and that the drain CAN clear:
// unquarantined DELETE rows and rows already submitted. They drain first.
const RESIDUE_BLOCKER_SQL = `FROM vector_outbox o
       LEFT JOIN chunks c ON c.chunk_uid=o.chunk_uid
       LEFT JOIN vector_outbox_retry_state s
         ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
      WHERE NOT (${RESIDUE_PAGEABLE_SQL}) AND NOT ${RESIDUE_UNDRAINABLE_SQL}`;
// Every queued upsert for a live chunk, quarantined or not: the rows the base
// count must treat as unprojected so the receipt reconciles while they wait.
const RESIDUE_UNPROJECTED_FROM_SQL = `FROM vector_outbox o
       JOIN chunks c ON c.chunk_uid=o.chunk_uid
      WHERE o.op='upsert' AND o.submitted_mutation_id IS NULL`;
const RESIDUE_PAGEABLE_FROM_SQL = `FROM vector_outbox o
       JOIN chunks c ON c.chunk_uid=o.chunk_uid
       LEFT JOIN vector_outbox_retry_state s
         ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
      WHERE ${RESIDUE_PAGEABLE_SQL}`;
// One page of residue per request, tagged when that page is queued. Tagging the
// whole residue at the open would be unbounded work in one request: measured on
// local in-memory SQLite, 20,000 rows took 4.7 s and the cost is quadratic, so
// a production-size residue could never fit inside D1's query limits.
const RESIDUE_PAGE_SIZE = 1000;

async function residueBlockerLedger(env) {
  const row = await env.DB.prepare(`SELECT count(*) AS total ${RESIDUE_BLOCKER_SQL}`).first();
  const total = Number(row?.total);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("the paused bootstrap residue receipt is invalid");
  return { total, drainable: total };
}

/**
 * What stands in the way. Scope "walk" (before or during a residue walk) names
 * only the ordering fence, and only when every remaining blocker is a submitted
 * row the index has not processed; cleanup still moving is not a cause. Scope
 * "outbox" (the ordinary paused drain) refuses only when NOTHING can move:
 * quarantine (any op) first, then the fence. Counts are of the named cause.
 */
async function residueBlockedCause(env, { scope = "outbox" } = {}) {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT count(*) FROM vector_outbox o LEFT JOIN chunks c ON c.chunk_uid=o.chunk_uid
          LEFT JOIN vector_outbox_retry_state s ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
         WHERE s.quarantined_at IS NOT NULL) AS quarantined,
       (SELECT count(*) FROM vector_outbox o LEFT JOIN chunks c ON c.chunk_uid=o.chunk_uid
          LEFT JOIN vector_outbox_retry_state s ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation
         WHERE o.op='upsert' AND c.chunk_uid IS NULL AND s.quarantined_at IS NULL) AS orphans,
       (SELECT count(*) FROM vector_outbox WHERE submitted_mutation_id IS NOT NULL) AS submitted,
       (SELECT count(*) ${RESIDUE_BLOCKER_SQL}) AS blockers,
       (SELECT count(*) FROM vector_outbox) AS outbox`
  ).first();
  const quarantined = Number(row?.quarantined);
  const orphans = Number(row?.orphans);
  const submitted = Number(row?.submitted);
  const blockers = Number(row?.blockers);
  const outbox = Number(row?.outbox);
  if (![quarantined, orphans, submitted, blockers, outbox].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("the paused bootstrap residue receipt is invalid");
  }
  if (scope === "walk") {
    // Every blocked open must carry a cause: the CLI's stall handler already
    // knows how to answer "cleanup" (informational, no reindex) and "fence"
    // (time-bounded, names the fence); returning null here left a stuck,
    // never-quarantined delete unnamed, which fell through to the generic
    // vector-count-mismatch text and recommended `brain reindex --yes` for a
    // fault reindex cannot see or fix.
    if (blockers === 0) return null;
    if (submitted === blockers) return { blocked_on: "fence", blocked_rows: submitted };
    return { blocked_on: "cleanup", blocked_rows: blockers };
  }
  const drainable = Math.max(0, outbox - quarantined - orphans - submitted);
  if (outbox === 0 || drainable > 0) return null;
  if (quarantined > 0) return { blocked_on: "quarantine", blocked_rows: quarantined };
  if (submitted > 0 && submitted === outbox - orphans) return { blocked_on: "fence", blocked_rows: submitted };
  return null;
}

/**
 * Whether this epoch was opened as a residue-only re-projection and has queued
 * at least one batch. The receipt row outlives the residue column (which the
 * walk clears when its range is exhausted), so a cleanup pass that follows the
 * walk can still be reported as "waiting" rather than as a return to legacy
 * cleanup, which the CLI treats as a regression once bulk work has begun.
 */
async function residueEpochBegan(env, state) {
  if (Number(state.schema_version) < RESIDUE_REPROJECTION_SCHEMA) return false;
  const row = await env.DB.prepare(
    `SELECT (EXISTS (SELECT 1 FROM vector_projection_events WHERE kind=?2 AND epoch_after=?1)
             AND EXISTS (SELECT 1 FROM vector_bootstrap_batches WHERE epoch=?1)) AS began`
  ).bind(state.epoch, RESIDUE_REPROJECTION_EVENT).first();
  return Number(row?.began) === 1;
}

// Below this many queued upserts the paused drain clears them in a handful of
// confirmations, and re-embedding them by the bulk walk would gain nothing.
export const RESIDUE_REPROJECTION_MIN_ROWS = 10 * DRAIN_BATCH_SIZE_MAX;
export const RESIDUE_REPROJECTION_EVENT = "residue-reprojection";

/**
 * Open a residue-only re-projection epoch for a PENDING projection whose queued
 * upserts outnumber what the paused drain can clear in a few confirmations.
 *
 * A completed bootstrap leaves the projection 'pending' with its base count
 * frozen at that epoch's corpus. Ordinary ingest after it puts every new chunk
 * in the outbox, and once paused for an upgrade the only path for those rows
 * was the drain, one provider confirmation per hundred rows. On one brain that
 * was days, and the update's safety deadline ended it first.
 *
 * The residue is exactly the work the drain would do, so this does that work at
 * bulk speed and nothing more: the base count becomes the number of chunks with
 * no queued upsert row (the outbox is the transactional ledger of unprojected
 * work, so every such chunk was confirmed by the bootstrap or the drain), a
 * fresh epoch walks only the queued rows through the ordinary batch ledger, and
 * the exact verification cut is unchanged. Nothing is deleted here: an epoch
 * that fires on a modest queue simply finishes the drain sooner. Rows the walk
 * cannot page drain first, so bulk work never has to fall back to cleanup.
 *
 * The state transition and its receipt row commit together, fenced on the
 * lease owner, its expiry, the epoch and the status, so a lost lease or a
 * changed ledger leaves nothing half-opened.
 */
export async function openResidueReprojection(env, state, options, lease) {
  if (state.status !== "pending" || Number(state.schema_version) < RESIDUE_REPROJECTION_SCHEMA) {
    return { opened: false, blocked: false };
  }
  const ledger = await env.DB.prepare(
    `SELECT (SELECT count(*) ${RESIDUE_PAGEABLE_FROM_SQL}) AS pageable,
            (SELECT count(*) ${RESIDUE_UNPROJECTED_FROM_SQL}) AS unprojected,
            (SELECT count(*) FROM chunks) AS chunks,
            (SELECT count(*) FROM vector_bootstrap_batches
              WHERE epoch=?1 AND status<>'confirmed') AS unfinished`
  ).bind(state.epoch).first();
  const pageable = Number(ledger?.pageable);
  const unprojected = Number(ledger?.unprojected);
  const chunks = Number(ledger?.chunks);
  const unfinished = Number(ledger?.unfinished);
  if (![pageable, unprojected, chunks, unfinished].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      pageable > unprojected || unprojected > chunks) {
    throw new Error("the residue re-projection ledger is invalid");
  }
  if (unfinished > 0 || pageable <= RESIDUE_REPROJECTION_MIN_ROWS) return { opened: false, blocked: false };
  // TERMINATION. A closed walk leaves the projection pending, which is also the
  // condition that opens one, so a walk that confirms nothing must not be able
  // to reopen itself: rows that return to the queue below the ledger cursor let
  // the walk close with them still queued, and without this the brain would
  // burn an epoch per attempt. The fact that THIS epoch was a residue epoch
  // lives in install_state (the column outlives the walk and is only replaced
  // when a new epoch opens), so a lost or truncated receipt row cannot defeat
  // the guard; the receipt row stays a receipt.
  //
  // The bound is on the UNPRODUCTIVE case, not the barely-productive one: an
  // epoch that confirms a single row may open another. That terminates rather
  // than looping, and treating slow progress as failure would refuse the very
  // brains this path exists for.
  if (state.residue_epoch !== null && state.residue_epoch !== undefined &&
      Number(state.residue_epoch) === state.epoch) {
    const previous = await env.DB.prepare(
      `SELECT COALESCE(sum(row_count),0) AS confirmed,
              COALESCE(count(*),0)        AS batches
         FROM vector_bootstrap_batches WHERE epoch=?1 AND status='confirmed'`
    ).bind(state.epoch).first();
    const confirmedRows = Number(previous?.confirmed);
    const batches = Number(previous?.batches);
    if (!Number.isSafeInteger(confirmedRows) || confirmedRows < 0 ||
        !Number.isSafeInteger(batches) || batches < 0) {
      throw new Error("the residue re-projection ledger is invalid");
    }
    // Refuse only an epoch that ACTUALLY RAN and confirmed nothing. An epoch
    // with no batch rows at all never began: the lease was lost before the
    // first page. Treating that as a spent attempt is what strands a brain on
    // the slow drain permanently, and this file already knows it — the
    // zero-batch rebase clears vector_projection_residue_epoch for exactly
    // this reason, saying a refusal here "would refuse every future residue on
    // this brain, silently reverting it to the ~100-rows-per-confirmation
    // drain". An OLDER Worker crossing an open residue epoch performs no such
    // clear, so it leaves residue_epoch === epoch with zero batches forever,
    // and every later update on this brain silently takes the slow path with
    // no message. The guard and the clear contradicted each other; only the new
    // Worker's clear was hiding it.
    //
    // This cannot spin: the open is gated on `pageable > RESIDUE_REPROJECTION_MIN_ROWS`
    // above, so an epoch with nothing left to page never opens in the first place.
    if (batches > 0 && confirmedRows === 0) return { opened: false, blocked: false };
  }

  // Unquarantined deletes and rows already submitted must clear before the
  // open; quarantined rows and orphans never block it. Cleanup that is still
  // moving carries no cause on the receipt; only a fence is named.
  let blockers = await residueBlockerLedger(env);
  if (blockers.total > 0) {
    await drainOutboxWithLease(env, {
      ...options,
      allowPausedBootstrap: true,
      disableBootstrapAdvance: true,
      maxBatches: 10,
      skipUpserts: true,
    }, lease);
    blockers = await residueBlockerLedger(env);
    if (blockers.total > 0) {
      const cause = await residueBlockedCause(env, { scope: "walk" });
      return { opened: false, blocked: true, cause: cause?.blocked_on ?? null, rows: cause?.blocked_rows ?? blockers.total };
    }
  }
  if (state.epoch >= Number.MAX_SAFE_INTEGER) {
    throw new Error("the accelerated vector bootstrap epoch is exhausted");
  }
  const openedAt = lease.now();
  const nextEpoch = state.epoch + 1;
  const results = await env.DB.batch([
    // The cursor is parked AT the high water from the start. That single fact is
    // what makes the epoch safe for an OLDER Worker: its paging loop breaks on
    // cursor === high_water, so it never runs the plain outbox INSERT that would
    // collide with the queued residue. It submits and confirms whatever ledger
    // rows exist and drains the rest, which is exactly the intended work. This
    // build tracks its own progress by the ledger's last end_cursor instead.
    //
    // "high water" here is the RESIDUE's own maximum pageable chunk_uid, not
    // the corpus's global maximum: chunk_uid order does not track ingest order,
    // so an already-projected chunk (no outbox row) can legitimately sort above
    // it. That is harmless -- the protection this design relies on is the
    // EQUALITY cursor === high_water, both set from the same subquery in this
    // one statement, not "nothing in the corpus sorts above the cursor".
    env.DB.prepare(
      `UPDATE install_state
          SET vector_projection_status='bootstrap_required',
              vector_projection_bootstrap_epoch=?2,
              vector_projection_residue_epoch=?2,
              vector_projection_bootstrap_cursor=(SELECT MAX(o.chunk_uid) ${RESIDUE_PAGEABLE_FROM_SQL}),
              vector_projection_bootstrap_high_water=(SELECT MAX(o.chunk_uid) ${RESIDUE_PAGEABLE_FROM_SQL}),
              vector_projection_bootstrap_protocol=?3,
              vector_projection_bootstrap_base_count=(SELECT count(*) FROM chunks)-(
                SELECT count(*) ${RESIDUE_UNPROJECTED_FROM_SQL})
        WHERE id=1 AND schema_version>=?6
          AND vector_projection_status='pending'
          AND vector_projection_bootstrap_epoch=?1
          AND vector_drain_lease_owner=?4
          AND vector_drain_lease_expires_at>?5
          AND NOT EXISTS (SELECT 1 FROM vector_bootstrap_batches WHERE epoch=?1 AND status<>'confirmed')
          AND NOT EXISTS (SELECT 1 ${RESIDUE_BLOCKER_SQL})`
    ).bind(state.epoch, nextEpoch, ACCELERATED_BOOTSTRAP_PROTOCOL, lease.ownerToken, openedAt, RESIDUE_REPROJECTION_SCHEMA),
    env.DB.prepare(
      `INSERT INTO vector_projection_events
         (at, kind, epoch_before, epoch_after, base_before, base_after, rows, chunks)
       SELECT ?1, ?2, ?3, ?4, ?5,
              vector_projection_bootstrap_base_count,
              (SELECT count(*) FROM chunks) - vector_projection_bootstrap_base_count,
              (SELECT count(*) FROM chunks)
         FROM install_state
        WHERE id=1 AND vector_projection_bootstrap_epoch=?4
          AND vector_projection_residue_epoch=?4
          AND vector_drain_lease_owner=?6
          AND vector_drain_lease_expires_at>?7`
    ).bind(openedAt, RESIDUE_REPROJECTION_EVENT, state.epoch, nextEpoch, state.baseCount, lease.ownerToken, openedAt),
  ]);
  if (!Array.isArray(results) || results.length !== 2 ||
      drainLeaseChanges(results[0]) !== 1 || drainLeaseChanges(results[1]) !== 1) {
    const counts = Array.isArray(results) ? results.map((r) => drainLeaseChanges(r)).join("/") : "none";
    throw new Error(`the residue re-projection could not be opened durably (state/receipt changes ${counts}); the projection is unchanged`);
  }
  return { opened: true, blocked: false, rows: pageable, baseBefore: state.baseCount, baseAfter: chunks - unprojected };
}

async function drainPausedBootstrapResidue(env, state, options, lease) {
  // In a residue-only epoch the walk owns every queued upsert row, so this
  // drain only handles what the walk cannot page. Without that split it would
  // clear the walk's own rows a hundred at a time before the first page queued.
  const residueOnly = residueWalkOpen(state);
  const ledger = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM vector_outbox) AS residue,
            (SELECT count(*) FROM vector_bootstrap_batches
              WHERE epoch=?1 AND status IN ('queued','submitted')) AS owned`
  ).bind(state.epoch).first();
  const residue = Number(ledger?.residue);
  const owned = Number(ledger?.owned);
  if (![residue, owned].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("the paused bootstrap residue receipt is invalid");
  }
  // Only a residue epoch (schema 36+) consults the blocker ledger; older
  // schemas without vector_outbox_retry_state must keep their exact refusal.
  const blockers = residueOnly ? (await residueBlockerLedger(env)).total : residue;
  if (blockers > residue) throw new Error("the paused bootstrap residue receipt is invalid");
  const target = residueOnly ? blockers : residue;
  if (target === 0 || owned > 0) return { attempted: false, remaining: target };

  // Bounded exactly like the legacy branch. One request drains what it can and
  // reports; the caller polls. An unbounded drain would hold a single Worker
  // invocation open for a whole backlog and time out with nothing durable.
  const drained = await drainOutboxWithLease(env, {
    ...options,
    allowPausedBootstrap: true,
    disableBootstrapAdvance: true,
    maxBatches: 10,
    skipUpserts: residueOnly,
  }, lease);

  const after = residueOnly
    ? await residueBlockerLedger(env)
    : await (async () => {
      const row = await env.DB.prepare(
        `SELECT count(*) AS total,
                COALESCE(sum(CASE WHEN s.quarantined_at IS NULL THEN 1 ELSE 0 END),0) AS drainable
           FROM vector_outbox o
           LEFT JOIN vector_outbox_retry_state s
             ON s.chunk_uid=o.chunk_uid AND s.generation=o.generation`
      ).first();
      const total = Number(row?.total);
      const drainable = Number(row?.drainable);
      if (![total, drainable].every((value) => Number.isSafeInteger(value) && value >= 0) ||
          drainable > total) {
        throw new Error("the paused bootstrap residue receipt is invalid");
      }
      return { total, drainable };
    })();
  // Every drain candidate query excludes quarantined rows, so residue that is
  // entirely quarantined can never be projected by any amount of waiting. Say
  // so once, loudly, rather than hanging again under a new name.
  //
  // The busy conjunct is a fence, not a live case, and it cannot fire on this
  // path today. This function runs under the lease acceleratedVectorBootstrap
  // already acquired, so contention is decided at that single acquisition and
  // answered with a busy receipt and retry_after_seconds before any residue
  // work begins; drainOutboxWithLease never sets busy at all, unlike the
  // self-leasing drainOutbox wrapper. It stays only so that switching this call
  // to that wrapper cannot silently report contention as quarantine.
  if (drained.busy !== true && after.total > 0) {
    // Name what is in the way on the receipt rather than throwing: a thrown
    // error reaches the operator as an unnamed HTTP 500, and the CLI knows how
    // to refuse quarantine by name and to wait on the fence by name. Work this
    // request already drained is durable, so naming quarantine now loses none.
    const blocked = await residueBlockedCause(env, { scope: residueOnly ? "walk" : "outbox" });
    return { attempted: true, remaining: after.total, blocked };
  }
  return { attempted: true, remaining: after.total, blocked: null };
}

async function rebaseVerifiedAcceleratedBootstrap(env, state) {
  const ledger = await env.DB.prepare(
    `SELECT count(*) AS batches,
            sum(CASE WHEN status<>'confirmed' THEN 1 ELSE 0 END) AS unfinished
       FROM vector_bootstrap_batches WHERE epoch=?1`,
  ).bind(state.epoch).first();
  const batches = Number(ledger?.batches || 0);
  const unfinished = Number(ledger?.unfinished || 0);
  if (![batches, unfinished].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      unfinished > batches) {
    throw new Error("the accelerated vector bootstrap history is invalid");
  }
  if (unfinished > 0) {
    throw new Error("a verified vector projection retained unfinished bootstrap batches");
  }
  if (batches > 0 && state.epoch >= Number.MAX_SAFE_INTEGER) {
    throw new Error("the accelerated vector bootstrap epoch is exhausted");
  }
  const result = batches > 0
    ? await env.DB.prepare(
      `UPDATE install_state
          SET vector_projection_bootstrap_epoch=vector_projection_bootstrap_epoch+1,
              vector_projection_bootstrap_cursor=(SELECT MAX(chunk_uid) FROM chunks),
              vector_projection_bootstrap_high_water=(SELECT MAX(chunk_uid) FROM chunks),
              vector_projection_bootstrap_protocol=?2,
              vector_projection_bootstrap_base_count=(SELECT count(*) FROM chunks)
        WHERE id=1 AND schema_version>=13
          AND vector_projection_status='verified'
          AND vector_projection_bootstrap_epoch=?1
          AND NOT EXISTS (SELECT 1 FROM vector_outbox)
          AND NOT EXISTS (
            SELECT 1 FROM vector_bootstrap_batches
             WHERE epoch=?1 AND status<>'confirmed'
          )`,
    ).bind(state.epoch, ACCELERATED_BOOTSTRAP_PROTOCOL).run()
    // Zero batches means this epoch never even queued a page: a lease lost
    // between an open and its first page, or a residue epoch abandoned before
    // any work began. The batches>0 branch above advances the epoch, which
    // naturally breaks the residue_epoch===epoch conjunction the termination
    // guard reads. This branch does not advance the epoch (nothing happened,
    // no reason to burn one), so it must clear the column itself, or a residue
    // epoch that never got a fair try would be read forever afterward as "one
    // unproductive attempt already spent" and openResidueReprojection would
    // refuse every future residue on this brain, silently reverting it to the
    // ~100-rows-per-confirmation drain. Harmless when already NULL.
    : await env.DB.prepare(
      `UPDATE install_state
          SET vector_projection_bootstrap_protocol=?2,
              vector_projection_bootstrap_base_count=(SELECT count(*) FROM chunks),
              vector_projection_residue_epoch=NULL
        WHERE id=1 AND schema_version>=13
          AND vector_projection_status='verified'
          AND vector_projection_bootstrap_epoch=?1
          AND NOT EXISTS (SELECT 1 FROM vector_outbox)`,
    ).bind(state.epoch, ACCELERATED_BOOTSTRAP_PROTOCOL).run();
  if (drainLeaseChanges(result) !== 1) {
    throw new Error("the accelerated vector bootstrap verified cut changed before it was rebased");
  }
  return bootstrapStateV2(env);
}

async function acceleratedVectorBootstrapWithLease(env, state, options, lease) {
  // Finish at most one schema-12 residue page before establishing the bulk-v2
  // boundary. This handles a 0.1.14 update interrupted after queue or submit.
  if (state.protocol !== ACCELERATED_BOOTSTRAP_PROTOCOL) {
    // Queued UPSERT rows are superseded by the bulk projection, which re-embeds
    // every chunk from D1 in provider-sized batches with per-batch receipts.
    // Draining them here instead means one 100-row confirmation at a time:
    // about a day on a brain that loaded 205,791 rows before updating
    // (2026-09-03), with the brain refusing new material the whole time. Drop
    // them and walk the corpus. DELETE rows still have to reach the provider
    // and nothing else will send them, so they drain first, serially.
    const superseded = await env.DB.prepare(
      "DELETE FROM vector_outbox WHERE op='upsert'"
    ).run();
    if (drainLeaseChanges(superseded) > 0) {
      await resetVectorProjectionBootstrap(env);
      state = await bootstrapStateV2(env);
    }
    const residue = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
    if (Number(residue?.n || 0) > 0) {
      await drainOutboxWithLease(env, {
        ...options,
        allowPausedBootstrap: true,
        disableBootstrapAdvance: true,
        maxBatches: 10,
      }, lease);
      // A pending schema-12 last page can become fully verified in that drain.
      // Adopt it only when no v2 batch exists, or its rows would be counted
      // once as the base and again by their durable batch receipts.
      await env.DB.prepare(
        `UPDATE install_state
            SET vector_projection_bootstrap_protocol=?1,
                vector_projection_bootstrap_base_count=(SELECT count(*) FROM chunks)
          WHERE id=1 AND schema_version>=13
            AND vector_projection_status='verified'
            AND NOT EXISTS (SELECT 1 FROM vector_outbox)
            AND NOT EXISTS (
              SELECT 1 FROM vector_bootstrap_batches
               WHERE epoch=vector_projection_bootstrap_epoch
            )`
      ).bind(ACCELERATED_BOOTSTRAP_PROTOCOL).run();
      return acceleratedBootstrapReceipt(env, "legacy_drain", null, options);
    }
  }

  // A PENDING projection with a large queued residue takes the slow path by
  // mistake: the paused drain, one provider confirmation per hundred rows. Open
  // a residue-only epoch instead and let the batch ledger re-project exactly
  // those rows at bulk speed. Rows that epoch cannot page drain first.
  const reprojection = await openResidueReprojection(env, state, options, lease);
  if (reprojection.blocked) {
    return acceleratedBootstrapReceipt(env, "legacy_drain", {
      blocked_on: reprojection.cause,
      blocked_rows: reprojection.rows,
    }, options);
  }
  if (reprojection.opened) state = await bootstrapStateV2(env);

  const residue = await drainPausedBootstrapResidue(env, state, options, lease);
  if (residue.attempted) {
    // Once a residue epoch's bulk work has begun the phase stays "waiting": the
    // CLI treats a return to legacy_drain after building as a regression. An
    // ordinary v2 epoch with old batch history keeps legacy_drain, which the
    // CLI exempts from count reconciliation for exactly this cleanup case.
    if (residue.remaining > 0) {
      const waiting = residueWalkOpen(state) || await residueEpochBegan(env, state);
      return acceleratedBootstrapReceipt(env, waiting ? "waiting" : "legacy_drain", residue.blocked, options);
    }
    state = await bootstrapStateV2(env);
  }

  if (state.status === "pending") {
    await markProjectionVerifiedIfExact(env, lease);
    state = await bootstrapStateV2(env);
  }
  // A projection that is SHORT with nothing queued has to be rebuilt, and until
  // 0.4.4 there was no way for it to say so. `pending` means "not proven exact".
  // markProjectionVerifiedIfExact leaves it pending when the counts disagree,
  // and the two tests below then fall through to a well-formed receipt of zeros
  // with HTTP 200. Nothing else ever moves the status, so the run repeats that
  // receipt until its deadline and the next run does the same.
  //
  // Observed on a client brain 2026-09-08: 62,439 vectors against 1,151,274
  // chunks, outbox empty, epoch 0, base_count 0, high_water NULL, four update
  // attempts across two releases producing byte-identical output over 97 hours.
  // The only writer of `bootstrap_required` is reachable from `reindex`, which
  // the pause refuses, and the bootstrap requires the pause, so no supported
  // sequence of commands could reach it. It was closed, not flaky.
  //
  // Requiring an empty outbox is what makes this safe: queued work is somebody
  // else's in flight, and resetting under it would abandon rows the provider
  // may still confirm. With nothing queued there is nothing to lose, and the
  // reset is the only thing that sets the high-water mark the sweep needs.
  // Still `pending` AFTER markProjectionVerifiedIfExact means the counts did not
  // agree; that call is the only thing that promotes an exact projection.
  if (state.status === "pending") {
    const queued = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
    const chunked = Number((await env.DB.prepare("SELECT count(*) AS n FROM chunks").first())?.n || 0);
    // SHORT only. An index holding MORE vectors than the database has chunks is
    // a different fault, and one this release cannot clear: the completion check
    // compares the two counts for exact equality with no tolerance, so a rebuild
    // can never satisfy it however long it runs. That case must keep its
    // existing behaviour and its own message rather than being sent into a
    // rebuild that cannot end.
    let projected = null;
    try {
      const description = await env.VECTORIZE.describe();
      const count = Number(description?.vectorCount ?? description?.vectorsCount ?? description?.count);
      if (Number.isSafeInteger(count) && count >= 0) projected = count;
    } catch { /* unreadable provider count is not proof of a short projection */ }
    // NEVER BOOTSTRAPPED, not merely short.
    //
    // A finished rebuild lands right back here: the completion block below sets
    // the status to 'pending' and calls markProjectionVerifiedIfExact, which
    // returns false while the provider's aggregate count is still catching up
    // with mutations it has already accepted. Three seconds later the CLI polls
    // again, and without this guard the reset would fire on a projection that
    // had just finished, discard it, and start over. The run would then abort
    // on the CLI's epoch-change guard with the Worker left paused, so the fix
    // would have prevented the very rebuild it exists to enable.
    //
    // Batch history is the discriminator. A brain that has never activated has
    // none, which is the shape the stuck client showed: epoch 0, base_count 0,
    // high_water NULL, no batches, across four attempts on two releases. A
    // brain that has just rebuilt has confirmed batches for this epoch.
    //
    // Deliberately conservative: a brain that bootstrapped once and later goes
    // short will not self-heal here. `brain reindex` remains the path for that,
    // and refusing to guess is better than restarting a corpus rebuild on a
    // provider count that may simply be behind.
    const history = await env.DB.prepare(
      "SELECT count(*) AS n FROM vector_bootstrap_batches WHERE epoch=?1"
    ).bind(state.epoch).first();
    const neverBootstrapped = Number(history?.n || 0) === 0;
    if (neverBootstrapped && Number(queued?.n || 0) === 0 && chunked > 0 &&
        projected !== null && projected < chunked) {
      await resetVectorProjectionBootstrap(env);
      state = await bootstrapStateV2(env);
    }
  }
  if (state.status === "verified") {
    state = await rebaseVerifiedAcceleratedBootstrap(env, state);
    return acceleratedBootstrapReceipt(env, "waiting", null, options);
  }
  if (state.status !== "bootstrap_required") {
    return acceleratedBootstrapReceipt(env, "waiting", null, options);
  }

  const now = lease.now;
  let phase = "waiting";
  state = await activateAcceleratedBootstrap(env, state);
  if (!state) throw new Error("the accelerated bootstrap boundary changed; retry from durable state");

  const submitted = await env.DB.prepare(
    `SELECT * FROM vector_bootstrap_batches
      WHERE epoch=?1 AND status='submitted' ORDER BY batch_no`
  ).bind(state.epoch).all();
  for (const batch of submitted?.results || []) {
    if (await confirmAcceleratedBootstrapBatch(env, batch, now())) phase = "building";
  }

  let inFlight = await env.DB.prepare(
    `SELECT count(*) AS n FROM vector_bootstrap_batches
      WHERE epoch=?1 AND status IN ('queued','submitted')`
  ).bind(state.epoch).first();
  const durableInFlight = Number(inFlight?.n || 0);
  if (!Number.isSafeInteger(durableInFlight) || durableInFlight < 0 ||
      durableInFlight > ACCELERATED_BOOTSTRAP_WINDOW) {
    throw new Error("the accelerated bootstrap in-flight window is invalid");
  }
  while (Number(inFlight?.n || 0) < ACCELERATED_BOOTSTRAP_WINDOW) {
    state = await bootstrapStateV2(env);
    if (!residueWalkOpen(state) && (!state.highWater || state.cursor === state.highWater)) break;
    if (!await queueAcceleratedBootstrapBatch(env, state, now(), lease)) break;
    phase = "building";
    inFlight = { n: Number(inFlight?.n || 0) + 1 };
  }

  const queued = await env.DB.prepare(
    `SELECT * FROM vector_bootstrap_batches
      WHERE epoch=?1 AND status='queued' ORDER BY batch_no`
  ).bind(state.epoch).all();
  for (const batch of queued?.results || []) {
    await submitAcceleratedBootstrapBatch(
      env,
      batch,
      { ownerToken: lease.ownerToken, now },
      {
        embed: options.embed,
        embedBatch: options.embedBatch,
        embedGroup: options.embedGroup || 50,
      },
    );
    phase = "building";
  }

  state = await bootstrapStateV2(env);
  const unfinished = await env.DB.prepare(
    `SELECT count(*) AS n FROM vector_bootstrap_batches
      WHERE epoch=?1 AND status<>'confirmed'`
  ).bind(state.epoch).first();
  if (residueWalkOpen(state) && Number(unfinished?.n || 0) === 0) {
    const left = await env.DB.prepare(
      `SELECT count(*) AS n ${RESIDUE_PAGEABLE_FROM_SQL}
         AND o.chunk_uid > COALESCE((SELECT MAX(end_cursor) FROM vector_bootstrap_batches WHERE epoch=?1), '')`
    ).bind(state.epoch).first();
    if (Number(left?.n || 0) === 0) {
      await closeResidueWalk(env, state, lease);
      state = await bootstrapStateV2(env);
    }
  }
  const outbox = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
  if ((state.status === "pending" || state.cursor === state.highWater) &&
      Number(unfinished?.n || 0) === 0 && Number(outbox?.n || 0) === 0) {
    await env.DB.prepare(
      `UPDATE install_state SET vector_projection_status='pending'
        WHERE id=1 AND schema_version>=13
          AND vector_projection_status='bootstrap_required'
          AND COALESCE(vector_projection_bootstrap_cursor,'')=
              COALESCE(vector_projection_bootstrap_high_water,'')`
    ).run();
    const expected = await env.DB.prepare(
      `SELECT MAX(
                i.vector_projection_bootstrap_base_count +
                  COALESCE(SUM(CASE WHEN b.status='confirmed' THEN b.row_count ELSE 0 END),0),
                COALESCE((SELECT SUM(chunks) FROM corpus_stats), 0)
              ) AS n
         FROM install_state i
         LEFT JOIN vector_bootstrap_batches b
           ON b.epoch=i.vector_projection_bootstrap_epoch
        WHERE i.id=1`,
    ).first();
    phase = await markProjectionVerifiedIfExact(env, lease, {
      expectedVectorCount: Number(expected?.n),
    }) ? "complete" : "waiting";
    // A residue epoch's base count never counts rows the ordinary drain
    // projected after the walk closed (rows released by vector-retry), so its
    // ledger cannot certify the corpus on its own. Rebase in the verifying
    // request; the CLI accepts a complete receipt whose epoch advanced by one.
    if (phase === "complete") {
      state = await bootstrapStateV2(env);
      if (state.status === "verified" && await residueEpochBegan(env, state)) {
        await rebaseVerifiedAcceleratedBootstrap(env, state);
      }
    }
  }
  return acceleratedBootstrapReceipt(env, phase, null, options);
}

/**
 * A residue walk whose pages are all confirmed is an ordinary v2 state from
 * here on: whatever remains in the outbox (rows quarantined at the open, rows
 * released since, rows an older Worker had submitted) belongs to the paused
 * drain, which names quarantine by itself. Clearing the column here rather than
 * at verification is what lets a `vector-retry` release be picked up. Fenced
 * like every other write in the walk.
 */
async function closeResidueWalk(env, state, lease) {
  if (!residueWalkOpen(state)) return false;
  const result = await env.DB.prepare(
    // Leave the projection PENDING, the ordinary state for a finished walk, and
    // KEEP the column naming the epoch. Three things depend on that pairing:
    //
    // 1. Openness is status + column, so pending alone ends the walk and the
    //    ordinary drain takes whatever is left.
    // 2. The cursor stays parked at the high water, so a state left at
    //    bootstrap_required would look like an ordinary walk with nothing to do,
    //    and rows released later by vector-retry could only drain a hundred at a
    //    time. Pending is also what markProjectionVerifiedIfExact needs for its
    //    exact cut, and (non-obvious, now load-bearing) pending is NOT
    //    bootstrap_required, so resetVectorProjectionBootstrap can still fire on
    //    a later full rebuild; its WHERE excludes bootstrap_required entirely.
    // 3. The column is the durable record that THIS epoch was a residue epoch,
    //    which is what the anti-reopen guard reads. Keeping it in install_state
    //    means the guard cannot be defeated by a lost or truncated receipt row.
    `UPDATE install_state SET vector_projection_status='pending'
      WHERE id=1 AND schema_version>=?2
        AND vector_projection_status='bootstrap_required'
        AND vector_projection_bootstrap_epoch=?1
        AND vector_projection_residue_epoch=?1
        AND NOT EXISTS (SELECT 1 FROM vector_bootstrap_batches WHERE epoch=?1 AND status<>'confirmed')
        AND vector_drain_lease_owner=?3
        AND vector_drain_lease_expires_at>?4`
  ).bind(state.epoch, RESIDUE_REPROJECTION_SCHEMA, lease.ownerToken, lease.now()).run();
  if (drainLeaseChanges(result) !== 1) {
    throw new Error("the finished residue walk could not be closed; the projection is unchanged");
  }
  return true;
}

export async function acceleratedVectorBootstrap(env, options = {}) {
  if (env?.VECTOR_ROLLBACK_FENCE === "1") throw new Error("vector writers are fenced for rollback");
  if (env?.VECTOR_DRAIN_MODE !== "paused-for-upgrade") {
    throw new Error("the accelerated vector bootstrap requires the verified upgrade pause");
  }
  let state = await bootstrapStateV2(env);
  if (!["bootstrap_required", "pending", "verified"].includes(String(state.status))) {
    throw new Error("the accelerated vector bootstrap state is unavailable");
  }
  const now = typeof options.now === "function" ? options.now : Date.now;
  const startedAt = now();
  const lease = await acquireDrainLease(env, { now: startedAt });
  if (!lease.acquired) {
    const receipt = await acceleratedBootstrapReceipt(env, "waiting", null, options);
    return { ...receipt, busy: true, retry_after_seconds: lease.retryAfterSeconds };
  }

  let receipt;
  let operationError = null;
  try {
    // A caller may have observed the legacy protocol before the current lease
    // holder established v2. Re-read only after ownership, before any delete,
    // reset, batch insert, or Vectorize mutation.
    state = await bootstrapStateV2(env);
    if (!["bootstrap_required", "pending", "verified"].includes(String(state.status))) {
      throw new Error("the accelerated vector bootstrap state is unavailable");
    }
    receipt = await acceleratedVectorBootstrapWithLease(env, state, options, {
      ownerToken: lease.ownerToken,
      now,
      startedAt,
    });
  } catch (error) {
    operationError = error;
  }

  let releaseError = null;
  try {
    if (!await releaseDrainLease(env, lease.ownerToken)) {
      releaseError = new Error("accelerated vector bootstrap lease ownership was lost before release");
    }
  } catch (error) {
    releaseError = error;
  }
  if (operationError) {
    if (releaseError && operationError && typeof operationError === "object") {
      operationError.leaseReleaseFailed = true;
    }
    throw operationError;
  }
  if (releaseError) throw releaseError;
  return receipt;
}

/** Start a whole-corpus bootstrap, or resume the current durable epoch. */
export async function resetVectorProjectionBootstrap(env) {
  const installed = await env.DB.prepare(
    "SELECT schema_version FROM install_state WHERE id=1"
  ).first();
  const schemaVersion = Number(installed?.schema_version);
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 12) {
    throw new Error("the vector bootstrap reset schema is unavailable");
  }
  const resetSql = schemaVersion >= 13
    ? `UPDATE install_state
        SET vector_projection_status = CASE
              WHEN EXISTS (SELECT 1 FROM chunks) THEN 'bootstrap_required' ELSE 'verified' END,
            vector_projection_bootstrap_epoch = vector_projection_bootstrap_epoch + 1,
            vector_projection_bootstrap_cursor = NULL,
            vector_projection_bootstrap_high_water = (SELECT MAX(chunk_uid) FROM chunks),
            vector_projection_bootstrap_protocol = NULL,
            vector_projection_bootstrap_base_count = 0
      WHERE id = 1 AND schema_version >= 12
        AND vector_projection_status <> 'bootstrap_required'`
    : `UPDATE install_state
        SET vector_projection_status = CASE
              WHEN EXISTS (SELECT 1 FROM chunks) THEN 'bootstrap_required' ELSE 'verified' END,
            vector_projection_bootstrap_epoch = vector_projection_bootstrap_epoch + 1,
            vector_projection_bootstrap_cursor = NULL,
            vector_projection_bootstrap_high_water = (SELECT MAX(chunk_uid) FROM chunks)
      WHERE id = 1 AND schema_version >= 12
        AND vector_projection_status <> 'bootstrap_required'`;
  const result = await env.DB.prepare(resetSql).run();
  const reset = drainLeaseChanges(result);
  if (![0, 1].includes(reset)) {
    throw new Error("the vector bootstrap could not be reset durably");
  }
  const state = await env.DB.prepare(
    `SELECT vector_projection_status AS status,
            vector_projection_bootstrap_epoch AS epoch,
            vector_projection_bootstrap_cursor AS cursor,
            vector_projection_bootstrap_high_water AS high_water,
            (SELECT count(*) FROM chunks) AS chunks,
            (SELECT count(*) FROM vector_outbox) AS pending
       FROM install_state WHERE id = 1`
  ).first();
  const chunks = Number(state?.chunks);
  const pending = Number(state?.pending);
  const epoch = Number(state?.epoch);
  if (![chunks, pending, epoch].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !["verified", "bootstrap_required"].includes(String(state?.status)) ||
      (chunks > 0 && state?.status === "bootstrap_required" && state?.high_water === null)) {
    throw new Error("the vector bootstrap reset receipt is invalid");
  }
  return {
    chunks,
    pending,
    epoch,
    bootstrapRequired: state.status === "bootstrap_required",
    resumed: reset === 0,
  };
}

export async function reindex(env, { source = null, dryRun = true, bootstrap = false } = {}) {
  if (bootstrap) {
    if (source || dryRun) throw new Error("vector bootstrap requires a confirmed whole-corpus request");
    return bootstrapVectorProjectionPage(env);
  }
  const where = source ? "WHERE d.source = ?1" : "";
  const bind = source ? [source] : [];

  const countRow = await env.DB.prepare(
    `SELECT count(*) AS n FROM chunks c JOIN documents d ON d.doc_uid = c.doc_uid ${where}`
  ).bind(...bind).first();
  const chunks = Number(countRow?.n || 0);

  if (!chunks) return { chunks: 0, queued: 0, already_queued: 0, dry_run: dryRun, source };

  const beforeRow = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
  const before = Number(beforeRow?.n || 0);

  if (dryRun) return { chunks, queued: 0, already_queued: before, dry_run: true, source };

  if (!source) {
    const reset = await resetVectorProjectionBootstrap(env);
    return {
      chunks,
      queued: 0,
      already_queued: before,
      pending: reset.pending,
      bootstrap_required: reset.bootstrapRequired,
      bootstrap_epoch: reset.epoch,
      bootstrap_resumed: reset.resumed,
      dry_run: false,
      source,
    };
  }

  await env.DB.prepare(
    `INSERT OR REPLACE INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
     SELECT c.chunk_uid, COALESCE(c.vector_id, c.chunk_uid), 'upsert', ?${source ? "2" : "1"}, 0, NULL
     FROM chunks c JOIN documents d ON d.doc_uid = c.doc_uid ${where}`
  ).bind(...bind, Date.now()).run();

  const afterRow = await env.DB.prepare("SELECT count(*) AS n FROM vector_outbox").first();
  const after = Number(afterRow?.n || 0);

  return { chunks, queued: after - before, already_queued: before, pending: after, dry_run: false, source };
}

export async function outboxDepth(env) {
  return boundedOutboxReceipt(
    await env.DB.prepare(BOUNDED_OUTBOX_SUMMARY_SQL).first(),
  );
}

/**
 * Exact semantic-projection readiness, not provider reachability.
 *
 * Read Vectorize first and D1 second. If ingest or a drain advances D1 between
 * those observations, the newer queue/fence makes this fail closed. A write
 * that starts after the D1 read simply starts after this point-in-time check.
 */
export async function vectorReadiness(env, {
  outbox = null,
  expectedVectorCount = null,
  now = Date.now(),
  signal = null,
} = {}) {
  signal?.throwIfAborted();
  let description;
  try {
    description = await env.VECTORIZE.describe();
  } catch (error) {
    throw new Error(`the vector index could not report readiness: ${String(error?.message || error).slice(0, 240)}`);
  }
  signal?.throwIfAborted();
  const vectorCount = Number(
    description?.vectorCount ?? description?.vectorsCount ?? description?.count,
  );
  if (!Number.isSafeInteger(vectorCount) || vectorCount < 0) {
    throw new Error("the vector index returned an invalid vector count");
  }

  const backlog = outbox && Number.isSafeInteger(outbox.pending)
    ? outbox
    : await outboxDepth(env);
  signal?.throwIfAborted();
  const state = await env.DB.prepare(
    `SELECT schema_version,
            outbox_generation,
            vector_projection_mutation_id AS mutation_id,
            vector_projection_submitted_at AS mutation_submitted_at,
            vector_projection_status AS projection_status,
            vector_projection_bootstrap_epoch AS bootstrap_epoch,
            vector_projection_bootstrap_cursor AS bootstrap_cursor,
            vector_projection_bootstrap_high_water AS bootstrap_high_water,
            vector_projection_bootstrap_base_count AS expected_vectors,
            (SELECT COALESCE(sum(chunks), 0) FROM corpus_stats) AS live_vectors
       FROM install_state WHERE id = 1`
  ).first();
  if (!state || Number(state.schema_version) < 12) {
    throw new Error("the vector visibility receipt schema is not active");
  }
  const verifiedVectors = Number(state.expected_vectors);
  // `live_vectors` only improves the informational pending-state lower bound.
  // Readiness is already false while pending, so an older narrow adapter that
  // omits it may safely retain the last verified count rather than fail a read.
  const liveVectors = Number(state.live_vectors ?? state.expected_vectors);
  const status = String(state.projection_status || "");
  const exactExpected = expectedVectorCount === null
    ? null
    : Number(expectedVectorCount);
  if (exactExpected !== null && (!Number.isSafeInteger(exactExpected) || exactExpected < 0)) {
    throw new Error("the exact vector readiness count is invalid");
  }
  const expected = exactExpected ?? (status === "verified"
    ? verifiedVectors
    : Math.max(verifiedVectors, liveVectors));
  const pending = Number(backlog.pending);
  const submitted = Number(backlog.submitted);
  const outboxGeneration = Number(state.outbox_generation ?? 0);
  if (![expected, verifiedVectors, liveVectors, pending, submitted, outboxGeneration]
      .every((value) => Number.isSafeInteger(value) && value >= 0) ||
      submitted > pending) {
    throw new Error("the vector readiness counts are invalid");
  }

  const mutationId = state.mutation_id === null || state.mutation_id === undefined || state.mutation_id === ""
    ? null
    : String(state.mutation_id);
  let mutationProcessed = mutationId === null;
  if (mutationId !== null) {
    const processed = description?.processedUpToMutation;
    if (processed === null || processed === undefined || processed === "") {
      mutationProcessed = false;
    } else if (typeof processed !== "string" && typeof processed !== "number") {
      throw new Error("the vector index did not expose its processed mutation watermark");
    } else {
      mutationProcessed = fenceWatermarkCovers(
        { mutationId, submittedAt: Number(state.mutation_submitted_at) },
        description,
      ) === true;
    }
  }

  const countsMatch = vectorCount === expected;
  const bootstrapEpoch = Number(state.bootstrap_epoch);
  if (!["verified", "pending", "bootstrap_required"].includes(status) ||
      !Number.isSafeInteger(bootstrapEpoch) || bootstrapEpoch < 0) {
    throw new Error("the vector projection verification state is invalid");
  }
  const ready = pending === 0 && mutationProcessed && countsMatch &&
    (expected === 0 || status === "verified");
  // The normal queue receipt intentionally caps display work at 10,001 rows.
  // When one percent of this corpus is larger than that cap, read only far
  // enough to prove whether the queue is below both proportional limits. A row
  // count that reaches the proof limit remains ineligible and never pretends to
  // be exact.
  let proportionalPending = pending;
  let proportionalPendingExact = backlog.pending_is_capped !== true;
  if (!ready && pending > 0 && backlog.pending_is_capped === true && expected > 0) {
    const proofLimit = Math.min(
      Math.ceil(expected * PROJECTION_CATCHUP_MAX_PENDING_RATIO),
      PROJECTION_CATCHUP_MAX_PENDING + 1,
    );
    if (proofLimit > pending) {
      signal?.throwIfAborted();
      const proof = await env.DB.prepare(PROPORTIONAL_OUTBOX_COUNT_SQL).bind(proofLimit).first();
      const observed = Number(proof?.n);
      if (!Number.isSafeInteger(observed) || observed < pending || observed > proofLimit) {
        throw new Error("the proportional vector backlog receipt is invalid");
      }
      proportionalPending = observed;
      proportionalPendingExact = observed < proofLimit;
    }
  }
  let reason = null;
  let action = null;
  if (!ready) {
    if (status === "bootstrap_required") {
      reason = "projection_bootstrap_required";
      action = "Run `brain update <manifest>` to resume the bounded legacy vector bootstrap.";
    } else if (pending > 0) {
      reason = submitted > 0 && !mutationProcessed
        ? "accepted_mutation_processing"
        : submitted > 0
          ? "accepted_mutation_needs_confirmation"
          : "vector_work_queued";
      // Queued, submitted-and-processing, and submitted-awaiting-confirmation
      // are all states the scheduled background drain clears on its own cron
      // cycle (see worker/src/index.js `scheduled`). A manual `brain drain`
      // does not reach Vectorize any faster, it only contends for the same
      // drain lease, so the remedy must say so instead of prompting a retry.
      action = remedyForState(env, "This clears on its own as the scheduled background drain submits and confirms it; running `brain drain` by hand does not speed it up.");
    } else if (!mutationProcessed) {
      reason = "accepted_mutation_processing";
      action = remedyForState(env, "Wait for Vectorize processing; it completes on its own as the scheduled background drain confirms it, and running `brain drain` by hand does not speed it up.");
    } else if (!countsMatch) {
      reason = "vector_count_mismatch";
      action = remedyForState(env, vectorCount < expected
        ? "Run `brain diagnose <manifest>`, then `brain reindex <manifest> --yes` to rebuild missing vectors."
        : "Vectorize has provider-only vectors that reindex cannot enumerate. Use a reviewed recovery to recreate/rebind the index and metadata indexes, then reindex and verify exact readiness.");
    } else {
      reason = "projection_unverified";
      // Every count already matches; only the store's own verified flag has not
      // been flipped yet. The next scheduled background drain performs that
      // exact bookkeeping on its own, so this is not a stall either.
      action = remedyForState(env, "This finishes on its own on the next scheduled background drain; running `brain drain` by hand does not speed it up.");
    }
  }
  const providerOrphans = Math.max(0, vectorCount - expected);
  const providerOrphanQueryReady =
    pending === 0 &&
    submitted === 0 &&
    mutationProcessed &&
    status !== "bootstrap_required" &&
    vectorCount > expected &&
    expected > 0 &&
    providerOrphans / expected < PROVIDER_ORPHAN_MAX_RATIO;
  if (providerOrphanQueryReady && reason !== "vector_count_mismatch") {
    throw new Error("provider-orphan query readiness requires a vector count mismatch");
  }
  const catchupQueryReady = projectionQueryCatchupEligible({
    ready, reason, projection_status: status, expected_vectors: expected, actual_vectors: vectorCount,
    pending, proportional_pending: proportionalPending, proportional_pending_exact: proportionalPendingExact,
    pending_is_capped: backlog.pending_is_capped === true, oldest_queued_at: backlog.oldest_queued_at,
  }, { now });
  const queryReady = ready || providerOrphanQueryReady || catchupQueryReady;
  if (catchupQueryReady) {
    action = "Search is usable while a small amount of meaning-search work finishes. A new or updated record may not be found by meaning yet.";
  } else if (queryReady && !ready) {
    action = "Search is fully usable. Run `brain health <manifest>` to review the small provider-only vector excess.";
  }
  const receipt = {
    ready,
    query_ready: queryReady,
    reason,
    expected_vectors: expected,
    expected_vectors_exact: status === "verified",
    actual_vectors: vectorCount,
    provider_orphans: providerOrphans,
    pending,
    pending_is_capped: backlog.pending_is_capped === true,
    pending_display: backlog.pending_display,
    submitted,
    submitted_counts_exact: backlog.component_counts_exact === true,
    outbox_generation: outboxGeneration,
    mutation_id: mutationId,
    oldest_queued_at: backlog.oldest_queued_at ?? null,
    mutation_submitted_at: state.mutation_submitted_at ?? null,
    projection_status: status,
    bootstrap_epoch: bootstrapEpoch,
    action,
  };
  // Search needs this bounded proof, but inventory intentionally caps queue
  // display at 10,000+. Keep the proof non-enumerable so JSON responses cannot
  // turn it into a second public backlog count with a different contract.
  Object.defineProperties(receipt, {
    proportional_pending: { value: proportionalPending },
    proportional_pending_exact: { value: proportionalPendingExact },
  });
  return receipt;
}

export const PROVIDER_ORPHAN_MAX_RATIO = 0.0001;

/**
 * True when the schema-65 counter triggers are all installed and no restore is
 * in progress, so corpus_stats follows every document and chunk change by
 * itself. Any doubt (an older schema, an unreadable catalog, a fixture without
 * the table) keeps the older exact recount.
 */
async function countersMaintainedByTriggers(env) {
  try {
    const row = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (
                 'corpus_counter_documents_ai', 'corpus_counter_documents_bd', 'corpus_counter_documents_au',
                 'corpus_counter_chunks_ai', 'corpus_counter_chunks_ad', 'corpus_counter_chunks_au')) AS triggers,
              EXISTS (SELECT 1 FROM source_original_result_family_recovery_state WHERE id = 1) AS recovery`,
    ).bind().first();
    return Number(row?.triggers) === 6 && Number(row?.recovery) === 0;
  } catch {
    return false;
  }
}

// Visit each target hash once per page, even when every target has the same
// content. Apply the exclusion list only to actual references, not every
// physical document with that hash.
function pageCopiesSql(marks, zoned) {
  return `WITH copies AS MATERIALIZED (
    SELECT d.doc_uid AS head, a.doc_uid AS copy
    FROM documents a CROSS JOIN documents d ON d.doc_uid=${pointer("a")}
    WHERE a.content_hash IN (SELECT content_hash FROM documents WHERE doc_uid IN (${marks}))
      AND a.content_hash!='' AND a.deleted_at IS NULL AND a.meta IS NOT NULL
      AND d.doc_uid IN (${marks}) AND a.content_hash=d.content_hash AND a.source=d.source
      ${zoned ? "AND a.zone IS d.zone" : ""}
  )`;
}

/**
 * Remove documents from D1 and durably queue their Vectorize cleanup.
 *
 * ORDER MATTERS, AND IT IS THE OPPOSITE OF THE INSERT ORDER.
 *
 * On insert, D1 goes first because a chunk with no vector is findable and
 * repairable while a vector with no chunk is an orphan pointing at nothing.
 *
 * On delete, the dangerous state is inverted: it is data that should be gone and
 * is not. So D1 rows go FIRST. Once they are gone the document is invisible to
 * keyword search, and any vector still in Vectorize returns an id that hydration
 * cannot resolve, which searchVector already drops. A crash between the two
 * therefore leaves the document unreachable by BOTH paths, which is the safe
 * way to fail. The exclusive leased drain later removes the vectors to reclaim
 * the space.
 */
export async function forget(env, {
  docUids = [],
  source = null,
  sourceHighWater = null,
  corpusMutationGeneration = null,
  ingestRemovalFence = null,
  dryRun = true,
  // "Clean my Brain": remember each removed family in the same transaction as
  // the delete, so a later full re-read cannot load it again. Null for every
  // removal that ingest plans for itself.
  rememberRemoval = null,
} = {}) {
  let targets = docUids;
  if (source) {
    const boundedSource = Number.isSafeInteger(sourceHighWater) && sourceHighWater >= 0;
    const fencedSource = Number.isSafeInteger(corpusMutationGeneration) && corpusMutationGeneration >= 0;
    const { results } = await env.DB.prepare(
      fencedSource
        ? `WITH fence AS (
             SELECT outbox_generation = ?3 AS matches
               FROM install_state WHERE id = 1
           )
           SELECT documents.doc_uid, fence.matches AS mutation_fence_matches
             FROM fence
             LEFT JOIN documents
               ON fence.matches = 1
              AND documents.source = ?1
              AND documents.deleted_at IS NULL
              ${boundedSource ? "AND documents.rowid <= ?2" : ""}`
        : `SELECT doc_uid FROM documents
            WHERE source = ?1 AND deleted_at IS NULL
              ${boundedSource ? "AND rowid <= ?2" : ""}`,
    ).bind(...(fencedSource
      ? [source, boundedSource ? sourceHighWater : null, corpusMutationGeneration]
      : boundedSource ? [source, sourceHighWater] : [source])).all();
    if (fencedSource && (!(results || []).length || Number(results[0]?.mutation_fence_matches) !== 1)) {
      const error = new Error("the source changed since the preview; preview again");
      error.code = "source_forget_preview_changed";
      throw error;
    }
    targets = [...new Set([
      ...targets,
      ...(results || []).map((row) => row.doc_uid).filter((docUid) => typeof docUid === "string" && docUid),
    ])];
  }
  if (!targets.length) return {
    documents: 0,
    chunks: 0,
    vectors: 0,
    targeted_documents: 0,
    targeted_chunks: 0,
    document_count_exact: true,
    chunk_count_exact: true,
    dry_run: dryRun,
    targets: [],
  };

  // D1 accepts at most 100 bound variables in one statement. Source-level
  // forget routinely targets hundreds or thousands of documents, so every
  // read and mutation is partitioned below that separate bind-parameter limit.
  const TARGET_BATCH = 50;
  const groups = [];
  for (let i = 0; i < targets.length; i += TARGET_BATCH) groups.push(targets.slice(i, i + TARGET_BATCH));
  const chunkRows = [];
  const documentRows = [];
  let zoned = true;
  for (const group of groups) {
    const marks = group.map((_, i) => "?" + (i + 1)).join(",");
    const readDocuments = async () => env.DB.prepare(
      `SELECT doc_uid, source, doc_uid IN (${pageCopiesSql(marks, zoned)} SELECT head FROM copies) AS has_copies
       FROM documents WHERE doc_uid IN (${marks})`
    ).bind(...group).all();
    const [{ results }, { results: documents }] = await Promise.all([
      env.DB.prepare(
      `SELECT chunk_uid, vector_id FROM chunks WHERE doc_uid IN (${marks})`
      ).bind(...group).all(),
      readDocuments().catch(error => {
        // Before migration 0016 there is no zone column. Still guard every
        // same-source reference, including copies created after this read.
        if (!zoned || !/no such column: a\.zone\b/i.test(error.message)) throw error;
        zoned = false;
        return readDocuments();
      }),
    ]);
    chunkRows.push(...(results || []));
    documentRows.push(...(documents || []));
  }
  const chunkUids = (chunkRows || []).map((r) => r.chunk_uid);
  // Delete by the id the vector was actually STORED under, which is the hash
  // when the readable id was too long. Deleting by chunk_uid alone would leave
  // those vectors orphaned and still competing for retrieval slots.
  if (dryRun) {
    return {
      documents: targets.length,
      chunks: chunkUids.length,
      vectors: chunkUids.length,
      targeted_documents: targets.length,
      targeted_chunks: chunkUids.length,
      document_count_exact: true,
      chunk_count_exact: true,
      dry_run: true,
      targets,
    };
  }

  // D1 first. The FTS index follows via the delete trigger, and ON DELETE
  // CASCADE removes the chunks with their document.
  const queuedAt = Date.now();
  let removalMarker = ingestRemovalFence;
  let deletedDocuments = 0;
  let deletedChunks = 0;
  // Schema 65 triggers keep corpus_stats exact on every row change. Recounting
  // a whole source inside this transaction (every document, every chunk) was
  // the cost that made one 50-document removal take ~35 s on a large Gmail
  // Brain. Keep the recount only where those triggers are not in force.
  const triggerMaintainedCounters = await countersMaintainedByTriggers(env);
  // Delete targeted aliases first, so a multi-page forget never elects a
  // successor scheduled to disappear in a later page. A promotion adds four
  // statements. Keep even a page made entirely of heads under 100.
  const heads = new Set(documentRows.filter(d => d.has_copies).map(d => d.doc_uid));
  if (heads.size) {
    groups.length = 0;
    const ordered = [...targets].sort((a,b) => Number(heads.has(a))-Number(heads.has(b)));
    for (let i=0; i<ordered.length; i+=20) groups.push(ordered.slice(i,i+20));
  }
  for (const group of groups) {
    const marks = group.map((_, i) => "?" + (i + 1)).join(",");
    const groupSet = new Set(group);
    const groupSources = [...new Set(documentRows
      .filter((row) => groupSet.has(row.doc_uid))
      .map((row) => row.source))];
    const fenceStatements = removalMarker ? [env.DB.prepare(
      `SELECT CASE WHEN EXISTS (
         SELECT 1 FROM ingest_removal_generation
          WHERE id=1 AND instance=?1 AND generation=?2 AND nonce=?3
       ) THEN 1 ELSE json('ingest removal inventory changed') END AS verified`,
    ).bind(removalMarker.instance, removalMarker.generation, removalMarker.nonce)] : [];
    // Derive removal memory from the row inside the delete transaction. MIME
    // children belong to one provider message even when a historical backfill
    // never stored its body. Verify their stored identity/provenance before
    // recording that parent; never use an arbitrary declared export family.
    const ownBase = `CASE WHEN instr(documents.doc_uid, '#part') > 0
      THEN substr(documents.doc_uid, 1, instr(documents.doc_uid, '#part') - 1)
      ELSE documents.doc_uid END`;
    const meta = path => `json_extract(documents.meta, '$.${path}')`;
    const parent = meta('attachment.parent_message_id'), path = meta('attachment.mime_part_path');
    const family = meta('family_of'), mimeId = `(${family} || '#mime' || ${path})`;
    const mimeBase = `CASE WHEN documents.source='gmail' AND json_valid(documents.meta) THEN
      CASE WHEN ${meta('extracted_as')}='gmail_attachment'
        AND json_type(documents.meta, '$.attachment.parent_message_id')='text'
        AND length(${parent})>0 AND instr(${parent}, '#')=0
        AND ${family}='gmail:' || ${parent}
        AND json_type(documents.meta, '$.attachment.mime_part_path')='text'
        AND (${path}='1' OR (substr(${path},1,2)='1.' AND substr(${path},-1)<>'.'
          AND ${path} NOT GLOB '*[^0-9.]*' AND ${path} NOT GLOB '*..*' AND ${path} NOT GLOB '*.0*'))
        AND (documents.doc_uid=${mimeId} OR (
          json_type(documents.meta, '$.part')='integer' AND json_type(documents.meta, '$.part_count')='integer'
          AND ${meta('part')} BETWEEN 1 AND ${meta('part_count')}
          AND ${meta('part_count')}<=9007199254740991
          AND ${meta('part_of')}=${parent} || '#mime' || ${path}
          AND documents.doc_uid=${mimeId} || '#part' || ${meta('part')} || 'of' || ${meta('part_count')}))
        THEN ${family} ELSE ${ownBase} END ELSE ${ownBase} END`;
    const ledgerStatements = rememberRemoval ? [env.DB.prepare(
      `INSERT INTO owner_removals (family_uid, source, provider_id, removed_at, run_id, batch_no, reason)
       SELECT base, source, substr(base, length(source) + 2),
              ?${group.length + 1}, ?${group.length + 2}, ?${group.length + 3}, ?${group.length + 4}
         FROM (SELECT documents.source AS source,
                      ${mimeBase} AS base
                 FROM documents
                WHERE documents.doc_uid IN (${marks}) AND documents.source IN ('gmail', 'drive')
                GROUP BY 1, 2)
        WHERE 1
       ON CONFLICT(family_uid) DO UPDATE SET restored_at = NULL, removed_at = excluded.removed_at,
         run_id = excluded.run_id, batch_no = excluded.batch_no, reason = excluded.reason`,
    ).bind(...group, queuedAt, rememberRemoval.runId, rememberRemoval.batchNo, rememberRemoval.reason)] : [];
    const promotions = [];
    for (const row of documentRows) {
      if (row.has_copies && groupSet.has(row.doc_uid)) {
        const promotion = await promoteCopies(env,env.DB,row.doc_uid,group,vectorIdFor,queuedAt);
        promotions.push(...promotion.statements);
      }
    }
    promotions.push(env.DB.prepare(
      `SELECT CASE WHEN EXISTS(${pageCopiesSql(marks, zoned)} SELECT 1 FROM copies WHERE copy NOT IN (${marks}))
        THEN json_extract('{}','dedupe-stale') ELSE 1 END AS verified`
    ).bind(...group));
    const receipts = await env.DB.batch([
      ...fenceStatements,
      ...promotions,
      ...ledgerStatements,
      env.DB.prepare(
        `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
         SELECT chunk_uid, COALESCE(vector_id, chunk_uid), 'delete', ?${group.length + 1}, 0, NULL
         FROM chunks WHERE doc_uid IN (${marks})
         ON CONFLICT(chunk_uid) DO UPDATE SET
           vector_id=excluded.vector_id, op='delete', queued_at=excluded.queued_at,
           attempts=0, last_error=NULL`
      ).bind(...group, queuedAt),
      env.DB.prepare(
        `DELETE FROM chunks WHERE doc_uid IN (${marks}) RETURNING chunk_uid`,
      ).bind(...group),
      env.DB.prepare(
        `DELETE FROM documents WHERE doc_uid IN (${marks}) RETURNING doc_uid`,
      ).bind(...group),
      ...(triggerMaintainedCounters ? [] : groupSources).map((src) => env.DB.prepare(
        `INSERT INTO corpus_stats (source, documents, chunks, last_ingest_at)
         SELECT ?1, COUNT(DISTINCT documents.doc_uid), COUNT(chunks.chunk_uid),
                (SELECT last_ingest_at FROM corpus_stats WHERE source=?1)
           FROM documents
           LEFT JOIN chunks ON chunks.doc_uid=documents.doc_uid
          WHERE documents.source=?1 AND documents.deleted_at IS NULL
         ON CONFLICT(source) DO UPDATE SET
           documents=excluded.documents, chunks=excluded.chunks`
      ).bind(src)),
      // Stamp the saved nonce in the delete transaction so crash recovery can
      // distinguish this batch's exact post-commit inventory from later writes.
      ...(rememberRemoval?.receiptNonce ? [env.DB.prepare(
        "UPDATE ingest_removal_generation SET nonce=?1 WHERE id=1",
      ).bind(rememberRemoval.receiptNonce)] : []),
      ...(removalMarker ? [env.DB.prepare(
        "SELECT instance, nonce, generation FROM ingest_removal_generation WHERE id=1",
      )] : []),
    ]);
    if (removalMarker) {
      const next = receipts.at(-1)?.results?.[0];
      if (!next || !Number.isSafeInteger(next.generation)) throw new Error("Removal generation receipt missing");
      removalMarker = { ...next, runtime: removalMarker.runtime };
      receipts.shift();
      receipts.pop();
    }
    receipts.splice(0,promotions.length);
    if (!Array.isArray(receipts) || receipts.length < 3 + ledgerStatements.length) {
      throw new Error("the forget delete receipts were incomplete");
    }
    const first = ledgerStatements.length;
    const exactMutationCount = (receipt) => {
      const returned = Array.isArray(receipt?.results) ? receipt.results.length : null;
      const changed = drainLeaseChanges(receipt);
      // Cloudflare D1 may omit RETURNING rows from a batch receipt while still
      // exposing the exact affected-row count. Prefer a nonempty returned set,
      // but never turn an exact positive mutation receipt into zero.
      return returned === null || (returned === 0 && changed > 0) ? changed : returned;
    };
    deletedChunks += exactMutationCount(receipts[first + 1]);
    deletedDocuments += exactMutationCount(receipts[first + 2]);
  }

  // Physical vector deletion is deliberately enqueue-only here. `drainOutbox`
  // is the sole Vectorize writer and owns the exclusive D1 lease; letting
  // forget write Vectorize directly would let a stale in-flight upsert land
  // after this delete. D1 hydration already makes the removed content
  // unreachable, while the durable delete rows make space reclamation
  // retryable after crashes or a busy drain.
  const vectors = 0;

  const documentCountExact = deletedDocuments === targets.length;
  const chunkCountExact = deletedChunks === chunkUids.length;
  const overlapped = !documentCountExact || !chunkCountExact;
  return {
    documents: deletedDocuments,
    chunks: deletedChunks,
    targeted_documents: targets.length,
    targeted_chunks: chunkUids.length,
    document_count_exact: documentCountExact,
    chunk_count_exact: chunkCountExact,
    ...(overlapped ? {
      count_note: "Another operation removed some rows before this operation reached them.",
    } : {}),
    vectors,
    vector_cleanup_queued: deletedChunks,
    dry_run: false, vector_error: null, targets,
    ...(removalMarker ? { ingest_removal_marker: removalMarker } : {}),
  };
}

/** Count live physical rows and logical families in one derived source namespace. */
export async function sourceFamilyCounts(env, { source } = {}) {
  const normalizedSource = String(source || "");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalizedSource)) {
    throw new TypeError("source family counts need a normalized source name");
  }
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS stored_documents,
            COUNT(DISTINCT family_doc_uid) AS logical_documents
       FROM (
         SELECT CASE
           WHEN json_valid(meta)
            AND json_type(meta,'$.family_of') = 'text'
            AND length(json_extract(meta,'$.family_of')) > 0
             THEN json_extract(meta,'$.family_of')
           WHEN json_valid(meta)
            AND json_type(meta,'$.part_of') = 'text'
            AND length(json_extract(meta,'$.part_of')) > 0
             THEN CASE
               WHEN substr(json_extract(meta,'$.part_of'), 1, length(source) + 1) = source || ':'
                 THEN json_extract(meta,'$.part_of')
               ELSE source || ':' || json_extract(meta,'$.part_of')
             END
           ELSE doc_uid
         END AS family_doc_uid
           FROM documents
          WHERE deleted_at IS NULL
       )
      WHERE substr(family_doc_uid, 1, length(?1) + 1) = ?1 || ':'`
  ).bind(normalizedSource).first();
  return {
    stored_documents: Number(row?.stored_documents || 0),
    logical_documents: Number(row?.logical_documents || 0),
  };
}

export const SPLIT_PART_TITLE_SUFFIX_PATTERN = /^(.*) \(part (-?\d+) of (-?\d+)\)$/;

/** Mirror the labelled SQL projection for D1-shaped test doubles. */
export function projectedSourceFamilyName({ title = null, meta = null } = {}) {
  if (typeof title !== "string") return null;
  // SQLite trim() removes U+0020 only. Keep that exact comparison boundary;
  // the route's final projection applies JavaScript trim after SQL returns.
  const sqliteTrimmed = title.replace(/^ +| +$/g, "");
  if (!sqliteTrimmed) return null;
  let metadata = meta;
  if (typeof metadata === "string") {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  let projected = sqliteTrimmed;
  if (Number.isInteger(metadata?.part) && Number.isInteger(metadata?.part_count)) {
    const suffix = ` (part ${metadata.part} of ${metadata.part_count})`;
    if (sqliteTrimmed.endsWith(suffix)) projected = sqliteTrimmed.slice(0, -suffix.length);
  }
  return projected.trim() || null;
}

/**
 * Return one uid per live logical source family in stable lexical pages.
 * Large connector documents use `meta.part_of`; multi-document exports use a
 * fully qualified `meta.family_of`. The latter can deliberately cross the
 * stored row's source namespace, for example `message:*` rows belonging to an
 * `upload:*` file. Source filtering therefore applies to the derived family
 * uid rather than to the physical row. Grouping happens before the cursor and
 * LIMIT so either representation occupies exactly one reconciliation slot.
 */
export async function listSourceFamilies(env, {
  source = null,
  cursor = "",
  limit = 500,
  includeLabels = false,
  uids = null,
  requireIndexed = false,
} = {}) {
  if (uids !== null && (!Array.isArray(uids) || uids.length < 1 ||
      uids.length > SOURCE_FAMILY_UID_FILTER_MAX)) {
    throw new TypeError(
      `source-family uid filter needs 1 to ${SOURCE_FAMILY_UID_FILTER_MAX} identities`
    );
  }
  // With no source filter this query derives the complete source set from live
  // document rows themselves. `corpus_stats` is useful operational metadata,
  // but it is denormalized and therefore cannot be the discovery boundary for
  // a completeness proof. A missing stats row must not hide an indexed family.
  const labelProjection = includeLabels
    ? `,
       MAX(CASE
         WHEN length(trim(title)) = 0 THEN NULL
         WHEN json_valid(meta)
          AND json_type(meta,'$.part') = 'integer'
          AND json_type(meta,'$.part_count') = 'integer'
          AND substr(
            trim(title),
            -length(' (part ' || json_extract(meta,'$.part') || ' of ' || json_extract(meta,'$.part_count') || ')')
          ) = ' (part ' || json_extract(meta,'$.part') || ' of ' || json_extract(meta,'$.part_count') || ')'
           THEN substr(
             trim(title),
             1,
             length(trim(title)) -
               length(' (part ' || json_extract(meta,'$.part') || ' of ' || json_extract(meta,'$.part_count') || ')')
           )
         ELSE trim(title)
       END) AS family_name,
       MAX(CASE
         WHEN json_valid(meta)
          AND json_type(meta,'$.folder') = 'text'
          AND length(trim(json_extract(meta,'$.folder'))) > 0
           THEN trim(json_extract(meta,'$.folder'))
         ELSE NULL
       END) AS folder_path`
    : "";
  const grouping = " GROUP BY family_doc_uid";
  const uidFilter = Array.isArray(uids) && uids.length
    ? ` AND family_doc_uid IN (${uids.map((_, index) => `?${index + 4}`).join(", ")})`
    : "";
  const indexed = await sourceFamilyIndexReady(env);
  if (requireIndexed && !indexed) throw Object.assign(new Error("source-family index is not ready"), { code: "family_index_not_ready" });
  // Exact identity requests are used for bounded verification. Until the
  // projection is complete, a JSON fallback can visit the entire corpus even
  // for one identity. Keep that boundary explicit instead of widening work.
  if (uids !== null && !indexed) {
    throw Object.assign(new Error('Exact source-family inventory requires the completed family index'),
      { code: 'source_family_index_not_ready' });
  }
  const statement = indexed
    ? env.DB.prepare(
      `SELECT family_doc_uid${labelProjection}
         FROM document_family_index
         ${includeLabels ? "JOIN documents USING (doc_uid)" : ""}
        WHERE live=1
          ${source ? (uids ? "AND ?1 IS NOT NULL AND family_doc_uid > ?2" : "AND family_doc_uid >= MAX(?1 || ':', ?2) AND family_doc_uid < ?1 || ';' AND family_doc_uid > ?2") : "AND family_doc_uid > ?1"}
          ${source ? uidFilter : ""}
        ${grouping}
        ORDER BY family_doc_uid ASC
        LIMIT ${source ? "?3" : "?2"}`
    ).bind(...(source ? [source, cursor, limit + 1, ...(uids || [])] : [cursor, limit + 1]))
    : source
    ? env.DB.prepare(
      `SELECT family_doc_uid${labelProjection}
         FROM (
           SELECT CASE
             WHEN json_valid(meta)
              AND json_type(meta,'$.family_of') = 'text'
              AND length(json_extract(meta,'$.family_of')) > 0
               THEN json_extract(meta,'$.family_of')
             WHEN json_valid(meta)
              AND json_type(meta,'$.part_of') = 'text'
              AND length(json_extract(meta,'$.part_of')) > 0
               THEN CASE
                 WHEN substr(json_extract(meta,'$.part_of'), 1, length(source) + 1) = source || ':'
                   THEN json_extract(meta,'$.part_of')
                 ELSE source || ':' || json_extract(meta,'$.part_of')
               END
             ELSE doc_uid
           END AS family_doc_uid,
           title,
           meta
             FROM documents
            WHERE deleted_at IS NULL
         )
        WHERE substr(family_doc_uid, 1, length(?1) + 1) = ?1 || ':'
          AND family_doc_uid > ?2
          ${uidFilter}
        ${grouping}
        ORDER BY family_doc_uid ASC
        LIMIT ?3`
    ).bind(source, cursor, limit + 1, ...(uids || []))
    : env.DB.prepare(
      `SELECT family_doc_uid${labelProjection}
         FROM (
           SELECT CASE
             WHEN json_valid(meta)
              AND json_type(meta,'$.family_of') = 'text'
              AND length(json_extract(meta,'$.family_of')) > 0
               THEN json_extract(meta,'$.family_of')
             WHEN json_valid(meta)
              AND json_type(meta,'$.part_of') = 'text'
              AND length(json_extract(meta,'$.part_of')) > 0
               THEN CASE
                 WHEN substr(json_extract(meta,'$.part_of'), 1, length(source) + 1) = source || ':'
                   THEN json_extract(meta,'$.part_of')
                 ELSE source || ':' || json_extract(meta,'$.part_of')
               END
             ELSE doc_uid
           END AS family_doc_uid,
           title,
           meta
             FROM documents
            WHERE deleted_at IS NULL
         )
        WHERE family_doc_uid > ?1
        ${grouping}
        ORDER BY family_doc_uid ASC
        LIMIT ?2`
    ).bind(cursor, limit + 1);
  const { results } = await statement.all();

  const hasMore = (results || []).length > limit;
  let pageRows = (results || []).slice(0, limit);
  let nextCursor = null;
  if (hasMore) {
    let resumableIndex = pageRows.length - 1;
    while (resumableIndex >= 0 &&
        new TextEncoder().encode(String(pageRows[resumableIndex].family_doc_uid)).length >
          SOURCE_FAMILY_CURSOR_MAX_BYTES) {
      resumableIndex--;
    }
    if (resumableIndex < 0) throw new UnpageableSourceFamilyIdentityError();
    pageRows = pageRows.slice(0, resumableIndex + 1);
    nextCursor = String(pageRows[pageRows.length - 1].family_doc_uid);
  }
  const page = pageRows.map((row) => String(row.family_doc_uid));
  return {
    ...(requireIndexed ? { indexed: true } : {}),
    source,
    families: page,
    ...(includeLabels ? {
      family_details: pageRows.map((row) => ({
        uid: String(row.family_doc_uid),
        name: typeof row.family_name === "string" && row.family_name.trim()
          ? row.family_name.trim()
          : null,
        folder_path: typeof row.folder_path === "string" && row.folder_path.trim()
          ? row.folder_path.trim()
          : null,
      })),
    } : {}),
    next_cursor: nextCursor,
  };
}

/** A prefix is only an indexed candidate lookup, never deletion authority. */
function structuralPart(uid, base) {
  if (!uid.startsWith(base)) return null;
  const suffix = uid.slice(base.length);
  const match = /^#part([1-9][0-9]*)of([1-9][0-9]*)$/.exec(suffix);
  if (!match || match[0] !== suffix) return null;
  const part = Number(match[1]);
  const count = Number(match[2]);
  // Older splitters could emit #part1of1 at the character ceiling. Its exact
  // provenance still permits recovery, even though new writers never emit it.
  return Number.isSafeInteger(part) && Number.isSafeInteger(count) && part <= count
    ? { part, count } : null;
}
const isStructuralFamilyMember = (uid, base) => uid === base || structuralPart(uid, base) !== null ||
  emailAttachmentPart(uid, base) !== null;

/** Shared by removal review and result proof. meta is parsed; original_id must
 * come from a revision/content/receipt-matched authenticated binding join.
 * A conflicting or broken binding cannot fall back to weaker mutable metadata.
 */
export function structuralFamilyMember(row, base, originalId) {
  const uid = String(row.doc_uid);
  const part = structuralPart(uid, base);
  const source = base.slice(0, base.indexOf(":"));
  const locator = base.slice(source.length + 1);
  const partOf = row.meta?.part_of;
  const metadataMatches = part && (partOf === locator || partOf === base) &&
    (row.meta.part === undefined || row.meta.part === part.part) &&
    (row.meta.part_count === undefined || row.meta.part_count === part.count);
  const mime = emailAttachmentPart(uid, base);
  const mimeMatches = mime && row.meta?.extracted_as === 'gmail_attachment' &&
    row.meta.family_of === base && row.meta.attachment?.parent_message_id === locator &&
    row.meta.attachment.mime_part_path === mime.path &&
    (mime.part === null || (partOf === `${locator}#mime${mime.path}` &&
      row.meta.part === mime.part && row.meta.part_count === mime.count));
  const structural = row.source === source && (uid === base || metadataMatches || mimeMatches);
  const identityMatches = row.source_original_binding_hash == null ||
    (row.original_id != null && row.original_id === originalId);
  return Boolean(structural && identityMatches);
}

/**
 * Reconcile only verified family members after replacements land. Structural
 * candidates need exact part syntax and stored part_of provenance; a current
 * authenticated binding, when present, must agree with the original identity.
 * Declared message-export families use exact family_of membership separately:
 * one file can become several conversations with independent message identities,
 * so those names cannot prove which export owns them. Fully qualified family_of
 * avoids guessing the source for those stored declarations.
 *
 * A keep list outside the verified scope protects nothing. Accepting it could
 * delete the replacement just ingested, so validate every keep list against
 * the selected rows before the single writer, including across query batches.
 * A matching filename alone cannot rescue a conflicting stored declaration.
 * Legacy ambiguous rows remain stored and are reported as exclusions.
 */
export async function forgetFamilies(env, { families = [], dryRun = true } = {}) {
  const normalized = [];
  for (const family of families || []) {
    const base = String(family?.base_doc_uid || "");
    const keep = [...new Set((family?.keep_doc_uids || []).map(String))];
    const kind = family?.family_kind == null ? "hybrid" : String(family.family_kind);
    if (!base || !["structural", "declared", "hybrid"].includes(kind)) {
      throw new Error("each document family needs a base_doc_uid and any keep_doc_uids must belong to it");
    }
    if (kind === "structural" && keep.some((uid) => !isStructuralFamilyMember(uid, base))) {
      throw new Error("each document family needs a base_doc_uid and any keep_doc_uids must belong to it");
    }
    const originalId = family.original_id;
    if (originalId !== undefined && !/^hmac-sha256:[a-f0-9]{64}$/.test(originalId)) {
      throw new Error("family original identity is invalid");
    }
    normalized.push({ base, keep, kind, originalId });
  }
  if (!normalized.length) return { documents: 0, chunks: 0, vectors: 0, dry_run: dryRun, targets: [] };

  const stale = [];
  const excluded = new Set();
  const verified = new Set();
  let signingKey;
  const originalIdentity = async (family) => {
    if (!family.expectedOriginalId) {
      signingKey ??= await loadSourceOriginalSigningKey(env);
      const colon = family.base.indexOf(":");
      family.expectedOriginalId = await deriveSourceOriginalId(signingKey, {
        source: family.base.slice(0, colon), locator_kind: "source_relative_path",
        locator: family.base.slice(colon + 1),
      });
    }
    return family.expectedOriginalId;
  };
  const indexed = normalized.some(family => family.kind !== "structural") &&
    await sourceFamilyIndexReady(env);
  for (let i = 0; i < normalized.length; i += 25) {
    const group = normalized.slice(i, i + 25);
    const structuralClauses = [];
    const declaredClauses = [];
    const binds = [];
    for (const family of group) {
      if (family.kind !== "declared") {
        const n = binds.push(family.base);
        // D1 rejects long LIKE/GLOB patterns. The indexed range finds all
        // candidates; exact syntax and provenance are checked below.
        structuralClauses.push(
          `(doc_uid = ?${n}` +
          ` OR (doc_uid >= ?${n} || '#part' AND doc_uid < ?${n} || '#paru')` +
          ` OR (doc_uid >= ?${n} || '#mime' AND doc_uid < ?${n} || '#mimf'))`
        );
      }
      if (family.kind !== "structural") {
        const n = binds.push(family.base);
        // Until the durable walk completes, retain the exact legacy scope.
        // Afterwards the declared column handles cross-source exports by seek.
        declaredClauses.push(indexed ? `declared_family_uid = ?${n}` :
          `(json_valid(meta) AND json_type(meta,'$.family_of') = 'text'` +
          ` AND json_extract(meta,'$.family_of') = ?${n})`
        );
      }
    }
    const selects = [];
    if (structuralClauses.length) {
      selects.push(
        `SELECT doc_uid, source, meta, source_original_binding_hash, NULL AS family_of,` +
        ` (SELECT b.original_id FROM source_original_result_bindings b` +
        ` WHERE b.binding_hash=documents.source_original_binding_hash` +
        ` AND b.document_revision_id=documents.document_revision_id` +
        ` AND b.source=documents.source AND b.tenant_id='primary'` +
        ` AND b.locator_kind='source_relative_path'` +
        ` AND b.document_content_hash=documents.content_hash` +
        ` AND b.provenance_receipt_digest=documents.provenance_receipt_digest) AS original_id` +
        ` FROM documents` +
        ` WHERE ${structuralClauses.join(" OR ")}`
      );
    }
    if (declaredClauses.length) {
      selects.push(
        // The legacy JSON scan emitted declared candidates in document rowid
        // order. Sort only the indexed candidate set to preserve receipt bytes.
        (indexed ? `SELECT * FROM (` : "") +
        `SELECT doc_uid, source, meta, source_original_binding_hash,` +
        (indexed ? ` declared_family_uid AS family_of, NULL AS original_id` +
          ` FROM document_family_index JOIN documents USING (doc_uid)` :
          ` json_extract(meta,'$.family_of') AS family_of, NULL AS original_id FROM documents`) +
        ` WHERE ${declaredClauses.join(" OR ")}` +
        (indexed ? ` ORDER BY documents.rowid)` : "")
      );
    }
    const { results } = await env.DB.prepare(
      selects.join(" UNION ALL ")
    ).bind(...binds).all();
    const rows = (results || []).map((row) => {
      let meta;
      try { meta = JSON.parse(row.meta); } catch { /* malformed provenance never authorizes deletion */ }
      return { ...row, uid: String(row.doc_uid), meta };
    });
    const groupMembers = new Set();
    for (const family of group) {
      if (family.originalId && family.originalId !== await originalIdentity(family)) {
        throw new Error("family original identity changed; review the exact target again");
      }
      const members = new Set();
      for (const row of rows) {
        if (family.kind !== "structural" && row.family_of === family.base) {
          members.add(row.uid);
          continue;
        }
        if (family.kind === "declared" || row.family_of !== null ||
            (row.uid !== family.base && !row.uid.startsWith(`${family.base}#part`) &&
              !row.uid.startsWith(`${family.base}#mime`))) continue;
        const expectedOriginal = row.source_original_binding_hash == null
          ? null : await originalIdentity(family);
        if (structuralFamilyMember(row, family.base, expectedOriginal)) members.add(row.uid);
        else excluded.add(row.uid);
      }
      const existing = new Set(rows.map((row) => row.uid));
      const stray = family.keep.filter((uid) => !members.has(uid) &&
        (existing.has(uid) || family.kind === "declared" || !isStructuralFamilyMember(uid, family.base)));
      if (stray.length) {
        // No identity in errors: this crosses an owner-visible HTTP boundary.
        throw new Error("each document family needs a base_doc_uid and any keep_doc_uids must belong to it");
      }
      for (const uid of members) { groupMembers.add(uid); verified.add(uid); }
    }
    const keep = new Set(group.flatMap((family) => family.keep));
    stale.push(...[...groupMembers].filter((uid) => !keep.has(uid)));
  }
  const result = await forget(env, { docUids: [...new Set(stale)], dryRun });
  return { ...result, excluded_documents: [...excluded].filter(uid => !verified.has(uid)).length };
}

async function requireVectorRetryStateTable(env) {
  try {
    await env.DB.prepare("SELECT 1 FROM vector_outbox_retry_state LIMIT 1").first();
  } catch {
    throw new Error(
      "vector retry state schema is unavailable; run `brain migrate <manifest>` before vector operations",
    );
  }
}

/** Privacy-safe retry state for owner alerts and operator receipts. */
export async function vectorRetrySummary(env, now = Date.now()) {
  await requireVectorRetryStateTable(env);
  const row = await env.DB.prepare(
    `SELECT count(*) AS tracked,
            sum(CASE WHEN quarantined_at IS NOT NULL THEN 1 ELSE 0 END) AS quarantined,
            sum(CASE WHEN quarantined_at IS NULL AND next_attempt_at > ? THEN 1 ELSE 0 END) AS delayed,
            min(CASE WHEN quarantined_at IS NULL THEN next_attempt_at END) AS next_attempt_at
       FROM vector_outbox_retry_state s
      WHERE EXISTS (
        SELECT 1 FROM vector_outbox o
         WHERE o.chunk_uid=s.chunk_uid AND o.generation=s.generation
      )`
  ).bind(now).first();
  return {
    tracked: Number(row?.tracked || 0),
    quarantined: Number(row?.quarantined || 0),
    delayed: Number(row?.delayed || 0),
    next_attempt_at: row?.next_attempt_at ?? null,
  };
}

/** Explicit operator preview/confirm for quarantined vector generations. */
export async function retryQuarantinedVectorOps(env, { confirm = false, limit = 100 } = {}) {
  await requireVectorRetryStateTable(env);
  const bounded = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const total = await env.DB.prepare(
    `SELECT count(*) AS n FROM vector_outbox_retry_state s
      WHERE s.quarantined_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM vector_outbox o
          WHERE o.chunk_uid=s.chunk_uid AND o.generation=s.generation)`
  ).first();
  const quarantined = Number(total?.n || 0);
  if (!confirm || quarantined === 0) {
    return { quarantined, selected: Math.min(quarantined, bounded), retried: 0, dry_run: true };
  }
  const { results: rows } = await env.DB.prepare(
    `SELECT s.chunk_uid, s.generation
       FROM vector_outbox_retry_state s
       JOIN vector_outbox o ON o.chunk_uid=s.chunk_uid AND o.generation=s.generation
      WHERE s.quarantined_at IS NOT NULL
      ORDER BY s.quarantined_at, s.chunk_uid LIMIT ?`
  ).bind(bounded).all();
  const statements = [];
  for (const row of rows || []) {
    statements.push(env.DB.prepare(
      "DELETE FROM vector_outbox_retry_state WHERE chunk_uid=? AND generation=? AND quarantined_at IS NOT NULL"
    ).bind(row.chunk_uid, row.generation));
    statements.push(env.DB.prepare(
      "UPDATE vector_outbox SET attempts=0,last_error=NULL WHERE chunk_uid=? AND generation=?"
    ).bind(row.chunk_uid, row.generation));
  }
  if (statements.length) await env.DB.batch(statements);
  return {
    quarantined,
    selected: (rows || []).length,
    retried: (rows || []).length,
    dry_run: false,
    remaining_quarantined: Math.max(0, quarantined - (rows || []).length),
  };
}

/** Prove the one exact live fixed public document without returning its contents. */
export async function fixedPublicSmokeState(env) {
  const expectedContentHash = await publicInstallSmokeContentHash(env);
  const row = await env.DB.prepare(
    `SELECT
       (SELECT count(*) FROM documents
         WHERE source=?1 AND deleted_at IS NULL) live_document_count,
       d.doc_uid,d.source,d.source_id,d.title,d.content_hash,d.meta,
       d.text_source,d.text_reliable,
       (SELECT count(*) FROM chunks c
         WHERE c.doc_uid=?2) chunk_count,
       (SELECT count(*) FROM chunks c
         WHERE c.doc_uid=?2 AND c.chunk_uid=?3 AND c.chunk_ix=0
           AND c.text=?4 AND c.source=?1 AND c.title=?5) exact_chunk_count
       FROM (SELECT 1) seed
       LEFT JOIN documents d ON d.doc_uid=?2 AND d.deleted_at IS NULL`
  ).bind(
    PUBLIC_INSTALL_SMOKE_SOURCE,
    PUBLIC_INSTALL_SMOKE_DOC_UID,
    `${PUBLIC_INSTALL_SMOKE_DOC_UID}#0`,
    PUBLIC_INSTALL_SMOKE_CHUNK,
    PUBLIC_INSTALL_SMOKE_TITLE,
  ).first();
  const documents = Number(row?.live_document_count || 0);
  const identityExact = documents === 1 && row?.doc_uid === PUBLIC_INSTALL_SMOKE_DOC_UID &&
    row?.source === PUBLIC_INSTALL_SMOKE_SOURCE && row?.source_id === PUBLIC_INSTALL_SMOKE_ID &&
    row?.title === PUBLIC_INSTALL_SMOKE_TITLE && Number(row?.chunk_count) === 1 &&
    Number(row?.exact_chunk_count) === 1 && row?.content_hash === expectedContentHash &&
    row?.text_source === "native" && Number(row?.text_reliable) === 1;
  let metadata;
  try { metadata = JSON.parse(String(row?.meta || "{}")); } catch { metadata = null; }
  const metadataKeys = metadata && !Array.isArray(metadata)
    ? Object.keys(metadata).sort()
    : [];
  const metadataExact = metadataKeys.length === 5 &&
    metadataKeys.join("|") ===
      "contains_customer_data|evidence_lineage|proof_kind|provenance_receipt|schema_version" &&
    metadata.proof_kind === PUBLIC_INSTALL_SMOKE_METADATA.proof_kind &&
    metadata.contains_customer_data === PUBLIC_INSTALL_SMOKE_METADATA.contains_customer_data &&
    metadata.schema_version === PUBLIC_INSTALL_SMOKE_METADATA.schema_version &&
    JSON.stringify(metadata.evidence_lineage) ===
      JSON.stringify(PUBLIC_INSTALL_SMOKE_METADATA.evidence_lineage) &&
    JSON.stringify(metadata.provenance_receipt) ===
      JSON.stringify(PUBLIC_INSTALL_SMOKE_METADATA.provenance_receipt);
  return { proven: Boolean(identityExact && metadataExact), documents };
}

export async function fixedPublicSmokeProof(env) {
  return (await fixedPublicSmokeState(env)).proven;
}
