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

// Current health clears on recovery. Keep a separate, content-free event for
// the optional sealed log. The short note retains its existing wire vocabulary.
const bankFailures = {
  simplefin: new Set([...providerHelpCodes('simplefin'), 'simplefin_login_required', 'simplefin_payment_required', 'simplefin_rate_limited',
    'simplefin_daily_request_limit', 'simplefin_pull_refused', 'simplefin_pull_unavailable',
    'simplefin_response_invalid', 'simplefin_response_too_large', 'simplefin_currency_unsupported',
    'simplefin_pending_response_unsupported', 'simplefin_account_identity_review_required',
    'simplefin_promotion_refused', 'simplefin_promotion_unverified','simplefin_window_superseded']),
  plaid: new Set([...providerHelpCodes('plaid'), 'INVALID_SYNC_PAGE','INVALID_SYNC_CURSOR_HISTORY',
    'INVALID_AMOUNT','SYNC_PAGE_BUDGET_EXCEEDED','TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION',
    'PLAID_ENVIRONMENT_NOT_CONFIGURED','PLAID_ENVIRONMENT_INVALID','plaid_account_identity_conflict',
    'plaid_transaction_account_unreviewed','plaid_balance_observation_invalid','plaid_amount_not_representable',
    'plaid_currency_unsupported','invalid_json','response_not_streamable','response_too_large',
    'transport_error','deadline_exceeded','aborted']),
};
const shared = new Set(['BANK_ACCESS_LEGACY_KEY_UNAVAILABLE','BANK_ACCESS_WRAPPING_KEY_UNAVAILABLE',
  'BANK_ACCESS_WRAPPING_KEY_INVALID','BANK_ACCESS_REFERENCE_UNREADABLE','BANK_SYNC_PARTIAL','BANK_SYNC_FAILED',
  'timeout','response_read_error']);

export function bankFailureCode(provider, value) {
  return shared.has(value) || (Object.hasOwn(bankFailures,provider) && bankFailures[provider].has(value))
    ? value : 'BANK_SYNC_FAILED';
}

export function bankFailureFields(provider, code, status) {
  if (provider !== 'plaid' && provider !== 'simplefin') return null;
  return {provider,code:bankFailureCode(provider,code),
    ...(Number.isInteger(status) && status>=100 && status<=599 ? {http_status:status} : {})};
}

export function bankFailureEvent(env,tenant,at,provider,code,status) {
  return env.DB.prepare(`INSERT INTO source_events (source_name,event,at,detail)
    VALUES (?,'bank_sync_failure',?,?)`).bind('bank_activity:'+tenant,at,
      JSON.stringify(bankFailureFields(provider,code,status)));
}

/** The number of a provider's answer. Nothing else of the answer is kept. */
export function helpHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** The number, and whether the answer pointed to another address. The Brain never follows it there. */
export function helpHttpFields(value) {
  return helpHttpStatus(value) ? { http_status: value, ...([301, 302, 303, 307, 308].includes(value) ? { http_redirect: true } : {}) } : {};
}
