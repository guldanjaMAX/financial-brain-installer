import { storageWait, storageHold } from "../worker/src/lib/storage.js";
/**
 * Common delivery boundary for owner-machine provider connectors.
 *
 * Provider adapters only read and normalize remote data. This runner opens and
 * closes the common source receipt, sends stable documents through the batch
 * ingest route, applies exact tombstones, and commits an opaque provider cursor
 * only after every durable receipt and deletion succeeds.
 */

import { createHash, randomBytes } from "node:crypto";
import { batches, splitOversized } from "../ingest/envelope-batching.mjs";
import { ingestionOutcome } from "../ingest/outcome.mjs";
import { cursorlessSnapshotKind, DROPBOX_COVERAGE_VERSION, parseProviderWithheldReason, providerWithheldReason, sourceReceiptIssueCode } from "../worker/src/lib/source-receipt.js";
import { providerAuthCode } from '../worker/src/lib/provider-signin.js';
import { restampFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";
import { credentialRefusalReason, hasSensitiveTransportIdentity, isMailEnvelope, sanitizeEnvelope, scanEnvelope } from "../worker/src/lib/secret-scan.js";
import { MICROSOFT_ADD_ONLY, MICROSOFT_FILE_SKIP_CODES } from "./microsoft-week1-rules.mjs";
import { removalCause } from "../operations/removal-causes.mjs";

const SAFE_SOURCE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESULT_STATUSES = new Set(["created", "updated", "unchanged", "refused", "failed"]);
const MAX_PROVIDER_DEFERRED_COUNT = 100;
const PROVIDER_DEFERRED_REASON_CODES = new Set(["calendar_event_incomplete"]);
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export class ProviderDeliveryError extends Error {
  constructor(message, { code = "provider_delivery_failed", tally = null } = {}) {
    super(message);
    this.name = "ProviderDeliveryError";
    this.code = code;
    this.tally = tally;
  }
}

export const providerRunId = () => `sync_${randomBytes(16).toString("hex")}`;
export const providerSnapshotRemovalFingerprint = (source, uids) => createHash("sha256")
  .update(JSON.stringify({ version: 1, source, uids: [...new Set(uids)].sort() }))
  .digest("hex");

const providerRemovalReviewRequired = (removalCount, storedCount) =>
  removalCount > 100 || (storedCount > 0 && removalCount / storedCount > 0.10);

function normalizeDeferredCoverage(result) {
  const count = result?.deferred_count;
  const reason = result?.deferred_reason_code;
  if (count === undefined && reason === undefined) return { count: 0, reason: null };
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_PROVIDER_DEFERRED_COUNT ||
      (count === 0 && reason !== null) ||
      (count > 0 && !PROVIDER_DEFERRED_REASON_CODES.has(reason))) {
    throw new ProviderDeliveryError("the provider returned invalid deferred-coverage evidence", {
      code: "invalid_provider_deferred_coverage",
    });
  }
  return { count, reason };
}

export function normalizeProviderResult(source, result) {
  const sourceName = clean(source).toLowerCase();
  if (!SAFE_SOURCE.test(sourceName)) throw new TypeError("provider delivery needs a safe source name");
  if (!result?.outcome || !Array.isArray(result.documents) || !Array.isArray(result.deletions)) {
    throw new TypeError("provider adapter returned no common sync result");
  }
  const documents = result.documents.map((document) => {
    return restampFirstPartySourceProvenance(document, {
      sourceType: sourceName,
      // The common adapter is not entitled to infer how an arbitrary provider
      // obtained its text. Concrete first-party adapters stamp what they know;
      // an omission remains explicit unknown/unavailable at the boundary.
      textSource: document.text_source,
      textReliable: document.text_reliable,
    });
  });
  if (result.status_updates !== undefined && !Array.isArray(result.status_updates)) {
    throw new ProviderDeliveryError("invalid provider status updates", { code: "invalid_provider_identity" });
  }
  const statusUpdates = result.status_updates || [];
  const liveSources = new Set(documents.map(doc => doc.source_id));
  if (statusUpdates.length && (result.provider !== "microsoft" ||
      new Set(statusUpdates.map(doc => doc.source_id)).size !== statusUpdates.length ||
      statusUpdates.some(doc => !liveSources.has(doc.metadata?.retained_source_id) ||
        doc.source_id !== `status:${doc.metadata?.retained_source_id}` ||
        !["active", "cancelled"].includes(doc.metadata?.microsoft_status)))) {
    throw new ProviderDeliveryError("invalid Microsoft status replacement", { code: "invalid_provider_identity" });
  }
  const deletions = result.deletions.map((deletion) => ({ ...deletion, source_type: sourceName }));
  const deferred = normalizeDeferredCoverage(result);
  const skipped = result.skipped_count ?? 0;
  const skipReasons = result.skip_reasons ?? {};
  if (!Number.isSafeInteger(skipped) || skipped < 0 || !skipReasons || typeof skipReasons !== "object" || Array.isArray(skipReasons) ||
      Object.entries(skipReasons).some(([code, count]) => !MICROSOFT_FILE_SKIP_CODES.includes(code) || !Number.isSafeInteger(count) || count <= 0) ||
      Object.values(skipReasons).reduce((sum, count) => sum + count, 0) !== skipped ||
      (skipped > 0 && result.provider !== "microsoft")) {
    throw new ProviderDeliveryError("the provider returned invalid counted-skip evidence", { code: "invalid_provider_deferred_coverage" });
  }
  const documentIds = documents.map((document) => String(document?.source_id || ""));
  const deletionIds = deletions.map((deletion) => String(deletion?.source_id || ""));
  if (documentIds.some((id) => !id.trim()) || new Set(documentIds).size !== documentIds.length) {
    throw new ProviderDeliveryError("the provider result has an empty or duplicate live source identity", {
      code: "invalid_provider_identity",
    });
  }
  if (deletionIds.some((id) => !id.trim())) {
    throw new ProviderDeliveryError("the provider result has an empty tombstone source identity", {
      code: "invalid_provider_tombstone",
    });
  }
  const live = new Set(documentIds);
  if (deletionIds.some((id) => live.has(id))) {
    // Applying a live row and its tombstone in one accepted provider window is
    // order-dependent data loss. The adapter must resolve the ambiguity or the
    // whole window remains retryable with its cursor withheld.
    throw new ProviderDeliveryError("the provider result marks the same source identity live and deleted", {
      code: "provider_identity_conflict",
    });
  }
  // Folder observations have no shared ordering that makes one cause final.
  // Merge before snapshot deduplication can discard conflicting evidence.
  // Missing or disagreeing causes stay unknown; an inferred snapshot absence
  // below cannot replace the merged item-specific evidence.
  const removals = new Map();
  for (const deletion of deletions) {
    const id = String(deletion.source_id || "");
    const cause = removalCause(deletion.removal_cause);
    const prior = removals.get(id);
    if (!prior) removals.set(id, { ...deletion, removal_cause: cause });
    else if (prior.removal_cause !== cause) prior.removal_cause = "unknown";
  }
  return {
    ...result,
    documents,
    deletions: [...removals.values()],
    deferred_count: deferred.count,
    deferred_reason_code: deferred.reason,
    skipped_count: skipped,
    skip_reasons: { ...skipReasons },
    status_updates: statusUpdates.map(doc => restampFirstPartySourceProvenance(doc, {
      sourceType: sourceName, textSource: doc.text_source, textReliable: doc.text_reliable,
    })),
  };
}

function receiptBody(value) {
  if (value?.body && typeof value.body === "object") return value.body;
  if (typeof value?.raw === "string") {
    try { return JSON.parse(value.raw); } catch { return null; }
  }
  return value && typeof value === "object" && Array.isArray(value.results) ? value : null;
}

function receiptOkay(value) {
  if (value?.res && value.res.ok !== true) return false;
  return true;
}

function validateResults(body, group) {
  if (!body || !Array.isArray(body.results)) {
    throw new ProviderDeliveryError("the ingest response has no per-document results", { code: "invalid_ingest_receipt" });
  }
  const expected = new Set(group.map((document) => String(document.source_id || "")));
  if (expected.has("") || expected.size !== group.length) {
    throw new ProviderDeliveryError("the provider batch has an empty or duplicate source identity", { code: "invalid_provider_identity" });
  }
  const received = new Set();
  for (const item of body.results) {
    const id = String(item?.source_id || "");
    if (!expected.has(id) || received.has(id) || !RESULT_STATUSES.has(String(item?.status || ""))) {
      throw new ProviderDeliveryError("the ingest response did not exactly acknowledge the provider batch", {
        code: "invalid_ingest_receipt",
      });
    }
    received.add(id);
  }
  if (received.size !== expected.size) {
    throw new ProviderDeliveryError("the ingest response omitted one or more provider documents", {
      code: "invalid_ingest_receipt",
    });
  }
  return body.results;
}

export async function deliverProviderDocuments(documents, {
  sendBatch,
  base,
  adminKey,
  assertOwned = null,
  deadlineAt = Infinity,
  nowMs = Date.now,
} = {}) {
  if (typeof sendBatch !== "function") throw new TypeError("provider delivery needs sendBatch");
  const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0, withheld: 0, refusal_reasons: {}, sent: 0 };
  function accountForRefusal(labels) {
    tally.refused++;
    const reason = credentialRefusalReason(labels);
    if (reason) {
      tally.withheld++;
      tally.refusal_reasons[reason] = (tally.refusal_reasons[reason] || 0) + 1;
    }
  }
  // Decide on the complete original, before a later part can be refused
  // after an earlier part was already sent. Count a local hold exactly once.
  const expanded = documents.flatMap(document => {
    if (!isMailEnvelope(document)) return splitOversized(document);
    if (hasSensitiveTransportIdentity(document)) {
      throw new ProviderDeliveryError("unsafe mail identity", { code: "invalid_provider_identity" });
    }
    const safe = sanitizeEnvelope(document);
    const verdict = scanEnvelope(safe);
    if (!verdict.shouldRefuse) return splitOversized(safe);
    accountForRefusal(verdict.labels);
    return [];
  });
  tally.sent = expanded.length;
  for (const group of batches(expanded.map((envelope) => ({ envelope })))) {
    assertOwned?.();
    const sent = await sendBatch({ base, adminKey, docs: group.map((item) => item.envelope),
      ...(Number.isFinite(deadlineAt) ? { deadlineAt, now: nowMs } : {}),
      ...(assertOwned ? { assertOwned } : {}) });
    const body = receiptBody(sent);
    if (!receiptOkay(sent) || !body) {
      throw new ProviderDeliveryError(`the ingest batch was not accepted${sent?.res?.status ? ` (HTTP ${sent.res.status})` : ""}`, {
        code: "ingest_batch_failed", tally,
      });
    }
    for (const item of validateResults(body, group.map((entry) => entry.envelope))) {
      if (item.status === "refused") accountForRefusal(item.labels);
      else tally[item.status]++;
    }
  }
  return tally;
}

export async function applyProviderDeletions(source, deletions, {
  removeDocuments,
  base,
  adminKey,
  assertOwned = null,
} = {}) {
  if (!deletions.length) return { applied: 0, pending: 0 };
  if (typeof removeDocuments !== "function") throw new TypeError("provider deletion needs removeDocuments");
  const uids = [...new Set(deletions.map((item) => `${source}:${String(item.source_id || "")}`))];
  if (uids.some((uid) => uid === `${source}:`)) {
    throw new ProviderDeliveryError("a provider tombstone has no source identity", { code: "invalid_provider_tombstone" });
  }
  assertOwned?.();
  const result = await removeDocuments({
    uids, base, adminKey,
    state: { done: {}, removed: {} },
    dryRun: false,
    label: `${source} deletion`,
    assertOwned,
  });
  const applied = Math.max(0, Math.trunc(Number(result?.applied || 0)));
  const pending = Math.max(0, Math.trunc(Number(result?.pending || 0)));
  return { applied, pending };
}

function resultDetail(result, tally, removal, cursorAdvanced) {
  const prefix = result.outcome.kind === "completed"
    ? "provider sync completed"
    : `provider sync ${result.outcome.kind}: ${clean(result.outcome.reason || result.warnings?.[0] || "explicit provider limitation")}`;
  return [
    ...(result.progress_detail ? [result.progress_detail] : []),
    prefix,
    ...(result.photos_off ? [`photos_off=${result.photos_off}`] : []),
    `${tally.created} created`, `${tally.updated} updated`, `${tally.unchanged} unchanged`,
    `${tally.withheld} item(s) withheld by design`, `${tally.refused - tally.withheld} unresolved refusals`,
    `${tally.failed} failed`, `${removal.applied} removed`,
    `${removal.pending} removal pending`, cursorAdvanced ? "cursor advanced" : "cursor withheld",
  ].join("; ").slice(0, 500);
}

/**
 * Run one provider window. A completed walk may close ready and advance its
 * cursor while still declining all-time history coverage when the provider
 * lacks authoritative deletion or snapshot semantics. Delivery failures close
 * the source as error and throw so a scheduler cannot record success.
 */
export async function runProviderConnector({
  provider,
  source = provider,
  kind = provider,
  configurationFingerprint = null,
  sync,
  resolveAccess,
  loadState = () => ({}),
  saveState = () => {},
  sendBatch,
  removeDocuments,
  listStoredFamilies,
  postReceipt,
  base,
  adminKey,
  lane = "manual",
  now = () => new Date(),
  runId = providerRunId(),
  reset = false,
  reviewRemovals = null,
  assertOwned = null,
  checkpointPath = null,
  deadlineAt = Infinity,
  nowMs = Date.now,
  deadlineReserveMs = 5_000,
  expectedFiles = null,
  dropboxScope = null,
  prepareSync = null,
  acknowledgePhoto = null,
} = {}) {
  const sourceName = clean(source).toLowerCase();
  if (!SAFE_SOURCE.test(sourceName)) throw new TypeError("provider runner needs a safe source name");
  if (typeof sync !== "function" || typeof resolveAccess !== "function" || typeof postReceipt !== "function") {
    throw new TypeError("provider runner is missing sync, resolveAccess, or postReceipt");
  }
  if (assertOwned !== null && typeof assertOwned !== "function") {
    throw new TypeError("provider runner assertOwned must be a function");
  }
  const startedAt = now().toISOString();
  let opened = false;
  let terminalEvidence = null;
  let streamedTally = null;
  let streamedPhotos = 0;
  const countStreamed = tally => {
    if (!streamedTally) streamedTally = tally;
    else {
      for (const key of ["created", "updated", "unchanged", "refused", "failed", "withheld", "sent"]) streamedTally[key] += tally[key];
      for (const [key, value] of Object.entries(tally.refusal_reasons)) streamedTally.refusal_reasons[key] = (streamedTally.refusal_reasons[key] || 0) + value;
    }
  };
  let closeCheckpoint = null;
  assertOwned?.();
  const openingReceipt = await postReceipt(base, adminKey, {
    source: sourceName, kind, status: "indexing", run_id: runId,
    lane, started_at: startedAt, detail: `${provider} sync started`,
  });
  opened = true;

  try {
    // An older Worker accepted the same generic receipts while ignoring
    // Dropbox omissions in answer scoring. Prove the matching data-plane
    // contract before provider credentials, reads, batches or cursor custody.
    if (provider === "dropbox" && checkpointPath && openingReceipt?.dropbox_coverage_version !== DROPBOX_COVERAGE_VERSION) {
      throw new ProviderDeliveryError("Finish the software update before loading Dropbox so unread files stay visible in answers. Your saved records remain available.", {
        code: "provider_coverage_contract_required",
      });
    }
    const stored = await loadState();
    assertOwned?.();
    let access = null;
    if (provider === "dropbox" && prepareSync) {
      access = await resolveAccess();
      const prepared = await prepareSync({ access });
      assertOwned?.();
      if (!/^[a-f0-9]{64}$/.test(prepared?.configurationFingerprint || "") ||
          !["home", "root", "namespace_id"].includes(prepared?.dropboxScope?.path_root)) {
        throw new ProviderDeliveryError("Dropbox root discovery returned no exact source binding", { code: "invalid_dropbox_selection" });
      }
      configurationFingerprint = prepared.configurationFingerprint;
      dropboxScope = prepared.dropboxScope;
    }
    const cursor = reset || (configurationFingerprint && stored?.configuration_fingerprint !== configurationFingerprint)
      ? null
      : stored?.cursor ?? null;
    const percent = openingReceipt?.storage_percent;
    if (!cursor && storageWait(percent,"first")) {
      // Several providers never issue a cursor, even after a successful load.
      const families = await listStoredFamilies?.({ base, adminKey, source: sourceName });
      assertOwned?.();
      if (!(families instanceof Set) || !families.size) throw storageHold(percent);
    }
    access ||= await resolveAccess();
    let normalized = normalizeProviderResult(sourceName, await sync({
      accessToken: access.accessToken,
      connection: access.connection,
      cursor,
      ...(provider === "microsoft" ? {storagePercent:percent,onPhoto:async (photo, requestIds) => {
        const document = restampFirstPartySourceProvenance(photo,{sourceType:sourceName,textSource:"ocr",textReliable:false});
        const tally = await deliverProviderDocuments([document],{sendBatch,base,adminKey,assertOwned,deadlineAt,nowMs});
        countStreamed(tally);
        streamedPhotos++;
        if (tally.failed || tally.refused !== tally.withheld) throw new ProviderDeliveryError("The photo needs another delivery attempt.",{code:"provider_delivery_incomplete",tally});
        if (!tally.refused) await acknowledgePhoto?.(requestIds);
      }} : {}),
      ...(provider === "dropbox" && checkpointPath ? {
        checkpointPath, deadlineAt, nowMs, deadlineReserveMs, expectedFiles, assertOwned,
        resumeCheckpoint: reset || (configurationFingerprint && stored?.configuration_fingerprint !== configurationFingerprint)
          ? null : stored?.dropbox_checkpoint ?? null,
        resetCheckpoint: reset || Boolean(configurationFingerprint && stored?.configuration_fingerprint !== configurationFingerprint),
        onCheckpoint: async checkpoint => {
          assertOwned?.();
          await saveState({ ...stored, cursor, configuration_fingerprint: configurationFingerprint,
            dropbox_checkpoint: checkpoint });
        },
        onBatch: async documents => {
          const batch = normalizeProviderResult(sourceName, {
            provider: "dropbox", documents, deletions: [], outcome: ingestionOutcome("partial"),
          });
          const gapDocuments = batch.documents.filter(doc => doc.metadata?.dropbox_coverage_gap);
          if (gapDocuments.length) {
            const gapTally = await deliverProviderDocuments(gapDocuments, { sendBatch, base, adminKey, assertOwned, deadlineAt, nowMs });
            if (gapTally.failed || gapTally.refused) throw new ProviderDeliveryError(
              "Dropbox coverage records were not accepted; their files remain pending.", { code: "provider_delivery_incomplete", tally: gapTally });
          }
          const tally = await deliverProviderDocuments(batch.documents.filter(doc => !doc.metadata?.dropbox_coverage_gap), {
            sendBatch, base, adminKey, assertOwned, deadlineAt, nowMs });
          assertOwned?.();
          if (tally.failed || tally.refused !== tally.withheld) throw new ProviderDeliveryError(
            "Dropbox batch delivery is incomplete; its checkpoint was kept.", { code: "provider_delivery_incomplete", tally });
          countStreamed(tally);
        },
      } : {}),
    }));
    closeCheckpoint = normalized.close_checkpoint || null;
    const emptyPageSet = normalized.documents.length === 0 && normalized.deletions.length === 0 &&
      normalized.status_updates.length === 0;
    const coverageGapCount = normalized.dropbox_streamed ? normalized.coverage_gap_count : 0;
    const coverageGapReasons = normalized.dropbox_streamed
      ? Object.fromEntries(Object.entries(normalized.coverage_gap_reasons || {}).map(([code,count]) => [`dropbox_file_${code}`,count])) : {};
    if (normalized.dropbox_streamed && (normalized.provider !== "dropbox" ||
        !Number.isSafeInteger(coverageGapCount) || coverageGapCount < 0 ||
        (coverageGapCount === 0 ? Object.keys(coverageGapReasons).length !== 0
          : !parseProviderWithheldReason(providerWithheldReason(coverageGapReasons), "dropbox", coverageGapCount)))) {
      throw new ProviderDeliveryError("Dropbox missing-file counts need exact recognized causes", { code: "invalid_provider_deferred_coverage" });
    }
    const adapterWalkComplete = normalized.walk_complete === true ||
      (normalized.walk_complete === undefined && normalized.outcome.kind === "completed");
    // A proven calendar deferral does not require the optional file workload
    // to be available. The source-wide check flag still stays false for 404.
    const scopedCalendarCheck = normalized.provider === "microsoft" && normalized.calendar_check_complete === true;
    const countedFileWarnings = normalized.provider === "microsoft" && normalized.warnings?.every(warning =>
      typeof warning === "string" && /^(MICROSOFT_FILE_SKIPPED|MICROSOFT_DRIVE_UNAVAILABLE):/.test(warning));
    if (normalized.deferred_count > 0 &&
        (normalized.outcome.kind !== "completed" || !adapterWalkComplete ||
         normalized.cursor_can_advance !== true || normalized.proposed_cursor == null ||
         (normalized.provider_check_complete !== true && !scopedCalendarCheck) || !Array.isArray(normalized.warnings) ||
         (normalized.warnings.length !== 0 && !(scopedCalendarCheck && countedFileWarnings)))) {
      throw new ProviderDeliveryError("deferred coverage requires a complete provider check and a proposed cursor", {
        code: "invalid_provider_deferred_coverage",
      });
    }
    // A provider page walk may take minutes. Recheck before any result from the
    // old owner can reach D1, a deletion request, or the local cursor store.
    assertOwned?.();
    let storedFamiliesBefore = null;
    const cancelledSources = new Set(normalized.provider === "microsoft" && MICROSOFT_ADD_ONLY
      ? normalized.documents.filter(doc => doc.metadata?.workload === "outlook_calendar" && doc.metadata?.status === "cancelled")
        .map(doc => doc.source_id) : []);
    if (normalized.status_updates.length || cancelledSources.size) {
      if (typeof listStoredFamilies !== "function") {
        throw new ProviderDeliveryError("retained-status reconciliation needs authenticated family inventory", {
          code: "provider_snapshot_reconciliation_unavailable",
        });
      }
      storedFamiliesBefore = await listStoredFamilies({ base, adminKey, source: sourceName });
      const currentIds = new Set(normalized.documents.map(doc => doc.source_id));
      const replacements = normalized.status_updates.filter(doc =>
        currentIds.has(doc.source_id) || storedFamiliesBefore.has(`${sourceName}:${doc.source_id}`));
      // A cancellation may create first-seen evidence, but may never overwrite
      // retained text. Use stored families, not the resettable provider cursor.
      // Its separate status document still reaches normal delivery.
      normalized = { ...normalized, documents: [...new Map([...normalized.documents, ...replacements]
        .map(doc => [doc.source_id, doc])).values()].filter(doc =>
          !cancelledSources.has(doc.source_id) || !storedFamiliesBefore.has(`${sourceName}:${doc.source_id}`)) };
    }
    let snapshotNeedsRemovalReview = false;
    let requiredRemovalApproval = null;
    let removalReviewNotice = "";
    if (normalized.authoritative_snapshot === true) {
      if (typeof listStoredFamilies !== "function") {
        throw new ProviderDeliveryError("an authoritative provider snapshot needs stored-family reconciliation", {
          code: "provider_snapshot_reconciliation_unavailable",
        });
      }
      const storedFamilies = await listStoredFamilies({ base, adminKey, source: sourceName });
      storedFamiliesBefore = storedFamilies;
      const seen = normalized.dropbox_streamed && typeof normalized.snapshot_has_source_id === "function"
        ? { has: uid => normalized.snapshot_has_source_id(uid.slice(sourceName.length + 1)) }
        : new Set((normalized.snapshot_source_ids || normalized.documents.map((item) => item.source_id))
          .map((id) => `${sourceName}:${String(id || "")}`));
      if (seen.has(`${sourceName}:`)) {
        throw new ProviderDeliveryError("the provider snapshot contains an empty source identity", {
          code: "invalid_provider_identity",
        });
      }
      const stale = [...storedFamilies].filter((uid) => !seen.has(uid)).map((uid) => ({
        source_type: sourceName,
        source_id: uid.slice(sourceName.length + 1),
      }));
      snapshotNeedsRemovalReview = stale.length > 0;
      // Snapshot absence is weaker evidence than an item-specific tombstone.
      // Keep both the first cause and its order while deduplicating in O(n).
      const snapshotRemovals = new Map(normalized.deletions.map(item => [item.source_id, item]));
      for (const item of stale) {
        if (!snapshotRemovals.has(item.source_id)) snapshotRemovals.set(item.source_id, item);
      }
      normalized = {
        ...normalized,
        deletions: [...snapshotRemovals.values()],
        snapshot_reconciled: true,
      };
    }
    if (normalized.provider === "dropbox" &&
        (normalized.deletions.length || normalized.replacement_source_ids?.length || normalized.dropbox_has_removals)) {
      const replacements = normalized.replacement_source_ids || [];
      const inventory = normalized.snapshot_source_ids || [];
      if (!Array.isArray(replacements) || !Array.isArray(inventory)) {
        throw new ProviderDeliveryError("invalid Dropbox removal inventory", { code: "invalid_provider_tombstone" });
      }
      const knownLive = normalized.dropbox_streamed && typeof normalized.snapshot_has_source_id === "function"
        ? { has: normalized.snapshot_has_source_id } : new Set(inventory);
      const paths = [...normalized.deletions.map(item => item.source_id), ...replacements];
      if (
          paths.some(id => typeof id !== "string" || !id.startsWith("path:/")) ||
          replacements.some(id => !knownLive.has(id))) {
        throw new ProviderDeliveryError("invalid Dropbox removal inventory", { code: "invalid_provider_tombstone" });
      }
      if (typeof listStoredFamilies !== "function") {
        throw new ProviderDeliveryError("Dropbox removals need authenticated stored-family inventory", {
          code: "provider_deletion_inventory_unavailable",
        });
      }
      storedFamiliesBefore ||= await listStoredFamilies({ base, adminKey, source: sourceName });
      const removed = normalized.dropbox_streamed && typeof normalized.removal_has_source_id === "function"
        ? { has: uid => normalized.removal_has_source_id(uid.slice(sourceName.length + 1)) }
        : new Set(paths.map(id => `${sourceName}:${id}`));
      const live = { has: uid => knownLive.has(uid.slice(sourceName.length + 1)) };
      // DeletedMetadata names a path, which may be a folder. Expand against
      // stored identities with slash boundaries, never string-prefix guessing.
      // Walk ancestors once per family instead of paths x families at scale.
      const expanded = [];
      for (const uid of storedFamiliesBefore) {
        if (live.has(uid)) continue;
        let candidate = uid;
        while (candidate.startsWith(`${sourceName}:path:/`)) {
          if (removed.has(candidate)) {
            expanded.push({ source_type: sourceName, source_id: uid.slice(sourceName.length + 1) });
            break;
          }
          candidate = candidate.slice(0, candidate.lastIndexOf("/"));
        }
      }
      normalized = { ...normalized, deletions: [...new Map([...normalized.deletions, ...expanded]
        .map(item => [item.source_id, item])).values()] };
    }
    if (normalized.deletions.length) {
      if (typeof listStoredFamilies !== "function") {
        throw new ProviderDeliveryError("provider tombstones need authenticated stored-family inventory before deletion", {
          code: "provider_deletion_inventory_unavailable",
        });
      }
      storedFamiliesBefore ||= await listStoredFamilies({ base, adminKey, source: sourceName });
      const planned = normalized.deletions.filter((item) =>
        storedFamiliesBefore.has(`${sourceName}:${String(item.source_id || "")}`));
      const plannedUids = planned.map((item) => `${sourceName}:${item.source_id}`);
      const aggregateReviewRequired = snapshotNeedsRemovalReview ||
        providerRemovalReviewRequired(planned.length, storedFamiliesBefore.size);
      let scopedReview = null;
      for (const scope of normalized.removal_review_scopes || []) {
        const priorIds = new Set((scope?.prior_source_ids || []).map((id) => String(id || "")).filter(Boolean));
        const deletionIds = new Set((scope?.deletion_source_ids || []).map((id) => String(id || "")).filter(Boolean));
        const scopedPlannedUids = planned
          .map((item) => String(item.source_id || ""))
          .filter((id) => deletionIds.has(id) && priorIds.has(id))
          .map((id) => `${sourceName}:${id}`);
        if (providerRemovalReviewRequired(scopedPlannedUids.length, priorIds.size)) {
          scopedReview = {
            label: clean(scope?.label || "provider workload"),
            plannedUids: scopedPlannedUids,
            storedCount: priorIds.size,
          };
          break;
        }
      }
      const reviewUids = aggregateReviewRequired ? plannedUids : scopedReview?.plannedUids || [];
      const fingerprint = providerSnapshotRemovalFingerprint(sourceName, reviewUids);
      if (aggregateReviewRequired || scopedReview) requiredRemovalApproval = fingerprint;
      removalReviewNotice = scopedReview
        ? `Provider workload cleanup would remove ${scopedReview.plannedUids.length} from ${scopedReview.storedCount} stored families.`
        : `Provider cleanup would remove ${planned.length} from ${storedFamiliesBefore.size} stored families.`;
      normalized = { ...normalized, deletions: planned };
    }
    const finalTally = await deliverProviderDocuments(normalized.documents, {
      sendBatch, base, adminKey, assertOwned,
    });
    if (streamedTally && finalTally.sent) countStreamed(finalTally);
    const deliveryTally = streamedTally || finalTally;
    terminalEvidence = {
      files_seen: normalized.dropbox_streamed ? deliveryTally.sent : streamedPhotos + normalized.documents.length + normalized.deletions.length,
      docs_added: deliveryTally.created, docs_updated: deliveryTally.updated, docs_unchanged: deliveryTally.unchanged,
      docs_refused: deliveryTally.refused, docs_failed: deliveryTally.failed,
      refusal_reason: providerWithheldReason(deliveryTally.refusal_reasons),
      walk_complete: normalized.walk_complete === true ||
        (normalized.walk_complete === undefined && normalized.outcome.kind === "completed"),
      complete_sweep: false, outcome_kind: normalized.outcome.kind,
      deletion_authority: normalized.deletion_authority,
    };
    assertOwned?.();
    if (deliveryTally.failed || deliveryTally.refused !== deliveryTally.withheld) {
      throw new ProviderDeliveryError("Provider document delivery is incomplete; the cursor was kept.", {
        code: "provider_delivery_incomplete", tally: deliveryTally,
      });
    }
    if (normalized.deletions.length) {
      if (typeof reviewRemovals !== "function") {
        throw new ProviderDeliveryError("Source removals need a saved exact plan and a separate apply command.", {
          code: "provider_removal_review_required", tally: deliveryTally,
        });
      }
      await reviewRemovals({
        uids: normalized.deletions.map((item) => `${sourceName}:${item.source_id}`),
        targetCauses: Object.fromEntries(normalized.deletions.map(item =>
          [`${sourceName}:${item.source_id}`, item.removal_cause])),
        storedFamilies: storedFamiliesBefore,
        requiredApproval: requiredRemovalApproval,
        notice: removalReviewNotice,
      });
      // A review returning normally proved zero actual stored removals. Never
      // re-expand tombstones after that proof; only exact apply may delete.
      normalized = { ...normalized, deletions: [] };
    }
    // All nonempty removals leave through the separate exact-plan command.
    const removal = { applied: 0, pending: 0 };
    const deletionReadbackVerified = normalized.deletions.length === 0;
    const deliveryComplete = deliveryTally.failed === 0 && deliveryTally.refused === deliveryTally.withheld;
    const sourceComplete = normalized.outcome.kind === "completed";
    const sourceWalkComplete = normalized.walk_complete === true ||
      (normalized.walk_complete === undefined && sourceComplete);
    // The common runner, not an individual adapter, owns cursor and health
    // truth. An inconsistent adapter must not turn an explicit partial result
    // into a skipped provider window or a healthy source receipt.
    const cursorAdvanced = deliveryComplete && sourceComplete && sourceWalkComplete &&
      normalized.cursor_can_advance && normalized.proposed_cursor != null;
    // An empty, fully traversed snapshot can prove a check without any
    // authority over removals. Keep the partial outcome and absence of cursor.
    const emptySnapshot = emptyPageSet && cursorlessSnapshotKind(kind) && normalized.provider === kind && provider === kind &&
      normalized.walk_complete === true && normalized.outcome.kind === "partial" &&
      normalized.deletion_authority === "unavailable" && normalized.proposed_cursor === null &&
      normalized.provider_check_complete !== false && !normalized.coverage_incomplete &&
      !normalized.documents.length && !normalized.deletions.length && !normalized.deferred_count &&
      !normalized.skipped_count && deliveryComplete && !deliveryTally.sent;
    const providerCheckComplete = emptySnapshot || sourceWalkComplete && cursorAdvanced &&
      (normalized.provider_check_complete === true ||
        (deliveryTally.withheld > 0 && normalized.provider_check_complete !== false));
    const completedAt = now().toISOString();
    if (cursorAdvanced) {
      assertOwned?.();
      await saveState({
        cursor: normalized.proposed_cursor,
        configuration_fingerprint: configurationFingerprint,
        completed_at: completedAt,
      });
    }
    let tally = normalized.deferred_count > 0 ? {
      ...deliveryTally,
      deferred: normalized.deferred_count,
      refused: deliveryTally.refused + normalized.deferred_count,
      withheld: deliveryTally.withheld + normalized.deferred_count,
      refusal_reasons: {
        ...deliveryTally.refusal_reasons,
        [normalized.deferred_reason_code]: normalized.deferred_count,
      },
    } : deliveryTally;
    if (normalized.skipped_count > 0) {
      tally = { ...tally, skipped: normalized.skipped_count,
        refused: tally.refused + normalized.skipped_count,
        withheld: tally.withheld + normalized.skipped_count,
        refusal_reasons: { ...tally.refusal_reasons, ...Object.fromEntries(Object.entries(normalized.skip_reasons)
          .map(([code, count]) => [`microsoft_file_${code}`, count])) } };
    }
    // A coverage record is accepted metadata, never accepted source text.
    // Use the existing measured-refusal boundary so source coverage and answer
    // scoring retain missing evidence even when the folder check is current.
    const receiptRefused = tally.refused + coverageGapCount;
    const receiptRefusalReason = providerWithheldReason({ ...tally.refusal_reasons, ...coverageGapReasons });
    const filesSeen = (normalized.dropbox_streamed ? deliveryTally.sent : streamedPhotos + normalized.documents.length + normalized.deletions.length) + (tally.deferred || 0) + (tally.skipped || 0);
    const detail = resultDetail(normalized, tally, removal, cursorAdvanced);
    const checkpointPending = provider === "dropbox" && !sourceWalkComplete && normalized.budget_continuation != null &&
      openingReceipt?.dropbox_checkpoint_pending === true;
    terminalEvidence = {
      files_seen: filesSeen + coverageGapCount,
      docs_added: tally.created,
      docs_updated: tally.updated,
      docs_unchanged: tally.unchanged,
      docs_refused: receiptRefused,
      refusal_reason: receiptRefusalReason,
      docs_failed: tally.failed,
      walk_complete: sourceWalkComplete,
      complete_sweep: false,
      outcome_kind: normalized.outcome.kind,
      deletion_authority: normalized.deletion_authority,
    };
    if (!deliveryComplete) {
      throw new ProviderDeliveryError(detail, { code: "provider_delivery_incomplete", tally });
    }
    assertOwned?.();
    await postReceipt(base, adminKey, {
      source: sourceName, kind, status: sourceWalkComplete || checkpointPending ? "ready" : "error", run_id: runId, lane,
      started_at: startedAt, completed_at: completedAt,
      files_seen: filesSeen + coverageGapCount,
      docs_added: tally.created, docs_updated: tally.updated, docs_unchanged: tally.unchanged,
      docs_refused: receiptRefused, docs_failed: tally.failed,
      refusal_reason: receiptRefusalReason,
      walk_complete: sourceWalkComplete,
      ...(provider === "dropbox" && providerCheckComplete && dropboxScope && /^[a-f0-9]{64}$/.test(configurationFingerprint || "") ? {
        dropbox_configuration: { version: 1, scope_fingerprint: configurationFingerprint,
          path_root: dropboxScope.path_root,
          cursor_fingerprint: createHash("sha256").update(JSON.stringify(normalized.proposed_cursor)).digest("hex") },
      } : {}),
      // Publish boundary proof only after the selected cursor has been saved.
      // Incomplete walks and an explicit adapter refusal of proof stay unverified.
      provider_check_complete: providerCheckComplete,
      complete_sweep: tally.refused === 0 && sourceWalkComplete && sourceComplete && normalized.authoritative_snapshot === true && !normalized.coverage_incomplete,
      outcome_kind: normalized.coverage_incomplete && sourceComplete ? "partial" : normalized.outcome.kind,
      deletion_authority: normalized.deletion_authority,
      ...(checkpointPending ? { checkpoint_pending: true } : sourceWalkComplete ? { detail } : { issue_code: "INGEST_FAILED" }),
    });
    assertOwned?.();
    const { snapshot_has_source_id: _hasSource, close_checkpoint: _closeCheckpoint,
      removal_has_source_id: _hasRemoval, ...publicResult } = normalized;
    return {
      ...publicResult,
      ...(normalized.budget_continuation && tally.withheld > 0 ? { budget_continuation: {} } : {}),
      // A finished provider walk may have incomplete indexed coverage. Keep
      // that partial outcome separate from successful operational refresh.
      outcome: (tally.withheld > 0 || normalized.coverage_incomplete) && sourceComplete
        ? ingestionOutcome("partial", { reason: tally.withheld > 0
          ? `${tally.withheld} item(s) withheld by design` : "Some configured files were not checked; see the named file coverage warning." })
        : normalized.outcome,
      refresh_succeeded: deliveryComplete && sourceComplete && sourceWalkComplete && cursorAdvanced &&
        (tally.withheld === 0 || providerCheckComplete),
      tally,
      removed: removal.applied,
      removal_pending: removal.pending,
      deletion_readback_verified: deletionReadbackVerified,
      cursor_advanced: cursorAdvanced,
    };
  } catch (error) {
    let finalError = error;
    if (opened && error?.code !== "source_ingest_lock_lost") {
      try {
        assertOwned?.();
        await postReceipt(base, adminKey, {
          source: sourceName, kind, status: "error", run_id: runId, lane,
          started_at: startedAt, completed_at: now().toISOString(),
          issue_code: sourceReceiptIssueCode(error),
          ...(providerAuthCode(error, kind) ? { provider_auth_code: providerAuthCode(error, kind) } : {}),
          ...(terminalEvidence || {}),
          ...(error.llm_cap_exceeded ? {detail:error.message,walk_complete:false,docs_added:streamedTally?.created || 0,docs_updated:streamedTally?.updated || 0} : {}),
        });
        assertOwned?.();
      } catch (receiptError) {
        // Once the source lease belongs to a successor, the old run must not
        // overwrite its source status with an error receipt.
        if (receiptError?.code === "source_ingest_lock_lost") finalError = receiptError;
      }
    }
    throw finalError;
  } finally { closeCheckpoint?.(); }
}

export function providerPartialOutcome(reason) {
  return ingestionOutcome("partial", { reason });
}
