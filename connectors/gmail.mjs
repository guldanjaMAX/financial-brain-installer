/**
 * Gmail as an ingest source.
 *
 * Correspondence is where intent lives. Documents record what was signed; email
 * records what was meant, what was promised and what was argued about, and for
 * an open matter that is usually the more important record.
 *
 * TWO DESIGN CHOICES WORTH KNOWING
 *
 * format=raw, not format=full. Raw returns the whole RFC 822 message, which the
 * local .eml extractor already parses correctly, including RFC 2047 encoded
 * subjects where names and clients actually appear. Using format=full would mean
 * reimplementing MIME traversal against a second shape for no gain.
 *
 * Marketing mail is excluded by default, and this is not tidiness. A real
 * mailbox is mostly newsletters, and in a previous corpus newsletter HTML took
 * the top six citations on a genuine client question. Volume alone lets bulk
 * mail dominate retrieval, so it is filtered at the query rather than after.
 */

import { createHash } from "node:crypto";
import { extract } from "../ingest/extract.mjs";
import "../ingest/formats.mjs";
import { textQuality } from "../ingest/quality.mjs";
import { api as driveApi, DriveError } from "./google-drive.mjs";
import { withFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";

export const API = "https://gmail.googleapis.com/gmail/v1";
export const SOURCE_TYPE = "email";
export const GMAIL_MAX_PAGES = 2_000;
export const GMAIL_EXTRACTION_POLICY_VERSION = 1;
const GMAIL_PAGE_TOKEN_MAX_LENGTH = 8_192;
const MAX_RAW_MESSAGE_BYTES = 48 * 1024 * 1024;
const MAX_RAW_RESPONSE_BYTES = Math.ceil(MAX_RAW_MESSAGE_BYTES / 3) * 4 + 64 * 1024;
export const GMAIL_OPERATIONS = Object.freeze({
  profile: "gmail_profile_read",
  history: "gmail_history_list",
  list: "gmail_message_list",
  policy: "gmail_policy_read",
  message: "gmail_message_read",
});

function gmailOperationError(error, operationClass) {
  const failure = error && typeof error === "object"
    ? error
    : new Error("Gmail operation failed", { cause: error });
  try {
    Object.defineProperty(failure, "operationClass", {
      value: operationClass,
      configurable: true,
      enumerable: false,
      writable: true,
    });
    return failure;
  } catch {
    // Errors are normally extensible. Preserve the original as the cause if a
    // dependency throws a frozen value, while exposing only a closed operation
    // class to the receipt builder.
    const wrapped = new Error(String(failure.message || "Gmail operation failed"), { cause: failure });
    for (const key of ["code", "status", "reason", "providerReason", "providerStatus", "retryable", "needsReauth"]) {
      if (failure[key] !== undefined) wrapped[key] = failure[key];
    }
    wrapped.operationClass = operationClass;
    return wrapped;
  }
}

/**
 * The default query.
 *
 * Gmail's own category classifier is the cheapest reliable signal for bulk mail,
 * and it is better than a List-Unsubscribe check because plenty of legitimate
 * business senders set that header too. Chats and drafts are excluded because
 * neither is correspondence in the sense that matters.
 */
export const DEFAULT_QUERY =
  "-in:chats -in:drafts -in:spam -in:trash " +
  "-category:promotions -category:social -category:forums";

export const DEFAULT_EXCLUDED_LABEL_IDS = new Set([
  "CHAT", "DRAFT", "SPAM", "TRASH",
  "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS",
]);

/** Parse the optional manifest floor without accepting normalized lookalikes. */
export function normalizeGmailSince(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("corpora.gmail.since must be a date in YYYY-MM-DD form");
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new TypeError("corpora.gmail.since must be a real date in YYYY-MM-DD form");
  }
  return value;
}

/** The authoritative full-list query for the declared Gmail corpus. */
export function gmailQuery({ since = null } = {}) {
  const floor = normalizeGmailSince(since);
  return floor ? `${DEFAULT_QUERY} after:${floor.replaceAll("-", "/")}` : DEFAULT_QUERY;
}

/** Stable identity for every choice that can change Gmail corpus membership. */
export function gmailPolicyFingerprint({ credentialScannerFingerprint = "", since = null } = {}) {
  return createHash("sha256").update(JSON.stringify({
    version: 1,
    query: gmailQuery({ since }),
    excludedLabelIds: [...DEFAULT_EXCLUDED_LABEL_IDS].sort(),
    extractionPolicyVersion: GMAIL_EXTRACTION_POLICY_VERSION,
    credentialScannerFingerprint: String(credentialScannerFingerprint || ""),
  })).digest("hex");
}

/**
 * History.list cannot apply Gmail's search query. Recheck the labels returned
 * by messages.get so the incremental lane enforces the exact same policy as a
 * full list. Missing label or configured-floor date evidence is a coverage
 * gap, never permission to ingest. The runner may cross it only after saving
 * its exact identity and reason as a durable recovery obligation.
 */
export function gmailLabelDecision(labelIds, { since = null, internalDate = null } = {}) {
  const floor = normalizeGmailSince(since);
  const excluded = Array.isArray(labelIds)
    ? labelIds.find((label) => DEFAULT_EXCLUDED_LABEL_IDS.has(String(label).toUpperCase()))
    : null;
  if (excluded) {
    return {
      allowed: false,
      policy: true,
      cursor_blocking: false,
      reason: `Gmail policy excludes messages carrying ${String(excluded).toLowerCase()}`,
    };
  }
  if (floor) {
    const rawTimestamp = typeof internalDate === "string" && /^\d+$/.test(internalDate)
      ? Number(internalDate)
      : NaN;
    if (Number.isSafeInteger(rawTimestamp) && rawTimestamp < Date.parse(`${floor}T00:00:00.000Z`)) {
      return {
        allowed: false,
        policy: true,
        cursor_blocking: false,
        reason: `Gmail policy excludes messages older than ${floor}`,
      };
    }
    if (!Number.isSafeInteger(rawTimestamp)) {
      return {
        allowed: false,
        policy: false,
        cursor_blocking: true,
        reason: "Gmail returned no valid message date, so the configured date floor could not be checked",
      };
    }
  }
  if (!Array.isArray(labelIds)) {
    return {
      allowed: false,
      policy: false,
      cursor_blocking: true,
      reason: "Gmail returned no label classification, so this message was not indexed",
    };
  }
  return { allowed: true, policy: false, cursor_blocking: false, reason: null };
}

export async function api(getAccessToken, path, { quota, ...opts } = {}) {
  if (!quota) return driveApi(getAccessToken, API + path, opts);
  return quota.run(() => driveApi(getAccessToken, API + path, { ...opts, deferQuota: true }), opts.deadlineAt);
}

function nextPageToken(value, lane) {
  if (value == null) return null;
  const token = typeof value === "string" ? value.trim() : "";
  if (!token || token.length > GMAIL_PAGE_TOKEN_MAX_LENGTH) {
    throw new DriveError(`Gmail returned an invalid ${lane} page token`, 200, "invalidPageToken");
  }
  return token;
}

function requireMessageId(value, lane) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id) throw new DriveError(`Gmail returned an empty message id while reading ${lane}`, 200, "invalidMessageId");
  return id;
}

/** Message ids matching a query, newest first. */
export async function* listMessages(getAccessToken, {
  query = DEFAULT_QUERY,
  pageSize = 500,
  max = Infinity,
  maxPages = GMAIL_MAX_PAGES,
  opts = {},
} = {}) {
  try {
    if (!Number.isInteger(maxPages) || maxPages < 1) throw new TypeError("Gmail maxPages must be a positive integer");
    let pageToken;
    let seen = 0;
    let pages = 0;
    const requestedPageTokens = new Set();
    do {
      if (++pages > maxPages) {
        throw new DriveError(`Gmail message listing exceeded ${maxPages} pages`, 200, "pageLimit");
      }
      if (pageToken) {
        if (requestedPageTokens.has(pageToken)) {
          throw new DriveError("Gmail repeated a message-list page token", 200, "repeatedPageToken");
        }
        requestedPageTokens.add(pageToken);
      }
      const page = await api(getAccessToken, "/users/me/messages", {
        search: { q: query, maxResults: Math.min(pageSize, 500), pageToken },
        ...opts,
      });
      if (page.messages != null && !Array.isArray(page.messages)) {
        throw new DriveError("Gmail returned an invalid message list", 200, "invalidMessageList");
      }
      const followingPageToken = nextPageToken(page.nextPageToken, "message-list");
      if (followingPageToken && requestedPageTokens.has(followingPageToken)) {
        throw new DriveError("Gmail repeated a message-list page token", 200, "repeatedPageToken");
      }
      for (const m of page.messages || []) {
        if (seen++ >= max) return;
        yield requireMessageId(m?.id, "the message list");
      }
      pageToken = followingPageToken;
    } while (pageToken);
  } catch (error) {
    throw gmailOperationError(error, GMAIL_OPERATIONS.list);
  }
}

/** One durable mailbox page. No generator-local pagination can be lost. */
export async function listMessagePage(getAccessToken, { query = DEFAULT_QUERY, pageToken = null, opts = {} } = {}) {
  try {
    const page = await api(getAccessToken, "/users/me/messages", {
      search: { q: query, maxResults: 500, pageToken: pageToken || undefined }, ...opts, maxResponseBytes: 256 * 1024,
    });
    if (page.messages != null && !Array.isArray(page.messages)) throw new Error("invalid Gmail message page");
    if ((page.messages?.length || 0) > 500) throw new Error("Gmail message page exceeded its bound");
    const next = nextPageToken(page.nextPageToken, "message-list");
    if (next && next === pageToken) throw new Error("Gmail repeated a message-list page token");
    return { ids: [...new Set((page.messages || []).map(m => requireMessageId(m?.id, "message-list")))], nextPageToken: next };
  } catch (error) { throw gmailOperationError(error, GMAIL_OPERATIONS.list); }
}

// History records can contain arbitrarily many identities. Slice the final
// per-page actions, not the history records. The digest fences an offset against
// changed provider data; the mailbox marker stays behind the entire pending page.
async function boundedHistory(getAccessToken, startHistoryId, opts) {
  const cap = opts.maxWindowMessages ?? 1000;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000) throw new TypeError("invalid Gmail history identity bound");
  const c = opts.continuation;
  if (c && (c.version !== 1 || c.start_history_id !== startHistoryId ||
      !Number.isSafeInteger(c.offset) || c.offset < 0 ||
      (c.page_token !== null && (typeof c.page_token !== "string" || !c.page_token || c.page_token.length > GMAIL_PAGE_TOKEN_MAX_LENGTH)) ||
      (c.digest !== null && !/^[a-f0-9]{64}$/.test(c.digest)))) throw new Error("invalid Gmail history continuation");
  const apiOpts = { ...opts };
  for (const key of ["windowPages", "maxWindowMessages", "continuation", "maxPages"]) delete apiOpts[key];
  try {
    const page = await api(getAccessToken, "/users/me/history", {
      ...apiOpts, maxResponseBytes: 256 * 1024, search: { startHistoryId, pageToken: c?.page_token || undefined, maxResults: 500 },
    });
    if (page.history != null && !Array.isArray(page.history)) throw new Error("invalid Gmail history list");
    const actions = new Map();
    const fencedEnd = c?.offset > 0 ? c.page_end_history_id : null;
    if (fencedEnd !== null && (typeof fencedEnd !== "string" || !/^\d+$/.test(fencedEnd))) throw new Error("invalid Gmail history page fence");
    for (const record of page.history || []) {
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("invalid Gmail history record");
      if (fencedEnd !== null) {
        if (typeof record.id !== "string" || !/^\d+$/.test(record.id)) throw new Error("invalid Gmail history record fence");
        if (BigInt(record.id) > BigInt(fencedEnd)) continue;
      }
      for (const field of ["messagesAdded", "labelsAdded", "labelsRemoved", "messagesDeleted"]) {
        if (record[field] != null && !Array.isArray(record[field])) throw new Error("invalid Gmail history actions");
        for (const item of record[field] || []) actions.set(requireMessageId(item?.message?.id, field), field === "messagesDeleted" ? "delete" : "fetch");
      }
    }
    const entries = [...actions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    const offset = c?.offset || 0;
    if ((offset > 0 && c.digest !== digest) || offset > entries.length) throw new Error("Gmail history page changed before its pending suffix settled");
    const slice = entries.slice(offset, offset + cap);
    const next = c?.offset > 0 ? c.next_page_token : nextPageToken(page.nextPageToken, "history");
    if (next && (typeof page.history?.at(-1)?.id !== "string" || !/^\d+$/.test(page.history.at(-1).id))) {
      throw new Error("Gmail bounded history returned no advancing record marker");
    }
    if (next && next === c?.page_token) throw new Error("Gmail repeated a history page token");
    const partialPage = offset + slice.length < entries.length;
    const pageEnd = fencedEnd || page.history?.at(-1)?.id;
    if (partialPage && (typeof pageEnd !== "string" || !/^\d+$/.test(pageEnd))) throw new Error("oversized Gmail history has no stable record fence");
    const marker = c?.offset > 0 ? c.terminal_history_id : page.historyId;
    const continuation = partialPage
      ? { version: 1, start_history_id: startHistoryId, page_token: c?.page_token || null, offset: offset + slice.length, digest,
          page_end_history_id: pageEnd, next_page_token: next, terminal_history_id: marker }
      : next ? { version: 1, start_history_id: startHistoryId, page_token: next, offset: 0, digest: null } : null;
    if (!continuation && (typeof marker !== "string" || !marker.trim())) throw new Error("Gmail history response returned no valid terminal history marker");
    const deletedIds = slice.filter(([, action]) => action === "delete").map(([id]) => id);
    return { ids: slice.filter(([, action]) => action === "fetch").map(([id]) => id), deletedIds,
      removal_causes: Object.fromEntries(deletedIds.map(id => [id, "explicit_deletion"])),
      expired: false, historyId: continuation ? startHistoryId : marker, hasMore: Boolean(continuation) || (c?.offset > 0 && page.historyId !== marker), continuation };
  } catch (error) {
    if (error instanceof DriveError && error.reason === "responseLimit") {
      return { ids: [], deletedIds: [], expired: true, historyId: null, recovery_reason: "oversized_history" };
    }
    if (error instanceof DriveError && error.status === 404) return { ids: [], deletedIds: [], expired: true, historyId: null };
    throw gmailOperationError(error, GMAIL_OPERATIONS.history);
  }
}

const fromB64Url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** The current history id, saved so the NEXT run only fetches what arrived. */
export async function currentHistoryId(getAccessToken, opts = {}) {
  try {
    const p = await api(getAccessToken, "/users/me/profile", opts);
    const marker = String(p?.historyId || "").trim();
    if (!marker) throw new Error("Gmail profile returned no valid history marker");
    return marker;
  } catch (error) {
    throw gmailOperationError(error, GMAIL_OPERATIONS.profile);
  }
}

/**
 * Final message actions since a saved history id.
 *
 * A 404 means the id is too old for Gmail to answer from, which happens after
 * roughly a week of inactivity. That is not an error: it means fall back to a
 * full list, and the caller is told so explicitly rather than left with nothing.
 */
export async function listHistory(getAccessToken, startHistoryId, opts = {}) {
  if (opts.windowPages !== undefined) return boundedHistory(getAccessToken, startHistoryId, opts);
  // Gmail returns history records in chronological order. Keep only the final
  // action for each message across the complete paginated window. A later
  // delete beats an earlier add; a later label change requires a fresh policy
  // read because it may move the message into or out of the filtered corpus.
  const actions = new Map();
  const mark = (items, action, field) => {
    if (items != null && !Array.isArray(items)) {
      throw new DriveError(`Gmail returned an invalid ${field} history list`, 200, "invalidHistoryList");
    }
    for (const item of items || []) {
      const id = requireMessageId(item?.message?.id, field);
      actions.set(id, action);
    }
  };
  let pageToken;
  let terminalHistoryId = null;
  let hasMore = false;
  let pages = 0;
  const maxPages = opts.maxPages ?? GMAIL_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new TypeError("Gmail maxPages must be a positive integer");
  const windowPages = opts.windowPages ?? Infinity;
  const maxWindowMessages = opts.maxWindowMessages ?? Infinity;
  if (windowPages !== Infinity && (!Number.isInteger(windowPages) || windowPages < 1)) {
    throw new TypeError("Gmail windowPages must be a positive integer");
  }
  if (maxWindowMessages !== Infinity && (!Number.isInteger(maxWindowMessages) || maxWindowMessages < 1)) {
    throw new TypeError("Gmail maxWindowMessages must be a positive integer");
  }
  const apiOpts = { ...opts };
  delete apiOpts.maxPages;
  delete apiOpts.windowPages;
  delete apiOpts.maxWindowMessages;
  const requestedPageTokens = new Set();
  try {
    do {
      if (++pages > maxPages) {
        throw new DriveError(`Gmail history listing exceeded ${maxPages} pages`, 200, "pageLimit");
      }
      if (pageToken) {
        if (requestedPageTokens.has(pageToken)) {
          throw new DriveError("Gmail repeated a history page token", 200, "repeatedPageToken");
        }
        requestedPageTokens.add(pageToken);
      }
      const page = await api(getAccessToken, "/users/me/history", {
        // Omitting historyTypes is deliberate. Filtering to messageAdded would
        // hide later deletion, trash, category, and label changes.
        search: { startHistoryId, pageToken, maxResults: 500 },
        ...apiOpts,
      });
      if (page.history != null && !Array.isArray(page.history)) {
        throw new DriveError("Gmail returned an invalid history list", 200, "invalidHistoryList");
      }
      for (const h of page.history || []) {
        if (!h || typeof h !== "object" || Array.isArray(h)) {
          throw new DriveError("Gmail returned an invalid history record", 200, "invalidHistoryList");
        }
        mark(h.messagesAdded, "fetch", "messagesAdded");
        mark(h.labelsAdded, "fetch", "labelsAdded");
        mark(h.labelsRemoved, "fetch", "labelsRemoved");
        // Within one record an explicit deletion is the safest final state.
        // A later record may still restore the same id to fetch.
        mark(h.messagesDeleted, "delete", "messagesDeleted");
        if (actions.size > maxWindowMessages) {
          throw new DriveError("Gmail history page exceeded the message bound; the history cursor was kept", 200, "pageLimit");
        }
      }
      // Gmail also returns the current mailbox history marker at the page
      // level. An empty change window has no row id to fall back to, and saving
      // the old marker there would replay that same window until it expired.
      const pageHistoryId = page.historyId == null
        ? null
        : typeof page.historyId === "string" ? page.historyId.trim() : "";
      if (pageHistoryId === "") {
        throw new DriveError("Gmail history response returned an invalid terminal history marker", 200, "invalidHistoryId");
      }
      const followingPageToken = nextPageToken(page.nextPageToken, "history");
      if (followingPageToken && requestedPageTokens.has(followingPageToken)) {
        throw new DriveError("Gmail repeated a history page token", 200, "repeatedPageToken");
      }
      pageToken = followingPageToken;
      terminalHistoryId = pageToken ? null : pageHistoryId;
      if (pageToken && pages >= windowPages) {
        // A page-level marker describes the entire mailbox, including pages
        // not read yet. Only the last consumed record can bound this window.
        const marker = page.history?.at(-1)?.id;
        if (typeof marker !== "string" || !/^\d+$/.test(marker) ||
            !/^\d+$/.test(String(startHistoryId)) || BigInt(marker) <= BigInt(startHistoryId)) {
          throw new DriveError("Gmail bounded history returned no advancing record marker", 200, "invalidHistoryId");
        }
        terminalHistoryId = marker;
        hasMore = true;
        break;
      }
    } while (pageToken);
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) {
      return { ids: [], deletedIds: [], expired: true, historyId: null };
    }
    throw gmailOperationError(e, GMAIL_OPERATIONS.history);
  }
  if (!terminalHistoryId) {
    throw gmailOperationError(
      new DriveError("Gmail history response returned no valid terminal history marker", 200, "invalidHistoryId"),
      GMAIL_OPERATIONS.history,
    );
  }
  return {
    ids: [...actions].filter(([, action]) => action === "fetch").map(([id]) => id),
    deletedIds: [...actions].filter(([, action]) => action === "delete").map(([id]) => id),
    removal_causes: Object.fromEntries([...actions].filter(([, action]) => action === "delete")
      .map(([id]) => [id, "explicit_deletion"])),
    expired: false,
    historyId: terminalHistoryId,
    ...(hasMore ? { hasMore: true } : {}),
  };
}

/**
 * A messages.get 404 is about one message: it was deleted after Gmail returned
 * its id, so retrying the same history window can never fetch it. Other HTTP
 * failures retain their operation and status for the caller's isolation check.
 */
export function isPermanentMessageFailure(error) {
  return error instanceof DriveError && error.status === 404;
}

export function gmailMessageHttpFailure(error) {
  const status = error?.providerStatus;
  const reason = typeof error?.providerReason === "string"
    ? error.providerReason.replace(/_/g, "").toLowerCase() : "";
  if (!(error instanceof DriveError) || !Number.isInteger(status) || status < 400 || status > 599 ||
      ![GMAIL_OPERATIONS.policy, GMAIL_OPERATIONS.message].includes(error.operationClass) ||
      error.needsReauth || [401, 404, 429].includes(status) || error.reason === "googleQuotaResponse" ||
      ["autherror", "unauthenticated", "accessnotconfigured", "insufficientpermissions", "failedprecondition",
        "dailylimitexceeded", "quotaexceeded", "ratelimitexceeded", "userratelimitexceeded",
        "resourceexhausted"].includes(reason)) return null;
  return status >= 500 ? "provider_5xx" : "provider_4xx";
}

/**
 * Read only the policy fields needed to classify one incremental-history message.
 *
 * A history window cannot use Gmail's search query. The caller checks this
 * cheap shape before each message's body. Missing label/date evidence holds
 * that identity for retry while independently eligible siblings continue.
 */
export async function messagePolicy(getAccessToken, id, opts = {}) {
  const { since: rawSince = null, ...apiOpts } = opts;
  const since = normalizeGmailSince(rawSince);
  let msg;
  try {
    msg = await api(getAccessToken, `/users/me/messages/${id}`, {
      // Gmail's minimal representation does not promise internalDate. Metadata
      // does, and the fields mask keeps the response body-only data out.
      search: {
        format: since ? "metadata" : "minimal",
        fields: since ? "id,labelIds,internalDate" : "id,labelIds",
      },
      ...apiOpts,
    });
  } catch (e) {
    if (!isPermanentMessageFailure(e)) throw gmailOperationError(e, GMAIL_OPERATIONS.policy);
    return {
      allowed: false,
      skip: { path: id, id, reason: `could not be fetched: ${e.message.slice(0, 120)}` },
      source_deleted: true,
      removal_cause: "explicit_deletion",
      retain_existing: false,
      cursor_blocking: false,
    };
  }
  const decision = gmailLabelDecision(msg?.labelIds, { since, internalDate: msg?.internalDate });
  if (decision.allowed) {
    return { allowed: true, labelIds: [...msg.labelIds], cursor_blocking: false };
  }
  return {
    allowed: false,
    skip: { path: id, id, reason: decision.reason },
    policy_skip: decision.policy,
    removal_cause: decision.policy ? "scope_or_filter_change" : "unknown",
    retain_existing: !decision.policy,
    cursor_blocking: decision.cursor_blocking,
  };
}

/** One message to one envelope, parsed by the same code that reads .eml files. */
export async function toEnvelope(
  getAccessToken,
  id,
  { sourceName = SOURCE_TYPE, trustedEligible = false } = {},
  opts = {},
) {
  const unreadable = (failureClass, reason) => ({
    skip: { path: id, id, reason }, set_aside_class: failureClass,
    unreadable_content: "parse", retain_existing: true, cursor_blocking: false,
  });
  const oversize = () => unreadable("message_oversize", "the message exceeded the Gmail extraction size limit");
  let msg;
  try {
    msg = await api(getAccessToken, `/users/me/messages/${id}`, {
      search: { format: "raw" }, maxResponseBytes: MAX_RAW_RESPONSE_BYTES, ...opts,
    });
  } catch (e) {
    if (e instanceof DriveError && e.reason === "responseLimit" && e.status === 200) return oversize();
    // Only a confirmed deletion is a removal decision. The runner decides
    // whether an annotated HTTP failure can be isolated.
    if (!isPermanentMessageFailure(e)) throw gmailOperationError(e, GMAIL_OPERATIONS.message);
    return {
      skip: { path: id, id, reason: `could not be fetched: ${e.message.slice(0, 120)}` },
      source_deleted: true,
      removal_cause: "explicit_deletion",
      retain_existing: false,
      cursor_blocking: false,
    };
  }
  const observedDecision = gmailLabelDecision(msg?.labelIds);
  // A full-list id already matched DEFAULT_QUERY, while an incremental id was
  // preflighted above. Missing labels on the later raw response do not erase
  // that evidence. Present labels still win, so a message relabelled into an
  // excluded category between the two reads remains excluded.
  const labelDecision = observedDecision.cursor_blocking && trustedEligible
    ? { allowed: true, policy: false, cursor_blocking: false, reason: null }
    : observedDecision;
  if (!labelDecision.allowed) {
    return {
      skip: { path: id, id, reason: labelDecision.reason },
      policy_skip: labelDecision.policy,
      removal_cause: labelDecision.policy ? "scope_or_filter_change" : "unknown",
      // An absent classification is an incomplete read, not deletion proof.
      // Keep a prior accepted revision while the run stays visibly non-green.
      retain_existing: !labelDecision.policy,
      cursor_blocking: labelDecision.cursor_blocking,
    };
  }
  if (!msg?.raw) {
    return {
      skip: { path: id, id, reason: "the message had no content" },
      unreadable_content: "empty",
      retain_existing: true,
      cursor_blocking: false,
    };
  }

  if (Number(msg.sizeEstimate) > MAX_RAW_MESSAGE_BYTES ||
      (typeof msg.raw === "string" && msg.raw.length > Math.ceil(MAX_RAW_MESSAGE_BYTES / 3) * 4)) {
    return oversize();
  }
  if (typeof msg.raw !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(msg.raw) ||
      msg.raw.replace(/=+$/, "").length % 4 === 1) {
    return unreadable("malformed_mime", "the message could not be parsed");
  }
  const got = await extract(fromB64Url(msg.raw), "message.eml", { checkAttachments: true });
  if (got.error || got.text == null) {
    if (got.code === "email_attachment_unreadable") return unreadable("attachment_unreadable", "the message had an unreadable attachment");
    if (got.code === "email_oversize") return oversize();
    if (got.code === "email_unreadable") return unreadable("malformed_mime", "the message could not be parsed");
    return { skip: { path: id, id, reason: "the message could not be parsed" }, retain_existing: true, cursor_blocking: false };
  }
  const q = textQuality(got.text);
  if (!q.ok) {
    return {
      skip: { path: id, id, reason: q.reason, metrics: q.metrics },
      unreadable_content: "quality",
      retain_existing: true,
      cursor_blocking: false,
    };
  }

  const subject = (got.text.match(/^Subject:\s*(.+)$/m) || [])[1] || "(no subject)";
  // internalDate is the RECEIPT time and is the honest document date for a
  // message: unlike a file mtime, nothing rewrites it later.
  const ts = msg.internalDate ? Number(msg.internalDate) : null;

  return {
    envelope: withFirstPartySourceProvenance({
      source_type: sourceName,
      // Bare connector identity. The store adds source_type exactly once;
      // pre-prefixing here created gmail:gmail:<id> and made family deletion
      // target a different document than the one actually stored.
      source_id: id,
      title: subject.slice(0, 200),
      content: got.text,
      occurred_at: ts ? new Date(ts).toISOString() : null,
      date_source: ts ? "gmail_internal" : "none",
      date_reliable: !!ts,
      uri: `https://mail.google.com/mail/u/0/#all/${id}`,
      metadata: { category: sourceName, extracted_as: "gmail", thread_id: msg.threadId, labels: msg.labelIds },
    }, { textSource: "native", textReliable: true }),
    version: String(msg.historyId || id),
  };
}
