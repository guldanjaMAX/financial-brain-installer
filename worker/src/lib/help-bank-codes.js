import { providerHelpCodes } from "./help-provider-diagnostics.js";

// Exact provider values only. A provider can put arbitrary text in a code field.
export const HELP_BANK_CODES = Object.freeze([
  ...providerHelpCodes("plaid"), "INVALID_SYNC_PAGE",
  "simplefin_login_required", "simplefin_daily_request_limit", "simplefin_rate_limited", "simplefin_pull_unavailable",
  "BANK_ACCESS_REFERENCE_UNREADABLE", "BANK_SYNC_PARTIAL", "BANK_SYNC_FAILED",
]);
// The help note keeps to the list above, which the website checks too.
const codes = new Set([...HELP_BANK_CODES, "simplefin_payment_required"]);

export function helpBankCode(value) {
  return codes.has(value) ? value : "other";
}

/** The number of a provider's answer. Nothing else of the answer is kept. */
export function helpHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** The number, and whether the answer pointed to another address. The Brain never follows it there. */
export function helpHttpFields(value) {
  return helpHttpStatus(value) ? { http_status: value, ...([301, 302, 303, 307, 308].includes(value) ? { http_redirect: true } : {}) } : {};
}
