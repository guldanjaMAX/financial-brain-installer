import { useEffect, useState } from "react";
import { api, apiGet, type BankAccount, type BankStatus, type Connection, type FinDocumentsResponse, type FinSnapshot, type SystemStatus, type SourceRow } from "./api";
import { bankNeedLine, banksExplained, banksStillChecked, wordsForBank } from "./bank-outcome";

export const NEW_OWNER_VIEWS = ["connections", "settings", "businesses", "signin", "people", "owner-help", "more"] as const;
export type NewOwnerView = typeof NEW_OWNER_VIEWS[number];

export function isClassicView(search: string) {
  return new URLSearchParams(search).get("classic") === "1";
}

export const GOOGLE_MANAGE = "/app?view=access&google=manage";
export const MICROSOFT_MANAGE = "/app?view=access&provider=microsoft";

export function sourceGroup(source: SourceRow) {
  if (["email", "gmail", "imap", "outlook"].includes(source.kind)) return "Email";
  if (["drive", "folder", "files", "file", "filesystem", "upload", "dropbox", "box", "local_folder", "local"].includes(source.kind)) return "Documents";
  if (["calendar", "outlook_calendar"].includes(source.kind)) return "Calendar";
  // The owner projection uses one kind and label for both Microsoft sources.
  if (source.kind === "microsoft") return "Microsoft 365";
  return "Other sources";
}

export function sourceTitle(source: SourceRow) {
  if (source.label === "Files you uploaded" && source.kind === "upload") return "Files and folders";
  if (source.label === "Email" && source.kind === "gmail") return "Gmail";
  if (source.label === "Email" && source.kind === "imap") return "Email (IMAP)";
  if (source.label === "Messages" && source.kind === "imessage") return "iMessage on your Mac";
  if (source.label === "Another source" && ["local", "folder", "local_folder", "filesystem"].includes(source.kind)) return "Local files";
  return source.label;
}

export function repairLink(source: SourceRow) {
  if (source.reconnect_url === GOOGLE_MANAGE || source.reconnect_url === MICROSOFT_MANAGE) return source.reconnect_url;
  return source.repair_action === "reconnect_google" ? GOOGLE_MANAGE : null;
}

export function claudeGrant(connections?: Connection[]) {
  return connections?.find(app => /^claude(?:$|[\s.(–-])/i.test(app.name));
}

export type AccountList = { accounts: BankAccount[]; summary?: { assignment_required?: number }; unavailable?: boolean };
export function unassignedCount(list?: AccountList | null) {
  const count = list?.summary?.assignment_required;
  if (Number.isSafeInteger(count) && count! >= 0) return count!;
  if (!list || !list.accounts.every(a => ["assigned", "assignment_required", "required"].includes(a.assignment?.state || ""))) return null;
  return list.accounts.filter(a => a.assignment?.state !== "assigned").length;
}

export function overview(banks: BankStatus | undefined, system: SystemStatus | undefined, connections: Connection[] | undefined, unassigned: number | null) {
  const sources = system?.sources;
  const items = banks?.connections;
  const rows = items?.map(bank => ({ bank, words: wordsForBank(bank, banks!) })) || [];
  // The shared bank source turns to "needs you" with any failed read. The rows say the same, bank by bank, so it does not count twice.
  const explained = banksExplained(rows.map(({ words }) => words));
  const waiting = sources?.filter(s => (s.owner_status?.tier === "needs_you" && !s.owner_status.delayed) || repairLink(s)) || [];
  const needs = waiting.filter(s => !explained || s.kind !== "bank_activity").length;
  // One bank must not colour the whole page, so Home names it.
  const need = bankNeedLine(rows, needs);
  if (need) return need;
  if (needs || (unassigned ?? 0) > 0) return "A connection needs your attention.";
  if (!banks || !sources || !items || !connections || system?.unavailable?.includes("freshness")) return "Connection status is still unconfirmed.";
  if (unassigned === null) return "Account assignments could not be confirmed.";
  if (banks.writes_paused || system?.drain_mode === "paused-for-upgrade") return "An update of your Brain is not finished yet.";
  if (sources.some(s => s.coverage?.waiting_on_owner_machine)) return "Some connection checks are still open.";
  const open = banksStillChecked(rows.map(({ words }) => words));
  // That count would call the bank "waiting for you". A daily update that did not run comes before it and stays.
  const summary = waiting.length ? system?.source_status_summary?.split("In your Brain, ")[0].trim() || "Nothing needs you right now." : system?.source_status_summary;
  if (system?.source_status_summary && sources.length) return [summary, open].filter(Boolean).join(" ");
  if (sources.some(s => s.owner_status?.tier !== "ok" && s.state !== "manual" && !(explained && s.kind === "bank_activity"))) return "Some connection checks are still open.";
  return ["Nothing needs you right now.", open].filter(Boolean).join(" ");
}

type Read<T> = { data?: T; pending: boolean };
export function useOwnerRead<T>(reader: (signal: AbortSignal) => Promise<T>, enabled: boolean, revision = 0): Read<T> {
  const [read, setRead] = useState<Read<T>>({ pending: true });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setRead({ pending: true });
    reader(controller.signal).then(data => {
      if (!controller.signal.aborted) setRead({ data, pending: false });
    }).catch(() => {
      if (!controller.signal.aborted) setRead({ pending: false });
    });
    return () => controller.abort();
  }, [reader, enabled, revision]);
  return read;
}

export async function readSystem(signal: AbortSignal) {
  const system = await api<SystemStatus>("/api/app/system", {}, signal);
  if (!Array.isArray(system?.sources) || system.unavailable?.includes("freshness") ||
      system.sources.some(s => !s || typeof s.label !== "string")) throw new Error("Unknown source inventory");
  const install = typeof document === "undefined" ? undefined : document.getElementById("root")?.dataset;
  return { ...system, sources: system.sources.filter(source => {
    if (source.refresh_mode !== "cloud") return true;
    if (["gmail", "drive", "calendar"].includes(source.kind)) return install?.googleCloud === "1";
    if (source.kind === "microsoft") return install?.microsoftCloud === "1";
    return true;
  }) };
}
export async function readBanks(signal: AbortSignal) {
  const banks = await apiGet<BankStatus>("/api/bank-feed/status", signal);
  if (typeof banks?.configured !== "boolean" || !Array.isArray(banks.connections) ||
      banks.connections.some(b => !b?.item_ref || !b.status || (b.provider_issues !== undefined && !Array.isArray(b.provider_issues))) ||
      (banks.needs_attention !== undefined && !Array.isArray(banks.needs_attention))) throw new Error("Unknown bank status");
  return banks;
}
export async function readAccounts(signal: AbortSignal) {
  const list = await apiGet<AccountList>("/api/bank-feed/accounts", signal);
  if (list?.unavailable || !Array.isArray(list?.accounts) || list.accounts.some(a => !a?.account_ref || !a.masked_identifier)) throw new Error("Unknown accounts");
  return list;
}
export const readLedgerAccounts = (signal: AbortSignal) => api<FinSnapshot>("/api/fin/snapshot", { sections: ["accounts"] }, signal);
export const readRecords = (signal: AbortSignal) => api<FinDocumentsResponse>("/api/fin/documents", { limit: 1000 }, signal);

export function matchesSearch(query: string, ...fields: (string | null | undefined)[]) {
  const words = fields.join(" ").toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u);
  const terms = query.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return terms.length > 0 && terms.every(term => words.some(word => word.startsWith(term)));
}
export const isQuestion = (value: string) => /\?\s*$|^\s*(how|what|when|why|who|whose|where|which|did|do|does|am|is|are|can|could|should|will|would|have|has|show me|tell me|compare|explain|summari[sz]e)\b/i.test(value);
