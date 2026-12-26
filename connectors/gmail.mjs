import { DEFAULT_QUERY, DEFAULT_EXCLUDED_LABEL_IDS, normalizeGmailSince, gmailQuery, gmailLabelDecision } from '../worker/src/lib/gmail-policy.js';
export { DEFAULT_QUERY, DEFAULT_EXCLUDED_LABEL_IDS, normalizeGmailSince, gmailQuery, gmailLabelDecision } from '../worker/src/lib/gmail-policy.js';
/**
 * Gmail as an ingest source.
 *
 * Correspondence is where intent lives. Documents record what was signed; email
 * records what was meant, what was promised and what was argued about, and for
 * an open matter that is usually the more important record.
 *
 * TWO DESIGN CHOICES WORTH KNOWING
 *
 * The local sync asks for Gmail's list of parts, so that a mail can be stored
 * before its files are fetched. What the mail says is still decided by the RFC
 * 822 reader that also reads .eml files: a second reader for the same mail is
 * how two parts of the product start to disagree. If the parts do not add up,
 * and for local callers without a file budget, the whole mail is read raw.
 *
 * Marketing mail is excluded by default, and this is not tidiness. A real
 * mailbox is mostly newsletters, and in a previous corpus newsletter HTML took
 * the top six citations on a genuine client question. Volume alone lets bulk
 * mail dominate retrieval, so it is filtered at the query rather than after.
 */

import { isUtf8 } from "node:buffer";
import { gmailPayloadParts, gmailHeader } from "../worker/src/lib/cloud-gmail-reader.js";
import { maskMailEnvelope } from "../worker/src/lib/secret-scan.js";
import { attachmentPreflightStatus } from "../worker/src/lib/email-attachments.js";
import { machineMadeParts } from "../worker/src/lib/email-attachment-identity.js";
import { createHash } from "node:crypto";
import { extract } from "../ingest/extract.mjs";
import "../ingest/formats.mjs";
import { textQuality } from "../ingest/quality.mjs";
import { api as driveApi, DriveError } from "./google-drive.mjs";
import { withFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";
import { EMAIL_ATTACHMENT_LIMITS, extractEmailAttachments } from "../ingest/email-attachments.mjs";
export { GMAIL_ATTACHMENT_POLICY_VERSION } from "../ingest/email-attachments.mjs";

export const API = "https://gmail.googleapis.com/gmail/v1";
export const SOURCE_TYPE = "email";
export const GMAIL_MAX_PAGES = 2_000;
// A new number makes every owner's whole mailbox load again. Mail saved under
// this one stays accepted, so an update keeps the progress of a running load.
export const GMAIL_EXTRACTION_POLICY_VERSION = 2;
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

/**
 * Google answers 400 or 404 when it no longer accepts a saved page mark. A mark
 * only names a place in an earlier list; no mail is gone. The caller lists the
 * same window again from its start, and drops the mark only once that start has
 * answered: a mailbox that refuses everything is a different, real failure.
 */
export function isRefusedPageMark(error) {
  return error instanceof DriveError && [400, 404].includes(error.providerStatus ?? error.status);
}

/** One durable mailbox page. No generator-local pagination can be lost. */
export async function listMessagePage(getAccessToken, { query = DEFAULT_QUERY, pageToken = null, pageSize = 500, opts = {} } = {}) {
  try {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new TypeError("invalid Gmail page size");
    const page = await api(getAccessToken, "/users/me/messages", {
      search: { q: query, maxResults: pageSize, pageToken: pageToken || undefined }, ...opts, maxResponseBytes: 256 * 1024,
    });
    if (page.messages != null && !Array.isArray(page.messages)) throw new Error("invalid Gmail message page");
    if ((page.messages?.length || 0) > pageSize) throw new Error("Gmail message page exceeded its bound");
    const next = nextPageToken(page.nextPageToken, "message-list");
    if (next && next === pageToken) throw new Error("Gmail repeated a message-list page token");
    return { ids: [...new Set((page.messages || []).map(m => requireMessageId(m?.id, "message-list")))], nextPageToken: next };
  } catch (error) { throw gmailOperationError(error, GMAIL_OPERATIONS.list); }
}

// History records can contain arbitrarily many identities. Slice the final
// per-page actions, not the history records. The digest fences an offset against
// changed provider data; the mailbox marker stays behind the entire pending page.
// Record ids only grow, so `settled_history_id` names everything that finished
// pages covered. A feed that has to start over passes those records unread.
async function boundedHistory(getAccessToken, startHistoryId, { startedOver = false, ...opts }) {
  const cap = opts.maxWindowMessages ?? 1000;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000) throw new TypeError("invalid Gmail history identity bound");
  const c = opts.continuation;
  const settled = c?.settled_history_id ?? null;
  if (c && (c.version !== 1 || c.start_history_id !== startHistoryId ||
      !Number.isSafeInteger(c.offset) || c.offset < 0 ||
      (c.page_token !== null && (typeof c.page_token !== "string" || !c.page_token || c.page_token.length > GMAIL_PAGE_TOKEN_MAX_LENGTH)) ||
      (settled !== null && (typeof settled !== "string" || !/^\d+$/.test(settled))) ||
      (c.digest !== null && !/^[a-f0-9]{64}$/.test(c.digest)))) throw new Error("invalid Gmail history continuation");
  const apiOpts = { ...opts };
  for (const key of ["windowPages", "maxWindowMessages", "continuation", "maxPages"]) delete apiOpts[key];
  const from = (page_token, over) => boundedHistory(getAccessToken, startHistoryId, { ...opts, startedOver: over,
    continuation: { version: 1, start_history_id: startHistoryId, page_token, offset: 0, digest: null, settled_history_id: settled } });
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
      if (fencedEnd !== null || settled !== null) {
        if (typeof record.id !== "string" || !/^\d+$/.test(record.id)) throw new Error("invalid Gmail history record fence");
        if (fencedEnd !== null && BigInt(record.id) > BigInt(fencedEnd)) continue;
        if (settled !== null && BigInt(record.id) <= BigInt(settled)) continue;
      }
      for (const field of ["messagesAdded", "labelsAdded", "labelsRemoved", "messagesDeleted"]) {
        if (record[field] != null && !Array.isArray(record[field])) throw new Error("invalid Gmail history actions");
        for (const item of record[field] || []) actions.set(requireMessageId(item?.message?.id, field), field === "messagesDeleted" ? "delete" : "fetch");
      }
    }
    const entries = [...actions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    const offset = c?.offset || 0;
    // The rest of a changed page cannot be found by its old position. Read that
    // page again from its first record; stored mail is recognised, not doubled.
    // (No await on these two returns: their failures are not this page's.)
    if ((offset > 0 && c.digest !== digest) || offset > entries.length) return from(c.page_token, startedOver);
    const slice = entries.slice(offset, offset + cap);
    const next = c?.offset > 0 ? c.next_page_token : nextPageToken(page.nextPageToken, "history");
    if (next && (typeof page.history?.at(-1)?.id !== "string" || !/^\d+$/.test(page.history.at(-1).id))) {
      throw new Error("Gmail bounded history returned no advancing record marker");
    }
    if (next && next === c?.page_token) throw new Error("Gmail repeated a history page token");
    if (next && !entries.length && settled !== null && page.history?.length) return from(next, startedOver);
    const partialPage = offset + slice.length < entries.length;
    const pageEnd = fencedEnd || page.history?.at(-1)?.id;
    if (partialPage && (typeof pageEnd !== "string" || !/^\d+$/.test(pageEnd))) throw new Error("oversized Gmail history has no stable record fence");
    const marker = c?.offset > 0 ? c.terminal_history_id : page.historyId;
    const continuation = partialPage
      ? { version: 1, start_history_id: startHistoryId, page_token: c?.page_token || null, offset: offset + slice.length, digest,
          page_end_history_id: pageEnd, next_page_token: next, terminal_history_id: marker, settled_history_id: settled }
      : next ? { version: 1, start_history_id: startHistoryId, page_token: next, offset: 0, digest: null,
          settled_history_id: pageEnd } : null;
    if (!continuation && (typeof marker !== "string" || !marker.trim())) throw new Error("Gmail history response returned no valid terminal history marker");
    const deletedIds = slice.filter(([, action]) => action === "delete").map(([id]) => id);
    return { ids: slice.filter(([, action]) => action === "fetch").map(([id]) => id), deletedIds,
      removal_causes: Object.fromEntries(deletedIds.map(id => [id, "explicit_deletion"])),
      expired: false, historyId: continuation ? startHistoryId : marker, hasMore: Boolean(continuation) || (c?.offset > 0 && page.historyId !== marker), continuation };
  } catch (error) {
    if (error instanceof DriveError && error.reason === "responseLimit") {
      return { ids: [], deletedIds: [], expired: true, historyId: null, recovery_reason: "oversized_history" };
    }
    // Only a refused start means that the feed expired. A refused page mark says
    // nothing about the start, so ask for the start first, once in a run.
    if (c?.page_token && !startedOver && isRefusedPageMark(error)) return from(null, true);
    if (!c?.page_token && error instanceof DriveError && error.status === 404) return { ids: [], deletedIds: [], expired: true, historyId: null };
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

function payloadPart(payload, path) {
  for (const n of path.split('.').slice(1)) payload = payload?.parts?.[Number(n) - 1];
  return payload;
}

// Gmail can move even the plain or HTML message body behind a part
// handle. Fetch only unnamed body text here. Named and attachment-disposition
// parts always stay on the independent, size-limited attachment path. Returns
// the mail's files, or null when the parts do not add up.
async function resolvePayload(getToken, id, payload, opts) {
  const pending = [payload];
  let remaining = MAX_RAW_MESSAGE_BYTES;
  while (pending.length) {
    const part = pending.pop();
    if (!part || typeof part !== 'object' || Array.isArray(part) ||
        (!part.mimeType && (part.body?.size || part.body?.data))) return null;
    if (part.filename || /^attachment\b/i.test(gmailHeader(part,'Content-Disposition'))) continue;
    const handle = part.body?.attachmentId;
    if (!handle && Array.isArray(part.parts)) {
      for (const child of part.parts) pending.push(child);
    }
    if (!/^text\/(plain|html)$/i.test(part.mimeType)) continue;
    if (handle) {
      const size = part.body.size;
      if (!Number.isSafeInteger(size) || size < 0 || size > remaining ||
          typeof handle !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(handle)) return null;
      const {content} = await loadGmailPart(getToken,id,payload,{attachmentId:handle,
        mimePartPath:'1',size},opts,size).catch(error => { if (error?.mismatch) return {}; throw error; });
      if (!content) return null;
      part.body = {size, data:content.toString('base64url')};
    }
    if (part.body?.size != null) {
      const {size, data = ''} = part.body;
      if (!Number.isSafeInteger(size) || size < 0 || size > remaining ||
          typeof data !== 'string' || Buffer.byteLength(data,'base64url') !== size) return null;
      remaining -= size;
    }
  }
  const files = gmailPayloadParts(payload).manifest;
  // Google can open an attached mail itself and give no address for its bytes,
  // and a group of parts that is marked as one file hides the file inside.
  return files.some(file => file.mimeType.startsWith('multipart/') ||
    (!attachmentPreflightStatus(file) && !file.attachmentId && !file.inlineData &&
      (file.size || payloadPart(payload, file.mimePartPath).parts?.length))) ? null : files;
}

/** Gmail's list of parts as a small RFC 822 mail for the reader of all mail: the
 * headers it shows, every text part, and each file as an empty part with its
 * complete name, which passes through the mail's own credential gate. As in a
 * raw mail, a part that is neither text nor named is a file without a name. */
function mailFromParts(payload, files) {
  const lines = [], attachments = [], known = new Map(files.map(file => [file.mimePartPath, file]));
  const header = (name, value) => lines.push(`${name}: ${value.replace(/[\r\n]+[ \t]*/g, ' ')}`);
  const nameOf = file => encodeURIComponent(file.toWellFormed()).replace(/['()*!]/g, x => '%' + x.charCodeAt(0).toString(16));
  for (const row of Array.isArray(payload.headers) ? payload.headers : []) {
    if (typeof row?.value !== 'string' || !/^(?:from|to|cc|date|subject)$/i.test(row.name)) continue;
    // An unquoted colon in a sender's name would read as the name of a group.
    const [, name] = /^from$/i.test(row.name) && row.value.match(/^([^"<>]*)<[^<>]+>\s*$/) || [];
    header(row.name, /[:;]/.test(name) ? `"${name.trim()}" ${row.value.slice(name.length)}` : row.value);
  }
  let edges = 0;
  const next = [{ part: payload, path: '1' }];
  while (next.length) {
    const { part, path, edge, last } = next.pop();
    if (edge) lines.push(`--${edge}${last ? '--' : ''}`);
    if (last) continue;
    const type = String(part.mimeType ?? '').toLowerCase();
    const file = known.get(path);
    if (!file && /^text\/(?:plain|html)$/.test(type)) {
      const bytes = fromB64Url(part.body?.data ?? '');
      const sent = gmailHeader(part, 'Content-Type');
      // The text can arrive as it was sent or as UTF-8, whatever its label says.
      // Text in another character set does not pass as UTF-8 by chance; the few
      // sets that look like plain ASCII use escape or zero bytes. The first of
      // two labels counts.
      const utf8 = isUtf8(bytes) && !bytes.includes(0) && !bytes.includes(27);
      header('Content-Type', type + (utf8 ? '; charset=utf-8' : '') + (sent.includes(';') ? sent.slice(sent.indexOf(';')) : ''));
      header('Content-Transfer-Encoding', 'base64');
      lines.push('', bytes.toString('base64').replace(/.{76}/g, '$&\r\n'));
      continue;
    }
    const inside = !file && !type.startsWith('message/') && (Array.isArray(part.parts) ? part.parts : type.startsWith('multipart/') && []);
    if (inside) {
      const inner = 'edge-' + ++edges;
      header('Content-Type', `${/^multipart\/[\w.+-]+$/.test(type) ? type : 'multipart/mixed'}; boundary="${inner}"`);
      next.push({ edge: inner, last: true });
      for (let i = inside.length - 1; i >= 0; i--) next.push({ part: inside[i], path: `${path}.${i + 1}`, edge: inner });
    } else {
      attachments.push(file ?? { mimePartPath: path, filename: '', mimeType: type || 'application/octet-stream', size: part.body?.size ?? null,
        disposition: /^inline\b/i.test(gmailHeader(part, 'Content-Disposition')) ? 'inline' : 'attachment',
        ...(gmailHeader(part, 'Content-ID') ? { contentId: true } : {}) });
      header('Content-Disposition', 'attachment' + (part.filename ? "; filename*=UTF-8''" + nameOf(part.filename) : ''));
    }
    lines.push('', '');
  }
  return { mail: Buffer.from(lines.join('\r\n')), attachments };
}

async function structuredEmail(payload, files) {
  const { mail, attachments } = mailFromParts(payload, files);
  const got = await extract(mail, 'message.eml', { checkAttachments: true, includeAttachments: true });
  // Descriptors, provider handles and bytes never enter the checkpoint.
  return got.email ? { ...got, email: { ...got.email, attachments } } : got;
}

async function loadGmailPart(getToken, id, payload, part, opts, limit = EMAIL_ATTACHMENT_LIMITS.fileBytes) {
  let data = payloadPart(payload, part.mimePartPath)?.body;
  if (part.attachmentId) {
    try {
      data = await api(getToken, '/users/me/messages/' + encodeURIComponent(id) + '/attachments/' +
        encodeURIComponent(part.attachmentId), { ...opts, search:{fields:'data,size'},
        maxResponseBytes:Math.ceil(limit / 3) * 4 + 4096 });
    } catch (error) {
      if (isPermanentMessageFailure(error)) return { ...part, missingStatus:'fetch_missing' };
      if (error?.reason === 'responseLimit') return { ...part, missingStatus:'file_limit' };
      throw gmailOperationError(error, GMAIL_OPERATIONS.message);
    }
  }
  if (typeof data?.data !== 'string') return { ...part, missingStatus:'fetch_missing' };
  if (data.size > limit || data.data.length > Math.ceil(limit / 3) * 4) return { ...part, missingStatus:'file_limit' };
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(data.data) || data.data.replace(/=+$/, '').length % 4 === 1)
    throw Object.assign(new Error('Invalid Gmail attachment encoding'), { mismatch: true });
  const content = fromB64Url(data.data);
  if (content.length !== data.size || (part.size !== null && content.length !== part.size))
    throw Object.assign(new Error('Gmail attachment length changed'), { mismatch: true });
  return { ...part, content };
}

/** One message to one envelope, parsed by the same code that reads .eml files. */
let mimeParserTail = Promise.resolve();
export async function toEnvelope(
  getAccessToken,
  id,
  { sourceName = SOURCE_TYPE, trustedEligible = false, attachmentBudget, attachmentPrefix, whole = false } = {},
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
      search: attachmentBudget && !whole ? { format:"full", fields:"id,threadId,historyId,labelIds,internalDate,payload" }
        : { format:"raw" }, maxResponseBytes: MAX_RAW_RESPONSE_BYTES, ...opts,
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
  if (msg?.payload && msg.id !== id) throw new Error('Gmail message identity changed');
  if (!msg?.payload && !msg?.raw) {
    return {
      skip: { path: id, id, reason: "the message had no content" },
      unreadable_content: "empty",
      retain_existing: true,
      cursor_blocking: false,
    };
  }

  if (!msg.payload && (Number(msg.sizeEstimate) > MAX_RAW_MESSAGE_BYTES ||
      (typeof msg.raw === "string" && msg.raw.length > Math.ceil(MAX_RAW_MESSAGE_BYTES / 3) * 4))) {
    return oversize();
  }
  if (!msg.payload && (typeof msg.raw !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(msg.raw) ||
      msg.raw.replace(/=+$/, "").length % 4 === 1)) {
    return unreadable("malformed_mime", "the message could not be parsed");
  }
  // A list of parts that does not add up must not cost the owner the mail.
  const files = msg.payload && await resolvePayload(getAccessToken, id, msg.payload, opts);
  if (msg.payload && !files) {
    if (whole) return unreadable("malformed_mime", "the message body was incomplete");
    return toEnvelope(getAccessToken, id, { sourceName, trustedEligible, attachmentBudget, attachmentPrefix, whole: true }, opts);
  }
  // Transport can overlap; decoded MIME, archive expansion and PDF children
  // share one parser permit across callers. The real refresh also bounds raw
  // acquisition to one message when this attachment policy is present.
  const previous = mimeParserTail;
  let release;
  mimeParserTail = new Promise(resolve => { release = resolve; });
  await previous;
  try {
  const got = msg.payload ? await structuredEmail(msg.payload, files) : await extract(fromB64Url(msg.raw), "message.eml", { checkAttachments: true, includeAttachments: true });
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
  const receivedAt = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null;
  const uri = `https://mail.google.com/mail/u/0/#all/${id}`;
  const inventory = got.email?.attachments || [];
  const version = String(msg.historyId || id);
  const prefix = attachmentPrefix?.revision === version && attachmentPrefix.outcomes.length < inventory.length &&
    attachmentPrefix.outcomes.every((part, i) => inventory[i].mimePartPath === part.path) ? attachmentPrefix : null;
  const offset = prefix?.outcomes.length || 0;
  const attachments = [];
  const context = { sourceName, messageId:id, sender:got.email?.from,
    sentAt:got.email?.occurredAt || null, receivedAt, uri };
  const machineMade = machineMadeParts(inventory);
  for (const part of inventory.slice(offset)) {
    const found = attachmentPreflightStatus({ ...part, size:part.size ?? part.content?.byteLength });
    // A mail report and a calendar entry hold no file, so they leave no gap. One that can be read is still read.
    const status = found && machineMade.has(part.mimePartPath) ? 'inline_excluded' : found;
    if (attachmentBudget?.defer || (status && (msg.payload || status === 'inline_excluded'))) {
      attachments.push({ mime_part_path:part.mimePartPath, status:status || 'waiting' });
      continue;
    }
    if (!status && attachmentBudget?.expired?.()) break;
    try {
      const loaded = msg.payload ? await loadGmailPart(getAccessToken, id, msg.payload, part, opts) : part;
      attachments.push(...await extractEmailAttachments([loaded], context));
    } catch (error) {
      // Only on the last of several tries: name the one broken file, so that
      // the mail's other files are still stored.
      if (!attachmentBudget?.giveUp?.(error)) throw error;
      attachments.push({ mime_part_path:part.mimePartPath, status:'unreadable' });
    }
  }
  if (prefix) attachments.unshift(...prefix.outcomes.map(({path, status}) => ({ mime_part_path: path, status })));
  // The MIME parser inventories attachments before their contents are read.
  // Replace that provisional omission with the actual child outcomes. Keep
  // unrelated extraction warnings and every unread/withheld child as gaps.
  const missingAttachments = attachments.filter(part => !['extracted', 'inline_excluded', 'waiting'].includes(part.status)).length;
  const legacyAttachmentGap = got.unread?.reason === 'attachment';
  const unread = !attachmentBudget?.defer && missingAttachments ? { reason: 'attachment', attachments: missingAttachments }
    : legacyAttachmentGap ? undefined : got.unread;
  // Check the complete subject before deriving a shorter title. Otherwise
  // the cut can leave a token prefix too short for the original rule.
  const raw = {
    source_type: sourceName, source_id: id, title: subject, content: got.text,
    occurred_at: receivedAt, date_source: receivedAt ? "gmail_internal" : "none",
    date_reliable: !!receivedAt, uri,
    metadata: {
      category: sourceName, extracted_as: "gmail", thread_id: msg.threadId, labels: msg.labelIds,
      ...(got.attachment_extraction ? { attachment_extraction: got.attachment_extraction } : {}),
      ...(got.note ? { extraction_note: got.note } : {}),
    },
  };
  const safe = maskMailEnvelope(raw);
  const incomplete = safe !== raw || Boolean(unread) || (got.incomplete === true && (!legacyAttachmentGap || Boolean(got.note)));

  return {
    ...(unread ? { unread } : {}),
    envelope: withFirstPartySourceProvenance({
      ...safe, title: safe.title.slice(0, 200),
      metadata: { ...safe.metadata, ...(incomplete ? { extraction_incomplete: true } : {}) },
    }, { textSource: "native", textReliable: !incomplete }),
    version, attachments,
    ...(attachments.length < inventory.length ? {
      attachmentsPending: true,
      pendingAttachmentPaths: inventory.slice(attachments.length).map(part => part.mimePartPath),
    } : {}),
    ...(prefix ? { attachmentProof: prefix.proof } : {}),
  };
  } finally { release(); }
}
