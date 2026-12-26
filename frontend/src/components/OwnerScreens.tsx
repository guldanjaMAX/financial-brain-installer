import { useEffect, useState, type ReactNode } from "react";
import type { View } from "../App";
import { api, ownerError, type BankAccount, type BankStatus, type Me } from "../lib/api";
import { claudeGrant, overview, readAccounts, readBanks, readLedgerAccounts, readSystem, unassignedCount, useOwnerRead } from "../lib/owner-screens";
import { entityLabel } from "../lib/finance";
import { BrainSettings } from "./BrainSettings";
import { BrandLogo } from "./BrandLogo";
import { BankAccountDetails, CompleteSync } from "./BankConnectionRow";
import { DocumentAccess } from "./DocumentAccess";
import { HelpDraft } from "./HelpDraft";
import { FirstEntitySetup, useFinanceScope } from "./FinanceScope";
import { ClaudeLine, OwnerConnections } from "./OwnerConnections";
import { BalanceDate, DetailDialog, OwnerSearch, RecordDetail, type Selection } from "./OwnerSearch";
import { Settings, isLocalRehearsalPage } from "./Settings";
import { useActionRequests } from "./useActionRequests";

export function OwnerTabs({ view, goHome }: { view: View; goHome: () => void }) {
  const primary = view === "home" || view === "connections" ? view : "settings";
  useEffect(() => {
    if (view === "home") return;
    function focusSearch(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName))) return;
      if (e.key !== "/" && !(e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey))) return;
      e.preventDefault();
      goHome();
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".slice-home input")?.focus());
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [view, goHome]);
  return <header className="slice-header"><a href="?view=home" aria-label="Financial Brain home"><BrandLogo /></a>
    <nav aria-label="Primary">{(["home", "connections", "settings"] as const).map(tab =>
      <a key={tab} href={"?view=" + tab} aria-current={primary === tab ? "page" : undefined}>{tab[0].toUpperCase() + tab.slice(1)}</a>)}</nav>
    <a className="slice-classic" href="?classic=1&view=home">Classic view</a>
  </header>;
}

function Destination({ view, title, detail }: { view: string; title: string; detail: string }) {
  return <a className="slice-row" href={"?view=" + view}><span><strong>{title}</strong><small>{detail}</small></span><span aria-hidden="true">›</span></a>;
}



function AccountDialog({ account, banks, close, changed }: { account: BankAccount; banks?: BankStatus; close: () => void; changed: () => void }) {
  const { entities } = useFinanceScope();
  const [choice, setChoice] = useState("");
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const ids = useActionRequests("assign");
  const bank = banks?.connections?.find(b => (b.connection_ref ?? b.item_ref) === account.connection_ref);
  const candidates = entities.filter(e => e.status === "active" && e.relationship === "owned" && !e.counterparty);
  const selected = candidates.find(e => e.entity_slug === choice);
  const canAssign = bank && bank.status !== "removed" && (banks?.setup_available ?? banks?.configured) && !banks?.writes_paused &&
    !isLocalRehearsalPage() && ["required", "assignment_required"].includes(account.assignment?.state || "");
  async function save() {
    if (!selected || !canAssign || busy) return;
    setBusy(true); setMessage("");
    const key = JSON.stringify([account.account_ref, selected.entity_slug]);
    try {
      const result = await api<{ assigned?: boolean; ok?: boolean; account_ref: string; entity_slug?: string; entity_scope?: { entity_slug?: string } }>("/api/bank-feed/accounts/assign", {
        request_id: ids.forAction(key), account_ref: account.account_ref, entity_slug: selected.entity_slug,
      });
      if (!(result.assigned || result.ok) || result.account_ref !== account.account_ref || (result.entity_slug || result.entity_scope?.entity_slug) !== selected.entity_slug) {
        throw new Error("The account assignment could not be confirmed. Check the saved account before trying again.");
      }
      ids.confirmed(key); changed(); close();
    } catch (error) { setMessage(ownerError(error).message); }
    finally { setBusy(false); }
  }
  return <DetailDialog title={account.masked_identifier} close={close} busy={busy}>
    <p>{account.institution_label || bank?.institution_label}</p>
    <BankAccountDetails inventory={{ state: "ready", accounts: [account] }} />
    <BalanceDate slug={account.account_slug} />
    {bank ? <CompleteSync bank={bank} now={Date.now()} zone={banks?.time_zone} /> : <p>The last full check is not confirmed.</p>}
    {canAssign && (review && selected ? <>
      <p>Assign <strong>{account.masked_identifier}</strong> to <strong>{selected.label}</strong>?</p>
      <div className="slice-actions"><button onClick={save} disabled={busy}>{busy ? "Saving…" : "Confirm assignment"}</button>
        <button onClick={() => setReview(false)} disabled={busy}>Go back</button></div>
    </> : <><label>Choose business or owner<select value={choice} onChange={e => setChoice(e.target.value)}>
      <option value="">Select an owner</option>{candidates.map(e => <option key={e.entity_slug} value={e.entity_slug}>{e.label}</option>)}
    </select></label><button disabled={!selected} onClick={() => setReview(true)}>Review assignment</button></>)}
    {message && <p role="alert">{message}</p>}
    {!isLocalRehearsalPage() && bank && <a href="/app/connect/bank#accounts">Manage bank accounts →</a>}
  </DetailDialog>;
}

const moreRows = [
  ["banks", "Banks", "Connect, replace or disconnect a bank."],
  ["access", "Access & preferences", "Devices, connected apps, sharing and installer checks."],
  ["sources", "Sources", "Reading progress, access zones and evidence."],
  ["help", "Help", "Bank, sign-in and records guidance."],
  ["ask", "Ask & Explore", "Questions, cited answers and saved drafts."],
  ["documents", "Documents", "Record register and evidence search."],
  ["year", "This Year", "Dated cash, obligations, deadlines and goals."],
  ["review", "Add & Review", "Record intake, conflicts and owner decisions."],
  ["financial-map", "Financial Map", "Review ownership and account assignments."],
  ["tax", "Tax evidence", "Check evidence for a selected year."],
  ["history", "Activity & summaries", "Financial overview, source status and activity."],
  ["setup", "Set up your financial list", "Choose or add a financial entity."],
];

export function OwnerScreens({ view, me, refresh, ask }: { view: View; me: Me; refresh: () => Promise<void>; ask: (words: string) => void }) {
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [adding, setAdding] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [receipt, setReceipt] = useState("");
  const scope = useFinanceScope();
  const statuses = view === "home" || view === "connections";
  const inventory = statuses || view === "businesses" || view === "settings";
  const system = useOwnerRead(readSystem, statuses, revision);
  const banks = useOwnerRead(readBanks, statuses || view === "businesses", revision);
  const accounts = useOwnerRead(readAccounts, inventory, revision);
  const ledger = useOwnerRead(readLedgerAccounts, view === "businesses", revision);
  const count = unassignedCount(accounts.data);
  const summary = overview(banks.data, system.data, me.connections, count);
  const check = () => setRevision(n => n + 1);

  useEffect(() => {
    const id = typeof location !== "undefined" && location.hash.slice(1);
    if (!id || (!["passkeys", "connector", "signout"].includes(id) && !id.startsWith("bank-"))) return;
    const el = document.getElementById(id);
    if (el instanceof HTMLDetailsElement) el.open = true;
    el?.scrollIntoView();
  }, [view, banks.data]);

  let body: ReactNode;
  switch (view) {
    case "home":
      body = <OwnerSearch accounts={accounts.data} banks={banks.data} sources={system.data?.sources} connections={me.connections} summary={summary} select={setSelection} />;
      break;
    case "connections":
      body = <OwnerConnections banks={banks.data} system={system.data} accounts={accounts.data} connections={me.connections} summary={summary}
        pending={banks.pending || system.pending || accounts.pending} check={() => { check(); void refresh(); }} openAccount={row => setSelection({ kind: "account", row })} />;
      break;
    case "settings":
      body = <section className="slice-page"><h1>Settings.</h1>
        <BrainSettings />
        <Destination view="businesses" title="Businesses & accounts" detail={count === null ? accounts.pending ? "Checking account assignments…" : "Account assignment count unavailable." : `${count} unassigned ${count === 1 ? "account" : "accounts"}`} />
        <Destination view="people" title="People" detail="Share selected records. See who has access." />
        <Destination view="signin" title="Sign-in & Claude" detail="Your passkeys and connection address." />
        <Destination view="owner-help" title="Help with my Brain" detail="Get help with your connections and records." />
        <Destination view="more" title="More" detail="Financial Map, review tools, security and preferences." />
      </section>; break;
    case "businesses":
      body = <section className="slice-page"><h1>Businesses &amp; accounts.</h1>
        <section className="slice-group"><div className="slice-line"><h2>Your financial list</h2>
          {scope.status === "ready" && <button onClick={() => setAdding(!adding)}>{adding ? "Cancel" : "+ Add"}</button>}</div>
          {adding && <FirstEntitySetup heading="Add a business or owner" refresh={scope.refresh} select={() => { setAdding(false); setReceipt("Financial list updated."); }} />}
          {scope.entities.filter(e => !e.counterparty).map(e => <div className="slice-source" key={e.entity_slug}><strong>{e.label}</strong><small>{e.kind}</small></div>)}
          {scope.status !== "ready" ? <small>{scope.status === "loading" ? "Checking your financial list…" : "Your financial list is unavailable."}</small> :
            !scope.entities.some(e => !e.counterparty) && <small>No businesses or owners listed yet.</small>}
        </section>
        <section className="slice-group"><h2>Bank accounts</h2><p>{count === null ? "Assignment count unconfirmed." : `${count} unassigned ${count === 1 ? "account" : "accounts"}.`}</p>
          {accounts.data?.accounts.map(a => <button className="slice-row" key={a.account_ref} onClick={() => setSelection({ kind: "account", row: a })}><span><strong>{a.masked_identifier}</strong><small>{[a.institution_label, a.assignment?.entity_label || (["required", "assignment_required"].includes(a.assignment?.state || "") ? "Choose business" : "Assignment unconfirmed")].filter(Boolean).join(" · ")}</small></span><span aria-hidden="true">›</span></button>)}
          {accounts.data?.accounts.length === 0 && <small>No bank accounts listed.</small>}
          {!accounts.data && <small>{accounts.pending ? "Checking accounts…" : "Bank accounts could not be checked."}</small>}
        </section>
        <section className="slice-group"><h2>Accounts in your financial list</h2>
          {ledger.data?.accounts?.map(a => <button className="slice-row" key={a.account_slug} onClick={() => setSelection({ kind: "ledger", row: a })}><span><strong>{a.label}</strong><small>{[entityLabel(scope.entities, a.entity_slug), a.institution, a.mask].filter(Boolean).join(" · ")}</small></span><span aria-hidden="true">›</span></button>)}
          {!ledger.data?.accounts?.length && <small>{ledger.pending ? "Checking accounts…" : ledger.data?.accounts ? "No financial accounts listed." : "Financial accounts could not be confirmed."}</small>}
        </section><a href="?view=financial-map">Open Financial Map →</a>
      </section>; break;
    case "signin":
      body = <section className="slice-page"><Settings workspace signInOnly intro={<ClaudeLine connections={me.connections} link={false} />}
        devices={me.devices || []} connections={me.connections || []} onChange={refresh} /></section>; break;
    case "people":
      body = <section className="slice-page"><h1>People.</h1><DocumentAccess /></section>; break;
    case "owner-help":
      body = <section className="slice-page"><h1>Help with my Brain.</h1>
        <p>In your connected assistant, say “Help with my Brain.” Describe what you tried and what happened. You can review the message and choose whether to include a checkup before sharing it.</p>
        <HelpDraft />
        <ClaudeLine connections={me.connections} />
        <Destination view="connections" title="Check a connection" detail="See the last read and any repair step." />
        <Destination view="signin" title="Sign-in & Claude" detail="Find your connection address and passkeys." />
        <a href="?view=help">More help →</a></section>; break;
    case "more":
      body = <section className="slice-page"><h1>More.</h1>{moreRows.map(([id, title, detail]) => <Destination key={id} view={id} title={title} detail={detail} />)}
        <a href="?classic=1&view=home">Classic view</a></section>; break;
  }
  return <>
    {!["home", "settings", "connections"].includes(view) && <a className="slice-back" href="?view=settings">← Settings</a>}
    {statuses && !noticeDismissed && me.connections && !claudeGrant(me.connections) && summary !== "A connection needs your attention." && <aside className="slice-notice" aria-label="Claude connection">
      <p>No Claude web connection is listed for this Brain. If you use Claude on your computer, you can skip this.</p><a href="?view=signin#connector">Connect Claude</a><button onClick={() => setNoticeDismissed(true)}>Later</button>
    </aside>}
    {body}{receipt && <p role="status" className="slice-page">{receipt}</p>}
    {selection?.kind === "account" ? <AccountDialog account={selection.row} banks={banks.data} close={() => setSelection(null)} changed={() => { check(); setReceipt("Account assignment saved."); }} /> :
      selection && <RecordDetail selection={selection} close={() => setSelection(null)} ask={ask} />}
  </>;
}
