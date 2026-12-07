import { googleCloudAccessToken } from "./google-consent.js";
import { withFirstPartySourceProvenance } from "./provenance-receipt.js";
import { gmailLabelDecision } from './gmail-policy.js';

const ORIGIN = "https://gmail.googleapis.com";
const USER_PATH = "/gmail/v1/users/me";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_HISTORY_PAGES = 20;
const HISTORY_FIELDS = "historyId,nextPageToken,history(messages(id),messagesAdded(message(id)),messagesDeleted(message(id)),labelsAdded(message(id)),labelsRemoved(message(id)))";
const HISTORY_FIELDS_WITH_IDS = ["messages", "messagesAdded", "messagesDeleted", "labelsAdded", "labelsRemoved"];
const PROVENANCE_HEADERS = ["From", "To", "Cc", "Date", "Subject", "Message-ID"];

function discardBody(response) {
  // Cancellation is best effort. A stalled stream must not delay a typed result.
  if (response.body) void response.body.cancel().catch(() => {});
}

async function readJson(response) {
  if (Number(response.headers.get("Content-Length")) > MAX_RESPONSE_BYTES) {
    discardBody(response);
    return { code: "Permanent", reason: "response_too_large" };
  }
  if (!response.body) return { code: "Retryable", reason: "invalid_response" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let count = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return { code: "Permanent", reason: "response_too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    try {
      return { data: JSON.parse(text + decoder.decode()) };
    } catch {
      return { code: "Retryable", reason: "invalid_response" };
    }
  } finally {
    reader.releaseLock();
  }
}

async function request(path, params, deps = {}) {
  if (!deps.env) return requestWithToken(path, params, deps);
  const transport = deps.transport ?? globalThis.fetch;
  const token = await googleCloudAccessToken(deps.env, { transport, expectedStateHash: deps.expectedConsent });
  if (token.code) return token;
  const result = await requestWithToken(path, params, { transport, accessToken: token.accessToken });
  if (result.code !== "TokenExpired") return result;
  const refreshed = await googleCloudAccessToken(deps.env, { transport, rejectedToken: token.accessToken, expectedStateHash: deps.expectedConsent });
  if (refreshed.code) return refreshed;
  return requestWithToken(path, params, { transport, accessToken: refreshed.accessToken });
}

async function requestWithToken(path, params, { transport, accessToken } = {}) {
  const url = new URL(USER_PATH + path, ORIGIN);
  if (url.origin !== ORIGIN) return { code: "Permanent", reason: "origin" };
  url.search = new URLSearchParams(params);
  if (typeof transport !== "function" || typeof accessToken !== "string" || !accessToken) {
    return { code: "Permanent", reason: "missing_transport_or_token" };
  }
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({ code: "Retryable", reason: "timeout" });
      controller.abort();
    }, TIMEOUT_MS);
  });
  const operation = async () => {
    const response = await transport(url.href, {
      method: "GET",
      headers: { Authorization: "Bearer " + accessToken },
      redirect: "manual",
      signal: controller.signal,
    });
    if (controller.signal.aborted) {
      discardBody(response);
      return { code: "Retryable", reason: "timeout" };
    }
    const { status } = response;
    if (response.redirected || response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
      discardBody(response);
      return { code: "Permanent", reason: "redirect" };
    }
    if (response.ok) return readJson(response);
    discardBody(response);
    if (status === 401) return { code: "TokenExpired" };
    if (status === 404) return { notFound: true };
    if (status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      // Only legal delta-seconds or IMF-fixdate can leave the transport.
      const valid = retryAfter && (/^\d{1,15}$/.test(retryAfter) ||
        /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter));
      return valid ? { code: "RateLimited", retryAfter } : { code: "RateLimited" };
    }
    return status === 408 || status >= 500
      ? { code: "Retryable", reason: "provider_unavailable" }
      : { code: "Permanent", reason: "provider_rejected_request" };
  };
  try {
    return await Promise.race([timeout, operation()]);
  } catch {
    return { code: "Retryable", reason: "transport_failure" };
  } finally {
    clearTimeout(timer);
  }
}

const isHistoryId = (value) => typeof value === "string" && /^\d{1,20}$/.test(value);
const isMessageId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const invalidHistory = () => ({ code: "Retryable", reason: "invalid_history" });

/** One validated page, for callers that durably cover individual messages. */
export async function listChangePage({cursor,pageSize=10,pageToken=null},deps) {
  if(!isHistoryId(cursor))return {code:'CursorExpired'};
  if(!Number.isInteger(pageSize) || pageSize<1 || pageSize>500 ||
    pageToken!==null && (typeof pageToken!=='string' || !pageToken.trim() || pageToken.length>4096))return invalidHistory();
  const result=await request('/history',{startHistoryId:cursor,maxResults:pageSize,fields:HISTORY_FIELDS,
    ...(pageToken===null?{}:{pageToken})},deps);
  if(result.notFound)return {code:'CursorExpired'};
  if(result.code)return result;
  const data=result.data,ids=new Set();
  if(!data || !isHistoryId(data.historyId) || BigInt(data.historyId)<BigInt(cursor) ||
    data.history!==undefined && !Array.isArray(data.history))return invalidHistory();
  for(const record of data.history??[]) {
    if(!record || typeof record!=='object' || Array.isArray(record))return invalidHistory();
    let found=false;
    for(const field of HISTORY_FIELDS_WITH_IDS) {
      if(record[field]===undefined)continue;
      if(!Array.isArray(record[field]))return invalidHistory();
      for(const entry of record[field]) {
        const id=field==='messages'?entry?.id:entry?.message?.id;
        if(!isMessageId(id))return invalidHistory();
        ids.add(id);found=true;
      }
    }
    if(!found)return invalidHistory();
  }
  const token=data.nextPageToken??null;
  if(token!==null && (typeof token!=='string' || !token.trim() || token.length>4096 || token===pageToken))return invalidHistory();
  // A provider page can carry many changes in one history record. Do not
  // pretend maxResults bounds that fanout or put an oversized list in D1.
  if(ids.size>100)return {code:'Retryable',reason:'history_page_fanout'};
  return {messageIds:[...ids],nextPageToken:token,nextCursor:data.historyId};
}

export async function readMailboxProfile(deps) {
  const result=await request('/profile',{fields:'emailAddress,historyId'},deps);
  if(result.code)return result;
  if(typeof result.data?.emailAddress!=='string' || result.data.emailAddress.length>320 ||
    !/^[^\s@]+@[^\s@]+$/.test(result.data.emailAddress) || !isHistoryId(result.data.historyId))return {code:'Retryable',reason:'invalid_profile'};
  return {mailbox:result.data.emailAddress,historyId:result.data.historyId};
}

export async function listChanges({ cursor, pageSize = 100 }, deps) {
  if (!isHistoryId(cursor)) return { code: "CursorExpired" };
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    return { code: "Permanent", reason: "invalid_page_size" };
  }
  const ids = new Set();
  const seenTokens = new Set();
  const params = { startHistoryId: cursor, maxResults: pageSize, fields: HISTORY_FIELDS };
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const result = await request("/history", params, deps);
    if (result.notFound) return { code: "CursorExpired" };
    if (result.code) return result;
    const data = result.data;
    if (!data || !isHistoryId(data.historyId) || BigInt(data.historyId) < BigInt(cursor)) return invalidHistory();
    const history = data.history === undefined ? [] : data.history;
    if (!Array.isArray(history)) return invalidHistory();
    for (const record of history) {
      if (!record || typeof record !== "object" || Array.isArray(record)) return invalidHistory();
      let found = false;
      for (const field of HISTORY_FIELDS_WITH_IDS) {
        if (record[field] === undefined) continue;
        if (!Array.isArray(record[field])) return invalidHistory();
        for (const entry of record[field]) {
          const id = field === "messages" ? entry?.id : entry?.message?.id;
          if (!isMessageId(id)) return invalidHistory();
          ids.add(id);
          found = true;
        }
      }
      if (!found) return invalidHistory();
    }
    // The mailbox history ID covers unread pages too. Expose it only after
    // the final page, including validation of every preceding page.
    if (data.nextPageToken === undefined) return { messageIds: [...ids], nextCursor: data.historyId };
    const token = data.nextPageToken;
    if (typeof token !== "string" || !token.trim() || token.length > 4096 || seenTokens.has(token)) {
      return invalidHistory();
    }
    seenTokens.add(token);
    params.pageToken = token;
  }
  return { code: "Retryable", reason: "history_page_limit" };
}

function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, value) => {
      const point = Number(value);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
    })
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function header(part, name) {
  if (!Array.isArray(part.headers)) return "";
  const value = part.headers.find((entry) => entry?.name?.toLowerCase?.() === name.toLowerCase())?.value;
  return typeof value === "string" ? value.replace(/\r?\n[ \t]+/g, " ").trim() : "";
}

function decodeText(part) {
  const data = part.body?.data;
  if (typeof data !== "string" || !data) return "";
  const binary = atob(data.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const charset = header(part, "Content-Type").match(/\bcharset\s*=\s*"?([\w-]+)/i)?.[1] ?? "utf-8";
  return new TextDecoder(charset, { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n").trim();
}

function extractParts(payload) {
  const plain = [];
  const html = [];
  const attachments = [];
  let unreadable = false;
  const parts = [payload];
  while (parts.length) {
    const part = parts.pop();
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      unreadable = true;
      continue;
    }
    const type = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
    const name = typeof part.filename === "string" ? part.filename : "";
    const disposition = header(part, "Content-Disposition");
    if (name || part.body?.attachmentId || /^attachment\b/i.test(disposition)) {
      const size = part.body?.size;
      attachments.push({ name, type: type || "application/octet-stream", size: Number.isSafeInteger(size) && size >= 0 ? size : null });
      continue;
    }
    if (Array.isArray(part.parts)) {
      for (let i = part.parts.length - 1; i >= 0; i--) parts.push(part.parts[i]);
    }
    if (type === "text/plain" || type === "text/html") {
      try {
        const text = decodeText(part);
        if (type === "text/plain" && text) plain.push(text);
        if (type === "text/html" && text) html.push(htmlToText(text));
      } catch {
        unreadable = true;
      }
    }
  }
  return {
    body: (plain.length ? plain : html).filter(Boolean).join("\n\n"),
    attachments,
    unreadable,
  };
}

function renderHeader(name, value) {
  if (!value) return null;
  if (name === "From" && /^[^\s<>]+@[^\s<>]+$/.test(value)) value = "<" + value + ">";
  if (name === "To" || name === "Cc") value = value.replace(/(?:^|,\s*)[^<>]*<([^<>]+)>/g, (match, address) => (
    match.startsWith(",") ? ", " + address : address
  ));
  return name + ": " + value;
}

export async function readMessage(id, deps = {}) {
  // The caller supplies the source bound to its authenticated owner connection.
  const { sourceName = "email" } = deps;
  if (typeof sourceName !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(sourceName)) {
    return { code: "Permanent", reason: "invalid_source_name" };
  }
  if (!isMessageId(id)) return { code: "Permanent", reason: "invalid_message_id" };
  const result = await request("/messages/" + id, {
    format: "full", fields: "id,threadId,labelIds,internalDate,payload",
  }, deps);
  if (result.notFound) return { outcome: "removed", source_type: sourceName, source_id: id, reason: "deleted" };
  if (result.code) return result;
  const message = result.data;
  if (message?.id !== id || !Array.isArray(message.labelIds) && message.labelIds !== undefined) {
    return { code: "Retryable", reason: "invalid_message" };
  }
  const labels = message.labelIds ?? [];
  if (labels.includes("TRASH")) return { outcome: "removed", source_type: sourceName, source_id: id, reason: "trashed" };
  if(deps.policy) {
    const decision=gmailLabelDecision(message.labelIds,{...deps.policy,internalDate:message.internalDate});
    if(!decision.allowed)return {outcome:'excluded',source_type:sourceName,source_id:id,
      reason:decision.cursor_blocking?'policy_evidence_missing':'policy_excluded',cursor_blocking:decision.cursor_blocking};
  }
  const payload = message.payload ?? {};
  const { body, attachments, unreadable } = extractParts(payload);
  const partial_flags = {
    ...(attachments.length ? { attachments_omitted: true, attachments_omitted_count: attachments.length } : {}),
    ...(unreadable ? { body_parts_unreadable: true } : {}),
  };
  if (!body) return { outcome: "unsupported", source_type: sourceName, source_id: id, reason: "no_readable_body", partial_flags, attachments };
  const headers = Object.fromEntries(PROVENANCE_HEADERS.map((name) => [name, header(payload, name)]));
  const rendered = PROVENANCE_HEADERS.filter((name) => name !== "Message-ID").map((name) => renderHeader(name, headers[name])).filter(Boolean);
  const names = attachments.map(({ name }) => name).filter(Boolean);
  if (names.length) rendered.push("Attachments: " + names.join(", "));
  const content = [...rendered, "", body].join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  const timestamp = /^\d+$/.test(message.internalDate) ? Number(message.internalDate) : 0;
  const occurred_at = timestamp > 0 && timestamp <= 8.64e15 ? new Date(timestamp).toISOString() : null;
  const envelope = withFirstPartySourceProvenance({
    source_type: sourceName,
    // The ingest boundary supplies the source prefix.
    source_id: id,
    content,
    content_hash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    title: (headers.Subject || "(no subject)").slice(0, 200),
    occurred_at,
    date_source: occurred_at ? "gmail_internal" : "none",
    date_reliable: occurred_at !== null,
    uri: "https://mail.google.com/mail/u/0/#all/" + id,
    partial_flags,
    metadata: { category: sourceName, extracted_as: "gmail", thread_id: message.threadId, labels, headers, attachments },
  }, { textSource: "native", textReliable: !unreadable });
  return { outcome: "ok", envelope };
}

/** Returns named outcomes to the runner; writes no mail, cursor, or diagnostic log. */
export async function readMailboxChanges({ cursor, pageSize = 100, maxMessages = 50 }, deps = {}) {
  if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 500) {
    return { code: "Permanent", reason: "invalid_message_limit" };
  }
  const changes = await listChanges({ cursor, pageSize }, deps);
  if (changes.code) return changes;
  const outcomes = [];
  for (const id of changes.messageIds) {
    const result = outcomes.length >= maxMessages
      ? { code: "Retryable", reason: "message_limit" }
      : await readMessage(id, deps);
    if (result.outcome === "ok") outcomes.push({ id, outcome: "read", envelope: result.envelope });
    else if (result.outcome === "removed") outcomes.push({ id, outcome: "skipped", reason: result.reason });
    else outcomes.push({ id, outcome: "not_read", reason: result.reason ?? result.code ?? "no_readable_body",
      ...(result.code ? { code: result.code } : {}),
      ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
      ...(result.attachments ? { attachments: result.attachments, partial_flags: result.partial_flags } : {}) });
  }
  const counts = { read: 0, skipped: 0, not_read: 0 };
  for (const item of outcomes) counts[item.outcome]++;
  return { outcomes, counts, ...(counts.not_read === 0 ? { nextCursor: changes.nextCursor } : {}) };
}
