import { unreadInputsPrevious } from "./unread-inputs.js";
// Reuse sync_runs' omission metadata column with a closed aggregate, as the
// provider-withheld contract does. No schema change or document locator needed.
const PREFIX = "local_cloud_waiting_v1:";
export function parseLocalCloudWaiting(value, kind = "upload") {
  value = unreadInputsPrevious(value);
  if (kind !== "upload" || typeof value !== "string") return null;
  const match = /^local_cloud_waiting_v1:(\d+):(\d+):([01]):([01])$/u.exec(value);
  if (!match) return null;
  const files = Number(match[1]), folders = Number(match[2]);
  if (!Number.isSafeInteger(files) || !Number.isSafeInteger(folders) ||
      !(files || folders || match[3] === "1" || match[4] === "1")) return null;
  return { files, folders, metadata_unavailable: match[3] === "1", bounded: match[4] === "1" };
}

export function localCloudWaitingReason({ files = 0, folders = 0, metadata_unavailable = false, bounded = false } = {}) {
  if (!Number.isSafeInteger(files) || files < 0 || !Number.isSafeInteger(folders) || folders < 0 ||
      typeof metadata_unavailable !== "boolean" || typeof bounded !== "boolean") throw new Error("invalid local cloud counts");
  return files || folders || metadata_unavailable || bounded
    ? `${PREFIX}${files}:${folders}:${Number(metadata_unavailable)}:${Number(bounded)}` : null;
}

export function localCloudWaitingCounts(skips = [], bounded = false) {
  const waiting = skips.filter(skip => skip?.waiting === true);
  return { files: waiting.filter(skip => !skip.subtree).length,
    folders: waiting.filter(skip => skip.subtree).length,
    metadata_unavailable: waiting.some(skip => skip.reason_code === "cloud_metadata_waiting"), bounded };
}

export function localCloudWaitingFields(reason, kind = "upload") {
  const cloud_waiting = parseLocalCloudWaiting(reason, kind);
  return cloud_waiting ? { cloud_waiting } : {};
}
