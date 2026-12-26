import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, apiGet, type BankAccount, type BankConnection, type BankStatus } from "../lib/api";
import { BANK_CLOUD_LINE, BANK_UPDATE_OPEN, bankCardLine, bankCatchingUp, bankListWords, bankOrder, bankRowOutcome, wordsForBank } from "../lib/bank-outcome";
import { BANK_BUTTON, BankAccountDetails, BankConnectionRow, CompleteSync, type BankInventory } from "./BankConnectionRow";

type BankStatusReadState = "loading" | "ready" | "unavailable";
const NO_INVENTORY: BankInventory = { state: "unavailable", accounts: [] };

class UnknownBankStatus extends Error {}

export function bankStatusFailure(error: unknown): { message: string; code?: string } {
  if (error instanceof UnknownBankStatus) return { message: "Your Brain couldn’t read the bank list. Say “Help with my Brain” in Claude." };
  if (!(error instanceof ApiError)) return { message: "Your Brain couldn’t be reached. Check your internet connection and try again." };
  if (error.status === 403) return { message: "Bank status is available to the owner. Sign in with an owner passkey to see it." };
  if (error.status === 404) return { message: "This page could not find your bank status. Say “Help with my Brain” in Claude." };
  if (error.body.code === "BANK_STATUS_AUTH_UNAVAILABLE") {
    return { message: "Your Brain couldn’t check permission to view banks. If this continues, say “Help with my Brain” in Claude.", code: error.body.code };
  }
  if (error.body.code === "BANK_STATUS_UNAVAILABLE") {
    return { message: "Your Brain couldn’t read the saved bank status. If this continues, say “Help with my Brain” in Claude.", code: error.body.code };
  }
  return { message: "Your Brain returned an error while checking banks. Try again in a moment." };
}

export function BankConnectionsSection({ readState, banks, inventory = NO_INVENTORY, busy, rehearsal = false, onDisconnect, onCheck, failure, disconnectMessage }: {
  readState: BankStatusReadState;
  banks: BankStatus | null;
  inventory?: BankInventory;
  busy: boolean;
  rehearsal?: boolean;
  onDisconnect: (itemRef: string) => void;
  onCheck?: () => void;
  failure?: ReturnType<typeof bankStatusFailure>;
  disconnectMessage?: { itemRef: string; text: string } | null;
}) {
  const now = Date.now();
  const setupAvailable = banks?.setup_available ?? banks?.configured;
  const attention = new Set((banks?.needs_attention || []).map((bank) => bank.item_ref));
  const rows = (banks?.connections || []).map((bank) => {
    const unsure = !setupAvailable || attention.has(bank.item_ref);
    return { bank, outcome: bankRowOutcome(bank, now, unsure), words: wordsForBank(bank, banks!, { now, attention: unsure, canChange: Boolean(setupAvailable) && !rehearsal }) };
  }).sort((a, b) => bankOrder(a.words) - bankOrder(b.words));
  const paused = Boolean(banks?.writes_paused);
  const listLine = setupAvailable && !rehearsal ? bankListWords(rows.map(({ words }) => words), { paused }) : null;
  // Said once here instead of in every row, and only while it is true for every bank.
  const live = rows.filter(({ bank }) => bank.status !== "removed");
  const cloudLine = setupAvailable && !paused && !rehearsal && live.length > 0 && live.every(({ bank, words }) => bank.refresh_owner === "cloud" && !words.needs);
  const forConnection = (bank: BankConnection) => ({ ...inventory, accounts: inventory.accounts.filter((account) => account.connection_ref === (bank.connection_ref ?? bank.item_ref)) });
  const canConnect = readState === "ready" && setupAvailable && !banks?.writes_paused && !rehearsal;
  const countsAsReady = readState === "ready" && banks;

  return (
    <div className="mx-auto max-w-5xl">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="page-title">Banks</h1>
          <p className="page-intro">Connect your banks and see when your records last updated.</p>
        </div>
        {canConnect && <a className="inline-flex min-h-11 items-center gap-2 rounded-[10px] bg-accent px-4 py-2 text-[14px] font-semibold text-white hover:brightness-95" href="/app/connect/bank"><span aria-hidden="true">+</span> Connect a bank</a>}
      </header>
      <div className="mb-5 flex items-start gap-3 rounded-xl border border-[#cbdcf5] bg-[#edf4ff] px-4 py-3.5 text-[14px] leading-relaxed text-[#173c72]">
        <svg aria-hidden="true" className="mt-0.5 shrink-0" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3" /></svg>
        <p><strong>Bank connections are read-only.</strong> Financial Brain never moves money. Enter bank sign-in details only on your provider’s or bank’s screen.</p>
      </div>
      {readState === "loading" && <p role="status" className="rounded-2xl border border-line bg-card p-5 text-ink-soft">Checking your banks…</p>}
      {readState === "unavailable" && (
        <section role="alert" className="rounded-2xl border border-act-line bg-act-bg p-5 text-act">
          <h2 className="text-lg font-semibold">We couldn’t check your banks</h2>
          <p className="mt-1 text-sm leading-relaxed">{failure?.message || "Your Brain couldn’t read the saved bank status."} Your saved records are still available.</p>
          {onCheck && <button className={`${BANK_BUTTON} mt-3`} type="button" onClick={onCheck}>Try again</button>}
          {failure?.code && <details className="mt-2 text-sm"><summary className="min-h-11 cursor-pointer content-center">Details for support</summary><p>{failure.code}</p></details>}
        </section>
      )}
      {readState === "unavailable" && rows.length > 0 && (
        <section className="mt-4 rounded-2xl border border-line bg-card p-5">
          <h2 className="text-lg font-semibold">Last known</h2>
          <ul className="mt-2 divide-y divide-line">{rows.map(({ bank }) => (
            <li key={bank.item_ref} className="py-3">
              <h3 className="font-semibold">{bank.institution_label || "Bank connection"}</h3>
              <CompleteSync bank={bank} now={now} zone={banks?.time_zone} />
              {forConnection(bank).accounts.length > 0 && <details className="text-sm text-ink-soft">
                <summary className="min-h-11 cursor-pointer content-center font-medium">Account details</summary>
                <BankAccountDetails inventory={forConnection(bank)} />
              </details>}
            </li>
          ))}</ul>
        </section>
      )}
      {countsAsReady && !setupAvailable && <section className="mb-4 rounded-2xl border border-line bg-card p-5">
        <h2 className="text-lg font-semibold">Bank connections need setup</h2>
        <p className="mt-1 text-sm text-ink-soft">To set them up, say “Help with my Brain” in Claude.</p>
      </section>}
      {countsAsReady && paused && <p role="status" className="mb-4 rounded-xl border border-line bg-card p-4 text-[14px] leading-relaxed text-ink-soft">{BANK_UPDATE_OPEN}</p>}
      {countsAsReady && rows.length === 0 && setupAvailable && <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="text-lg font-semibold">No banks connected yet</h2>
        <p className="mt-1 text-sm text-ink-soft">Once you connect a bank, you can see its accounts and its last full check here.</p>
      </section>}
      {countsAsReady && rows.length > 0 && <section className="overflow-hidden rounded-2xl border border-line bg-card" aria-labelledby="bank-connections-heading">
        <div className="border-b border-line px-4 py-3.5 sm:px-5">
          <h2 id="bank-connections-heading" className="text-lg font-semibold">Your connections</h2>
          {listLine && <p role="status" className="mt-1 text-[14px] text-ink">{listLine}</p>}
          {cloudLine && <p className="mt-1 text-[14px] text-ink-soft">{BANK_CLOUD_LINE} <a className="text-accent underline" href="/app/connect/bank#update-settings">Update settings</a></p>}
        </div>
        {rehearsal && <p className="border-b border-line p-4 text-sm text-ink-soft">Bank changes are unavailable in this local rehearsal.</p>}
        {inventory.state === "unavailable" && <p role="status" className="border-b border-line px-4 py-2.5 text-sm text-ink-soft sm:px-5">Account details are unavailable.</p>}
        <ul>{rows.map(({ bank, outcome, words }) => (
          <BankConnectionRow key={bank.item_ref} bank={bank} words={words} outcome={outcome} inventory={forConnection(bank)} status={banks}
            attention={attention.has(bank.item_ref)} busy={busy} rehearsal={rehearsal}
            onCheck={onCheck || (() => undefined)} onDisconnect={onDisconnect}
            message={disconnectMessage?.itemRef === bank.item_ref ? disconnectMessage.text : undefined} />
        ))}</ul>
      </section>}
      {disconnectMessage && (readState !== "ready" || !rows.some(({ bank }) => bank.item_ref === disconnectMessage.itemRef)) && (
        <p role="status" className="mt-4 text-sm text-ink-soft">{disconnectMessage.text}</p>
      )}
      <p className="mt-5 text-[14px] text-ink-soft">Need a hand with a connection? <a className="font-semibold text-accent underline-offset-2 hover:underline" href="/app?view=help">Get help</a></p>
    </div>
  );
}

// Give laptop-owned links a wake while the page is open. The Worker owns
// eligibility and retry timing. Only a status read can clear the notice.
export function useBankGapCatchUp(banks: BankStatus | null | undefined, check: () => void) {
  const started = useRef(0);
  const next = useRef(0);
  useEffect(() => {
    if (banks?.provider !== "plaid" || !(banks.setup_available ?? banks.configured) || banks.writes_paused) return;
    const gaps = banks.connections?.filter(bank => bankCatchingUp(bank, bankRowOutcome(bank, Date.now())));
    if (!gaps?.length) return;
    // Wake on arrival and after the two backoffs, with two bounded readbacks
    // for each. Keep the budget across rerenders and manual status reads.
    started.current ||= Date.now();
    const timers = [0, 310, 1230].flatMap(at => [at, at + 5, at + 30]).map((seconds, i) => {
      if (i < next.current) return;
      return window.setTimeout(() => {
        next.current = i + 1;
        if (i % 3) check();
        else for (const bank of gaps) void api("/api/bank-feed/catch-up", { item_ref: bank.item_ref }).catch(() => {});
      }, Math.max(0, started.current + seconds * 1000 - Date.now()));
    });
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [banks, check]);
}

export function Banks({ summary = false, rehearsal = false, onOpen }: { summary?: boolean; rehearsal?: boolean; onOpen?: () => void }) {
  const [readState, setReadState] = useState<BankStatusReadState>("loading");
  const [banks, setBanks] = useState<BankStatus | null>(null);
  const [inventory, setInventory] = useState<BankInventory>(NO_INVENTORY);
  const [failure, setFailure] = useState<ReturnType<typeof bankStatusFailure>>();
  const [busy, setBusy] = useState(false);
  const [disconnectMessage, setDisconnectMessage] = useState<{ itemRef: string; text: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const lastKnownInventory = useRef<BankInventory>(NO_INVENTORY);
  const confirmedDisconnections = useRef<BankConnection[]>([]);
  const disconnecting = useRef(false);
  const mounted = useRef(false);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setReadState("loading");
    let next;
    try {
      next = await apiGet<BankStatus>("/api/bank-feed/status", signal);
      if (typeof next?.configured !== "boolean" || !Array.isArray(next.connections) ||
          next.connections.some((bank) => typeof bank?.item_ref !== "string" || typeof bank.status !== "string" ||
            (bank.provider_issues !== undefined && (!Array.isArray(bank.provider_issues) || bank.provider_issues.some((issue) => typeof issue?.kind !== "string")))) ||
          (next.needs_attention !== undefined && (!Array.isArray(next.needs_attention) || next.needs_attention.some((bank) => typeof bank?.item_ref !== "string")))) {
        throw new UnknownBankStatus();
      }
    } catch (error) {
      if (signal.aborted || (error instanceof ApiError && error.status === 401)) return;
      setFailure(bankStatusFailure(error));
      setInventory(lastKnownInventory.current);
      setReadState("unavailable");
      return;
    }
    if (signal.aborted) return;
    // A confirmed removal can disappear from the active inventory. Keep its
    // receipt visible in this visit without inventing a disconnected state for
    // an unresolved provider response or overriding a newer status read.
    setBanks({ ...next, connections: [
      ...next.connections,
      ...confirmedDisconnections.current.filter((saved) => !next.connections.some((bank) => bank.item_ref === saved.item_ref)),
    ] });
    setReadState("ready");
    if (summary || !next.connections.length) {
      lastKnownInventory.current = NO_INVENTORY;
      setInventory(NO_INVENTORY);
      return;
    }
    const loadingInventory: BankInventory = { state: "loading", accounts: [] };
    setInventory(loadingInventory);
    try {
      const data = await apiGet<{ accounts?: BankAccount[]; unavailable?: boolean }>("/api/bank-feed/accounts", signal);
      if (signal.aborted) return;
      if (data?.unavailable || !Array.isArray(data?.accounts) || data.accounts.some((row) =>
        typeof row?.account_ref !== "string" || typeof row.masked_identifier !== "string" || typeof row.connection_ref !== "string")) {
        setInventory(NO_INVENTORY);
      } else {
        lastKnownInventory.current = { state: "ready", accounts: data.accounts };
        setInventory(lastKnownInventory.current);
      }
    } catch (error) {
      if (!signal.aborted && !(error instanceof ApiError && error.status === 401)) setInventory(NO_INVENTORY);
    }
  }, [summary]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; request.current?.abort(); };
  }, [load]);

  // A maintenance pause also suppresses gap wakes, so it needs its own
  // readback. Keep checking after a lost read until a fresh status clears it.
  useEffect(() => {
    if (summary || rehearsal || busy || !banks?.writes_paused || readState === "loading") return;
    const timer = window.setTimeout(() => void load(), 5000);
    return () => window.clearTimeout(timer);
  }, [banks, readState, failure, summary, rehearsal, busy, load]);

  useBankGapCatchUp(!rehearsal && !busy && readState === "ready" ? banks : null, load);

  async function disconnect(itemRef: string) {
    if (disconnecting.current || readState !== "ready") return;
    disconnecting.current = true;
    setBusy(true);
    setDisconnectMessage(null);
    let message;
    try {
      const result = await api<{ ok?: boolean; revoked_at_provider?: boolean; revocation_state?: string; provider_cancellation_required?: boolean; history_kept?: boolean }>(
        "/api/bank-feed/disconnect", { item_ref: itemRef },
      );
      if (result.ok && result.history_kept !== false && (result.revoked_at_provider || result.revocation_state === "confirmed")) {
        const bank = banks?.connections.find((connection) => connection.item_ref === itemRef);
        if (bank) confirmedDisconnections.current = [
          ...confirmedDisconnections.current.filter((connection) => connection.item_ref !== itemRef),
          { ...bank, status: "removed", action: null },
        ];
      }
      if (!result.ok) message = "Disconnection couldn’t be confirmed. Check the saved status before trying again.";
      else if (result.revoked_at_provider) message = "Bank disconnected. Your saved history stays.";
      else if (result.provider_cancellation_required) message = "Bank disconnected from your Brain. Cancel access in SimpleFIN Bridge to finish. Your saved history stays.";
      else if (result.revocation_state) message = "Waiting for the provider to confirm disconnection.";
      else message = "Bank disconnected from your Brain. Ask your provider to confirm that access ended.";
    } catch {
      message = "Disconnection couldn’t be confirmed. Check the saved status before trying again.";
    }
    disconnecting.current = false;
    if (!mounted.current) return;
    setDisconnectMessage({ itemRef, text: message });
    setBusy(false);
    void load();
  }

  if (summary) {
    const rows = banks?.connections || [];
    const attention = new Set((banks?.needs_attention || []).map((bank) => bank.item_ref));
    const now = Date.now();
    const words = rows.map(bank => ({ bank, words: wordsForBank(bank, banks!, { now, attention: attention.has(bank.item_ref) }) }));
    const text = readState === "loading" ? "Checking your banks…"
      : readState === "unavailable" ? failure?.message
      : !(banks?.setup_available ?? banks?.configured) ? "Bank connections need setup."
      : rows.length === 0 ? "No banks connected yet."
      : bankCardLine(words, Boolean(banks?.writes_paused));
    return <section className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-card p-4">
      <div><h2 className="font-semibold">Banks</h2><p className="mt-1 text-sm text-ink-soft" role="status">{text}</p></div>
      <a className={BANK_BUTTON} href="/app?view=banks" onClick={onOpen ? (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      } : undefined}>Manage banks</a>
    </section>;
  }

  return <BankConnectionsSection readState={readState} banks={banks} inventory={inventory} busy={busy} rehearsal={rehearsal}
    onDisconnect={disconnect} onCheck={() => void load()} failure={failure} disconnectMessage={disconnectMessage} />;
}
