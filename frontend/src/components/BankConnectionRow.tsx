import type { BankAccount, BankConnection, BankStatus } from "../lib/api";
import { bankRevocationPending, bankSyncReceipt, bankTime, wordsForBank, type BankButton, type BankWords } from "../lib/bank-outcome";
import type { OutcomeKey } from "../lib/outcome";
import { Confirm, Row } from "./ui";

export const DISCONNECT_BANK_QUESTION = "Disconnect this bank? New transactions stop. Your saved history stays.";
export const BANK_BUTTON = "inline-flex min-h-11 max-w-full items-center justify-center gap-2 rounded-[10px] border border-line-strong bg-card px-4 py-2 text-center text-[14px] font-semibold leading-snug text-accent hover:bg-accent-soft disabled:opacity-50";
export type BankInventory = { state: "loading" | "ready" | "unavailable"; accounts: BankAccount[] };

const TONE = { good: "bg-good-bg text-good", calm: "bg-accent-soft text-accent", act: "bg-act-bg text-act" };

export function BankBadge({ words }: { words: BankWords }) {
  return <span data-bank-state={words.state} className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-semibold ${TONE[words.tone]}`}>
    <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{words.badge}
  </span>;
}

/** The one button of a bank. A row whose step is plain gets a link with the same words. */
export function BankStep({ button, onCheck, busy = false, className = BANK_BUTTON }: { button: BankButton | null; onCheck?: () => void; busy?: boolean; className?: string }) {
  if (!button) return null;
  if (button.href) return <a className={className} href={button.href}>{button.label}</a>;
  return onCheck ? <button className={className} type="button" disabled={busy} onClick={onCheck}>{button.label}</button> : null;
}

export function CompleteSync({ bank, now, zone }: { bank: BankConnection; now: number; zone?: string }) {
  const stamp = bankSyncReceipt(bank, now);
  return <p className="mt-1 text-[13px] text-ink-soft">{stamp ? <>Last full check <time dateTime={stamp}>{bankTime(stamp, now, zone)}</time>.</> : "No full check yet."}</p>;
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
  if (!inventory.accounts.length) return <p>No accounts are listed for this connection yet.</p>;
  return <ul className="space-y-3">{inventory.accounts.map((account) => {
    const coverage = account.coverage;
    const from = dayLabel(coverage?.covered_from || coverage?.from);
    const to = dayLabel(coverage?.covered_to || coverage?.to);
    const incomplete = account.history?.partial || (coverage?.state || coverage?.status) !== "complete";
    return (
      <li key={account.account_ref}>
        <p><strong className="text-ink">{account.masked_identifier}</strong>{account.assignment?.entity_label ? ` · ${account.assignment.entity_label}` : ""}</p>
        <p>{from && to ? `Saved records ${from} to ${to}.` : to ? `Saved records through ${to}.` : "Saved record dates are unknown."}</p>
        {incomplete && <p>Some older records may be missing.</p>}
      </li>
    );
  })}</ul>;
}

export function BankConnectionRow({ bank, words, outcome, status, inventory, attention, busy, rehearsal, onCheck, onDisconnect, message }: {
  bank: BankConnection;
  words: BankWords;
  outcome: OutcomeKey;
  status: BankStatus;
  inventory: BankInventory;
  attention: boolean;
  busy: boolean;
  rehearsal: boolean;
  onCheck: () => void;
  onDisconnect: (itemRef: string) => void;
  message?: string;
}) {
  const writesAvailable = (status.setup_available ?? status.configured) && !status.writes_paused && !rehearsal;
  const canDisconnect = writesAvailable && !attention && outcome === "CURRENT" && !bankRevocationPending(bank);

  return (
    <li className="border-b border-line px-4 py-4 last:border-b-0 sm:px-5 sm:py-5">
      <div className="grid grid-cols-[2rem_minmax(0,1fr)] items-start gap-3 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto]">
        <span aria-hidden="true" className="grid size-8 place-items-center rounded-[9px] bg-accent-soft text-accent sm:size-10">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 9 9-5 9 5M4 10h16M6 10v8m4-8v8m4-8v8m4-8v8M4 19h16" /></svg>
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="wrap-break-word text-[16px] font-semibold">{bank.institution_label || "Bank connection"}</h3>
            <BankBadge words={words} />
          </div>
          <p className="mt-1 text-pretty text-[14px] leading-relaxed text-ink-soft">{words.line1}</p>
          <p className="text-pretty text-[14px] leading-relaxed text-ink-soft">{words.line2}</p>
          {words.note && <p className="text-[14px] leading-relaxed text-ink-soft">{words.note.text} <BankStep button={words.note.button} className="text-accent underline" /></p>}
          {message && <p role="status" className="mt-2 text-[14px] text-act">{message}</p>}
        </div>
        <div className="col-start-2 empty:hidden sm:col-start-3 sm:self-center">
          <BankStep button={words.button} busy={busy} onCheck={onCheck} />
        </div>
      </div>
      <details className="ml-11 text-[13px] text-ink-soft sm:ml-[3.25rem]">
        <summary className="min-h-11 cursor-pointer content-center font-semibold text-accent">Account details</summary>
        <div className="space-y-3 rounded-[10px] bg-paper px-3.5 py-3.5 leading-relaxed wrap-break-word">
          <BankAccountDetails inventory={inventory} />
          {(words.details.length > 0 || words.help) && <div className="space-y-1">
            {words.details.map(line => <p key={line}>{line}</p>)}
            {words.help && <p><BankStep button={words.help} className="font-semibold text-accent underline" /></p>}
          </div>}
          {canDisconnect && <Confirm label="Disconnect" question={DISCONNECT_BANK_QUESTION} disabled={busy} onConfirm={() => onDisconnect(bank.item_ref)} />}
        </div>
      </details>
    </li>
  );
}

/** The same words on the classic Home and Access pages. `everyday` keeps the actions behind Edit. */
export function EverydayBankConnectionRow({ bank, status, attention, busy, rehearsal, everyday = false, summary = false, onDisconnect }: {
  bank: BankConnection;
  status: BankStatus;
  attention: boolean;
  busy: boolean;
  rehearsal: boolean;
  everyday?: boolean;
  summary?: boolean;
  onDisconnect: (itemRef: string) => void;
}) {
  const words = wordsForBank(bank, status, { canChange: !rehearsal });
  const gone = ["removed", "replaced", "removing", "not_removed"].includes(words.state);
  const button = words.button?.href ? words.button : null;
  const actions = everyday && gone ? null : <>
    {rehearsal && words.needs && !everyday ? <span aria-disabled="true">Bank steps are unavailable in rehearsal</span>
      : <BankStep button={button} className={`${BANK_BUTTON} border-accent bg-accent text-white`} />}
    {!bank.replacement_ref && !bank.health?.needs_reconnect && !attention && !(everyday && rehearsal) &&
      <Confirm label="Disconnect" question={DISCONNECT_BANK_QUESTION} disabled={busy} onConfirm={() => onDisconnect(bank.item_ref)} />}
    {everyday && attention && words.needs && <p className="text-sm text-ink-soft">Disconnect is unavailable while this bank needs attention.</p>}
  </>;

  return (
    <Row>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-[16px] font-medium">
          <span className="min-w-0 break-words">{bank.institution_label || "a bank"}</span>
          <BankBadge words={words} />
        </div>
        <p className="mt-1 break-words text-pretty text-[14px] leading-relaxed text-ink-soft">{words.line1}</p>
        <p className="break-words text-pretty text-[14px] leading-relaxed text-ink-soft">{words.line2}</p>
        {words.note && <p className="break-words text-[14px] leading-relaxed text-ink-soft">{words.note.text}</p>}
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
