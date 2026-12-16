import { createInventoryAccumulator, projectSourceFreshness, recoveryPlanSummary } from "../worker/src/lib/source-inventory-merge.js";

export const SOURCE_INVENTORY_HELP_URL = "https://financialbrain.ai/help/SOURCE_INVENTORY_UNAVAILABLE";

// A full listing can take over a second per page even with no retries.
// Post-write verification and daily freshness retain their ten-minute bound.
export const inventoryTimeLimitMs = readOnlyListing => (readOnlyListing === true ? 30 : 10) * 60_000;

const failure = (code) => { throw Object.assign(new Error(code), { code }); };

const WORKER_STAGES = ["snapshot", "scan", "receipts", "response", "compatibility"];
const WORKER_CLASSES = ["changed", "query", "guard", "temporary", "storage"];
const DIAGNOSTIC_STAGES = [...WORKER_STAGES, "request", "body"];
const DIAGNOSTIC_CLASSES = [...WORKER_CLASSES, "contract", "transport", "tls", "access", "http"];
const INVENTORY_CODES = new Set([
  "NETWORK_UNREACHABLE", "owner_credential_missing", "inventory_snapshot_changed",
  "inventory_contract_invalid", "inventory_privacy_invalid", "inventory_total_limit",
  "inventory_time_limit", "inventory_document_limit", "inventory_page_limit", "inventory_cursor_stalled",
]);

function workerFailure(response) {
  if (![409, 503].includes(response?.status)) return [];
  const parts = response.headers?.get("X-Brain-Inventory-Failure")?.split(":");
  return parts?.length === 2 && WORKER_STAGES.includes(parts[0]) && WORKER_CLASSES.includes(parts[1]) ? parts : [];
}

/** Only closed evidence survives into command output and daily receipts. */
export function sourceInventoryDiagnostic(error) {
  const detail = error?.inventoryDiagnostic;
  if (!detail || !DIAGNOSTIC_STAGES.includes(detail.stage) || !DIAGNOSTIC_CLASSES.includes(detail.failure_class) ||
      !["freshness", "bounded"].includes(detail.mode) ||
      !Number.isSafeInteger(detail.pages_read) || detail.pages_read < 0 || detail.pages_read > 1000 ||
      !(detail.http_status === null || (Number.isInteger(detail.http_status) && detail.http_status >= 100 && detail.http_status <= 599)) ||
      typeof detail.retry_exhausted !== "boolean") return null;
  const { stage, failure_class, http_status, mode, pages_read, retry_exhausted } = detail;
  return { stage, failure_class, http_status, mode, pages_read, retry_exhausted };
}

export function sourceInventoryAction(detail) {
  switch (detail?.failure_class) {
    case "access": return "Run Brain setup to repair this computer's saved owner access.";
    case "tls": return "The TLS certificate was rejected. On a corporate network, ask IT for the root certificate or try a different network.";
    case "changed": return "Run the source status check again after the current refresh finishes.";
    case "query":
    case "contract":
    case "guard":
    case "storage": return "If this still happens after updating your Brain, share the source status reason with support.";
    default: return "Wait a moment and run the source status check again.";
  }
}

export function inventoryPageFailure(error, context) {
  const { response, pagesRead, mode, exhausted = false, stage = "request" } = context;
  const status = response?.status ?? null;
  const [workerStage, workerClass] = workerFailure(response);
  const changed = status === 409 || error?.code === "inventory_snapshot_changed";
  const temporary = exhausted && status !== null && !response.ok;
  const failureClass = workerClass || (changed ? "changed" : error?.code === "owner_credential_missing" || [401, 403].includes(status)
    ? "access" : error?.code === "NETWORK_UNREACHABLE" ? (error.transport === "tls" ? "tls" : "transport") : temporary ? "temporary"
    : status !== null && !response.ok ? "http" : /limit|stalled/.test(error?.code || "") ? "guard" : "contract");
  const diagnostic = {
    stage: workerStage || (changed ? "snapshot" : stage),
    failure_class: failureClass, http_status: status, mode,
    pages_read: pagesRead, retry_exhausted: exhausted,
  };
  return Object.assign(new Error(sourceInventoryAction(diagnostic)), {
    code: INVENTORY_CODES.has(error?.code) ? error.code : "source_inventory_unavailable",
    status,
    inventoryDiagnostic: diagnostic,
  });
}

/** Only read requests are retried; the accepted cursor and snapshot stay fixed. */
export async function requestInventoryPage(requestPage, payload, {
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now,
  deadline = now() + 600000, context, translateBodyError, retryRequest = true,
} = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (now() >= deadline) failure("inventory_time_limit");
    if (context) Object.assign(context, { response: null, stage: "request", exhausted: false });
    let response;
    try {
      response = await requestPage(payload);
      if (context) Object.assign(context, { response, stage: "response" });
      if (response.ok && translateBodyError) {
        // A connection can break after the headers arrived. A page is only
        // accepted after its entire body is readable and validated.
        if (context) context.stage = "body";
        let body;
        try { body = await response.json(); }
        catch (error) {
          if (!(error instanceof SyntaxError)) throw translateBodyError(error);
          if (context) context.stage = "response";
          failure("inventory_contract_invalid");
        }
        if (context) context.stage = "response";
        response = { ok: true, status: response.status, json: async () => body };
      }
    } catch (error) {
      // Retry a classified transport interruption, never an auth, contract or
      // local credential error. The caller owns those decision boundaries.
      if (error?.retryable !== true || attempt === 3 || (!retryRequest && !response)) {
        if (context) context.exhausted = error?.retryable === true;
        throw error;
      }
      response = null;
    }
    if (now() >= deadline) failure("inventory_time_limit");
    const [, workerClass] = workerFailure(response);
    const temporary = retryRequest && response && !["query", "guard"].includes(workerClass) &&
      ([408, 425, 429].includes(response.status) || response.status >= 500);
    if (response && (!temporary || attempt === 3)) {
      if (context) context.exhausted = Boolean(temporary);
      return response;
    }
    if (response?.body) await response.body.cancel();
    // D1's short resource window needs breathing room between bounded pages.
    const delay = [1000, 3000, 10000][attempt];
    if (now() + delay >= deadline) failure("inventory_time_limit");
    await sleep(delay);
  }
}

/** Transport work pages are never exposed as complete source receipts. */
export async function collectBoundedInventory(first, requestPage, { onProgress = () => {},
  maxPages = 1000, now = Date.now, readOnlyListing = false, maxDurationMs = inventoryTimeLimitMs(readOnlyListing),
  validateRows = () => {}, sleep, context, translateBodyError,
  retryRequest = true } = {}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 1000 ||
      !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > inventoryTimeLimitMs(readOnlyListing)) {
    throw new TypeError("invalid inventory bound");
  }
  const mode = first?.kind === "source_freshness_scan" ? "freshness" : "bounded";
  const started = now();
  const accumulator = createInventoryAccumulator();
  let page = first, scanned = 0, receiptsScanned = 0;
  const cursors = new Set();
  for (let number = 1; number <= maxPages; number++) {
    if (now() - started > maxDurationMs) failure("inventory_time_limit");
    if (page?.contract_version !== 3 || page.kind !== first.kind || !["source_inventory_scan", "source_freshness_scan"].includes(page.kind) ||
        !/^[a-f0-9]{64}$/.test(page.snapshot || "") || !Number.isFinite(Date.parse(page.as_of)) ||
        page.snapshot !== first.snapshot || page.as_of !== first.as_of) failure("inventory_snapshot_changed");
    const scan = page.scan;
    const receipts = scan?.receipts;
    if (receipts && (receipts.limit !== 5000 || ![receipts.events, receipts.runs].every(value =>
      Number.isSafeInteger(value) && value >= 0 && value <= receipts.limit))) failure("inventory_contract_invalid");
    const receiptsComplete = !receipts || (receipts.events < receipts.limit && receipts.runs < receipts.limit);
    if (!scan || scan.page !== number || !Number.isSafeInteger(scan.scanned) || scan.scanned < 0 ||
        !Number.isSafeInteger(scan.limit) || scan.limit < 1 || scan.limit > 5000 || scan.scanned > scan.limit ||
        typeof page.complete !== "boolean" || page.truncated !== !page.complete ||
        page.complete !== (scan.scanned < scan.limit && receiptsComplete) || (page.complete ? page.cursor !== null : !page.cursor)) {
      failure("inventory_contract_invalid");
    }
    validateRows(page.sources);
    accumulator.add(page);
    if (context) context.pagesRead = number;
    scanned += scan.scanned;
    if (scanned > 5000000) failure("inventory_document_limit");
    receiptsScanned += (receipts?.events || 0) + (receipts?.runs || 0);
    onProgress({ pages: number, scanned, receiptsScanned, maxPages, maxDocuments: 5000000 });
    if (page.complete) {
      const sources = accumulator.finish();
      if (mode === "freshness") return { contract_version: 3, kind: "source_freshness", as_of: page.as_of,
        sources: projectSourceFreshness(sources) };
      return { contract_version: 3, kind: "source_inventory", complete: true,
        total: sources.length, returned: sources.length, truncated: false, cursor: null,
        as_of: page.as_of, snapshot: { id: `sha256:${page.snapshot}`, as_of: page.as_of, stable: true, total: sources.length },
        sources, recovery_plan_summary: recoveryPlanSummary(sources), limitations: page.limitations };
    }
    if (cursors.has(page.cursor)) failure("inventory_cursor_stalled");
    cursors.add(page.cursor);
    if (now() - started >= maxDurationMs) failure("inventory_time_limit");
    if (number === maxPages) break;
    const response = await requestInventoryPage(requestPage,
      { mode, ...(mode === "bounded" ? { limit: page.scan.limit } : {}), cursor: page.cursor },
      { sleep, now, deadline: started + maxDurationMs, context, translateBodyError, retryRequest });
    if (!response.ok) failure(response.status === 409 ? "inventory_snapshot_changed" : "source_inventory_unavailable");
    try { page = await response.json(); } catch { failure("inventory_contract_invalid"); }
  }
  failure("inventory_page_limit");
}
