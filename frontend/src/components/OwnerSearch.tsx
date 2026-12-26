import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type BankAccount, type BankStatus, type FinAccount, type FinDocument, type FinSnapshot, type SourceRow } from "../lib/api";
import { dateLabel as financeDate, documentDetail, entityLabel } from "../lib/finance";
import { dateLabel, sourceLabel } from "../lib/words";
import { wordsForBank } from "../lib/bank-outcome";
import { retrievalUnavailable, searchNotice } from "../lib/retrieval-status.js";
import { isQuestion, matchesSearch, readLedgerAccounts, readRecords, repairLink, sourceGroup, sourceTitle, useOwnerRead, type AccountList } from "../lib/owner-screens";
import { useFinanceScope } from "./FinanceScope";
import { ClaudeLine, ConnectionSource } from "./OwnerConnections";
import type { Connection } from "../lib/api";

type Evidence = { doc_uid: string; title?: string; source: string; source_kind?: string; ts?: string; date_reliable?: boolean; snippet?: string };
export type Selection = { kind: "account"; row: BankAccount } | { kind: "ledger"; row: FinAccount } |
  { kind: "source"; row: SourceRow } | { kind: "record"; row: FinDocument } | { kind: "evidence"; row: Evidence } | { kind: "question"; words: string };

const readCashDates = (signal: AbortSignal) => api<FinSnapshot>("/api/fin/snapshot", { sections: ["cash"] }, signal);
export function BalanceDate({ slug }: { slug?: string | null }) {
  const read = useOwnerRead(readCashDates, Boolean(slug));
  const cash = read.data?.cash;
  const removed = cash?.removed?.find(row => row.account_slug === slug);
  if (removed) return <p>Bank removed. {removed.last_confirmed_as_of && `Last balance on ${financeDate(removed.last_confirmed_as_of)}.`}</p>;
  const asOf = financeDate(cash?.covered?.find(a => a.account_slug === slug)?.as_of);
  const lastConfirmed = financeDate(cash?.missing?.find(a => a.account_slug === slug)?.last_confirmed_as_of);
  if (slug && read.pending) return <p>Checking balance date…</p>;
  return <p>{asOf ? `Balance as of ${asOf}.` : lastConfirmed ? `Last confirmed balance date: ${lastConfirmed}.` : "Balance date unconfirmed."}</p>;
}

export function DetailDialog({ title, close, children, busy = false }: { title: string; close: () => void; children: ReactNode; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="slice-dialog" aria-labelledby="detail-title" onCancel={e => { if (busy) e.preventDefault(); else close(); }}>
    <button className="slice-close" disabled={busy} onClick={close}>Close ×</button><h2 id="detail-title">{title}</h2>{children}
  </dialog>;
}

export function RecordDetail({ selection, close, ask }: { selection: Exclude<Selection, { kind: "account" }>; close: () => void; ask: (words: string) => void }) {
  const { entities } = useFinanceScope();
  const [copied, setCopied] = useState("");
  if (selection.kind === "source") return <DetailDialog title={sourceGroup(selection.row)} close={close}><ConnectionSource source={selection.row} /></DetailDialog>;
  if (selection.kind === "question") return <DetailDialog title="Ask your Brain" close={close}>
    <p>Copy your question into Claude or open it in Ask &amp; Explore.</p>
    <label>Your question<textarea readOnly value={selection.words} onFocus={e => e.target.select()} /></label>
    <div className="slice-actions"><button onClick={() => ask(selection.words)}>Open in Ask &amp; Explore →</button>
      <button onClick={async () => {
        try { await navigator.clipboard.writeText(selection.words); setCopied("Copied for Claude."); }
        catch { setCopied("Select your question above to copy it."); }
      }}>Copy for Claude</button></div><small role="status">{copied}</small>
    <a href="?view=signin#connector">Claude connection settings</a>
  </DetailDialog>;
  if (selection.kind === "ledger") {
    const a = selection.row;
    return <DetailDialog title={a.label} close={close}><p>{[entityLabel(entities, a.entity_slug), a.institution, a.mask].filter(Boolean).join(" · ")}</p>
      <BalanceDate slug={a.account_slug} />
      <p>{a.covered_from || a.covered_to ? `Transaction coverage: ${financeDate(a.covered_from) || "start unconfirmed"} – ${financeDate(a.covered_to) || "end unconfirmed"}.` : "Transaction dates are unconfirmed."}</p>
      {a.coverage_note && <p>{a.coverage_note}</p>}</DetailDialog>;
  }
  if (selection.kind === "evidence") {
    const hit = selection.row;
    return <DetailDialog title={hit.title || "Saved record"} close={close}><p>{[sourceLabel(hit.source, hit.source_kind), dateLabel(hit.ts, hit.date_reliable)].filter(Boolean).join(" · ")}</p>
      <h3>Matching passage</h3><p>{hit.snippet || "This result has no saved excerpt."}</p></DetailDialog>;
  }
  const r = selection.row;
  return <DetailDialog title={r.title} close={close}><p>{[entityLabel(entities, r.entity_slug), r.doc_kind?.replaceAll("_", " "), financeDate(r.period_end || r.filed_at)].filter(Boolean).join(" · ")}</p>
    <p>{documentDetail(r)}</p>{r.received_from && <p>Received from {r.received_from}</p>}{r.restricted && <p>Restriction noted</p>}</DetailDialog>;
}

const settings = [
  ["Brain settings", "settings", "save chat summaries scanned page reading OCR daily load drive folders"],
  ["Businesses & accounts", "businesses", "business entity choose ownership assign unassigned account"],
  ["Sign-in & Claude", "signin", "sign in backup device passkey"],
  ["Connect Claude", "signin#connector", "reconnect copy address connector"],
  ["Your passkeys", "signin#passkeys", "add sign in rename device"],
  ["Sign out", "signin#signout", "sign out everywhere"],
  ["People", "people", "share invite exact documents revoke recipient"],
  ["Help with my Brain", "owner-help", "help support checkup"],
  ["Connections", "connections", "email gmail folder documents calendar bank reconnect status"],
  ["Financial Map", "financial-map", "review financial picture"],
  ["Documents & records", "documents", "saved register search evidence"],
  ["This Year", "year", "goals targets deadlines"],
  ["Add & Review", "review", "decisions upload conflicts"],
  ["Activity & summaries", "history", "history recent activity"],
  ["Tax evidence", "tax", "tax year"],
  ["More", "more", "tools classic"],
];

export function OwnerSearch({ accounts, banks, sources, connections, summary, select }: {
  accounts?: AccountList; banks?: BankStatus; sources?: SourceRow[]; connections?: Connection[]; summary: string; select: (value: Selection) => void;
}) {
  const { entities, status } = useFinanceScope();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const q = query.trim();
  const [started, setStarted] = useState(false);
  const ledger = useOwnerRead(readLedgerAccounts, started);
  const records = useOwnerRead(readRecords, started);
  const [evidence, setEvidence] = useState<{ hits: Evidence[]; notice: string; busy: boolean } | null>(null);
  const request = useRef<AbortController | null>(null);
  const openSingleHit = useRef(false);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      const editing = e.target instanceof HTMLElement && (e.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName));
      if ((e.key === "/" && !editing) || (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault(); input.current?.focus();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => { window.removeEventListener("keydown", shortcut); request.current?.abort(); };
  }, []);

  const searchEvidence = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setEvidence({ busy: true, hits: [], notice: "" });
    try {
      const body = await api<{ results?: Evidence[]; gaps?: Array<{ type?: string }>; status?: string; degraded?: string }>("/api/rag/unified", { q, limit: 25 }, controller.signal);
      if (controller.signal.aborted) return;
      const unavailable = retrievalUnavailable(body) || !Array.isArray(body.results);
      const hits = unavailable ? [] : (body.results || []).filter((hit, i, rows) => hit.doc_uid && rows.findIndex(h => h.doc_uid === hit.doc_uid) === i);
      const notice = searchNotice(body, hits.length > 0) || (unavailable ? "Saved evidence could not be searched." : !hits.length ? "Nothing was found. Try a name, a date or other words." : "");
      setEvidence({ busy: false, hits, notice });
      if (openSingleHit.current && hits.length === 1 && hits[0].title?.trim().toLocaleLowerCase() === q.toLocaleLowerCase()) {
        select({ kind: "evidence", row: hits[0] });
      }
    } catch { if (!controller.signal.aborted) setEvidence({ busy: false, hits: [], notice: "Saved evidence could not be searched." }); }
    finally { if (!controller.signal.aborted) openSingleHit.current = false; }
  }, [q, select]);

  type Result = { id: string; title: string; context: string; href?: string; selected?: Selection };
  const found: Result[] = [];
  if (q.length >= 2) {
    for (const [index, source] of (sources || []).entries()) {
      const context = [sourceGroup(source), source.owner_status?.delayed ? "Behind" : source.owner_status?.label].filter(Boolean).join(" · ");
      if (matchesSearch(q, sourceTitle(source), source.kind, context, repairLink(source) ? "reconnect" : "")) found.push({
        id: "source:" + index, title: sourceTitle(source), context, selected: { kind: "source", row: source },
      });
    }
    for (const bank of banks?.connections || []) {
      const ref = bank.connection_ref || bank.item_ref;
      if (matchesSearch(q, bank.institution_label, "bank", bank.action === "reauthorise" ? "reconnect" : "")) found.push({
        id: "bank-link:" + ref, title: bank.institution_label || "Bank connection", context: "Bank connection",
        href: "?view=connections#bank-" + encodeURIComponent(ref),
      });
    }
    for (const a of accounts?.accounts || []) {
      const context = ["Bank account", a.institution_label, a.assignment?.entity_label].filter(Boolean).join(" · ");
      if (matchesSearch(q, a.masked_identifier, context)) found.push({ id: "bank:" + a.account_ref, title: a.masked_identifier, context, selected: { kind: "account", row: a } });
    }
    for (const a of ledger.data?.accounts || []) {
      const context = ["Financial account", entityLabel(entities, a.entity_slug), a.institution, a.mask].filter(Boolean).join(" · ");
      if (matchesSearch(q, a.label, context)) found.push({ id: "ledger:" + a.account_slug, title: a.label, context, selected: { kind: "ledger", row: a } });
    }
    for (const r of records.data?.documents || []) {
      const context = ["Record", r.received_from, entityLabel(entities, r.entity_slug), r.doc_kind?.replaceAll("_", " "), r.period_end || r.filed_at].filter(Boolean).join(" · ");
      if (matchesSearch(q, r.title, context)) found.push({ id: "record:" + r.fin_doc_uid, title: r.title, context, selected: { kind: "record", row: r } });
    }
    for (const r of evidence?.hits || []) found.push({ id: "hit:" + r.doc_uid, title: r.title || "Saved record", context: [sourceLabel(r.source, r.source_kind), dateLabel(r.ts, r.date_reliable)].filter(Boolean).join(" · "), selected: { kind: "evidence", row: r } });
    for (const [title, view, terms] of settings) if (matchesSearch(q, title, terms)) found.push({ id: view, title, context: "Go to", href: "?view=" + view });
  }
  const ask = { id: "question", title: "Ask your Brain", context: query, selected: { kind: "question" as const, words: query } };
  const choices: Result[] = isQuestion(q) ? [ask, ...found.slice(0, limit)] : [...found.slice(0, limit), ask];
  const items = () => Array.from(results.current?.querySelectorAll<HTMLElement>("[data-result]") || []);
  const loading = ledger.pending || records.pending;
  const needsEvidence = q.length >= 2 && !isQuestion(q) && !loading && !found.length && !evidence;
  useEffect(() => {
    if (!needsEvidence) return;
    const timeout = window.setTimeout(searchEvidence, 400);
    return () => window.clearTimeout(timeout);
  }, [needsEvidence, searchEvidence]);

  function changeQuery(next: string) {
    request.current?.abort();
    openSingleHit.current = false;
    setEvidence(null);
    setLimit(12);
    setQuery(next);
    if (next.trim().length >= 2) setStarted(true);
  }
  const repair = sources?.find(source => repairLink(source));
  const affectedBank = banks?.connections?.find(bank => wordsForBank(bank, banks).needs);
  const checkHref = repair ? repairLink(repair)! : affectedBank ? "?view=connections#bank-" + encodeURIComponent(affectedBank.connection_ref || affectedBank.item_ref) : "?view=connections";
  return <section className="slice-home">
    <h1>What do you want to do?</h1>
    <form role="search" onSubmit={e => {
      e.preventDefault();
      if (q.length < 2) return;
      if (isQuestion(q) || found.length) { items()[0]?.click(); return; }
      openSingleHit.current = true;
      if (!evidence?.busy) void searchEvidence();
    }}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="22" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>
      <input ref={input} type="search" aria-label="Search your Brain or ask a question" placeholder="Search or ask your Brain" maxLength={500} autoComplete="off" value={query}
        onChange={e => changeQuery(e.target.value)}
        onKeyDown={e => { if (e.key === "ArrowDown") { e.preventDefault(); items()[0]?.focus(); } if (e.key === "Escape") changeQuery(""); }} />
      <kbd aria-hidden="true">/</kbd>
    </form>
    {q.length >= 2 ? <div ref={results} className="slice-results" onKeyDown={e => {
      if (e.key === "Escape") { changeQuery(""); input.current?.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); const rows = items(), next = rows.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1);
        (next < 0 ? input.current : rows[Math.min(next, rows.length - 1)])?.focus();
      }
    }}>
      <p className="sr-only" role="status">{found.length} matches</p>
      {!found.length && !isQuestion(q) && <small>{loading || needsEvidence || evidence?.busy ? "Checking accounts and records…" : "No match in the returned accounts, settings or records."}</small>}
      {choices.map(row => {
        const label = <><span>{row.title}<small>{row.context}</small></span><span aria-hidden="true">›</span></>;
        return row.href ? <a className="slice-row" data-result key={row.id} href={row.href}>{label}</a>
          : <button className="slice-row" data-result key={row.id} onClick={() => select(row.selected!)}>{label}</button>;
      })}
      {found.length > limit && <button onClick={() => setLimit(limit + 12)}>Show more matches</button>}
      {!loading && (!accounts || !records.data?.documents || !ledger.data?.accounts || records.data.truncated || ledger.data.truncated?.accounts) && <small>Only available account and record lists were searched.</small>}
      <button disabled={evidence?.busy} onClick={searchEvidence}>{evidence?.busy ? "Searching…" : "Search inside saved records"}</button>
      {evidence?.notice && <p role="status">{evidence.notice}</p>}
    </div> : <>
      {summary.startsWith("Nothing needs you right now.") ? <p className="slice-clear">{summary}</p> : /needs? you\.$|^An update /.test(summary) && <p className="mt-5">{summary}</p>}
      <div className="slice-shortcuts">
        {status === "ready" && !entities.some(e => !e.counterparty) && <a href="?view=setup">Add your first person or business</a>}
        <a href={checkHref}>{repair ? "Reconnect " + sourceTitle(repair) : affectedBank ? "Review " + (affectedBank.institution_label || "bank connection") : summary === "A connection needs your attention." ? "Review a connection" : "Check connections"}</a>
        <a href="?view=owner-help">Help with my Brain</a>
      </div>
      <ClaudeLine connections={connections} />
    </>}
  </section>;
}
