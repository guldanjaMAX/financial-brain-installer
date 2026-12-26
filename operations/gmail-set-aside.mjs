import { createHash } from "node:crypto";
import { GMAIL_READ_REASONS, normalizeGmailSetAside } from "../worker/src/lib/source-receipt.js";

export const GMAIL_SET_ASIDE_MAX_ATTEMPTS = 5;
const firstRetryMs = 15 * 60_000;
const messageHash = id => createHash("sha256").update(id).digest("hex");

export function gmailSetAsideRecord(state, id) {
  return state.gmail_set_aside?.[messageHash(id)];
}

export function clearGmailSetAside(state, id) {
  const hash = messageHash(id);
  for (const field of ["gmail_set_aside", "gmail_set_aside_pending"]) {
    if (!state[field]) continue;
    delete state[field][hash];
    if (Object.keys(state[field]).length === 0) delete state[field];
  }
}

export function recordGmailSetAside(state, id, failureClass, now) {
  const hash = messageHash(id);
  const previous = state.gmail_set_aside?.[hash];
  const seen = Math.max(now, previous ? Date.parse(previous.last_seen) : now);
  const stamp = new Date(seen).toISOString();
  const attempts = (previous?.attempt_count || 0) + 1;
  const retryAt = attempts < GMAIL_SET_ASIDE_MAX_ATTEMPTS
    ? new Date(seen + firstRetryMs * 2 ** (attempts - 1)).toISOString() : null;
  state.gmail_set_aside_measured = true;
  (state.gmail_set_aside ||= {})[hash] = {
    failure_class: failureClass, first_seen: previous?.first_seen || stamp, last_seen: stamp,
    attempt_count: attempts, next_attempt_at: retryAt,
  };
  // An exact provider identity is needed to retry after history advances.
  // Keep it in the private checkpoint only while automatic retry is possible.
  if (retryAt) (state.gmail_set_aside_pending ||= {})[hash] = id;
  else if (state.gmail_set_aside_pending) delete state.gmail_set_aside_pending[hash];
}

export function gmailSetAsideDue(state, now) {
  const records = Object.entries(state.gmail_set_aside || {});
  const pending = state.gmail_set_aside_pending || {};
  const due = [];
  const invalid = () => { throw new Error("saved Gmail set-aside state is invalid; the history cursor was kept"); };
  const map = value => value === undefined || (value && Object.getPrototypeOf(value) === Object.prototype);
  if (!map(state.gmail_set_aside) || !map(state.gmail_set_aside_pending)) invalid();
  for (const [hash, record] of records) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !record ||
        // A display reason from a legacy read never authorizes another download.
        typeof record.failure_class !== "string" || Object.hasOwn(GMAIL_READ_REASONS, record.failure_class) ||
        !normalizeGmailSetAside({ [record.failure_class]: 1 }) ||
        !Number.isFinite(Date.parse(record.first_seen)) || !Number.isFinite(Date.parse(record.last_seen)) ||
        Date.parse(record.last_seen) < Date.parse(record.first_seen) ||
        !Number.isInteger(record.attempt_count) || record.attempt_count < 1 ||
        record.attempt_count > GMAIL_SET_ASIDE_MAX_ATTEMPTS) invalid();
    const retry = record.attempt_count < GMAIL_SET_ASIDE_MAX_ATTEMPTS;
    if (!retry) {
      if (record.next_attempt_at !== null || Object.hasOwn(pending, hash)) invalid();
      continue;
    }
    const id = pending[hash];
    const at = Date.parse(record.next_attempt_at);
    if (typeof id !== "string" || !id || id.length > 256 || /[\s\x00-\x1f\x7f]/.test(id) ||
        messageHash(id) !== hash || !(at > Date.parse(record.last_seen))) invalid();
    if (now >= at) due.push({ id, at });
  }
  if (Object.keys(pending).some(hash => !Object.hasOwn(state.gmail_set_aside || {}, hash))) invalid();
  return due.sort((a, b) => a.at - b.at).map(({ id }) => id);
}

export function gmailSetAsideSummary(state, source) {
  const reasons = {};
  for (const record of Object.values(state.gmail_set_aside || {})) {
    reasons[record.failure_class] = (reasons[record.failure_class] || 0) + 1;
  }
  // Only the source receipt includes the new observations. The private
  // support export retains its separate, narrower allowlist.
  if (source) for (const [key, reason] of Object.entries(state.gmail_unreadable || {})) {
    if (!key.startsWith(source + ":") || typeof reason !== "string" || !normalizeGmailSetAside({[reason]:1}) ||
        gmailSetAsideRecord(state,key.slice(source.length+1))) continue;
    reasons[reason] = (reasons[reason] || 0) + 1;
  }
  return normalizeGmailSetAside(reasons);
}
