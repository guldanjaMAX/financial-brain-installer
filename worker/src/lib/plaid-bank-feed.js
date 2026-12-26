import { privateException } from "./crypto-boundary.js";
import { bankFailureCode, bankFailureEvent } from './help-bank-codes.js';
import { bankGapRetry, markBankGapChecking, recordBankBalanceCheck, bankPositionMinor, reserveBankBalanceCheck } from './bank-balance-tie-out.js';
import { BANK_SYNC_SECONDS, bankAttemptStatement, bankErrorStatement, bankHealthMap, bankOwnerRecoveryRequired, reconcileBankFeedHealth } from './bank-feed-health.js';
import { providerJson, ProviderSyncError } from "./provider-sync.js";
import {
  bankActivityRefreshPending,
  writeBankActivityDocuments,
} from "./bank-activity-doc.js";
import { assertPlaidConnectionDistinct, plaidStagingCleanupStatements } from "./plaid-connection-review.js";
import { PlaidAccountEntityError, reconciliationRefreshPending } from "./plaid-account-entities.js";
import {
  accountKindFor,
  bankFeedConfig,
  decryptAccessReference,
  directionFor,
  encryptAccessReference,
  feedScopeKey,
  redirectUriFor,
  safeFeedError,
  tenantReference,
} from "./bank-feed.js";
import { balanceRoleFor } from "./fin-import.js";
import { assertBankProviderTransitionAllows } from "./bank-provider-transition.js";
import { MINOR_ROUNDED_QUALIFIER, minorRoundedFields } from "./fin-d1.js";
import {
  PLAID_DECIMAL_MAX_LENGTH,
  PLAID_HISTORY_STATE,
  PLAID_WEBHOOK_PATH,
  PlaidProtocolError,
  buildPlaidLinkTokenRequest,
  normalisePlaidAccount,
  plaidExchangeDecision,
  plaidLinkCompletion,
  plaidLinkTokenDecision,
  mergePlaidHistoryState,
  plaidRevocationTransition,
  plaidWebhookDisposition,
  stagePlaidSyncWindow,
  validatePlaidSyncCursorHistory,
  verifyPlaidWebhook,
} from "./plaid-protocol.js";
import {
  discoverPlaidAccountAssignments,
  maskedIdentifier,
  plaidAccountAssignmentReadiness,
  plaidPublicAccountRef,
} from "./plaid-account-entities.js";

import {
  claimPlaidSyncLease, renewPlaidSyncLease, releasePlaidSyncLease,
  runPlaidSyncBatch, PlaidSyncLeaseError, PLAID_SYNC_HARD_DEADLINE_SECONDS,
} from "./plaid-sync-lease.js";

const PROVIDER = "plaid";
const BACKFILL_DAYS = 730;
const DEFAULT_RECONCILE_MINUTES = 360;
const PLAID_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;

function nowIso(now = null) {
  return now || new Date().toISOString();
}

function textBytes(value) {
  return new TextEncoder().encode(String(value));
}

async function readPlaidWebhookBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > PLAID_WEBHOOK_MAX_BODY_BYTES) {
    await request.body?.cancel("Plaid webhook body exceeded limit").catch(() => {});
    return { tooLarge: true };
  }
  if (!request.body) return { bytes: new Uint8Array() };
  if (typeof request.body.getReader !== "function") throw new Error("Plaid webhook body is not streamable");

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value || []);
      total += bytes.byteLength;
      if (total > PLAID_WEBHOOK_MAX_BODY_BYTES) {
        await reader.cancel("Plaid webhook body exceeded limit").catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(bytes);
    }
  } finally {
    reader.releaseLock?.();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: joined };
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textBytes(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function boundedCode(error) {
  if (privateException(error)) return "provider_error";
  return String(error?.code || error?.error_code || error?.details?.error_code || "provider_error")
    .replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 100);
}

// Explicit supported ISO 4217 minor-unit subset. Unsupported currencies remain
// unavailable rather than inheriting USD precision (notably unofficial units).
const CURRENCY_EXPONENTS = Object.freeze({
  USD: 2, CAD: 2, EUR: 2, GBP: 2, AUD: 2, NZD: 2, CHF: 2, SGD: 2, HKD: 2,
  JPY: 0, KRW: 0, BHD: 3, KWD: 3, JOD: 3, OMR: 3, TND: 3,
});

function supportedCurrency(value) {
  if (typeof value !== "string" || !Object.hasOwn(CURRENCY_EXPONENTS, value)) {
    throw Object.assign(new Error("The provider currency is not supported for exact amounts. No USD value was assumed."), { code: "plaid_currency_unsupported" });
  }
  return value;
}

/**
 * One provider decimal as integer minor units of its currency.
 *
 * Providers report finer precision than a currency's minor unit: the Plaid
 * sandbox 401k balance is 23631.9805 USD, and investment, fuel and FX lines do
 * the same in production. Refusing that value failed the WHOLE Item, so no
 * account at that bank could load at all. The integer is now derived by
 * explicit half-even rounding with `rounded` set, so a rounded figure is never
 * presented as exact. Half-even keeps the expected bias at zero across many
 * rounded rows. The exact decimal text stays on every staged row and on every
 * ledger transaction (source_amount_decimal). A promoted balance keeps only the
 * rounded integer and its marker: schema 46 has no balance decimal column.
 *
 * Still refused: text that is not a plain decimal (the protocol layer already
 * expands exponent notation), an unsupported currency, and a magnitude beyond
 * JavaScript's safe integers. Those are invalid input, not precision.
 */
export function providerMinorUnits(value, currency) {
  const exponent = CURRENCY_EXPONENTS[supportedCurrency(currency)];
  if (value === null || value === undefined) return { minor: null, rounded: false, sign: 0 };
  const raw = String(value).trim();
  const refuse = () => { throw Object.assign(new Error("A provider amount is not a decimal this Brain can store in supported minor units."), { code: "plaid_amount_not_representable" }); };
  if (raw.length > PLAID_DECIMAL_MAX_LENGTH || !/^-?\d+(?:\.\d+)?$/.test(raw)) return refuse();
  const negative = raw.startsWith("-");
  const [whole, fraction = ""] = (negative ? raw.slice(1) : raw).split(".");
  const kept = fraction.slice(0, exponent).padEnd(exponent, "0");
  const dropped = fraction.slice(exponent);
  let magnitude = BigInt(whole) * (10n ** BigInt(exponent)) + BigInt(kept || "0");
  const rounded = /[1-9]/.test(dropped);
  if (rounded) {
    const first = Number(dropped[0]);
    const beyondHalf = /[1-9]/.test(dropped.slice(1));
    if (first > 5 || (first === 5 && (beyondHalf || magnitude % 2n === 1n))) magnitude += 1n;
  }
  if (magnitude > BigInt(Number.MAX_SAFE_INTEGER)) return refuse();
  const exactZero = !/[1-9]/.test(`${whole}${fraction}`);
  const minor = Number(magnitude);
  return {
    minor: negative && minor !== 0 ? -minor : minor,
    rounded,
    // A sub-unit amount can round to zero. Its direction still follows the
    // provider's exact sign, not the rounded integer.
    sign: exactZero ? 0 : negative ? -1 : 1,
  };
}

/** The feed convention applied to an exact amount that may have rounded to zero. */
export function stagedDirection(money) {
  return directionFor(money.minor !== 0 ? money.minor : money.sign);
}

/**
 * The durable marker for a rounded ledger figure. Schema 46 is pinned for this
 * release, so there is no column for it: the qualifier rides on the row's own
 * source locator, which already names the provider figure it came from, and
 * minorRoundedFields in fin-d1.js is the one reader. The exact decimal stays in
 * fin_transactions.source_amount_decimal and in the staged rows.
 */
export function balanceRoundingQualifier(current, available) {
  const fields = [current.rounded && "current", available.rounded && "available"].filter(Boolean);
  return fields.length ? `${MINOR_ROUNDED_QUALIFIER}=${fields.join(",")}` : "";
}

function legacyAccountSlug(itemRef, accountRef) {
  return `plaid-${itemRef}-${accountRef}`.toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-").slice(0, 64);
}

function accountIdentityError(code = "plaid_account_identity_conflict") {
  return Object.assign(new Error(code === "plaid_transaction_account_unreviewed"
    ? "A staged transaction does not belong to the reviewed account inventory. The connection needs review before its history can advance."
    : "An existing bank account identity is ambiguous. Its ledger was preserved and needs supervised review."), { code });
}

/** Preserve exact historical mappings; new identities use a case-sensitive digest. */
async function resolveAccountMappings(env, { tenantId, itemRef, accounts }) {
  if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > 250) {
    throw accountIdentityError();
  }
  const ids = accounts.map(account => account.providerAccountId);
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) {
    throw accountIdentityError();
  }
  const candidates = await Promise.all(ids.map(async providerAccountId => ({
    providerAccountId,
    legacySlug: legacyAccountSlug(itemRef, providerAccountId),
    canonicalSlug: `plaid-${(await plaidPublicAccountRef(tenantId, itemRef, providerAccountId)).slice(5)}`,
  })));
  const sourceFeed = feedScopeKey(itemRef);
  const result = await env.DB.prepare(
    `SELECT account_slug,external_ref,source_feed FROM fin_accounts
      WHERE tenant_id=? AND superseded_by_id IS NULL
        AND (source_feed=? OR account_slug IN (SELECT value FROM json_each(?)))`,
  ).bind(tenantId, sourceFeed, JSON.stringify(candidates.flatMap(row => [row.legacySlug, row.canonicalSlug]))).all();
  if (!Array.isArray(result?.results)) throw accountIdentityError();
  const existing = result.results;
  const mappings = candidates.map(candidate => {
    const exact = existing.filter(row => row.source_feed === sourceFeed && row.external_ref === candidate.providerAccountId);
    const legacy = existing.find(row => row.account_slug === candidate.legacySlug);
    const canonical = existing.find(row => row.account_slug === candidate.canonicalSlug);
    if (exact.length > 1 ||
        (legacy && (legacy.source_feed !== sourceFeed || legacy.external_ref !== candidate.providerAccountId)) ||
        (canonical && (canonical.source_feed !== sourceFeed || canonical.external_ref !== candidate.providerAccountId)) ||
        (legacy && candidates.some(other => other.providerAccountId !== candidate.providerAccountId && other.legacySlug === candidate.legacySlug))) {
      throw accountIdentityError();
    }
    return { providerAccountId: candidate.providerAccountId, accountSlug: exact[0]?.account_slug || candidate.canonicalSlug };
  });
  if (new Set(mappings.map(row => row.accountSlug)).size !== mappings.length) throw accountIdentityError();
  return mappings;
}

function balanceObservation(value, stamp) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value ||
      !Number.isFinite(Date.parse(stamp)) || Date.parse(value) > Date.parse(stamp)) {
    throw Object.assign(new Error("The staged balance observation time needs review before promotion."), { code: "plaid_balance_observation_invalid" });
  }
  return value;
}

function stagedProvenance(json) {
  let provenance;
  try { provenance = JSON.parse(json || "{}"); } catch { provenance = null; }
  return provenance && typeof provenance === "object" && !Array.isArray(provenance) ? provenance : null;
}

// Ready windows may have been staged by an older Worker. Recheck the original
// decimals rather than trusting a previously truncated integer or USD fallback.
// The rounding flags are rederived here too: a stored integer that matches its
// decimal only after rounding, but carries no rounding flag, came from a writer
// that did not declare it, so it is replayed rather than promoted as exact.
async function validateStagedMoney(env, details, staged, mappings) {
  const needsReplay = (message) => Object.assign(new Error(message), { code: "plaid_amount_not_representable" });
  const accountMappings = mappings.map(mapping => {
    const row = staged.find(account => account.providerAccountId === mapping.providerAccountId);
    const currency = supportedCurrency(row.iso_currency_code);
    const current = providerMinorUnits(row.current_balance_decimal, currency);
    const available = providerMinorUnits(row.available_balance_decimal, currency);
    if (row.currency !== currency || row.current_balance_minor !== current.minor || row.available_balance_minor !== available.minor) {
      throw needsReplay("The staged balance amount needs an exact replay before promotion.");
    }
    const provenance = stagedProvenance(row.provenance_json);
    if (!provenance) {
      throw Object.assign(new Error("The staged balance observation needs review before promotion."), { code: "plaid_balance_observation_invalid" });
    }
    if ((provenance.current_balance_minor_rounded === true) !== current.rounded ||
        (provenance.available_balance_minor_rounded === true) !== available.rounded) {
      throw needsReplay("The staged balance rounding needs an exact replay before promotion.");
    }
    return { ...mapping, currency, currentMinor: current.minor, availableMinor: available.minor,
      locatorQualifier: balanceRoundingQualifier(current, available),
      observedAt: balanceObservation(provenance.observedAt ?? row.started_at, details.stamp) };
  });
  let afterOperation = "", afterId = "";
  for (;;) {
    const rows = (await env.DB.prepare(
      `SELECT operation,provider_transaction_id,amount_decimal,amount_minor,direction,iso_currency_code,provenance_json
         FROM plaid_sync_stage_transactions
        WHERE tenant_id=? AND window_ref=? AND operation IN ('added','modified')
          AND (operation>? OR (operation=? AND provider_transaction_id>?))
        ORDER BY operation,provider_transaction_id LIMIT 500`,
    ).bind(details.tenantId, details.windowRef, afterOperation, afterOperation, afterId).all())?.results;
    if (!Array.isArray(rows)) throw accountIdentityError();
    for (const row of rows) {
      const money = providerMinorUnits(row.amount_decimal, supportedCurrency(row.iso_currency_code));
      if (money.minor === null || row.amount_minor !== Math.abs(money.minor) || row.direction !== stagedDirection(money)) {
        throw needsReplay("The staged transaction amount needs an exact replay before promotion.");
      }
      if ((stagedProvenance(row.provenance_json)?.amount_minor_rounded === true) !== money.rounded) {
        throw needsReplay("The staged transaction rounding needs an exact replay before promotion.");
      }
    }
    if (rows.length < 500) break;
    afterOperation = rows.at(-1).operation;
    afterId = rows.at(-1).provider_transaction_id;
  }
  return accountMappings;
}

const PLAID_NO_AUTOMATIC_RETRY_PATHS = new Set([
  "/item/public_token/exchange",
  "/item/remove",
]);

function providerOptions(fetchImpl, body, path, singleAttempt) {
  return {
    method: "POST",
    body,
    fetchImpl,
    ...(singleAttempt || PLAID_NO_AUTOMATIC_RETRY_PATHS.has(path) ? { maxAttempts: 1 } : {}),
    maxResponseBytes: 2 * 1024 * 1024,
  };
}

export async function callPlaid(env, path, body, { fetchImpl = fetch, now = null, nowImpl = null, singleAttempt = false } = {}) {
  const config = bankFeedConfig(env);
  if (config.provider !== PROVIDER) throw new Error("the Plaid runtime requires the named Plaid profile");
  const clockStart = Date.now();
  const { data } = await providerJson(PROVIDER, `${config.apiBase}${path}`, {...providerOptions(fetchImpl, {
    client_id: config.clientId,
    secret: config.secret,
    ...body,
  }, path, singleAttempt), ...(nowImpl ? {nowImpl} : now ? {nowImpl:()=>Date.parse(now)+Math.max(0,Date.now()-clockStart)} : {})});
  return data || {};
}

// An access token belongs to the environment recorded at Link completion.
// The ordinary secret is valid only for the configured environment; mixed
// Items require that environment's explicit Worker secret, never a fallback.
function plaidItemEnvironment(env, item) {
  if (!["sandbox", "production"].includes(item.environment)) {
    throw Object.assign(new Error("The saved bank environment needs review."), {code:"PLAID_ENVIRONMENT_INVALID"});
  }
  const configured = env.BANK_FEED_ENV === "production" ? "production" : "sandbox";
  const secret = env[`BANK_FEED_${item.environment.toUpperCase()}_SECRET`] ||
    (item.environment === configured ? env.BANK_FEED_SECRET : null);
  if (!secret) throw Object.assign(new Error("Bank keys for this connection's environment are missing."),
    {code:"PLAID_ENVIRONMENT_NOT_CONFIGURED"});
  return {...env, BANK_FEED_ENV:item.environment, BANK_FEED_SECRET:secret,
    // An explicit compatible aggregator remains supported in its configured
    // environment; it cannot redirect a different environment's access token.
    ...(item.environment !== configured ? {BANK_FEED_API_BASE:undefined} : {})};
}

function providerOutcomeUnknown(error) {
  if (!(error instanceof ProviderSyncError)) return false;
  return Number(error.status || 0) >= 500 ||
    ["transport_error", "timeout", "deadline_exceeded", "aborted"].includes(String(error.code || ""));
}

function unknownOutcomeError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  error.outcome_unknown = true;
  error.retry_safe = false;
  return error;
}

async function itemRow(env, tenantId, itemRef) {
  return env.DB.prepare(
    `SELECT item_ref,institution_ref,institution_label,access_ciphertext,access_iv,key_version,
            environment,cursor,status,status_detail,last_synced_at,removed_at,refresh_owner
       FROM bank_feed_items WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL`,
  ).bind(tenantId, itemRef).first();
}

async function linkRow(env, tenantId, sessionRef) {
  return env.DB.prepare(
    `SELECT session_ref,request_fingerprint,mode,item_ref,state,link_ciphertext,link_iv,
            link_key_version,link_expires_at,public_token_fingerprint,receipt_json
       FROM plaid_link_operations WHERE tenant_id=? AND session_ref=?`,
  ).bind(tenantId, sessionRef).first();
}

function linkDecisionRow(row) {
  return {
    requestFingerprint: row.request_fingerprint,
    state: row.state,
    receipt: row.link_ciphertext ? {
      expiresAt: row.link_expires_at,
      ciphertext: row.link_ciphertext,
      iv: row.link_iv,
      keyVersion: row.link_key_version,
    } : (row.receipt_json ? JSON.parse(row.receipt_json) : null),
  };
}

function refuseRejectedHandoff(row) {
  if (row?.state !== "manual_recovery" || !row.receipt_json) return;
  let receipt;
  try { receipt = JSON.parse(row.receipt_json); } catch { return; }
  if (receipt.code === "INVALID_PUBLIC_TOKEN" && receipt.recovery === "new_link_session") {
    throw new PlaidAccountEntityError("plaid_link_handoff_rejected",
      "The bank connection handoff is no longer usable. Start a new Link session.", 409);
  }
}

async function refuseStaleCompletion(env, tenantId, row, stamp) {
  // A mismatch cannot release a possibly consumed handoff or erase a completed
  // receipt's binding. Only pre-exchange fingerprints are safe to reset.
  if (row.state === "exchange_started") {
    throw unknownOutcomeError("PLAID_EXCHANGE_OUTCOME_UNKNOWN",
      "Another completion claimed this one-time Plaid handoff. Its result needs review.");
  }
  await env.DB.prepare(
    `UPDATE plaid_link_operations SET public_token_fingerprint=NULL,updated_at=?
      WHERE tenant_id=? AND session_ref=? AND state IN ('link_ready','link_completed')
        AND public_token_fingerprint=?`,
  ).bind(stamp, tenantId, row.session_ref, row.public_token_fingerprint).run();
  throw new PlaidAccountEntityError("LINK_SESSION_STALE",
    "This saved bank connection session is no longer usable. Start the connection again.", 409);
}

export async function createPlaidLinkToken(env, {
  url,
  mode = "connect",
  itemRef = null,
  sessionRef = null,
  fetchImpl = fetch,
  now = null,
} = {}) {
  const config = bankFeedConfig(env);
  const { tenantId, endUserRef } = tenantReference(env);
  const stamp = nowIso(now);
  const ref = sessionRef || crypto.randomUUID();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(ref)) {
    const error = new Error("Plaid Link needs a stable retry identity");
    error.code = "plaid_link_request_id_required";
    throw error;
  }
  const normalizedMode = mode === "reauthorise" ? "reauthorise" : "connect";
  // Check before replaying a saved Link receipt too. A balance discrepancy
  // cannot be repaired by signing in, even through an old repair URL.
  if (normalizedMode === "reauthorise") {
    const gap = await env.DB.prepare(`SELECT h.last_error_code FROM bank_feed_items i
      LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
      WHERE i.tenant_id=? AND i.item_ref=? AND i.removed_at IS NULL AND i.status='connected'
        AND EXISTS (SELECT 1 FROM bank_balance_checks b WHERE b.tenant_id=i.tenant_id
          AND b.item_ref=i.item_ref AND b.provider='plaid' AND b.unresolved_gap=1)`)
      .bind(tenantId,itemRef).first();
    if (gap && !bankOwnerRecoveryRequired(gap.last_error_code)) {
      throw Object.assign(new Error("Your bank is connected."), {code:"plaid_update_not_needed"});
    }
  }
  const requestFingerprint = await sha256Hex(JSON.stringify({
    tenantId, normalizedMode, itemRef: itemRef || null, origin: new URL(url).origin,
  }));
  await env.DB.prepare(
    `INSERT INTO plaid_link_operations
       (tenant_id,session_ref,request_fingerprint,mode,item_ref,state,created_at,updated_at)
     VALUES (?,?,?,?,?,'new',?,?) ON CONFLICT(tenant_id,session_ref) DO NOTHING`,
  ).bind(tenantId, ref, requestFingerprint, normalizedMode, itemRef, stamp, stamp).run();
  let row = await linkRow(env, tenantId, ref);
  refuseRejectedHandoff(row);
  const decision = plaidLinkTokenDecision(linkDecisionRow(row), requestFingerprint, {
    now: Date.parse(stamp),
  });
  if (decision.action === "return_link_receipt") {
    const linkToken = await decryptAccessReference(env, decision.receipt);
    return {
      link_token: linkToken,
      expiration: decision.receipt.expiresAt,
      session_ref: ref,
      mode: normalizedMode,
      redirect_uri: redirectUriFor(url),
      environment: config.environment,
      replayed: true,
    };
  }

  let accessToken = null;
  if (normalizedMode === "reauthorise") {
    const item = await itemRow(env, tenantId, itemRef);
    if (!item) throw new Error("that connection is not on this brain");
    accessToken = await decryptAccessReference(env, {
      ciphertext: item.access_ciphertext,
      iv: item.access_iv,
      keyVersion: item.key_version,
    });
  }
  await env.DB.prepare(
    `UPDATE plaid_link_operations SET state='link_create_started',updated_at=?
      WHERE tenant_id=? AND session_ref=?`,
  ).bind(stamp, tenantId, ref).run();
  const request = buildPlaidLinkTokenRequest({
    mode: normalizedMode,
    clientName: config.displayName,
    endUserRef,
    redirectUri: redirectUriFor(url),
    webhookUri: `${new URL(url).origin}${PLAID_WEBHOOK_PATH}`,
    accessToken,
    countryCodes: config.countryCodes,
    daysRequested: BACKFILL_DAYS,
  });
  const created = await callPlaid(env, "/link/token/create", request, { fetchImpl });
  const sealed = await encryptAccessReference(env, created.link_token);
  const expiresAt = created.expiration || new Date(Date.parse(stamp) + 30 * 60_000).toISOString();
  // Opening Link can be abandoned, so keep the item's last known health for scheduled sync.
  await env.DB.prepare(
    `UPDATE plaid_link_operations
        SET state='link_ready',link_ciphertext=?,link_iv=?,link_key_version=?,
            link_expires_at=?,updated_at=?
      WHERE tenant_id=? AND session_ref=?`,
  ).bind(sealed.ciphertext, sealed.iv, sealed.keyVersion, expiresAt, stamp, tenantId, ref).run();
  return {
    link_token: created.link_token,
    expiration: expiresAt,
    session_ref: ref,
    mode: normalizedMode,
    redirect_uri: redirectUriFor(url),
    environment: config.environment,
    replayed: false,
  };
}

// The replacement writer fence also covers a bank that was linked again. Only the
// owner's own new sign-in may pass it, inside one atomic batch.
function signInLatch(env,tenantId,itemRef,on) {
  return env.DB.prepare(`UPDATE plaid_item_replacements SET publishing=?
      WHERE tenant_id=? AND new_item_ref=? AND published_revision>0
        AND state IN ('active','history_review','candidate_staged')`).bind(on,tenantId,itemRef);
}

export async function completePlaidLink(env, {
  sessionRef,
  publicToken = null,
  institutionRef = null,
  institutionLabel = null,
  accounts = null,
  fetchImpl = fetch,
  now = null,
} = {}) {
  const config = bankFeedConfig(env);
  const { tenantId } = tenantReference(env);
  const stamp = nowIso(now);
  await assertBankProviderTransitionAllows(env, PROVIDER);
  const row = await linkRow(env, tenantId, sessionRef);
  if (!row) throw new Error("that Plaid Link session is not on this brain");
  refuseRejectedHandoff(row);
  if (row.mode === "reauthorise") {
    if (row.state === "completed" && row.receipt_json) {
      return { ...JSON.parse(row.receipt_json), replayed: true };
    }
    if (!["link_ready", "link_completed"].includes(row.state)) {
      throw new Error("Plaid update Link has not completed its reviewed session");
    }
    plaidLinkCompletion({ mode: row.mode });
    await env.DB.prepare(
      `UPDATE plaid_link_operations SET state='link_completed',updated_at=?
        WHERE tenant_id=? AND session_ref=?`,
    ).bind(stamp, tenantId, sessionRef).run();
    const item = await itemRow(env, tenantId, row.item_ref);
    if (!item) throw new Error("that connection is not on this brain");
    const accessToken = await decryptAccessReference(env, {
      ciphertext: item.access_ciphertext,
      iv: item.access_iv,
      keyVersion: item.key_version,
    });
    let health;
    try {
      health = await callPlaid(env, "/item/get", { access_token: accessToken }, { fetchImpl });
    } catch (error) {
      await env.DB.batch([signInLatch(env,tenantId,row.item_ref,1),env.DB.prepare(
        `UPDATE bank_feed_items SET status='reauth_required',
            status_detail='Bank sign-in returned, but provider health could not be confirmed.',last_error_at=?
          WHERE tenant_id=? AND item_ref=?`,
      ).bind(stamp, tenantId, row.item_ref),signInLatch(env,tenantId,row.item_ref,0)]);
      error.code ||= "PLAID_UPDATE_HEALTH_UNAVAILABLE";
      throw error;
    }
    if (!health?.item || health.item.item_id !== row.item_ref || health.item.error) {
      await env.DB.batch([signInLatch(env,tenantId,row.item_ref,1),env.DB.prepare(
        `UPDATE bank_feed_items SET status='reauth_required',
            status_detail='Bank sign-in returned, but the provider still reports that this connection needs attention.',last_error_at=?
          WHERE tenant_id=? AND item_ref=?`,
      ).bind(stamp, tenantId, row.item_ref),signInLatch(env,tenantId,row.item_ref,0)]);
      const error = new Error("Plaid update completed without a healthy matching Item");
      error.code = "PLAID_UPDATE_HEALTH_NOT_CONFIRMED";
      throw error;
    }
    const receipt = {
      item_ref: row.item_ref,
      updated: true,
      exchanged: false,
      health_verified: true,
      verified_at: nowIso(now),
      replayed: false,
    };
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE plaid_link_operations SET state='completed',receipt_json=?,completed_at=?,updated_at=?
          WHERE tenant_id=? AND session_ref=?`,
      ).bind(JSON.stringify(receipt), stamp, stamp, tenantId, sessionRef),
      signInLatch(env,tenantId,row.item_ref,1),
      env.DB.prepare(
        `UPDATE bank_feed_items SET status='connected',status_detail=NULL,last_error_at=NULL,
            institution_ref=COALESCE(institution_ref,?)
          WHERE tenant_id=? AND item_ref=?`,
      ).bind(typeof health.item.institution_id === "string" && health.item.institution_id.length <= 200
        ? health.item.institution_id : null, tenantId, row.item_ref),
      // A bank that was linked again is planned once a day. After a sign-in it is due now.
      env.DB.prepare(`UPDATE plaid_reconciliation SET state='pending',due_at=?,updated_at=?
          WHERE tenant_id=? AND item_ref=? AND state='complete'`).bind(stamp, stamp, tenantId, row.item_ref),
      signInLatch(env,tenantId,row.item_ref,0),
    ]);
    return receipt;
  }

  const token = plaidLinkCompletion({ mode: row.mode, publicToken }).publicToken;
  const requestFingerprint = await sha256Hex(token);
  if (row.public_token_fingerprint && row.public_token_fingerprint !== requestFingerprint) {
    return refuseStaleCompletion(env, tenantId, row, stamp);
  }
  if (row.state === "completed" && row.receipt_json) return JSON.parse(row.receipt_json);
  if (!["link_ready", "link_completed", "exchange_started"].includes(row.state)) {
    throw new Error("Plaid Link has not completed its reviewed session");
  }
  if (row.state === "exchange_started") {
    const decision = plaidExchangeDecision({
      requestFingerprint,
      state: row.state,
      receipt: null,
    }, requestFingerprint);
    throw unknownOutcomeError(decision.code, decision.reason);
  }
  const claim = await env.DB.prepare(
    `UPDATE plaid_link_operations
        SET state='exchange_started',public_token_fingerprint=?,updated_at=?
      WHERE tenant_id=? AND session_ref=? AND state IN ('link_ready','link_completed')
        AND (public_token_fingerprint IS NULL OR public_token_fingerprint=?)
        AND NOT EXISTS (
          SELECT 1 FROM plaid_link_operations other WHERE other.tenant_id=?
            AND other.session_ref<>? AND other.mode='connect' AND other.state='exchange_started'
        )`,
  ).bind(requestFingerprint, stamp, tenantId, sessionRef, requestFingerprint, tenantId, sessionRef).run();
  if (Number(claim?.meta?.changes ?? claim?.changes ?? 0) !== 1) {
    const current = await linkRow(env, tenantId, sessionRef);
    if (current?.public_token_fingerprint && current.public_token_fingerprint !== requestFingerprint) {
      return refuseStaleCompletion(env, tenantId, current, stamp);
    }
    if (current?.state === "link_ready" || current?.state === "link_completed") {
      throw new PlaidAccountEntityError("plaid_connection_in_progress",
        "Another bank connection is finishing. Check its result before starting another connection.", 409);
    }
    throw unknownOutcomeError(
      "PLAID_EXCHANGE_OUTCOME_UNKNOWN",
      "Another request claimed this one-time Plaid handoff. Retry this same connection session to recover its durable receipt.",
    );
  }
  // Review under the atomic exchange claim. A review refusal has made no
  // provider call, so this one session may return to its safe pre-exchange state.
  // Unknown provider outcomes below deliberately keep the claim held.
  try {
    await assertPlaidConnectionDistinct(env, { tenantId, institutionRef, accounts });
  } catch (error) {
    await env.DB.prepare(
      `UPDATE plaid_link_operations SET state='link_ready',public_token_fingerprint=NULL,updated_at=?
        WHERE tenant_id=? AND session_ref=? AND state='exchange_started' AND public_token_fingerprint=?`,
    ).bind(stamp, tenantId, sessionRef, requestFingerprint).run();
    throw error;
  }
  let exchanged;
  try {
    exchanged = await callPlaid(env, "/item/public_token/exchange", {
      public_token: token,
    }, { fetchImpl });
  } catch (error) {
    // Only this documented, definitive rejection releases the global new-Link
    // claim. Transport failures, 5xx, unexpected bodies and other errors cannot
    // establish whether the single-use exchange was accepted.
    if (error instanceof ProviderSyncError && error.status === 400 && error.code === "INVALID_PUBLIC_TOKEN") {
      await env.DB.prepare(
        `UPDATE plaid_link_operations SET state='manual_recovery',public_token_fingerprint=NULL,receipt_json=?,updated_at=?
          WHERE tenant_id=? AND session_ref=? AND state='exchange_started' AND public_token_fingerprint=?`,
      ).bind(JSON.stringify({ status: "rejected", code: "INVALID_PUBLIC_TOKEN", recovery: "new_link_session" }),
        stamp, tenantId, sessionRef, requestFingerprint).run();
      throw new PlaidAccountEntityError("plaid_link_handoff_rejected",
        "The bank connection handoff is no longer usable. Start a new Link session.", 409);
    }
    if (providerOutcomeUnknown(error)) {
      throw unknownOutcomeError(
        "PLAID_EXCHANGE_OUTCOME_UNKNOWN",
        "Plaid may have accepted the one-time connection handoff, but its response did not return safely.",
        error,
      );
    }
    throw error;
  }
  if (!exchanged.item_id || !exchanged.access_token) throw new Error("Plaid returned no usable Item");
  const sealed = await encryptAccessReference(env, exchanged.access_token);
  const receipt = {
    item_ref: exchanged.item_id,
    institution_label: institutionLabel,
    environment: config.environment,
    history: {
      state: "queued",
      provider_history_state: PLAID_HISTORY_STATE.UNKNOWN,
      partial: true,
      requested_days: BACKFILL_DAYS,
    },
  };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO bank_feed_items
         (tenant_id,item_ref,institution_ref,institution_label,access_ciphertext,access_iv,
          key_version,environment,status,connected_at)
       VALUES (?,?,?,?,?,?,?,?,'connected',?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         institution_ref=COALESCE(excluded.institution_ref,bank_feed_items.institution_ref),
         institution_label=COALESCE(excluded.institution_label,bank_feed_items.institution_label),
         access_ciphertext=excluded.access_ciphertext,access_iv=excluded.access_iv,
         key_version=excluded.key_version,status='connected',status_detail=NULL,removed_at=NULL`,
    ).bind(tenantId, exchanged.item_id, institutionRef, institutionLabel, sealed.ciphertext,
      sealed.iv, sealed.keyVersion, config.environment, stamp),
    env.DB.prepare(
      `INSERT INTO bank_feed_backfill (tenant_id,item_ref,requested_days,state,queued_at)
       VALUES (?,?,?,'queued',?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET state='queued',last_error=NULL`,
    ).bind(tenantId, exchanged.item_id, BACKFILL_DAYS, stamp),
    env.DB.prepare(
      `INSERT INTO plaid_reconciliation
         (tenant_id,item_ref,reason,state,due_at,attempts,updated_at)
       VALUES (?,?,'initial','pending',?,0,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET reason='initial',state='pending',due_at=excluded.due_at,updated_at=excluded.updated_at`,
    ).bind(tenantId, exchanged.item_id, stamp, stamp),
    env.DB.prepare(
      `UPDATE plaid_link_operations
          SET state='completed',item_ref=?,receipt_json=?,link_ciphertext=NULL,link_iv=NULL,
              link_key_version=NULL,completed_at=?,updated_at=?
        WHERE tenant_id=? AND session_ref=?`,
    ).bind(exchanged.item_id, JSON.stringify(receipt), stamp, stamp, tenantId, sessionRef),
  ]);
  return receipt;
}

function stagedAccount(account, observedAt) {
  const normalized = normalisePlaidAccount(account);
  const currency = supportedCurrency(normalized.isoCurrencyCode);
  const kind = accountKindFor(normalized.type, normalized.subtype);
  const current = providerMinorUnits(normalized.currentBalance, currency);
  const available = providerMinorUnits(normalized.availableBalance, currency);
  return {
    ...normalized,
    accountKind: kind,
    balanceRole: balanceRoleFor(kind),
    currency,
    // currentBalance/availableBalance keep the provider's exact decimal text.
    currentBalanceMinor: current.minor,
    availableBalanceMinor: available.minor,
    provenance: {
      ...normalized.provenance,
      observedAt,
      ...(current.rounded ? { current_balance_minor_rounded: true } : {}),
      ...(available.rounded ? { available_balance_minor_rounded: true } : {}),
    },
  };
}

function transactionStageRows(accountMappings, page) {
  const map = (operation, values) => values.map((transaction) => {
    const currency = supportedCurrency(transaction.isoCurrencyCode);
    const money = providerMinorUnits(transaction.amount, currency);
    return {
      operation,
      pageIndex: page.pageIndex,
      providerTransactionId: transaction.providerTransactionId,
      pendingTransactionId: transaction.pendingTransactionId,
      providerAccountId: transaction.providerAccountId,
      accountSlug: accountMappings.get(transaction.providerAccountId) || null,
      amountDecimal: transaction.amount,
      amountMinor: money.minor === null ? null : Math.abs(money.minor),
      direction: money.minor === null ? null : stagedDirection(money),
      isoCurrencyCode: transaction.isoCurrencyCode,
      unofficialCurrencyCode: transaction.unofficialCurrencyCode,
      date: transaction.date,
      authorizedDate: transaction.authorizedDate,
      pending: transaction.pending ? 1 : 0,
      name: transaction.name,
      merchantName: transaction.merchantName,
      categoryPrimary: transaction.categoryPrimary,
      categoryDetailed: transaction.categoryDetailed,
      plaidDetails: transaction.plaidDetails,
      provenance: money.rounded
        ? { ...transaction.provenance, amount_minor_rounded: true }
        : transaction.provenance,
    };
  });
  return [
    ...map("added", page.added),
    ...map("modified", page.modified),
    ...page.removed.map((removed) => ({
      operation: "removed",
      pageIndex: page.pageIndex,
      providerTransactionId: removed.providerTransactionId,
    })),
  ];
}

function stageAccountsStatement(env, tenantId, windowRef, accounts) {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO plaid_sync_stage_accounts
       (tenant_id,window_ref,provider_account_id,account_slug,name,mask,account_type,account_subtype,
        current_balance_decimal,available_balance_decimal,current_balance_minor,available_balance_minor,
        account_kind,balance_role,currency,iso_currency_code,unofficial_currency_code,provenance_json)
     SELECT ?,?,
       json_extract(value,'$.providerAccountId'),json_extract(value,'$.accountSlug'),
       json_extract(value,'$.name'),json_extract(value,'$.mask'),json_extract(value,'$.type'),
       json_extract(value,'$.subtype'),json_extract(value,'$.currentBalance'),
       json_extract(value,'$.availableBalance'),json_extract(value,'$.currentBalanceMinor'),
       json_extract(value,'$.availableBalanceMinor'),json_extract(value,'$.accountKind'),
       json_extract(value,'$.balanceRole'),json_extract(value,'$.currency'),
       json_extract(value,'$.isoCurrencyCode'),json_extract(value,'$.unofficialCurrencyCode'),
       json(json_extract(value,'$.provenance'))
     FROM json_each(?)`,
  ).bind(tenantId, windowRef, JSON.stringify(accounts));
}

function stageTransactionsStatement(env, tenantId, windowRef, rows) {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO plaid_sync_stage_transactions
       (tenant_id,window_ref,page_index,operation,provider_transaction_id,pending_transaction_id,
        provider_account_id,account_slug,amount_decimal,amount_minor,direction,iso_currency_code,
        unofficial_currency_code,posted_on,authorized_on,pending,description,merchant_name,
        category_primary,category_detailed,provenance_json,plaid_details_json)
     SELECT ?,?,json_extract(value,'$.pageIndex'),json_extract(value,'$.operation'),
       json_extract(value,'$.providerTransactionId'),json_extract(value,'$.pendingTransactionId'),
       json_extract(value,'$.providerAccountId'),json_extract(value,'$.accountSlug'),
       json_extract(value,'$.amountDecimal'),json_extract(value,'$.amountMinor'),
       json_extract(value,'$.direction'),json_extract(value,'$.isoCurrencyCode'),
       json_extract(value,'$.unofficialCurrencyCode'),json_extract(value,'$.date'),
       json_extract(value,'$.authorizedDate'),json_extract(value,'$.pending'),
       json_extract(value,'$.name'),json_extract(value,'$.merchantName'),
       json_extract(value,'$.categoryPrimary'),json_extract(value,'$.categoryDetailed'),
       CASE WHEN json_extract(value,'$.provenance') IS NULL THEN NULL
            ELSE json(json_extract(value,'$.provenance')) END,
       json_extract(value,'$.plaidDetails')
     FROM json_each(?)`,
  ).bind(tenantId, windowRef, JSON.stringify(rows));
}

async function syncWindowRow(env, tenantId, itemRef, stamp, lease) {
  let row = await env.DB.prepare(
    `SELECT window_ref,original_cursor,resume_cursor,next_page_index,added_count,modified_count,
            removed_count,mutation_restarts,state,provider_history_state,cursor_history_json
       FROM plaid_sync_windows WHERE tenant_id=? AND item_ref=?`,
  ).bind(tenantId, itemRef).first();
  let restartLegacyWindow = false;
  if (row && ["staging", "ready", "retryable"].includes(row.state)) {
    let cursorDigests;
    try { cursorDigests = JSON.parse(row.cursor_history_json); }
    catch { throw new PlaidProtocolError("INVALID_SYNC_CURSOR_HISTORY", "The bank refresh cursor history could not be verified"); }
    const verified = await validatePlaidSyncCursorHistory({
      originalCursor: row.original_cursor, resumeCursor: row.resume_cursor,
      pageIndex: Number(row.next_page_index), cursorDigests, complete: row.state === "ready",
    });
    restartLegacyWindow = verified === null;
    if (verified) row.cursor_digests = verified;
  }
  const backfill = await env.DB.prepare(
    "SELECT provider_history_state FROM bank_feed_backfill WHERE tenant_id=? AND item_ref=?",
  ).bind(tenantId, itemRef).first();
  // A webhook describes provider availability, not the contents of a completed
  // staged snapshot. Only a later actual fetch may use that newer history hint.
  if (row && ["staging", "retryable"].includes(row.state)) {
    const merged = mergePlaidHistoryState(
      row.provider_history_state,
      backfill?.provider_history_state,
    );
    if (merged !== row.provider_history_state) {
      await runPlaidSyncBatch(env, lease, [env.DB.prepare(
        "UPDATE plaid_sync_windows SET provider_history_state=?,updated_at=? WHERE tenant_id=? AND item_ref=?",
      ).bind(merged, stamp, tenantId, itemRef)]);
      row = { ...row, provider_history_state: merged };
    }
  }
  if (!row || restartLegacyWindow || !["staging", "ready", "retryable"].includes(row.state)) {
    const item = await itemRow(env, tenantId, itemRef);
    const historyState = mergePlaidHistoryState(
      backfill?.provider_history_state,
      row?.provider_history_state,
    );
    const windowRef = crypto.randomUUID();
    const discardUnprovenPrefix = restartLegacyWindow ? [
      env.DB.prepare("DELETE FROM plaid_sync_stage_transactions WHERE tenant_id=? AND window_ref=?").bind(tenantId, row.window_ref),
      env.DB.prepare("DELETE FROM plaid_sync_stage_accounts WHERE tenant_id=? AND window_ref=?").bind(tenantId, row.window_ref),
    ] : [];
    await runPlaidSyncBatch(env, lease, [...discardUnprovenPrefix, env.DB.prepare(
      `INSERT INTO plaid_sync_windows
         (tenant_id,item_ref,window_ref,original_cursor,resume_cursor,next_page_index,state,
          provider_history_state,started_at,updated_at)
       VALUES (?,?,?,?,?,0,'staging',?,?,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         window_ref=excluded.window_ref,original_cursor=excluded.original_cursor,
         resume_cursor=excluded.resume_cursor,next_page_index=0,added_count=0,modified_count=0,
         removed_count=0,mutation_restarts=0,state='staging',started_at=excluded.started_at,
         provider_history_state=excluded.provider_history_state,updated_at=excluded.updated_at,
         last_error_code=NULL,completed_at=NULL,cursor_history_json='[]'`,
    ).bind(tenantId, itemRef, windowRef, item?.cursor || null, item?.cursor || null,
      historyState, stamp, stamp)]);
    row = await env.DB.prepare(
      `SELECT window_ref,original_cursor,resume_cursor,next_page_index,added_count,modified_count,
              removed_count,mutation_restarts,state,provider_history_state,cursor_history_json
         FROM plaid_sync_windows WHERE tenant_id=? AND item_ref=?`,
    ).bind(tenantId, itemRef).first();
  }
  row.cursor_digests = await validatePlaidSyncCursorHistory({
    originalCursor: row.original_cursor, resumeCursor: row.resume_cursor,
    pageIndex: Number(row.next_page_index), cursorDigests: JSON.parse(row.cursor_history_json),
    complete: row.state === "ready",
  });
  return row;
}

async function restoreReadyWindowAssignmentInventory(env, { tenantId, itemRef, windowRef, stamp, lease }) {
  const staged = (await env.DB.prepare(
    `SELECT provider_account_id AS providerAccountId
       FROM plaid_sync_stage_accounts
      WHERE tenant_id=? AND window_ref=? ORDER BY provider_account_id`,
  ).bind(tenantId, windowRef).all())?.results || [];
  // Schema 30 can be installed while an older Worker-owned window is already
  // ready to promote. Reconstruct only the opaque owner references from that
  // durable staged inventory. No provider call and no default entity is needed.
  await discoverPlaidAccountAssignments(env, {
    tenantId,
    itemRef,
    accounts: staged,
    at: stamp,
    runBatch: statements => runPlaidSyncBatch(env, lease, statements),
  });
}

function promotionStatements(env, {
  tenantId,
  itemRef,
  windowRef,
  finalCursor,
  historyState,
  stamp,
  accountMappings,
  observedAt,
  cloud = false,
  resumedSnapshot = false,
}) {
  const sourceFeed = feedScopeKey(itemRef);
  const interval = Math.min(Math.max(Number(env.BANK_FEED_RECONCILE_MINUTES) || DEFAULT_RECONCILE_MINUTES, 15), 1440);
  // Availability hints cannot prove fetched history without a reusable cursor.
  // An empty initial response is a successful poll, so use the normal cadence.
  const historicalComplete = Boolean(finalCursor) && historyState === PLAID_HISTORY_STATE.HISTORICAL;
  const nextDue = new Date(Date.parse(stamp) + (historicalComplete || !finalCursor ? interval : 5) * 60_000).toISOString();
  // All statements inspect this marker inside the same fenced transaction. A
  // webhook/assignment arriving after the first provider read must survive;
  // even a same-millisecond event changes the reason away from sync_fetch.
  const pendingFor = (tenant, item) => resumedSnapshot ? "1=1" :
    `COALESCE((SELECT r.reason FROM plaid_reconciliation r WHERE r.tenant_id=${tenant} AND r.item_ref=${item}), '')<>'sync_fetch'`;
  const pendingItem = pendingFor("?1", "?2");
  const pendingStage = pendingFor("s.tenant_id", "(SELECT w.item_ref FROM plaid_sync_windows w WHERE w.tenant_id=s.tenant_id AND w.window_ref=s.window_ref)");
  // The request receipt, not the first transaction, bounds an empty history.
  // queued_at is no earlier than Link's request, so this inclusive start is
  // conservative. Missing/invalid receipts never manufacture coverage.
  const requestedStart = `(SELECT date(substr(b.queued_at,1,10),printf('-%d days',b.requested_days-1))
    FROM bank_feed_backfill b WHERE b.tenant_id=s.tenant_id
      AND b.item_ref=(SELECT w.item_ref FROM plaid_sync_windows w
        WHERE w.tenant_id=s.tenant_id AND w.window_ref=s.window_ref)
      AND b.requested_days BETWEEN 1 AND 730 AND b.unread_lines=0
      AND date(substr(b.queued_at,1,10),'+0 days')=substr(b.queued_at,1,10)
      AND b.queued_at<=(SELECT w.started_at FROM plaid_sync_windows w
        WHERE w.tenant_id=s.tenant_id AND w.window_ref=s.window_ref))`;
  return [
    // Old Workers persisted lossy slugs in ready/staging payloads. Re-resolve
    // from exact Item/account authority before use, without moving ledger rows.
    env.DB.prepare(
      `UPDATE plaid_sync_stage_accounts AS s SET account_slug=(
         SELECT json_extract(value,'$.accountSlug') FROM json_each(?3)
          WHERE json_extract(value,'$.providerAccountId')=s.provider_account_id)
        WHERE s.tenant_id=?1 AND s.window_ref=?2`,
    ).bind(tenantId, windowRef, JSON.stringify(accountMappings)),
    env.DB.prepare(
      `UPDATE plaid_sync_stage_transactions AS t SET account_slug=(
         SELECT s.account_slug FROM plaid_sync_stage_accounts s
          WHERE s.tenant_id=t.tenant_id AND s.window_ref=t.window_ref
            AND s.provider_account_id=t.provider_account_id)
        WHERE t.tenant_id=?1 AND t.window_ref=?2 AND t.operation IN ('added','modified')`,
    ).bind(tenantId, windowRef),
    env.DB.prepare(
      `SELECT CASE WHEN
          EXISTS (SELECT 1 FROM plaid_sync_windows WHERE tenant_id=?1 AND window_ref=?2 AND item_ref=?4 AND state='ready')
          AND NOT EXISTS (
            SELECT 1 FROM plaid_sync_stage_transactions t
            LEFT JOIN plaid_sync_stage_accounts s
              ON s.tenant_id=t.tenant_id AND s.window_ref=t.window_ref
             AND s.provider_account_id=t.provider_account_id AND s.account_slug=t.account_slug
            WHERE t.tenant_id=?1 AND t.window_ref=?2 AND t.operation IN ('added','modified')
              AND s.provider_account_id IS NULL)
          AND NOT EXISTS (
            SELECT account_slug FROM plaid_sync_stage_accounts WHERE tenant_id=?1 AND window_ref=?2
             GROUP BY account_slug HAVING account_slug IS NULL OR COUNT(*)<>1)
          AND NOT EXISTS (
            SELECT 1 FROM plaid_sync_stage_accounts s
            JOIN fin_accounts f ON f.tenant_id=s.tenant_id AND f.source_feed=?3
              AND f.external_ref=s.provider_account_id AND f.superseded_by_id IS NULL
            WHERE s.tenant_id=?1 AND s.window_ref=?2 AND f.account_slug<>s.account_slug)
          AND NOT EXISTS (
            SELECT 1 FROM plaid_sync_stage_accounts s
            JOIN fin_accounts f ON f.tenant_id=s.tenant_id AND f.account_slug=s.account_slug AND f.superseded_by_id IS NULL
            JOIN plaid_account_entity_assignments a ON a.tenant_id=s.tenant_id AND a.item_ref=?4 AND a.provider_account_id=s.provider_account_id
            WHERE s.tenant_id=?1 AND s.window_ref=?2 AND (
              COALESCE(f.source_feed,'')<>?3 OR COALESCE(f.external_ref,'')<>s.provider_account_id OR
              (f.entity_slug<>a.entity_slug AND (
                EXISTS (SELECT 1 FROM fin_transactions t
                  WHERE t.tenant_id=f.tenant_id AND t.account_slug=f.account_slug) OR
                EXISTS (SELECT 1 FROM fin_balance_snapshots b
                  WHERE b.tenant_id=f.tenant_id AND b.account_slug=f.account_slug)))))
          AND NOT EXISTS (
            SELECT 1 FROM plaid_sync_stage_transactions s
            JOIN fin_transactions t ON t.tenant_id=s.tenant_id AND t.txn_uid=('plaid:'||s.provider_transaction_id)
              AND t.superseded_by_id IS NULL
            WHERE s.tenant_id=?1 AND s.window_ref=?2 AND s.operation IN ('added','modified')
              AND COALESCE(t.source_feed,'')<>?3)
        THEN 1 ELSE json_extract('plaid account containment changed','$') END AS account_containment_guard`,
    ).bind(tenantId, windowRef, sourceFeed, itemRef),
    // The preflight gives the owner a useful assignment_required result. This
    // guard runs again inside the promotion batch so a concurrent entity
    // retirement or reassignment cannot create a partial promotion. A malformed
    // JSON expression deliberately aborts and rolls back the complete batch.
    env.DB.prepare(
      `SELECT CASE WHEN
          EXISTS (SELECT 1 FROM plaid_sync_stage_accounts
                   WHERE tenant_id=? AND window_ref=?)
          AND NOT EXISTS (
            SELECT 1 FROM plaid_sync_stage_accounts s
            LEFT JOIN plaid_account_entity_assignments a
              ON a.tenant_id=s.tenant_id AND a.item_ref=?
             AND a.provider_account_id=s.provider_account_id
            LEFT JOIN fin_entities e
              ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
             AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
            WHERE s.tenant_id=? AND s.window_ref=?
              AND (a.entity_slug IS NULL OR e.entity_slug IS NULL)
          )
        THEN 1 ELSE json_extract('plaid account assignment required','$') END AS assignment_guard`,
    ).bind(tenantId, windowRef, itemRef, tenantId, windowRef),
    env.DB.prepare(
      `INSERT INTO fin_accounts
         (tenant_id,account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,
          feed_mode,external_ref,provenance,source_feed,basis_state,recorded_at,
          source_iso_currency_code,source_unofficial_currency_code)
       SELECT s.tenant_id,s.account_slug,a.entity_slug,s.name,
              (SELECT i.institution_label FROM bank_feed_items i WHERE i.tenant_id=s.tenant_id AND i.item_ref=a.item_ref),
              s.account_kind,s.balance_role,s.mask,s.currency,
              'live',s.provider_account_id,'feed',?,'confirmed',?,s.iso_currency_code,s.unofficial_currency_code
         FROM plaid_sync_stage_accounts s
         JOIN plaid_account_entity_assignments a
           ON a.tenant_id=s.tenant_id AND a.item_ref=? AND a.provider_account_id=s.provider_account_id
         JOIN fin_entities e
           ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
          AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
        WHERE s.tenant_id=? AND s.window_ref=?
       ON CONFLICT(tenant_id,account_slug) WHERE superseded_by_id IS NULL DO UPDATE SET
         entity_slug=excluded.entity_slug,label=excluded.label,institution=excluded.institution,
         account_kind=excluded.account_kind,balance_role=excluded.balance_role,
         mask=excluded.mask,currency=excluded.currency,feed_mode='live',external_ref=excluded.external_ref,
         source_iso_currency_code=excluded.source_iso_currency_code,
         source_unofficial_currency_code=excluded.source_unofficial_currency_code,
         provenance='feed',source_feed=excluded.source_feed,basis_state='confirmed',recorded_at=excluded.recorded_at`,
    ).bind(sourceFeed, stamp, itemRef, tenantId, windowRef),
    env.DB.prepare(
      `SELECT CASE WHEN NOT EXISTS (
         SELECT 1 FROM json_each(?3) m
         JOIN fin_balance_snapshots b ON b.tenant_id=?1
          AND b.account_slug=json_extract(m.value,'$.accountSlug')
          AND b.as_of_date=substr(json_extract(m.value,'$.observedAt'),1,10) AND b.provenance='feed'
         WHERE COALESCE(b.source_feed,'')<>?2
       ) THEN 1 ELSE json_extract('plaid balance source containment changed','$') END AS balance_source_guard`,
    ).bind(tenantId, sourceFeed, JSON.stringify(accountMappings)),
    env.DB.prepare(
      `INSERT INTO fin_balance_snapshots
         (tenant_id,account_slug,as_of_date,current_minor,available_minor,currency,
          provenance,source_locator,source_feed,basis_state,recorded_at)
       SELECT ?1,json_extract(m.value,'$.accountSlug'),substr(json_extract(m.value,'$.observedAt'),1,10),
              json_extract(m.value,'$.currentMinor'),json_extract(m.value,'$.availableMinor'),
              json_extract(m.value,'$.currency'),'feed',
              'plaid/balance/'||?3||'/'||s.provider_account_id||COALESCE(json_extract(m.value,'$.locatorQualifier'),''),
              ?2,'confirmed',json_extract(m.value,'$.observedAt')
         FROM json_each(?4) m
         JOIN plaid_sync_stage_accounts s ON s.tenant_id=?1 AND s.window_ref=?3
          AND s.provider_account_id=json_extract(m.value,'$.providerAccountId')
          AND s.account_slug=json_extract(m.value,'$.accountSlug')
        WHERE 1
       ON CONFLICT(tenant_id,account_slug,as_of_date,provenance) DO UPDATE SET
         current_minor=excluded.current_minor,available_minor=excluded.available_minor,
         currency=excluded.currency,source_locator=excluded.source_locator,
         basis_state=excluded.basis_state,recorded_at=excluded.recorded_at
       WHERE fin_balance_snapshots.source_feed=excluded.source_feed
         AND excluded.recorded_at>=fin_balance_snapshots.recorded_at`,
    ).bind(tenantId, sourceFeed, windowRef, JSON.stringify(accountMappings)),
    // A loan balance is an obligation even when the provider supplies no
    // transactions. Do not infer terms or guarantee findings from that balance,
    // and do not create a second debt beside an owner-maintained linked row.
    env.DB.prepare(
      `INSERT INTO fin_obligations
         (tenant_id,obligation_uid,entity_slug,kind,label,account_slug,balance_minor,
          balance_as_of,currency,provenance,source_locator,source_feed,basis_state,recorded_at)
       SELECT f.tenant_id,'plaid-obligation:'||f.account_slug,f.entity_slug,f.account_kind,
              f.label,f.account_slug,json_extract(m.value,'$.currentMinor'),
              substr(json_extract(m.value,'$.observedAt'),1,10),f.currency,'feed',
              'plaid/balance/'||?3||'/'||s.provider_account_id||COALESCE(json_extract(m.value,'$.locatorQualifier'),''),
              ?2,'confirmed',json_extract(m.value,'$.observedAt')
         FROM json_each(?4) m
         JOIN plaid_sync_stage_accounts s ON s.tenant_id=?1 AND s.window_ref=?3
          AND s.provider_account_id=json_extract(m.value,'$.providerAccountId')
          AND s.account_slug=json_extract(m.value,'$.accountSlug')
         JOIN fin_accounts f ON f.tenant_id=s.tenant_id AND f.account_slug=s.account_slug
          AND f.superseded_by_id IS NULL AND f.source_feed=?2
        WHERE f.account_kind IN ('loan','line_of_credit') AND NOT EXISTS (
          SELECT 1 FROM fin_obligations o WHERE o.tenant_id=f.tenant_id
            AND o.account_slug=f.account_slug AND o.superseded_by_id IS NULL
            AND o.obligation_uid<>'plaid-obligation:'||f.account_slug)
       ON CONFLICT(tenant_id,obligation_uid) WHERE superseded_by_id IS NULL DO UPDATE SET
         entity_slug=excluded.entity_slug,kind=excluded.kind,label=excluded.label,
         balance_minor=excluded.balance_minor,balance_as_of=excluded.balance_as_of,
         currency=excluded.currency,source_locator=excluded.source_locator,recorded_at=excluded.recorded_at
       WHERE fin_obligations.provenance='feed' AND fin_obligations.source_feed=excluded.source_feed
         AND fin_obligations.account_slug=excluded.account_slug
         AND excluded.recorded_at>=fin_obligations.recorded_at`,
    ).bind(tenantId, sourceFeed, windowRef, JSON.stringify(accountMappings)),
    env.DB.prepare(
      `INSERT INTO fin_account_coverage
         (tenant_id,account_slug,coverage_status,covered_from,covered_to,basis_note,
          computed_at,provenance,source_feed,basis_state,recorded_at)
       SELECT s.tenant_id,s.account_slug,
              CASE WHEN ? AND NOT (${pendingStage}) AND COALESCE(MIN(t.posted_on),(
                     SELECT c.covered_from FROM fin_account_coverage c
                      WHERE c.tenant_id=s.tenant_id AND c.account_slug=s.account_slug
                        AND c.source_feed=? AND c.superseded_by_id IS NULL),${requestedStart}) IS NOT NULL THEN 'complete'
                   WHEN COUNT(t.provider_transaction_id)>0 THEN 'partial' ELSE 'missing' END,
              CASE WHEN ? AND NOT (${pendingStage}) AND ${requestedStart} IS NOT NULL
                   THEN MIN(COALESCE(MIN(t.posted_on),${requestedStart}),${requestedStart})
                   ELSE MIN(t.posted_on) END,
              CASE WHEN ? THEN substr(?,1,10) ELSE MAX(t.posted_on) END,
              CASE WHEN ${pendingStage} THEN 'Saved activity is available. Checking for newer bank activity.'
                   WHEN ? AND COALESCE(MIN(t.posted_on),(
                     SELECT c.covered_from FROM fin_account_coverage c
                      WHERE c.tenant_id=s.tenant_id AND c.account_slug=s.account_slug
                        AND c.source_feed=? AND c.superseded_by_id IS NULL),${requestedStart}) IS NOT NULL
                     THEN 'Plaid completed the requested history window.'
                   WHEN COUNT(t.provider_transaction_id)>0 THEN 'Plaid history is still arriving.'
                   ELSE 'No dated transaction coverage has promoted yet.' END,
              ?,'feed',?,'confirmed',?
         FROM plaid_sync_stage_accounts s
         JOIN plaid_account_entity_assignments a
           ON a.tenant_id=s.tenant_id AND a.item_ref=? AND a.provider_account_id=s.provider_account_id
         JOIN fin_entities e
           ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
          AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
         LEFT JOIN plaid_sync_stage_transactions t
           ON t.tenant_id=s.tenant_id AND t.window_ref=s.window_ref
          AND t.provider_account_id=s.provider_account_id AND t.operation IN ('added','modified')
        WHERE s.tenant_id=? AND s.window_ref=?
        GROUP BY s.tenant_id,s.account_slug
       ON CONFLICT(tenant_id,account_slug) WHERE superseded_by_id IS NULL DO UPDATE SET
         coverage_status=excluded.coverage_status,
         covered_from=CASE WHEN fin_account_coverage.covered_from IS NULL THEN excluded.covered_from
                           WHEN excluded.covered_from IS NULL THEN fin_account_coverage.covered_from
                           ELSE MIN(fin_account_coverage.covered_from,excluded.covered_from) END,
         covered_to=CASE WHEN fin_account_coverage.covered_to IS NULL THEN excluded.covered_to
                         WHEN excluded.covered_to IS NULL THEN fin_account_coverage.covered_to
                         ELSE MAX(fin_account_coverage.covered_to,excluded.covered_to) END,
         basis_note=excluded.basis_note,
         computed_at=excluded.computed_at,provenance='feed',source_feed=excluded.source_feed,
         basis_state='confirmed',recorded_at=excluded.recorded_at`,
    ).bind(
      historicalComplete ? 1 : 0,
      sourceFeed,
      historicalComplete ? 1 : 0,
      historicalComplete ? 1 : 0,
      observedAt,
      historicalComplete ? 1 : 0,
      sourceFeed,
      stamp,
      sourceFeed,
      stamp,
      itemRef,
      tenantId,
      windowRef,
    ),
    env.DB.prepare(
      `INSERT INTO fin_transactions
         (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,raw_amount_minor,
          raw_sign_convention,currency,description,payee,category,category_basis_state,pending,external_id,
          provenance,source_locator,source_feed,basis_state,recorded_at,pending_transaction_id,
          source_iso_currency_code,source_unofficial_currency_code,source_amount_decimal,
          source_provider,source_window_ref,source_page_index)
       SELECT tenant_id,'plaid:'||provider_transaction_id,account_slug,posted_on,amount_minor,direction,
              CASE WHEN direction='inflow' THEN -amount_minor ELSE amount_minor END,
              'feed_positive_amount_is_outflow',iso_currency_code,
              description,merchant_name,COALESCE(category_detailed,category_primary),'proposed',COALESCE(pending,0),
              provider_transaction_id,'feed',
              'plaid/transactions/'||provider_transaction_id||CASE
                WHEN json_extract(provenance_json,'$.amount_minor_rounded')=1 THEN '${MINOR_ROUNDED_QUALIFIER}' ELSE '' END,?,
              'confirmed',?,pending_transaction_id,iso_currency_code,unofficial_currency_code,
              amount_decimal,'plaid',window_ref,page_index
         FROM plaid_sync_stage_transactions
        WHERE tenant_id=? AND window_ref=? AND operation IN ('added','modified')
        ORDER BY page_index,operation
       ON CONFLICT(tenant_id,txn_uid) WHERE superseded_by_id IS NULL DO UPDATE SET
         account_slug=excluded.account_slug,posted_on=excluded.posted_on,amount_minor=excluded.amount_minor,
         direction=excluded.direction,raw_amount_minor=excluded.raw_amount_minor,currency=excluded.currency,
         description=excluded.description,payee=excluded.payee,pending=excluded.pending,
         category=CASE WHEN fin_transactions.category_basis_state='confirmed'
           THEN fin_transactions.category ELSE excluded.category END,
         category_basis_state=CASE WHEN fin_transactions.category_basis_state='confirmed'
           THEN 'confirmed' ELSE 'proposed' END,
         pending_transaction_id=excluded.pending_transaction_id,source_locator=excluded.source_locator,
         source_iso_currency_code=excluded.source_iso_currency_code,
         source_unofficial_currency_code=excluded.source_unofficial_currency_code,
         source_amount_decimal=excluded.source_amount_decimal,source_window_ref=excluded.source_window_ref,
         source_page_index=excluded.source_page_index,removed_at=NULL,removal_reason=NULL,recorded_at=excluded.recorded_at`,
    ).bind(sourceFeed, stamp, tenantId, windowRef),
    env.DB.prepare(
      `INSERT INTO fin_plaid_transaction_evidence (transaction_id,plaid_details_json)
       SELECT t.id,s.plaid_details_json
       FROM plaid_sync_stage_transactions s JOIN fin_transactions t
         ON t.tenant_id=s.tenant_id AND t.txn_uid='plaid:'||s.provider_transaction_id
         AND t.source_window_ref=s.window_ref AND t.source_page_index=s.page_index AND t.superseded_by_id IS NULL
       WHERE s.tenant_id=? AND s.window_ref=? AND s.operation IN ('added','modified')
         AND s.plaid_details_json IS NOT NULL
       ORDER BY s.operation
       ON CONFLICT(transaction_id) DO UPDATE SET plaid_details_json=excluded.plaid_details_json`,
    ).bind(tenantId, windowRef),
    env.DB.prepare(
      `UPDATE fin_transactions SET removed_at=?,removal_reason='replaced by its posted Plaid transaction'
        WHERE tenant_id=? AND source_feed=? AND removed_at IS NULL AND pending=1 AND external_id IN (
          SELECT pending_transaction_id FROM plaid_sync_stage_transactions
           WHERE tenant_id=? AND window_ref=? AND operation IN ('added','modified')
             AND pending_transaction_id IS NOT NULL
        )`,
    ).bind(stamp, tenantId, sourceFeed, tenantId, windowRef),
    env.DB.prepare(
      `UPDATE fin_transactions SET removed_at=?,removal_reason='Plaid withdrew this transaction'
        WHERE tenant_id=? AND source_feed=? AND removed_at IS NULL AND external_id IN (
          SELECT provider_transaction_id FROM plaid_sync_stage_transactions
           WHERE tenant_id=? AND window_ref=? AND operation='removed'
        )`,
    ).bind(stamp, tenantId, sourceFeed, tenantId, windowRef),
    env.DB.prepare(
      `UPDATE bank_feed_items SET cursor=COALESCE(NULLIF(?3,''),cursor),
          cursor_updated_at=CASE WHEN NULLIF(?3,'') IS NOT NULL THEN ?4 ELSE cursor_updated_at END,last_synced_at=?5,
          status='connected',status_detail=CASE
            WHEN ${pendingItem} THEN 'Saved activity is available. Checking for newer bank activity.'
            WHEN ?6 THEN NULL
            ELSE 'Plaid is still preparing historical transactions. The available activity is partial.' END,
          last_error_at=NULL WHERE tenant_id=?1 AND item_ref=?2`,
    ).bind(tenantId, itemRef, finalCursor, stamp, observedAt, historicalComplete ? 1 : 0),
    env.DB.prepare(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_successful_sync_at,data_through,last_cloud_success_at)
      SELECT ?1,?2,?3,substr(?3,1,10),CASE WHEN ?5 THEN ?3 END WHERE ?4 AND NOT (${pendingItem})
      ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_successful_sync_at=excluded.last_successful_sync_at,
        data_through=excluded.data_through,last_error_code=NULL,last_error_meaning=NULL,
        last_cloud_success_at=COALESCE(excluded.last_cloud_success_at,last_cloud_success_at),
        last_cloud_error_code=CASE WHEN ?5 THEN NULL ELSE last_cloud_error_code END`)
      .bind(tenantId,itemRef,stamp,historicalComplete ? 1 : 0,cloud ? 1 : 0),
    // History progress comes from the promoted window itself, read inside this
    // batch before the window row is deleted below, so a mutation restart or a
    // replayed ready window can never count its pages twice. Like the generic
    // feed, progress stops accruing once the history load has completed.
    // unread_lines stays as it is: Plaid refuses a whole page rather than
    // storing a line it cannot read, and that refusal is a visible retry.
    env.DB.prepare(
      `UPDATE bank_feed_backfill SET
          pages_done=pages_done+CASE WHEN state='complete' THEN 0 ELSE COALESCE((
            SELECT w.next_page_index FROM plaid_sync_windows w
             WHERE w.tenant_id=?1 AND w.item_ref=?2 AND w.window_ref=?6),0) END,
          transactions_seen=transactions_seen+CASE WHEN state='complete' THEN 0 ELSE COALESCE((
            SELECT w.added_count+w.modified_count FROM plaid_sync_windows w
             WHERE w.tenant_id=?1 AND w.item_ref=?2 AND w.window_ref=?6),0) END,
          state=CASE WHEN ?3 AND NOT (${pendingItem}) THEN 'complete' ELSE 'running' END,
          provider_history_state=CASE
            WHEN provider_history_state='HISTORICAL_UPDATE_COMPLETE' OR ?4='HISTORICAL_UPDATE_COMPLETE' THEN 'HISTORICAL_UPDATE_COMPLETE'
            WHEN provider_history_state='INITIAL_UPDATE_COMPLETE' OR ?4='INITIAL_UPDATE_COMPLETE' THEN 'INITIAL_UPDATE_COMPLETE'
            WHEN provider_history_state='NOT_READY' OR ?4='NOT_READY' THEN 'NOT_READY'
            ELSE 'TRANSACTIONS_UPDATE_STATUS_UNKNOWN' END,
          finished_at=CASE WHEN ?3 AND NOT (${pendingItem}) THEN ?5 ELSE NULL END,last_error=NULL
        WHERE tenant_id=?1 AND item_ref=?2`,
    ).bind(tenantId, itemRef, historicalComplete ? 1 : 0, historyState, observedAt, windowRef),
    env.DB.prepare("DELETE FROM plaid_sync_stage_transactions WHERE tenant_id=? AND window_ref=?")
      .bind(tenantId, windowRef),
    env.DB.prepare("DELETE FROM plaid_sync_stage_accounts WHERE tenant_id=? AND window_ref=?")
      .bind(tenantId, windowRef),
    env.DB.prepare("DELETE FROM plaid_sync_windows WHERE tenant_id=? AND item_ref=?")
      .bind(tenantId, itemRef),
    env.DB.prepare(
      `INSERT INTO plaid_reconciliation
         (tenant_id,item_ref,reason,state,due_at,attempts,last_error_code,updated_at)
       VALUES (?1,?2,'refresh_pending','pending',?5,0,NULL,?5)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         reason=CASE WHEN ?6 OR plaid_reconciliation.reason<>'sync_fetch' THEN 'refresh_pending' ELSE ?3 END,
         state='pending',
         due_at=CASE WHEN ?6 OR plaid_reconciliation.reason<>'sync_fetch' THEN ?5 ELSE ?4 END,
         attempts=0,last_error_code=NULL,updated_at=?5`,
    ).bind(tenantId, itemRef, historicalComplete ? "scheduled" : "history_pending", nextDue, stamp, resumedSnapshot ? 1 : 0),
    // Read the atomic decision, not a later independently changing queue row.
    env.DB.prepare("SELECT reason,due_at FROM plaid_reconciliation WHERE tenant_id=? AND item_ref=?")
      .bind(tenantId, itemRef),
  ];
}

/** The owner-facing sentence for a sync that is waiting only on account choices. */
export function plaidAssignmentWaitDetail(count) {
  const one = Number(count) === 1;
  return `${count} ${one ? "account needs" : "accounts need"} an owner choice before ` +
    `${one ? "its" : "their"} transactions can load. Choose who owns each account on the Connect a bank page.`;
}

function assignmentBlockedResult(itemRef, readiness, receipt = {}) {
  return {
    item_ref: itemRef,
    ok: false,
    partial: true,
    status: readiness.state,
    assignment_required: readiness.state === "assignment_required",
    unavailable: readiness.state === "unavailable",
    code: readiness.code,
    account_count: readiness.account_count,
    assignments_remaining: readiness.assignment_required,
    invalid_assignments: readiness.invalid_assignments || 0,
    cursor_advanced: false,
    ...receipt,
  };
}

async function promotePlaidWindow(env, details, receipt = {}) {
  await assertBankProviderTransitionAllows(env, PROVIDER);
  const staged = (await env.DB.prepare(
    `SELECT s.provider_account_id AS providerAccountId,s.currency,s.iso_currency_code,
            s.current_balance_decimal,s.available_balance_decimal,s.current_balance_minor,
            s.available_balance_minor,s.provenance_json,w.started_at
       FROM plaid_sync_stage_accounts s JOIN plaid_sync_windows w
         ON w.tenant_id=s.tenant_id AND w.window_ref=s.window_ref
      WHERE s.tenant_id=? AND s.window_ref=? ORDER BY s.provider_account_id`,
  ).bind(details.tenantId, details.windowRef).all())?.results;
  const identities = await resolveAccountMappings(env, { ...details, accounts: staged });
  const accountMappings = await validateStagedMoney(env, details, staged, identities);
  const unmatched = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM plaid_sync_stage_transactions t
      WHERE t.tenant_id=? AND t.window_ref=? AND t.operation IN ('added','modified')
        AND NOT EXISTS (SELECT 1 FROM plaid_sync_stage_accounts s
          WHERE s.tenant_id=t.tenant_id AND s.window_ref=t.window_ref
            AND s.provider_account_id=t.provider_account_id)`,
  ).bind(details.tenantId, details.windowRef).first();
  if (!unmatched || Number(unmatched.n) !== 0) throw accountIdentityError("plaid_transaction_account_unreviewed");
  const readiness = await plaidAccountAssignmentReadiness(env, details);
  if (!readiness.ready) return assignmentBlockedResult(details.itemRef, readiness, receipt);
  // Window start is a conservative observation bound even for ready rows from
  // older Workers whose updated_at was overwritten by a later history webhook.
  const startedAt = balanceObservation(staged[0]?.started_at, details.stamp);
  // A retry with zero saved pages fetches all accounts and pages anew.
  // Only use that later cut when every account confirms the fresh read.
  const observedAt = details.resumedSnapshot === false && accountMappings.every(a => a.observedAt === details.stamp)
    ? details.stamp : startedAt;
  let promotion;
  try {
    const result = await runPlaidSyncBatch(env, details.lease, promotionStatements(env, { ...details, accountMappings, observedAt }));
    promotion = result.at(-1)?.results?.[0];
    if (!promotion || !["refresh_pending", "scheduled", "history_pending"].includes(promotion.reason)) {
      throw new Error("The committed bank refresh receipt could not be verified");
    }
  } catch (error) {
    if (error instanceof PlaidSyncLeaseError) throw error;
    // If authority changed between the read and the transactional guard, report
    // the new owner action instead of turning it into a generic provider error.
    const after = await plaidAccountAssignmentReadiness(env, details);
    if (!after.ready) return assignmentBlockedResult(details.itemRef, after, receipt);
    throw error;
  }
  return { ...receipt, promoted: true, refresh_pending: promotion.reason === "refresh_pending" };
}

export async function syncPlaidItem(env, itemRef, { fetchImpl = fetch, now = null, hardDeadlineAt = null, actor = null, scheduled = actor === 'cloud' } = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = nowIso(now);
  // Retry timing spans the whole invocation, including successful account reads
  // and earlier pages. Keep the ledger observation stamp separate and fixed.
  const clockStart = Date.now();
  const providerNow = () => Date.parse(stamp) + Math.max(0, Date.now() - clockStart);
  const custodyResult = (code, status = "retryable") => ({
    item_ref: itemRef, ok: false, status, code, cursor_advanced: false,
    ...(status === "busy" ? { busy: true } : {}),
    ...(status === "paused" ? { paused: true } : {}),
  });
  if (env.VECTOR_DRAIN_MODE === "paused-for-upgrade") return custodyResult("PLAID_SYNC_PAUSED", "paused");
  const replacement = await env.DB.prepare(`SELECT operation_ref,old_item_ref,new_item_ref,state FROM plaid_item_replacements
    WHERE tenant_id=? AND ((old_item_ref=? AND state NOT IN ('cancelled','rolled_back')) OR (new_item_ref=? AND state<>'cancelled'))
    ORDER BY CASE WHEN old_item_ref=? THEN 0 ELSE 1 END LIMIT 1`)
    .bind(tenantId,itemRef,itemRef,itemRef).first();
  if (replacement && (replacement.old_item_ref===itemRef || replacement.state==='rolled_back')) return custodyResult('PLAID_REPLACEMENT_HISTORY_RETAINED','busy');
  const item = await itemRow(env, tenantId, itemRef);
  if (!item) return { item_ref: itemRef, ok: false, reason: "that connection is not on this brain" };
  if (actor !== null && actor !== item.refresh_owner) return custodyResult("PLAID_SYNC_NOT_OWNER", "busy");
  if (replacement) {
    const {stageReplacement}=await import('./plaid-item-replacement.js');
    try {
      const result=await stageReplacement(plaidItemEnvironment(env,item),{operationRef:replacement.operation_ref,fetchImpl,autoAdmit:true,now:stamp,actor:actor ?? item.refresh_owner,scheduled});
      const promoted=result.sync_completion.state==='complete';
      return {item_ref:itemRef,ok:promoted,partial:!promoted,promoted,history_kept:true,replacement:result,cursor_advanced:promoted && result.sync_completion.cursor_advanced};
    } catch {return custodyResult('PLAID_REPLACEMENT_REVIEW_PENDING');}
  }
  if (item.removed_at || !["connected", "error"].includes(item.status)) {
    return custodyResult("PLAID_SYNC_ITEM_INACTIVE", "refused");
  }
  let lease;
  try { lease = await claimPlaidSyncLease(env, { tenantId, itemRef, hardDeadlineAt, actor:actor ?? item.refresh_owner }); }
  catch (error) {
    if (error instanceof PlaidSyncLeaseError) return custodyResult(error.code);
    throw error;
  }
  if (!lease) return custodyResult("PLAID_SYNC_BUSY", "busy");
  const cloudProvider = scheduled ? PROVIDER : null;
  const deferIncomplete = async (receipt) => {
    // An owner may finish assignment after our readiness read while this lease
    // is held. Preserve that newer due-now wakeup instead of delaying it again.
    const dueAt = new Date(Date.parse(stamp) + 5 * 60_000).toISOString();
    const statements = [bankErrorStatement(env,tenantId,itemRef,stamp,'BANK_SYNC_PARTIAL',cloudProvider),env.DB.prepare(
      `INSERT INTO plaid_reconciliation
         (tenant_id,item_ref,reason,state,due_at,attempts,last_error_code,updated_at)
       VALUES (?,?,'assignment_wait','pending',?,0,?,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         reason=excluded.reason,state='pending',due_at=excluded.due_at,
         last_error_code=excluded.last_error_code,updated_at=excluded.updated_at
       WHERE NOT (plaid_reconciliation.reason='owner_assignment'
         AND plaid_reconciliation.updated_at>=excluded.updated_at)`,
    ).bind(tenantId, itemRef, dueAt, receipt.code || null, stamp)];
    // Every provider read of this window succeeded, so an earlier failure on
    // the connection is no longer the truth. The owner's choice is the only
    // thing left, and the connection says so instead of keeping a stale error.
    const remaining = Number(receipt.assignments_remaining);
    if (receipt.assignment_required === true && Number.isSafeInteger(remaining) && remaining > 0) {
      statements.push(env.DB.prepare(
        `UPDATE bank_feed_items SET status='connected',status_detail=?,last_error_at=NULL
          WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL AND status IN ('connected','error')`,
      ).bind(plaidAssignmentWaitDetail(remaining), tenantId, itemRef));
    }
    await runPlaidSyncBatch(env, lease, statements);
    return receipt;
  };
  try {
    await renewPlaidSyncLease(env, lease);
    // Every entry point, including an explicit owner wake, shares this floor.
    // Queue writers can retain webhook debt without granting provider access.
    const cooldown = await env.DB.prepare(
      `SELECT provider_retry_not_before,reason FROM plaid_reconciliation WHERE tenant_id=? AND item_ref=?`,
    ).bind(tenantId, itemRef).first();
    if (cooldown?.provider_retry_not_before > stamp) return custodyResult("PLAID_SYNC_COOLDOWN");
    await runPlaidSyncBatch(env, lease, [bankAttemptStatement(env,tenantId,itemRef,stamp,Boolean(cloudProvider))]);
    const accessToken = await decryptAccessReference(env, {
      ciphertext: item.access_ciphertext,
      iv: item.access_iv,
      keyVersion: item.key_version,
    });
    const providerEnv = plaidItemEnvironment(env, item);
    const window = await syncWindowRow(env, tenantId, itemRef, stamp, lease);
    // An earlier discovery can be waiting for owner choices before page one.
    // Preserve that hold before replacing the wake reason with sync_fetch.
    if (cooldown?.reason === "assignment_wait" && window.state === "staging" && window.next_page_index === 0) {
      const review = await plaidAccountAssignmentReadiness(env, { tenantId, windowRef: window.window_ref });
      if (review.account_count > 0 && !review.ready) {
        return await deferIncomplete(assignmentBlockedResult(itemRef, review));
      }
    }
    if (window.state === "ready") {
      await restoreReadyWindowAssignmentInventory(env, {
        tenantId,
        itemRef,
        windowRef: window.window_ref,
        stamp,
        lease,
      });
      const promoted = await promotePlaidWindow(env, {
        tenantId,
        itemRef,
        windowRef: window.window_ref,
        finalCursor: window.resume_cursor,
        historyState: window.provider_history_state,
        stamp,
        lease,
        cloud: Boolean(cloudProvider),
        resumedSnapshot: true,
      });
      if (!promoted.promoted) return await deferIncomplete(promoted);
      const historicalComplete = Boolean(window.resume_cursor) && window.provider_history_state === PLAID_HISTORY_STATE.HISTORICAL && !promoted.refresh_pending;
      if (!historicalComplete) await runPlaidSyncBatch(env,lease,[bankErrorStatement(env,tenantId,itemRef,stamp,'BANK_SYNC_PARTIAL',cloudProvider)]);
      return {
        item_ref: itemRef,
        refresh_pending: promoted.refresh_pending,
        ok: historicalComplete,
        partial: !historicalComplete,
        status: historicalComplete ? "complete" : "partial",
        history_state: historicalComplete ? "complete" : "running",
        provider_history_state: window.provider_history_state,
        finalCursor: window.resume_cursor,
        pageCount: Number(window.next_page_index || 0),
        mutationRestarts: Number(window.mutation_restarts || 0),
        counts: {
          added: Number(window.added_count || 0),
          modified: Number(window.modified_count || 0),
          removed: Number(window.removed_count || 0),
        },
        resumed_promotion: true,
        has_more: false,
      };
    }
    await renewPlaidSyncLease(env, lease);
    // Arm only before the FIRST provider read of a fresh window. A durable
    // prefix belongs to earlier reads, including their notification debt.
    // Rearming on prefix resume or between pages could swallow that webhook.
    if (Number(window.next_page_index || 0) === 0) await runPlaidSyncBatch(env, lease, [env.DB.prepare(
      `INSERT INTO plaid_reconciliation
         (tenant_id,item_ref,reason,state,due_at,attempts,updated_at)
       VALUES (?,?,'sync_fetch','pending',?,0,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         reason='sync_fetch',state='pending',due_at=excluded.due_at,updated_at=excluded.updated_at`,
    ).bind(tenantId, itemRef, stamp, stamp)]);
    const accountPayload = await callPlaid(providerEnv, "/accounts/get", { access_token: accessToken }, { fetchImpl, nowImpl:providerNow });
    await renewPlaidSyncLease(env, lease);
    const normalizedAccounts = (Array.isArray(accountPayload.accounts) ? accountPayload.accounts : [])
      .map(account => stagedAccount(account, stamp));
    const mappings = await resolveAccountMappings(env, { tenantId, itemRef, accounts: normalizedAccounts });
    const accountMappings = new Map(mappings.map(row => [row.providerAccountId, row.accountSlug]));
    const accounts = normalizedAccounts.map(account => ({ ...account, accountSlug: accountMappings.get(account.providerAccountId) }));
    await discoverPlaidAccountAssignments(env, {
      tenantId, itemRef, accounts, at: stamp,
      runBatch: statements => runPlaidSyncBatch(env, lease, statements),
    });
    const result = await stagePlaidSyncWindow({
      originalCursor: window.original_cursor || null,
      originalHistoryState: window.provider_history_state,
      resumeCursor: window.resume_cursor || window.original_cursor || null,
      resumeHistoryState: window.provider_history_state,
      resumePageIndex: Number(window.next_page_index || 0),
      resumeCounts: {
        added: Number(window.added_count || 0),
        modified: Number(window.modified_count || 0),
        removed: Number(window.removed_count || 0),
      },
      resumeCursorDigests: window.cursor_digests,
      requestPage: async ({ cursor, count }) => {
        await renewPlaidSyncLease(env, lease);
        const page = await callPlaid(providerEnv, "/transactions/sync", {
          access_token: accessToken, ...(cursor ? { cursor } : {}), count,
          options: { include_original_description: true },
        }, { fetchImpl, nowImpl:providerNow });
        await renewPlaidSyncLease(env, lease);
        return page;
      },
      resetWindow: async ({ originalCursor, historyState, reason, mutationRestarts = 0, cursorDigests }) => {
        await runPlaidSyncBatch(env, lease, [
          env.DB.prepare("DELETE FROM plaid_sync_stage_transactions WHERE tenant_id=? AND window_ref=?")
            .bind(tenantId, window.window_ref),
          env.DB.prepare("DELETE FROM plaid_sync_stage_accounts WHERE tenant_id=? AND window_ref=?")
            .bind(tenantId, window.window_ref),
          stageAccountsStatement(env, tenantId, window.window_ref, accounts),
          env.DB.prepare(
            `UPDATE plaid_sync_windows SET resume_cursor=?,next_page_index=0,added_count=0,
                modified_count=0,removed_count=0,mutation_restarts=?,state='staging',
                provider_history_state=?,updated_at=?,last_error_code=?,cursor_history_json=?
              WHERE tenant_id=? AND item_ref=?`,
          ).bind(originalCursor, mutationRestarts, historyState, stamp,
            reason === "mutation" ? "pagination_mutation" : null, JSON.stringify(cursorDigests),
            tenantId, itemRef),
        ]);
      },
      stagePage: async (page) => {
        const rows = transactionStageRows(accountMappings, page);
        await runPlaidSyncBatch(env, lease, [
          stageTransactionsStatement(env, tenantId, window.window_ref, rows),
          env.DB.prepare(
            `UPDATE plaid_sync_windows SET resume_cursor=?,next_page_index=?,
                added_count=added_count+?,modified_count=modified_count+?,removed_count=removed_count+?,
                state=?,provider_history_state=?,updated_at=?,cursor_history_json=? WHERE tenant_id=? AND item_ref=?`,
          ).bind(page.nextCursor, page.pageIndex + 1, page.added.length, page.modified.length,
            page.removed.length, page.hasMore ? "staging" : "ready", page.historyState,
            stamp, JSON.stringify(page.cursorDigests), tenantId, itemRef),
        ]);
      },
      promoteWindow: async (receipt) => {
        return promotePlaidWindow(env, {
          tenantId,
          itemRef,
          windowRef: window.window_ref,
          finalCursor: receipt.finalCursor,
          historyState: receipt.historyState,
          stamp,
          lease,
          cloud: Boolean(cloudProvider),
          resumedSnapshot: Number(window.next_page_index || 0) > 0,
        }, receipt);
      },
    });
    if (result.promoted !== true) return await deferIncomplete(result);
    const { historyState: providerHistoryState, ...syncResult } = result;
    const historicalComplete = Boolean(result.finalCursor) && providerHistoryState === PLAID_HISTORY_STATE.HISTORICAL && !result.refresh_pending;
    if (!historicalComplete) await runPlaidSyncBatch(env,lease,[bankErrorStatement(env,tenantId,itemRef,stamp,'BANK_SYNC_PARTIAL',cloudProvider)]);
    return {
      item_ref: itemRef,
      ok: historicalComplete,
      partial: !historicalComplete,
      status: historicalComplete ? "complete" : "partial",
      history_state: historicalComplete ? "complete" : "running",
      provider_history_state: providerHistoryState,
      ...syncResult,
      has_more: false,
    };
  } catch (error) {
    if (error instanceof PlaidSyncLeaseError) {
      return custodyResult(error.code, error.code === "PLAID_SYNC_PAUSED" ? "paused" : "retryable");
    }
    const kind = error instanceof ProviderSyncError ? error.outcome?.kind : "retryable";
    const state = kind === "unavailable" ? "unavailable" : kind === "refused" ? "refused" : "retryable";
    let providerError=error;
    while (providerError?.cause instanceof ProviderSyncError) providerError=providerError.cause;
    const throttled=providerError?.status===429 || boundedCode(providerError)==='RATE_LIMIT_EXCEEDED';
    const code = throttled ? 'RATE_LIMIT_EXCEEDED' : bankFailureCode(PROVIDER,providerError?.code);
    // Never persist or return a free-form provider message, even if it is short.
    const detail = code === 'INVALID_API_KEYS' ? safeFeedError({code})
      : bankOwnerRecoveryRequired(code) ? 'Your bank needs you to sign in again.'
      : throttled ? 'Bank sync is rate-limited, retrying later.'
      : `Bank activity could not be updated (${code}).`;
    const itemStatus = bankOwnerRecoveryRequired(code)
      ? (["USER_PERMISSION_REVOKED", "ITEM_NOT_FOUND", "ACCESS_NOT_GRANTED"].includes(code) ? "permission_revoked" : "reauth_required")
      : "error";
    try {
      const prior = await env.DB.prepare(
        "SELECT attempts,last_error_code FROM plaid_reconciliation WHERE tenant_id=? AND item_ref=?",
      ).bind(tenantId, itemRef).first();
      // Count a consecutive identical invalid-page failure, not unrelated old
      // errors. Retain a daily recovery probe at the cap so a provider fix (or
      // an upgrade) recovers automatically without disconnecting the account.
      const repeatedInvalidPage = code === "INVALID_SYNC_PAGE" && prior?.last_error_code === code && item.status_detail === detail;
      const attempts = repeatedInvalidPage
        ? Math.min(Math.max(Number(prior.attempts) || 0, 0) + 1, 1_000_000)
        : code === "INVALID_SYNC_PAGE" ? 1 : (Number(prior?.attempts) || 0) + 1;
      const consecutiveThrottle=throttled && prior?.last_error_code===code;
      const retryMinutes = code === "INVALID_SYNC_PAGE" || throttled
        ? Math.min(1440, 5 * 2 ** Math.min((throttled && !consecutiveThrottle ? 1 : attempts) - 1, 9)) : 5;
      const dueAt=new Date(Math.max(providerNow()+retryMinutes*60_000,
        Number(error.retry_not_before_ms)||0)).toISOString();
      await runPlaidSyncBatch(env, lease, [
        bankErrorStatement(env,tenantId,itemRef,stamp,code,cloudProvider),
        bankFailureEvent(env,tenantId,stamp,PROVIDER,code,providerError?.status),
        env.DB.prepare(
          `UPDATE plaid_sync_windows SET state=CASE WHEN state='ready' THEN 'ready' ELSE ? END,
              last_error_code=?,updated_at=?
            WHERE tenant_id=? AND item_ref=?`,
        ).bind(state, code, stamp, tenantId, itemRef),
        env.DB.prepare(
          `UPDATE bank_feed_items SET status=?,status_detail=?,last_error_at=?
            WHERE tenant_id=? AND item_ref=?`,
          ).bind(itemStatus, providerError.provider_help_message ?? detail, stamp,
          tenantId, itemRef),
        env.DB.prepare(
          `INSERT INTO plaid_reconciliation
             (tenant_id,item_ref,reason,state,due_at,attempts,last_error_code,updated_at,provider_retry_not_before)
           VALUES (?,?,'sync_failure','retryable',?,?,?,?,?)
           ON CONFLICT(tenant_id,item_ref) DO UPDATE SET state='retryable',due_at=excluded.due_at,
             attempts=excluded.attempts,last_error_code=excluded.last_error_code,
             updated_at=excluded.updated_at,provider_retry_not_before=CASE
               WHEN excluded.provider_retry_not_before IS NULL THEN plaid_reconciliation.provider_retry_not_before
               ELSE MAX(COALESCE(plaid_reconciliation.provider_retry_not_before,''),excluded.provider_retry_not_before) END`,
        ).bind(tenantId, itemRef, dueAt, attempts, code, stamp, throttled ? dueAt : null),
      ]);
    } catch (receiptError) {
      if (receiptError instanceof PlaidSyncLeaseError) return custodyResult(receiptError.code);
      throw receiptError;
    }
    return { item_ref: itemRef, ok: false, status: state, code, reason: detail, cursor_advanced: false };
  } finally {
    await releasePlaidSyncLease(env, lease);
    await reconcileBankFeedHealth(env, stamp);
  }
}

async function syncPlaidFeedSlice(env, {
  maxItems = 3,
  fetchImpl = fetch,
  now = null,
  daily = false,
  actor = null,
  gapItemRef = null,
} = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = nowIso(now);
  if (env.VECTOR_DRAIN_MODE === "paused-for-upgrade") return { ran: 0, items: [], paused: true };
  await reconcileBankFeedHealth(env, stamp);
  // One database-clock budget covers the entire invocation. Moving to another
  // Item must not restart the deadline of an older deployment during cutover.
  const clock = await env.DB.prepare("SELECT unixepoch('now')+? AS hard_deadline_at")
    .bind(PLAID_SYNC_HARD_DEADLINE_SECONDS).first();
  if (!Number.isSafeInteger(clock?.hard_deadline_at)) throw new PlaidSyncLeaseError("PLAID_SYNC_LEASE_UNAVAILABLE");
  const dailyCutoff = new Date(Date.parse(stamp) - BANK_SYNC_SECONDS * 1000).toISOString();
  const attemptCutoff = daily ? new Date(Date.parse(stamp) - 15 * 60_000).toISOString() : dailyCutoff;
  // If cron has missed its daily window, the computer may wake the same Worker
  // pipeline. That request still uses the saved owner's lease and retry floor.
  const rows = (await env.DB.prepare(
    `SELECT i.item_ref,i.refresh_owner
       FROM bank_feed_items i
       LEFT JOIN plaid_reconciliation r ON r.tenant_id=i.tenant_id AND r.item_ref=i.item_ref
       LEFT JOIN bank_feed_health h ON h.tenant_id=i.tenant_id AND h.item_ref=i.item_ref
      WHERE i.tenant_id=?1 AND i.removed_at IS NULL AND i.status IN ('connected','error')
        AND (?7 IS NULL OR (i.item_ref=?7 AND i.status='connected' AND h.last_error_code IS NULL
          AND r.state='pending' AND r.reason='scheduled' AND r.due_at<=?2
          AND EXISTS (SELECT 1 FROM bank_balance_checks b WHERE b.tenant_id=i.tenant_id
            AND b.item_ref=i.item_ref AND b.provider='plaid' AND b.unresolved_gap=1)))
        AND (?5 IS NULL OR i.refresh_owner=?5 OR (?5='laptop' AND i.refresh_owner='cloud'
          AND (h.last_cloud_attempt_at IS NULL OR h.last_cloud_attempt_at<=?6)))
        AND (r.provider_retry_not_before IS NULL OR r.provider_retry_not_before<=?2)
        AND (r.item_ref IS NULL OR (r.state IN ('pending','retryable') AND r.due_at<=?2)
          OR (COALESCE(h.last_attempt_at,i.last_synced_at,i.connected_at)<=?4
            AND (r.state='complete' OR r.due_at<=?2)))
        AND NOT EXISTS (SELECT 1 FROM plaid_item_replacements x WHERE x.tenant_id=i.tenant_id AND x.old_item_ref=i.item_ref AND x.state NOT IN ('cancelled','rolled_back'))
        AND NOT EXISTS (SELECT 1 FROM plaid_sync_leases l
          WHERE l.tenant_id=i.tenant_id AND l.item_ref=i.item_ref AND l.expires_at>unixepoch('now'))
        AND NOT EXISTS (SELECT 1 FROM plaid_revocation_outbox o
          WHERE o.tenant_id=i.tenant_id AND o.item_ref=i.item_ref)
      ORDER BY COALESCE(h.last_attempt_at,i.last_synced_at,''),i.item_ref LIMIT ?3`,
  ).bind(tenantId, stamp, Math.min(Math.max(Number(maxItems) || 3, 1), 10),
    attemptCutoff, actor, dailyCutoff, gapItemRef).all())?.results || [];
  const items = [];
  for (const row of rows) {
    const result = await syncPlaidItem(env, row.item_ref, { fetchImpl, now: stamp, hardDeadlineAt: clock.hard_deadline_at,
      actor: actor === null ? null : row.refresh_owner, scheduled: actor === 'cloud' });
    items.push(result);
    if (result.code === "PLAID_SYNC_DEADLINE") break;
  }
  if (items.some((item) => item.code === "PLAID_SYNC_DEADLINE")) {
    return {
      ran: items.length,
      items,
      bank_activity: {
        decision: "promotion_gate_checked",
        ran: false,
        outcome: "sync_deadline",
        failed: 0,
      },
    };
  }
  const committedPromotions = items.filter((item) => ["complete", "partial"].includes(item.status)).length;
  let bankActivity;
  try {
    // A reviewed move commits projection debt independently of provider work.
    // This lets an ordinary scheduled pass repair a failed move refresh even
    // when no new provider window is due or promoted in this invocation.
    const metadataChanges = await bankActivityRefreshPending(env) ? 1 : 0;
    bankActivity = await writeBankActivityDocuments(env, {
      committedPromotions,
      metadataChanges,
      at: stamp,
    });
  } catch {
    // The ledger promotion is already committed and its lease is released.
    // Projection failures are visible by count but cannot rewrite that result.
    bankActivity = {
      decision: "promotion_gate_checked",
      ran: true,
      outcome: "writer_failed",
      failed: 1,
    };
  }
  const health=await reconcileBankFeedHealth(env, stamp);
  return { ran: items.length, items, bank_activity: bankActivity, health_attention:health?.needs_attention || 0 };
}

async function plaidJwk(env, keyId, fetchImpl, stamp) {
  const cached = await env.DB.prepare(
    "SELECT jwk_json FROM plaid_webhook_keys WHERE key_id=? AND expires_at>?",
  ).bind(keyId, stamp).first();
  if (cached?.jwk_json) return JSON.parse(cached.jwk_json);
  const response = await callPlaid(env, "/webhook_verification_key/get", { key_id: keyId }, { fetchImpl });
  const key = response.key;
  if (!key || key.kid !== keyId) throw new Error("Plaid returned no matching webhook verification key");
  const fetchedAtMs = Date.parse(stamp);
  let expiresAtMs = fetchedAtMs + 24 * 60 * 60_000;
  if (key.expired_at !== null && key.expired_at !== undefined) {
    if (!Number.isSafeInteger(key.expired_at) || key.expired_at <= 0) {
      throw new Error("Plaid returned an invalid webhook key expiry");
    }
    const providerExpiresAtMs = key.expired_at * 1000;
    if (providerExpiresAtMs <= fetchedAtMs) throw new Error("Plaid returned an expired webhook verification key");
    expiresAtMs = Math.min(expiresAtMs, providerExpiresAtMs);
  }
  const expiresAt = new Date(expiresAtMs).toISOString();
  await env.DB.prepare(
    `INSERT INTO plaid_webhook_keys (key_id,jwk_json,fetched_at,expires_at) VALUES (?,?,?,?)
     ON CONFLICT(key_id) DO UPDATE SET jwk_json=excluded.jwk_json,fetched_at=excluded.fetched_at,
       expires_at=excluded.expires_at`,
  ).bind(keyId, JSON.stringify(key), stamp, expiresAt).run();
  return key;
}

export async function handlePlaidWebhook(env, request, { fetchImpl = fetch, now = null } = {}) {
  // Verification key caching and reconciliation receipts are writes too. Ask
  // the provider to retry after cutover; scheduled sync also repairs missed
  // notifications. Do not mutate a database while recovery may restore it.
  if (env.VECTOR_DRAIN_MODE === "paused-for-upgrade") {
    return Response.json({ error: "unavailable", code: "BANK_WRITES_PAUSED", paused: true },
      { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  const stamp = nowIso(now);
  const body = await readPlaidWebhookBody(request);
  if (body.tooLarge) return new Response("payload too large", { status: 413 });
  const rawBodyBytes = body.bytes;
  const verificationJwt = request.headers.get("Plaid-Verification");
  let verified;
  try {
    verified = await verifyPlaidWebhook({
      rawBody: rawBodyBytes,
      verificationJwt,
      getJwk: (keyId) => plaidJwk(env, keyId, fetchImpl, stamp),
      now: Date.parse(stamp),
    });
  } catch {
    return new Response("invalid webhook", { status: 401 });
  }
  let payload;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBodyBytes));
  } catch {
    return new Response("invalid webhook", { status: 400 });
  }
  const { tenantId } = tenantReference(env);
  const seen = await env.DB.prepare(
    "SELECT delivery_id FROM plaid_webhook_events WHERE delivery_id=?",
  ).bind(verified.deliveryId).first();
  const latest = payload.item_id ? await env.DB.prepare(
    "SELECT MAX(issued_at) AS issued_at FROM plaid_webhook_events WHERE tenant_id=? AND item_ref=?",
  ).bind(tenantId, String(payload.item_id)).first() : null;
  const disposition = plaidWebhookDisposition({
    deliverySeen: Boolean(seen),
    issuedAt: verified.issuedAt,
    lastIssuedAt: Number.isInteger(latest?.issued_at) ? latest.issued_at : null,
    payload,
  });
  const replacing = payload.item_id ? await env.DB.prepare(`SELECT operation_ref FROM plaid_item_replacements
    WHERE tenant_id=? AND ((old_item_ref=? AND state NOT IN ('cancelled','rolled_back')) OR (new_item_ref=? AND state<>'cancelled')) LIMIT 1`)
    .bind(tenantId,String(payload.item_id),String(payload.item_id)).first() : null;
  const statements = [
    env.DB.prepare(
      `INSERT INTO plaid_webhook_events
         (delivery_id,tenant_id,item_ref,webhook_type,webhook_code,key_id,issued_at,
          body_sha256,state,received_at) VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(delivery_id) DO NOTHING`,
    ).bind(verified.deliveryId, tenantId, payload.item_id || null, payload.webhook_type || null,
      payload.webhook_code || null, verified.kid, verified.issuedAt, verified.bodyHash,
      disposition.state, stamp),
  ];
  if (payload.item_id && !replacing) statements.push(env.DB.prepare(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_webhook_at)
    SELECT tenant_id,item_ref,? FROM bank_feed_items WHERE tenant_id=? AND item_ref=? AND removed_at IS NULL
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET last_webhook_at=excluded.last_webhook_at`)
    .bind(stamp,tenantId,String(payload.item_id)));
  if (!replacing && disposition.scheduleReconciliation && disposition.itemId) {
    const reason = disposition.state === "out_of_order"
      ? "out_of_order_webhook"
      : disposition.state === "replay"
        ? "webhook_replay_repair"
        : "webhook";
    statements.push(env.DB.prepare(
      `INSERT INTO plaid_reconciliation
         (tenant_id,item_ref,reason,state,due_at,attempts,updated_at)
       VALUES (?,?,?,'pending',?,0,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET reason=excluded.reason,state='pending',
         due_at=excluded.due_at,updated_at=excluded.updated_at`,
    ).bind(tenantId, disposition.itemId, reason, stamp, stamp));
    if (disposition.historyState !== PLAID_HISTORY_STATE.UNKNOWN) {
      statements.push(env.DB.prepare(
        `UPDATE bank_feed_backfill SET provider_history_state=CASE
           WHEN ?='HISTORICAL_UPDATE_COMPLETE' THEN 'HISTORICAL_UPDATE_COMPLETE'
           WHEN ?='INITIAL_UPDATE_COMPLETE' AND provider_history_state IN
                ('TRANSACTIONS_UPDATE_STATUS_UNKNOWN','NOT_READY') THEN 'INITIAL_UPDATE_COMPLETE'
           WHEN ?='NOT_READY' AND provider_history_state='TRANSACTIONS_UPDATE_STATUS_UNKNOWN' THEN 'NOT_READY'
           ELSE provider_history_state END
         WHERE tenant_id=? AND item_ref=?`,
      ).bind(disposition.historyState, disposition.historyState, disposition.historyState,
        tenantId, disposition.itemId));
    }
  }
  await env.DB.batch(statements);
  return new Response("accepted", { status: 200 });
}

export async function drainPlaidRevocations(env, {
  maxItems = 3,
  fetchImpl = fetch,
  now = null,
} = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = nowIso(now);
  const rows = (await env.DB.prepare(
    `SELECT o.item_ref,o.outcome_state,i.access_ciphertext,i.access_iv,i.key_version
       FROM plaid_revocation_outbox o
       JOIN bank_feed_items i ON i.tenant_id=o.tenant_id AND i.item_ref=o.item_ref
      WHERE o.tenant_id=? AND o.state IN ('pending','retryable') AND o.next_attempt_at<=?
      ORDER BY o.requested_at LIMIT ?`,
  ).bind(tenantId, stamp, Math.min(Math.max(Number(maxItems) || 3, 1), 10)).all())?.results || [];
  const results = [];
  for (const row of rows) {
    const accessToken = await decryptAccessReference(env, {
      ciphertext: row.access_ciphertext,
      iv: row.access_iv,
      keyVersion: row.key_version,
    });
    let providerResult = null;
    if (row.outcome_state === "unknown") {
      try {
        const item = await callPlaid(env, "/item/get", { access_token: accessToken }, { fetchImpl });
        if (item?.item?.item_id === row.item_ref && !item.item.error) {
          providerResult = null;
        } else if (boundedCode(item?.item?.error) === "ITEM_NOT_FOUND") {
          providerResult = { removed: true };
        } else {
          providerResult = {
            removed: false,
            outcomeUnknown: true,
            errorCode: "PLAID_REMOVE_RECOVERY_UNCONFIRMED",
          };
        }
      } catch (error) {
        providerResult = boundedCode(error) === "ITEM_NOT_FOUND"
          ? { removed: true }
          : {
              removed: false,
              outcomeUnknown: true,
              errorCode: "PLAID_REMOVE_RECOVERY_UNAVAILABLE",
            };
      }
    }
    if (providerResult === null) {
      try {
        await callPlaid(env, "/item/remove", { access_token: accessToken }, { fetchImpl });
        providerResult = { removed: true };
      } catch (error) {
        const errorCode = boundedCode(error);
        providerResult = errorCode === "ITEM_NOT_FOUND"
          ? { removed: true }
          : {
              removed: false,
              outcomeUnknown: providerOutcomeUnknown(error),
              errorCode,
            };
      }
    }
    const transition = plaidRevocationTransition({ state: "pending", providerResult });
    if (transition.eraseAccessToken) {
      await env.DB.batch([
        ...plaidStagingCleanupStatements(env, tenantId, row.item_ref),
        env.DB.prepare(
          `UPDATE bank_feed_items SET status='removed',status_detail='The account holder disconnected this bank.',
              removed_at=?,access_ciphertext='REMOVED0000000000000000',access_iv='REMOVED000000000'
            WHERE tenant_id=? AND item_ref=?`,
        ).bind(stamp, tenantId, row.item_ref),
        env.DB.prepare(
          `UPDATE plaid_revocation_outbox SET state='confirmed',attempts=attempts+1,
              outcome_state='confirmed',last_error_code=NULL,updated_at=?,confirmed_at=?
            WHERE tenant_id=? AND item_ref=?`,
        ).bind(stamp, stamp, tenantId, row.item_ref),
      ]);
    } else {
      const retryAt = new Date(Date.parse(stamp) + 5 * 60_000).toISOString();
      await env.DB.prepare(
        `UPDATE plaid_revocation_outbox SET state='retryable',attempts=attempts+1,
            outcome_state=?,next_attempt_at=?,last_error_code=?,updated_at=?
          WHERE tenant_id=? AND item_ref=?`,
      ).bind(transition.outcomeState, retryAt, transition.errorCode, stamp,
        tenantId, row.item_ref).run();
    }
    results.push({
      item_ref: row.item_ref,
      confirmed: transition.eraseAccessToken,
      outcome_state: transition.outcomeState,
      outcome_unknown: transition.outcomeState === "unknown",
      retry_safe: transition.retrySafe,
    });
  }
  return { ran: results.length, items: results };
}

export async function disconnectPlaidItem(env, itemRef, {
  fetchImpl = fetch,
  now = null,
} = {}) {
  const { tenantId } = tenantReference(env);
  const stamp = nowIso(now);
  const item = await itemRow(env, tenantId, itemRef);
  if (!item) return { ok: false, reason: "that connection is not on this brain" };
  await env.DB.batch([
    ...plaidStagingCleanupStatements(env, tenantId, itemRef),
    env.DB.prepare(
      `INSERT INTO plaid_revocation_outbox
         (tenant_id,item_ref,state,outcome_state,attempts,next_attempt_at,requested_at,updated_at)
       VALUES (?,?,'pending','not_attempted',0,?,?,?)
       ON CONFLICT(tenant_id,item_ref) DO UPDATE SET
         state=CASE WHEN plaid_revocation_outbox.state='confirmed' THEN 'confirmed' ELSE 'pending' END,
         outcome_state=CASE WHEN plaid_revocation_outbox.state='confirmed' THEN 'confirmed'
                            ELSE plaid_revocation_outbox.outcome_state END,
         next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at`,
    ).bind(tenantId, itemRef, stamp, stamp, stamp),
    env.DB.prepare(
      `UPDATE bank_feed_items SET status='permission_revoked',
          status_detail='Disconnect requested. Provider removal is pending.'
        WHERE tenant_id=? AND item_ref=?`,
    ).bind(tenantId, itemRef),
  ]);
  const drained = await drainPlaidRevocations(env, { maxItems: 1, fetchImpl, now: stamp });
  const result = drained.items.find((entry) => entry.item_ref === itemRef) || null;
  const confirmed = result?.confirmed === true;
  const outcomeUnknown = result?.outcome_unknown === true;
  return {
    ok: true,
    revoked_at_provider: confirmed,
    revocation_state: confirmed ? "confirmed" : outcomeUnknown ? "unknown" : "retryable",
    outcome_unknown: outcomeUnknown,
    retry_safe: result?.retry_safe ?? false,
    history_kept: true,
    detail: confirmed
      ? "The provider confirmed removal. Financial history was kept."
      : outcomeUnknown
        ? "The provider response was lost or unclear. The encrypted access token is retained so the next recovery can check Item health before another removal call."
        : "Removal is queued for retry. The encrypted access token is retained only for provider revocation.",
  };
}

export async function plaidFeedStatus(env, {now=null}={}) {
  const { tenantId } = tenantReference(env);
  let config;
  // Missing provider settings stop sync, but must not erase saved health from
  // the read-only inventory. That is exactly when the safety net is needed.
  try { config = bankFeedConfig(env); } catch { config=null; }
  const health = await bankHealthMap(env, nowIso(now));
  // A staged window is fetched provider history that has not reached the ledger
  // yet. The owner-choice count mirrors plaidAccountAssignmentReadiness, the
  // exact guard that holds promotion, so status and sync can never disagree.
  const rows = (await env.DB.prepare(
    `SELECT i.item_ref,i.institution_label,i.environment,i.status,i.status_detail,i.connected_at,i.refresh_owner,
            i.last_synced_at,(SELECT x.operation_ref FROM plaid_item_replacements x WHERE x.tenant_id=i.tenant_id AND (x.old_item_ref=i.item_ref OR x.new_item_ref=i.item_ref) AND x.state<>'cancelled' ORDER BY x.updated_at DESC LIMIT 1) AS replacement_ref,
            (SELECT x.state FROM plaid_item_replacements x WHERE x.tenant_id=i.tenant_id AND (x.old_item_ref=i.item_ref OR x.new_item_ref=i.item_ref) AND x.state<>'cancelled' ORDER BY x.updated_at DESC LIMIT 1) AS replacement_state,
            b.state AS history_state,b.provider_history_state,
            b.pages_done,b.transactions_seen,b.unread_lines,
            r.state AS reconciliation_state,r.reason AS reconciliation_reason,
            MAX(COALESCE(r.due_at,''),COALESCE(r.provider_retry_not_before,'')) AS due_at,o.state AS revocation_state,
            o.outcome_state AS revocation_outcome_state,o.attempts AS revocation_attempts,
            CASE WHEN w.state IN ('staging','ready','retryable') THEN w.next_page_index ELSE 0 END AS staged_pages,
            CASE WHEN w.state IN ('staging','ready','retryable')
                 THEN w.added_count+w.modified_count ELSE 0 END AS staged_transactions,
            (SELECT COUNT(*) FROM plaid_sync_stage_accounts s
               LEFT JOIN plaid_account_entity_assignments a
                 ON a.tenant_id=s.tenant_id AND a.item_ref=w.item_ref
                AND a.provider_account_id=s.provider_account_id
               LEFT JOIN fin_entities e
                 ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
                AND e.superseded_by_id IS NULL AND e.status='active' AND e.relationship='owned'
              WHERE s.tenant_id=w.tenant_id AND s.window_ref=w.window_ref
                AND w.state IN ('staging','ready','retryable') AND e.entity_slug IS NULL) AS accounts_needing_owner
       FROM bank_feed_items i
       LEFT JOIN bank_feed_backfill b ON b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
       LEFT JOIN plaid_reconciliation r ON r.tenant_id=i.tenant_id AND r.item_ref=i.item_ref
       LEFT JOIN plaid_revocation_outbox o ON o.tenant_id=i.tenant_id AND o.item_ref=i.item_ref
       LEFT JOIN plaid_sync_windows w ON w.tenant_id=i.tenant_id AND w.item_ref=i.item_ref
      WHERE i.tenant_id=? AND (i.removed_at IS NULL OR o.state<>'confirmed' OR EXISTS(SELECT 1 FROM plaid_item_replacements x WHERE x.tenant_id=i.tenant_id AND x.old_item_ref=i.item_ref AND x.state='active')) ORDER BY i.connected_at`,
  ).bind(tenantId).all())?.results || [];
  const accountsNeedingOwner = (row) => Number(row.accounts_needing_owner || 0);
  // A healthy connection held only for owner choices says so in its own detail,
  // even when the sync that reached the guard stopped before writing that
  // sentence (a lost lease or deadline). Surfaces read status_detail directly.
  const waitingOnly = (row) => row.status === "connected" && accountsNeedingOwner(row) > 0;
  const statusDetail = (row) => waitingOnly(row)
    ? plaidAssignmentWaitDetail(accountsNeedingOwner(row))
    : row.status_detail;
  // Balances rounded from a finer provider decimal, per connection, so neither
  // the owner nor the operator reads one as exact. Staged rows carry the flag in
  // provenance; a promoted balance carries it on its latest snapshot's locator.
  // Only masked labels, account kinds and field names leave here.
  const roundedBalances = new Map();
  const noteRounded = (itemRef, entry) => {
    if (!entry.fields.length) return;
    if (!roundedBalances.has(itemRef)) roundedBalances.set(itemRef, []);
    roundedBalances.get(itemRef).push(entry);
  };
  const stagedRounded = (await env.DB.prepare(
    `SELECT w.item_ref,s.name,s.mask,s.account_kind,
            json_extract(s.provenance_json,'$.current_balance_minor_rounded') AS current_rounded,
            json_extract(s.provenance_json,'$.available_balance_minor_rounded') AS available_rounded
       FROM plaid_sync_windows w
       JOIN plaid_sync_stage_accounts s ON s.tenant_id=w.tenant_id AND s.window_ref=w.window_ref
      WHERE w.tenant_id=? AND w.state IN ('staging','ready','retryable')
        AND (json_extract(s.provenance_json,'$.current_balance_minor_rounded')=1
          OR json_extract(s.provenance_json,'$.available_balance_minor_rounded')=1)
      ORDER BY w.item_ref,s.name`,
  ).bind(tenantId).all())?.results || [];
  for (const row of stagedRounded) {
    noteRounded(row.item_ref, {
      masked_identifier: maskedIdentifier(row.name, row.mask),
      account_kind: row.account_kind,
      fields: [row.current_rounded === 1 && "current", row.available_rounded === 1 && "available"].filter(Boolean),
      stage: "staged",
    });
  }
  const ledgerRounded = (await env.DB.prepare(
    `SELECT f.source_feed,f.label,f.mask,f.account_kind,
            (SELECT b.source_locator FROM fin_balance_snapshots b
              WHERE b.tenant_id=f.tenant_id AND b.account_slug=f.account_slug AND b.provenance='feed'
              ORDER BY b.as_of_date DESC LIMIT 1) AS latest_locator
       FROM fin_accounts f
      WHERE f.tenant_id=? AND f.superseded_by_id IS NULL AND f.source_feed LIKE 'bank-feed:%'
      ORDER BY f.source_feed,f.label`,
  ).bind(tenantId).all())?.results || [];
  for (const row of ledgerRounded) {
    noteRounded(String(row.source_feed).slice("bank-feed:".length), {
      masked_identifier: maskedIdentifier(row.label, row.mask),
      account_kind: row.account_kind,
      fields: minorRoundedFields(row.latest_locator),
      stage: "in_ledger",
    });
  }
  return {
    configured: Boolean(config),
    provider: PROVIDER,
    environment: config?.environment || (env.BANK_FEED_ENV==='production' ? 'production':'sandbox'),
    signed_webhook_path: PLAID_WEBHOOK_PATH,
    reconciliation_interval_minutes: Number(env.BANK_FEED_RECONCILE_MINUTES || DEFAULT_RECONCILE_MINUTES),
    connections: rows.map((row) => ({
      item_ref: row.item_ref,
      institution_label: row.institution_label,
      environment: row.environment,
      refresh_owner: row.refresh_owner,
      refresh_status_line: row.refresh_owner === "cloud"
        ? "Bank refresh runs in your cloud. Your computer can be off."
        : "Bank refresh runs from your computer’s daily task. Keep that computer on.",
      status: row.status,
      status_detail: statusDetail(row),
      replacement_ref: row.replacement_ref || null,
      replacement_state: row.replacement_state || null,
      connected_at: row.connected_at,
      last_synced_at: row.last_synced_at,
      health: health.get(row.item_ref),
      status_line: row.replacement_state==='history_review' ? 'New bank activity is saved for review. Continue recovery; saved figures remain available.' : health.get(row.item_ref)?.status_line,
      history: {
        state: row.history_state || "none",
        provider_history_state: row.provider_history_state || PLAID_HISTORY_STATE.UNKNOWN,
        partial: row.history_state !== "complete" || row.provider_history_state !== PLAID_HISTORY_STATE.HISTORICAL,
        // Promoted into the ledger.
        pages_done: row.pages_done || 0,
        transactions_seen: row.transactions_seen || 0,
        unread_lines: row.unread_lines || 0,
        // Fetched and held in the current window, not yet in the ledger.
        staged_pages: Number(row.staged_pages || 0),
        staged_transactions: Number(row.staged_transactions || 0),
      },
      accounts_needing_owner: accountsNeedingOwner(row),
      rounded_balances: roundedBalances.get(row.item_ref) || [],
      reconciliation: {
        state: row.reconciliation_state || "none", due_at: row.due_at || null,
        refresh_pending: reconciliationRefreshPending(row.reconciliation_state, row.reconciliation_reason),
      },
      revocation: {
        state: row.revocation_state || "none",
        outcome_state: row.revocation_outcome_state || "none",
        outcome_unknown: row.revocation_outcome_state === "unknown",
        attempts: row.revocation_attempts || 0,
      },
    })),
    needs_attention: rows.filter((row) => ['overdue','login_required','error','waiting'].includes(health.get(row.item_ref)?.state) || row.status !== "connected" ||
      ["retryable", "unavailable", "refused"].includes(row.reconciliation_state) ||
      row.revocation_state === "retryable" || row.revocation_outcome_state === "unknown" ||
      accountsNeedingOwner(row) > 0).map((row) => {
      // A sync held for owner choices is healthy at the provider and would
      // otherwise read as nothing to do. Say what is needed, with the count.
      // A connection that is also failing keeps its failure as the headline.
      const waiting = ["connected", "error"].includes(row.status) ? accountsNeedingOwner(row) : 0;
      const onlyWaiting = waitingOnly(row);
      return {
        item_ref: row.item_ref,
        status: row.status,
        detail: statusDetail(row),
        reconciliation_state: row.reconciliation_state || null,
        revocation_state: row.revocation_state || null,
        revocation_outcome_state: row.revocation_outcome_state || null,
        ...(onlyWaiting ? { code: "plaid_account_assignment_required" } : {}),
        ...(waiting > 0 ? {
          accounts_needing_owner: waiting,
          staged_transactions: Number(row.staged_transactions || 0),
        } : {}),
      };
    }),
  };
}

// Advance only the normal scheduled wake. Never replace webhook debt,
// assignment waits, provider retry floors or another sync's in-flight work.
export async function schedulePlaidGapSync(env, itemRef, now) {
  const retry = await bankGapRetry(env,itemRef,now);
  if (!retry) return false;
  const { tenantId } = tenantReference(env);
  // A pre-upgrade gap can predate a newer sync that never compared balances.
  // Give that attempt its cooldown too, without stranding the old gap.
  const dueAt = retry.lastAttempt >= retry.dueAt
    ? new Date(Date.parse(retry.lastAttempt) + 5 * 60_000).toISOString()
    : retry.dueAt;
  const row = await env.DB.prepare(`UPDATE plaid_reconciliation SET due_at=MIN(due_at,?3)
    WHERE tenant_id=?1 AND item_ref=?2 AND state='pending' AND reason='scheduled'
      AND EXISTS (SELECT 1 FROM bank_feed_items i JOIN bank_feed_health h
        ON i.tenant_id=h.tenant_id AND i.item_ref=h.item_ref
        WHERE i.tenant_id=?1 AND i.item_ref=?2 AND i.status='connected' AND i.removed_at IS NULL
          AND h.last_error_code IS NULL AND h.last_successful_sync_at IS NOT NULL
          AND h.last_attempt_at IS ?4)
      AND NOT EXISTS (SELECT 1 FROM plaid_item_replacements x WHERE x.tenant_id=?1
        AND (x.old_item_ref=?2 OR x.new_item_ref=?2) AND x.state<>'cancelled')
    RETURNING due_at,provider_retry_not_before`).bind(tenantId,itemRef,dueAt,retry.lastAttempt).first();
  return Boolean(row && dueAt<=now && !(row.provider_retry_not_before>now));
}

export async function runPlaidFeedSlice(env, options = {}) {
  const sync = await syncPlaidFeedSlice(env, options);
  await checkPlaidBalances(env, sync, options, { gapsOnly:true });
  return sync;
}

export async function runPlaidMaintenance(env, options = {}) {
  const revocations = await drainPlaidRevocations(env, options);
  const sync = await syncPlaidFeedSlice(env, options);
  await checkPlaidBalances(env, sync, options);
  return { revocations, sync };
}

async function checkPlaidBalances(env, sync, options, { gapsOnly = false } = {}) {
  if (sync.paused) return;
  for (const result of sync.items || []) {
    // Don't hold the laptop's sync receipt for diagnostics. Start the independent
    // Items together so serial provider timeouts can't consume the waitUntil window.
    if (gapsOnly && options.waitUntil) options.waitUntil(checkItem(result));
    else await checkItem(result);
  }

  // One daily read plus bounded catch-up for an unresolved gap.
  // /accounts/get remains the routine structural endpoint. This separate read
  // never writes a provider balance back into the money ledger.
  async function checkItem(result) {
    const { tenantId } = tenantReference(env), stamp = nowIso(options.now);
    const complete = result.ok && !result.partial && !result.has_more;
    let reserved = false;
    try {
      const due = await env.DB.prepare(`SELECT i.access_ciphertext,i.access_iv,i.key_version,i.environment,
          EXISTS(SELECT 1 FROM bank_balance_checks b WHERE b.tenant_id=i.tenant_id
            AND b.item_ref=i.item_ref AND b.provider='plaid' AND b.unresolved_gap=1) AS has_gap
        FROM bank_feed_items i WHERE i.tenant_id=? AND i.item_ref=? AND i.removed_at IS NULL`)
        .bind(tenantId,result.item_ref).first();
      if (!due || (gapsOnly && !due.has_gap)) return;
      // Preserve the open gap and its live read for a terminal retry.
      if (due.has_gap && !complete) {
        if (!gapsOnly || options.daily) await markBankGapChecking(env,result.item_ref,stamp);
        return;
      }
      const retry = due.has_gap ? await bankGapRetry(env,result.item_ref,stamp) : null;
      reserved = await reserveBankBalanceCheck(env,result.item_ref,stamp,retry);
      if (!reserved) {
        // An early webhook sync rebooks the normal interval. Restore the
        // shorter wake without spending the comparison before its backoff.
        if (retry?.dueAt > stamp) await schedulePlaidGapSync(env,result.item_ref,stamp).catch(() => {});
        return;
      }
      let balances = [], observedAt = stamp;
      if (complete) {
        const accessToken = await decryptAccessReference(env, { ciphertext:due.access_ciphertext,iv:due.access_iv,keyVersion:due.key_version });
        const payload = await callPlaid(plaidItemEnvironment(env, due), '/accounts/balance/get', { access_token:accessToken },
          due.has_gap ? { ...options, singleAttempt:true } : options);
        observedAt = nowIso(options.now);
        balances = (payload.accounts || []).map(a => ({ providerAccountId:a.account_id,
          currency:a.balances?.iso_currency_code,
          positionMinor:bankPositionMinor(a.balances?.current,a.balances?.iso_currency_code,
            ['credit','loan'].includes(a.type)), asOf:observedAt }));
      }
      await recordBankBalanceCheck(env, { itemRef:result.item_ref,provider:PROVIDER,now:observedAt,complete,balances });
      // Scheduling is independent of the saved comparison. A queue failure
      // must not turn a verified result into missing evidence.
      if (complete) await schedulePlaidGapSync(env,result.item_ref,observedAt).catch(() => {});
    } catch {
      if (gapsOnly && !reserved) return;
      try { await recordBankBalanceCheck(env, {itemRef:result.item_ref,provider:PROVIDER,now:stamp,complete:false}); } catch {}
    }
  }
}
