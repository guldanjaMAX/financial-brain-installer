import { providerHelpCodes } from "./help-provider-diagnostics.js";

// Exact provider values only. A provider can put arbitrary text in a code field.
export const HELP_BANK_CODES = Object.freeze([
  ...providerHelpCodes("plaid"), "INVALID_SYNC_PAGE",
  "simplefin_login_required", "simplefin_daily_request_limit", "simplefin_rate_limited", "simplefin_pull_unavailable",
  "BANK_ACCESS_REFERENCE_UNREADABLE", "BANK_SYNC_PARTIAL", "BANK_SYNC_FAILED",
]);
const codes = new Set(HELP_BANK_CODES);

export function helpBankCode(value) {
  return codes.has(value) ? value : "other";
}
