import { useState } from "react";
import { ApiError, api, ownerError, type Answer, type Citation, type GrantPrincipal } from "../lib/api";
// Shared with the Worker: the rule that an incomplete search must never render
// as an absence is a product rule, not a rendering detail, so both surfaces
// derive it from one module instead of each writing their own.
import {
  SCANNED_CITATION_MARK, answerReasonText, answerText, citationIsScanned, evidenceNoteText, scannedEvidenceNotice,
  nextActionText, separateOffers, unavailableSearch,
} from "../lib/answer-render.js";
import { Attention, TruthNote } from "./ui";
import { FinanceScopeBar, useFinanceScope } from "./FinanceScope";
import { scopedAnswerLabel } from "../lib/owner";
import { scopedRetrievalConfirmed } from "../lib/security";
import { sourceLabel } from "../lib/words";
import { legacyDocumentResponse } from "../../../worker/src/lib/document-answer-reading.js";
import { MONTHLY_REPORT_ANSWER, MONTHLY_REPORT_CITATION_PATH, MONTHLY_REPORT_REFERENCE } from "../../../worker/src/lib/monthly-report-contract.js";

export const SCOPED_SEARCH_UNAVAILABLE =
  "Search is temporarily unavailable. This does not mean the shared documents have no matches. Nothing was changed. Try again, and if it keeps happening, tell the owner who shared this access. They can say “Help with my Brain” in Claude.";
const OWNER_ASK_DRAFT = "financial-brain:owner-ask-draft";

export function readAskDraft(): string {
  try {
    return typeof sessionStorage === "undefined" ? "" : sessionStorage.getItem(OWNER_ASK_DRAFT) || "";
  } catch {
    return "";
  }
}

export function writeAskDraft(value: string): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(OWNER_ASK_DRAFT, value);
  } catch {
    // A blocked storage API must not block asking a question in this session.
  }
}

/** Citation timestamps are normalized to UTC by the retrieval API. Format the
 *  stored calendar day in UTC so a midnight value cannot move to yesterday in
 *  browsers west of UTC. */
function citationDateLabel(ts: string | null | undefined, reliable?: boolean): string | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const sameYear = date.getUTCFullYear() === new Date().getUTCFullYear();
  const text = date.toLocaleDateString(undefined, {
    month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC",
  });
  return reliable === true ? text : `around ${text}`;
}

const CITATION_AUTHORITY = Object.freeze({
  T1: { name: "primary", rank: 1, label: "Original record" },
  T2: { name: "derived", rank: 2, label: "Summary of another record" },
  T3: { name: "correspondence", rank: 3, label: "Written correspondence" },
  T4: { name: "recollection", rank: 4, label: "Recollection" },
  T5: { name: "verbal only", rank: 5, label: "Verbal account only" },
});

/** Keep the evidence quality beside the citation it qualifies. Older Workers
 *  omitted these optional fields, so missing date trust remains uncertain. */
export function citationMeta(citation: Citation): string {
  const parts: string[] = [];
  if (citation.source) parts.push(sourceLabel(citation.source, citation.source_kind));
  const authority = citation.authority;
  const authorityDefinition = authority
    ? CITATION_AUTHORITY[authority.tier as keyof typeof CITATION_AUTHORITY]
    : null;
  if (authority && authorityDefinition?.name === authority.name &&
      authorityDefinition.rank === authority.rank &&
      typeof authority.reason === "string" && authority.reason.trim()) {
    parts.push(authorityDefinition.label);
  }
  const date = citationDateLabel(citation.ts, citation.date_reliable);
  if (date) parts.push(date);
  if (citation.text_source === "ocr_partial") {
    parts.push("OCR text may be incomplete");
  } else if (citation.text_source === "ocr") {
    parts.push("OCR text, verify key details");
  } else if (citation.text_reliable === false) {
    parts.push("Text may be incomplete");
  }
  return parts.join(" · ");
}

export function citationTitle(citation: Citation): string {
  return citationIsScanned(citation) ? `${citation.title} ${SCANNED_CITATION_MARK}` : citation.title;
}

export function CitationSources({ citations }: { citations: Citation[] }) {
  return (
    <div className="mt-4 pt-4 border-t border-line">
      <h2 className="text-[12px] uppercase tracking-wider text-ink-soft font-semibold">
        Sources
      </h2>
      <ul className="mt-2 space-y-1.5">
        {citations.map((citation) => {
          const meta = citationMeta(citation);
          const reportPath = citation.href && citation.ref && MONTHLY_REPORT_REFERENCE.test(citation.ref)
            && citation.href.endsWith(`${MONTHLY_REPORT_CITATION_PATH}${citation.ref}`)
            ? `${MONTHLY_REPORT_CITATION_PATH}${citation.ref}` : null;
          return (
            <li key={citation.n} className="text-[13.5px] text-ink-soft leading-snug">
              <span className="text-accent font-medium">[{citation.n}]</span>{" "}
              {reportPath ? <a href={reportPath} className="underline underline-offset-2">{citationTitle(citation)}</a> : citationTitle(citation)}
              {meta && <span className="block pl-7 text-[12.5px] opacity-75">{meta}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Turn the Worker's evidence decision into one short sentence beside the answer. */
export function evidenceGateNote(answer: Answer): string | null {
  const rawReason = answerReasonText(answer);
  if (typeof rawReason !== "string") return null;
  const reason = rawReason.replace(/\s+/g, " ").trim().slice(0, 240);
  if (!reason) return null;
  const punctuated = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  if (answer.evidence_gate?.partial) return `What the records did not cover: ${punctuated}`;
  if (answer.evidence_gate?.supported === false) return answer.answer && !/^The documents do not answer/i.test(answer.answer)
    ? `Why this answer is provisional: ${punctuated}` : `Why no answer was shown: ${punctuated}`;
  return `Why this answer was shown: ${punctuated}`;
}

export function ScannedEvidenceNote({ answer }: { answer: Answer }) {
  const note = scannedEvidenceNotice(answer);
  if (!note) return null;
  return <div className="mt-4"><TruthNote>{note}</TruthNote></div>;
}

export function EvidenceGateReason({ answer }: { answer: Answer }) {
  const note = evidenceGateNote(answer);
  if (!note) return null;
  return <div className="mt-4"><TruthNote>{note}</TruthNote></div>;
}

function hasCompletedAnswer(answer: Answer): boolean {
  // Completed contracts carry the actual answer even with older status metadata.
  // An incomplete-search notice must never replace their figures or qualifiers.
  return Boolean("answer_contract" in answer && answer.answer_contract && answer.answer?.trim());
}

/** Scores remain internal; incomplete evidence gets one plain caution. The
 *  answer's coverage block stays one click away in a closed explanation, so
 *  presentation never removes a qualification or changes the evidence score. */
export function Trust({ answer, coverage, unavailableCode }: {
  answer: Answer; coverage?: string; unavailableCode?: string;
}) {
  const note = evidenceNoteText(answer);
  // Legacy gaps sometimes embed wire codes in their sentences. Keep the code
  // on its own muted line while preserving the meaning of those qualifications.
  const reasonText = (text: string) => unavailableCode ? text
    .replaceAll("search_unavailable", "the incomplete search")
    .replaceAll("coverage_incomplete", "incomplete source coverage")
    .replaceAll("answer_withheld", "the incomplete evidence check") : text;
  if (!note && !coverage) return null;
  return (
    <>
      {note && <div className="mt-4"><TruthNote>{reasonText(note)}</TruthNote></div>}
      {coverage && (
        <details className="mt-3">
          <summary className="min-h-11 content-center cursor-pointer text-[14px] font-semibold text-ink-soft">Coverage and how to check</summary>
          <p className="mt-2 whitespace-pre-wrap text-[14px] text-ink-soft leading-relaxed">{reasonText(coverage)}</p>
        </details>
      )}
    </>
  );
}

function AnswerContent({ answer, unavailableCode }: { answer: Answer; unavailableCode?: string }) {
  if (answer.answer_contract?.kind === MONTHLY_REPORT_ANSWER) {
    return <><p className="whitespace-pre-wrap leading-relaxed">{answer.answer}</p>
      {!!answer.citations?.length && <CitationSources citations={answer.citations} />}</>;
  }
  // Parse only answer prose. Source titles and metadata remain factual text,
  // even when a title contains wording that resembles an invitation.
  const reading = legacyDocumentResponse(answer);
  const composed = separateOffers(answerText(reading));
  const selectedOffer = unavailableCode ? null : nextActionText(answer) || composed.offers.at(-1);
  const coverageStart = composed.facts.search(/^Coverage:/m);
  // Recovery controls must not replace readable legacy evidence. Only a
  // reading with no readable records folds its diagnostic prose as well.
  const collapseReading = unavailableCode && reading.answer_contract?.read_count === 0;
  const facts = collapseReading ? "" : coverageStart < 0 ? composed.facts : composed.facts.slice(0, coverageStart).trimEnd();
  const coverage = collapseReading ? composed.facts : coverageStart < 0 ? undefined : composed.facts.slice(coverageStart);
  return (
    <>
      {facts && <p className={`${unavailableCode ? "mt-4 " : ""}whitespace-pre-wrap leading-relaxed`}>{facts}</p>}
      <ScannedEvidenceNote answer={answer} />
      <EvidenceGateReason answer={answer} />
      <Trust answer={answer} coverage={coverage} unavailableCode={unavailableCode} />
      {!!answer.citations?.length && <CitationSources citations={answer.citations} />}
      {selectedOffer && (
        <p className="mt-3 text-[14px] text-ink-soft">{selectedOffer}</p>
      )}
    </>
  );
}

// The action is separate from the question draft. Only the structured fields
// select a workflow; the existing Ask button always sends an ordinary question.
export function taxEvidenceAction(entity: string | null, year: string) {
  if (!entity || !/^\d{4}$/.test(year) || Number(year) < 1900 || Number(year) > 2200) return null;
  return { workflow: "tax_evidence_checklist" as const, entity, year: Number(year) };
}

export function TaxEvidenceControl({ owner, scope, year, busy, onYear, onCheck }: {
  owner: boolean; scope: string | null; year: string; busy: boolean;
  onYear: (year: string) => void; onCheck: () => void;
}) {
  if (!owner || !scope) return null;
  return (
    <div className="mt-4 rounded-xl border border-line p-4 sm:p-5">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-[13px] text-ink-soft">
          Tax year
          <input type="number" min={1900} max={2200} step={1} value={year}
            onChange={(event) => onYear(event.target.value)} disabled={busy}
            placeholder="YYYY" aria-describedby="tax-evidence-limits"
            className="mt-1 block w-28 rounded-lg border border-line bg-card px-3 py-2 text-ink" />
        </label>
        <button type="button" onClick={onCheck} disabled={busy || !taxEvidenceAction(scope, year)}
          className="rounded-xl border border-line bg-card px-4 py-2.5 font-semibold disabled:opacity-45">
          Tax evidence checklist
        </button>
      </div>
      <p id="tax-evidence-limits" className="mt-2 text-[13px] text-ink-soft">
        {scope ? "Uses the selected financial entity." : "Select one financial entity above to continue."}
        {" "}Tax amounts and filing readiness are not checked.
      </p>
    </div>
  );
}

export function Ask({ owner = false, showTax = true, taxOnly = false, draft, onDraftApplied }: {
  owner?: boolean; showTax?: boolean; taxOnly?: boolean; draft?: { words: string } | null; onDraftApplied?: () => void;
}) {
  const { activeLabel, scope } = useFinanceScope();
  const [typedQuestion, setQuestion] = useState(readAskDraft);
  const question = draft?.words ?? typedQuestion;
  const [taxYear, setTaxYear] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answerLabel, setAnswerLabel] = useState<string | null>(null);
  const [lastRequest, setLastRequest] = useState<{
    body: Record<string, unknown>; scope: string | null; label: string;
  } | null>(null);
  const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
  const incompleteCode = answer?.status === "coverage_incomplete" || answer?.status === "answer_withheld"
    ? answer.status : "search_unavailable";

  async function ask() {
    const q = question.trim();
    if (!q || busy) return;
    await submit({ q, limit: 12, ...(scope ? { entity_slug: scope } : {}) });
  }

  async function checkTaxEvidence() {
    const action = taxEvidenceAction(scope, taxYear);
    if (!owner || !action || busy) return;
    await submit(action);
  }

  async function submit(body: Record<string, unknown>, requestScope = scope, requestLabel = activeLabel) {
    setLastRequest({ body, scope: requestScope, label: requestLabel });
    setBusy(true);
    setError(null);
    setAnswer(null);
    setAnswerLabel(null);
    try {
      const next = await api<Answer>("/api/rag/think", body);
      const label = scopedAnswerLabel(requestScope, next.entity_scope, requestLabel, next.filter_not_applied);
      if (!label) {
        setError(`The Brain could not prove that this answer was narrowed to ${requestLabel}. No whole-Brain answer is being shown as narrowed to that selection.`);
        return;
      }
      setAnswerLabel(label);
      setAnswer(next);
    } catch (e) {
      setError(ownerError(e).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-busy={busy}>
      <FinanceScopeBar />
      <header className="max-w-2xl mb-6">
        {!taxOnly && <p className="eyebrow">Cited answers</p>}
        <h1 className="page-title">{taxOnly ? "Tax evidence" : "Ask & Explore"}</h1>
        <p className="page-intro">
          {taxOnly ? "Check the saved evidence for one financial entity and tax year."
            : "Ask a question in plain language. The answer keeps its sources beside it and names what the records do not cover."}
        </p>
      </header>
      <div className="max-w-3xl">
      {!taxOnly && <><textarea
        value={question}
        onChange={(e) => {
          setQuestion(e.target.value);
          if (draft) onDraftApplied?.();
          writeAskDraft(e.target.value);
        }}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) ask(); }}
        placeholder="Ask your brain anything…"
        aria-label="Ask your brain anything"
        rows={3}
        className="w-full rounded-xl border border-line bg-card p-4 text-[16px] leading-relaxed
                   outline-none focus:border-accent resize-y"
      />
      <div className="flex items-center gap-3 mt-3">
        <button
          onClick={ask}
          disabled={busy || !question.trim()}
          className="rounded-xl bg-accent px-5 py-2.5 text-white font-semibold
                     disabled:opacity-45 transition-opacity"
        >
          {busy ? "Thinking…" : "Ask"}
        </button>
        {isMac && <span className="hidden sm:inline text-[13px] text-ink-soft">⌘ + Enter</span>}
      </div></>}
      {busy && <p role="status" className="mt-2 text-[14px] text-ink-soft">Reading your records. This usually takes under a minute.</p>}

      <TaxEvidenceControl owner={owner && showTax} scope={scope} year={taxYear} busy={busy}
        onYear={setTaxYear} onCheck={() => void checkTaxEvidence()} />

      {error && <div className="mt-4"><Attention>{error}</Attention></div>}

      {answer && (
        <article className="mt-6 bg-card border border-line rounded-2xl p-4 sm:p-5 break-words">
          <p className="text-[12px] uppercase tracking-wider text-ink-soft font-semibold mb-3">
            {answerLabel}
          </p>
          {scope && answer.degraded === "vector" && answer.degraded_reason === "entity-vector-authority-unindexed" && (
            <div className="mb-4">
              <Attention>
                Exact financial-entity filtering was applied, but meaning-based search for that selection is still being indexed. This answer may miss differently phrased evidence.
              </Attention>
            </div>
          )}
          {unavailableSearch(answer) && !hasCompletedAnswer(answer) ? (
            <>
              <Attention>{nextActionText(answer) || 'Next: ask again in a minute; if it fails twice, say "check my Brain".'}</Attention>
              <button type="button" disabled={busy || !lastRequest}
                onClick={async () => { if (!busy && lastRequest) await submit(lastRequest.body, lastRequest.scope, lastRequest.label); }}
                className="mt-3 min-h-11 rounded-xl border border-line-strong bg-card px-4 py-2 text-[15px] font-semibold disabled:opacity-45">
                Try again
              </button>
              <AnswerContent answer={answer} unavailableCode={incompleteCode} />
            </>
          ) : <AnswerContent answer={answer} />}
        </article>
      )}
      </div>
    </section>
  );
}

export function ScopedAsk({ principal, onAccessEnded }: {
  principal: GrantPrincipal;
  onAccessEnded: () => void;
}) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);

  async function ask() {
    const q = question.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    setCanRetry(false);
    setAnswer(null);
    try {
      // There is intentionally no business/document selector and no client
      // scope in this body. The live grant on the session is the only scope.
      const next = await api<Answer>("/api/rag/think", { q, limit: 12 });
      if (!scopedRetrievalConfirmed(next, principal)) {
        setError("The brain could not prove that this answer used only the exact shared documents. No answer is being shown.");
        return;
      }
      setAnswer(next);
    } catch (next) {
      if (next instanceof ApiError && next.status === 403) {
        setError(typeof next.body.recovery === "string"
          ? next.body.recovery
          : "This document access is no longer active. Ask the owner for a new link.");
        onAccessEnded();
      } else if (next instanceof ApiError && next.status === 503) {
        setError(SCOPED_SEARCH_UNAVAILABLE);
        setCanRetry(true);
      } else {
        setError(next instanceof Error ? next.message : String(next));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-busy={busy}>
      <header className="max-w-2xl mb-5">
        <p className="eyebrow">Exact shared evidence</p>
        <h1 className="page-title">Ask &amp; Explore</h1>
        <p className="page-intro">
          Ask across only the documents in this access. There is no switch to another financial entity, the owner workspace, or the rest of the Brain.
        </p>
      </header>
      <div className="max-w-3xl">
        <TruthNote>
          Shared access uses exact-document keyword retrieval. Broader semantic search is not applied, and an empty result is treated as incomplete search rather than proof that nothing exists.
        </TruthNote>
        <textarea
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void ask(); }}
          placeholder="Ask the shared documents…"
          aria-label="Ask the shared documents"
          rows={3}
          className="w-full rounded-xl border border-line bg-card p-4 text-[16px] leading-relaxed outline-none focus:border-accent resize-y"
        />
        <div className="flex items-center gap-3 mt-3">
          <button
            onClick={ask}
            disabled={busy || !question.trim()}
            className="rounded-xl bg-accent px-5 py-2.5 text-white font-semibold disabled:opacity-45 transition-opacity"
          >
            {busy ? "Thinking…" : "Ask shared documents"}
          </button>
          <span className="text-[13px] text-ink-soft">⌘ + Enter</span>
        </div>
        {error && (
          <div className="mt-4" aria-live="polite">
            <Attention>{error}</Attention>
            {canRetry && (
              <button
                type="button"
                onClick={() => void ask()}
                disabled={busy}
                className="mt-3 rounded-xl border border-line bg-card px-4 py-2 text-[14px] font-semibold text-ink hover:border-accent disabled:opacity-45"
              >
                {busy ? "Trying again…" : "Try again"}
              </button>
            )}
          </div>
        )}
        {answer && (
          <article className="mt-6 bg-card border border-line rounded-2xl p-6">
            <p className="text-[12px] uppercase tracking-wider text-ink-soft font-semibold mb-3">
              Exact shared documents only
            </p>
            <AnswerContent answer={answer} />
          </article>
        )}
      </div>
    </section>
  );
}
