import { bankFailureCode, bankFailureEvent } from './help-bank-codes.js';
import { providerHelpCode } from './help-provider-diagnostics.js';
import { recordBankBalanceCheck, bankPositionMinor, reserveBankBalanceCheck } from './bank-balance-tie-out.js';
import { BANK_SYNC_SECONDS, bankAttemptStatement, bankSuccessStatement, bankErrorStatement, bankHealthMap, reconcileBankFeedHealth } from './bank-feed-health.js';
import { SIMPLEFIN_NO_ANSWER, SIMPLEFIN_PAYMENT_LINE, simpleFinGaveNoAnswer, simpleFinNoAnswerLine } from './cloud-sync-status.js';
import { accountKindReviewSql, applyAccountKindReview } from "./fin-account-kinds.js";
import { balanceRoleFor, prepareBankExportImport } from "./fin-import.js";
import { canonicalFinancialJson } from "./financial-snapshot-contract.js";
import { FINANCIAL_CURRENCY_EXPONENTS } from "./financial-money.js";
import { ownerMoneyDay } from "./money-format.js";
import { SIMPLEFIN_EXACT_MINOR_MARK } from "./simplefin-minor-unit-evidence.js";
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from "./bank-feed-profiles.js";
import { bankConnectionRef } from "./bank-connection-ref.js";
import { BANK_SIGN_IN_ISSUE, UNSHOWN_ISSUE, bankLinkAnswers, banksNotReached } from "./bank-link-answers.js";
import { simpleFinCoverageStatements, simpleFinCoverageSummaryStatement } from "./simplefin-ledger.js";
import { simpleFinInventoryGuard, simpleFinTransactionInventory, simpleFinRestoreStatements, simpleFinReconciliationPlan, simpleFinPromotionIntent } from "./simplefin-reconciliation.js";
import {
  BANK_ACCESS_WRAPPING_KEY_VERSION,
  decryptAccessReference,
  encryptAccessReference,
  feedScopeKey,
  tenantReference,
} from "./bank-feed.js";

const PROVIDER = "simplefin";
const BACKFILL_DAYS = 730;
// SimpleFIN recommends at most 45 days for one request and says that a longer one may be cut.
// A cut answer looks complete, so days would be missing without a word. No request is longer.
const WINDOW_DAYS = 45;
const FIRST_DAYS = 90;
const RANGE_ADVISORY = "Requested date range exceeds recommended range of 45 days. In the future, this may be capped.";
const PROVIDER_ISSUE_LIMIT = 25;
const UNREADABLE_ISSUE = "SimpleFIN reported an issue without readable details.";
const DEFAULT_REQUESTS_PER_RUN = 3;
const DAILY_REQUEST_LIMIT = 24;
// This evidence version proves exclusive full-day requests and posted-only
// reconciliation. An arbitrary older revision is never coverage authority.
export const POSTED_HISTORY_REVISION = SIMPLEFIN_POSTED_HISTORY_REVISION;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,128}$/;
const ENTITY_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class SimpleFinError extends Error {
  constructor(code, status = 502, http = undefined) {
    super(code);
    this.name = "SimpleFinError";
    this.code = code;
    this.status = status;
    // The number of SimpleFIN's own answer, never its text or address.
    if (http) this.http = http;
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

async function boundedText(response, maxBytes, signal) {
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
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", stop, {once:true});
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
    signal?.removeEventListener("abort", stop);
    if (size > maxBytes) stop();
    reader.releaseLock();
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
    // A Worker sends no name of its own, and some servers refuse a request without one.
    const headers = { Accept: accept, "User-Agent": "FinancialBrain" };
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

const SAFE_ISSUES = new Set([RANGE_ADVISORY, 'The response was capped.',
  'Requested date range exceeds recommended range of 45 days. The response was capped.',
  'The institution is refreshing. Try again later.', 'Reconnect the credit institution to resume updates.',
  'Access denied', 'Too many requests', BANK_SIGN_IN_ISSUE, UNSHOWN_ISSUE, UNREADABLE_ISSUE]);

function safeIssueText(entry, secretFragments) {
  let safe = typeof entry === "string" ? entry
    : entry?.msg === RANGE_ADVISORY && typeof entry.text === "string" ? entry.text
    : typeof entry?.msg === "string" ? entry.msg
      : typeof entry?.text === "string" ? entry.text : UNREADABLE_ISSUE;
  // Provider messages can contain private data even without URL or token syntax.
  // Classify the raw entry separately, then keep only reviewed fixed guidance.
  if (!SAFE_ISSUES.has(safe.trim()) || safe === UNREADABLE_ISSUE) {
    // A saved advisory may already have had access fragments removed.
    if (safe.includes('[access reference removed]')) return '[access reference removed]';
    // The protocol's code for a bank login that no longer works says what the hidden words said.
    if (entry?.code === 'con.auth') return BANK_SIGN_IN_ISSUE;
    // An older pull saved objects as text: there is no message to look up.
    return !safe.trim() || safe === UNREADABLE_ISSUE || safe.includes('[object Object]') ? UNREADABLE_ISSUE : UNSHOWN_ISSUE;
  }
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
  // Both the current list and the deprecated list can carry blocking issues. The same words in both are one issue.
  const errlist = payload.errlist ?? [], errors = payload.errors ?? [];
  const told = new Set(Array.isArray(errlist) ? errlist.map(entry => entry?.msg).filter(msg => typeof msg === "string") : []);
  const providerIssues = boundedProviderIssues([errlist, Array.isArray(errors) ? errors.filter(entry => !told.has(entry)) : errors],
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

// A window that holds only the missed days of some accounts says so in its revision. It never
// counts as a read of the whole link, and the other accounts are not asked for it.
const MISSED_MARK = ":missed";
const missedWindowSql = `substr(staging_revision,-${MISSED_MARK.length})='${MISSED_MARK}'`;

async function beginWindowRevision(env, tenantId, itemRef, window, stamp, reservation, part = null) {
  // The atomic budget reservation supplies a connection-wide observation order,
  // including same-clock and cross-midnight pulls. '~' sorts after older UUID
  // receipts. Random IDs and response arrival times never decide precedence.
  const revision = `${POSTED_HISTORY_REVISION}~${reservation.request_day}:${String(reservation.requests_today).padStart(2, "0")}:${
    part === null ? crypto.randomUUID() : `~${String(part).padStart(3, "0")}:${crypto.randomUUID()}${MISSED_MARK}`}`;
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
    const transactionIds = new Set();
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
      revision, Array.isArray(account.transactions) && !account[INCOMPLETE_PARTS] ? 1 : 0,connectionId,account.id,ref,
    ));
    for (const transaction of account.transactions || []) {
      if (!transaction || typeof transaction !== "object" || transaction.id == null ||
          String(transaction.id).length > 128 || transactionIds.has(String(transaction.id))) {
        throw new SimpleFinError("simplefin_response_invalid", 502);
      }
      transactionIds.add(String(transaction.id));
      if (Object.hasOwn(transaction, "pending") && typeof transaction.pending !== "boolean") {
        throw new SimpleFinError("simplefin_response_invalid", 502);
      }
      // We request posted history (no pending=1). Some providers still return
      // pending entries, including posted=0 and changing IDs. Never turn them
      // into completed money; the later posted event is imported normally.
      if (transaction.pending === true) continue;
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
        tenantId, itemRef, windowStart, windowEnd, storageKey, String(transaction.id),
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
  await Promise.all(current.map(async txn => {
    const sameId = byId.get(txn.externalId) || [];
    const candidates = sameId.filter(row =>
      row.currency === txn.currency && row.description === txn.description);
    // Older ledger rows can carry the exact amount and direction without a raw amount.
    const sameSignedAmount = row => row.amount_minor === txn.amountMinor && row.direction === txn.direction;
    const exact = candidates.find(row => row.posted_on === txn.postedOn && sameSignedAmount(row));
    if (exact) {
      txn.uid = exact.txn_uid;
      return;
    }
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
      txn.uid = corrections[0].txn_uid;
      return;
    }
    // Staging admits one incoming row per account and provider ID, so no other
    // incoming row can claim this match when the bank edits the text or date.
    const amountMatches = sameId.filter(row => row.superseded_by_id === null && row.removed_at === null &&
      row.currency === txn.currency && txn.amountMinor !== null && sameSignedAmount(row));
    if (amountMatches.length === 1 && !outsideListing(amountMatches[0])) {
      txn.uid = amountMatches[0].txn_uid;
      return;
    }
    const facts = [txn.externalId, txn.postedOn, txn.rawAmountMinor, txn.currency, txn.description];
    const uid = `${inventory.accountSlug}:event:${await sha256Hex(JSON.stringify(facts))}`;
    // A corrected row can still own the UID derived from its original facts.
    txn.uid = uid;
    for (let suffix = 1; sameId.some(row => row.txn_uid === txn.uid); suffix++)
      txn.uid = `${uid}:${suffix}`;
  }));
}

// A changed reference can be a replay even when it would exactly close a
// difference. Keep the observation outside the book until both references
// are present together. Never use a balance to decide identity.
async function checkReferences(env, inventory, account, window, listed, stamp, { late = false, missed = false, heldByFile = () => false } = {}) {
  const { tenantId, accountSlug, sourceFeed } = inventory;
  const known = new Set(inventory.rows.map(r => r.txn_uid));
  const fresh = listed.filter(t => !known.has(t.uid) && !t.unparsedReason && t.amountMinor);
  const held = new Set(), before = [], after = [];
  if (!fresh.length) return { held, before, after };
  const present = new Set(listed.map(t => t.uid));
  const absent = inventory.rows.filter(r => !present.has(r.txn_uid) && !r.pending && !r.removed_at && !r.superseded_by_id);
  // A disconnected book remains readable. A new item can therefore
  // repeat old money even though none of its source IDs survived.
  const peers = rowsOf(await env.DB.prepare(`SELECT t.posted_on,t.currency,t.direction,t.amount_minor
    FROM fin_transactions t
    WHERE t.tenant_id=?1 AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
      AND t.posted_on BETWEEN date(?2,'-3 days') AND date(?3,'+3 days')
      AND ((t.account_slug=?4 AND t.source_provider IS NULL AND t.provenance<>'feed')
        OR t.account_slug IN (SELECT 'simplefin-'||substr(a.account_ref,5)
          FROM simplefin_account_assignments a JOIN bank_feed_items i USING(tenant_id,item_ref)
          WHERE a.tenant_id=?1 AND a.entity_slug=?5 AND i.removed_at IS NOT NULL))`)
    .bind(tenantId,window.window_start,window.window_end,accountSlug,account.entity_slug).all());
  const open = new Set(rowsOf(await env.DB.prepare(`SELECT exception_uid FROM fin_exceptions
    WHERE tenant_id=? AND txn_account_slug=? AND source_feed=? AND resolved_at IS NULL
      AND exception_uid GLOB 'bank-reference:*'`).bind(tenantId,accountSlug,sourceFeed).all()).map(r => r.exception_uid));
  // Older payments may have aged out of a truncated listing. Keep the
  // established seven-day boundary for recurring payments on a long read.
  const oldest = late && listed.map(t => t.postedOn).sort()[0];
  const questions = [], resolved = [];
  for (const t of fresh) {
    const reviewId = async () => 'bank-reference:' + await sha256Hex(JSON.stringify([accountSlug,t.externalId]));
    const ref = open.size ? await reviewId() : null;
    const same = r => r.amount_minor === t.amountMinor && r.direction === t.direction && r.currency === t.currency;
    const near = r => r.posted_on >= addDays(t.postedOn,-3) && r.posted_on <= addDays(t.postedOn,3);
    // Keep a one-to-one replacement available to the existing review
    // path. Its exact staging evidence must agree, including missing
    // timestamps. A posting time alone needs a previously reviewed row.
    const shape = r => r.posted_on === t.postedOn && r.description === t.description && r.payee === t.payee;
    const candidates = late ? [] : absent.filter(r => same(r) && shape(r));
    const prior = candidates.length === 1 && candidates[0];
    let proposal = false;
    if (prior && !prior.protected && prior.basis_state === 'confirmed' && !open.has(ref) &&
        prior.posted_on >= window.window_start && prior.posted_on <= window.window_end &&
        listed.filter(row => row.postedOn === t.postedOn && row.rawAmountMinor === t.rawAmountMinor &&
          row.description === t.description && row.payee === t.payee).length === 1) {
      const previous = await env.DB.prepare(`SELECT posted_epoch,transacted_epoch,description,payee,memo,
        EXISTS(SELECT 1 FROM simplefin_coverage_reviews r WHERE r.tenant_id=?1 AND r.account_ref=?5
          AND r.revoked_at IS NULL AND ?6 BETWEEN r.covered_from AND r.covered_to
          AND EXISTS(SELECT 1 FROM json_each(r.transactions_json) e WHERE json_extract(e.value,'$[0]')=?7)) AS reviewed
        FROM simplefin_stage_transactions WHERE tenant_id=?1 AND item_ref=?2 AND provider_account_id=?3
          AND provider_transaction_id=?4 ORDER BY window_end DESC LIMIT 1`)
        .bind(tenantId,window.item_ref,account.provider_account_id,prior.external_id,account.account_ref,t.postedOn,prior.id).first();
      proposal = previous && (previous.transacted_epoch != null || previous.reviewed === 1) &&
        ['posted_epoch','transacted_epoch','description','payee','memo'].every(k => previous[k] === t.source[k]);
    }
    const conflict = absent.some(r => {
      if (!same(r) || (proposal && r === prior)) return false;
      if (open.has(ref)) return true;
      if (r.posted_on < window.window_start || r.posted_on > window.window_end) return late && near(r);
      // Few days of a hole were saved before. A payment that comes back every week or month is not one of them.
      if (missed) return near(r);
      return !late || r.posted_on >= oldest || r.posted_on > addDays(t.postedOn,-7);
    });
    const replay = conflict || peers.some(r => same(r) && near(r));
    // The late reader already excludes a linked file's part of the gap.
    // Show that observation too without deducting the same amount twice.
    if (replay || heldByFile(t)) {
      if (replay) held.add(t);
      questions.push([ref ?? await reviewId(),t.postedOn,t.amountMinor,t.currency,t.direction]);
    } else if (open.has(ref)) resolved.push([ref,t.uid]);
  }
  if (questions.length) before.push(env.DB.prepare(`INSERT INTO fin_exceptions
    (tenant_id,exception_uid,entity_slug,kind,issue,txn_account_slug,txn_date,amount_minor,currency,
     first_seen,provenance,source_feed,basis_state,recorded_at)
    SELECT ?1,json_extract(value,'$[0]'),?2,'possible_duplicate',
      CASE json_extract(value,'$[4]') WHEN 'inflow' THEN 'Check repeated deposit' ELSE 'Check repeated payment' END,
      ?3,json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),?4,'feed',?5,'proposed',?6
    FROM json_each(?7) WHERE 1 ON CONFLICT(tenant_id,exception_uid) DO UPDATE SET
      txn_date=excluded.txn_date,amount_minor=excluded.amount_minor,currency=excluded.currency,issue=excluded.issue,
      resolved_at=NULL,resolution=NULL,recorded_at=excluded.recorded_at`)
    .bind(tenantId,account.entity_slug,accountSlug,dayOf(stamp),sourceFeed,stamp,JSON.stringify(questions)));
  if (resolved.length) after.push(env.DB.prepare(`UPDATE fin_exceptions SET resolved_at=?,resolution='Separate posting listed'
    WHERE tenant_id=? AND txn_account_slug=? AND resolved_at IS NULL AND exception_uid IN
      (SELECT json_extract(j.value,'$[0]') FROM json_each(?) j JOIN fin_transactions t
        ON t.tenant_id=fin_exceptions.tenant_id AND t.account_slug=fin_exceptions.txn_account_slug
        AND t.txn_uid=json_extract(j.value,'$[1]') AND t.removed_at IS NULL AND t.superseded_by_id IS NULL)`)
    .bind(dayOf(stamp),tenantId,accountSlug,JSON.stringify(resolved)));
  return { held, before, after };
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

async function promoteWindow(env, tenantId, window, stamp, passOver = false) {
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
  const coverage = [];
  for (const account of accounts) {
    const transactionRows = rowsOf(await env.DB.prepare(
      `SELECT * FROM simplefin_stage_transactions
        WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=?
          AND provider_account_id=? AND revision=? ORDER BY provider_transaction_id`,
    ).bind(
      tenantId, window.item_ref, window.window_start, window.window_end, account.provider_account_id, window.revision,
    ).all());
    const currency = account.currency;
    const exponent = FINANCIAL_CURRENCY_EXPONENTS[currency];
    // A staged receipt may predate the provider currency validation.
    if (!Object.hasOwn(FINANCIAL_CURRENCY_EXPONENTS, currency)) {
      throw new SimpleFinError("simplefin_currency_unsupported", 502);
    }
    const currentMinor = exactMinor(account.balance_decimal, exponent);
    const availableMinor = exactMinor(account.available_decimal, exponent);
    const accountKind = namedAccountKind(account.account_label, currentMinor);
    let mapped = transactionRows.map((row) => {
      const rawMinor = exactMinor(row.amount_decimal, exponent);
      // An occurrence timestamp does not establish the date of posting.
      const postedOn = epochDay(row.posted_epoch);
      const unread = rawMinor === null
        ? "the amount SimpleFIN reported could not be represented exactly in supported minor units"
        : postedOn === null
          ? "SimpleFIN reported no usable posting date"
          : null;
      return {
        locator: `simplefin/transaction/${row.transacted_epoch || row.posted_epoch || 'undated'}/${row.provider_transaction_id}`,
        externalId: row.provider_transaction_id,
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
    });
    unread ||= mapped.some(row => row.unparsedReason);
    const envelope = {
      ok: true,
      format: PROVIDER,
      signConvention: "simplefin_negative_amount_is_outflow",
      establishedBy: "SimpleFIN Bridge reports signed account deltas; negative leaves the account",
      sourceDocUid: null,
      sourceLabel: feedScopeKey(window.item_ref) + (exponent === 3 ? SIMPLEFIN_EXACT_MINOR_MARK : ""),
      accounts: [{
        accountKey: accountKey(account.account_ref),
        institution: account.institution_label || "SimpleFIN Bridge",
        label: account.account_label || "Bank account",
        mask: null,
        accountKind,
        balanceRole: balanceRoleFor(accountKind),
        currency,
        externalRef: account.account_ref,
        periodStart: window.window_start,
        periodEnd: window.window_end,
        // Plaid and the financial ledger express liabilities as amounts owed;
        // SimpleFIN balances are signed account positions. Transaction deltas
        // keep their provider sign regardless of the account's kind.
        ledgerBalanceMinor: currentMinor === null ? null : balanceRoleFor(accountKind) === "liability" ? -currentMinor : currentMinor,
        providerPositionMinor: currentMinor,
        availableBalanceMinor: availableMinor,
        // Retained staging predates current payload validation. An unknown
        // balance timestamp must never become the requested window's end.
        balanceAsOf: epochDay(account.balance_epoch),
        transactions: mapped,
      }],
    };
    const inventory = await simpleFinTransactionInventory(env, { tenantId,
      accountSlug: accountKey(account.account_ref), sourceFeed: feedScopeKey(window.item_ref),
      from: window.window_start, to: window.window_end, ids: JSON.stringify(mapped.map(row => row.externalId)) });
    await identifySimpleFinTransactions(mapped, inventory, window);
    const intent = await simpleFinPromotionIntent(env,{inventory,current:mapped,accountRef:account.account_ref,window,stamp});
    const review = await checkReferences(env,inventory,account,window,mapped,stamp,{ missed: window.revision.endsWith(MISSED_MARK) });
    await revisionBatch(env,tenantId,window,[...intent.statements,...review.before]);
    const before = intent.before;
    const complete = account.transactions_present === 1 && window.errlist_json === '[]' &&
      mapped.every(row => !row.unparsedReason && row.postedOn >= window.window_start && row.postedOn <= window.window_end);
    mapped = envelope.accounts[0].transactions = mapped.filter(t => !review.held.has(t));
    const restore = await simpleFinRestoreStatements(env,inventory,new Set(mapped.map(r => r.uid)),stamp,
      { current: mapped, window, complete });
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
    if (review.after.length) await revisionBatch(env,tenantId,window,review.after);
    const reconciliation = await simpleFinReconciliationPlan(env, { before, current: mapped,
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
      await revisionBatch(env,tenantId,window,[env.DB.prepare(
        `UPDATE simplefin_coverage_reviews SET revoked_at=? WHERE tenant_id=? AND account_ref=? AND revoked_at IS NULL
          AND EXISTS(SELECT 1 FROM json_each(?) day WHERE day.value IS NULL OR day.value BETWEEN covered_from AND covered_to)`)
        .bind(stamp,tenantId,account.account_ref,JSON.stringify([...changedDays]))]);
    }
    transactions += Number(plan.receipt.transactions || 0);
  }
  // Account receipts can exceed one D1 batch. Publish bounded, revision-fenced
  // chunks before the final promotion; staged windows confer no coverage.
  await batchInChunks(env, tenantId, window,
    simpleFinCoverageStatements(env, { tenantId, itemRef: window.item_ref, window, accounts: coverage, stamp }));
  // Usable rows and balances survive, but a missing array or an out-of-window
  // posting is retryable work just like an unread row. An explicit [] is valid.
  if (unread || coverage.some(account => !account.complete)) {
    // Only a named bank did not answer. The other banks' payments are saved above, so their history may go on.
    // The warning stays on this window: it is asked again when that bank answers, and certifies nothing until then.
    if (passOver) await revisionBatch(env, tenantId, window, [
      env.DB.prepare(`UPDATE simplefin_connections SET backfill_next=?,updated_at=?
        WHERE tenant_id=? AND item_ref=? AND backfill_next=? AND backfill_next<=backfill_end`)
        .bind(addDays(window.window_end, 1), stamp, tenantId, window.item_ref, window.window_start),
      env.DB.prepare(`UPDATE simplefin_sync_windows SET state='promoted',promoted_at=?
        WHERE tenant_id=? AND item_ref=? AND window_start=? AND window_end=? AND revision=? AND errlist_json<>'[]'`)
        .bind(stamp, tenantId, window.item_ref, window.window_start, window.window_end, window.revision),
    ]);
    return { promoted: false, unread, incomplete: true, transactions };
  }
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
  return { promoted: true, transactions };
}

async function refreshSimpleFinCoverage(env, tenantId, itemRef, stamp, accountRef = null) {
  const windows = rowsOf(await env.DB.prepare(`SELECT window_start,window_end,revision,staging_revision,state,errlist_json,
    ${accountListingsCompleteSql()} AS listings_complete
    FROM simplefin_sync_windows w WHERE tenant_id=? AND item_ref=? ORDER BY window_start,window_end`)
    .bind(tenantId,itemRef).all());
  if (!windows.length || windows.some(w => w.state !== 'promoted' || w.revision !== w.staging_revision ||
    w.errlist_json !== '[]' || w.listings_complete !== 1 || !w.revision.startsWith(POSTED_HISTORY_REVISION))) return;
  const accounts = rowsOf(await env.DB.prepare(`SELECT s.account_ref,a.account_slug FROM simplefin_account_assignments s
    JOIN fin_accounts a ON a.tenant_id=s.tenant_id AND a.external_ref=s.account_ref AND a.source_feed=('bank-feed:'||s.item_ref)
    WHERE s.tenant_id=? AND s.item_ref=? AND a.superseded_by_id IS NULL AND (? IS NULL OR s.account_ref=?)`)
    .bind(tenantId,itemRef,accountRef,accountRef).all());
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

export async function promoteSimpleFinWindows(env, { itemRef = null, now = null, passOver = null } = {}) {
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
  for (const window of windows) report.push(await promoteWindow(env, tenantId, window, stamp, window.revision === passOver));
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

/** Every warning names its bank or account, and another bank on this link has answered.
 * The protocol gives conn_id and account_id only for an error of that connection or account. */
function otherBanksAnswered({ accounts, errlist = [], errors = [] }) {
  if (!Array.isArray(errlist) || !Array.isArray(errors)) return false;
  const named = errlist.filter(entry => [entry?.conn_id, entry?.account_id].some(id => typeof id === "string" && id));
  if (!named.length) return false;
  const told = new Set(named.map(entry => entry.msg).filter(msg => typeof msg === "string" && msg));
  if ([...errlist, ...errors].some(entry => !named.includes(entry) && !isRangeAdvisory(entry) &&
    !told.has(typeof entry === "string" ? entry : entry?.msg))) return false;
  const waiting = new Set(named.flatMap(entry => [entry.conn_id, entry.account_id]));
  return accounts.some(account => Array.isArray(account.transactions) && !account[INCOMPLETE_PARTS] &&
    !waiting.has(account.conn_id ?? "") && !waiting.has(account.id));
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
    `WITH oldest AS (SELECT window_start,window_end FROM simplefin_sync_windows w
      WHERE tenant_id=? AND item_ref=? AND NOT (${missedWindowSql}) AND
        (state<>'promoted' OR revision<>staging_revision OR errlist_json<>'[]' OR substr(revision,1,?)<>?
          OR NOT (${accountListingsCompleteSql()}))
      ORDER BY window_start,window_end LIMIT 1)
      SELECT oldest.*, w.state='promoted' AND w.errlist_json<>'[]' AS passed
      FROM oldest JOIN simplefin_sync_windows w USING (window_start,window_end)
      WHERE w.tenant_id=? AND w.item_ref=?`,
  ).bind(tenantId, connection.item_ref, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION, tenantId, connection.item_ref).first();
  if (retry) return { start: retry.window_start, end: retry.window_end, again: true, passed: Boolean(retry.passed),
    backfill: connection.backfill_next === retry.window_start && connection.backfill_next <= connection.backfill_end };
  // Supply useful first-day records before walking older history. This window
  // does not advance the historical cursor; its normal revision and owner
  // assignment receipts still fence promotion. Interrupted first pulls retry.
  if (connection.last_synced_at == null) {
    const end = dayOf(stamp);
    return { start: addDays(end, -(FIRST_DAYS - 1)), end, backfill: false };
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
      WHERE tenant_id=? AND item_ref=? AND state='promoted' AND revision=staging_revision AND NOT (${missedWindowSql})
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

/** The requests for one window, the newest last. The first days, and a window that an
 * earlier version left open, are longer than one request may be. */
function windowParts({ start, end }) {
  const parts = [];
  for (let to = end; to >= start; to = addDays(parts[0].start, -1))
    parts.unshift({ start: [start, addDays(to, 1 - WINDOW_DAYS)].sort()[1], end: to });
  return parts;
}

const INCOMPLETE_PARTS = Symbol("incomplete SimpleFIN listing");

/** The parts of one window as one answer. The balances come from the newest part. An account
 * that a part leaves out, or shows without its payments, stays incomplete and is asked again. */
function joinParts(answers) {
  if (answers.length === 1) return answers[0];
  const expect = (sound) => { if (!sound) throw new SimpleFinError("simplefin_response_invalid", 502); };
  const parts = answers.map((answer) => {
    // Each part alone keeps the rules for an answer: an account once, and each of its payments once.
    const { accounts } = validatePayload(answer);
    const part = new Map(accounts.map(account => [JSON.stringify([account.conn_id ?? "", account.id]), account]));
    expect(part.size === accounts.length);
    for (const { transactions = [] } of accounts) expect(new Set(transactions.map(row => String(row?.id))).size === transactions.length);
    return part;
  });
  const accounts = [...new Map(parts.flatMap(part => [...part]))].map(([key, { transactions, ...newest }]) => {
    const shown = parts.map(part => part.get(key));
    expect(shown.every(account => !account || account.currency === newest.currency));
    // Keep returned rows, without certifying the missing interval.
    for (const [i, account] of shown.entries()) if (!Array.isArray(account?.transactions)) {
      newest[INCOMPLETE_PARTS] = true;
      shown[i] = { transactions: [] };
    }
    // A payment on the border may be in both parts and counts once. The same reference
    // with other facts stays twice here, and staging refuses it.
    const rows = new Map(shown.flatMap(account => account.transactions).map(row => [canonicalFinancialJson(row), row]));
    return { ...newest, transactions: [...rows.values()] };
  });
  const list = name => answers.flatMap(answer => Array.isArray(answer[name]) ? answer[name] : []);
  return { accounts, errlist: list("errlist"), errors: list("errors"), connections: list("connections") };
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
    if ([401, 403].includes(response.status)) throw new SimpleFinError('simplefin_login_required', 502, response.status);
    if (response.status === 402) throw new SimpleFinError('simplefin_payment_required', 502, response.status);
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      throw new SimpleFinError('simplefin_pull_refused', 502, response.status);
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
  daily=false,
  scheduled=false,
  room=Infinity,
  historyFirst=false,
}) {
  const { tenantId } = tenantReference(env);
  const window = historyFirst
    ? { start: connection.backfill_next, end: [addDays(connection.backfill_next, WINDOW_DAYS - 1), connection.backfill_end].sort()[0], backfill: true }
    : await requestWindow(env, tenantId, connection, stamp,currentFirst);
  const parts = windowParts(window);
  if (parts.length > room) return null;
  const reservation = await reserveRequest(env, tenantId, item.item_ref, stamp);
  await bankAttemptStatement(env,tenantId,item.item_ref,stamp,scheduled).run();
  const revision = await beginWindowRevision(env, tenantId, item.item_ref, window, stamp, reservation);
  const answers = [];
  let accessUrl, httpStatus;
  let asked = false;
  try {
    accessUrl = await readAccessUrl(env, item);
    for (const part of parts) {
      asked = false;
      httpStatus = undefined;
      if (answers.length) await reserveRequest(env, tenantId, item.item_ref, stamp);
      const endpoint = new URL(accessUrl);
      endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/accounts`;
      endpoint.search = "";
      endpoint.searchParams.set("version", "2");
      endpoint.searchParams.set("start-date", String(Math.floor(Date.parse(`${part.start}T00:00:00Z`) / 1000)));
      // The protocol excludes the end instant. Next midnight includes every
      // second of the final day, including transactions at 23:59:59.
      endpoint.searchParams.set("end-date", String(Math.floor(Date.parse(`${addDays(part.end, 1)}T00:00:00Z`) / 1000)));
      const request = providerRequest(endpoint.href, "GET", "application/json", "simplefin_pull_request_invalid");
      asked = true;
      // One deadline for headers and body of each part. Retain the existing
      // retry schedule while recording the timeout separately for Help.
      const controller = new AbortController();
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const failure = new SimpleFinError('simplefin_pull_unavailable', 504, httpStatus);
          failure.causeCode = 'timeout';
          reject(failure);
          controller.abort();
        }, 10_000);
      });
      try {
        const response = await Promise.race([fetchImpl(new Request(request, { signal: controller.signal })), deadline]);
        httpStatus = response.status;
        if ([401,403].includes(response.status)) throw new SimpleFinError('simplefin_login_required',502,response.status);
        if (response.status === 402) throw new SimpleFinError('simplefin_payment_required',502,response.status);
        if (response.status === 429) throw new SimpleFinError('simplefin_rate_limited',429,response.status);
        if ((response.status >= 300 && response.status < 400) || !response.ok) {
          throw new SimpleFinError("simplefin_pull_refused", 502, response.status);
        }
        answers.push(JSON.parse(await Promise.race([boundedText(response, MAX_BODY_BYTES, controller.signal), deadline])));
      } finally { clearTimeout(timer); }
    }
  } catch (error) {
    // Before the request the trouble is the Brain's own, not SimpleFIN's.
    if (error instanceof SimpleFinError || !asked) throw error;
    // Keep the existing retry policy and record a more specific cause separately.
    const failure = new SimpleFinError("simplefin_pull_unavailable", 502, httpStatus);
    failure.causeCode = error instanceof SyntaxError ? "simplefin_response_invalid" :
      httpStatus ? "response_read_error" : "simplefin_pull_unavailable";
    throw failure;
  }
  const payload = joinParts(answers);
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
  const others = partial && otherBanksAnswered(payload);
  // Which bank did not answer is kept with the warning, so that the others are not called late with it.
  const silent = partial ? banksNotReached(payload, { advisory: isRangeAdvisory,
    answered: account => Array.isArray(account.transactions) && !account[INCOMPLETE_PARTS] }) : null;
  // A sign-in that no bank could be named for is kept too, when no saved sentence says it: only the fact, never the provider's words.
  const signIn = partial && !silent && (payload.errlist ?? []).some(entry => entry?.code === 'con.auth') &&
    !providerIssues.some(issue => issue.text === BANK_SIGN_IN_ISSUE);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE simplefin_connections SET last_errlist_json=?,last_pull_partial=?,updated_at=?
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(JSON.stringify(silent ? providerIssues.map((issue, n) => n ? issue : { ...issue, banks: silent })
      : signIn ? providerIssues.map((issue, n) => n ? issue : { ...issue, sign_in: true }) : providerIssues),
      partial ? 1 : 0, stamp, tenantId, item.item_ref),
    env.DB.prepare(
      // Attempts have their own health receipt. The money tools use this
      // date as a successful sync, including for a first connection.
      `UPDATE bank_feed_items SET last_synced_at=CASE WHEN ?=1 THEN last_synced_at ELSE ? END,
        status='connected',status_detail=?,last_error_at=NULL
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(
      partial ? 1 : 0, stamp,
      partial ? `SimpleFIN reported ${blockingIssueCount} issue(s)${others ? "" : "; the history cursor was not advanced"}.` : null,
      tenantId,
      item.item_ref,
    ),
  ]);
  await promoteSimpleFinWindows(env, { itemRef: item.item_ref, now: stamp, passOver: others && window.backfill ? revision : null });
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
    const issue = [payload.errlist, payload.errors].filter(Array.isArray).flat()
      .find(entry => !isRangeAdvisory(entry) && providerHelpCode(PROVIDER,entry?.code));
    await env.DB.batch([
      bankErrorStatement(env,tenantId,item.item_ref,stamp,'BANK_SYNC_PARTIAL',scheduled ? PROVIDER : null),
      bankFailureEvent(env,tenantId,stamp,PROVIDER,providerHelpCode(PROVIDER,issue?.code) ?? 'BANK_SYNC_PARTIAL',httpStatus),
    ]);
  }
  // An account that is back gets its missed days before its balance is compared.
  if ((currentFirst || daily) && connection.last_synced_at && window.end === dayOf(stamp)) {
    try { await addMissedDays(env, { tenantId, itemRef: item.item_ref, partial, stamp, fetchImpl }); }
    catch { /* The usual read has done its work. The next day asks again. */ }
  }
  // Reuse this response: no extra SimpleFIN request or daily-budget bypass.
  // Historical slices alone cannot certify the current ledger cut.
  if (window.end >= dayOf(stamp)) {
    try { await recordBankBalanceCheck(env, { itemRef:item.item_ref, provider:PROVIDER, now:stamp,
      complete:!partial && Boolean(verified), balances:(payload.accounts || []).map(a => ({
        providerAccountId:a.id, connectionId:a.conn_id ?? '', currency:a.currency, positionMinor:bankPositionMinor(a.balance,a.currency),
        asOf:Number.isSafeInteger(a['balance-date']) ? new Date(a['balance-date']*1000).toISOString() : null,
      })) }); } catch { /* Optional diagnostic failure must not stop ingestion. Reads disclose missing proof. */ }
  }
  return { ...window, ...staged, errlist: providerIssues.map(issue => issue.text), partial, others, verified: Boolean(verified) };
}

/* ------------------------------------------------------ days an account missed */

/** A link can answer without one of its accounts, for days or for good. The other accounts cover
 * those dates, so the link's own progress cannot show the hole. Only an account that answered today
 * can fill it: one that left the link changes nothing, and the usual read of the others stays as short
 * as ever. A read on the last day of a window does not prove the rest of that day. While another bank
 * still waits for its owner no window is complete: then an answer that lists the account is enough. */
async function missedDays(env, tenantId, itemRef, partial, stamp) {
  return rowsOf(await env.DB.prepare(`WITH answers AS (
      SELECT r.account_ref,a.connection_id,a.source_account_id,r.window_start,r.window_end,
        CASE WHEN r.window_end>=substr(w.fetched_at,1,10) THEN date(w.fetched_at,'-1 day') ELSE r.window_end END AS through
      FROM simplefin_account_windows r
      JOIN simplefin_sync_windows w USING (tenant_id,item_ref,window_start,window_end,revision)
      JOIN simplefin_account_assignments a USING (tenant_id,item_ref,account_ref)
      WHERE r.tenant_id=?1 AND r.item_ref=?2 AND w.revision=w.staging_revision AND substr(w.revision,1,?3)=?4
        AND (?5=1 OR (r.complete=1 AND w.state='promoted' AND w.errlist_json='[]'))
        AND r.window_end>=substr(a.first_seen_at,1,10)
    ), holes AS (
      SELECT *,MAX(through) OVER (PARTITION BY account_ref ORDER BY window_start,window_end
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior FROM answers)
    SELECT account_ref,connection_id,source_account_id,date(prior,'+1 day') AS start,date(window_start,'-1 day') AS end
    FROM holes WHERE window_start>date(prior,'+1 day')
      AND account_ref IN (SELECT account_ref FROM answers WHERE window_end>=?6) ORDER BY start,account_ref`)
    .bind(tenantId, itemRef, POSTED_HISTORY_REVISION.length, POSTED_HISTORY_REVISION, partial ? 1 : 0, dayOf(stamp)).all());
}

async function addMissedDays(env, { tenantId, itemRef, partial, stamp, fetchImpl }) {
  // A window that an earlier run could not finish is asked again below, if its days are still missed.
  await env.DB.prepare(`DELETE FROM simplefin_sync_windows WHERE tenant_id=? AND item_ref=?
    AND ${missedWindowSql} AND (state<>'promoted' OR revision<>staging_revision)`).bind(tenantId, itemRef).run();
  const read = new Set(rowsOf(await env.DB.prepare(`SELECT window_start || window_end AS days FROM simplefin_sync_windows
    WHERE tenant_id=? AND item_ref=? AND NOT (${missedWindowSql})`).bind(tenantId, itemRef).all()).map(row => row.days));
  const asked = new Set(), name = hole => JSON.stringify([hole.account_ref, hole.start]);
  for (let request = 0; request < DEFAULT_REQUESTS_PER_RUN; request++) {
    const open = (await missedDays(env, tenantId, itemRef, partial, stamp)).filter(hole => !asked.has(name(hole)));
    if (!open.length) return;
    const last = addDays(open[0].start, WINDOW_DAYS - 2);
    // One request, but each account gets its own missed days only. Older days may be from before it
    // was added to the link, when the same bank had another account number here.
    const windows = new Map();
    for (const hole of open.filter(hole => hole.start <= last)) {
      asked.add(name(hole));
      const end = [hole.end, last].sort()[0];
      let start = hole.start;
      // The receipt of a read of the whole link stays as it is.
      while (read.has(start + end)) start = addDays(start, -1);
      const window = windows.get(start + end) ?? { start, end, backfill: false, holes: [] };
      window.holes.push(hole);
      windows.set(start + end, window);
    }
    const list = [...windows.values()];
    const range = { start: list.map(window => window.start).sort()[0], end: list.map(window => window.end).sort().at(-1) };
    const reservation = await reserveRequest(env, tenantId, itemRef, stamp);
    const { payload, errlist } = await readOlderDays(env, tenantId, itemRef, range, fetchImpl);
    if (errlist.length && !otherBanksAnswered(payload)) return;
    const waiting = new Set((payload.errlist ?? []).flatMap(entry => [entry?.conn_id, entry?.account_id]).filter(Boolean));
    for (const [part, window] of list.entries()) {
      const accounts = payload.accounts.filter(account => Array.isArray(account.transactions) &&
        !waiting.has(account.conn_id) && !waiting.has(account.id) && window.holes.some(hole =>
          hole.source_account_id === account.id && (hole.connection_id ?? '') === (account.conn_id ?? '')))
        .map(account => ({ ...account, transactions: account.transactions.filter(row => {
          const day = epochDay(row?.posted);
          return !day || (day >= window.start && day <= window.end);
        }) }));
      if (!accounts.length) continue;
      const revision = await beginWindowRevision(env, tenantId, itemRef, window, stamp, reservation, part);
      await stageResponse(env, { tenantId, itemRef, windowStart: window.start, windowEnd: window.end,
        payload: { accounts, connections: payload.connections }, accessUrl: null, stamp, revision });
      await promoteSimpleFinWindows(env, { itemRef, now: stamp });
    }
  }
}

/* ------------------------------------------------------ payments listed late */

// The usual read covers the last days only. A payment the bank lists later than
// that is never saved, and its difference stays open. While a difference is open,
// ask once a day for the older days too. New payments are added only when exactly
// one combination of them makes the difference zero. The only saved row this step
// may change is one it added itself: it is taken back when the bank's newer
// complete list no longer has it and the difference is that payment. Anything
// else leaves the day as the usual read left it.
const LATE_PAYMENT_DAYS = 45;
const LATE_READ_MS = 20_000;

const signedMinor = row => row.direction === "inflow" ? row.amount_minor : -row.amount_minor;

const standing = inventory => inventory.rows.filter(row => row.removed_at === null && row.superseded_by_id === null && !row.pending);

/** A difference the usual read left open, or null when no older payment can explain it. */
async function openDifference(env, tenantId, before, stamp, usualStart) {
  const check = await env.DB.prepare(
    `SELECT b.*,a.source_account_id,a.connection_id,a.entity_slug,a.provider_account_id FROM bank_balance_checks b
       JOIN simplefin_account_assignments a
         ON a.tenant_id=b.tenant_id AND a.item_ref=b.item_ref AND a.account_ref=b.account_ref
      WHERE b.tenant_id=? AND b.item_ref=? AND b.account_ref=? AND b.checked_at=? AND b.state='gap' AND b.identity_json=?`,
  ).bind(tenantId, before.item_ref, before.account_ref, stamp, before.identity_json).first();
  if (!check) return null;
  const sourceFeed = feedScopeKey(check.item_ref), gap = check.gap_minor, today = dayOf(stamp);
  const anchor = JSON.parse(check.anchor_json), opening = dayOf(anchor.asOf);
  const inventory = await simpleFinTransactionInventory(env, {
    tenantId, accountSlug: check.account_slug, sourceFeed, from: addDays(opening, -3), to: today,
  });
  const saved = standing(inventory);
  const total = rows => rows.reduce((sum, row) => sum + signedMinor(row), 0);
  const counted = through => total(saved.filter(row => row.posted_on >= opening && row.posted_on <= through));
  // Bank position less the opening and the saved payments since, as the check counts them.
  const left = (position, through) => position - counted(through) -
    (anchor.position - anchor.posted + (anchor.reviewedOpening?.adjustment || 0));
  // These rows must reproduce today's difference before they may explain it.
  if (left(check.bank_position_minor, today) !== gap) return null;
  // A bank takes a day's balance before that day's own payments are in it.
  const leftOn = (day, position) => left(position, addDays(day, -1));
  // The payment behind the earlier difference has arrived; today's is a new one.
  if (before.as_of && leftOn(dayOf(before.as_of), before.bank_position_minor) === 0) return null;
  const balances = rowsOf(await env.DB.prepare(
    `SELECT as_of_date,provider_position_minor FROM fin_balance_snapshots
      WHERE tenant_id=? AND account_slug=? AND source_feed=? AND as_of_date>? AND provider_position_minor IS NOT NULL
      ORDER BY as_of_date`,
  ).bind(tenantId, check.account_slug, sourceFeed, opening).all());
  const lefts = balances.map(({ as_of_date: day, provider_position_minor: position }) => ({ day, left: leftOn(day, position), same: left(position, day) }));
  // Never in balance since the opening, and the opening explains it: its own day's payments
  // were in that balance or have changed since, or one from just before it cleared afterwards.
  if (lefts.every(balance => balance.left !== 0) && (anchor.posted - counted(opening) === gap || saved.some(row =>
    row.posted_on < opening && row.posted_on >= addDays(opening, -3) && signedMinor(row) === gap))) return null;
  const reviewed = await env.DB.prepare(
    `SELECT MAX(covered_to) AS day FROM simplefin_coverage_reviews WHERE tenant_id=? AND account_ref=? AND revoked_at IS NULL`,
  ).bind(tenantId, check.account_ref).first();
  // The last day the owner has compared with the bank. Nothing changes up to that day.
  const settled = [reviewed?.day ?? "", anchor.reviewedOpening?.through ?? ""].sort()[1];
  // The first day a missing payment may carry: counted by the check, recent enough, and
  // after those days. The opening day itself only when no balance since then ever agreed. The
  // opening may also hold a payment of the next two days: not those when two balances agreed
  // three days or more after them. One may agree by accident.
  const agreed = lefts.filter(({ left, same }) => !left || !same).map(({ day }) => day);
  const soonest = [addDays(opening, lefts.length && !agreed.length ? 0 : 1), agreed.length > 1 ? addDays(agreed.at(-2), -2) : ""].sort().at(-1);
  const first = [[soonest, addDays(opening, 3)].sort()[0], addDays(today, -LATE_PAYMENT_DAYS), settled && addDays(settled, 1)].sort().at(-1);
  // Nothing older to ask for, or the same difference stood there too early for such a day:
  // a balance may move up to three days before the date of the payment.
  if (first >= usualStart || lefts.filter(balance => balance.day < addDays(first, -3)).at(-1)?.left === gap) return null;
  // The older bank file the owner has linked to this account counts in every total. What it holds is not missing there.
  // Where the owner has chosen the bank feed for spending, each payment added here already takes its copy in the file out.
  const linked = rowsOf(await env.DB.prepare(
    `SELECT t.posted_on,t.direction,t.amount_minor FROM fin_account_links l
       JOIN fin_transactions t ON t.tenant_id=l.tenant_id AND t.account_slug=l.manual_account_slug
      WHERE l.tenant_id=? AND l.live_account_slug=? AND l.unlinked_at IS NULL AND t.posted_on>=?
        AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0
        AND NOT (t.direction='outflow' AND COALESCE(t.posted_on BETWEEN l.feed_replaces_import_from AND l.feed_replaces_import_through,0))`,
  ).bind(tenantId, check.account_slug, addDays(first, -3)).all());
  // After the uncertain opening days, a purchase and its refund can
  // cancel out of today's gap. Compare only consecutive daily balances.
  const changes = new Set();
  const afterOpening = addDays(opening, 3);
  for (let i = 1; i < lefts.length; i++) {
    const { day, left } = lefts[i], previous = lefts[i - 1];
    // The last possible opening day is a valid starting balance for the
    // first movement after it. Skipping that pair can hide a later refund.
    if (previous.day >= first && previous.day >= afterOpening && day === addDays(previous.day, 1) && left !== previous.left) {
      changes.add(left - previous.left);
    }
  }
  const offsets = [...changes].filter(amount => changes.has(-amount));
  return { before, check, inventory, saved, gap, first, settled, usualStart, opening, linked, offsets, early: lefts.slice(0, 3).flatMap(({ left, same }) => [left, same]) };
}

async function readOlderDays(env, tenantId, itemRef, { start, end }, fetchImpl) {
  const accessUrl = await readAccessUrl(env, await env.DB.prepare(
    `SELECT access_ciphertext,access_iv,key_version FROM bank_feed_items
      WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL`,
  ).bind(tenantId, itemRef).first());
  const endpoint = new URL(accessUrl);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/accounts`;
  endpoint.search = "";
  endpoint.searchParams.set("version", "2");
  endpoint.searchParams.set("start-date", String(Date.parse(`${start}T00:00:00Z`) / 1000));
  endpoint.searchParams.set("end-date", String(Date.parse(`${addDays(end, 1)}T00:00:00Z`) / 1000));
  const request = providerRequest(endpoint.href, "GET", "application/json", "simplefin_pull_request_invalid");
  // The day's own work is done. A bank that does not answer must not hold up the rest.
  const controller = new AbortController();
  let timer;
  const tooLong = new Promise((_, reject) => { timer = setTimeout(() => {
    controller.abort();
    reject(new SimpleFinError("simplefin_pull_unavailable", 502));
  }, LATE_READ_MS); });
  const reply = (async () => {
    const response = await fetchImpl(request, { signal: controller.signal });
    if (response.status !== 200) throw new SimpleFinError("simplefin_pull_refused", 502);
    return JSON.parse(await boundedText(response, MAX_BODY_BYTES));
  })();
  try {
    const payload = await Promise.race([reply, tooLong]);
    return { ...validatePayload(payload, { accessUrl, omitRangeAdvisory: true }), payload };
  } finally { clearTimeout(timer); }
}

// A payment that only this step has added and that the bank lists no more. The usual read restores it by this
// reason when it is listed again, and so does this step.
const TAKEN_BACK = "Absent from verified SimpleFIN posted history";
const takenBack = row => row.removed_at !== null && row.superseded_by_id === null && row.removal_reason === TAKEN_BACK;

/** What makes the difference zero, or null: the payments to add, and at most one of our own to take back. */
async function missingPayments(env, account, difference, range, staged, stamp) {
  const { inventory, saved, gap: whole, first, settled, usualStart, opening, linked, offsets, early } = difference;
  const { currency } = account, ids = new Set(), listed = [];
  const epoch = value => value != null && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  const text = (value, length) => value == null ? null : String(value).slice(0, length);
  if (!Array.isArray(account.transactions)) return null;
  for (const row of account.transactions) {
    // A reply the usual read would refuse, or could not finish, proves nothing here.
    if (row?.id == null || String(row.id).length > 128 || ids.has(String(row.id)) ||
        (Object.hasOwn(row, "pending") && typeof row.pending !== "boolean")) return null;
    ids.add(String(row.id));
    if (row.pending) continue;
    const source = { posted_epoch: epoch(row.posted), transacted_epoch: epoch(row.transacted_at) };
    const postedOn = epochDay(source.posted_epoch);
    const rawAmountMinor = exactMinor(row.amount, FINANCIAL_CURRENCY_EXPONENTS[currency]);
    if (rawAmountMinor === null || !postedOn || postedOn < range.start || postedOn > range.end) return null;
    // The same shape as the usual read, so the same payment is the same row.
    listed.push({
      locator: `simplefin/transaction/${source.transacted_epoch || source.posted_epoch || 'undated'}/${row.id}`,
      externalId: String(row.id), postedOn,
      description: text(row.description, 500) || text(row.memo, 500) || null, payee: text(row.payee, 300) || null,
      rawAmountMinor, amountMinor: Math.abs(rawAmountMinor), direction: rawAmountMinor < 0 ? "outflow" : "inflow",
      pending: false, currency, unparsedReason: null, source,
    });
  }
  await identifySimpleFinTransactions(listed, inventory, { window_start: range.start, window_end: range.end });
  const known = new Set(inventory.rows.filter(row => !takenBack(row)).map(row => row.txn_uid)), shown = new Set(listed.map(txn => txn.uid));
  // An amount the bank changed on a saved payment may be the difference itself.
  if (listed.some(txn => saved.some(row => row.txn_uid === txn.uid && signedMinor(row) !== txn.rawAmountMinor))) return null;
  const fresh = listed.filter(txn => txn.rawAmountMinor && !known.has(txn.uid));
  if (fresh.some(txn => txn.postedOn >= usualStart)) return null;
  // Never add what may be a saved payment under a new reference or date.
  const from = listed.map(txn => txn.postedOn).sort()[0];
  const gone = saved.filter(row => row.posted_on >= range.start && row.posted_on <= range.end && !shown.has(row.txn_uid));
  const doubtful = txn => txn.postedOn < first || gone.some(row => signedMinor(row) === txn.rawAmountMinor && (row.posted_on >= from || row.posted_on > addDays(txn.postedOn, -7))) ||
    inventory.rows.some(row => !takenBack(row) && row.external_id === txn.externalId);
  // The two sides may date one payment up to three days apart, as the reader of linked accounts allows.
  const inFile = txn => linked.some(row => signedMinor(row) === txn.rawAmountMinor && row.posted_on >= addDays(txn.postedOn, -3) && row.posted_on <= addDays(txn.postedOn, 3));
  const review = await checkReferences(env, inventory, difference.check,
    { window_start: range.start, window_end: range.end }, listed, stamp, { late: true, heldByFile: txn => !doubtful(txn) && inFile(txn) });
  if (review.before.length) await env.DB.batch([simpleFinInventoryGuard(env, inventory), ...review.before]);
  difference.release = review.after;
  const certain = fresh.filter(txn => !review.held.has(txn) && !doubtful(txn)), sure = certain.filter(txn => !inFile(txn)), total = rows => rows.reduce((sum, txn) => sum + txn.rawAmountMinor, 0);
  // What the file holds stays out, and its part of the difference stays open. Only the rest is looked for.
  const gap = whole - total(certain.filter(inFile));
  // Leave the difference open until both sides are listed. A posting
  // taken back and now returned has its own proof for the opposite move.
  const explained = rows => offsets.every(amount => rows.some(txn =>
    txn.rawAmountMinor === amount || (txn.rawAmountMinor === -amount &&
      inventory.rows.some(row => takenBack(row) && row.txn_uid === txn.uid && signedMinor(row) === txn.rawAmountMinor))));
  // Payments of the opening day only as far as one of the first balances after it was short: the opening may hold the others.
  const fits = rows => total(rows) === gap &&
    explained(rows) &&
    (own => !own.length || early.includes(total(own)))(rows.filter(txn => txn.postedOn === opening));
  // All together, or all but those of the opening day.
  for (const all of [sure, sure.filter(txn => txn.postedOn > opening)]) if (all.length && fits(all)) return { add: all };
  // Only rows the usual read never saw on their date are our own. One that came back under a new reference is not gone.
  // One that the owner has confirmed stays.
  const back = gone.filter(row => row.posted_on > from && row.posted_on > settled && !row.protected && !staged.has(`${row.external_id} ${row.posted_on}`) && total(sure) - signedMinor(row) === gap &&
    !fresh.some(txn => txn.rawAmountMinor === signedMinor(row)));
  // A list that also lacks another newer saved payment is not whole, and one that ends before ours may only be cut off
  // there. Neither proves anything about ours.
  if (back.length) return back.length === 1 && listed.some(txn => txn.postedOn > back[0].posted_on) && gone.every(row => row === back[0] ||
    row.posted_on <= from || fresh.some(txn => txn.rawAmountMinor === signedMinor(row))) ? { add: sure, back: back[0] } : null;
  if (sure.length > 6) return null;
  let only = null;
  for (let pick = 1; pick < 2 ** sure.length; pick++) {
    const chosen = sure.filter((_, index) => pick >> index & 1);
    if (total(chosen) !== gap) continue;
    if (only) return null;
    only = chosen;
  }
  // Only a payment the opening may already have held can be left out. Any other one has moved the balance too,
  // and what evens it out is not listed yet: a part that fits before that is an accident.
  return only && fits(only) && sure.every(txn => only.includes(txn) || txn.postedOn <= addDays(opening, 3)) ? { add: only } : null;
}

async function saveMissingPayments(env, tenantId, { before, check, inventory, gap, release }, { add: payments, back }, stamp) {
  const sourceFeed = feedScopeKey(check.item_ref);
  const plan = payments.length ? prepareBankExportImport({
    ok: true,
    format: PROVIDER,
    signConvention: "simplefin_negative_amount_is_outflow",
    establishedBy: "SimpleFIN Bridge reports signed account deltas; negative leaves the account",
    sourceDocUid: null,
    sourceLabel: sourceFeed + (FINANCIAL_CURRENCY_EXPONENTS[check.currency] === 3 ? SIMPLEFIN_EXACT_MINOR_MARK : ""),
    accounts: [{ accountKey: check.account_slug, currency: check.currency, transactions: payments }],
  }, {
    tenantId,
    entitySlug: check.entity_slug,
    now: stamp,
    origin: { provenance: "feed", sourceFeed },
    uidForTransaction: (_accountKey, txn) => txn.uid,
  }) : { receipt: { imported: 1 }, statements: [] };
  if (!plan.receipt.imported) throw new SimpleFinError("simplefin_promotion_refused", 409);
  await env.DB.batch([
    simpleFinInventoryGuard(env, inventory),
    env.DB.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM bank_balance_checks WHERE tenant_id=? AND item_ref=? AND account_ref=?
        AND checked_at=? AND state='gap' AND gap_minor=?)
      THEN 1 ELSE json_extract('bank balance check changed','$') END AS verified`)
      .bind(tenantId, check.item_ref, check.account_ref, stamp, gap),
    // The usual read has just written the account and its balance. Only the payments are new.
    ...plan.statements.filter(([sql]) => sql.startsWith("INSERT INTO fin_transactions"))
      .map(([sql, binds]) => env.DB.prepare(sql).bind(...binds)),
    env.DB.prepare(`UPDATE fin_transactions SET source_provider='simplefin'
      WHERE tenant_id=? AND account_slug=? AND source_feed=? AND source_provider IS NULL`).bind(tenantId, check.account_slug, sourceFeed),
    env.DB.prepare(`UPDATE fin_transactions SET removed_at=NULL,removal_reason=NULL WHERE tenant_id=? AND account_slug=?
      AND txn_uid IN (SELECT value FROM json_each(?)) AND superseded_by_id IS NULL AND removal_reason=?`)
      .bind(tenantId, check.account_slug, JSON.stringify(payments.map(txn => txn.uid)), TAKEN_BACK),
    ...(back ? [env.DB.prepare(`UPDATE fin_transactions SET removed_at=?,removal_reason=? WHERE tenant_id=? AND id=? AND removed_at IS NULL`)
      .bind(stamp, TAKEN_BACK, tenantId, back.id)] : []),
    ...release,
    // Back to the start of the day, so that the usual check can compare this day again.
    env.DB.prepare(`INSERT OR REPLACE INTO bank_balance_checks (${Object.keys(before).join(",")})
      VALUES (${Object.keys(before).fill("?").join(",")})`).bind(...Object.values(before)),
  ]);
}

async function addLatePayments(env, { tenantId, itemRef, gaps, usualStart, stamp, fetchImpl }) {
  const open = [];
  for (const before of gaps) open.push(await openDifference(env, tenantId, before, stamp, usualStart));
  const differences = open.filter(Boolean);
  if (!differences.length || !await reserveBankBalanceCheck(env, itemRef, stamp)) return;
  await reserveRequest(env, tenantId, itemRef, stamp);
  // Three more days show a payment whose date the bank has corrected, and the
  // usual days belong to the same listing: one reply, one decision about each payment.
  // Never more than 45 days: the oldest ones then, without the usual days just read.
  const start = [addDays(differences.map(difference => difference.first).sort()[0], -3), addDays(usualStart, -LATE_PAYMENT_DAYS)].sort()[1];
  const range = { start, end: [addDays(start, LATE_PAYMENT_DAYS - 1), dayOf(stamp)].sort()[0] };
  const { accounts, errlist } = await readOlderDays(env, tenantId, itemRef, range, fetchImpl);
  if (errlist.length) return;
  for (const difference of differences) {
    const { check } = difference;
    const matches = accounts.filter(account => account.id === check.source_account_id &&
      (account.conn_id ?? "") === check.connection_id && account.currency === check.currency &&
      // The bank must still show the balance that the usual read has compared, and not an older reply.
      bankPositionMinor(account.balance, account.currency) === check.bank_position_minor &&
      account["balance-date"] * 1000 >= Date.parse(check.as_of));
    if (matches.length !== 1 || !Array.isArray(matches[0].transactions)) continue;
    // A late posting may reuse an older reference outside the balance window.
    // Recheck that window too before trusting the original gap calculation.
    const previous = difference.inventory;
    const inventory = await simpleFinTransactionInventory(env, {
      ...previous, ids: JSON.stringify(matches[0].transactions.map(row => String(row?.id))),
    });
    const within = inventory.rows.filter(row => row.posted_on === null ||
      (row.posted_on >= previous.from && row.posted_on <= previous.to));
    if (JSON.stringify(within) !== JSON.stringify(previous.rows)) continue;
    difference.inventory = inventory;
    difference.saved = standing(inventory);
    const staged = new Set(rowsOf(await env.DB.prepare(`SELECT DISTINCT provider_transaction_id || ' ' || date(posted_epoch,'unixepoch') AS id FROM simplefin_stage_transactions
      WHERE tenant_id=? AND item_ref=? AND provider_account_id=? AND provider_transaction_id IN (SELECT value FROM json_each(?))`)
      .bind(tenantId, itemRef, check.provider_account_id, JSON.stringify(difference.saved.filter(row => row.posted_on >= range.start).map(row => row.external_id))).all()).map(row => row.id));
    const payments = await missingPayments(env, matches[0], difference, range, staged, stamp);
    if (!payments) continue;
    await saveMissingPayments(env, tenantId, difference, payments, stamp);
    await recordBankBalanceCheck(env, { itemRef, provider: PROVIDER, now: stamp, complete: true, balances: [{
      providerAccountId: check.source_account_id, connectionId: check.connection_id, currency: check.currency,
      positionMinor: check.bank_position_minor, asOf: check.as_of }] });
    await refreshSimpleFinCoverage(env, tenantId, itemRef, stamp, check.account_ref);
  }
}

/** The usual bank read. On the daily read, accounts that started the day with an
 * open difference, and still have it, then get one look at the days before it. */
export async function runSimpleFinMaintenance(env, options = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(options.now);
  let gaps = [];
  if (options.daily) try {
    // A try that failed earlier today has not done the day's work.
    gaps = rowsOf(await env.DB.prepare(`SELECT * FROM bank_balance_checks
      WHERE tenant_id=?1 AND provider=?2 AND unresolved_gap=1 AND (checked_at<?3 OR state='provider_unavailable'
        AND item_ref IN (SELECT item_ref FROM bank_feed_items WHERE tenant_id=?1 AND last_synced_at<?3))`)
      .bind(tenantId, PROVIDER, dayOf(stamp)).all());
  } catch { /* The comparison is a diagnostic. It must not stop the read. */ }
  const fullRetries = new Set();
  const result = await runUsualReads(env, { ...options, now: stamp }, fullRetries);
  for (const item of gaps.length ? result.items : []) {
    const own = gaps.filter(row => row.item_ref === item.item_ref);
    const current = item.ok && !item.partial ? item.pulls.filter(pull => pull.end === dayOf(stamp)) : [];
    if (!own.length || !current.length || fullRetries.has(item.item_ref)) continue;
    try {
      await addLatePayments(env, { tenantId, itemRef: item.item_ref, gaps: own, stamp,
        usualStart: current.map(pull => pull.start).sort()[0], fetchImpl: options.fetchImpl ?? fetch });
    } catch { /* The usual read has done its work. The next day asks again. */ }
  }
  return result;
}

/** SimpleFIN refused the read, was down or out of reach: ask again 1, 3 and 6 hours
 * after the first failure. A sign-in, a payment and a request limit wait for
 * tomorrow, because an hour does not mend them. After the last of these tries, and
 * after any other answer, tomorrow at the hour of that first try: a bad day must not
 * move the daily read. */
function nextTry(connection, stamp, error = null) {
  const again = error instanceof SimpleFinError && simpleFinGaveNoAnswer(error.code);
  const hoursAfter = (time, hours) => new Date(Date.parse(time) + hours * 3_600_000).toISOString();
  // The hours this link had to wait for this try tell how many had failed before it.
  const waits = [1, 2, 3];
  const waited = (Date.parse(connection.next_pull_at) - Date.parse(connection.last_error_at)) / 3_600_000;
  const failed = waits.indexOf(waited) + 1;
  if (again && failed < waits.length) return hoursAfter(stamp, waits[failed]);
  let next = failed ? hoursAfter(connection.last_error_at, -[0, 1, 3][failed - 1]) : stamp;
  do next = tomorrow(next); while (next <= stamp);
  return next;
}

/** Run a bounded history slice, plus at most one current pull on a daily wake. */
async function runUsualReads(env, {
  fetchImpl = fetch,
  now = null,
  maxItems = 3,
  maxRequestsPerItem = DEFAULT_REQUESTS_PER_RUN,
  daily = false,
  scheduled = false,
} = {}, fullRetries) {
  const { tenantId } = tenantReference(env);
  const stamp = stampOf(now);
  if (env.VECTOR_DRAIN_MODE==='paused-for-upgrade') return {provider:PROVIDER,ran:0,items:[],paused:true};
  await reconcileBankFeedHealth(env,stamp);
  // The shared Worker timer can tick every minute. Its daily safety net must
  // not bypass tomorrow's due time every fifteen minutes after a healthy pull.
  // Missing/stale success still gets the bounded retry; errors keep backoff.
  const connections = rowsOf(await env.DB.prepare(
    `SELECT c.*,i.access_ciphertext,i.access_iv,i.key_version,i.status,i.last_synced_at,i.last_error_at,h.last_successful_sync_at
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
      let currentPartial = false, historyFirst = false;
      if (daily && connection.last_synced_at) {
        const next = await requestWindow(env, tenantId, current, stamp);
        // Daily and timer wakes reserve a separate current slot when this
        // slice owes history. Ordinary recovery keeps its exact interval and
        // request bound. Every slot still uses the durable daily reservation.
        if (current.backfill_next <= current.backfill_end || next.end < dayOf(stamp)) {
          const pulled = await pullWindow(env, current, connection, { fetchImpl, stamp, currentFirst: true, scheduled });
          pulls.push(pulled);
          // One bank that waits for its owner must not hold up the history of the others.
          historyFirst = pulled.others && current.backfill_next <= current.backfill_end;
          currentPartial = pulled.partial && !historyFirst;
          current.last_synced_at = stamp;
          const persisted = await env.DB.prepare(
            `SELECT backfill_next FROM simplefin_connections WHERE tenant_id=? AND item_ref=?`,
          ).bind(tenantId, connection.item_ref).first();
          if (persisted) current.backfill_next = persisted.backfill_next;
        }
      }
      // An automatic retry shares three requests across current, history
      // and the optional gap check. Keep the ordinary daily history budget.
      const retry = connection.status === 'error';
      const spent = () => pulls.reduce((n, pull) => n + windowParts(pull).length, 0);
      for (let request = 0; !currentPartial && request < limit;) {
        // A longer window needs two requests. It waits for the next run when this one has no room for both.
        const room = Math.min(request ? limit - request : Infinity, retry ? DEFAULT_REQUESTS_PER_RUN - spent() : Infinity);
        if (room <= 0) break;
        const pulled = await pullWindow(env, current, connection, { fetchImpl, stamp, daily, scheduled, room, historyFirst });
        if (!pulled) break;
        request += windowParts(pulled).length;
        pulls.push(pulled);
        if (pulled.partial && !(pulled.others && pulled.backfill)) break;
        // Only catch up on windows passed over for a named bank. Ordinary retries keep their request boundary.
        if (!pulled.backfill && pulled.verified && pulled.passed) {
          const next = await requestWindow(env, tenantId, current, stamp);
          if (next.again || next.backfill) continue;
        }
        if (!pulled.backfill) break;
        const persisted = await env.DB.prepare(
          `SELECT backfill_next FROM simplefin_connections WHERE tenant_id=? AND item_ref=?`,
        ).bind(tenantId, connection.item_ref).first();
        if (!persisted || persisted.backfill_next <= pulled.end) break;
        current.backfill_next = persisted.backfill_next;
        if (current.backfill_next > current.backfill_end) break;
      }
      await env.DB.prepare(
        `UPDATE simplefin_connections SET next_pull_at=?,updated_at=? WHERE tenant_id=? AND item_ref=?`,
      ).bind(nextTry(connection, stamp), stamp, tenantId, connection.item_ref).run();
      if (retry && spent() >= DEFAULT_REQUESTS_PER_RUN) fullRetries.add(connection.item_ref);
      report.push({ item_ref: connection.item_ref, ok: true, partial: pulls.some((row) => row.partial), pulls });
    } catch (error) {
      const code = error instanceof SimpleFinError ? error.code : "simplefin_pull_unavailable";
      // The owner reads that SimpleFIN did not answer only when it was SimpleFIN, not the Brain itself.
      const own = !(error instanceof SimpleFinError);
      await env.DB.batch([
        bankFailureEvent(env, tenantId, stamp, PROVIDER,
          own ? bankFailureCode(PROVIDER, error?.code) : error.causeCode ?? code, own ? undefined : error.http),
        bankErrorStatement(env,tenantId,connection.item_ref,stamp,own ? "BANK_SYNC_FAILED" : code,scheduled ? PROVIDER : null,error?.http),
        env.DB.prepare(
          `UPDATE bank_feed_items SET status=CASE WHEN ?='simplefin_login_required' THEN 'reauth_required' ELSE 'error' END,status_detail=?,last_error_at=?
            WHERE tenant_id=? AND item_ref=?`,
        ).bind(code, {
          simplefin_login_required: "Your bank needs you to sign in again.",
          simplefin_payment_required: SIMPLEFIN_PAYMENT_LINE,
          simplefin_rate_limited: "SimpleFIN's request limit was reached. Your history is kept; the next daily sync will retry.",
          simplefin_daily_request_limit: "SimpleFIN's daily request limit was reached. Your history is kept; the next daily sync will retry.",
          simplefin_pending_response_unsupported: "SimpleFIN returned pending items in a posted-only response. This pull was refused; completed history will be retried.",
          simplefin_currency_unsupported: "SimpleFIN returned a currency that this Brain does not support. The pull did not advance history.",
        }[code] ?? (!own && simpleFinGaveNoAnswer(code) ? SIMPLEFIN_NO_ANSWER : "SimpleFIN could not be read on the last attempt."), stamp, tenantId, connection.item_ref),
        env.DB.prepare(
          `UPDATE simplefin_connections SET next_pull_at=?,updated_at=? WHERE tenant_id=? AND item_ref=?`,
        ).bind(nextTry(connection, stamp, error), stamp, tenantId, connection.item_ref),
      ]);
      try { await recordBankBalanceCheck(env, { itemRef:connection.item_ref,provider:PROVIDER,now:stamp,complete:false }); } catch {}
      report.push({ item_ref: connection.item_ref, ok: false, code });
    }
  }
  const health=await reconcileBankFeedHealth(env,stamp);
  return { provider: PROVIDER, ran: report.length, items: report, health_attention:health?.needs_attention || 0 };
}

// The dates on the Banks page. The part that the balances prove starts again after almost every payment.
// Older months from a bank file that the owner has linked to the account are part of it, as in every total.
const savedDaySql = pick => `(SELECT ${pick}(t.posted_on) FROM fin_transactions t WHERE t.tenant_id=f.tenant_id
              AND t.account_slug IN (f.account_slug,(SELECT l.manual_account_slug FROM fin_account_links l
                WHERE l.tenant_id=f.tenant_id AND l.live_account_slug=f.account_slug AND l.unlinked_at IS NULL))
              AND t.removed_at IS NULL AND t.superseded_by_id IS NULL AND t.pending=0)`;

export async function simpleFinOwnerAccountStatus(env, { now = Date.now() } = {}) {
  const { tenantId } = tenantReference(env);
  // A payment is saved under its UTC day. In an American evening that can be a day ahead.
  const today = ownerMoneyDay(now, env.BRAIN_TIMEZONE)?.day;
  const accounts = rowsOf(await env.DB.prepare(
    `SELECT a.account_ref,a.item_ref,a.account_label,a.institution_label,a.currency,a.entity_slug,
            e.display_label,e.legal_name,f.account_slug,f.account_kind,f.balance_role,
            ${accountKindReviewSql('f')} AS account_kind_review_json,c.coverage_status,c.covered_from,c.covered_to,
            ${savedDaySql('MIN')} AS first_saved,${savedDaySql('MAX')} AS last_saved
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
    // from and to are dates the owner reviewed. The page shows covered_from and covered_to first: the first and the last saved payment.
    coverage: { status:row.coverage_status || null,
      from:row.coverage_status === "complete" ? row.covered_from || null : null,
      to:row.coverage_status === "complete" ? row.covered_to || null : null,
      covered_from:row.first_saved || null,covered_to:today && row.last_saved > today ? today : row.last_saved || null },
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
            (SELECT json_group_array(DISTINCT a.institution_label) FROM simplefin_account_assignments a
              WHERE a.tenant_id=i.tenant_id AND a.item_ref=i.item_ref AND a.connection_id IN (
                SELECT json_extract(b.value,'$.id') FROM json_each(CASE WHEN json_valid(c.last_errlist_json)
                  THEN json_extract(c.last_errlist_json,'$[0].banks') END) b WHERE json_extract(b.value,'$.sign_in')))
              AS banks_to_sign_in,
            -- History and today can share a timestamp. Only the current
            -- revision proves that another saved account actually answered.
            CASE WHEN c.last_pull_partial=1 THEN EXISTS (
              SELECT 1 FROM simplefin_account_assignments a
              WHERE a.tenant_id=i.tenant_id AND a.item_ref=i.item_ref AND NOT EXISTS (
                SELECT 1 FROM json_each(CASE WHEN json_valid(c.last_errlist_json)
                  THEN json_extract(c.last_errlist_json,'$[0].banks') END) b
                WHERE json_extract(b.value,'$.id')=a.connection_id)
              AND NOT EXISTS (SELECT 1 FROM simplefin_stage_accounts s
                WHERE s.tenant_id=a.tenant_id AND s.item_ref=a.item_ref AND s.provider_account_id=a.provider_account_id
                  AND s.transactions_present=1 AND s.revision=(SELECT w.revision FROM simplefin_sync_windows w
                    WHERE w.tenant_id=i.tenant_id AND w.item_ref=i.item_ref AND w.revision=w.staging_revision
                      AND w.window_end>=substr(w.fetched_at,1,10) ORDER BY w.fetched_at DESC,w.revision DESC LIMIT 1))
            ) END AS other_missing,
            (SELECT COUNT(*) FROM simplefin_account_assignments a
               LEFT JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
                AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
              WHERE a.tenant_id=i.tenant_id AND a.item_ref=i.item_ref AND e.entity_slug IS NULL)
              AS accounts_needing_owner,
            (SELECT COUNT(*) FROM fin_accounts a WHERE a.tenant_id=i.tenant_id
              AND a.source_feed='bank-feed:'||i.item_ref AND a.superseded_by_id IS NULL) AS linked
       FROM bank_feed_items i
       JOIN simplefin_connections c ON c.tenant_id=i.tenant_id AND c.item_ref=i.item_ref
       LEFT JOIN bank_feed_backfill b ON b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
      WHERE i.tenant_id=? AND i.removed_at IS NULL ORDER BY i.connected_at`,
  ).bind(tenantId).all());
  // Words only: which bank behind a shared link was silent. Without it the row says that a part came in.
  let answers = [];
  if (rows.some(row => row.last_pull_partial === 1)) {
    try { answers = [...(await bankLinkAnswers(async (sql, binds) => rowsOf(await env.DB.prepare(sql).bind(...binds).all()), tenantId)).values()]; } catch { answers = []; }
  }
  const silentBanks = itemRef => [...new Map(answers.filter(answer => answer.item_ref === itemRef && !answer.answered_at && answer.bank)
    .map(answer => [answer.bank, { bank: String(answer.bank).slice(0, 80), sign_in: Boolean(answer.sign_in) }])).values()];
  const connections = rows.map((row) => {
    const silent = silentBanks(row.item_ref);
    // A link with one bank has no other bank that could have answered.
    const heard = answers.filter(answer => answer.item_ref === row.item_ref);
    // Nor may the others be called reached while an account was left out of the answer.
    const allSilent = silent.length > 0 && (row.other_missing === 1 || !heard.some(answer => answer.answered_at) || heard.length < row.linked);
    const again = health.get(row.item_ref)?.try_again;
    let issues, signIn = false;
    try {
      signIn = row.last_pull_partial === 1 && JSON.parse(row.last_errlist_json || "[]").some(entry => entry?.sign_in === true ||
        entry?.banks?.some(bank => bank?.sign_in === true) || [BANK_SIGN_IN_ISSUE, 'Reconnect the credit institution to resume updates.'].includes(entry?.text));
      // A legacy string has lost its provider code and redaction provenance.
      // Only the exact advisory on a non-partial legacy pull is recognizable.
      issues = boundedProviderIssues([JSON.parse(row.last_errlist_json || "[]")], entry =>
        entry?.kind === "advisory" && typeof entry.text === "string" ||
        row.last_pull_partial !== 1 && typeof entry === "string" && isRangeAdvisory(entry));
    } catch {
      issues = [{ kind: "blocking", text: "SimpleFIN status could not be read safely." }];
    }
    // The bank's name is its saved label, never SimpleFIN's message.
    const signInAt = JSON.parse(row.banks_to_sign_in || "[]").filter(Boolean);
    if (signInAt.length) issues = issues.map(issue => issue.text === BANK_SIGN_IN_ISSUE
      ? { ...issue, text: `Sign in again at SimpleFIN for: ${signInAt.join(", ")}.` } : issue);
    return {
      item_ref: row.item_ref,
      institution_label: row.institution_label || "SimpleFIN Bridge",
      provider: PROVIDER,
      status: row.status,
      status_detail: again ? simpleFinNoAnswerLine(again) : row.status_detail,
      connected_at: row.connected_at,
      last_synced_at: row.last_synced_at,
      health:health.get(row.item_ref),
      status_line:health.get(row.item_ref)?.status_line,
      next_pull_at: row.next_pull_at,
      provider_errors: issues.map(issue => issue.text),
      provider_issues: issues,
      ...(silent.length ? { silent_banks: silent } : {}),
      ...(allSilent ? { all_silent: true } : {}),
      ...(signIn && !silent.some(bank => bank.sign_in) ? { sign_in_asked: true } : {}),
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
  const nonce = crypto.randomUUID();
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect SimpleFIN</title>
<style nonce="${nonce}">body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1.25rem;color:#202124}h1{font-size:1.55rem;margin-bottom:.4rem}h2{font-size:1.15rem}p{color:#444}.panel{margin:1.5rem 0;border:1px solid #d7dce1;border-radius:.8rem;padding:1rem}.note{font-size:.92rem;color:#62676d}.err{color:#9b1c1c}.ok{color:#285c35}.account{border-top:1px solid #eee;padding:1rem 0}.account:first-child{border-top:0}button,input,select{font:inherit;padding:.7rem;border-radius:.55rem;box-sizing:border-box}input{width:100%;border:1px solid #999}button{border:0;background:#1f2937;color:#fff;cursor:pointer}button:disabled{opacity:.55}.assign{display:flex;gap:.6rem;flex-wrap:wrap}.assign select{min-width:14rem}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:36rem){body{margin:1.5rem auto}.assign>*{width:100%}}</style></head><body>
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
<script nonce="${nonce}">
const byId=(id)=>document.getElementById(id);const headers={"Content-Type":"application/json","X-Brain-App":"1"};
async function request(path,init){const response=await fetch(path,{credentials:"same-origin",...init,headers});const body=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(body.code||"This step did not finish.");error.code=body.code;error.http=body.http_status;throw error}return body}
const get=(path)=>request(path,{method:"GET"});const post=(path,body)=>request(path,{method:"POST",body:JSON.stringify(body||{})});
const repairParams=new URLSearchParams(window.location.search),repairMode=repairParams.get("mode")==="reauthorise",repairItem=repairParams.get("item_ref");
if(repairMode){byId("claim-panel").hidden=true;byId("repair-panel").hidden=false;byId("repair-button").disabled=!repairItem;document.querySelector("h1").textContent="Repair SimpleFIN connection";if(!repairItem)byId("repair-status").textContent="Choose Repair connection from the saved bank first."}
byId("repair-button").onclick=async()=>{const button=byId("repair-button"),status=byId("repair-status");button.disabled=true;status.textContent="Checking saved access…";try{await post("/api/bank-feed/simplefin/repair",{item_ref:repairItem});status.textContent="Sign-in checked. The next sync will catch up your saved accounts. Your history stays in place.";status.className="ok";await loadConnections()}catch(error){status.textContent=error.code==="simplefin_login_required"?"Your bank still needs you to sign in. Correct the connection in SimpleFIN Bridge, then check again.":error.code==="simplefin_payment_required"?"${SIMPLEFIN_PAYMENT_LINE}":"Saved access could not be verified. Reference code: "+error.code+(error.http?" (HTTP "+error.http+")":"");status.className="err"}finally{button.disabled=false}};
function node(tag,text,kind){const value=document.createElement(tag);if(text!=null)value.textContent=String(text);if(kind)value.className=kind;return value}
function providerMessage(value){return typeof value==="string"?value:value&&typeof value.text==="string"?value.text:"SimpleFIN reported an issue without readable details."}
async function entities(){const data=await post("/api/fin/snapshot",{sections:["entities"]});return Array.isArray(data.entities)?data.entities.filter((entry)=>entry&&entry.status==="active"&&entry.relationship==="owned"):[]}

function reviewAccounts(accounts){const root=byId("reviews");root.replaceChildren();for(const account of accounts){if(!account.account_slug)continue;const card=node("article",null,"account");card.append(node("h3",account.masked_identifier));const typeLabel=node("label","Account type"),kind=node("select");typeLabel.append(kind);for(const [value,label] of [["checking","Checking"],["savings","Savings"],["card","Credit card"],["loan","Loan"],["line_of_credit","Line of credit"]]){const option=node("option",label);option.value=value;kind.append(option)}kind.value=account.account_kind_review&&account.account_kind_review.state==="current"?account.account_kind:"";const typeButton=node("button","Preview account type");typeButton.type="button";let typePlan=null;kind.onchange=()=>{typePlan=null;typeButton.textContent="Preview account type"};typeButton.onclick=async()=>{try{const base={action:"kind",account_slug:account.account_slug,kind:kind.value};if(!typePlan){typePlan=await post("/api/bank-feed/simplefin/review",{...base,dry_run:true});if(typePlan.blocked)throw new Error();typeButton.textContent="Confirm "+kind.options[kind.selectedIndex].textContent}else{await post("/api/bank-feed/simplefin/review",{...base,dry_run:false,approve:typePlan.plan_hash});await loadAccounts()}}catch{byId("review-status").textContent="The type review could not be saved. Preview again.";typePlan=null}};card.append(typeLabel,typeButton);
const fromLabel=node("label","Bank history from"),from=node("input"),toLabel=node("label"," through"),to=node("input");from.type=to.type="date";fromLabel.append(from);toLabel.append(to);const checkLabel=node("label"," I compared the full bank history for these dates and the saved ledger agrees."),check=node("input");check.type="checkbox";check.style.width="auto";checkLabel.prepend(check);const button=node("button","Preview bank dates"),detail=node("p",null,"note");button.type="button";let plan=null;const reset=()=>{plan=null;button.textContent="Preview bank dates";detail.textContent=""};from.onchange=to.onchange=reset;button.onclick=async()=>{try{const base={action:"coverage",account_ref:account.account_ref,from:from.value,to:to.value};if(!plan){plan=await post("/api/bank-feed/simplefin/review",{...base,dry_run:true});if(plan.blocked){detail.textContent="These dates are not ready. Finish the pull and resolve unread or uncertain transactions first.";plan=null;return}detail.textContent=plan.transaction_count+" saved transactions for "+plan.from+" through "+plan.to+". Compare the complete bank list before confirming.";button.textContent="Confirm compared bank dates"}else{if(!check.checked){detail.textContent="Compare the full bank history and check the confirmation first.";return}await post("/api/bank-feed/simplefin/review",{...base,dry_run:false,approve:plan.plan_hash,confirm_source_comparison:true});byId("review-status").textContent="Bank dates confirmed. You can ask covered-period questions.";await loadAccounts()}}catch{detail.textContent="The bank-date review changed or could not be verified. Preview again.";plan=null}};card.append(node("p",account.coverage&&account.coverage.status==="complete"?"Reviewed bank dates: "+account.coverage.from+" through "+account.coverage.to:"Bank history needs a date review."),fromLabel,toLabel,checkLabel,button,detail);root.append(card)}}

async function loadAccounts(){const status=byId("account-status");try{const values=await Promise.all([get("/api/bank-feed/accounts"),entities()]);const data=values[0],owners=values[1];reviewAccounts(data.accounts||[]);const root=byId("accounts");root.replaceChildren();if(!owners.length)byId("entity-details").open=true;for(const account of data.accounts||[]){const card=node("article",null,"account");card.append(node("h3",account.masked_identifier||"Bank account"));card.append(node("p",account.institution_label||"SimpleFIN Bridge","note"));if(account.assignment&&account.assignment.state==="assigned"){card.append(node("p","Assigned to "+(account.assignment.entity_label||"the selected owner")+"."))}else if(!owners.length){card.append(node("p","Add an owner first, then choose where this account belongs.","note"))}else{const row=node("div",null,"assign"),select=node("select"),button=node("button","Assign account");select.append(node("option","Choose an owner"));select.options[0].value="";for(const owner of owners){const option=node("option",owner.label||owner.legal_name||owner.entity_slug);option.value=owner.entity_slug;select.append(option)}button.type="button";button.onclick=async()=>{if(!select.value){status.textContent="Choose an owner first.";return}button.disabled=true;try{await post("/api/bank-feed/accounts/assign",{request_id:crypto.randomUUID(),account_ref:account.account_ref,entity_slug:select.value});await loadAccounts();await loadConnections()}catch(error){status.textContent="Could not save that choice. Reference code: "+error.code}finally{button.disabled=false}};row.append(select,button);card.append(row)}root.append(card)}const missing=data.summary&&Number(data.summary.assignment_required||0);status.textContent=!data.accounts||!data.accounts.length?"No accounts have arrived yet. The scheduled pull may take a few minutes.":missing?missing+" account(s) still need an owner choice.":"Every discovered account has an owner choice."}catch(error){status.textContent="The account list is unavailable. Reference code: "+error.code;status.className="err"}}
async function loadConnections(){const root=byId("connections");try{const data=await get("/api/bank-feed/status");root.replaceChildren();if(!data.connections||!data.connections.length){root.append(node("p","No SimpleFIN connection is saved yet."));return}for(const connection of data.connections){const card=node("div",null,"account");card.append(node("h3",connection.institution_label||"SimpleFIN Bridge"));card.append(node("p",connection.last_synced_at?"Last pull: "+connection.last_synced_at:"Waiting for the first scheduled pull."));const cloudLine=connection.health?.cloud_sync_line||"";if(cloudLine)card.append(node("p",cloudLine,"note"));if((connection.status==="error"||connection.status==="reauth_required")&&connection.status_detail&&!cloudLine.includes(connection.status_detail))card.append(node("p",connection.status_detail,"err"));if(connection.health?.http_line)card.append(node("p",connection.health.http_line,"note"));for(const issue of connection.provider_issues||connection.provider_errors||[])card.append(node("p",providerMessage(issue),issue.kind==="advisory"?"note":"err"));if(connection.accounts_needing_owner)card.append(node("p",connection.accounts_needing_owner+" account(s) need an owner choice.","note"));card.append(node("p","Provider requests today: "+connection.request_budget.used+" of "+connection.request_budget.limit+".","note"));root.append(card)}}catch(error){root.replaceChildren(node("p","Connection status is unavailable. Reference code: "+error.code,"err"))}}
byId("claim").onsubmit=async(event)=>{event.preventDefault();const field=byId("token"),button=byId("claim-button"),status=byId("claim-status");button.disabled=true;status.textContent="Claiming this one-time token…";try{await post("/api/bank-feed/simplefin/claim",{request_id:crypto.randomUUID(),setup_token:field.value});field.value="";status.textContent="Connection saved and encrypted. The scheduled pull will discover accounts.";status.className="ok";await loadConnections()}catch(error){field.value="";status.textContent=error.code==="simplefin_claim_outcome_unknown"?"The one-time claim may have succeeded, but the result could not be confirmed. Do not retry this token. Create a new Setup Token in SimpleFIN Bridge after reviewing saved connections.":"The connection was not claimed. Reference code: "+error.code;status.className="err"}finally{button.disabled=false}};
byId("entity-create").onsubmit=async(event)=>{event.preventDefault();const name=byId("entity-name").value.trim(),status=byId("entity-status");if(!name)return;const stem=name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,45)||"entity";try{await post("/api/owner/entities/create",{request_id:crypto.randomUUID(),entity_slug:stem+"-"+crypto.randomUUID().slice(0,8),legal_name:name,kind:byId("entity-kind").value});byId("entity-name").value="";status.textContent="Saved.";await loadAccounts()}catch(error){status.textContent="Could not save that owner. Reference code: "+error.code}};
byId("refresh").onclick=()=>{loadAccounts();loadConnections()};loadAccounts();loadConnections();
</script></body></html>`;
  return { html, csp };
}
