import type { BankConnection } from "./api";
import type { OutcomeKey } from "./outcome";

// Presentation only. The server's health, exceptions and answer confidence stay authoritative.
// Keep this mirror pinned to bank-feed-health.js with the equality test.
export const BANK_OVERDUE_SECONDS = 172800;
export const BANK_PENDING_OVERDUE_SECONDS = 43200;
export const BANK_CATCHING_UP = "Connected. Your Brain is catching up on transactions and balances.";

export function bankCatchingUp(bank: BankConnection, outcome: OutcomeKey): boolean {
  return outcome === "WORKING" && bank.health?.state === "healthy" && bank.health.tie_out_reason === "tie_out_gap";
}

export function bankSyncReceipt(bank: BankConnection, now: number): string | null {
  const stamp = bank.health?.last_successful_sync_at;
  if (!stamp || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp)) return null;
  const day = stamp.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return null;
  const time = Date.parse(stamp);
  return Number.isFinite(time) && time <= now ? stamp : null;
}

export function bankRevocationPending(bank: BankConnection): boolean {
  return bank.status === "revocation_pending" || bank.revocation?.outcome_unknown === true ||
    Boolean(bank.revocation?.state && !["none", "confirmed"].includes(bank.revocation.state));
}

export function bankRowOutcome(bank: BankConnection, now: number, needsAttention = false): OutcomeKey {
  const health = bank.health;
  const code = health?.last_error_code;
  const due = Date.parse(health?.next_due_at || "");
  const pendingOverdue = ["pending", "retryable"].includes(health?.pending_state || "") &&
    now - due > BANK_PENDING_OVERDUE_SECONDS * 1000;
  const reconciliation = bank.reconciliation?.state;
  const reconciliationFailed = reconciliation === "unavailable" || reconciliation === "refused" ||
    (reconciliation === "retryable" && code !== "BANK_SYNC_PARTIAL");
  if (bank.status !== "connected" || health?.overdue || health?.pending_overdue ||
      health?.needs_sign_in || health?.needs_reconnect || bank.replacement_ref ||
      bank.replacement_state === "history_review" || bankRevocationPending(bank) || pendingOverdue ||
      bank.provider_issues?.some((issue) => issue.kind === "blocking") ||
      reconciliationFailed ||
      (health && !["healthy", "waiting", "error"].includes(health.state)) ||
      (code && code !== "BANK_SYNC_PARTIAL")) return "PROBLEM";

  if ((bank.accounts_needing_owner || 0) > 0) return "NEEDS";
  // A balance check can lag a healthy link. Never count it as current or as a first import.
  if (health?.state === "healthy" && !code && health.tie_out_reason === "tie_out_gap") return "WORKING";
  // Partial promotions can advance last_synced_at. Only a complete receipt
  // can establish freshness, and it expires even if cached health says healthy.
  const success = bankSyncReceipt(bank, now);
  if (health?.state === "healthy" && !needsAttention && !bank.reconciliation?.refresh_pending && !code && success &&
      now - Date.parse(success) <= BANK_OVERDUE_SECONDS * 1000) return "CURRENT";

  const age = now - Date.parse(bank.connected_at || "");
  if (!health?.last_successful_sync_at && Number.isFinite(age) && age >= 0 && age <= BANK_OVERDUE_SECONDS * 1000 &&
      (code === "BANK_SYNC_PARTIAL" || !health || health.state === "waiting")) return "WORKING";
  return "PROBLEM";
}
