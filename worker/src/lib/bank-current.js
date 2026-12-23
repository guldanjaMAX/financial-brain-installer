// Presentation only. Keep this function self-contained: the connect page embeds
// it, and the app and local status command use the same decision directly.
export function bankCurrentCheck(bank, now = Date.now()) {
  const health = bank.health || {};
  const stamp = health.last_successful_sync_at;
  const time = Date.parse(stamp);
  const day = typeof stamp === "string" ? stamp.slice(0, 10) : "";
  const midnight = Date.parse(day + "T00:00:00Z");
  const receipt = day && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp) &&
    Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === day && time <= now ? stamp : null;

  const removal = bank.revocation;
  const revoking = bank.status === "revocation_pending" || removal?.outcome_unknown === true ||
    removal?.outcome_state === "unknown" || Boolean(removal?.state && !["none", "confirmed"].includes(removal.state));
  // A scheduled poll is ordinary. Only explicit unfinished work counts here.
  const issue = revoking ? "Waiting for confirmation that bank access ended."
    : bank.reconciliation?.refresh_pending ? "The latest bank update hasn’t finished."
    : bank.history?.partial || bank.history?.backfill_complete === false ? "Some bank history is still missing."
    : null;
  const pendingLate = ["pending", "retryable"].includes(health.pending_state) &&
    now - Date.parse(health.next_due_at) > 12 * 60 * 60 * 1000;
  const code = health.last_error_code;
  const reconciliation = bank.reconciliation?.state;
  const problem = bank.status !== "connected" || health.overdue || health.pending_overdue || pendingLate ||
    revoking || health.needs_sign_in || health.needs_reconnect || bank.replacement_ref ||
    bank.replacement_state === "history_review" || bank.access_reference_state === "unreadable" ||
    bank.provider_issues?.some(entry => entry.kind === "blocking") ||
    reconciliation === "unavailable" || reconciliation === "refused" ||
    (reconciliation === "retryable" && code !== "BANK_SYNC_PARTIAL") ||
    (bank.health && !["healthy", "waiting", "error"].includes(health.state)) ||
    (code && code !== "BANK_SYNC_PARTIAL");
  const current = !problem && !issue && !code && health.state === "healthy" &&
    !(bank.accounts_needing_owner > 0) && health.tie_out_reason !== "tie_out_gap" &&
    receipt !== null && now - time <= 48 * 60 * 60 * 1000;
  return { current, receipt, revoking, issue, problem: Boolean(problem) };
}
