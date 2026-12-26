import type { BankConnection, BankStatus } from "./api";
import type { OutcomeKey } from "./outcome";
import { bankCurrentCheck } from "../../../worker/src/lib/bank-current.js";
import { BANK_CLOUD_LINE, BANK_UPDATE_OPEN, bankListWords, bankOrder, bankTime, bankWords, banksExplained, banksStillChecked } from "../../../worker/src/lib/bank-words.js";

// Every word an owner reads about a bank comes from bank-words.js, on every page.
// The outcome below only steers the page: order, Disconnect and the wake-up call.
export { BANK_CLOUD_LINE, BANK_UPDATE_OPEN, bankListWords, bankOrder, bankTime, banksExplained, banksStillChecked };
export type BankButton = { kind: string; label: string; href: string | null };
export type BankWords = {
  state: string; badge: string; tone: "good" | "calm" | "act"; line1: string; line2: string; needs: boolean;
  button: BankButton | null; help: BankButton | null; note: { text: string; button: BankButton | null } | null; details: string[];
};
export type BankWordOptions = { now?: number; canChange?: boolean; attention?: boolean };

export function wordsForBank(bank: BankConnection, status: Pick<BankStatus, "provider" | "time_zone" | "writes_paused" | "needs_attention">, options: BankWordOptions = {}): BankWords {
  return bankWords(bank, {
    now: options.now ?? Date.now(), timeZone: status.time_zone, provider: status.provider || "plaid", paused: Boolean(status.writes_paused),
    canChange: options.canChange ?? true,
    attention: options.attention ?? Boolean(status.needs_attention?.some(row => row.item_ref === bank.item_ref)),
  }) as BankWords;
}

// Presentation only. The server's health, exceptions and answer confidence stay authoritative.
// Keep this mirror pinned to bank-feed-health.js with the equality test.
export const BANK_OVERDUE_SECONDS = 172800;
export const BANK_PENDING_OVERDUE_SECONDS = 43200;

/** Home: the banks that need the owner, by name when there is one. `others` are other connections that do. */
export function bankNeedLine(rows: { bank: BankConnection; words: BankWords }[], others = 0): string | null {
  const needs = rows.filter(({ words }) => words.needs);
  if (!needs.length) return null;
  const all = needs.length + others;
  return all === 1 ? `${needs[0].bank.institution_label || "A bank"} needs you.` : `${all} connections need you.`;
}

/** The one line of the Banks card on the classic Home page. */
export function bankCardLine(rows: { bank: BankConnection; words: BankWords }[], paused: boolean): string {
  const open = banksStillChecked(rows.map(({ words }) => words)), fine = rows.filter(({ words }) => words.state === "fine").length;
  return bankNeedLine(rows) || (paused ? "An update of your Brain is not finished yet." : open ? `Nothing needs you right now. ${open}`
    : fine ? `${fine} ${fine === 1 ? "connection is" : "connections are"} up to date.` : "No bank is connected now. Your saved records stay.");
}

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
