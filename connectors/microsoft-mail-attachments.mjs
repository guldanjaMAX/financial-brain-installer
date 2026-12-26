/** Bounded attachment work for messages admitted by the local mail delta. */
import { fileReadFault } from "./microsoft-file-retry.mjs";
import { nextItemRetry } from "../worker/src/lib/item-retry.js";
import { isImageFile } from "../worker/src/lib/folder-photo-format.js";
import { createHash } from "node:crypto";
import { ProviderSyncError, providerEnvelope, providerJson } from "./provider-sync.mjs";
import { mailReceivedAt } from "./microsoft-mail-transition.mjs";
import { MICROSOFT_FILE_MAX_BYTES } from "./microsoft-week1-rules.mjs";

const GRAPH = "https://graph.microsoft.com/v1.0";
const ATTACHMENT_FIELDS = "id,name,contentType,size,isInline";
const ATTACHMENT_LIMIT = 12;
const METADATA_LIMIT = 12;
const METADATA_BYTES = 64 * 1024;
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 1024 &&
  !/[\s\u0000-\u001f\u007f]/u.test(value) && value !== "." && value !== "..";

function attachmentLink(base, next) {
  if (!next) {
    const url = new URL(base);
    url.searchParams.set("$select", ATTACHMENT_FIELDS);
    url.searchParams.set("$top", String(ATTACHMENT_LIMIT));
    return url;
  }
  let url;
  try { url = new URL(next); } catch { return null; }
  if (typeof next !== "string" || next.length > 4096 || url.origin !== new URL(GRAPH).origin ||
      url.pathname !== new URL(base).pathname || url.username || url.password || url.hash ||
      [...url.searchParams.keys()].some(key => !["$select", "$top", "$skip", "$skiptoken"].includes(key))) return null;
  url.searchParams.set("$select", ATTACHMENT_FIELDS);
  return url;
}

function attachmentDocument(attachment, extracted, message, folderId, occurredAt) {
  const fileName = attachment.name.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  const subject = String(message.subject || "Outlook message").replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  const identity = createHash("sha256").update(JSON.stringify([message.id, attachment.id])).digest("hex");
  return providerEnvelope("microsoft", `outlook:attachment:${identity}`, {
    title: `${fileName.slice(0, 96)} — attachment to ${subject.slice(0, 87)}`,
    content: `Outlook message: ${subject}\nAttachment: ${fileName}\n\n${extracted.content}`,
    occurredAt,
    uri: message.webLink || `outlook://message/${encodeURIComponent(message.id)}`,
    metadata: {
      workload: "outlook_attachment", message_id: message.id, attachment_id: attachment.id,
      message_subject: subject, attachment_name: fileName, folder_id: folderId,
      mime_type: attachment.contentType || extracted.response_media_type || null,
      ...extracted.provenance,
    },
    textSource: extracted.provenance.text_source,
    textReliable: extracted.provenance.text_reliable,
  });
}

export async function readMailAttachments({
  messages, prior, folderIds, removed, mailStart, mailFields, prefer, auth, dateFor, photos = true, now = Date.now,
}) {
  const pending = new Map();
  const gaps = new Map();
  let photosOff = 0;
  const coverage = new Map();
  const documents = [];
  let filesLeft = ATTACHMENT_LIMIT;
  let pagesLeft = METADATA_LIMIT;
  const recordGap = (task, code) => {
    task.skipped++;
    gaps.set(code, (gaps.get(code) || 0) + 1);
  };

  // The phase is independent of the folder delta checkpoints. Only message
  // IDs already admitted by those deltas can reach this work list.
  for (const task of Array.isArray(prior) ? prior : []) {
    if (validId(task?.id) && validId(task.folderId) && folderIds.has(task.folderId) && !removed.has(task.id) &&
        Number.isSafeInteger(task.offset) && task.offset >= 0 &&
        Number.isSafeInteger(task.skipped) && task.skipped >= 0) pending.set(task.id, { ...task });
  }
  for (const [id, { message, folderId, legacyDelta }] of messages) {
    if (removed.has(id) || message.hasAttachments === false) {
      pending.delete(id);
    } else if (message.hasAttachments === true || (legacyDelta && message.hasAttachments == null)) {
      if (validId(id)) {
        const lastModified = message.lastModifiedDateTime ?? null;
        const task = pending.get(id);
        if (task?.folderId !== folderId || task.lastModified !== lastModified) {
          pending.set(id, {
            id, folderId, lastModified, parentFolderId: message.parentFolderId ?? null,
            next: null, offset: 0, skipped: 0,
          });
        }
      } else {
        const task = { skipped: 0 };
        recordGap(task, "unreadable_file");
        coverage.set(id, { skipped: task.skipped, pending: false });
      }
    }
  }

  const graph = { ...auth, headers: { Prefer: prefer }, maxResponseBytes: METADATA_BYTES, maxAttempts: 1 };
  for (const task of [...pending.values()]) {
    if (!filesLeft || !pagesLeft) break;
    if (task.retryOnly && !task.retries.some(r => r.retry_at <= now())) continue;
    // Tasks still incomplete after an attempt go behind unattempted tasks.
    pending.delete(task.id);
    pending.set(task.id, task);
    let entry = messages.get(task.id);
    try {
      if (!entry) {
        // Recheck the selected folder and the cutover before resuming old
        // work. A message that left scope must not start a body read.
        pagesLeft--;
        const { data: message } = await providerJson("microsoft",
          `${GRAPH}/me/mailFolders/${encodeURIComponent(task.folderId)}/messages/${encodeURIComponent(task.id)}?$select=${mailFields}`,
          { ...graph, maxResponseBytes: undefined });
        if (message.id !== task.id) throw new ProviderSyncError("microsoft", "Outlook returned a different message");
        let receivedAt;
        try {
          receivedAt = mailStart ? mailReceivedAt(message.receivedDateTime) : null;
        } catch {
          throw new ProviderSyncError("microsoft", "Outlook could not confirm the attachment message's date");
        }
        if ((task.parentFolderId && message.parentFolderId !== task.parentFolderId) ||
            message.hasAttachments === false || (mailStart && receivedAt < Date.parse(mailStart))) {
          pending.delete(task.id);
          continue;
        }
        const lastModified = message.lastModifiedDateTime ?? null;
        if (lastModified !== task.lastModified) {
          // An offset covers one message revision. Re-list on a new revision
          // so an edit or reordering cannot skip newly inserted attachments.
          delete task.retryOnly;
          delete task.retries;
          Object.assign(task, { lastModified, next: null, offset: 0, skipped: 0 });
        }
        entry = { message, folderId: task.folderId };
        messages.set(task.id, entry);
      }
      const base = `${GRAPH}/me/messages/${encodeURIComponent(task.id)}/attachments`;
      const visited = new Set();
      while (pagesLeft && filesLeft) {
        const url = attachmentLink(base, task.next);
        if (!url || visited.has(url.href)) {
          // Start again later if Graph returned an unusable continuation.
          task.next = null;
          task.offset = 0;
          task.skipped = 0;
          break;
        }
        visited.add(url.href);
        pagesLeft--;
        const { data } = await providerJson("microsoft", url, graph);
        if (!Array.isArray(data?.value)) throw new ProviderSyncError("microsoft", "Outlook returned an invalid attachment list");
        for (; task.offset < data.value.length && filesLeft; task.offset++) {
          const attachment = data.value[task.offset];
          const priorRetry = task.retries?.find(r => r.id === attachment?.id);
          if (task.retryOnly && !priorRetry || priorRetry?.retry_at > now()) continue;
          filesLeft--;
          if (!validId(attachment?.id) || typeof attachment.name !== "string" || !attachment.name.trim()) {
            recordGap(task, "unreadable_file");
            continue;
          }
          if (attachment["@odata.type"] !== "#microsoft.graph.fileAttachment") {
            recordGap(task, "unsupported_file_type");
            continue;
          }
          if (!photos && isImageFile(attachment.name, attachment.contentType)) {
            photosOff++;
            continue;
          }
          if (Number(attachment.size) > MICROSOFT_FILE_MAX_BYTES) {
            recordGap(task, "file_too_large");
            continue;
          }
          const { canExtractProviderFile, downloadProviderFile } = await import("./provider-file.mjs");
          if (!canExtractProviderFile(attachment.name)) {
            recordGap(task, "unsupported_file_type");
            continue;
          }
          let extracted;
          try {
            extracted = await downloadProviderFile({ provider: "microsoft", ...auth, maxAttempts: 1,
              url: `${base}/${encodeURIComponent(attachment.id)}/$value`, name: attachment.name,
              headers: { Prefer: prefer, Accept: "application/octet-stream" } });
          } catch (error) {
            if (fileReadFault(error)) {
              task.retries = (task.retries ?? []).filter(r => r.id !== attachment.id);
              task.retries.push({id:attachment.id, ...nextItemRetry(priorRetry, "unreadable_file", now())});
              continue;
            }
            if (error?.code !== "response_too_large") throw error;
            recordGap(task, error.code === "response_too_large" ? "file_too_large" : "unreadable_file");
            continue;
          }
          if (priorRetry) task.retries = task.retries.filter(r => r.id !== attachment.id);
          if (!extracted.ok && extracted.code === "unreadable_file") {
            (task.retries ??= []).push({id:attachment.id, ...nextItemRetry(priorRetry, "unreadable_file", now())});
          } else if (!extracted.ok) recordGap(task, extracted.code);
          else documents.push(attachmentDocument(attachment, extracted, entry.message, entry.folderId, dateFor(entry.message)));
        }
        if (task.offset < data.value.length) break;
        task.next = data["@odata.nextLink"] ?? null;
        task.offset = 0;
        if (task.next === null) {
          if (task.retries?.length) task.retryOnly = true;
          else pending.delete(task.id);
          break;
        }
      }
    } catch (error) {
      if (!(error instanceof ProviderSyncError) || [401,403,429,503].includes(error.status) ||
          error.retry_not_before_ms != null || error.code === "reconnect_required") throw error;
      if (error.status === 404) {
        recordGap(task, "unreadable_file");
        pending.delete(task.id);
      } else if (error.status === 410) {
        task.next = null;
        task.offset = 0;
        task.skipped = 0;
      }
    }
    coverage.set(task.id, { skipped: task.skipped, pending: pending.has(task.id) });
  }
  for (const task of pending.values()) coverage.set(task.id, { skipped: task.skipped, pending: true });
  return { documents, gaps, coverage, ...(photosOff ? { photos_off: photosOff } : {}), pending: [...pending.values()] };
}
