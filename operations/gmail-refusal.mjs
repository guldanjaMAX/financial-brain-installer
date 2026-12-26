import { gmailReadPending } from './gmail-read-reasons.mjs';

// Gmail bodies are immutable. Keep only identity and the scanner/policy binding,
// so later label history does not download the same refused content again.
export const GMAIL_REFUSAL_CODE = "GMAIL_MESSAGES_REFUSED";
// Version the refusal decision alone. Accepted part proofs and provider
// membership have not changed. Version 1 retained no scanner labels.
const REFUSAL_VERSION = 2;
export function recordGmailRefusal(state, key, policyFingerprint) {
  state.gmail_refusals ||= {};
  state.gmail_refusals[key] = { version: REFUSAL_VERSION, reason_code: "credential_detected", policy_fingerprint: policyFingerprint };
  state.skipped[key] = "Gmail credential safety check refused this message";
}
export function hasGmailRefusal(state, key, policyFingerprint) {
  const receipt = state.gmail_refusals?.[key], saved = state.gmail_accepted_parts?.[key];
  // A copy saved under other rules means this refusal no longer decides alone.
  // The scanner reads the mail again before anything is kept or withheld.
  if (saved && saved.policy_fingerprint !== policyFingerprint) return false;
  return receipt?.version === REFUSAL_VERSION && receipt.reason_code === "credential_detected" &&
    receipt.policy_fingerprint === policyFingerprint;
}
// Share the existing durable history window, after provider additions and
// real failed-write retries. These reads are not failures. A crash resumes
// the window and a successful batch retires the old receipt at checkpoint.
export function olderGmailRefusals(state, source, policy, history, retries, capacity) {
  if (!state.gmail_refusals || history.mode === 'bootstrap' || history.hasMore || capacity <= 0) return [];
  const occupied = new Set([...history.ids, ...history.deletedIds, ...retries]);
  const ids = [], prefix = source + ':';
  for (const key of Object.keys(state.gmail_refusals)) {
    const receipt = state.gmail_refusals[key];
    if (receipt?.version !== 1 || receipt.reason_code !== 'credential_detected' ||
        receipt.policy_fingerprint !== policy || !key.startsWith(prefix) ||
        state.gmail_retry?.[key] || state.gmail_retry_review?.[key]) continue;
    // The reason pass defers to a saved refusal. Give overlapping legacy
    // booleans one new scanner decision here, after live history and under
    // the normal policy and removal checks. Never revisit a settled reason.
    const unread = state.gmail_unreadable?.[key];
    const id = key.slice(prefix.length);
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(id) || occupied.has(id)) continue;
    if (unread && (unread !== true || gmailReadPending(state, key, id))) continue;
    ids.push(id);
    if (ids.length >= Math.min(25, capacity)) break;
  }
  return ids;
}

export function gmailRefusalOwnerLine(count, current) {
  return `${count} ${count === 1 ? "email was skipped because it looked like it held" : "emails were skipped because they looked like they held"} a password or sign-in link; ` +
    (current ? "everything else is up to date. " : "other work is still pending. ") +
    `${GMAIL_REFUSAL_CODE} https://financialbrain.ai/help/${GMAIL_REFUSAL_CODE}`;
}
