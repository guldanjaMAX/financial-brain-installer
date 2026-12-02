import { useEffect, useMemo, useState } from "react";
import { api, type FinEntity, type FinSnapshot, type SourceCoverageDetail, type SystemStatus } from "../lib/api";
import { derivePhase, phraseFor, type BrainPhase } from "../lib/phase";
import {
  accountCoverage, dateLabel, documentOutcome, entityLabel, moneyLabel,
  financialRecordsEmpty, nextDatedDeadline, partyLabel, roundedFigureNote, waitingDetail, waitingMove,
} from "../lib/finance";
import { sourceOutcome } from "../lib/outcome";
import {
  COVERAGE_DIMENSIONS, accessZonePresentation, coverageCaveat, coverageFacts, coveragePresentation,
} from "../lib/source-coverage";
import { meaningSearchLine } from "../lib/retrieval-status.js";
import {
  Attention, Badge, Chip, Critical, NextStep, Note, Row, Section, TruthNote,
} from "./ui";
import { FinanceScopeBar, useFinanceScope, type EntityScopeState } from "./FinanceScope";
import { Banks } from "./Settings";
import { OwnerActivity } from "./OwnerActivity";

const homeAvailability: Record<BrainPhase, string> = {
  unreachable: "We could not check your Brain's availability.",
  paused: "You can ask questions while your Brain finishes updating.",
  unknown: "We could not check whether your Brain can take new files.",
  empty: "Your Brain is waiting for its first records.",
  coverage_unknown: "Your Brain has saved records. We could not check every source.",
  preparing: "Your first records are still being prepared.",
  indexing: "You can ask questions while more records become searchable.",
  problems: "Some records need your attention.",
  backfilling: "You can ask questions while older records are still loading.",
  ready: "Your Brain is available.",
};

const FIN_SECTIONS = [
  "accounts", "documents", "deadlines", "exceptions", "reconciliations", "obligations", "cash",
];
const FIN_LABELS: Record<string, string> = {
  accounts: "account coverage",
  documents: "financial documents",
  deadlines: "deadlines",
  exceptions: "items needing a decision",
  reconciliations: "record comparisons",
  obligations: "obligations",
  cash: "cash balances",
};

/** The owner's starting point.
 *
 * This page combines the system's real health with the financial ledger's real
 * gaps. It never promotes installer commands into owner actions, and it does
 * not claim a ranked action list because the ledger has no common consequence
 * score, snooze state, or owner model across every collection. */
export type HomeDestination = "year" | "review" | "setup" | "ask" | "banks" | "sources";

export function needsFirstFinancialEntity(entityScopeState: EntityScopeState, entities: FinEntity[]): boolean {
  return entityScopeState === "required" && !entities.some((entity) => !entity.counterparty);
}

export function Home({ onNavigate, everyday = false }: { onNavigate?: (destination: HomeDestination) => void; everyday?: boolean } = {}) {
  const { scope, entities, activeLabel, entityScopeState, scopeChoiceMade } = useFinanceScope();
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [systemLoaded, setSystemLoaded] = useState(false);
  const [finance, setFinance] = useState<FinSnapshot | null>(null);
  const [financeLoaded, setFinanceLoaded] = useState(false);
  const [financeError, setFinanceError] = useState(false);
  const [financeBusy, setFinanceBusy] = useState(false);

  useEffect(() => {
    let current = true;
    api<SystemStatus>("/api/app/system")
      .then((next) => { if (current) setStatus(next); })
      .catch(() => { if (current) setStatus(null); })
      .finally(() => { if (current) setSystemLoaded(true); });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (everyday && !scopeChoiceMade && ["checking", "required"].includes(entityScopeState)) return;
    let current = true;
    setFinanceBusy(true);
    setFinanceLoaded(false);
    setFinance(null);
    setFinanceError(false);
    api<FinSnapshot>("/api/fin/snapshot", {
      sections: FIN_SECTIONS,
      ...(scope ? { entity_slug: scope } : {}),
    }).then((next) => {
      if (!current) return;
      setFinance(next);
      setFinanceLoaded(true);
    }).catch(() => {
      if (!current) return;
      setFinance(null);
      setFinanceError(true);
      setFinanceLoaded(true);
    }).finally(() => {
      if (current) setFinanceBusy(false);
    });
    return () => { current = false; };
  }, [scope, everyday, entityScopeState, scopeChoiceMade]);

  const phase = derivePhase(status);
  const unavailable = finance?.sections_unavailable || [];
  const financeIsEmpty = Boolean(finance?.ledger_installed && financialRecordsEmpty(finance, FIN_SECTIONS));
  const needsFirstEntity = needsFirstFinancialEntity(entityScopeState, entities);

  return (
    <div aria-busy={!systemLoaded || financeBusy} className={everyday ? "mx-auto max-w-[42.5rem]" : undefined}>
      {!everyday && !needsFirstEntity && <FinanceScopeBar />}
      <header className="max-w-3xl">
        <p className="eyebrow">{everyday ? "Your Brain" : "Owner view"}</p>
        <h1 className="page-title">{everyday ? "A little clarity. A lot less work." : "What deserves your attention"}</h1>
        <p className="page-intro">
          {everyday ? "Your banks, paperwork and answers, together in one place." : needsFirstEntity
            ? "Start by listing one part of your finances."
            : <>Current records, visible gaps, and the evidence behind each answer for {activeLabel}.</>}
        </p>
      </header>

      {!everyday && needsFirstEntity && (
        <FirstFinancialEntityPrompt onStart={onNavigate ? () => onNavigate("setup") : undefined} />
      )}

      <div className="mt-6 max-w-3xl">
        {everyday ? <p role="status" className="text-ink-soft">{systemLoaded ? homeAvailability[phase] : "Checking what is available..."}</p> : systemLoaded ? (
          <PhaseNotice phase={phase} status={status} />
        ) : (
          <TruthNote>Reading the current brain and source status.</TruthNote>
        )}
      </div>

      {financeError && (
        <div className="mt-5 max-w-3xl">
          <Attention>Your financial records could not be reached. Nothing below is being presented as empty or settled.</Attention>
        </div>
      )}
      {finance && !finance.ledger_installed && (
        <div className="mt-5 max-w-3xl">
          <TruthNote>
            {everyday ? "Your Brain can search saved documents. No financial records have been added yet." : "No financial records have been loaded into a ledger yet. The brain can still search documents, but it cannot show an owner-ready financial position from them."}
          </TruthNote>
        </div>
      )}
      {finance?.ledger_installed && unavailable.length > 0 && (
        <div className="mt-5 max-w-3xl">
          <Attention>
            This read could not reach {joinList(unavailable.map((name) => FIN_LABELS[name] || "one section"))}. Those parts are omitted, not shown as zero.
          </Attention>
        </div>
      )}

      {financeIsEmpty && !needsFirstEntity && (
        <div className="mt-5 max-w-3xl">
          <TruthNote>
            No financial record is loaded for {activeLabel}. This is an empty ledger, not a finding that nothing is due, owed, missing, or in conflict.
          </TruthNote>
        </div>
      )}

      {!everyday && !needsFirstEntity && (
        <div className="mt-7 max-w-3xl">
          <OwnerActivity />
        </div>
      )}

      {finance?.ledger_installed && !financeIsEmpty && (
        <div className="mt-7 grid gap-7 lg:grid-cols-[minmax(0,1.35fr)_minmax(19rem,0.85fr)] lg:items-start">
          <div>
            <AttentionList snapshot={finance} entities={entities} scopeName={activeLabel} onNavigate={onNavigate} />
            {!everyday && <EntityStanding snapshot={finance} entities={entities} scope={scope} />}
          </div>
          <div>
            {!everyday && <Glance snapshot={finance} scopeName={activeLabel} />}
            <Blindspots snapshot={finance} status={status} scopeName={activeLabel} />
          </div>
        </div>
      )}

      {everyday && (
        <div className="mt-7 space-y-6">
          {systemLoaded && <>
            {(!status?.problems || status.problems.length > 0) && <SystemProblems status={status} />}
            <SourceAlerts status={status} onReview={() => onNavigate?.("sources")} />
          </>}
          <Banks summary onReview={() => onNavigate?.("banks")} actionAfterStatus={
            <section className="my-6 rounded-2xl border border-accent/20 bg-accent-soft p-5 sm:p-7">
              <h2 className="text-xl font-semibold">Ask your Brain</h2>
              <p className="mt-2 max-w-xl">Ask your connected assistant about money or paperwork. Try "What did I spend this week?" or "Which records are missing?"</p>
              <button className="mt-3 rounded-xl bg-accent px-4 text-white" onClick={() => onNavigate?.("ask")}>Ask a question</button>
            </section>
          } />
          {systemLoaded && <SourceCoverage status={status} />}
          {needsFirstEntity && <FirstFinancialEntityPrompt onStart={() => onNavigate?.("setup")} />}
        </div>
      )}

      {!everyday && systemLoaded && (
        <div className="mt-9 grid gap-7 lg:grid-cols-2 lg:items-start [&>section]:mt-0">
          <SystemProblems status={status} />
          <SourceCoverage status={status} />
        </div>
      )}

      {!financeLoaded && financeBusy && <p className="sr-only">Reading current financial records.</p>}
    </div>
  );
}

export function FirstFinancialEntityPrompt({ onStart }: { onStart?: () => void }) {
  return (
    <div className="mt-6 max-w-3xl rounded-2xl border border-line bg-card px-4 py-4 text-ink sm:px-5">
      <p className="mb-1 text-[12.5px] font-semibold text-accent">STEP 1 of 2</p>
      <p className="text-[15px] font-semibold">Start with one part of your finances</p>
      <p className="mt-1.5 text-[13.5px] leading-relaxed">
        Add one person, household, business, trust, property, or investment. You’ll review the name and type before adding it, then decide which records belong to it.
      </p>
      {onStart && (
        <button
          type="button"
          onClick={onStart}
          className="mt-3 min-h-11 rounded-xl bg-accent px-4 py-2.5 text-[15px] font-semibold text-white hover:opacity-90"
        >
          Add your first person or business
        </button>
      )}
    </div>
  );
}

type AttentionItem = {
  id: string;
  title: string;
  detail: string;
  state: "NEEDS" | "PROBLEM" | "WORKING";
  move?: "yours" | "waiting";
  waitingOn?: string | null;
  consequence?: string | null;
  issueLabel?: string;
  destination: HomeDestination;
};

export function AttentionList({ snapshot, entities, scopeName, onNavigate }: {
  snapshot: FinSnapshot;
  entities: Parameters<typeof entityLabel>[0];
  scopeName: string;
  onNavigate?: (destination: HomeDestination) => void;
}) {
  const items = useMemo<AttentionItem[]>(() => {
    const rows: AttentionItem[] = [];
    snapshot.deadlines?.forEach((deadline) => {
      const recordedMove = waitingMove(deadline.waiting_on);
      const move = recordedMove || (!deadline.waiting_on
        ? /^(owner|you)$/i.test(deadline.owner_party) ? "yours" : "waiting"
        : undefined);
      rows.push({
        id: `deadline:${deadline.deadline_uid}`,
        title: deadline.item,
        detail: `${entityLabel(entities, deadline.entity_slug)} · ${deadline.due_date ? dateLabel(deadline.due_date) : "No date recorded"} · Whose it is: ${partyLabel(deadline.owner_party)}`,
        state: deadline.urgency === "asap"
          ? "PROBLEM"
          : move === "waiting" || !move || deadline.basis_state === "proposed" ? "WORKING" : "NEEDS",
        move,
        waitingOn: waitingDetail(deadline.waiting_on),
        consequence: deadline.consequence,
        destination: "year",
      });
    });
    snapshot.exceptions?.forEach((item) => {
      const move = item.waiting_on ? waitingMove(item.waiting_on) : "yours";
      rows.push({
        id: `exception:${item.exception_uid}`,
        title: item.issue,
        detail: `${entityLabel(entities, item.entity_slug)}${item.amount_minor !== null ? ` · ${moneyLabel(item.amount_minor, item.currency) || "amount recorded"}` : ""}`,
        state: move === "yours" ? "NEEDS" : "WORKING",
        move,
        waitingOn: waitingDetail(item.waiting_on),
        destination: "review",
      });
    });
    snapshot.documents?.filter((document) => documentOutcome(document) === "PROBLEM").forEach((document) => {
      rows.push({
        id: `document:${document.fin_doc_uid}`,
        title: document.title,
        detail: `${entityLabel(entities, document.entity_slug)} · This copy could not be read${document.unreadable_reason ? `: ${document.unreadable_reason}` : ""}.`,
        state: "PROBLEM",
        move: "yours",
        issueLabel: "Unreadable copy",
        destination: "review",
      });
    });
    snapshot.reconciliations?.filter((item) => item.state === "mismatched").forEach((item) => {
      rows.push({
        id: `conflict:${item.reconciliation_uid}`,
        title: `${humanize(item.measure)} has conflicting figures`,
        detail: `${entityLabel(entities, item.entity_slug)} · ${item.claims.length} dated claims are being kept separately.`,
        state: item.ruled_claim_uid ? "WORKING" : "NEEDS",
        move: item.ruled_claim_uid ? undefined : "yours",
        destination: "review",
      });
    });
    return rows;
  }, [entities, snapshot]);

  const completeRead = ["deadlines", "exceptions", "documents", "reconciliations"]
    .every((key) => key in snapshot);
  const shown = items.slice(0, 7);

  return (
    <Section
      title="What needs attention"
      blurb="Grouped from the records, not scored against one another. A common consequence ranking does not exist yet."
    >
      {!completeRead && <Note>Part of the attention read was unavailable. The rows below may be incomplete.</Note>}
      {items.length === 0 && completeRead ? (
        <Note>
          No deadline, exception, unreadable document, or record conflict was found for {scopeName} in the sections that were read. That is not a claim that every possible issue has been checked.
        </Note>
      ) : shown.map((item) => (
        <Row key={item.id}>
          <span className="min-w-[min(100%,15rem)] flex-1">
            <span className="text-[14.5px] font-medium">{item.title}</span>
            <span className="block text-[13px] text-ink-soft mt-0.5">{item.detail}</span>
            {item.consequence && <NextStep>{item.consequence}</NextStep>}
            {item.waitingOn ? (
              <NextStep owner={item.move}>{item.waitingOn}</NextStep>
            ) : item.move ? (
              <NextStep owner={item.move}>{item.move === "yours" ? "This is waiting for you." : "A person or custodian outside the brain has the next move."}</NextStep>
            ) : null}
          </span>
          <span className="flex items-center gap-2 flex-wrap sm:shrink-0">
            {item.issueLabel && <Badge tone="warn">{item.issueLabel}</Badge>}
            <Chip state={item.state} />
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate(item.destination)}
                className="min-h-11 rounded-lg border border-line-strong bg-paper px-2.5 py-1.5 text-[15px] font-semibold text-ink hover:border-accent"
              >
                {item.destination === "year" ? "Open This Year" : "Open Add & Review"}
              </button>
            )}
          </span>
        </Row>
      ))}
      {items.length > shown.length && (
        <Note>{items.length - shown.length} more items are recorded in This Year and Add &amp; Review.</Note>
      )}
    </Section>
  );
}

export function Glance({ snapshot, scopeName }: { snapshot: FinSnapshot; scopeName: string }) {
  const coverage = snapshot.accounts ? accountCoverage(snapshot.accounts) : null;
  const next = snapshot.deadlines ? nextDatedDeadline(snapshot.deadlines) : null;
  const documents = snapshot.documents;
  const readable = documents?.filter((document) => document.readable && document.in_corpus).length;
  const needsCopy = documents?.filter((document) => !document.readable || document.availability !== "have_it").length;
  return (
    <Section title="At a glance" blurb={`A dated summary for ${scopeName}.`}>
      {"cash" in snapshot ? (
        <Row>
          <span>
            <span className="block text-[12px] uppercase tracking-[0.08em] text-ink-soft">Cash in the records</span>
            <span className="block text-[19px] font-semibold mt-1">
              {snapshot.cash!.mixed_currency
                ? "More than one currency"
                : moneyLabel(snapshot.cash!.total_minor, snapshot.cash!.currency) || "No supported total"}
            </span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">
              {snapshot.cash!.as_of ? `As of ${dateLabel(snapshot.cash!.as_of)}` : "No single dated position"}
            </span>
            {roundedFigureNote(snapshot.cash!.rounded_accounts, "balance") && (
              <span className="block text-[12.5px] text-ink-soft mt-0.5">
                {roundedFigureNote(snapshot.cash!.rounded_accounts, "balance")}
              </span>
            )}
          </span>
          {!snapshot.cash!.complete && <Chip state="PROBLEM" />}
        </Row>
      ) : <Note>Cash balances were unavailable.</Note>}
      {snapshot.deadlines && (
        <Row>
          <span>
            <span className="block text-[12px] uppercase tracking-[0.08em] text-ink-soft">Next dated item</span>
            <span className="block text-[14.5px] font-medium mt-1">{next?.item || "No dated item recorded"}</span>
            {next?.due_date && <span className="block text-[12.5px] text-ink-soft mt-0.5">{dateLabel(next.due_date)}</span>}
          </span>
        </Row>
      )}
      {coverage && (
        <Row>
          <span>
            <span className="block text-[12px] uppercase tracking-[0.08em] text-ink-soft">Account records</span>
            <span className="block text-[14.5px] font-medium mt-1">{coverage.current} of {coverage.total} current or intentionally indirect</span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">
              {coverage.missing} missing · {coverage.partial} partial · {coverage.unassessed} not assessed
            </span>
          </span>
        </Row>
      )}
      {documents && (
        <Row>
          <span>
            <span className="block text-[12px] uppercase tracking-[0.08em] text-ink-soft">Financial documents</span>
            <span className="block text-[14.5px] font-medium mt-1">{readable} stored and searchable</span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">{needsCopy} need a copy or retake</span>
          </span>
        </Row>
      )}
    </Section>
  );
}

function EntityStanding({ snapshot, entities, scope }: {
  snapshot: FinSnapshot;
  entities: Parameters<typeof entityLabel>[0];
  scope: string | null;
}) {
  if (scope || entities.filter((entity) => !entity.counterparty).length < 2) return null;
  const complete = ["accounts", "documents", "deadlines", "exceptions"].every((key) => key in snapshot);
  const owned = entities.filter((entity) => !entity.counterparty);
  return (
    <Section title="Where each part stands" blurb="The same records, separated by financial entity rather than blended together.">
      {!complete && <Note>Some financial sections were unavailable, so these rows may be incomplete.</Note>}
      {owned.map((entity) => {
        const accounts = snapshot.accounts?.filter((row) => row.entity_slug === entity.entity_slug);
        const coverage = accounts ? accountCoverage(accounts) : null;
        const documents = snapshot.documents?.filter((row) => row.entity_slug === entity.entity_slug);
        const decisions = snapshot.exceptions?.filter((row) => row.entity_slug === entity.entity_slug);
        const deadlines = snapshot.deadlines?.filter((row) => row.entity_slug === entity.entity_slug);
        const ownerDecision = decisions?.some((row) => !row.waiting_on || waitingMove(row.waiting_on) === "yours") || false;
        const ownerDeadline = deadlines?.some((row) => {
          const move = waitingMove(row.waiting_on);
          return move === "yours" || (!row.waiting_on && /^(owner|you)$/i.test(row.owner_party));
        }) || false;
        const waiting = decisions?.some((row) => waitingMove(row.waiting_on) === "waiting")
          || deadlines?.some((row) => waitingMove(row.waiting_on) === "waiting")
          || decisions?.some((row) => Boolean(row.waiting_on) && !waitingMove(row.waiting_on))
          || deadlines?.some((row) => Boolean(row.waiting_on) && !waitingMove(row.waiting_on))
          || false;
        const documentProblem = documents?.some((row) => documentOutcome(row) === "PROBLEM") || false;
        const documentNeeds = documents?.some((row) => documentOutcome(row) === "NEEDS") || false;
        const documentWorking = documents?.some((row) => documentOutcome(row) === "WORKING") || false;
        const accountNeeds = Boolean(coverage
          && (coverage.total === 0 || coverage.missing > 0 || coverage.unassessed > 0));
        const outcome = !complete || documentProblem
          ? "PROBLEM"
          : accountNeeds || documents!.length === 0 || documentNeeds || ownerDecision || ownerDeadline
            ? "NEEDS"
            : waiting || documentWorking
              ? "WORKING"
              : "CURRENT";
        const accountSummary = coverage
          ? coverage.total === 0
            ? "No open account record is known"
            : `${coverage.current} of ${coverage.total} account records current or intentionally indirect`
          : "Account coverage unavailable";
        const documentSummary = documents
          ? `${documents.length} known financial ${documents.length === 1 ? "document" : "documents"}`
          : "Document register unavailable";
        const activeItems = (decisions?.length || 0) + (deadlines?.length || 0);
        return (
          <Row key={entity.entity_slug}>
            <span className="min-w-0 flex-1">
              <span className="text-[14.5px] font-medium">{entity.label}</span>
              <span className="block text-[13px] text-ink-soft mt-0.5">
                {accountSummary} · {documentSummary}
              </span>
              {activeItems > 0 && (
                <NextStep>
                  {decisions?.length || 0} {(decisions?.length || 0) === 1 ? "decision" : "decisions"} and {deadlines?.length || 0} active {(deadlines?.length || 0) === 1 ? "deadline" : "deadlines"} are recorded.
                </NextStep>
              )}
            </span>
            <Chip state={outcome} />
          </Row>
        );
      })}
    </Section>
  );
}

function Blindspots({ snapshot, status, scopeName }: {
  snapshot: FinSnapshot;
  status: SystemStatus | null;
  scopeName: string;
}) {
  const missingAccounts = snapshot.accounts?.filter((account) => account.status === "never_connected"
    || account.coverage_status === "missing"
    || account.coverage_status === null) || [];
  const missingDocuments = snapshot.documents?.filter((document) => document.availability !== "have_it" || !document.readable) || [];
  const staleSources = status?.sources?.filter((source) =>
    source.state === "stale" || source.state === "broken" ||
    source.state === "never_synced" || source.state === "unregistered") || [];
  const canJudge = "accounts" in snapshot && "documents" in snapshot && Boolean(status?.sources);
  return (
    <Section title="What the brain cannot see" blurb={`Known gaps for ${scopeName}, including records held by other people.`}>
      {!canJudge && <Note>One or more gap registers could not be read, so this list is incomplete.</Note>}
      {missingAccounts.slice(0, 4).map((account) => (
        <Row key={account.account_slug}>
          <span className="min-w-0">
            <span className="text-[14px] font-medium">{account.label}</span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">
              {account.status === "never_connected" ? "Never connected" : account.coverage_status === null ? "Coverage not assessed" : "Records missing"}
            </span>
            {account.coverage_note && <NextStep>{account.coverage_note}</NextStep>}
          </span>
        </Row>
      ))}
      {missingDocuments.slice(0, 4).map((document) => (
        <Row key={document.fin_doc_uid}>
          <span className="min-w-0">
            <span className="text-[14px] font-medium">{document.title}</span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">
              {!document.readable ? "Copy unreadable" : document.available_from ? `Available from ${document.available_from}` : "Copy not in the brain"}
            </span>
          </span>
        </Row>
      ))}
      {staleSources.slice(0, 3).map((source, index) => (
        <Row key={`${source.kind}:${source.label}:${index}`}>
          <span className="min-w-0">
            <span className="text-[14px] font-medium">{source.label}</span>
            <span className="block text-[12.5px] text-ink-soft mt-0.5">{source.reason || "This source is not current."}</span>
          </span>
        </Row>
      ))}
      {canJudge && missingAccounts.length === 0 && missingDocuments.length === 0 && staleSources.length === 0 && (
        <Note>No known gap appears in the account, document, or source registers. An unlisted account or record is still outside what this screen can prove.</Note>
      )}
    </Section>
  );
}

export function SystemProblems({ status }: { status: SystemStatus | null }) {
  return (
    <div id="brain-status" className="min-w-0 scroll-mt-4">
    <Section title="Brain status" blurb="Things worth knowing and problems that need attention stay visible here.">
      {!status?.problems ? (
        <Note>The problem register could not be read. This is not an all-clear.</Note>
      ) : status.problems.length === 0 ? (
        <Note>No technical problem was reported by the checks that ran.</Note>
      ) : status.problems.map((problem) => {
        const undated = problem.id === "undated";
        const title = undated
          ? `Some documents have no date (${problem.count} of ${status.documents ?? problem.count})`
          : problem.title;
        const detail = undated
          ? "Questions like 'what's the latest?' can only use dated documents. Nothing is wrong with your Brain."
          : problem.detail;
        return (
        <Row key={problem.id}>
          <span className="min-w-0 flex-1">
            <span className="text-[14.5px] font-medium">{title}</span>
            {detail && <span className="block text-[13px] text-ink-soft mt-0.5">{detail}</span>}
          </span>
          <Chip state={problem.severity === "crit" ? "PROBLEM" : "WORTH"} />
        </Row>
        );
      })}
    </Section>
    </div>
  );
}

function SourceAlerts({ status, onReview }: { status: SystemStatus | null; onReview: () => void }) {
  const sources = status?.sources?.filter((source) =>
    sourceIssueLabel(source.state) || ["stale", "unavailable"].includes(source.coverage?.live_updates.state || ""));
  if (!sources?.length) return null;
  return <div className="space-y-2">{sources.map((source, index) =>
    <Attention key={index}>
      <strong>{source.label} needs a look.</strong>{" "}
      {source.reason || "Newer records could not be confirmed. You can still ask about saved records."}
      <button className="block text-accent underline" onClick={onReview}>Review source</button>
    </Attention>
  )}</div>;
}

export function SourcesStatus() {
  const [status, setStatus] = useState<SystemStatus | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    api<SystemStatus>("/api/app/system")
      .then((next) => { if (current) setStatus(next); })
      .catch(() => { if (current) setStatus(null); });
    return () => { current = false; };
  }, []);
  return (
    <div className="mb-8">
      <h1 className="page-title">Sources</h1>
      {status === undefined ? <p role="status">Checking your sources...</p> : <SourceCoverage status={status} />}
    </div>
  );
}

function SourceCoverage({ status }: { status: SystemStatus | null }) {
  return (
    <Section title="What it has read" blurb="Where the brain's knowledge comes from and how current each source is.">
      {!status?.sources ? (
        <Note>The source list could not be read, so this screen cannot say what the brain has.</Note>
      ) : status.sources.length === 0 ? (
        <Note>No source is connected yet.</Note>
      ) : status.sources.map((source, index) => {
        const zone = accessZonePresentation(source.access_zone);
        return (
        <Row key={`${source.kind}:${source.label}:${index}`}>
          <div className="min-w-[min(100%,15rem)] flex-1">
            <span className="text-[14.5px] font-medium">{source.label}</span>
            <span className="block text-[13px] text-ink-soft mt-0.5">
              {source.documents.toLocaleString()} {source.documents === 1 ? "document" : "documents"}
              {typeof source.days_since_ingest === "number" && ` · read ${dayPhrase(source.days_since_ingest)}`}
            </span>
            <span className={`block mt-1 text-[12.5px] ${COVERAGE_TONE_CLASS[zone.tone]}`}>
              {zone.text}
            </span>
            {source.reason && <NextStep>{source.reason}</NextStep>}
            {source.coverage && <SourceCoverageDetailView label={source.label} coverage={source.coverage} />}
          </div>
          <SourceChip state={source.state} />
        </Row>
        );
      })}
    </Section>
  );
}

const COVERAGE_TONE_CLASS = {
  good: "text-emerald-800",
  work: "text-sky-800",
  attention: "text-amber-900",
  quiet: "text-ink-soft",
};

export function SourceCoverageDetailView({
  label,
  coverage,
}: {
  label: string;
  coverage: SourceCoverageDetail;
}) {
  const facts = coverageFacts(coverage);
  const caveat = coverageCaveat(label, coverage);
  return (
    <details className="mt-3 border-t border-line pt-3">
      <summary className="min-h-11 cursor-pointer content-center text-[14px] font-medium text-accent">Details</summary>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        {COVERAGE_DIMENSIONS.map(({ key, label: dimensionLabel }) => {
          const presentation = coveragePresentation(coverage[key].state);
          return (
            <div key={key} className="min-w-0">
              <dt className="text-[11px] uppercase tracking-[0.08em] text-ink-soft">{dimensionLabel}</dt>
              <dd className={`mt-0.5 text-[12.5px] font-medium ${COVERAGE_TONE_CLASS[presentation.tone]}`}>
                <span aria-hidden="true">{presentation.glyph}</span> {presentation.text}
              </dd>
            </div>
          );
        })}
      </dl>
      {facts.length > 0 && <p className="mt-2 text-[12px] leading-relaxed text-ink-soft">{facts.join(" · ")}</p>}
      {caveat && <p className="mt-2 text-[12px] leading-relaxed text-amber-900">{caveat}</p>}
    </details>
  );
}

export function pendingCountLabel(pending: number, isCapped = false): string {
  return isCapped ? `${Math.max(0, pending - 1).toLocaleString()}+` : pending.toLocaleString();
}

export function PhaseNotice({ phase, status }: { phase: BrainPhase; status: SystemStatus | null }) {
  const searchLine = meaningSearchLine({
    visible: status?.vectors?.visible,
    total: status?.vectors?.expected,
  });
  if (phase === "unreachable" || phase === "paused" || phase === "unknown" || phase === "coverage_unknown") {
    return phase === "unreachable"
      ? <Critical>{phraseFor(phase, status)}</Critical>
      : <Attention>{phraseFor(phase, status)}</Attention>;
  }
  return (
    <div className="border border-line rounded-2xl px-4 py-3.5 bg-card">
      <p className="text-[14.5px] text-ink-soft leading-relaxed">
        {phase === "problems" ? <>One source needs a look. <a href="#brain-status" className="inline-flex min-h-11 items-center text-accent underline">See Brain status below.</a></> : phraseFor(phase, status)}
      </p>
      {phase === "empty" && <p className="mt-2 text-[14px] text-ink-soft">Your installer can connect your first source. Once it has been read, ask a question in Explore.</p>}
      {phase === "indexing" && <p className="mt-2 text-[14px] text-ink-soft">You can ask questions now. Meaning search is still catching up.</p>}
      {phase === "indexing" && searchLine && (
        <p className="text-[12.5px] text-ink-soft mt-2">
          {searchLine}
        </p>
      )}
    </div>
  );
}

export function sourceIssueLabel(state: string): string | null {
  if (state === "stale") return "Source out of date";
  if (state === "broken") return "Source not working";
  if (state === "never_synced") return "Source never checked";
  if (state === "unregistered") return "Source not registered";
  return null;
}

export function SourceChip({ state }: { state: string }) {
  const outcome = sourceOutcome(state);
  if (!outcome) return null;
  const issue = sourceIssueLabel(state);
  return (
    <span className="flex items-center gap-2 flex-wrap" title={issue || undefined}>
      <Chip state={outcome} />
    </span>
  );
}

const dayPhrase = (days: number) =>
  days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;

function humanize(value: string) {
  return value.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function joinList(items: string[]): string {
  if (items.length < 2) return items[0] || "one section";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}
