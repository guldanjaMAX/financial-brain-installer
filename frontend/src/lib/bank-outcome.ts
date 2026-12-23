import type { BankConnection } from "./api";
import type { OutcomeKey } from "./outcome";
import { bankCurrentCheck } from "../../../worker/src/lib/bank-current.js";

// Presentation only. The server's health, exceptions and answer confidence stay authoritative.
// Keep this mirror pinned to bank-feed-health.js with the equality test.
export const BANK_OVERDUE_SECONDS = 172800;
export const BANK_PENDING_OVERDUE_SECONDS = 43200;
export const BANK_CATCHING_UP = "Connected. Your Brain is catching up on transactions and balances.";

export function bankCatchingUp(bank: BankConnection, outcome: OutcomeKey): boolean {
  return outcome === "WORKING" && bank.health?.state === "healthy" && bank.health.tie_out_reason === "tie_out_gap";
}

export function bankSyncReceipt(bank: BankConnection, now: number): string | null {
  return bankCurrentCheck(bank, now).receipt;
}

export function bankRevocationPending(bank: BankConnection): boolean {
  return bankCurrentCheck(bank).revoking;
}

export function bankRowOutcome(bank: BankConnection, now: number, needsAttention = false): OutcomeKey {
  const check = bankCurrentCheck(bank, now);
  const health = bank.health;
  const code = health?.last_error_code;
  if (check.problem) return "PROBLEM";

  if ((bank.accounts_needing_owner || 0) > 0) return "NEEDS";
  // A balance check can lag a healthy link. Never count it as current or as a first import.
  if (health?.state === "healthy" && !code && health.tie_out_reason === "tie_out_gap") return "WORKING";
  // Partial promotions can advance last_synced_at. Only a complete receipt
  // can establish freshness, and it expires even if cached health says healthy.
  if (!needsAttention && check.current) return "CURRENT";

  const age = now - Date.parse(bank.connected_at || "");
  if (!health?.last_successful_sync_at && Number.isFinite(age) && age >= 0 && age <= BANK_OVERDUE_SECONDS * 1000 &&
      (code === "BANK_SYNC_PARTIAL" || !health || health.state === "waiting")) return "WORKING";
  return "PROBLEM";
}
