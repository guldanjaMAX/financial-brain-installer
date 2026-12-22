import { recordBankBalanceCheck, bankPositionMinor, bankDifferenceSince, lastComparedDay, lateRowsExplained, noteUnclearRows, openDifference } from './bank-balance-tie-out.js';
import { BANK_SYNC_SECONDS, bankAttemptStatement, bankSuccessStatement, bankErrorStatement, bankHealthMap, reconcileBankFeedHealth } from './bank-feed-health.js';
import { accountKindReviewSql, applyAccountKindReview } from "./fin-account-kinds.js";
import { balanceRoleFor, prepareBankExportImport } from "./fin-import.js";
import { FINANCIAL_CURRENCY_EXPONENTS } from "./financial-money.js";
import { SIMPLEFIN_EXACT_MINOR_MARK } from "./simplefin-minor-unit-evidence.js";
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from "./bank-feed-profiles.js";
import { bankConnectionRef } from "./bank-connection-ref.js";
import { simpleFinCoverageStatements, simpleFinCoverageSummaryStatement } from "./simplefin-ledger.js";
import { simpleFinTransactionInventory, simpleFinInventoryGuard, simpleFinRestoreStatements, simpleFinReconciliationPlan, simpleFinPromotionIntent } from "./simplefin-reconciliation.js";
import {
  BANK_ACCESS_WRAPPING_KEY_VERSION,
  decryptAccessReference,
  encryptAccessReference,
  feedScopeKey,
  tenantReference,
} from "./bank-feed.js";

const PROVIDER = "simplefin";
const BACKFILL_DAYS = 730;
const WINDOW_DAYS = 90;
const RANGE_ADVISORY = "Requested date range exceeds recommended range of 45 days. In the future, this may be capped.";
const PROVIDER_ISSUE_LIMIT = 25;
const UNREADABLE_ISSUE = "SimpleFIN reported an issue without readable details.";
const DEFAULT_REQUESTS_PER_RUN = 3;
const DAILY_REQUEST_LIMIT = 24;
// A difference open for a week makes the one daily request reach further back.
// It never exceeds the range the bridge recommends for one request.
const LATE_AFTER_DAYS = 7;
const LATE_MARGIN_DAYS = 7;
const LATE_REACH_DAYS = 45;
const LATE_ROW_LIMIT = 40;
// A bank can list one ID twice. The second row is staged under its own key.
// A real ID is at most 128 code units. Use a disjoint space even if a real
// reference contains the delimiter, digits, spaces or a JSON string.
const MAX_PROVIDER_ID = 128;
const stageRepeat = (id, index) => JSON.stringify([id, index]).padStart(MAX_PROVIDER_ID + 1);
const providerId = key => key.length > MAX_PROVIDER_ID ? JSON.parse(key)[0] : key;
// This evidence version proves exclusive full-day requests and posted-only
// reconciliation. An arbitrary older revision is never coverage authority.
export const POSTED_HISTORY_REVISION = SIMPLEFIN_POSTED_HISTORY_REVISION;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,128}$/;
const ENTITY_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class SimpleFinError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.name = "SimpleFinError";
    this.code = code;
    this.status = status;
    this.provider = PROVIDER;
  }
}

function stampOf(now = null) {
  const value = now ? new Date(now) : new Date();
  if (!Number.isFinite(value.getTime())) throw new SimpleFinError("simplefin_time_invalid", 500);
  return value.toISOString();
}

function dayOf(value) { return String(value).slice(0, 10); }

function addDays(day, count) {
  const value = new Date(`${day}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + count);
  return value.toISOString().slice(0, 10);
}

function tomorrow(stamp) {
  const value = new Date(stamp);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString();
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value)),
  ));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function rowsOf(result) { return Array.isArray(result?.results) ? result.results : []; }

function changed(result) { return Number(result?.meta?.changes || 0); }

async function boundedText(response, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SimpleFinError("simplefin_response_too_large", 502);
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) {
      throw new SimpleFinError("simplefin_response_too_large", 502);
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new SimpleFinError("simplefin_response_too_large", 502);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (size > maxBytes) await reader.cancel().catch(() => {});
  }
}

function decodeSetupToken(setupToken) {
  if (typeof setupToken !== "string" || setupToken.length < 8 || setupToken.length > 8192) {
    throw new SimpleFinError("simplefin_setup_token_invalid", 400);
  }
  let decoded;
  try {
    decoded = atob(setupToken.replace(/\s+/g, ""));
  } catch {
    throw new SimpleFinError("simplefin_setup_token_invalid", 400);
  }
  let url;
  try { url = new URL(decoded); } catch {
    throw new SimpleFinError("simplefin_setup_token_invalid", 400);
  }
  if (url.protocol !== "https:") throw new SimpleFinError("simplefin_setup_token_invalid", 400);
  return url.href;
}

function validateAccessUrl(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch {
    throw new SimpleFinError("simplefin_claim_response_invalid", 502);
  }
  if (url.protocol !== "https:" || !url.username || !url.password || url.hash) {
    throw new SimpleFinError("simplefin_claim_response_invalid", 502);
  }
  return url.href.replace(/\/$/, "");
}

function providerRequest(value, method, accept, failureCode) {
  try {
    const url = new URL(value);
    const headers = { Accept: accept };
    if (url.username || url.password) {
      const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers.Authorization = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(credentials)))}`;
      url.username = "";
      url.password = "";
    }
    // Workers rejects redirect:error; manual also prevents credentials from
    // following a provider redirect. Construct before reserving a one-time claim.
    return new Request(url.href, { method, redirect: "manual", headers });
  } catch {
    throw new SimpleFinError(failureCode, 400);
  }
}

async function claimRow(env, tenantId, requestId) {
  return env.DB.prepare(
    `SELECT request_fingerprint,state,item_ref,error_code
       FROM simplefin_claim_operations WHERE tenant_id=? AND request_id=?`,
  ).bind(tenantId, requestId).first();
}

function claimReceipt(row, replayed) {
  if (row.state === "claimed") {
    return { status: replayed ? 200 : 201, body: { ok: true, provider: PROVIDER, item_ref: row.item_ref, replayed } };
  }
  if (row.error_code === "simplefin_claim_refused") throw new SimpleFinError(row.error_code, 502);
  throw new SimpleFinError("simplefin_claim_outcome_unknown", 409);
}

/**
 * Consume a Setup Token at most once and seal the resulting Access URL before
 * it reaches durable storage. A timeout after POST is an unknown outcome, not
 * permission to retry a one-time claim.
 */
export async function claimSimpleFinAccess(env, {
  requestId,
  setupToken,
  fetchImpl = fetch,
  now = null,
} = {}) {
  if (!REQUEST_ID.test(String(requestId || ""))) {
    throw new SimpleFinError("simplefin_claim_request_id_required", 400);
  }
  const claimUrl = decodeSetupToken(setupToken);
  const request = providerRequest(claimUrl, "POST", "text/plain", "simplefin_claim_request_invalid");
  const fingerprint = await sha256Hex(setupToken);
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  const inserted = await env.DB.prepare(
    `INSERT INTO simplefin_claim_operations
       (tenant_id,request_id,request_fingerprint,state,created_at,updated_at)
     VALUES (?,?,?,'claiming',?,?) ON CONFLICT DO NOTHING`,
  ).bind(tenantId, requestId, fingerprint, stamp, stamp).run();
  if (changed(inserted) !== 1) {
    const existing = await claimRow(env, tenantId, requestId);
    if (!existing) {
      const used = await env.DB.prepare(
        `SELECT request_id FROM simplefin_claim_operations
          WHERE tenant_id=? AND request_fingerprint=?`,
      ).bind(tenantId, fingerprint).first();
      if (used) throw new SimpleFinError("simplefin_setup_token_already_used", 409);
    }
    if (!existing || existing.request_fingerprint !== fingerprint) {
      throw new SimpleFinError("simplefin_claim_request_conflict", 409);
    }
    return claimReceipt(existing, true);
  }

  let accessUrl;
  try {
    const response = await fetchImpl(request);
    if ((response.status >= 300 && response.status < 400) || !response.ok) {
      throw new SimpleFinError("simplefin_claim_refused", 502);
    }
    accessUrl = validateAccessUrl(await boundedText(response, 4096));
  } catch (error) {
    // A refusal is observable, but still consumes the claim attempt: even a
    // redirect response cannot prove that the provider left its token unused.
    const code = error instanceof SimpleFinError && error.code === "simplefin_claim_refused"
      ? error.code : "simplefin_claim_outcome_unknown";
    await env.DB.prepare(
      `UPDATE simplefin_claim_operations
          SET state='outcome_unknown',error_code=?,updated_at=?
        WHERE tenant_id=? AND request_id=? AND state='claiming'`,
    ).bind(code, stamp, tenantId, requestId).run().catch(() => {});
    throw new SimpleFinError(code, code === "simplefin_claim_refused" ? 502 : 409);
  }

  const itemRef = `simplefin-${crypto.randomUUID()}`;
  const sealed = await encryptAccessReference(env, accessUrl);
  const end = dayOf(stamp);
  const start = addDays(end, -(BACKFILL_DAYS - 1));
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO bank_feed_items
           (tenant_id,item_ref,institution_ref,institution_label,access_ciphertext,access_iv,
            key_version,environment,status,connected_at)
         VALUES (?,?,'simplefin','SimpleFIN Bridge',?,?,?,'production','connected',?)`,
      ).bind(tenantId, itemRef, sealed.ciphertext, sealed.iv, sealed.keyVersion, stamp),
      env.DB.prepare(
        `INSERT INTO bank_feed_backfill
           (tenant_id,item_ref,requested_days,state,queued_at)
         VALUES (?,?,?,'queued',?)`,
      ).bind(tenantId, itemRef, BACKFILL_DAYS, stamp),
      env.DB.prepare(
        `INSERT INTO simplefin_connections
           (tenant_id,item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      ).bind(tenantId, itemRef, start, start, end, stamp, stamp),
      env.DB.prepare(
        `UPDATE simplefin_claim_operations SET state='claimed',item_ref=?,updated_at=?
          WHERE tenant_id=? AND request_id=? AND state='claiming'`,
      ).bind(itemRef, stamp, tenantId, requestId),
    ]);
  } catch {
    await env.DB.prepare(
      `UPDATE simplefin_claim_operations
          SET state='outcome_unknown',error_code='simplefin_claim_storage_unknown',updated_at=?
        WHERE tenant_id=? AND request_id=?`,
    ).bind(stamp, tenantId, requestId).run().catch(() => {});
    throw new SimpleFinError("simplefin_claim_storage_unknown", 503);
  }
  return claimReceipt({ state: "claimed", item_ref: itemRef }, false);
}

function accessReferenceFragments(accessUrl) {
  if (!accessUrl) return [];
  const fragments = new Set();
  const add = (value) => {
    const text = String(value || "");
    if (!text) return;
    fragments.add(text);
    fragments.add(encodeURIComponent(text));
    try { fragments.add(decodeURIComponent(text)); } catch {}
  };
  add(accessUrl);
  try {
    const parsed = new URL(accessUrl);
    add(parsed.username);
    add(parsed.password);
    add(`${parsed.username}:${parsed.password}`);
    for (const segment of parsed.pathname.split("/").filter(Boolean)) add(segment);
    for (const value of parsed.searchParams.values()) add(value);
  } catch {
    // Access URLs pass validateAccessUrl before this point. A closed fallback
    // still avoids treating a malformed value as safe provider text.
    return [String(accessUrl)];
  }
  return [...fragments].filter(Boolean).sort((left, right) => right.length - left.length);
}

function isRangeAdvisory(entry) {
  if (typeof entry === "string") return entry === RANGE_ADVISORY;
  if (entry?.code !== "gen.api") return false;
  const messages = ["msg", "text"].filter(key => Object.hasOwn(entry, key));
  return messages.length > 0 && messages.every(key => entry[key] === RANGE_ADVISORY);
}

function safeIssueText(entry, secretFragments) {
  let safe = typeof entry === "string" ? entry
    : entry?.msg === RANGE_ADVISORY && typeof entry.text === "string" ? entry.text
    : typeof entry?.msg === "string" ? entry.msg
      : typeof entry?.text === "string" ? entry.text : UNREADABLE_ISSUE;
  // Older pulls stringified provider objects. Their fields cannot be recovered.
  if (safe.includes("[object Object]")) safe = UNREADABLE_ISSUE;
  for (const fragment of secretFragments) {
    safe = safe.replaceAll(fragment, "[access reference removed]");
  }
  return safe
    .replace(/https?:\/\/\S+/gi, "[provider address removed]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[provider reference removed]")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 240) || UNREADABLE_ISSUE;
}

function boundedProviderIssues(lists, isAdvisory, secretFragments = []) {
  const blocking = new Set();
  const advisory = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) throw new SimpleFinError("simplefin_response_invalid", 502);
    for (const entry of list) {
      // Classify raw evidence before redaction or whitespace normalization.
      const group = isAdvisory(entry) ? advisory : blocking;
      if (group.size < PROVIDER_ISSUE_LIMIT) group.add(safeIssueText(entry, secretFragments));
    }
  }
  return [
    ...[...blocking].map(text => ({ kind: "blocking", text })),
    ...[...advisory].filter(text => !blocking.has(text)).map(text => ({ kind: "advisory", text })),
  ].slice(0, PROVIDER_ISSUE_LIMIT);
}

function validatePayload(payload, { accessUrl = null, omitRangeAdvisory = false } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.accounts)) {
    throw new SimpleFinError("simplefin_response_invalid", 502);
  }
  if (payload.accounts.length > 500) throw new SimpleFinError("simplefin_response_too_large", 502);
  let transactions = 0;
  for (const account of payload.accounts) {
    if (!account || typeof account !== "object" || typeof account.id !== "string" ||
        !account.id || account.id.length > 512 ||
        (account.conn_id !== undefined && (typeof account.conn_id !== 'string' || !account.conn_id || account.conn_id.length > 512)) ||
        (account.transactions !== undefined && !Array.isArray(account.transactions)) ||
        typeof account.currency !== "string" || !/^[A-Z]{3}$/.test(account.currency) ||
        account["balance-date"] == null || !Number.isSafeInteger(account["balance-date"]) ||
        !epochDay(account["balance-date"])) {
      throw new SimpleFinError("simplefin_response_invalid", 502);
    }
    if (!Object.hasOwn(FINANCIAL_CURRENCY_EXPONENTS, account.currency)) {
      throw new SimpleFinError("simplefin_currency_unsupported", 502);
    }
    transactions += (account.transactions || []).length;
    if (transactions > 10_000) throw new SimpleFinError("simplefin_response_too_large", 502);
  }
  // Both the current list and the deprecated list can carry blocking issues.
  const providerIssues = boundedProviderIssues([payload.errlist ?? [], payload.errors ?? []],
    entry => omitRangeAdvisory && isRangeAdvisory(entry), accessReferenceFragments(accessUrl));
  return {
    accounts: payload.accounts,
    providerIssues,
    errlist: providerIssues.filter(issue => issue.kind === "blocking").map(issue => issue.text),
  };
}

function accountInstitution(payload, account) {
  const match = Array.isArray(payload.connections)
    ? payload.connections.find((entry) => entry?.conn_id && entry.conn_id === account.conn_id)
    : null;
  return String(match?.name || match?.org_name || account.org?.name || "SimpleFIN Bridge").slice(0, 160);
}

async function accountRef(tenantId, itemRef, providerAccountId) {
  return `sfa_${(await sha256Hex(`${tenantId}\0${itemRef}\0${providerAccountId}`)).slice(0, 32)}`;
}

function observationFence() {
  return `NOT EXISTS (SELECT 1 FROM simplefin_sync_windows newer
    WHERE newer.tenant_id=w.tenant_id AND newer.item_ref=w.item_ref
      AND newer.window_start<=w.window_end AND newer.window_end>=w.window_start
      AND newer.staging_revision>w.staging_revision)`;
}

function accountListingsCompleteSql(windowAlias = "w") {
  // An omitted account leaves its exact-interval receipt unresolved across
  // parent revisions. Only that account's complete replacement can clear it.
  // Scheduling also inspects receipts left behind by earlier promoters.
  return `NOT EXISTS (SELECT 1 FROM simplefin_account_windows incomplete
    WHERE incomplete.tenant_id=${windowAlias}.tenant_id AND incomplete.item_ref=${windowAlias}.item_ref
      AND incomplete.window_start=${windowAlias}.window_start AND incomplete.window_end=${windowAlias}.window_end
      AND incomplete.complete=0)`;
}

async function revisionBatch(env, tenantId, window, statements, staging = false) {
  // The fence and writes share a D1 transaction. Checking only before a batch
  // lets an older promoter certify a new revision or overwrite newer ledger rows.
  const result = await env.DB.batch([
    env.DB.prepare(
      `SELECT CASE WHEN EXISTS (
         SELECT 1 FROM simplefin_sync_windows w JOIN bank_feed_items i
           ON i.tenant_id=w.tenant_id AND i.item_ref=w.item_ref
          WHERE w.tenant_id=? AND w.item_ref=? AND w.window_start=? AND w.window_end=?
            AND w.staging_revision=? AND i.removed_at IS NULL
            AND ${observationFence()}
            ${staging ? "" : "AND w.revision=? AND w.state='staged'"}
       ) THEN 1 ELSE json_extract('simplefin revision superseded','$') END AS revision_guard`,
    ).bind(tenantId, window.item_ref, window.window_start, window.window_end, window.revision,
      ...(staging ? [] : [window.revision])),
    ...statements,
  ]);
  return result.slice(1);
}

async function batchInChunks(env, tenantId, window, statements, staging = false, size = 50) {
  for (let offset = 0; offset < statements.length; offset += size) {
    await revisionBatch(env, tenantId, window, statements.slice(offset, offset + size), staging);
  }
}

async function beginWindowRevision(env, tenantId, itemRef, window, stamp, reservation) {
  // The atomic budget reservation supplies a connection-wide observation order,
  // including same-clock and cross-midnight pulls. '~' sorts after older UUID
  // receipts. Random IDs and response arrival times never decide precedence.
  const revision = `${POSTED_HISTORY_REVISION}~${reservation.request_day}:${String(reservation.requests_today).padStart(2, "0")}:${crypto.randomUUID()}`;
  // Establish custody before dispatch: a late older provider response cannot
  // replace newer staged history that is still awaiting owner assignment.
  const [claimed] = await env.DB.batch([env.DB.prepare(
    `INSERT INTO simplefin_sync_windows
       (tenant_id,item_ref,window_start,window_end,state,errlist_json,fetched_at,staging_revision)
     SELECT ?,?,?,?,'staged','[]',?,? FROM simplefin_connections
       WHERE tenant_id=? AND item_ref=? AND (?=0 OR backfill_next=?)
     ON CONFLICT (tenant_id,item_ref,window_start,window_end) DO UPDATE SET
       staging_revision=excluded.staging_revision
       WHERE excluded.staging_revision>simplefin_sync_windows.staging_revision`,
  ).bind(tenantId, itemRef, window.start, window.end, stamp, revision,
    tenantId, itemRef, window.backfill ? 1 : 0, window.start),
  // A replacement may be incomplete or fail after dispatch. Prior coverage
  // cannot certify this revision until promotion verifies the whole response.
  env.DB.prepare(
    `UPDATE fin_account_coverage SET coverage_status='partial',computed_at=?
      WHERE tenant_id=? AND source_feed=? AND superseded_by_id IS NULL
        AND EXISTS (SELECT 1 FROM simplefin_sync_windows WHERE tenant_id=? AND item_ref=?
          AND window_start=? AND window_end=? AND staging_revision=?)`,
  ).bind(stamp, tenantId, feedScopeKey(itemRef), tenantId, itemRef, window.start, window.end, revision)]);
  if (changed(claimed) !== 1) throw new SimpleFinError("simplefin_window_superseded", 409);
  return revision;
}

async function stageResponse(env, {
  tenantId,
  itemRef,
  windowStart,
  windowEnd,
  payload,
  accessUrl,
  stamp,
  revision,
}) {
  // The exact recommendation does not report truncation. Keep it visible in
  // connection status while only blocking receipt promotion on actual issues.
  const validated = validatePayload(payload, { accessUrl, omitRangeAdvisory: true });
  const window = { item_ref: itemRef, window_start: windowStart, window_end: windowEnd, revision };
  const statements = [];
  const accountIds = new Set();
  let transactionCount = 0;
  for (const account of validated.accounts) {
    const connectionId = account.conn_id ?? '';
    const identityKey = JSON.stringify([connectionId,account.id]);
    if (accountIds.has(identityKey)) throw new SimpleFinError("simplefin_response_invalid", 502);
    accountIds.add(identityKey);
    const legacy = await env.DB.prepare(`SELECT 1 AS present FROM simplefin_account_assignments
      WHERE tenant_id=? AND item_ref=? AND source_account_id=? AND connection_id IS NULL`)
      .bind(tenantId,itemRef,account.id).first();
    if (legacy) throw new SimpleFinError('simplefin_account_identity_review_required',409);
    const existing = await env.DB.prepare(`SELECT provider_account_id,account_ref FROM simplefin_account_assignments
      WHERE tenant_id=? AND item_ref=? AND connection_id=? AND source_account_id=?`)
      .bind(tenantId,itemRef,connectionId,account.id).first();
    // An approved legacy binding keeps every ledger reference and kind review.
    const storageKey = existing?.provider_account_id ?? identityKey;
    const transactionIds = new Map();
    const currency = account.currency;
    const ref = existing?.account_ref ?? await accountRef(tenantId, itemRef, identityKey);
    const occupied = await env.DB.prepare(`SELECT connection_id,source_account_id,account_ref FROM simplefin_account_assignments
      WHERE tenant_id=? AND item_ref=? AND provider_account_id=?`).bind(tenantId,itemRef,storageKey).first();
    if (occupied && (occupied.connection_id !== connectionId || occupied.source_account_id !== account.id || occupied.account_ref !== ref))
      throw new SimpleFinError('simplefin_account_identity_review_required',409);
    const label = String(account.name || "Bank account").slice(0, 160);
    const institution = accountInstitution(payload, account);
    statements.push(env.DB.prepare(
      `INSERT INTO simplefin_account_assignments
         (tenant_id,item_ref,provider_account_id,account_ref,account_label,institution_label,currency,
          first_seen_at,last_seen_at,connection_id,source_account_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id,item_ref,provider_account_id) DO UPDATE SET
         account_label=excluded.account_label,institution_label=excluded.institution_label,
         currency=excluded.currency,last_seen_at=excluded.last_seen_at
       WHERE simplefin_account_assignments.connection_id=excluded.connection_id
         AND simplefin_account_assignments.source_account_id=excluded.source_account_id
         AND simplefin_account_assignments.account_ref=excluded.account_ref`,
    ).bind(tenantId, itemRef, storageKey, ref, label, institution, currency, stamp, stamp,connectionId,account.id));
    // Provider text is unrestricted. Repeat exact identity validation inside the
    // staging transaction, including the UPSERT conflict and its reference.
    statements.push(env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM simplefin_account_assignments
      WHERE tenant_id=? AND item_ref=? AND provider_account_id=? AND connection_id=? AND source_account_id=? AND account_ref=?)
      THEN 1 ELSE json_extract('simplefin account identity conflict','$') END AS verified`)
      .bind(tenantId,itemRef,storageKey,connectionId,account.id,ref));
    // Record retry work before its staging row, even across chunk boundaries.
    // A later omitted-account response must not discharge this observation if
    // staging publication or the final receipt write is interrupted. Replacing
    // a complete receipt also stays pending until this revision is promoted.
    statements.push(...simpleFinCoverageStatements(env, { tenantId, itemRef, window,
      accounts: [{ account_ref: ref, complete: false }], stamp }));
    statements.push(env.DB.prepare(
      `INSERT INTO simplefin_stage_accounts
         (tenant_id,item_ref,window_start,window_end,provider_account_id,account_label,
          institution_label,currency,balance_decimal,available_decimal,balance_epoch,revision,transactions_present,
          connection_id,source_account_id,identity_account_ref)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id,item_ref,window_start,window_end,provider_account_id) DO UPDATE SET
         account_label=excluded.account_label,institution_label=excluded.institution_label,
         currency=excluded.currency,balance_decimal=excluded.balance_decimal,
         available_decimal=excluded.available_decimal,balance_epoch=excluded.balance_epoch,
         revision=excluded.revision,transactions_present=excluded.transactions_present,
         connection_id=excluded.connection_id,source_account_id=excluded.source_account_id,
         identity_account_ref=excluded.identity_account_ref`,
    ).bind(
      tenantId, itemRef, windowStart, windowEnd, storageKey, label, institution, currency,
      account.balance == null ? null : String(account.balance),
      // Omission means equal to balance in the protocol. An explicit null is
      // still unreadable and must not acquire that meaning by coercion.
      account["available-balance"] === undefined ? String(account.balance) :
        account["available-balance"] === null ? null : String(account["available-balance"]),
      Number.isSafeInteger(Number(account["balance-date"])) ? Number(account["balance-date"]) : null,
      revision, Array.isArray(account.transactions) ? 1 : 0,connectionId,account.id,ref,
    ));
    for (const transaction of account.transactions || []) {
      if (!transaction || typeof transaction !== "object" || transaction.id == null ||
          String(transaction.id).length > MAX_PROVIDER_ID) {
        throw new SimpleFinError("simplefin_response_invalid", 502);
      }
      if (Object.hasOwn(transaction, "pending") && typeof transaction.pending !== "boolean") {
        throw new SimpleFinError("simplefin_response_invalid", 502);
      }
      // We request posted history (no pending=1). Some providers still return
      // pending entries, including posted=0 and changing IDs. Never turn them
      // into completed money; the later posted event is imported normally.
      if (transaction.pending === true) continue;
      // An ID should be unique in its account. When a bank reuses one, refusing
      // the whole reply would stop every later update. The same day and amount
      // is the same row listed twice. Different facts are two payments.
      const id = String(transaction.id), facts = providerFacts(transaction, currency);
      const known = transactionIds.get(id) || [];
      if (known.includes(facts)) continue;
      transactionIds.set(id, [...known, facts]);
      const stagedId = known.length ? stageRepeat(id, known.length + 1) : id;
      transactionCount++;
      statements.push(env.DB.prepare(
        `INSERT INTO simplefin_stage_transactions
           (tenant_id,item_ref,window_start,window_end,provider_account_id,provider_transaction_id,
            posted_epoch,transacted_epoch,amount_decimal,description,payee,memo,currency,revision)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (tenant_id,item_ref,window_start,window_end,provider_account_id,provider_transaction_id)
         DO UPDATE SET posted_epoch=excluded.posted_epoch,transacted_epoch=excluded.transacted_epoch,
           amount_decimal=excluded.amount_decimal,description=excluded.description,
           payee=excluded.payee,memo=excluded.memo,currency=excluded.currency,revision=excluded.revision`,
      ).bind(
        tenantId, itemRef, windowStart, windowEnd, storageKey, stagedId,
        transaction.posted != null && Number.isSafeInteger(Number(transaction.posted)) ? Number(transaction.posted) : null,
        transaction.transacted_at != null && Number.isSafeInteger(Number(transaction.transacted_at)) ? Number(transaction.transacted_at) : null,
        transaction.amount == null ? null : String(transaction.amount),
        transaction.description == null ? null : String(transaction.description).slice(0, 500),
        transaction.payee == null ? null : String(transaction.payee).slice(0, 300),
        transaction.memo == null ? null : String(transaction.memo).slice(0, 500),
        currency, revision,
      ));
    }
  }
  // Until publication, revision != staging_revision excludes this window from
  // promotion. Every chunk remains fenced to the pre-dispatch revision.
  await batchInChunks(env, tenantId, window, statements, true);
  await revisionBatch(env, tenantId, window, [
    env.DB.prepare(
      `SELECT CASE WHEN
         (SELECT COUNT(*) FROM simplefin_stage_accounts
           WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND revision=?)=?
         AND (SELECT COUNT(*) FROM simplefin_stage_transactions
           WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND revision=?)=?
       THEN 1 ELSE json_extract('simplefin incomplete staging','$') END AS completeness_guard`,
    ).bind(tenantId, itemRef, windowStart, windowEnd, revision, validated.accounts.length,
      tenantId, itemRef, windowStart, windowEnd, revision, transactionCount),
    env.DB.prepare(
      `UPDATE simplefin_sync_windows SET revision=?,state='staged',promoted_at=NULL,errlist_json=?,fetched_at=?
        WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND staging_revision=?`,
    ).bind(revision, JSON.stringify(validated.errlist), stamp, tenantId, itemRef, windowStart, windowEnd, revision),
  ], true);
  return {
    accounts: validated.accounts.length, transactions: transactionCount,
    providerIssues: validated.providerIssues, blockingIssueCount: validated.errlist.length,
  };
}

function exactMinor(value, exponent) {
  if (value === null || value === undefined) return null;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!match) return null;
  const fraction = match[3] || "";
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent))) return null;
  const digits = `${match[2]}${fraction.slice(0, exponent).padEnd(exponent, "0")}`;
  const minor = Number(digits);
  if (!Number.isSafeInteger(minor)) return null;
  return match[1] === "-" ? -minor : minor;
}

function epochDay(value) {
  if (value == null || !Number.isSafeInteger(Number(value)) || Number(value) < 0) return null;
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function accountKey(accountRef) { return `simplefin-${accountRef.slice(4)}`.slice(0, 64); }

function providerFacts(transaction, currency) {
  return JSON.stringify([epochDay(transaction.posted),
    exactMinor(transaction.amount, FINANCIAL_CURRENCY_EXPONENTS[currency]) ?? String(transaction.amount)]);
}

const signedMinor = row => (row.direction === "outflow" ? -1 : 1) * (row.amountMinor ?? row.amount_minor);
const isLive = row => row.superseded_by_id === null && row.removed_at === null;
const daysApart = (a, b) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
const providerAccountKey = account => JSON.stringify([account.connection_id ?? "", account.source_account_id]);

async function newTransactionUid(txn, sameId, accountSlug) {
  const facts = [txn.externalId, txn.postedOn, txn.rawAmountMinor, txn.currency, txn.description];
  const uid = `${accountSlug}:event:${await sha256Hex(JSON.stringify(facts))}`;
  // A corrected row can still own the UID derived from its original facts.
  let next = uid;
  for (let suffix = 1; sameId.some(row => row.txn_uid === next); suffix++) next = `${uid}:${suffix}`;
  return next;
}

// A Bridge may recycle an ID. Match the posted facts first, including on
// replay of a pre-upgrade row. A stable occurrence timestamp also ties an
// amount or posting-date correction to the original purchase.
async function identifySimpleFinTransactions(current, inventory, window) {
  const inWindow = day => day >= window.window_start && day <= window.window_end;
  const byId = new Map();
  for (const row of inventory.rows) {
    if (!byId.has(row.external_id)) byId.set(row.external_id, []);
    byId.get(row.external_id).push(row);
  }
  const lastListed = new Map((inventory.listed || []).map(row => [row.id, dayOf(row.recorded_at)]));
  // Older ledger rows can carry the exact amount and direction without a raw amount.
  const sameAmount = (row, txn) => row.amount_minor === txn.amountMinor && row.direction === txn.direction;
  // A bank can list one ID twice. Settle the unchanged rows first, so another
  // row with that ID cannot take over a purchase that is still listed.
  const claimed = new Set();
  const claim = (txn, row) => { txn.uid = row.txn_uid; claimed.add(row.txn_uid); };
  // A payment already listed as posted cannot post on a later day than that
  // listing, so a later date can be a reused ID. Offer both readings here. The
  // balance decides, and without its support this stays one corrected payment.
  const correct = async (txn, row, saved) => {
    claim(txn, row);
    if (!row.posted_on || !isLive(row) || !sameAmount(row, txn) || !(txn.postedOn > lastListed.get(row.id))) return;
    // A stable occurrence already identifies the same purchase, even when
    // an unrelated debit changes the balance by the identical amount.
    if (txn.source.transacted_epoch && row.locator === txn.locator) return;
    txn.redated = row.txn_uid;
    txn.uid = await newTransactionUid(txn, saved, inventory.accountSlug);
  };
  for (const txn of current) {
    const exact = (byId.get(txn.externalId) || []).find(row => row.currency === txn.currency &&
      row.description === txn.description && row.posted_on === txn.postedOn && sameAmount(row, txn) && !claimed.has(row.txn_uid));
    if (exact) claim(txn, exact);
  }
  for (const txn of current) {
    if (txn.uid) continue;
    const saved = byId.get(txn.externalId) || [], sameId = saved.filter(row => !claimed.has(row.txn_uid));
    const candidates = sameId.filter(row =>
      row.currency === txn.currency && row.description === txn.description);
    const sameSignedAmount = row => sameAmount(row, txn);
    // A posting in this listing cannot claim a purchase outside it.
    const outsideListing = row => row.posted_on && inWindow(txn.postedOn) && !inWindow(row.posted_on);
    const corrections = candidates.filter(row => {
      if (outsideListing(row)) return false;
      if (row.locator === txn.locator && (txn.source.transacted_epoch || txn.source.posted_epoch)) return true;
      if (row.locator === `simplefin/transaction/${txn.externalId}` && row.posted_on === txn.postedOn) return true;
      return (txn.unparsedReason || row.basis_state === 'unparsed') &&
        (!row.posted_on || !txn.postedOn || row.posted_on === txn.postedOn);
    });
    if (corrections.length === 1) {
      await correct(txn, corrections[0], saved);
      continue;
    }
    // Each saved row answers for one incoming row, so no other incoming row
    // can claim this match when the bank edits the text or date.
    const amountMatches = sameId.filter(row => row.superseded_by_id === null && row.removed_at === null &&
      row.currency === txn.currency && txn.amountMinor !== null && sameSignedAmount(row));
    if (amountMatches.length === 1 && !outsideListing(amountMatches[0])) {
      await correct(txn, amountMatches[0], saved);
      continue;
    }
    txn.uid = await newTransactionUid(txn, saved, inventory.accountSlug);
  }
}

// A new row may be a payment that is already saved, listed again with another
// date or another ID. Counting it would count one payment twice. When the reply
// cannot tell, the row is left out and named to the owner, and any real
// difference stays on show. Without a new balance to compare, both rows stay
// for the owner's own replacement review.
async function unclearSimpleFinRows(env, { tenantId, account, inventory, mapped, window, currentMinor, stamp, older }) {
  const onePayment = () => { for (const txn of mapped) if (txn.redated) txn.uid = txn.redated; return []; };
  const known = new Set(inventory.rows.map(row => row.txn_uid));
  const fresh = mapped.filter(txn => !txn.unparsedReason && !known.has(txn.uid));
  if (!fresh.length || currentMinor === null) return onePayment();
  const check = await env.DB.prepare(`SELECT as_of,gap_minor,bank_position_minor,ledger_fingerprint,unresolved_gap,anchor_json FROM bank_balance_checks
    WHERE tenant_id=? AND item_ref=? AND account_ref=? AND provider='simplefin'`)
    .bind(tenantId, window.item_ref, account.account_ref).first();
  const anchor = check?.anchor_json ? JSON.parse(check.anchor_json) : null;
  // A repeat read of older days follows today's comparison and shares its balance.
  // A day without an answer leaves no date, so the opening is the last known cut.
  const newer = Number(account.balance_epoch) * 1000 - Date.parse(check?.as_of ?? anchor?.asOf);
  if (!anchor || !(newer > 0 || newer === 0 && window.window_end < dayOf(stamp))) return onePayment();
  // An apparent change of reference can turn out to be a second charge
  // with a matching refund. Use only the exact previously promoted receipt.
  // Do not mark that payment as listed today or certify a match from the sum.
  const refund = fresh.length === 1 ? fresh[0] : null;
  const waiting = (anchor.late || []).filter(n => n.receipt && refund && n.day >= window.window_start &&
    n.day <= refund.postedOn && refund.postedOn <= check.as_of?.slice(0, 10) &&
    daysApart(n.day, refund.postedOn) <= 1 && n.amount === -signedMinor(refund));
  if (waiting.length === 1 && !check.unresolved_gap && check.bank_position_minor === currentMinor &&
      Number(account.balance_epoch) * 1000 === Date.parse(stamp) && window.errlist_json === '[]') {
    const { first, second, revision } = waiting[0].receipt;
    const prior = inventory.rows.find(row => row.txn_uid === first && isLive(row));
    if (prior && !known.has(second) && signedMinor(prior) === waiting[0].amount) {
      const saved = rowsOf(await env.DB.prepare(`SELECT t.* FROM simplefin_stage_transactions t
        JOIN simplefin_sync_windows w USING (tenant_id,item_ref,window_start,window_end,revision)
        JOIN simplefin_stage_accounts s USING (tenant_id,item_ref,window_start,window_end,revision,provider_account_id)
        WHERE t.tenant_id=? AND t.item_ref=? AND t.provider_account_id=? AND t.revision=? AND t.currency=?
          AND s.identity_account_ref=? AND w.state='promoted' AND w.revision=w.staging_revision AND w.errlist_json='[]'`)
        .bind(tenantId, window.item_ref, account.provider_account_id, revision, account.currency, account.account_ref).all());
      for (const raw of saved) {
        const txn = mapSimpleFinRow(raw, account.currency);
        if (txn.unparsedReason || txn.postedOn !== waiting[0].day || signedMinor(txn) !== -signedMinor(refund) ||
            [...mapped, ...inventory.rows].some(r => (r.externalId ?? r.external_id) === txn.externalId)) continue;
        txn.uid = await newTransactionUid(txn, [], inventory.accountSlug);
        if (txn.uid === second && await sha256Hex(JSON.stringify(raw)) === waiting[0].receipt.digest) return [{ account_ref: account.account_ref, kind: "pair", day: txn.postedOn,
          saved: prior.posted_on, amount: signedMinor(txn), first, second, recovered: txn }];
      }
    }
  }
  const listedNow = new Set(mapped.map(txn => txn.uid));
  const listedOlder = new Set((older || []).map(row => JSON.stringify([row.externalId, row.postedOn, signedMinor(row)])));
  const from = older?.start ?? window.window_start;
  // Every live saved row that this reply does not repeat unchanged.
  const absent = inventory.rows.filter(row => isLive(row) && !row.pending && row.posted_on && !listedNow.has(row.txn_uid) &&
    !listedOlder.has(JSON.stringify([row.external_id, row.posted_on, signedMinor(row)])));
  // A row whose own reference is still listed is accounted for by that listing.
  const references = new Set([...mapped, ...(older || [])].map(txn => txn.externalId));
  const near = (row, txn) => !references.has(row.external_id) && row.currency === txn.currency &&
    signedMinor(row) === signedMinor(txn) && daysApart(row.posted_on, txn.postedOn) <= LATE_MARGIN_DAYS;
  const candidates = absent.filter(row => fresh.some(txn => row.external_id === txn.externalId || near(row, txn)));
  if (!candidates.length) return onePayment();
  const listings = new Map(rowsOf(await env.DB.prepare(`SELECT t.id,t.recorded_at,EXISTS(SELECT 1 FROM simplefin_account_windows r
      WHERE r.tenant_id=t.tenant_id AND r.item_ref=? AND r.account_ref=? AND r.complete=1 AND r.recorded_at>t.recorded_at
        AND t.posted_on BETWEEN r.window_start AND r.window_end) AS dropped
    FROM fin_transactions t WHERE t.tenant_id=? AND t.id IN (SELECT value FROM json_each(?))`)
    .bind(window.item_ref, account.account_ref, tenantId, JSON.stringify(candidates.map(row => row.id))).all())
    .map(row => [row.id, row]));
  const dropped = row => row.posted_on >= from || listings.get(row.id)?.dropped === 1;
  const openingDay = anchor.asOf.slice(0, 10), prior = openDifference(check);
  const opening = anchor.position - anchor.posted + (anchor.reviewedOpening?.adjustment || 0);
  const unclear = new Set(), notes = [];
  const difference = () => {
    const ledger = new Map(inventory.rows.filter(row => isLive(row) && !row.pending && row.posted_on)
      .map(row => [row.txn_uid, { day: row.posted_on, amount: signedMinor(row) }]));
    for (const txn of mapped) if (!txn.unparsedReason && !unclear.has(txn))
      ledger.set(txn.uid, { day: txn.postedOn, amount: signedMinor(txn) });
    return currentMinor - opening - [...ledger.values()].reduce((sum, row) => sum + (row.day >= openingDay ? row.amount : 0), 0);
  };
  const leaveOut = (txn, row, kind) => {
    unclear.add(txn);
    notes.push({ txn, account_ref: account.account_ref, kind, day: txn.postedOn, amount: signedMinor(txn), saved: row.posted_on });
  };
  const undecided = [];
  for (const txn of fresh) {
    const sameId = candidates.filter(row => row.external_id === txn.externalId);
    // A row already listed as posted cannot have posted after that listing. A
    // later posting day can therefore be a reused ID, and the balance decides
    // below. An earlier or equal day can be a corrected date, which must not
    // become a second payment.
    const corrected = sameId.find(row => txn.postedOn <= dayOf(listings.get(row.id)?.recorded_at || "9999"));
    if (corrected) { leaveOut(txn, corrected, "same_reference"); continue; }
    if (sameId.length) { undecided.push([txn, sameId[0], "same_reference"]); continue; }
    const others = candidates.filter(row => near(row, txn)), gone = others.find(dropped);
    if (gone) undecided.push([txn, gone, "replaced"]);
    else if (others.length) undecided.push([txn, others[0], "unmoved"]);
  }
  // The saved row is outside these days, so the reply cannot show whether it is
  // still listed. The balance can: a new payment moves it, the same one does not.
  // A balance taken before today's rows cannot be compared with them.
  const placed = Number(account.balance_epoch) * 1000 === Date.parse(stamp) ||
    !mapped.some(txn => txn.postedOn >= epochDay(account.balance_epoch));
  // Rows in doubt that cancel each other out would agree with any balance.
  const cancel = rows => rows.length > 12 || Array.from({ length: (1 << rows.length) - 1 }, (_, i) => i + 1)
    .some(pick => rows.reduce((sum, txn, i) => sum + (pick & 1 << i ? signedMinor(txn) : 0), 0) === 0);
  // The balance speaks for these rows only when nothing else in the reply is in
  // doubt. An open difference must stay as it was, or be explained by payments
  // dated after the last comparison. An older one could be a saved payment
  // listed again, so it waits for the longer read of the whole listing.
  const supported = () => {
    if (!placed || unclear.size) return false;
    const rows = undecided.map(entry => entry[0]).filter(txn => txn.uid !== txn.redated), left = difference();
    // Money that moved since the last comparison cannot be a payment dated
    // before it. That balance already held every payment of the earlier days.
    const cut = check.as_of ? lastComparedDay(check) : anchor.asOf.slice(0, 10);
    if (rows.some(txn => txn.postedOn < cut)) return false;
    if (!prior) return left === 0;
    return !cancel(rows) && (left === prior || left === 0 && rows.every(txn => txn.postedOn > cut));
  };
  const doubtful = kind => undecided.filter(entry => entry[2] === kind);
  // Omission alone cannot retract a distinct current reference. A new debit
  // can land while yesterday's equal purchase has dropped out of the subset.
  // A later refund or a second charge may still be missing. Do not throw
  // away the only sighting of a distinct payment just because the net is off.
  // Keep both in doubt until one reply lists both. A payment dated before
  // the last agreement still cannot explain money that moved only today.
  const cut = check.as_of ? lastComparedDay(check) : openingDay;
  for (const [txn, row, kind] of undecided) {
    if (kind === "same_reference") continue;
    const earlier = txn.postedOn < cut && !prior && difference() === 0 && check.bank_position_minor !== currentMinor;
    const replacement = kind === "replaced" && txn.postedOn > row.posted_on && txn.postedOn <= cut &&
      !prior && difference() === -signedMinor(txn);
    if (placed && !unclear.size && undecided.length === 1 && txn.postedOn > openingDay && !earlier && !replacement &&
        (kind === "replaced" || prior || txn.postedOn <= cut)) {
      notes.push({ account_ref: account.account_ref, kind: "pair", day: txn.postedOn, saved: row.posted_on,
        amount: signedMinor(txn), first: row.txn_uid, second: txn.uid });
      return notes;
    }
    if (kind === "replaced") {
      leaveOut(txn, row, kind);
      if (replacement && placed && undecided.length === 1)
        notes.at(-1).receipt = { first: row.txn_uid, second: txn.uid, revision: window.revision,
          digest: await sha256Hex(JSON.stringify(txn.source)) };
    }
  }
  // SimpleFIN gives one payment one ID, so a repeated ID needs the balance to
  // count it again. A new ID is a new payment unless the balance denies it.
  if (supported()) for (const [txn, row] of doubtful("same_reference")) {
    // Net agreement cannot distinguish a recycled ID from a date change
    // alongside a missing payment. Keep both dates visible to the owner.
    notes.push({ account_ref: account.account_ref, kind: "reuse", day: txn.postedOn,
      amount: signedMinor(txn), saved: row.posted_on });
  }
  else for (const [txn, row, kind] of doubtful("same_reference")) {
    if (txn.redated) txn.uid = txn.redated;
    else leaveOut(txn, row, kind);
  }
  if (placed && !supported()) for (const [txn, row, kind] of doubtful("unmoved")) {
    // An out-of-window purchase was not requested. Its absence is no
    // evidence against a distinct new payment on today's statement.
    if (!prior && txn.postedOn > cut && !unclear.size && undecided.length === 1) continue;
    leaveOut(txn, row, signedMinor(txn) === prior ? "not_added" : kind);
  }
  return notes;
}

function namedAccountKind(label, currentMinor) {
  const name = String(label || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");
  const kinds = [
    ["checking", /\bchecking\b/], ["savings", /\bsavings\b/],
    ["card", /\bcredit card\b/], ["loan", /\bloan\b/],
    ["line_of_credit", /\bline of credit\b/],
  ].filter(([, pattern]) => pattern.test(name)).map(([kind]) => kind);
  // A negative balance alone can be an overdraft. Require one explicit kind;
  // ambiguous names and liability labels with contrary signs stay unknown.
  if (kinds.length !== 1) return "other";
  const kind = kinds[0];
  return ["card", "loan", "line_of_credit"].includes(kind) && (currentMinor === null || currentMinor > 0) ? "other" : kind;
}

function mapSimpleFinRow(row, currency) {
  const rawMinor = exactMinor(row.amount_decimal, FINANCIAL_CURRENCY_EXPONENTS[currency]);
  // An occurrence timestamp does not establish the date of posting.
  const postedOn = epochDay(row.posted_epoch);
  const externalId = providerId(row.provider_transaction_id);
  const unread = rawMinor === null
    ? "the amount SimpleFIN reported could not be represented exactly in supported minor units"
    : postedOn === null
      ? "SimpleFIN reported no usable posting date"
      : null;
  return {
    locator: `simplefin/transaction/${row.transacted_epoch || row.posted_epoch || 'undated'}/${externalId}`,
    externalId,
    postedOn,
    description: row.description || row.memo || null,
    payee: row.payee || null,
    rawAmountMinor: unread ? null : rawMinor,
    amountMinor: unread ? null : Math.abs(rawMinor),
    direction: unread ? null : rawMinor < 0 ? "outflow" : "inflow",
    pending: false,
    currency,
    unparsedReason: unread,
    source: row,
  };
}

function simpleFinEnvelope(account, itemRef, window, transactions) {
  const currency = account.currency, exponent = FINANCIAL_CURRENCY_EXPONENTS[currency];
  const currentMinor = exactMinor(account.balance_decimal, exponent);
  const accountKind = namedAccountKind(account.account_label, currentMinor);
  return {
    ok: true,
    format: PROVIDER,
    signConvention: "simplefin_negative_amount_is_outflow",
    establishedBy: "SimpleFIN Bridge reports signed account deltas; negative leaves the account",
    sourceDocUid: null,
    sourceLabel: feedScopeKey(itemRef) + (exponent === 3 ? SIMPLEFIN_EXACT_MINOR_MARK : ""),
    accounts: [{
      accountKey: accountKey(account.account_ref),
      institution: account.institution_label || "SimpleFIN Bridge",
      label: account.account_label || "Bank account",
      mask: null,
      accountKind,
      balanceRole: balanceRoleFor(accountKind),
      currency,
      externalRef: account.account_ref,
      periodStart: window.start,
      periodEnd: window.end,
      // Plaid and the financial ledger express liabilities as amounts owed;
      // SimpleFIN balances are signed account positions. Transaction deltas
      // keep their provider sign regardless of the account's kind.
      ledgerBalanceMinor: currentMinor === null ? null : balanceRoleFor(accountKind) === "liability" ? -currentMinor : currentMinor,
      providerPositionMinor: currentMinor,
      availableBalanceMinor: exactMinor(account.available_decimal, exponent),
      // Retained staging predates current payload validation. An unknown
      // balance timestamp must never become the requested window's end.
      balanceAsOf: epochDay(account.balance_epoch),
      transactions,
    }],
  };
}

function revokeReviewsStatement(env, tenantId, accountRef, stamp, days) {
  return env.DB.prepare(
    `UPDATE simplefin_coverage_reviews SET revoked_at=? WHERE tenant_id=? AND account_ref=? AND revoked_at IS NULL
      AND EXISTS(SELECT 1 FROM json_each(?) day WHERE day.value IS NULL OR day.value BETWEEN covered_from AND covered_to)`)
    .bind(stamp, tenantId, accountRef, JSON.stringify([...new Set(days)]));
}

async function promoteWindow(env, tenantId, window, stamp, olderRows = null) {
  // A complete but overtaken snapshot stays retryable. Do not let assignment
  // replay apply it over a newer overlapping observation, even in later runs.
  const current = await env.DB.prepare(
    `SELECT 1 AS current FROM simplefin_sync_windows w
      WHERE w.tenant_id=? AND w.item_ref=? AND w.window_start=? AND w.window_end=?
        AND w.staging_revision=? AND ${observationFence()}`,
  ).bind(tenantId, window.item_ref, window.window_start, window.window_end, window.revision).first();
  if (!current) return { promoted: false, superseded: true };
  const accounts = rowsOf(await env.DB.prepare(
    `SELECT s.*,a.account_ref,a.entity_slug
       FROM simplefin_stage_accounts s
       LEFT JOIN simplefin_account_assignments a
         ON a.tenant_id=s.tenant_id AND a.item_ref=s.item_ref
        AND a.provider_account_id=s.provider_account_id
        AND a.connection_id=s.connection_id AND a.source_account_id=s.source_account_id
        AND a.account_ref=s.identity_account_ref
      WHERE s.tenant_id=? AND s.item_ref=? AND s.window_start=? AND s.window_end=? AND s.revision=?
      ORDER BY s.provider_account_id`,
  ).bind(tenantId, window.item_ref, window.window_start, window.window_end, window.revision).all());
  for (const account of accounts) {
    if (!account.account_ref) throw new SimpleFinError('simplefin_account_identity_review_required',409);
    if (!account.entity_slug) return { promoted: false, assignment_required: true };
  }
  // Replacing a listing first closes its old coverage authority. An interrupted
  // chunk must not leave a complete certificate beside only some new rows.
  await revisionBatch(env,tenantId,window,[env.DB.prepare(`UPDATE fin_account_coverage
    SET coverage_status='partial',basis_note='SimpleFIN replacement promotion is pending.'
    WHERE tenant_id=? AND source_feed=? AND superseded_by_id IS NULL
      AND account_slug IN (SELECT 'simplefin-'||substr(a.account_ref,5)
        FROM simplefin_stage_accounts s JOIN simplefin_account_assignments a
          ON a.tenant_id=s.tenant_id AND a.item_ref=s.item_ref AND a.provider_account_id=s.provider_account_id
        WHERE s.tenant_id=? AND s.item_ref=? AND s.window_start=? AND s.window_end=? AND s.revision=?)`)
    .bind(tenantId,feedScopeKey(window.item_ref),tenantId,window.item_ref,window.window_start,window.window_end,window.revision)]);
  let transactions = 0;
  let unread = false;
  const coverage = [], unclear = [], listed = [];
  for (const account of accounts) {
    const transactionRows = rowsOf(await env.DB.prepare(
      `SELECT * FROM simplefin_stage_transactions
        WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=?
          AND provider_account_id=? AND revision=? ORDER BY provider_transaction_id`,
    ).bind(
      tenantId, window.item_ref, window.window_start, window.window_end, account.provider_account_id, window.revision,
    ).all());
    const currency = account.currency;
    // A staged receipt may predate the provider currency validation.
    if (!Object.hasOwn(FINANCIAL_CURRENCY_EXPONENTS, currency)) {
      throw new SimpleFinError("simplefin_currency_unsupported", 502);
    }
    const mapped = transactionRows.map(row => mapSimpleFinRow(row, currency));
    unread ||= mapped.some(row => row.unparsedReason);
    const inventory = await simpleFinTransactionInventory(env, { tenantId,
      accountSlug: accountKey(account.account_ref), sourceFeed: feedScopeKey(window.item_ref) });
    inventory.listed = rowsOf(await env.DB.prepare(`SELECT t.id,t.recorded_at FROM fin_transactions t
      WHERE t.tenant_id=? AND t.account_slug=? AND t.external_id IN (SELECT value FROM json_each(?))`)
      .bind(tenantId, inventory.accountSlug, JSON.stringify(mapped.map(txn => txn.externalId))).all());
    await identifySimpleFinTransactions(mapped, inventory, window);
    const notes = await unclearSimpleFinRows(env, { tenantId, account, inventory, mapped, window, stamp,
      currentMinor: exactMinor(account.balance_decimal, FINANCIAL_CURRENCY_EXPONENTS[currency]),
      older: olderRows?.revision === window.revision ? olderRows.accounts.get(providerAccountKey(account)) : null });
    const leftOut = new Set(notes.filter(note => note.txn).map(note => note.txn));
    const kept = mapped.filter(row => !leftOut.has(row));
    const received = [...kept, ...notes.map(note => note.recovered).filter(Boolean)];
    unclear.push(...notes.map(({ txn, recovered, ...note }) => note));
    listed.push(...kept.filter(row => !row.unparsedReason).map(row => row.uid));
    const envelope = simpleFinEnvelope(account, window.item_ref, { start: window.window_start, end: window.window_end }, received);
    const intent = await simpleFinPromotionIntent(env,{inventory,current:received,accountRef:account.account_ref,window,stamp});
    await revisionBatch(env,tenantId,window,[...intent.statements,
      // An owner's review of a day no longer holds when that day has a row in doubt.
      ...(notes.length ? [revokeReviewsStatement(env,tenantId,account.account_ref,stamp,notes.map(note => note.day))] : [])]);
    const before = intent.before;
    const complete = account.transactions_present === 1 && window.errlist_json === '[]' &&
      mapped.every(row => !row.unparsedReason && row.postedOn >= window.window_start && row.postedOn <= window.window_end);
    const restore = await simpleFinRestoreStatements(env,inventory,new Set(kept.map(r => r.uid)),stamp,
      { current: kept, window, complete });
    if (restore.length) await revisionBatch(env,tenantId,window,restore);
    const plan = prepareBankExportImport(envelope, {
      tenantId,
      entitySlug: account.entity_slug,
      now: stamp,
      origin: { provenance: "feed", sourceFeed: feedScopeKey(window.item_ref) },
      uidForTransaction: (_accountKey, txn) => txn.uid,
    });
    coverage.push({ ...account, account_slug: accountKey(account.account_ref), complete });
    if (!plan.receipt.imported) throw new SimpleFinError("simplefin_promotion_refused", 409);
    await batchInChunks(env, tenantId, window,
      plan.statements.map(([sql, binds]) => env.DB.prepare(sql).bind(...binds)));
    await revisionBatch(env, tenantId, window, [env.DB.prepare(
      `UPDATE fin_transactions SET source_provider='simplefin'
        WHERE tenant_id=? AND source_feed=? AND (source_provider IS NULL OR source_provider='simplefin')`,
    ).bind(tenantId, feedScopeKey(window.item_ref))]);
    const reconciliation = await simpleFinReconciliationPlan(env, { before, current: kept,
      tenantId,itemRef: window.item_ref,accountRef: account.account_ref,
      window: { ...window, provider_account_id: account.provider_account_id },stamp,complete: coverage.at(-1).complete });
    if (reconciliation.statements.length) await revisionBatch(env,tenantId,window,reconciliation.statements);
    const after = await simpleFinTransactionInventory(env,before);
    if (after.json !== before.json) {
      const oldRows = new Map(before.rows.map(row => [row.id,row]));
      const newRows = new Map(after.rows.map(row => [row.id,row]));
      const changedDays = new Set();
      // Locators identify provider occurrences but are not facts the owner reviewed.
      const reviewedFacts = row => row && JSON.stringify({ ...row, locator: undefined });
      for (const id of new Set([...oldRows.keys(),...newRows.keys()])) {
        const old = oldRows.get(id), current = newRows.get(id);
        if (reviewedFacts(old) === reviewedFacts(current)) continue;
        if (old) changedDays.add(old.posted_on);
        if (current) changedDays.add(current.posted_on);
      }
      // Backfill outside a reviewed period cannot change that period's facts.
      // Date corrections invalidate both the old and the new posting periods.
      await revisionBatch(env,tenantId,window,[revokeReviewsStatement(env,tenantId,account.account_ref,stamp,[...changedDays])]);
    }
    transactions += Number(plan.receipt.transactions || 0);
  }
  // Account receipts can exceed one D1 batch. Publish bounded, revision-fenced
  // chunks before the final promotion; staged windows confer no coverage.
  await batchInChunks(env, tenantId, window,
    simpleFinCoverageStatements(env, { tenantId, itemRef: window.item_ref, window, accounts: coverage, stamp }));
  // Usable rows and balances survive, but a missing array or an out-of-window
  // posting is retryable work just like an unread row. An explicit [] is valid.
  if (unread || coverage.some(account => !account.complete))
    return { promoted: false, unread, incomplete: true, transactions, unclear };
  // The current response may omit an account with an older incomplete receipt.
  // Keep that work staged; the atomic promotion guard repeats this decision.
  const listings = await env.DB.prepare(
    `SELECT ${accountListingsCompleteSql()} AS complete FROM simplefin_sync_windows w
      WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND revision=?`,
  ).bind(tenantId, window.item_ref, window.window_start, window.window_end, window.revision).first();
  if (listings?.complete === 0)
    return { promoted: false, unread, incomplete: true, transactions };
  const result = await revisionBatch(env, tenantId, window, [
    env.DB.prepare(
      `UPDATE simplefin_sync_windows SET state='promoted',promoted_at=?
        WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND revision=? AND state='staged'
          AND ${accountListingsCompleteSql("simplefin_sync_windows")}`,
    ).bind(stamp, tenantId, window.item_ref, window.window_start, window.window_end, window.revision),
    // Exact receipt verification and cursor advancement share the same batch;
    // response loss can only leave an already-committed, replay-safe receipt.
    env.DB.prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM simplefin_sync_windows w
         WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=?
           AND revision=? AND staging_revision=? AND state='promoted' AND promoted_at=?
           AND ${accountListingsCompleteSql()})
       THEN 1 ELSE json_extract('simplefin promotion unverified','$') END AS promotion_verified`,
    ).bind(tenantId, window.item_ref, window.window_start, window.window_end, window.revision, window.revision, stamp),
    env.DB.prepare(
      `UPDATE bank_feed_backfill SET state='running',started_at=COALESCE(started_at,?),
          pages_done=pages_done+1,transactions_seen=transactions_seen+?
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(stamp, transactions, tenantId, window.item_ref),
    env.DB.prepare(
      `UPDATE simplefin_connections SET backfill_next=?,updated_at=?
        WHERE tenant_id=? AND item_ref=? AND backfill_next=? AND backfill_next<=backfill_end
          AND EXISTS (SELECT 1 FROM simplefin_sync_windows w
            WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=?
              AND revision=? AND staging_revision=? AND state='promoted' AND errlist_json='[]'
              AND ${accountListingsCompleteSql()})`,
    ).bind(addDays(window.window_end, 1), stamp, tenantId, window.item_ref, window.window_start,
      tenantId, window.item_ref, window.window_start, window.window_end, window.revision, window.revision),
  ]);
  if (rowsOf(result[1])[0]?.promotion_verified !== 1) {
    throw new SimpleFinError("simplefin_promotion_unverified", 503);
  }
  return { promoted: true, transactions, unclear, revision: window.revision, listed };
}

// Only while a difference has been open for a week does the daily request reach
// further back. It stays one request. The usual days are saved as always, and
// the older rows are only read here until every one of them is accounted for.
async function lateReadStart(env, itemRef, window, stamp) {
  const since = window.end === dayOf(stamp) ? await bankDifferenceSince(env, itemRef) : null;
  if (!since || addDays(since, LATE_AFTER_DAYS) > dayOf(stamp)) return null;
  const start = [addDays(since, -LATE_MARGIN_DAYS), addDays(window.end, 1 - LATE_REACH_DAYS)].sort()[1];
  return start < window.start ? start : null;
}

function takeOlderRows(payload, { start, before, revision }) {
  const accounts = new Map();
  for (const account of payload.accounts) {
    const older = [], usual = [], seen = new Set();
    for (const row of account.transactions || []) {
      const day = row && typeof row === "object" && row.id != null && row.pending !== true ? epochDay(row.posted) : null;
      if (!day || day >= before) { usual.push(row); continue; }
      // The older portion bypasses staging. Do not let it bypass validation.
      if (day < start || String(row.id).length > MAX_PROVIDER_ID ||
          (Object.hasOwn(row, "pending") && typeof row.pending !== "boolean")) {
        older.invalid = true;
        continue;
      }
      const key = JSON.stringify([String(row.id), providerFacts(row, account.currency)]);
      if (seen.has(key)) continue;
      seen.add(key);
      older.push(mapSimpleFinRow({ provider_transaction_id: String(row.id), posted_epoch: Number(row.posted),
        transacted_epoch: row.transacted_at != null && Number.isSafeInteger(Number(row.transacted_at)) ? Number(row.transacted_at) : null,
        amount_decimal: row.amount == null ? null : String(row.amount),
        description: row.description == null ? null : String(row.description).slice(0, 500),
        payee: row.payee == null ? null : String(row.payee).slice(0, 300),
        memo: row.memo == null ? null : String(row.memo).slice(0, 500) }, account.currency));
    }
    if (account.transactions) account.transactions = usual;
    older.start = start;
    accounts.set(providerAccountKey({ connection_id: account.conn_id, source_account_id: account.id }), older);
  }
  return { start, revision, accounts };
}

// Decide which row is which across the whole reply before changing any ledger
// row. Every saved payment in these days must still be listed as itself, and
// every other row must be provably new. Then a row is saved only if it explains
// a movement of the bank balance on its own days, to the cent. All of them are
// saved in one step. Whatever stays unexplained stays on show.
async function addLateRows(env, { tenantId, itemRef, window, revision, older, balances, stamp, confirmed }) {
  const notes = [];
  const accounts = rowsOf(await env.DB.prepare(
    `SELECT s.*,a.account_ref,a.entity_slug,b.gap_minor,b.anchor_json,b.unresolved_gap FROM simplefin_stage_accounts s
       JOIN simplefin_account_assignments a ON a.tenant_id=s.tenant_id AND a.item_ref=s.item_ref
        AND a.provider_account_id=s.provider_account_id AND a.connection_id=s.connection_id
        AND a.source_account_id=s.source_account_id AND a.account_ref=s.identity_account_ref
       JOIN bank_balance_checks b ON b.tenant_id=a.tenant_id AND b.item_ref=a.item_ref AND b.account_ref=a.account_ref
        AND b.provider='simplefin' AND (b.unresolved_gap=1 OR b.state='match') AND b.anchor_json IS NOT NULL
      WHERE s.tenant_id=? AND s.item_ref=? AND s.window_start=? AND s.window_end=? AND s.revision=? AND a.entity_slug IS NOT NULL`)
    .bind(tenantId, itemRef, window.start, window.end, revision).all());
  for (const account of accounts) {
    const listedOlder = older.accounts.get(providerAccountKey(account));
    if (!listedOlder?.length || listedOlder.invalid) continue;
    const usual = rowsOf(await env.DB.prepare(`SELECT * FROM simplefin_stage_transactions WHERE tenant_id=? AND item_ref=?
      AND window_start=? AND window_end=? AND provider_account_id=? AND revision=?`)
      .bind(tenantId, itemRef, window.start, window.end, account.provider_account_id, revision).all())
      .map(row => mapSimpleFinRow(row, account.currency));
    const listed = [...listedOlder, ...usual];
    const inventory = await simpleFinTransactionInventory(env, { tenantId,
      accountSlug: accountKey(account.account_ref), sourceFeed: feedScopeKey(itemRef) });
    const lastListed = new Map(rowsOf(await env.DB.prepare(`SELECT id,recorded_at FROM fin_transactions
      WHERE tenant_id=? AND account_slug=?`).bind(tenantId, inventory.accountSlug).all()).map(row => [row.id, dayOf(row.recorded_at)]));
    const openingDay = JSON.parse(account.anchor_json).asOf.slice(0, 10);
    const inDays = row => isLive(row) && row.posted_on >= older.start && row.posted_on <= window.end;
    const unmatched = new Set(inventory.rows.filter(inDays));
    const remaining = listed.filter(txn => {
      const same = [...unmatched].find(row => row.external_id === txn.externalId && row.posted_on === txn.postedOn &&
        signedMinor(row) === signedMinor(txn));
      if (!same) return true;
      unmatched.delete(same);
      confirmed.add(same.txn_uid);
      return false;
    });
    // A wider request includes the other accounts too. Their totals can
    // agree even when an equal payment and refund are missing. Surface the
    // new evidence without importing against another account's difference.
    if (!account.unresolved_gap) {
      for (const txn of remaining.filter(r => !r.unparsedReason && r.postedOn > openingDay && r.postedOn < window.start).slice(0, 5))
        notes.push({ account_ref: account.account_ref, kind: "unplaced", day: txn.postedOn, amount: signedMinor(txn) });
      continue;
    }
    let clear = listed.every(txn => !txn.unparsedReason);
    const added = [], amended = [];
    for (const txn of remaining) {
      const sameId = [...unmatched].filter(row => row.external_id === txn.externalId);
      if (sameId.length) {
        const row = sameId[0], alone = sameId.length === 1 && remaining.filter(next => next.externalId === txn.externalId).length === 1;
        unmatched.delete(row);
        if (alone && !row.protected && row.posted_on === txn.postedOn && row.direction === txn.direction &&
            row.currency === txn.currency && row.description === txn.description && row.payee === txn.payee &&
            row.locator === txn.locator) amended.push({ txn, row });
        // The same reference and amount on another date is one payment here.
        // The saved row stays as it is, so the ledger total does not change.
        else if (!alone || signedMinor(row) !== signedMinor(txn)) clear = false;
        continue;
      }
      if (txn.postedOn <= openingDay) {
        if (signedMinor(txn) === account.gap_minor)
          notes.push({ account_ref: account.account_ref, kind: "before_opening", day: txn.postedOn, amount: signedMinor(txn) });
        continue;
      }
      // An older use of this ID outside these days could be the same payment.
      const elsewhere = inventory.rows.filter(row => row.external_id === txn.externalId && !inDays(row));
      if (txn.postedOn >= window.start || elsewhere.some(row => !isLive(row) || txn.postedOn <= (lastListed.get(row.id) || "9999"))) clear = false;
      added.push(txn);
    }
    // A saved payment that is no longer listed could be any of the new rows.
    if (unmatched.size || amended.length > 1 || added.length + amended.length > LATE_ROW_LIMIT) clear = false;
    if (!added.length && !amended.length) continue;
    // One corrected amount a day keeps each correction tied to its own movement.
    const changes = [...added.map(txn => ({ day: txn.postedOn, signed: signedMinor(txn) })),
      ...amended.slice(0, 1).map(({ txn, row }) => ({ day: txn.postedOn, signed: signedMinor(txn) - signedMinor(row), any: true }))];
    const explained = new Set(clear ? await lateRowsExplained(env, { itemRef, accountRef: account.account_ref, balances, now: stamp, rows: changes }) : []);
    // A subset that happens to fit could just as easily be the wrong set.
    // No entry beyond the rolling window is safe to choose by reply order.
    if (explained.size !== changes.length) explained.clear();
    const late = added.filter((_, index) => explained.has(index)), corrected = explained.has(added.length) ? amended.slice(0, 1) : [];
    notes.push(...added.filter(txn => !late.includes(txn) && txn.postedOn < window.start).slice(0, 3)
      .map(txn => ({ account_ref: account.account_ref, kind: "not_added", day: txn.postedOn, amount: signedMinor(txn) })));
    if (!late.length && !corrected.length) continue;
    for (const txn of late)
      txn.uid = await newTransactionUid(txn, inventory.rows.filter(row => row.external_id === txn.externalId), inventory.accountSlug);
    for (const { txn, row } of corrected) txn.uid = row.txn_uid;
    const rows = [...late, ...corrected.map(({ txn }) => txn)];
    const plan = prepareBankExportImport(simpleFinEnvelope(account, itemRef, { start: older.start, end: window.end }, rows), {
      tenantId, entitySlug: account.entity_slug, now: stamp, origin: { provenance: "feed", sourceFeed: feedScopeKey(itemRef) },
      uidForTransaction: (_accountKey, txn) => txn.uid,
    });
    if (!plan.receipt.imported) continue;
    await env.DB.batch([
      env.DB.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM simplefin_sync_windows w JOIN bank_feed_items i
          ON i.tenant_id=w.tenant_id AND i.item_ref=w.item_ref
        WHERE w.tenant_id=? AND w.item_ref=? AND w.window_start=? AND w.window_end=? AND w.revision=? AND w.staging_revision=w.revision
          AND w.state='promoted' AND w.errlist_json='[]' AND i.removed_at IS NULL AND ${observationFence()})
        THEN 1 ELSE json_extract('simplefin revision superseded','$') END AS revision_guard`)
        .bind(tenantId, itemRef, window.start, window.end, revision),
      simpleFinInventoryGuard(env, inventory),
      ...plan.statements.filter(([sql]) => /^\s*INSERT INTO fin_transactions\b/.test(sql)).map(([sql, binds]) => env.DB.prepare(sql).bind(...binds)),
      env.DB.prepare(`UPDATE fin_transactions SET source_provider='simplefin'
        WHERE tenant_id=? AND source_feed=? AND (source_provider IS NULL OR source_provider='simplefin')`).bind(tenantId, feedScopeKey(itemRef)),
      env.DB.prepare(`UPDATE fin_account_coverage SET coverage_status='partial',basis_note='SimpleFIN listed older rows late. Compare the bank history again.'
        WHERE tenant_id=? AND account_slug=? AND source_feed=? AND superseded_by_id IS NULL`)
        .bind(tenantId, inventory.accountSlug, feedScopeKey(itemRef)),
      revokeReviewsStatement(env, tenantId, account.account_ref, stamp, rows.map(txn => txn.postedOn)),
    ]);
    notes.push(...late.map(txn => ({ account_ref: account.account_ref, kind: "added", day: txn.postedOn, amount: signedMinor(txn) })),
      ...corrected.map(({ txn, row }) => ({ account_ref: account.account_ref, kind: "amended", day: txn.postedOn,
        before: signedMinor(row), amount: signedMinor(txn) })));
  }
  return notes;
}

async function refreshSimpleFinCoverage(env, tenantId, itemRef, stamp) {
  const windows = rowsOf(await env.DB.prepare(`SELECT window_start,window_end,revision,staging_revision,state,errlist_json,
    ${accountListingsCompleteSql()} AS listings_complete
    FROM simplefin_sync_windows w WHERE tenant_id=? AND item_ref=? ORDER BY window_start,window_end`)
    .bind(tenantId,itemRef).all());
  if (!windows.length || windows.some(w => w.state !== 'promoted' || w.revision !== w.staging_revision ||
    w.errlist_json !== '[]' || w.listings_complete !== 1 || !w.revision.startsWith(POSTED_HISTORY_REVISION))) return;
  const accounts = rowsOf(await env.DB.prepare(`SELECT s.account_ref,a.account_slug FROM simplefin_account_assignments s
    JOIN fin_accounts a ON a.tenant_id=s.tenant_id AND a.external_ref=s.account_ref AND a.source_feed=('bank-feed:'||s.item_ref)
    WHERE s.tenant_id=? AND s.item_ref=? AND a.superseded_by_id IS NULL`).bind(tenantId,itemRef).all());
  const guard = env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM bank_feed_items
      WHERE tenant_id=?1 AND item_ref=?2 AND removed_at IS NULL)
    AND (SELECT COUNT(*) FROM simplefin_sync_windows WHERE tenant_id=?1 AND item_ref=?2)=?3
    AND NOT EXISTS(SELECT 1 FROM json_each(?4) e LEFT JOIN simplefin_sync_windows w
      ON w.tenant_id=?1 AND w.item_ref=?2 AND w.window_start=json_extract(e.value,'$.window_start')
        AND w.window_end=json_extract(e.value,'$.window_end')
      WHERE w.revision IS NULL OR w.revision<>json_extract(e.value,'$.revision') OR w.revision<>w.staging_revision
        OR w.state<>'promoted' OR w.errlist_json<>'[]' OR NOT (${accountListingsCompleteSql()}))
    THEN 1 ELSE json_extract('simplefin coverage superseded','$') END AS coverage_guard`)
    .bind(tenantId,itemRef,windows.length,JSON.stringify(windows));
  // Recompute only from explicit bank comparisons. Repeat the exact source
  // fence in each bounded transaction, including assignment-only replays.
  for (let offset=0; offset<accounts.length; offset+=50) await env.DB.batch([guard,
    ...accounts.slice(offset,offset+50).map(account => simpleFinCoverageSummaryStatement(env,
      { tenantId,itemRef,account,stamp })),
  ]);
}

export async function promoteSimpleFinWindows(env, { itemRef = null, now = null, older = null } = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  // Old receipts used a truncated endpoint and may contain completed pending
  // rows. Fail closed before any publication, including assignment-only replay.
  await env.DB.prepare(
    `UPDATE fin_account_coverage SET coverage_status='partial',computed_at=?
      WHERE tenant_id=? AND superseded_by_id IS NULL AND EXISTS (
        SELECT 1 FROM simplefin_sync_windows w WHERE w.tenant_id=fin_account_coverage.tenant_id
          AND fin_account_coverage.source_feed='bank-feed:' || w.item_ref
          AND (? IS NULL OR w.item_ref=?) AND substr(w.revision,1,?)<>?)`,
  ).bind(stamp, tenantId, itemRef, itemRef, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION).run();
  const windows = rowsOf(await env.DB.prepare(
    `SELECT item_ref,window_start,window_end,revision,errlist_json FROM simplefin_sync_windows
      WHERE tenant_id=? AND state='staged' AND revision=staging_revision AND (? IS NULL OR item_ref=?)
        AND substr(revision,1,?)=?
      ORDER BY fetched_at,window_start`,
  ).bind(tenantId, itemRef, itemRef, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION).all());
  const report = [];
  for (const window of windows) report.push(await promoteWindow(env, tenantId, window, stamp, older));
  const items = rowsOf(await env.DB.prepare(
    `SELECT item_ref,backfill_next,backfill_end FROM simplefin_connections
      WHERE tenant_id=? AND (? IS NULL OR item_ref=?)`,
  ).bind(tenantId, itemRef, itemRef).all());
  for (const item of items) {
    await refreshSimpleFinCoverage(env, tenantId, item.item_ref, stamp);
    // An install may already say complete because the earlier promoter skipped
    // an incomplete account. Reopen progress from receipts without cursor edits.
    await env.DB.prepare(
      `UPDATE bank_feed_backfill SET state='running',finished_at=NULL
        WHERE tenant_id=? AND item_ref=? AND EXISTS (
          SELECT 1 FROM simplefin_sync_windows w
          WHERE w.tenant_id=bank_feed_backfill.tenant_id AND w.item_ref=bank_feed_backfill.item_ref
            AND (w.state<>'promoted' OR w.revision<>w.staging_revision OR w.errlist_json<>'[]'
              OR NOT (${accountListingsCompleteSql()})))`,
    ).bind(tenantId, item.item_ref).run();
    if (item.backfill_next <= item.backfill_end) continue;
    // Assignment and maintenance may overlap between the listing and this
    // write. Completion must observe the cursor and pending revisions atomically.
    await env.DB.prepare(
      `UPDATE bank_feed_backfill SET state='complete',finished_at=?
        WHERE tenant_id=? AND item_ref=?
          AND EXISTS (SELECT 1 FROM simplefin_connections c
            WHERE c.tenant_id=bank_feed_backfill.tenant_id AND c.item_ref=bank_feed_backfill.item_ref
              AND c.backfill_next>c.backfill_end)
          AND NOT EXISTS (SELECT 1 FROM simplefin_sync_windows w
            WHERE w.tenant_id=bank_feed_backfill.tenant_id AND w.item_ref=bank_feed_backfill.item_ref
              AND (w.state<>'promoted' OR w.revision<>w.staging_revision OR w.errlist_json<>'[]'
                OR NOT (${accountListingsCompleteSql()})))`,
    ).bind(stamp, tenantId, item.item_ref).run();
  }
  return report;
}

async function reserveRequest(env, tenantId, itemRef, stamp) {
  const day = dayOf(stamp);
  const result = await env.DB.prepare(
    `UPDATE simplefin_connections SET
       requests_today=CASE
         WHEN request_day IS NULL OR request_day<? THEN 1
         ELSE COALESCE(requests_today,0)+1
       END,
       request_day=CASE
         WHEN request_day IS NULL OR request_day<? THEN ?
         ELSE request_day
       END,
       updated_at=?
     WHERE tenant_id=? AND item_ref=?
       AND (request_day IS NULL OR request_day<? OR COALESCE(requests_today,0)<?)
     RETURNING request_day,requests_today`,
  ).bind(day, day, day, stamp, tenantId, itemRef, day, DAILY_REQUEST_LIMIT).first();
  if (!result) throw new SimpleFinError("simplefin_daily_request_limit", 429);
  return result;
}

async function requestWindow(env, tenantId, connection, stamp, currentFirst=false) {
  if (currentFirst) {
    const end=dayOf(stamp);
    return {start:addDays(end,-2),end,backfill:false};
  }
  // Repair the oldest unresolved interval, including pre-versioned receipts.
  // One failed daily pull therefore consumes one bounded retry on a later day;
  // it cannot be silently ignored as the rolling current window moves on.
  const retry = await env.DB.prepare(
    `SELECT window_start,window_end FROM simplefin_sync_windows w
      WHERE tenant_id=? AND item_ref=? AND
        (state<>'promoted' OR revision<>staging_revision OR errlist_json<>'[]' OR substr(revision,1,?)<>?
          OR NOT (${accountListingsCompleteSql()}))
      ORDER BY window_start,window_end LIMIT 1`,
  ).bind(tenantId, connection.item_ref, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION).first();
  if (retry) return { start: retry.window_start, end: retry.window_end,
    backfill: connection.backfill_next === retry.window_start && connection.backfill_next <= connection.backfill_end };
  // Supply useful first-day records before walking older history. This window
  // does not advance the historical cursor; its normal revision and owner
  // assignment receipts still fence promotion. Interrupted first pulls retry.
  if (connection.last_synced_at == null) {
    const end = dayOf(stamp);
    return { start: addDays(end, -(WINDOW_DAYS - 1)), end, backfill: false };
  }
  if (connection.backfill_next <= connection.backfill_end) {
    return {
      start: connection.backfill_next,
      end: [addDays(connection.backfill_next, WINDOW_DAYS - 1), connection.backfill_end].sort()[0],
      backfill: true,
    };
  }
  const end = dayOf(stamp);
  // The rolling refresh is only an overlap, never a progress cursor. Retries,
  // legacy repairs and missed schedules can outlive it. Derive the earliest
  // outstanding day from durable, verified intervals and fetch bounded chunks.
  const history = rowsOf(await env.DB.prepare(
    `SELECT window_start,window_end FROM simplefin_sync_windows w
      WHERE tenant_id=? AND item_ref=? AND state='promoted' AND revision=staging_revision
        AND errlist_json='[]' AND substr(revision,1,?)=? AND ${accountListingsCompleteSql()} ORDER BY window_start,window_end`,
  ).bind(tenantId, connection.item_ref, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION).all());
  let next = connection.backfill_start;
  for (const interval of history) {
    if (interval.window_start > next) break;
    if (interval.window_end >= next) next = addDays(interval.window_end, 1);
  }
  const start = next < addDays(end, -2) ? next : addDays(end, -2);
  return { start, end: [addDays(start, WINDOW_DAYS - 1), end].sort()[0], backfill: false };
}

async function readAccessUrl(env, item) {
  return decryptAccessReference(env, {
    ciphertext: item.access_ciphertext,
    iv: item.access_iv,
    keyVersion: item.key_version,
  });
}

/** Revalidate saved access after the owner repairs sign-in at the provider.
 * This never claims a second item or treats authentication as a money sync.
 */
export async function repairSimpleFinAccess(env, { itemRef, fetchImpl = fetch, now = null } = {}) {
  if (typeof itemRef !== 'string' || !itemRef || itemRef.length > 512) {
    throw new SimpleFinError('simplefin_repair_item_required', 400);
  }
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  const item = await env.DB.prepare(
    `SELECT i.item_ref,i.access_ciphertext,i.access_iv,i.key_version
       FROM bank_feed_items i JOIN simplefin_connections c
         ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
      WHERE i.tenant_id=? AND i.item_ref=? AND i.removed_at IS NULL
        AND i.status IN ('connected','error','reauth_required','permission_revoked')`,
  ).bind(tenantId, itemRef).first();
  if (!item) throw new SimpleFinError('simplefin_repair_item_not_found', 404);
  const reservation = await reserveRequest(env, tenantId, itemRef, stamp);
  let validated;
  try {
    const accessUrl = await readAccessUrl(env, item);
    const endpoint = new URL(accessUrl);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/accounts`;
    endpoint.search = '';
    endpoint.searchParams.set('version', '2');
    // Access verification needs account identities, not another transaction read.
    endpoint.searchParams.set('balances-only', '1');
    const response = await fetchImpl(providerRequest(endpoint.href, 'GET', 'application/json', 'simplefin_pull_request_invalid'));
    if ([401, 403].includes(response.status)) throw new SimpleFinError('simplefin_login_required', 502);
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      throw new SimpleFinError('simplefin_pull_refused', 502);
    }
    validated = validatePayload(JSON.parse(await boundedText(response, MAX_BODY_BYTES)), { accessUrl });
  } catch (error) {
    if (error instanceof SimpleFinError) throw error;
    throw new SimpleFinError('simplefin_pull_unavailable', 502);
  }
  const saved = rowsOf(await env.DB.prepare(
    `SELECT connection_id,source_account_id FROM simplefin_account_assignments WHERE tenant_id=? AND item_ref=?`,
  ).bind(tenantId, itemRef).all());
  const identities = new Set(validated.accounts.map(account => JSON.stringify([account.conn_id ?? '', account.id])));
  if (validated.errlist.length || identities.size !== validated.accounts.length ||
      saved.some(account => account.connection_id === null ||
        !identities.has(JSON.stringify([account.connection_id, account.source_account_id])))) {
    throw new SimpleFinError('simplefin_repair_identity_unverified', 409);
  }
  // A later read, credential replacement or disconnect wins over this request.
  // Fence the entire reactivation batch with the atomic budget reservation.
  const fence = `SELECT 1 FROM bank_feed_items i JOIN simplefin_connections c
    ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
    WHERE i.tenant_id=? AND i.item_ref=? AND i.removed_at IS NULL
      AND i.access_ciphertext=? AND i.access_iv=? AND i.key_version=?
      AND i.status IN ('connected','error','reauth_required','permission_revoked')
      AND c.request_day=? AND c.requests_today=?`;
  try {
    await env.DB.batch([
      env.DB.prepare(`SELECT CASE WHEN EXISTS (${fence}) THEN 1
        ELSE json_extract('simplefin repair superseded','$') END AS repair_guard`)
        .bind(tenantId, itemRef, item.access_ciphertext, item.access_iv, item.key_version,
          reservation.request_day, reservation.requests_today),
      env.DB.prepare(`UPDATE bank_feed_items SET status='connected',status_detail=NULL,last_error_at=NULL
        WHERE tenant_id=? AND item_ref=?`).bind(tenantId, itemRef),
      env.DB.prepare(`UPDATE simplefin_connections SET next_pull_at=?,updated_at=?
        WHERE tenant_id=? AND item_ref=?`).bind(stamp, stamp, tenantId, itemRef),
      // Keep the operational exception and old sync boundary until catch-up.
      bankErrorStatement(env, tenantId, itemRef, stamp, 'BANK_SYNC_PARTIAL'),
    ]);
    const readback = await env.DB.prepare(`SELECT i.status,c.next_pull_at FROM bank_feed_items i
      JOIN simplefin_connections c ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
      WHERE i.tenant_id=? AND i.item_ref=? AND i.removed_at IS NULL
        AND i.access_ciphertext=? AND c.request_day=? AND c.requests_today=?`)
      .bind(tenantId, itemRef, item.access_ciphertext, reservation.request_day, reservation.requests_today).first();
    if (readback?.status !== 'connected' || readback.next_pull_at !== stamp) throw new Error('readback');
  } catch {
    throw new SimpleFinError('simplefin_repair_not_verified', 409);
  }
  return { ok: true, provider: PROVIDER, item_ref: itemRef, health_verified: true, history_kept: true };
}

async function pullWindow(env, connection, item, {
  fetchImpl,
  stamp,
  currentFirst=false,
  scheduled=false,
  usualDays=false,
}) {
  const { tenantId } = tenantReference(env);
  const window = await requestWindow(env, tenantId, connection, stamp,currentFirst);
  // An unavailable optional comparison must not stop the usual daily read.
  let lateStart = null;
  if (!usualDays) {
    try { lateStart = await lateReadStart(env, item.item_ref, window, stamp); }
    catch { /* Keep the normal dates and try the comparison again next time. */ }
  }
  const reservation = await reserveRequest(env, tenantId, item.item_ref, stamp);
  await bankAttemptStatement(env,tenantId,item.item_ref,stamp,scheduled).run();
  const revision = await beginWindowRevision(env, tenantId, item.item_ref, window, stamp, reservation);
  let payload;
  let accessUrl;
  let older = null, rangeRefused = false;
  try {
    accessUrl = await readAccessUrl(env, item);
    const endpoint = new URL(accessUrl);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/accounts`;
    endpoint.search = "";
    endpoint.searchParams.set("version", "2");
    endpoint.searchParams.set("start-date", String(Math.floor(Date.parse(`${lateStart ?? window.start}T00:00:00Z`) / 1000)));
    // The protocol excludes the end instant. Next midnight includes every
    // second of the final day, including transactions at 23:59:59.
    endpoint.searchParams.set("end-date", String(Math.floor(Date.parse(`${addDays(window.end, 1)}T00:00:00Z`) / 1000)));
    const request = providerRequest(endpoint.href, "GET", "application/json", "simplefin_pull_request_invalid");
    const response = await fetchImpl(request);
    if ([401,403].includes(response.status)) throw new SimpleFinError('simplefin_login_required',502);
    if (response.status === 429) throw new SimpleFinError('simplefin_rate_limited',429);
    rangeRefused = [400, 413, 416, 422].includes(response.status);
    if ((response.status >= 300 && response.status < 400) || !response.ok) {
      throw new SimpleFinError("simplefin_pull_refused", 502);
    }
    payload = JSON.parse(await boundedText(response, MAX_BODY_BYTES));
    if (lateStart) {
      validatePayload(payload, { accessUrl, omitRangeAdvisory: true });
      older = takeOlderRows(payload, { start: lateStart, before: window.start, revision });
    }
  } catch (error) {
    // A refused longer read must not cost the owner today's usual update.
    if (lateStart && (rangeRefused || error?.code === "simplefin_response_too_large"))
      return pullWindow(env, connection, item, { fetchImpl, stamp, currentFirst, scheduled, usualDays: true });
    if (error instanceof SimpleFinError) throw error;
    throw new SimpleFinError("simplefin_pull_unavailable", 502);
  }
  const { blockingIssueCount, providerIssues, ...staged } = await stageResponse(env, {
    tenantId,
    itemRef: item.item_ref,
    windowStart: window.start,
    windowEnd: window.end,
    payload,
    accessUrl,
    stamp,
    revision,
  });
  const partial = blockingIssueCount > 0;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE simplefin_connections SET last_errlist_json=?,last_pull_partial=?,updated_at=?
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(JSON.stringify(providerIssues), partial ? 1 : 0, stamp, tenantId, item.item_ref),
    env.DB.prepare(
      `UPDATE bank_feed_items SET last_synced_at=?,status='connected',status_detail=?,last_error_at=NULL
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(
      stamp,
      partial ? `SimpleFIN reported ${blockingIssueCount} issue(s); the history cursor was not advanced.` : null,
      tenantId,
      item.item_ref,
    ),
  ]);
  const promoted = await promoteSimpleFinWindows(env, { itemRef: item.item_ref, now: stamp, older });
  // A provider read can succeed while its account listing or owner assignment
  // still prevents promotion. Only the exact current revision proves a sync.
  const proof={sql:`SELECT 1 AS ok FROM simplefin_sync_windows w
    JOIN bank_feed_items i ON i.tenant_id=w.tenant_id AND i.item_ref=w.item_ref
    WHERE w.tenant_id=? AND w.item_ref=? AND window_start=? AND window_end=?
      AND revision=? AND staging_revision=? AND state='promoted' AND errlist_json='[]'
      AND i.removed_at IS NULL AND i.status IN ('connected','error')
      AND ${accountListingsCompleteSql()}`,binds:[tenantId,item.item_ref,window.start,window.end,revision,revision]};
  const verified=await env.DB.prepare(proof.sql).bind(...proof.binds).first();
  if (!partial && verified && window.end>=dayOf(stamp)) {
    await bankSuccessStatement(env,tenantId,item.item_ref,stamp,window.end,proof,scheduled).run();
  } else if (partial || !verified) {
    await bankErrorStatement(env,tenantId,item.item_ref,stamp,'BANK_SYNC_PARTIAL',scheduled ? PROVIDER : null).run();
  }
  // Reuse this response: no extra SimpleFIN request or daily-budget bypass.
  // Historical slices alone cannot certify the current ledger cut.
  if (window.end >= dayOf(stamp)) {
    const complete = !partial && Boolean(verified), late = promoted.flatMap(result => result.unclear || []);
    const balances = (payload.accounts || []).map(a => ({
      providerAccountId:a.id, connectionId:a.conn_id ?? '', currency:a.currency, positionMinor:bankPositionMinor(a.balance,a.currency),
      asOf:Number.isSafeInteger(a['balance-date']) ? new Date(a['balance-date']*1000).toISOString() : null,
      // This is only a timing clue. Never count a pending amount as posted.
      holds:(a.transactions || []).filter(row => row.pending === true)
        .map(row => exactMinor(row.amount, FINANCIAL_CURRENCY_EXPONENTS[a.currency])).filter(n => n < 0),
    }));
    const listed = new Set(promoted.find(result => result.revision === revision)?.listed);
    if (older && complete) {
      // The rows and their guards share one transaction. A failure saves none of
      // them, and the difference stays on show for the next daily read.
      try {
        late.push(...await addLateRows(env, { tenantId, itemRef:item.item_ref, window, revision, older, balances, stamp, confirmed:listed }));
        if (late.some(note => ['added','amended'].includes(note.kind))) await refreshSimpleFinCoverage(env, tenantId, item.item_ref, stamp);
      } catch { /* The comparison below still runs and still shows the difference. */ }
    }
    try { await recordBankBalanceCheck(env, { itemRef:item.item_ref, provider:PROVIDER, now:stamp, complete, balances, late, listed });
    } catch { /* Optional diagnostic failure must not stop ingestion. Reads disclose missing proof. */ }
  } else {
    const late = promoted.flatMap(result => result.unclear || []);
    if (late.length) await noteUnclearRows(env, { itemRef:item.item_ref, late, now:stamp });
  }
  return { ...window, ...staged, errlist: providerIssues.map(issue => issue.text), partial };
}

/** Run a bounded history slice, plus at most one current pull on a daily wake. */
export async function runSimpleFinMaintenance(env, {
  fetchImpl = fetch,
  now = null,
  maxItems = 3,
  maxRequestsPerItem = DEFAULT_REQUESTS_PER_RUN,
  daily = false,
  scheduled = false,
} = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  if (env.VECTOR_DRAIN_MODE==='paused-for-upgrade') return {provider:PROVIDER,ran:0,items:[],paused:true};
  await reconcileBankFeedHealth(env,stamp);
  // The shared Worker timer can tick every minute. Its daily safety net must
  // not bypass tomorrow's due time every fifteen minutes after a healthy pull.
  // Missing/stale success still gets the bounded retry; errors keep backoff.
  const connections = rowsOf(await env.DB.prepare(
    `SELECT c.*,i.access_ciphertext,i.access_iv,i.key_version,i.status,i.last_synced_at,h.last_successful_sync_at
       FROM simplefin_connections c
       JOIN bank_feed_items i ON i.tenant_id=c.tenant_id AND i.item_ref=c.item_ref
      LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
      WHERE c.tenant_id=?1 AND (c.next_pull_at<=?2 OR (?4 AND i.status='connected' AND h.last_error_code IS NULL
        AND (h.last_attempt_at IS NULL OR h.last_attempt_at<=?5)
        AND (?6=0 OR h.last_successful_sync_at IS NULL OR h.last_successful_sync_at<=?7))) AND i.removed_at IS NULL
        AND i.status IN ('connected','error')
      ORDER BY c.next_pull_at,c.item_ref LIMIT ?3`,
  ).bind(tenantId, stamp, Math.max(1, Math.min(Number(maxItems) || 1, 3)),daily ? 1:0,
    new Date(Date.parse(stamp)-15*60_000).toISOString(), scheduled ? 1 : 0,
    new Date(Date.parse(stamp)-BANK_SYNC_SECONDS*1_000).toISOString()).all());
  const report = [];
  for (const connection of connections) {
    const pulls = [];
    const limit = Math.max(1, Math.min(Number(maxRequestsPerItem) || 1, DEFAULT_REQUESTS_PER_RUN));
    let current = { ...connection };
    try {
      let currentPartial = false;
      if (daily && connection.last_synced_at) {
        const next = await requestWindow(env, tenantId, current, stamp);
        // Daily and timer wakes reserve a separate current slot when this
        // slice owes history. Ordinary recovery keeps its exact interval and
        // request bound. Every slot still uses the durable daily reservation.
        if (current.backfill_next <= current.backfill_end || next.end < dayOf(stamp)) {
          const pulled = await pullWindow(env, current, connection, { fetchImpl, stamp, currentFirst: true, scheduled });
          pulls.push(pulled);
          currentPartial = pulled.partial;
          current.last_synced_at = stamp;
          const persisted = await env.DB.prepare(
            `SELECT backfill_next FROM simplefin_connections WHERE tenant_id=? AND item_ref=?`,
          ).bind(tenantId, connection.item_ref).first();
          if (persisted) current.backfill_next = persisted.backfill_next;
        }
      }
      for (let request = 0; !currentPartial && request < limit; request++) {
        const pulled = await pullWindow(env, current, connection, { fetchImpl, stamp, scheduled });
        pulls.push(pulled);
        if (pulled.partial || !pulled.backfill) break;
        const persisted = await env.DB.prepare(
          `SELECT backfill_next FROM simplefin_connections WHERE tenant_id=? AND item_ref=?`,
        ).bind(tenantId, connection.item_ref).first();
        if (!persisted || persisted.backfill_next <= pulled.end) break;
        current.backfill_next = persisted.backfill_next;
        if (current.backfill_next > current.backfill_end) break;
      }
      await env.DB.prepare(
        `UPDATE simplefin_connections SET next_pull_at=?,updated_at=? WHERE tenant_id=? AND item_ref=?`,
      ).bind(tomorrow(stamp), stamp, tenantId, connection.item_ref).run();
      report.push({ item_ref: connection.item_ref, ok: true, partial: pulls.some((row) => row.partial), pulls });
    } catch (error) {
      const code = error instanceof SimpleFinError ? error.code : "simplefin_pull_unavailable";
      await env.DB.batch([
        bankErrorStatement(env,tenantId,connection.item_ref,stamp,code,scheduled ? PROVIDER : null),
        env.DB.prepare(
          `UPDATE bank_feed_items SET status=CASE WHEN ?='simplefin_login_required' THEN 'reauth_required' ELSE 'error' END,status_detail=?,last_error_at=?
            WHERE tenant_id=? AND item_ref=?`,
        ).bind(code, {
          simplefin_login_required: "Your bank needs you to sign in again.",
          simplefin_rate_limited: "SimpleFIN's request limit was reached. Your history is kept; the next daily sync will retry.",
          simplefin_daily_request_limit: "SimpleFIN's daily request limit was reached. Your history is kept; the next daily sync will retry.",
          simplefin_pending_response_unsupported: "SimpleFIN returned pending items in a posted-only response. This pull was refused; completed history will be retried.",
          simplefin_currency_unsupported: "SimpleFIN returned a currency that this Brain does not support. The pull did not advance history.",
        }[code] ?? "SimpleFIN could not be read on the last attempt.", stamp, tenantId, connection.item_ref),
        env.DB.prepare(
          `UPDATE simplefin_connections SET next_pull_at=?,updated_at=? WHERE tenant_id=? AND item_ref=?`,
        ).bind(tomorrow(stamp), stamp, tenantId, connection.item_ref),
      ]);
      try { await recordBankBalanceCheck(env, { itemRef:connection.item_ref,provider:PROVIDER,now:stamp,complete:false }); } catch {}
      report.push({ item_ref: connection.item_ref, ok: false, code });
    }
  }
  const health=await reconcileBankFeedHealth(env,stamp);
  return { provider: PROVIDER, ran: report.length, items: report, health_attention:health?.needs_attention || 0 };
}

export async function simpleFinOwnerAccountStatus(env) {
  const { tenantId } = tenantReference(env);
  const accounts = rowsOf(await env.DB.prepare(
    `SELECT a.account_ref,a.item_ref,a.account_label,a.institution_label,a.currency,a.entity_slug,
            e.display_label,e.legal_name,f.account_slug,f.account_kind,f.balance_role,
            ${accountKindReviewSql('f')} AS account_kind_review_json,c.coverage_status,c.covered_from,c.covered_to
       FROM simplefin_account_assignments a
       JOIN bank_feed_items i ON i.tenant_id=a.tenant_id AND i.item_ref=a.item_ref
        AND i.removed_at IS NULL
       LEFT JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
        AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
       LEFT JOIN fin_accounts f ON f.tenant_id=a.tenant_id AND f.external_ref=a.account_ref AND f.superseded_by_id IS NULL
       LEFT JOIN fin_account_coverage c ON c.tenant_id=f.tenant_id AND c.account_slug=f.account_slug AND c.superseded_by_id IS NULL
      WHERE a.tenant_id=? ORDER BY a.institution_label,a.account_label,a.account_ref`,
  ).bind(tenantId).all());
  const shaped = await Promise.all(accounts.map(applyAccountKindReview).map(async (row) => ({
    account_ref: row.account_ref,
    connection_ref: await bankConnectionRef(tenantId, row.item_ref),
    masked_identifier: row.account_label || "Bank account",
    institution_label: row.institution_label || "SimpleFIN Bridge",
    currency: row.currency,
    account_slug: row.account_slug || null,
    account_kind: row.account_kind || null,
    account_kind_review: row.account_kind_review || null,
    coverage: { status:row.coverage_status || null,from:row.covered_from || null,to:row.covered_to || null },
    assignment: row.entity_slug && row.legal_name ? {
      state: "assigned",
      entity_slug: row.entity_slug,
      entity_label: row.display_label || row.legal_name,
    } : { state: "required" },
  })));
  const missing = shaped.filter((row) => row.assignment.state !== "assigned").length;
  return {
    provider: PROVIDER,
    state: shaped.length === 0 ? "discovering" : missing ? "assignment_required" : "current",
    accounts: shaped,
    summary: { total: shaped.length, assignment_required: missing },
  };
}

export async function assignSimpleFinAccountEntity(env, body, { now = null } = {}) {
  const { tenantId } = tenantReference(env);
  const requestId = String(body?.request_id || "");
  const account = String(body?.account_ref || "");
  const entity = String(body?.entity_slug || "");
  if (!REQUEST_ID.test(requestId) || !/^sfa_[0-9a-f]{32}$/.test(account) || !ENTITY_SLUG.test(entity)) {
    throw new SimpleFinError("simplefin_account_assignment_invalid", 400);
  }
  const prior = await env.DB.prepare(
    `SELECT account_ref,entity_slug,response_json FROM simplefin_assignment_requests
      WHERE tenant_id=? AND request_id=?`,
  ).bind(tenantId, requestId).first();
  if (prior) {
    if (prior.account_ref !== account || prior.entity_slug !== entity) {
      throw new SimpleFinError("request_id_conflict", 409);
    }
    return { status: 200, body: { ...JSON.parse(prior.response_json), replayed: true } };
  }
  const assignment = await env.DB.prepare(
    `SELECT item_ref,provider_account_id,entity_slug FROM simplefin_account_assignments
      WHERE tenant_id=? AND account_ref=?`,
  ).bind(tenantId, account).first();
  if (!assignment) throw new SimpleFinError("simplefin_account_not_found", 404);
  const owner = await env.DB.prepare(
    `SELECT entity_slug FROM fin_entities WHERE tenant_id=? AND entity_slug=?
      AND superseded_by_id IS NULL AND status='active' AND relationship='owned'`,
  ).bind(tenantId, entity).first();
  if (!owner) throw new SimpleFinError("entity_not_owned", 403);
  if (assignment.entity_slug && assignment.entity_slug !== entity) {
    throw new SimpleFinError("bank_account_reassignment_requires_review", 409);
  }
  const response = { ok: true, changed: assignment.entity_slug !== entity, account_ref: account, entity_slug: entity };
  const stamp = stampOf(now);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE simplefin_account_assignments SET entity_slug=?,assigned_at=?
        WHERE tenant_id=? AND account_ref=? AND (entity_slug IS NULL OR entity_slug=?)`,
    ).bind(entity, stamp, tenantId, account, entity),
    env.DB.prepare(
      `INSERT INTO simplefin_assignment_requests
         (tenant_id,request_id,account_ref,entity_slug,response_json,created_at)
       VALUES (?,?,?,?,?,?)`,
    ).bind(tenantId, requestId, account, entity, JSON.stringify(response), stamp),
  ]);
  await promoteSimpleFinWindows(env, { itemRef: assignment.item_ref, now: stamp });
  return { status: response.changed ? 201 : 200, body: response };
}

export async function simpleFinFeedStatus(env, {now=null}={}) {
  const health=await bankHealthMap(env,stampOf(now));
  const { tenantId } = tenantReference(env);
  const rows = rowsOf(await env.DB.prepare(
    `SELECT i.item_ref,i.institution_label,i.status,i.status_detail,i.connected_at,i.last_synced_at,
            b.state AS history_state,b.pages_done,b.transactions_seen,b.unread_lines,
            c.backfill_next,c.backfill_end,c.next_pull_at,c.request_day,c.requests_today,
            c.last_errlist_json,c.last_pull_partial,
            (SELECT COUNT(*) FROM simplefin_account_assignments a
               LEFT JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
                AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
              WHERE a.tenant_id=i.tenant_id AND a.item_ref=i.item_ref AND e.entity_slug IS NULL)
              AS accounts_needing_owner
       FROM bank_feed_items i
       JOIN simplefin_connections c ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
       LEFT JOIN bank_feed_backfill b ON b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
      WHERE i.tenant_id=? AND i.removed_at IS NULL ORDER BY i.connected_at`,
  ).bind(tenantId).all());
  const connections = rows.map((row) => {
    let issues;
    try {
      // A legacy string has lost its provider code and redaction provenance.
      // Only the exact advisory on a non-partial legacy pull is recognizable.
      issues = boundedProviderIssues([JSON.parse(row.last_errlist_json || "[]")], entry =>
        entry?.kind === "advisory" && typeof entry.text === "string" ||
        row.last_pull_partial !== 1 && typeof entry === "string" && isRangeAdvisory(entry));
    } catch {
      issues = [{ kind: "blocking", text: "SimpleFIN status could not be read safely." }];
    }
    return {
      item_ref: row.item_ref,
      institution_label: row.institution_label || "SimpleFIN Bridge",
      provider: PROVIDER,
      status: row.status,
      status_detail: row.status_detail,
      connected_at: row.connected_at,
      last_synced_at: row.last_synced_at,
      health:health.get(row.item_ref),
      status_line:health.get(row.item_ref)?.status_line,
      next_pull_at: row.next_pull_at,
      provider_errors: issues.map(issue => issue.text),
      provider_issues: issues,
      accounts_needing_owner: Number(row.accounts_needing_owner || 0),
      request_budget: { day: row.request_day || null, used: Number(row.requests_today || 0), limit: DAILY_REQUEST_LIMIT },
      history: {
        state: row.history_state || "queued",
        pages_done: Number(row.pages_done || 0),
        transactions_seen: Number(row.transactions_seen || 0),
        unread_lines: Number(row.unread_lines || 0),
        backfill_complete: row.backfill_next > row.backfill_end,
        partial: row.last_pull_partial === 1,
      },
    };
  });
  return {
    configured: true,
    provider: PROVIDER,
    environment: "production",
    connections,
    needs_attention: connections.filter((row) =>
      row.health?.state !== "healthy" || row.status !== "connected" || row.accounts_needing_owner > 0 ||
      row.provider_issues.some(issue => issue.kind === "blocking")),
  };
}

export async function disconnectSimpleFinConnection(env, itemRef, { now = null } = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  const item = await env.DB.prepare(
    `SELECT item_ref FROM bank_feed_items WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL`,
  ).bind(tenantId, itemRef).first();
  if (!item) throw new SimpleFinError("simplefin_connection_not_found", 404);
  const sealed = await encryptAccessReference(env, `disconnected:${crypto.randomUUID()}`, {
    keyVersion: BANK_ACCESS_WRAPPING_KEY_VERSION,
  });
  await env.DB.prepare(
    `UPDATE bank_feed_items SET access_ciphertext=?,access_iv=?,key_version=?,status='removed',
        status_detail='Disconnected locally. Cancel provider access in SimpleFIN Bridge.',removed_at=?
      WHERE tenant_id=? AND item_ref=?`,
  ).bind(sealed.ciphertext, sealed.iv, sealed.keyVersion, stamp, tenantId, itemRef).run();
  return { ok: true, provider: PROVIDER, history_kept: true, provider_cancellation_required: true };
}

/** Owner-only setup and account-assignment page. No provider script is loaded. */
export function simpleFinConnectPageHtml(_config, { ownerEntityCount = null } = {}) {
  const open = ownerEntityCount === 0 ? " open" : "";
  const csp = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect SimpleFIN</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1.25rem;color:#202124}h1{font-size:1.55rem;margin-bottom:.4rem}h2{font-size:1.15rem}p{color:#444}.panel{margin:1.5rem 0;border:1px solid #d7dce1;border-radius:.8rem;padding:1rem}.note{font-size:.92rem;color:#62676d}.err{color:#9b1c1c}.ok{color:#285c35}.account{border-top:1px solid #eee;padding:1rem 0}.account:first-child{border-top:0}button,input,select{font:inherit;padding:.7rem;border-radius:.55rem;box-sizing:border-box}input{width:100%;border:1px solid #999}button{border:0;background:#1f2937;color:#fff;cursor:pointer}button:disabled{opacity:.55}.assign{display:flex;gap:.6rem;flex-wrap:wrap}.assign select{min-width:14rem}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:36rem){body{margin:1.5rem auto}.assign>*{width:100%}}</style></head><body>
<h1>Connect SimpleFIN Bridge</h1>
<p>SimpleFIN reads account balances and transactions. It cannot move money. Financial Brain never receives your bank password or verification code.</p>
<p class="note">Daily bank checks run in your Cloudflare account, even when this computer is off.</p>
<section id="claim-panel" class="panel"><h2>1. Claim this Brain's connection</h2>
<p class="note">In SimpleFIN Bridge, link the banks you want, then create a one-time Setup Token. Paste it here. It goes straight from this page to your own Brain and is not saved.</p>
<form id="claim"><label for="token">One-time Setup Token</label><br><input id="token" type="password" autocomplete="off" required maxlength="8192">
<p><button id="claim-button" type="submit">Claim connection</button></p></form><p id="claim-status" role="status" aria-live="polite"></p></section>
<section id="repair-panel" class="panel" hidden><h2>Repair this saved connection</h2>
<p>Sign in to SimpleFIN Bridge and correct the bank connection there. Then check it here. Your saved accounts, owner choices and history stay in place.</p>
<button id="repair-button" type="button">Check repaired connection</button><p id="repair-status" role="status" aria-live="polite"></p></section>
<section class="panel"><h2>2. Choose where each account belongs</h2>
<p class="note">SimpleFIN does not reliably label account types, so new accounts are not counted as cash or debt until that information is separately reviewed.</p>
<details id="entity-details"${open}><summary>Add a person, household, or business</summary>
<form id="entity-create"><p><label for="entity-name">Name</label><br><input id="entity-name" maxlength="120" required autocomplete="off"></p>
<p><label for="entity-kind">What is it?</label><br><select id="entity-kind"><option value="business">Business</option><option value="person">Person</option><option value="household">Household</option><option value="trust">Trust</option><option value="property">Property</option><option value="investment">Investment</option></select></p>
<button type="submit">Save this choice</button><p id="entity-status" role="status" aria-live="polite"></p></form></details>
<p id="account-status" role="status" aria-live="polite">Checking for accounts…</p><div id="accounts"></div><p><button id="refresh" type="button">Check again</button></p></section>
<section class="panel"><h2>3. Review account types and bank dates</h2>
<p>After assigning every account, confirm its type below. Then compare the full transaction list in your bank for the dates you want to ask about, including transfers and repayments. Matching balances alone is not enough. SimpleFIN supplies a subset and cannot certify complete history.</p><div id="reviews"></div><p id="review-status" role="status" aria-live="polite"></p></section>
<section class="panel"><h2>Connection status</h2><div id="connections" aria-live="polite">Checking status…</div></section>
<p><a href="/app?view=banks">Back to Banks</a></p>
<script>
const byId=(id)=>document.getElementById(id);const headers={"Content-Type":"application/json","X-Brain-App":"1"};
async function request(path,init){const response=await fetch(path,{credentials:"same-origin",...init,headers});const body=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(body.code||"This step did not finish.");error.code=body.code;throw error}return body}
const get=(path)=>request(path,{method:"GET"});const post=(path,body)=>request(path,{method:"POST",body:JSON.stringify(body||{})});
const repairParams=new URLSearchParams(window.location.search),repairMode=repairParams.get("mode")==="reauthorise",repairItem=repairParams.get("item_ref");
if(repairMode){byId("claim-panel").hidden=true;byId("repair-panel").hidden=false;byId("repair-button").disabled=!repairItem;document.querySelector("h1").textContent="Repair SimpleFIN connection";if(!repairItem)byId("repair-status").textContent="Choose Repair connection from the saved bank first."}
byId("repair-button").onclick=async()=>{const button=byId("repair-button"),status=byId("repair-status");button.disabled=true;status.textContent="Checking saved access…";try{await post("/api/bank-feed/simplefin/repair",{item_ref:repairItem});status.textContent="Sign-in checked. The next sync will catch up your saved accounts. Your history stays in place.";status.className="ok";await loadConnections()}catch(error){status.textContent=error.code==="simplefin_login_required"?"Your bank still needs you to sign in. Correct the connection in SimpleFIN Bridge, then check again.":"Saved access could not be verified. Reference code: "+error.code;status.className="err"}finally{button.disabled=false}};
function node(tag,text,kind){const value=document.createElement(tag);if(text!=null)value.textContent=String(text);if(kind)value.className=kind;return value}
function providerMessage(value){return typeof value==="string"?value:value&&typeof value.text==="string"?value.text:"SimpleFIN reported an issue without readable details."}
async function entities(){const data=await post("/api/fin/snapshot",{sections:["entities"]});return Array.isArray(data.entities)?data.entities.filter((entry)=>entry&&entry.status==="active"&&entry.relationship==="owned"):[]}

function reviewAccounts(accounts){const root=byId("reviews");root.replaceChildren();for(const account of accounts){if(!account.account_slug)continue;const card=node("article",null,"account");card.append(node("h3",account.masked_identifier));const typeLabel=node("label","Account type"),kind=node("select");typeLabel.append(kind);for(const [value,label] of [["checking","Checking"],["savings","Savings"],["card","Credit card"],["loan","Loan"],["line_of_credit","Line of credit"]]){const option=node("option",label);option.value=value;kind.append(option)}kind.value=account.account_kind_review&&account.account_kind_review.state==="current"?account.account_kind:"";const typeButton=node("button","Preview account type");typeButton.type="button";let typePlan=null;kind.onchange=()=>{typePlan=null;typeButton.textContent="Preview account type"};typeButton.onclick=async()=>{try{const base={action:"kind",account_slug:account.account_slug,kind:kind.value};if(!typePlan){typePlan=await post("/api/bank-feed/simplefin/review",{...base,dry_run:true});if(typePlan.blocked)throw new Error();typeButton.textContent="Confirm "+kind.options[kind.selectedIndex].textContent}else{await post("/api/bank-feed/simplefin/review",{...base,dry_run:false,approve:typePlan.plan_hash});await loadAccounts()}}catch{byId("review-status").textContent="The type review could not be saved. Preview again.";typePlan=null}};card.append(typeLabel,typeButton);
const fromLabel=node("label","Bank history from"),from=node("input"),toLabel=node("label"," through"),to=node("input");from.type=to.type="date";fromLabel.append(from);toLabel.append(to);const checkLabel=node("label"," I compared the full bank history for these dates and the saved ledger agrees."),check=node("input");check.type="checkbox";check.style.width="auto";checkLabel.prepend(check);const button=node("button","Preview bank dates"),detail=node("p",null,"note");button.type="button";let plan=null;const reset=()=>{plan=null;button.textContent="Preview bank dates";detail.textContent=""};from.onchange=to.onchange=reset;button.onclick=async()=>{try{const base={action:"coverage",account_ref:account.account_ref,from:from.value,to:to.value};if(!plan){plan=await post("/api/bank-feed/simplefin/review",{...base,dry_run:true});if(plan.blocked){detail.textContent="These dates are not ready. Finish the pull and resolve unread or uncertain transactions first.";plan=null;return}detail.textContent=plan.transaction_count+" saved transactions for "+plan.from+" through "+plan.to+". Compare the complete bank list before confirming.";button.textContent="Confirm compared bank dates"}else{if(!check.checked){detail.textContent="Compare the full bank history and check the confirmation first.";return}await post("/api/bank-feed/simplefin/review",{...base,dry_run:false,approve:plan.plan_hash,confirm_source_comparison:true});byId("review-status").textContent="Bank dates confirmed. You can ask covered-period questions.";await loadAccounts()}}catch{detail.textContent="The bank-date review changed or could not be verified. Preview again.";plan=null}};card.append(node("p",account.coverage&&account.coverage.status==="complete"?"Reviewed bank dates: "+account.coverage.from+" through "+account.coverage.to:"Bank history needs a date review."),fromLabel,toLabel,checkLabel,button,detail);root.append(card)}}

async function loadAccounts(){const status=byId("account-status");try{const values=await Promise.all([get("/api/bank-feed/accounts"),entities()]);const data=values[0],owners=values[1];reviewAccounts(data.accounts||[]);const root=byId("accounts");root.replaceChildren();if(!owners.length)byId("entity-details").open=true;for(const account of data.accounts||[]){const card=node("article",null,"account");card.append(node("h3",account.masked_identifier||"Bank account"));card.append(node("p",account.institution_label||"SimpleFIN Bridge","note"));if(account.assignment&&account.assignment.state==="assigned"){card.append(node("p","Assigned to "+(account.assignment.entity_label||"the selected owner")+"."))}else if(!owners.length){card.append(node("p","Add an owner first, then choose where this account belongs.","note"))}else{const row=node("div",null,"assign"),select=node("select"),button=node("button","Assign account");select.append(node("option","Choose an owner"));select.options[0].value="";for(const owner of owners){const option=node("option",owner.label||owner.legal_name||owner.entity_slug);option.value=owner.entity_slug;select.append(option)}button.type="button";button.onclick=async()=>{if(!select.value){status.textContent="Choose an owner first.";return}button.disabled=true;try{await post("/api/bank-feed/accounts/assign",{request_id:crypto.randomUUID(),account_ref:account.account_ref,entity_slug:select.value});await loadAccounts();await loadConnections()}catch(error){status.textContent="Could not save that choice. Reference code: "+error.code}finally{button.disabled=false}};row.append(select,button);card.append(row)}root.append(card)}const missing=data.summary&&Number(data.summary.assignment_required||0);status.textContent=!data.accounts||!data.accounts.length?"No accounts have arrived yet. The scheduled pull may take a few minutes.":missing?missing+" account(s) still need an owner choice.":"Every discovered account has an owner choice."}catch(error){status.textContent="The account list is unavailable. Reference code: "+error.code;status.className="err"}}
async function loadConnections(){const root=byId("connections");try{const data=await get("/api/bank-feed/status");root.replaceChildren();if(!data.connections||!data.connections.length){root.append(node("p","No SimpleFIN connection is saved yet."));return}for(const connection of data.connections){const card=node("div",null,"account");card.append(node("h3",connection.institution_label||"SimpleFIN Bridge"));card.append(node("p",connection.last_synced_at?"Last pull: "+connection.last_synced_at:"Waiting for the first scheduled pull."));if(connection.health?.cloud_sync_line)card.append(node("p",connection.health.cloud_sync_line,"note"));if((connection.status==="error"||connection.status==="reauth_required")&&connection.status_detail)card.append(node("p",connection.status_detail,"err"));for(const issue of connection.provider_issues||connection.provider_errors||[])card.append(node("p",providerMessage(issue),issue.kind==="advisory"?"note":"err"));if(connection.accounts_needing_owner)card.append(node("p",connection.accounts_needing_owner+" account(s) need an owner choice.","note"));card.append(node("p","Provider requests today: "+connection.request_budget.used+" of "+connection.request_budget.limit+".","note"));root.append(card)}}catch(error){root.replaceChildren(node("p","Connection status is unavailable. Reference code: "+error.code,"err"))}}
byId("claim").onsubmit=async(event)=>{event.preventDefault();const field=byId("token"),button=byId("claim-button"),status=byId("claim-status");button.disabled=true;status.textContent="Claiming this one-time token…";try{await post("/api/bank-feed/simplefin/claim",{request_id:crypto.randomUUID(),setup_token:field.value});field.value="";status.textContent="Connection saved and encrypted. The scheduled pull will discover accounts.";status.className="ok";await loadConnections()}catch(error){field.value="";status.textContent=error.code==="simplefin_claim_outcome_unknown"?"The one-time claim may have succeeded, but the result could not be confirmed. Do not retry this token. Create a new Setup Token in SimpleFIN Bridge after reviewing saved connections.":"The connection was not claimed. Reference code: "+error.code;status.className="err"}finally{button.disabled=false}};
byId("entity-create").onsubmit=async(event)=>{event.preventDefault();const name=byId("entity-name").value.trim(),status=byId("entity-status");if(!name)return;const stem=name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,45)||"entity";try{await post("/api/owner/entities/create",{request_id:crypto.randomUUID(),entity_slug:stem+"-"+crypto.randomUUID().slice(0,8),legal_name:name,kind:byId("entity-kind").value});byId("entity-name").value="";status.textContent="Saved.";await loadAccounts()}catch(error){status.textContent="Could not save that owner. Reference code: "+error.code}};
byId("refresh").onclick=()=>{loadAccounts();loadConnections()};loadAccounts();loadConnections();
</script></body></html>`;
  return { html, csp };
}
