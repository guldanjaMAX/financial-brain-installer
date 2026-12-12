import type { BankConnection, BankStatus } from "../lib/api";
import { isPlaidInventoryDiagnostic, type BankInventory } from "../lib/bank-inventory";
import { bankHasInventoryIssue, bankRevocationPending, bankSyncReceipt } from "../lib/bank-outcome";
import type { OutcomeKey } from "../lib/outcome";
import { Chip, Confirm, Row, agoISO } from "./ui";

export const DISCONNECT_BANK_QUESTION = "Disconnect this bank? New transactions stop. Your saved history stays.";
export const BANK_BUTTON = "inline-flex min-h-11 max-w-full items-center justify-center gap-2 rounded-[10px] border border-line-strong bg-card px-4 py-2 text-center text-[14px] font-semibold leading-snug text-accent hover:bg-accent-soft disabled:opacity-50";

function bankAction(bank: BankConnection, provider: BankStatus["provider"]) {
  if (bank.action !== undefined) return bank.action;
  // Older Worker responses omit action eligibility.
  if (bank.status === "removed" || bankRevocationPending(bank)) return null;
  if (bank.replacement_ref || bank.health?.needs_reconnect) return provider === "simplefin" ? null : "replace";
  if (bank.health?.needs_sign_in || ["reauth_required", "permission_revoked"].includes(bank.status)) return "reauthorise";
  return bank.accounts_needing_owner ? "assign" : null;
}

export function CompleteSync({ bank, now, zone }: { bank: BankConnection; now: number; zone?: string }) {
  const stamp = bankSyncReceipt(bank, now);
  if (!stamp) return <p className="mt-1 text-[13px] text-ink-soft">No complete sync recorded yet.</p>;
  const options = {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
    ...(new Date(stamp).getUTCFullYear() !== new Date(now).getUTCFullYear() ? { year: "numeric" } : {}),
  } as const;
  let format;
  try { format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone || "UTC" }); }
  catch { format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }); }
  const label = format.format(new Date(stamp)).replace(", at ", ", ").replace(" at ", ", ");
  return <p className="mt-1 text-[13px] text-ink-soft">Last complete sync · <time dateTime={stamp}>{label}</time></p>;
}

function dayLabel(day: string | null | undefined) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
    ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : null;
}

export function BankAccountDetails({ inventory }: { inventory: BankInventory }) {
  if (inventory.state === "loading") return <p role="status">Checking account details…</p>;
  if (inventory.state === "unavailable") return <p>Account details are unavailable.</p>;
  if (inventory.state === "arriving") return <p>Your accounts are on their way.</p>;
  if (!inventory.accounts.length) return <p>No accounts are listed for this connection yet.</p>;
  return <ul className="space-y-3">{inventory.accounts.map((account) => {
    const coverage = account.coverage;
    const from = dayLabel(coverage?.covered_from || coverage?.from);
    const to = dayLabel(coverage?.covered_to || coverage?.to);
    const incomplete = account.history?.partial || (coverage?.state || coverage?.status) !== "complete";
    return (
      <li key={account.account_ref}>
        <p><strong className="text-ink">{account.masked_identifier}</strong>{account.assignment?.entity_label ? ` · ${account.assignment.entity_label}` : ""}</p>
        <p>{from && to ? `Saved records ${from} – ${to}.` : to ? `Saved records through ${to}.` : "Saved record dates are unknown."}</p>
        {incomplete && <p>History may be incomplete.</p>}
      </li>
    );
  })}</ul>;
}

export function BankConnectionRow({ bank, outcome, status, inventory, attention, busy, rehearsal, now, onCheck, onDisconnect, message }: {
  bank: BankConnection;
  outcome: OutcomeKey;
  status: BankStatus;
  inventory: BankInventory;
  attention: boolean;
  busy: boolean;
  rehearsal: boolean;
  now: number;
  onCheck: () => void;
  onDisconnect: (itemRef: string) => void;
  message?: string;
}) {
  const needsSignin = bank.health?.needs_sign_in || ["reauth_required", "permission_revoked"].includes(bank.status);
  const needsReplacement = bank.health?.needs_reconnect || bank.replacement_ref || bank.replacement_state === "history_review";
  const revoking = bankRevocationPending(bank);
  const ownerCount = bank.accounts_needing_owner || 0;
  const ownerLine = `${ownerCount} ${ownerCount === 1 ? "account needs" : "accounts need"} an owner.`;
  const accountCount = inventory.accounts.length;
  const reviewingReplacement = bank.replacement_state === "history_review" || bank.replacement_state === "active";
  const [label, line] = revoking ? ["Disconnect pending", "Waiting for the provider to confirm disconnection. Your saved history stays."]
    : bank.status === "removed" && bank.replacement_state === "active" ? ["Replaced", "Your saved records are still available. Review the old bank permission in the replacement details."]
    : bank.status === "removed" ? ["Disconnected", "Your saved records are still available."]
    : reviewingReplacement ? ["Review replacement", "Review account coverage and permissions for the replacement connection."]
    : needsReplacement ? ["Bank needs re-link", "Your Brain can’t use this saved link. Your saved records are still available."]
    : needsSignin ? ["Sign-in expired", "Sign in again so this bank can keep sending records."]
    : outcome === "NEEDS" ? ["Owner needed", ownerLine]
    : outcome === "WORKING" ? ["Importing transactions", "Loading your transactions. Answers about money won't include this bank until loading finishes."]
    : outcome === "CURRENT" ? ["Up to date", `Connected${accountCount ? ` · ${accountCount} ${accountCount === 1 ? "account" : "accounts"}` : ""}`]
    : ["Sync behind", "Your Brain is waiting for a complete sync. Your saved records are still available."];
  const writesAvailable = (status.setup_available ?? status.configured) && !status.writes_paused && !rehearsal;
  const action = writesAvailable ? bankAction(bank, status.provider) : null;
  const href = `/app/connect/bank?mode=${action}&item_ref=${encodeURIComponent(bank.item_ref)}`;
  const code = bank.health?.last_error_code;
  const extra = [bank.status_line?.split(/(?:Last successful sync:|No successful sync recorded\.)/)[0].trim(), bank.status_detail?.trim()]
    .filter((text, index, values) => text && !isPlaidInventoryDiagnostic(text) && values.indexOf(text) === index)
    .join(" ");
  const safeCode = code && !isPlaidInventoryDiagnostic(code) && /^[a-zA-Z0-9_]{1,80}$/.test(code) ? code : null;
  const canDisconnect = writesAvailable && !attention && outcome === "CURRENT" && !revoking;

  return (
    <li className="border-b border-line px-4 py-4 last:border-b-0 sm:px-5 sm:py-5">
      <div className="grid grid-cols-[2rem_minmax(0,1fr)] items-start gap-3 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto]">
        <span aria-hidden="true" className="grid size-8 place-items-center rounded-[9px] bg-accent-soft text-accent sm:size-10">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 9 9-5 9 5M4 10h16M6 10v8m4-8v8m4-8v8m4-8v8M4 19h16" /></svg>
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="wrap-break-word text-[16px] font-semibold">{bank.institution_label || "Bank connection"}</h3>
            <span data-bank-state={bankPresentation(bank, outcome).label} className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${outcome === "CURRENT" ? "bg-good-bg text-good" : outcome === "WORKING" ? "bg-accent-soft text-accent" : "bg-act-bg text-act"}`}>
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{label}
            </span>
          </div>
          <p className="mt-1 text-[14px] leading-relaxed text-ink-soft">{line}</p>
          {ownerCount > 0 && line !== ownerLine && <p className="text-[14px] text-ink-soft">{ownerLine}</p>}
          {bank.health?.tie_out_text && <p className="mt-1 text-[13px] text-ink-soft">{bank.health.tie_out_text}</p>}
          <CompleteSync bank={bank} now={now} zone={status.time_zone} />
          {bank.status !== "removed" && bank.health?.cloud_sync_line && <p className="mt-1 text-[13px] text-ink-soft">{bank.health.cloud_sync_line}</p>}
          {bank.status !== "removed" && bank.refresh_status_line && <p className="mt-1 text-[13px] text-ink-soft">{bank.refresh_status_line} <a className="text-accent underline" href="/app/connect/bank">Refresh settings</a></p>}
          {message && <p role="status" className="mt-2 text-[14px] text-act">{message}</p>}
        </div>
        <div className="col-start-2 empty:hidden sm:col-start-3 sm:self-center">
          {action === "replace" ? <a className={BANK_BUTTON} href={href + (bank.replacement_ref ? `&operation_ref=${encodeURIComponent(bank.replacement_ref)}` : "")}>{reviewingReplacement ? "Review replacement" : bank.replacement_ref ? "Continue re-link" : "Re-link bank"}</a>
            : action === "reauthorise" ? <a className={BANK_BUTTON} href={href}>Sign in again</a>
            : action === "assign" ? <a className={BANK_BUTTON} href="/app/connect/bank#accounts">Choose owners</a>
            : (needsReplacement || needsSignin) && bank.status !== "removed" && !rehearsal && writesAvailable ? <a className={BANK_BUTTON} href="/app?view=help">Get help</a>
            : (revoking || (!needsSignin && !needsReplacement && outcome !== "CURRENT" && bank.status !== "removed")) ? <button className={BANK_BUTTON} type="button" disabled={busy} onClick={onCheck}>Check status</button>
            : null}
        </div>
      </div>
      <details className="ml-11 text-[13px] text-ink-soft sm:ml-[3.25rem]">
        <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent">Account details</summary>
        <div className="space-y-3 rounded-[10px] bg-paper px-3.5 py-3.5 leading-relaxed wrap-break-word">
          <BankAccountDetails inventory={inventory} />
          {canDisconnect && <Confirm label="Disconnect" question={DISCONNECT_BANK_QUESTION} disabled={busy} onConfirm={() => onDisconnect(bank.item_ref)} />}
          {(safeCode || extra) && outcome === "PROBLEM" && <details>
            <summary className="min-h-11 cursor-pointer content-center">Connection details</summary>
            {safeCode && <p>Code {safeCode}</p>}
            {extra && <p>{extra}</p>}
          </details>}
        </div>
      </details>
    </li>
  );
}

// The health service still owns every state and word. Format its joined text
// only here, so a raw timestamp or repeated sentence cannot crowd the row.
function localDates(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, (iso) => {
    const stamp = new Date(iso);
    return Number.isFinite(stamp.getTime())
      ? stamp.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
      : "an unknown time";
  });
}

export function bankPresentation(bank: BankConnection, outcome: OutcomeKey) {
  const health = bank.health;
  if (["pending", "retryable"].includes(bank.revocation?.state || "")) return { label: "Disconnect pending", line: "New reads are stopped. Your saved history stays.", urgent: true };
  if (bank.status === "removed") return { label: "Disconnected", line: "New transactions stop. Your saved history stays.", urgent: false };
  if (health?.needs_sign_in || ["reauth_required", "permission_revoked"].includes(bank.status))
    return { label: "Needs sign-in again", line: "Your bank needs a new sign-in to keep records updating.", urgent: true };
  if (outcome === "WORKING" && bankHasInventoryIssue(bank))
    return { label: "Syncing", line: "The first complete check is still pending. You can keep using saved records.", urgent: false };
  if (bank.status !== "connected" || health?.needs_reconnect || bank.replacement_ref || bank.replacement_state === "history_review" ||
      (health?.last_error_code && health.last_error_code !== "BANK_SYNC_PARTIAL"))
    return { label: "Failed", line: "This bank is not connecting right now. Saved records are still available.", urgent: true };
  if (health?.overdue || health?.pending_overdue)
    return { label: "Stale", line: "Some bank records are older. Newer records are not yet confirmed.", urgent: true };
  if (outcome === "NEEDS") return { label: "Choose account owners", line: "Some accounts still need an owner before they can update.", urgent: true };
  const lastCheck = health?.last_successful_sync_at;
  if (outcome === "CURRENT" && lastCheck && Number.isFinite(Date.parse(lastCheck)))
    return { label: "Connected", line: "The last check finished.", urgent: false };
  if (outcome === "WORKING" || (outcome === "CURRENT" && !lastCheck))
    return { label: "Syncing", line: "The first complete check is still pending. You can keep using saved records.", urgent: false };
  return { label: "Failed", line: "This bank is not connecting right now. Saved records are still available.", urgent: true };
}

export function EverydayBankConnectionRow({ bank, outcome, attention, busy, rehearsal, everyday = false, summary = false, onDisconnect }: {
  bank: BankConnection;
  outcome: OutcomeKey;
  attention: boolean;
  busy: boolean;
  rehearsal: boolean;
  everyday?: boolean;
  summary?: boolean;
  onDisconnect: (itemRef: string) => void;
}) {
  const needsSignin = bank.health?.needs_sign_in || ['reauth_required', 'permission_revoked'].includes(bank.status);
  const needsReplacement = bank.health?.needs_reconnect || bank.replacement_ref;
  const ownerCount = bank.accounts_needing_owner || 0;
  const ownerLine = `${ownerCount} ${ownerCount === 1 ? "account needs" : "accounts need"} an owner.`;
  const source = localDates([bank.status_line, bank.status_detail].find((line) => line && !isPlaidInventoryDiagnostic(line)) || "This connection stopped working.");
  const first = source.match(/^.*?[.!?](?:\s|$)/)?.[0].trim() || source;
  const line = outcome === "WORKING"
    ? "Loading your transactions. Answers about money won't include this bank until loading finishes."
    : outcome === "NEEDS"
    ? ownerLine
    : outcome === "CURRENT"
    ? (bank.last_synced_at ? `Last checked ${agoISO(bank.last_synced_at)}` : "Bank connection is up to date.")
    : needsSignin ? "Your bank needs you to sign in again." : first;
  const detail = isPlaidInventoryDiagnostic(bank.status_detail) ? "" : localDates(bank.status_detail || "");
  // Keep a provider explanation even when the sign-in sentence takes priority.
  // A legacy status_detail may already be part of the joined status_line.
  const extra = outcome === "PROBLEM" ? [
    source.startsWith(line) ? source.slice(line.length).trim() : source,
    detail && detail !== line && !source.includes(detail) ? detail : "",
  ].filter(Boolean).join(" ") : "";
  const code = bank.health?.last_error_code || (needsSignin ? "ITEM_LOGIN_REQUIRED" : needsReplacement ? "BANK_ACCESS_REFERENCE_UNREADABLE" : "BANK_SYNC_FAILED");
  const problemMeaning = "Answers about money are missing anything that has happened here since the last complete bank sync.";

  const status = bankPresentation(bank, outcome);
  const checked = bank.health?.last_successful_sync_at;

  const actions = everyday && ["Disconnected", "Disconnect pending"].includes(status.label) ? null : <>
    {needsReplacement && !rehearsal ? (
      <a className={`${BANK_BUTTON} border-accent bg-accent text-white`} href={`/app/connect/bank?mode=replace&item_ref=${encodeURIComponent(bank.item_ref)}${bank.replacement_ref ? "&operation_ref=" + encodeURIComponent(bank.replacement_ref) : ""}`}>
        {bank.replacement_ref ? "Continue recovery" : "Replace unreadable connection"}
      </a>
    ) : bank.status !== "removed" && needsSignin ? (
      rehearsal ? (!everyday && <span aria-disabled="true">Repair unavailable in rehearsal</span>) : (
        <a className={`${BANK_BUTTON} border-accent bg-accent text-white`} href={`/app/connect/bank?mode=reauthorise&item_ref=${encodeURIComponent(bank.item_ref)}`}>
          {everyday ? "Sign in again" : "Repair connection"}
        </a>
      )
    ) : ownerCount > 0 && !rehearsal && !everyday ? (
      <a className={`${BANK_BUTTON} border-accent bg-accent text-white`} href="/app/connect/bank#accounts">Choose owners</a>
    ) : null}
    {!bank.replacement_ref && !bank.health?.needs_reconnect && !attention && !(everyday && rehearsal) &&
      <Confirm label="Disconnect" question={DISCONNECT_BANK_QUESTION} disabled={busy} onConfirm={() => onDisconnect(bank.item_ref)} />}
    {everyday && attention && bank.status !== "removed" && <p className="text-sm text-ink-soft">Disconnect is unavailable while this bank needs attention.</p>}
  </>;

  return (
    <Row>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-[16px] font-medium">
          <span className="min-w-0 break-words">{bank.institution_label || "a bank"}</span>
          {everyday ? <span data-bank-state={status.label} className={`rounded-full border px-2 py-0.5 text-sm ${status.urgent ? "border-act-line bg-act-bg text-act" : "border-line bg-accent-soft text-accent"}`}>{status.label}</span> : <Chip state={outcome} />}
        </div>
        <p className="mt-1 break-words text-[14px] leading-relaxed text-ink-soft">{everyday ? status.line : line}</p>
        {everyday && checked && Number.isFinite(Date.parse(checked)) && <p className="text-sm text-ink-soft">Last complete check {localDates(checked)}</p>}
        {bank.status !== "removed" && bank.health?.cloud_sync_line && <p className="mt-1 text-[13px] text-ink-soft">{bank.health.cloud_sync_line}</p>}
        {!summary && bank.status !== "removed" && bank.refresh_status_line && <p className="mt-1 text-[13px] text-ink-soft">{bank.refresh_status_line} <a className="text-accent underline" href="/app/connect/bank">Refresh settings</a></p>}
        {everyday && bank.history?.partial && <p className="text-sm text-ink-soft">Older records are still being checked.</p>}
        {/* A failure can take chip priority without resolving the owner's other task. */}
        {ownerCount > 0 && outcome !== "NEEDS" && (
          <p className="mt-1 break-words text-[14px] leading-relaxed text-ink-soft">{ownerLine}</p>
        )}
        {!everyday && outcome === "PROBLEM" && (
          <details className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">
            <summary className="min-h-11 cursor-pointer content-center break-words">{!isPlaidInventoryDiagnostic(code) && `Code ${code} · `}What this means</summary>
            <p className="max-w-[42rem] pb-2">{problemMeaning}</p>
          </details>
        )}
        {!everyday && extra && (
          <details className="text-[12.5px] leading-relaxed text-ink-soft">
            <summary className="min-h-11 cursor-pointer content-center">Details</summary>
            <p className="max-w-[42rem] break-words pb-2">{extra}</p>
          </details>
        )}
        {!everyday && rehearsal && ownerCount > 0 && (
          <p className="mt-1 text-[14px] text-ink-soft">Choose owners on your Brain's Connect a bank page.</p>
        )}
      </div>
      {!summary && !(everyday && !actions) && (everyday ? <details className="w-full sm:w-auto">
        <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent">Edit</summary>
        <div className="grid gap-2">{bank.status !== "removed" && !rehearsal && (
          <a className="text-accent underline" href="/app/connect/bank#accounts">Choose accounts and owners</a>
        )}{actions}</div>
      </details> : <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">{actions}</div>)}
    </Row>
  );
}
