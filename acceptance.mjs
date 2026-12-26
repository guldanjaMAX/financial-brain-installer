import { checkDecision } from './operations/check-policy.mjs';
/**
 * acceptance — prove a live brain install actually works.
 *
 * Run against ANY install, at any time, by anyone holding the admin key:
 *
 *   brain test <manifest>
 *
 * This is deliberately two things at once.
 *
 * As a TEST it is the gate on an install and on every upgrade: it is what
 * turns "deployed" into "working", and an upgrade that has not passed it is a
 * belief rather than a release.
 *
 * As a PRODUCT FEATURE it is the artifact a client can run themselves, on
 * their own infrastructure, without asking us anything. That matters more than
 * it sounds: the whole promise is that they own this. An install they cannot
 * independently verify is one they have to trust us about, which is exactly
 * the dependency the custody model exists to remove.
 *
 * TIERS, in dependency order. A failure in an early tier makes later tiers
 * meaningless, so the run reports which tier broke rather than dumping a wall
 * of consequential failures.
 *
 *   1 reach      is it up, is auth enforced
 *   2 data       is anything in it, and is EVERY source that should be
 *                refreshing still refreshing
 *   3 retrieval  does a real question return real sources
 *   4 safety     does the credential gate actually refuse
 *   5 operations schema version, migrations, spend cap
 *
 * Every check is READ-ONLY except the credential-gate probe, which attempts an
 * ingest that MUST be refused. If that probe ever succeeds, the test fails
 * loudly and the content it wrote is reported for removal.
 */

import { fetchBrainWithAdminKey } from "./components/brain-http.mjs";
import { answerSetupOf, resolvedAnswerModels } from "./operations/answer-setup.mjs";
import { safeAnswerErrorText } from "./worker/src/lib/answer-render.js";
import { ownerConfidenceLine } from "./worker/src/lib/confidence.js";
import { verifiedStoreLead, DOCUMENT_AMOUNT_NO_MATCH, DOCUMENT_READING_NO_MATCH, documentAnswerHasRefusal, documentConnectorCoverageLine, documentDateLabel, documentGapSummary, documentRecordTitle, documentResultTitle, driveLoadingNote, isConnectorGap, markerSafe, mixedOutlookCoverageNote } from "./worker/src/lib/document-answer.js";
import { DOCUMENT_SET_ASIDE_EMPTY } from "./worker/src/lib/think-candidate-policy.js";
import { withoutSavedCallNote } from "./worker/src/lib/saved-call-note.js";
import { withoutFileOwnerNote } from "./worker/src/lib/file-owner.js";
import { withoutPartialSearchLine } from "./worker/src/lib/retrieval-status.js";
import { updateRetrievalWarnings } from "./operations/update-acceptance-policy.mjs";
import { projectionQueryCatchupEligible } from "./worker/src/lib/store-d1.js";
import { sourceNeedsYou } from "./worker/src/lib/health-causes.js";
import { identityClarificationAnswer } from './worker/src/lib/answer-identity.js';
import { ANSWER_TIME_GAP, BUSY_BRAIN_LINE, RECORDS_IN_TIME_LINE } from "./worker/src/lib/answer-budget.js";
import { projectQueryTiming } from './worker/src/lib/query-timing.js';
import { PUBLIC_INSTALL_SMOKE_TITLE } from "./worker/src/lib/install-smoke.js";

const PASS = "pass";
const FAIL = "fail";
const WARN = "warn";
const SKIP = "skip";
const transientProbeHttp = status => [408, 425, 429, 500, 502, 503, 504].includes(status);
const transientProbeError = error => ['TimeoutError', 'AbortError'].includes(error?.name) ||
  error?.retryable === true && ['timeout', 'connection', 'unresolved'].includes(error?.transport);

const CREDENTIAL_GATE_ERROR = "refused: content carries live credential(s)";
const CREDENTIAL_GATE_DETAIL =
  "Rotate them, strip them from the source, then re-ingest. Nothing was written.";

const CANONICAL_REFUSAL = "The documents do not answer the question.";
const answerIsRefusal = (answer) => String(answer || "").trim() === CANONICAL_REFUSAL;
const responseObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const nonemptyResponseText = (value) => typeof value === "string" && value.trim().length > 0;
const ANSWER_UNAVAILABLE_STATUSES = new Set([
  "search_unavailable",
  "coverage_incomplete",
  "answer_withheld",
]);

function normalizedEvidenceNumbers(value, resultCount) {
  if (!Array.isArray(value)) return false;
  const seen = new Set();
  for (const number of value) {
    if (!Number.isInteger(number) || number < 1 || number > resultCount || seen.has(number)) {
      return false;
    }
    seen.add(number);
  }
  return true;
}

// This is a smoke-test guard for the owner's Worker, not independent proof of
// finalization. Source quotations may contain figures; explanation, footer
// and routing/contract text may not introduce another claim or confidence.
// Run before shortcuts too: a ledger/handoff marker cannot hide unsafe text
// while the response still declares a document boundary reading.
function documentBoundaryTextDiagnostic(payload) {
  if (payload?.answer_contract?.kind !== "document" ||
      ![2, 3, 4].includes(payload.answer_contract.rung) && payload.answer_contract.reading_in_coverage !== true) return null;
  const texts = [];
  const collect = value => {
    if (typeof value === "string") texts.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  for (const [key, value] of Object.entries(payload)) {
    // Direct finalizer callers can retain usedDocs; like results/citations,
    // it is source evidence, whose figures do not become explanation claims.
    if (!["answer", "confidence_text", "results", "citations", "usedDocs"].includes(key)) collect(value);
  }
  if (typeof payload.answer === "string") {
    const footerAt = payload.answer.indexOf("\n\nCoverage:");
    collect(payload.answer_contract.rung === 4 ? payload.answer
      : footerAt < 0 ? "" : payload.answer.slice(footerAt));
  }
  if (typeof payload.confidence_text === "string") {
    // Only the one official prefix is exempt. Any further confidence label
    // in the rendered reasons is response-controlled explanation text.
    collect(payload.confidence_text.replace(/^Confidence: (?:High|Medium|Low) \(\d+%\)/, ""));
  }
  const amount = "(?:\\d[\\d,.]*|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)";
  const money = new RegExp(`[$€£¥]|\\b(?:USD|EUR|GBP|CAD|AUD|JPY)\\b|\\b${amount}\\s+(?:dollars?|euros?|pounds?|yen|cents?)\\b|\\b(?:rent|payment|balance|income|revenue|expense|spend|cost|price|amount|total)\\b\\s*(?:(?:per\\s+(?:month|year)|is|was|of|at|totals?|equals?)\\s*|[:=]\\s*)?${amount}\\b`, "i");
  if (texts.some(text => documentAnswerHasRefusal(text) || money.test(text) || /\bConfidence\s*:/i.test(text))) {
    return "the Worker's document boundary explanation or routing text contained a refusal, money figure or additional confidence label";
  }
  return null;
}

// A rung marker is not a finalizer receipt. Admit only the finalizer's
// attributed/bounded grammar and complete footer, with counts and displayed
// confidence bound to the structured fields. In particular, rung 4 has no
// evidence from which to assert a figure or accept arbitrary leading prose.
function documentBoundaryDiagnostic(payload, cited = [], movedReading = false) {
  const { answer, answer_contract: contract, confidence: c } = payload;
  const { rung, read_count: read, retrieved_count: retrieved } = contract;
  if (!Number.isSafeInteger(read) || !Number.isSafeInteger(retrieved) ||
      read !== cited.length || retrieved < read || c.percent > ({ 1: 89, 2: 89, 3: 69, 4: 30 })[rung]) {
    return "the Worker's document boundary counts or confidence contradicted its reading";
  }
  // The Worker's own label over the same date fields its citation candidate
  // projects, so calendar observation dates, numeric timestamps and the
  // "event" prefix agree with the Worker by construction.
  const dateLabel = row => documentDateLabel({ ts: row.ts || null, question_time_zone: payload.time_window?.time_zone,
    ...(row.record_observation ? { record_observation: row.record_observation } : {}),
    date_reliable: row.date_reliable === true, date_source: row.date_source || null, question_time: row.question_time,
    local_day: row.local_day });
  const docs = cited.map(n => payload.results[n - 1]);
  const coverage = `Read ${read} of ${retrieved} retrieved records from ${[...new Set(docs.map(d => d.source || "?"))].join(", ") || "sources unverified"}, dated ${[...new Set(docs.map(dateLabel))].join(", ") || "dates unverified"}.`;
  const estimates = rung === 1 ? 'The cited statements are record evidence; present status and completeness remain unverified.'
    : 'Likely record relevance; attributed statements are not confirmation of your identity, present status or bank payment.';
  const deductions = Array.isArray(c.deductions) ? c.deductions : [];
  const connectorGaps = payload.gaps.filter(gap => isConnectorGap(gap) && deductions.some(deduction =>
    deduction?.connector === true && typeof gap.detail === "string" && deduction.reason === gap.detail &&
    c.basis.includes(deduction.reason) && c.missing.includes(deduction.missing) &&
    (!gap.missing || gap.missing === deduction.missing)));
  const privateMissing = new Set(deductions.filter(deduction => deduction?.connector === true &&
    connectorGaps.some(gap => gap.detail === deduction.reason)).map(deduction => deduction.missing));
  const substantiveMissing = new Set(deductions.filter(deduction => deduction && deduction.connector !== true)
    .map(deduction => deduction.missing));
  const ownerMissing = c.missing.filter(detail => !privateMissing.has(detail) || substantiveMissing.has(detail));
  const summary = contract.gap_summary === true && !contract.smoke_reading
    ? documentGapSummary(ownerMissing, payload.gaps, docs) : null;
  if (contract.gap_summary === true && !summary) return "the Worker returned an unsupported document gap summary";
  const footerFor = missing => `\n\nCoverage: ${coverage}\nMissing or counted twice: ${summary || missing.join(" ") + " Any monetary impact or duplicate amount is unknown unless stated in the quoted records."}\nEstimates: ${estimates}\nHow to check: ${read ? "Open the cited originals and reconcile their dates, subjects and figures" : "Complete the source search and read the matching originals"}.`;
  const ownerFooter = footerFor(ownerMissing);
  const footer = answer.endsWith(ownerFooter) ? ownerFooter : footerFor(c.missing);
  if (!answer.endsWith(footer)) return "the Worker returned an incompatible document boundary footer";
  let prose = answer.slice(0, -footer.length);
  if (payload.source_coverage_note !== undefined) {
    const sources = Array.isArray(payload.retrieval_coverage?.sources) ? payload.retrieval_coverage.sources : [];
    const possibleLines = [documentConnectorCoverageLine(), ...sources.filter(source =>
      connectorGaps.some(gap => gap.source === source?.name)).map(source => documentConnectorCoverageLine(source.kind))];
    const outlookNote = mixedOutlookCoverageNote(connectorGaps, docs);
    if (outlookNote) possibleLines.push(outlookNote);
    const driveNote = driveLoadingNote(connectorGaps);
    if (driveNote) possibleLines.push(driveNote);
    const note = `\n\n${payload.source_coverage_note}`;
    if (!connectorGaps.length || !possibleLines.includes(payload.source_coverage_note) || !prose.endsWith(note)) {
      return "the Worker returned an incompatible source coverage note";
    }
    prose = prose.slice(0, -note.length);
  }
  if (rung === 4) {
    if (payload.results.length || payload.citations.length || read !== 0) {
      return "the Worker's bounded no-match reading contradicted its evidence";
    }
    // With no readable source and no money-tool receipt, even a matching
    // confidence/footer cannot supply a monetary figure for this reading.
    const moneyFigure = /[$€£¥]|\b(?:USD|EUR|GBP|CAD|AUD|JPY)\b|\b(?:\d[\d,.]*|zero|one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|billion)\s+(?:dollars?|euros?|pounds?|yen)\b/i;
    if (moneyFigure.test(answer) || moneyFigure.test(payload.confidence_text)) {
      return "the Worker's bounded reading contained a money figure without evidence";
    }
    // A search that ran out of time says so first. Only that exact line counts,
    // and only in front of a reading that claims nothing.
    if (c.percent <= 10 && prose.startsWith(BUSY_BRAIN_LINE + " ")) prose = prose.slice(BUSY_BRAIN_LINE.length + 1);
    const legacyCount = Number(prose.match(/^(\d+) retrieved record\(s\) reached the sensitive-record screen\./)?.[1] || 0);
    const screened = payload.documents_set_aside ?? legacyCount;
    const screenedText = payload.documents_set_aside == null
      ? `${screened} retrieved record(s) reached the sensitive-record screen. No permitted readable text was available for this question; their contents remain unverified.`
      : DOCUMENT_SET_ASIDE_EMPTY;
    const withheld = payload.withheld_documents?.count;
    const incomplete = payload.documents_set_aside != null && payload.gaps?.some(gap => gap?.type === 'sensitive_screening_incomplete');
    const screenedReading = Number.isSafeInteger(screened) && screened > 0 && screened <= retrieved &&
      (payload.withheld_documents == null || withheld === screened ||
        incomplete && Number.isSafeInteger(withheld) && withheld > 0 && withheld < screened) && prose === screenedText;
    // handleThink's post-condition adds only these fixed public notices. A
    // returned error string or a model-supplied preamble is never a notice.
    const unreadNotices = [
      "The requested business scope could not be checked right now, so no records were read for it. The search was not widened to work around that failure.",
      "The requested business scope name is not valid, so no records were read for it.",
      "The requested business scope is not a recorded entity, so no records were read for it.",
      "The requested business scope is not one of your owned entities, so no records were read for it.",
      "The request named two different business scopes, so no records were read for it.",
      "The request's filters, dates or parameters could not be applied as asked, so no records were read. The search was not widened to ignore them.",
      "The question could not be completed, so no records were read after the failure. The search was not widened to work around it.",
    ];
    const notice = unreadNotices.find(value => prose.startsWith(value + " "));
    if (notice && retrieved === 0 && c.percent <= 10) prose = prose.slice(notice.length + 1);
    const unreadReading = [
      `The available reading contains no readable matching statement. ${retrieved} record(s) were returned; their missing text is unverified.`,
      `The available reading contains no readable matching statement. ${retrieved} record(s) were returned; the search is incomplete and matching records may be missing.`,
    ].includes(prose);
    // Source names and ISO ingestion dates are labels in this one completed
    // zero-result sentence. No free-form claim, currency or extra sentence
    // may be smuggled into those label slots.
    const source = "[\\p{L}\\p{N}_-]+(?:[ .][\\p{L}\\p{N}_-]+)*";
    const date = "\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z)?";
    const noMatch = new RegExp(`^Not found in 0 records returned by this search from (?:the requested sources \\(source inventory unverified\\)|${source}(?:, ${source})*), read through (?:dates unverified|${source}: ${date}(?:, ${source}: ${date})*)\\.$`, "u");
    if (screenedReading || unreadReading || (retrieved === 0 && !screened && !notice && noMatch.test(prose))) return null;
    return "the Worker returned prose outside the finalized bounded-reading shapes";
  }
  // Consume the whole source reading with exact attribution strings, not
  // just one valid quote beside unsupported prose. Build each string from
  // its numbered result so even labels containing newlines remain data.
  // The quote binding itself is checked below against the source snippet.
  const allowed = [
    ...(movedReading ? [DOCUMENT_AMOUNT_NO_MATCH, DOCUMENT_READING_NO_MATCH] : []),
    "Newer retrieved records were not cited in the draft:",
    "Retrieved records that are not provably older, or that name the same subject, were not cited in the draft:",
    ...docs.map((row, i) => `"${markerSafe(documentResultTitle(row.title))}" (${dateLabel(row)}) [${cited[i]}]; its statement is included above.`),
  ];
  const flatText = value => String(value || "").replace(/\s+/g, " ").trim();
  for (const match of prose.matchAll(/says: ("(?:\\.|[^"\\])*") \[(\d+)\]/g)) {
    const n = Number(match[2]), row = payload.results[n - 1];
    if (!row || !cited.includes(n)) continue;
    // The Worker's own title rule (documentResultTitle inside
    // documentRecordTitle): the whole stored title, "untitled" when empty.
    const attribution = `As of ${dateLabel(row)}, the record "${markerSafe(documentRecordTitle(row))}" says: ${match[1]} [${n}].`;
    allowed.push(attribution, "Likely relevant: " + attribution);
    if (movedReading) allowed.push(`As of ${dateLabel(row)}, the requested record says: ${match[1]} [${n}].`,
      `As of ${dateLabel(row)}, the requested row says: ${match[1]} [${n}].`,
      `The requested row says: ${match[1]} [${n}].`);
    // A record read past its 500-chunk page keeps each out-of-page retrieval
    // hit as its own line; it is admitted only as one of that row's spans.
    let span = null;
    try { span = flatText(JSON.parse(match[1])); } catch { span = null; }
    if (span !== null && (row.retrieval_excerpts || []).some(value => flatText(value) === span)) {
      allowed.push(`An additional retrieved excerpt from the same record says: ${match[1]} [${n}].`);
    }
  }
  const first = prose.split('\n', 1)[0];
  let remaining = movedReading && verifiedStoreLead(first, payload.results, cited, payload.time_window)
    ? prose.slice(first.length + 1) : prose;
  while (remaining) {
    const next = allowed.find(value => remaining === value || remaining.startsWith(value + "\n"));
    if (!next) return "the Worker returned prose outside the finalized source-reading shapes";
    remaining = remaining.slice(next.length + 1);
  }
  return null;
}

// A search that lost a part leads with one fixed line. Admit exactly that line,
// only above cited records and only with the low score such a search must carry.
function withoutPartialLine(payload) {
  const contract = payload.answer_contract;
  return contract?.kind === "document" && [1, 2, 3].includes(contract.rung) && payload.citations.length > 0 &&
    payload.confidence?.percent <= 10 ? withoutPartialSearchLine(payload) : payload;
}

// An answer that ran out of time leads with one fixed line. Admit exactly that
// line, only in front of quoted records and only with its own gap.
function withoutTimeLine(payload) {
  const lead = RECORDS_IN_TIME_LINE + "\n\n", contract = payload.answer_contract;
  return contract?.kind === "document" && [2, 3].includes(contract.rung) && contract.written !== true &&
    payload.citations.length > 0 && typeof payload.answer === "string" && payload.answer.startsWith(lead) &&
    payload.gaps.some(gap => gap?.type === ANSWER_TIME_GAP && gap.detail === RECORDS_IN_TIME_LINE)
    ? { ...payload, answer: payload.answer.slice(lead.length) } : payload;
}

// Check the moved quotations against the same closed grammar and citations as
// an attributed lead. Only the exact review section is normalized.
function normalizeCoverageReading(payload) {
  const contract = payload.answer_contract;
  if (contract?.kind !== 'document' || contract.reading_in_coverage !== true) return { payload };
  const match = /^([^\n]+)(\n\n[^\n]+)?\n\n(Coverage: [^\n]+)\nWhat it read:\n([\s\S]+)\n(Missing or counted twice: [^\n]+\nEstimates: [^\n]+\nHow to check: [^\n]+)$/.exec(payload.answer);
  if (!match || ![1, 2, 3].includes(contract.rung) || contract.written === true ||
      !Number.isInteger(payload.confidence?.percent) || !Array.isArray(payload.confidence?.missing)) {
    return { error: 'the Worker returned an incompatible document boundary footer' };
  }
  const [, lead, note, coverage, reading, tail] = match;
  const expectedNote = payload.source_coverage_note === undefined ? undefined : `\n\n${payload.source_coverage_note}`;
  if (note !== expectedNote) return { error: "the Worker returned an incompatible source coverage note" };
  const cited = payload.citations.map(row => row?.n);
  if (new Set(cited).size !== cited.length || cited.some(n => !Number.isSafeInteger(n) || n < 1 || n > payload.results.length)) {
    return { error: "the Worker's document citation did not identify its numbered result" };
  }
  const markers = new Set([...`${lead}\n${reading}`.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
  if (markers.size !== cited.length || cited.some(n => !markers.has(n))) {
    return { error: "the Worker's document answer and citations did not agree" };
  }
  const normalized = { ...payload, answer: `${lead}\n${reading}${note || ""}\n\n${coverage}\n${tail}` };
  const diagnostic = documentBoundaryDiagnostic(normalized, cited, true);
  if (diagnostic) return { error: diagnostic };
  const flat = value => String(value || '').replace(/\s+/g, ' ').trim();
  const quotes = [...`${lead}\n${reading}`.matchAll(/says: ("(?:\\.|[^"\\])*") \[(\d+)\]/g)];
  if (new Set(quotes.map(quote => Number(quote[2]))).size !== cited.length || quotes.some(quote => {
    try {
      const span = flat(JSON.parse(quote[1]));
      const row = payload.results[Number(quote[2]) - 1];
      return !span || ![row?.snippet, ...(row?.retrieval_excerpts || [])].some(value => {
        const source = flat(value);
        const tokens = [...source.matchAll(/(?:[$€£]\s*|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|NZD|CNY|INR)\s*)?[+−-]?\d[\d,]*(?:\.\d+)?(?:\s*(?:thousand\b|million\b|billion\b|[kmb]\b|e[+-]?\d+|USD\b|EUR\b|GBP\b|dollars?\b|euros?\b|pounds?\b))?/gi)];
        for (let start = source.indexOf(span); start >= 0; start = source.indexOf(span, start + 1)) {
          const end = start + span.length;
          if (tokens.every(m => m.index + m[0].length <= start || m.index >= end ||
              m.index >= start && m.index + m[0].length <= end)) return true;
        }
        return false;
      });
    } catch { return true; }
  })) return { error: "the Worker's provisional document answer was not bound to its source text" };
  return { payload: normalized };
}

/**
 * Refuse a 200-shaped answer whose fields contradict each other.
 *
 * Type checks alone are insufficient here: plausible answer text paired with
 * no candidates, no citations, or an unavailable/error state is not evidence
 * that the reviewed answer path ran. All returned details stay fixed public
 * copy so a malformed older Worker cannot leak provider or private text.
 */
export function answerResponseContractDiagnostic(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "the Worker returned no structured answer response";
  }

  const owns = (field) => Object.prototype.hasOwnProperty.call(payload, field);
  if (payload.mode !== "think" || !owns("answer") ||
      !(payload.answer === null || typeof payload.answer === "string") ||
      !Array.isArray(payload.results) || !Array.isArray(payload.gaps) ||
      !Array.isArray(payload.citations)) {
    return "the Worker returned an incomplete or incompatible answer response";
  }

  const hasTopLevelError = owns("error") && payload.error !== undefined && payload.error !== null;
  const hasStatus = owns("status") && payload.status !== undefined && payload.status !== null;
  if (hasTopLevelError || (hasStatus && !ANSWER_UNAVAILABLE_STATUSES.has(payload.status))) {
    return "the Worker returned an incompatible answer error or status";
  }
  if (owns("evidence_gate") && payload.evidence_gate !== undefined &&
      payload.evidence_gate !== null && !responseObject(payload.evidence_gate)) {
    return "the Worker returned an incomplete or incompatible evidence gate";
  }
  const evidenceGate = responseObject(payload.evidence_gate) ? payload.evidence_gate : null;
  if (payload.answer_contract?.kind === 'identity_clarification') {
    const identity = payload.identity_resolution;
    if (identity?.state !== 'ambiguous' || !['subject','account'].includes(identity.kind) ||
        Object.keys(identity).some(key => !['state','kind','examined_count','choices'].includes(key)) ||
        !Number.isSafeInteger(identity.examined_count) || identity.examined_count < 2 ||
        !Array.isArray(identity.choices) || identity.choices.length < 2 ||
        identity.choices.length > identity.examined_count || new Set(identity.choices).size !== identity.choices.length ||
        identity.choices.some(choice => typeof choice !== 'string' || !choice.trim() || choice.length > 400 || /[\r\n?$€£<>\[\]]/.test(choice))) {
      return 'the Worker returned an incompatible identity clarification';
    }
    // Rebuild the complete no-figure answer. A marker or a question beside
    // arbitrary prose cannot exempt a response from ordinary evidence checks.
    const expected = identityClarificationAnswer(identity);
    if (payload.timing !== undefined && JSON.stringify(projectQueryTiming(payload.timing)) !== JSON.stringify(payload.timing)) return 'the Worker returned invalid timing with an unresolved identity';
    if (Object.keys(payload).some(key => payload[key] !== undefined && key !== 'timing' && !Object.hasOwn(expected,key))) return 'the Worker returned extra content with an unresolved identity';
    for (const field of Object.keys(expected)) {
      if (JSON.stringify(payload[field]) !== JSON.stringify(expected[field])) return 'the Worker returned an incompatible identity clarification';
    }
    if (payload.ledger != null) return 'the Worker attached figures to an unresolved identity';
    return null;
  }
  if (payload.results.some((result) =>
    !responseObject(result) || !nonemptyResponseText(result.chunk_uid) ||
    !(result.title === null || result.title === undefined || typeof result.title === "string") ||
    !(result.source === null || result.source === undefined || typeof result.source === "string"))) {
    return "the Worker returned an incomplete or incompatible candidate result";
  }
  if (evidenceGate && Object.prototype.hasOwnProperty.call(evidenceGate, "partial") &&
      typeof evidenceGate.partial !== "boolean") {
    return "the Worker returned an incomplete or incompatible evidence gate";
  }
  if (evidenceGate && Object.prototype.hasOwnProperty.call(evidenceGate, "error") &&
      !nonemptyResponseText(evidenceGate.error)) {
    return "the Worker returned an incomplete or incompatible evidence gate";
  }
  // These two lines stand above everything else in the answer, in this order.
  payload = withoutPartialLine(withoutTimeLine(payload));
  const evidenceGateHasError = Boolean(evidenceGate) &&
    Object.prototype.hasOwnProperty.call(evidenceGate, "error");

  // The paragraph about saved start times stands above the reading. Check its
  // own shape, then hold the reading below it to the same closed grammar.
  payload = withoutSavedCallNote(payload);
  if (!payload) return "the Worker returned an incompatible saved call note";
  // The line about somebody else's file stands between that and the reading.
  payload = withoutFileOwnerNote(payload);
  if (!payload) return "the Worker returned an incompatible file owner note";
  const normalized = normalizeCoverageReading(payload);
  if (normalized.error) return normalized.error;
  payload = normalized.payload;
  const boundaryTextDiagnostic = documentBoundaryTextDiagnostic(payload);
  if (boundaryTextDiagnostic) return boundaryTextDiagnostic;

  if (payload.money_handoff === true) {
    // Routing guidance reads no bank rows and proves neither a document
    // answer nor model execution. Accept only that distinct, error-free shape;
    // a marker alone must never hide a broken ordinary answer response.
    if (!nonemptyResponseText(payload.answer) ||
        typeof payload.money_tools_available !== "boolean" ||
        payload.results.length !== 0 || payload.citations.length !== 0 || payload.gaps.length !== 0 ||
        owns("answer_error") || evidenceGate || payload.model != null ||
        hasStatus || degradedToken(payload.degraded) !== null) {
      return "the Worker returned an incomplete or incompatible money hand-off";
    }
    return null;
  }

  if (payload.answer === null) {
    // Current document envelopes never use legacy null-answer compatibility,
    // including when an error/status or absent confidence accompanies a rung.
    if (payload.answer_contract?.kind === "document") {
      return "the Worker returned no answer for its document answer contract";
    }
    if (payload.citations.length > 0) {
      return "the Worker returned citations without an answer";
    }
    if (evidenceGate?.supported === true) {
      return "the Worker withheld answer text despite a supported evidence gate";
    }
    if (evidenceGate) {
      const ownsEvidence = Object.prototype.hasOwnProperty.call(evidenceGate, "evidence");
      const normalizedEvidence = ownsEvidence &&
        normalizedEvidenceNumbers(evidenceGate.evidence, payload.results.length);
      const invalidErrorGate = evidenceGateHasError &&
        (evidenceGate.supported !== false || evidenceGate.complete !== false ||
         evidenceGate.partial === true || (ownsEvidence &&
           (!normalizedEvidence || evidenceGate.evidence.length !== 0)));
      const invalidOrdinaryGate = !evidenceGateHasError && !normalizedEvidence;
      if (typeof evidenceGate.supported !== "boolean" ||
          typeof evidenceGate.complete !== "boolean" ||
          evidenceGate.partial === true || invalidErrorGate || invalidOrdinaryGate) {
        return "the Worker returned an incomplete or incompatible evidence gate";
      }
    }
    if (owns("answer_error") && payload.answer_error !== undefined &&
        payload.answer_error !== null && !nonemptyResponseText(payload.answer_error)) {
      return "the Worker returned an incomplete or incompatible answer error";
    }
    return null;
  }

  const answer = payload.answer.trim();
  if (!answer) return "the Worker returned empty answer text instead of null";

  if (payload.answer_contract?.kind === "document") {
    const contract = payload.answer_contract, c = payload.confidence;
    const strings = values => Array.isArray(values) && values.length > 0 && values.every(nonemptyResponseText);
    if (contract.version !== 1 || ![1, 2, 3, 4].includes(contract.rung) ||
        hasStatus || owns("answer_error") || !Number.isInteger(c?.percent) || c.percent < 0 || c.percent > 100 ||
        c.band !== (c.percent >= 90 ? "High" : c.percent >= 70 ? "Medium" : "Low") ||
        !strings(c.basis) || !strings(c.missing) ||
        payload.confidence_text !== ownerConfidenceLine(c) ||
        !/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s.test(answer)) {
      return "the Worker returned an incomplete document answer contract";
    }
    if (contract.rung === 4) {
      return documentBoundaryDiagnostic(payload);
    }
    const prose = answer.split("\n\nCoverage:")[0];
    const markers = new Set([...prose.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1])));
    const cited = new Set();
    const flat = value => String(value || "").replace(/\s+/g, " ").trim();
    for (const citation of payload.citations) {
      const row = payload.results[citation?.n - 1];
      if (!row || !Number.isInteger(citation.n) || cited.has(citation.n) ||
          citation.title !== documentResultTitle(row.title) || citation.source !== String(row.source || "?")) {
        return "the Worker's document citation did not identify its numbered result";
      }
      cited.add(citation.n);
    }
    if (!markers.size || cited.size !== markers.size || [...markers].some(n => !cited.has(n))) {
      return "the Worker's document answer and citations did not agree";
    }
    if (contract.rung === 1) {
      const passageChecked = contract.passage_checked === true && contract.written === true &&
        evidenceGate?.method === "document_passages" && c.percent < 90 &&
        Array.isArray(evidenceGate.evidence) && evidenceGate.evidence.length === cited.size &&
        new Set(evidenceGate.evidence).size === cited.size && evidenceGate.evidence.every(n => cited.has(n));
      const partialPassages = passageChecked && evidenceGate.complete === false && evidenceGate.partial === true;
      if (evidenceGate?.supported !== true || evidenceGateHasError ||
          (evidenceGate.complete !== true && !partialPassages) || (contract.passage_checked === true && !passageChecked)) {
        return "the Worker's approved document draft lacked its evidence check";
      }
    } else {
      const boundaryDiagnostic = documentBoundaryDiagnostic(payload, [...cited], payload.answer_contract.reading_in_coverage === true);
      if (boundaryDiagnostic) return boundaryDiagnostic;
      const quotes = [...prose.matchAll(/says: ("(?:\\.|[^"\\])*") \[(\d+)\]/g)];
      if (c.percent >= 90 || !quotes.length || new Set(quotes.map(m => Number(m[2]))).size !== cited.size ||
          quotes.some(m => {
            try {
              const row = payload.results[Number(m[2]) - 1];
              return ![row?.snippet, ...(row?.retrieval_excerpts || [])].some(span => flat(span).includes(flat(JSON.parse(m[1]))));
            }
            catch { return true; }
          })) return "the Worker's provisional document answer was not bound to its source text";
    }
    return null;
  }

  if (ANSWER_UNAVAILABLE_STATUSES.has(payload.status) ||
      owns("answer_error") ||
      evidenceGateHasError) {
    return "the Worker returned answer text alongside an unavailable or error state";
  }

  if (answerIsRefusal(answer)) {
    if (payload.citations.length > 0 || !evidenceGate ||
        evidenceGate.supported !== false || typeof evidenceGate.complete !== "boolean" ||
        evidenceGate.partial === true ||
        !normalizedEvidenceNumbers(evidenceGate.evidence, payload.results.length)) {
      return "the Worker's refusal contradicted its citation or evidence receipt";
    }
    return null;
  }
  if (payload.results.length === 0) {
    return "the Worker returned a factual answer without candidate evidence";
  }

  const markers = new Set([...answer.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1])));
  const cited = new Map();
  for (const citation of payload.citations) {
    if (!responseObject(citation) || !Number.isInteger(citation.n) ||
        citation.n < 1 || citation.n > payload.results.length ||
        !nonemptyResponseText(citation.title) || !nonemptyResponseText(citation.source) ||
        cited.has(citation.n)) {
      return "the Worker's factual answer and citation evidence did not agree";
    }
    const result = payload.results[citation.n - 1];
    const resultTitle = documentResultTitle(result.title);
    const resultSource = String(result.source || "?");
    if (citation.title !== resultTitle || citation.source !== resultSource) {
      return "the Worker's citation did not identify its numbered candidate result";
    }
    cited.set(citation.n, citation);
  }
  if (!markers.size || !cited.size || markers.size !== cited.size ||
      [...markers].some((n) => !cited.has(n))) {
    return "the Worker's factual answer and citation evidence did not agree";
  }
  if (!evidenceGate || evidenceGate.supported !== true ||
      !Array.isArray(evidenceGate.evidence) ||
      !(evidenceGate.complete === true ||
        (evidenceGate.complete === false && evidenceGate.partial === true)) ||
      (evidenceGate.complete === true && evidenceGate.partial === true)) {
    return "the Worker returned a factual answer its evidence gate did not support";
  }
  const approved = new Set();
  for (const number of evidenceGate.evidence) {
    if (!Number.isInteger(number) || approved.has(number)) {
      return "the Worker's factual answer carried an invalid evidence receipt";
    }
    approved.add(number);
  }
  if (approved.size !== cited.size || [...approved].some((n) => !cited.has(n))) {
    return "the Worker's factual answer and evidence receipt did not agree";
  }
  return null;
}

// A later probe may resolve an honest evidence refusal, but must never hide a
// broken route. Require the complete receipt before spending another question.
function cleanConfiguredWithhold(payload, expectedModel) {
  return !answerResponseContractDiagnostic(payload) && payload.answer === null &&
    payload.model === expectedModel && responseObject(payload.evidence_gate) &&
    payload.evidence_gate.supported === false &&
    !Object.hasOwn(payload.evidence_gate, "error") &&
    !Object.hasOwn(payload.evidence_gate, "unreadable") &&
    !Object.hasOwn(payload, "answer_error") &&
    payload.status !== "search_unavailable" &&
    payload.results.length > 0 &&
    !isRetrievalFailureDegradation(payload.degraded, payload.degraded_reason);
}

// A list of saved mail in the order it came in is not a document/model probe:
// the Worker writes every line of it from the saved times. The sources it
// names must still be its own.
function mailListProbe(payload, screenedSearch = false) {
  const contract = payload?.answer_contract, { answer, results, citations, gaps } = payload ?? {};
  // A saved mail check can account for every hit without releasing
  // a protected message. Keep the coverage warning and reject other gaps.
  const withheld = screenedSearch && payload?.status === 'coverage_incomplete' && !payload.degraded &&
    contract?.read_count === 0 && Array.isArray(gaps) &&
    gaps.some(gap => gap?.type === 'gmail_receipt_withheld') &&
    gaps.every(gap => ['gmail_receipt_withheld', 'sensitive_documents_withheld', 'history_unproven'].includes(gap?.type));
  if (contract?.kind !== 'document' || contract.saved_mail !== true || payload.mode !== 'think' ||
      payload.model || payload.answer_error || payload.error || (payload.status && !withheld) ||
      !Array.isArray(results) || !Array.isArray(citations) || !Array.isArray(gaps) ||
      typeof answer !== 'string' || !/^\S.*Coverage: .*Missing or counted twice: .*Estimates: .*How to check: /s.test(answer)) return false;
  const named = new Set([...answer.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
  return named.size === citations.length && citations.every(citation => named.has(citation?.n) &&
    citation.title === documentResultTitle(results[citation.n - 1]?.title));
}

// A deterministic bank reading is not a document/model probe. Continue to a
// saved document question; if all probes are bank readings, retain a warning
// rather than claiming the configured answer model or document gate ran.
function ledgerAnswerProbe(payload) {
  return mailListProbe(payload) || responseObject(payload) && payload.mode === 'think' &&
    !documentBoundaryTextDiagnostic(payload) &&
    nonemptyResponseText(payload.answer) && responseObject(payload.ledger) &&
    nonemptyResponseText(payload.ledger.kind) && !payload.model && !payload.answer_error && !payload.error &&
    !payload.status && Array.isArray(payload.results) && payload.results.length === 0 &&
    Array.isArray(payload.citations) && Array.isArray(payload.gaps) &&
    responseObject(payload.evidence_gate) && typeof payload.evidence_gate.supported === 'boolean' &&
    typeof payload.evidence_gate.complete === 'boolean';
}

/**
 * Name the exact stage that left `/api/rag/think` without an answer.
 *
 * A null answer is not one condition. It can mean retrieval was unavailable,
 * declared source coverage is still incomplete, the evidence verifier refused
 * an unsupported draft, or the answer model itself returned nothing. Those
 * states require different next actions, and collapsing them into "unknown"
 * made a live acceptance warning impossible to investigate.
 *
 * Only bounded, already-public response fields enter the detail. Provider
 * errors are sanitized by the Worker before this function sees them.
 */
export function answerUnavailableDiagnostic(payload) {
  const contractDiagnostic = answerResponseContractDiagnostic(payload);
  if (contractDiagnostic) {
    return {
      stage: "response_contract",
      detail: contractDiagnostic,
    };
  }
  if (payload.money_handoff === true) {
    return {
      stage: "money_handoff",
      detail: "money routing guidance received; bank figures, answer-model execution, and document citations were not verified by this probe",
    };
  }

  const results = payload.results;
  const gaps = payload.gaps;
  const evidenceGate = payload.evidence_gate && typeof payload.evidence_gate === "object" &&
    !Array.isArray(payload.evidence_gate)
    ? payload.evidence_gate
    : null;

  if (payload.status === "search_unavailable" ||
      (results.length === 0 && payload.degraded)) {
    return {
      stage: "retrieval",
      detail: "search was incomplete, so no absence claim was accepted",
    };
  }

  if (evidenceGate?.error || (evidenceGate && Object.hasOwn(evidenceGate, "unreadable"))) {
    return {
      stage: "answer_verification",
      // Modern Workers emit a fixed public token here, but an acceptance
      // runner can be newer than the Worker it probes. Never carry an older
      // raw verifier/provider error into the local report.
      detail: "the evidence verifier was unavailable; no answer was accepted",
    };
  }

  if (payload.answer_error) {
    return {
      stage: "answer_model",
      detail: safeAnswerErrorText(payload.answer_error),
    };
  }
  if (evidenceGate && (evidenceGate.supported === false || evidenceGate.complete === false)) {
    return {
      stage: "answer_verification_refused",
      // The verifier reason is model-generated from the private question,
      // draft, and citations. It is diagnostic evidence, not public copy.
      detail: evidenceGate.supported === false
        ? "the generated draft was not accepted because its cited evidence did not support it"
        : "the generated draft was not accepted because it did not cover the complete question",
    };
  }

  const coverageGap = gaps.find((gap) =>
    gap && typeof gap === "object" && ["coverage_stale", "coverage_unavailable"].includes(gap.type)
  );
  if (payload.status === "coverage_incomplete" || coverageGap) {
    return {
      stage: "source_coverage",
      detail: "one or more declared sources are not yet proven complete",
    };
  }

  if (results.length === 0) {
    return {
      stage: "retrieval",
      detail: "search completed but returned no candidate evidence for the probe",
    };
  }

  if (payload.model) {
    return {
      stage: "answer_model",
      detail: `the configured answer model returned no answer text from ${results.length} candidate result(s)`,
    };
  }

  return {
    stage: "answer_model_dispatch",
    detail: `${results.length} candidate result(s) were present, but the Worker reported neither a model nor an answer error`,
  };
}

/**
 * Accept only the credential scanner's production refusal contract.
 *
 * A bare 422 can be a validation error, and a response that merely contains
 * the word "refused" can come from a proxy or an unrelated guard. Neither is
 * proof that credential-shaped content was recognized before storage.
 */
export function credentialGateRefusalVerdict({ status, text }) {
  if (status !== 422) return { accepted: false, reason: `expected HTTP 422, received ${status}` };
  let payload;
  try {
    payload = JSON.parse(String(text || ""));
  } catch {
    return { accepted: false, reason: "HTTP 422 did not carry JSON" };
  }
  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return { accepted: false, reason: "HTTP 422 did not carry an error object" };
  }
  if (payload.error !== CREDENTIAL_GATE_ERROR) {
    return { accepted: false, reason: "HTTP 422 was not the credential-gate error" };
  }
  if (!Array.isArray(payload.labels) || !payload.labels.includes("cloudflare_token_new")) {
    return { accepted: false, reason: "credential-gate response did not name the canary provider" };
  }
  if (payload.detail !== CREDENTIAL_GATE_DETAIL) {
    return { accepted: false, reason: "credential-gate response did not confirm that nothing was written" };
  }
  return { accepted: true, reason: "structured credential refusal confirmed" };
}

/**
 * States the Worker reports for a source that WAS expected to keep itself
 * current and has not. Each one is a FAILURE, not a warning: a client reading
 * a green acceptance report is being told their brain is current, and a source
 * in one of these states makes that sentence false.
 */
const stoppedUpdating = (s) => sourceNeedsYou(s.state, s.expected_every_days !== null);

/** One sentence a person can act on at 9pm, per dead state. */
const FRESHNESS_SENTENCE = {
  stale: (s) =>
    `last read ${s.days_since_ingest ?? "?"} day(s) ago but expected to refresh about every ` +
    `${s.expected_every_days ?? "?"} day(s); anything added since is not in the brain`,
  broken: (s) => s.reason || "the last sync failed",
  review: () => "the source is held for review and is not current",
  needs_you: () => "its sign-in ended, so nothing new comes in until somebody signs in again",
  never_synced: () =>
    "expected to refresh but has never completed a sync, so its contents may be missing entirely",
};

const shortLabel = (s) =>
  s.state === "stale" && Number.isFinite(Number(s.days_since_ingest))
    ? `${s.name} (${s.days_since_ingest}d)`
    : s.name;

/**
 * Judge freshness PER SOURCE, against what each source was actually expected
 * to do.
 *
 * This replaces a check that took the newest ingest timestamp across every
 * source and called the whole corpus fresh if that single value was recent. On
 * any install with one fast source — message capture runs every minute — that
 * check passed forever, including while the client's most important corpus had
 * been dead for months. It was a corpus-wide claim supported by one source.
 *
 * The expectation itself is NOT reinvented here. `/api/admin/brain/freshness`
 * already owns it: a schedule is recorded when a connector's scheduler is
 * installed, a source with no expectation is never called stale because it was
 * never going to update, and a source we cannot reach on our own reads
 * "manual" rather than being blamed for a limit of the architecture. Deriving a
 * second notion of staleness in the test would let the acceptance report and
 * `brain sources` disagree about the same install, and the client would have no
 * way to tell which one was lying.
 *
 * Returns records rather than recording them, so the judgement is testable
 * without a Worker.
 */
export function freshnessVerdicts({ ok, status, payload, expectedBackend = "d1" } = {}) {
  const HEADLINE = "every source expected to refresh is current";

  // A check that cannot run says so. It never passes.
  if (String(expectedBackend || "").toLowerCase() !== "d1") {
    return [{
      name: HEADLINE,
      status: SKIP,
      detail:
        `per-source freshness is implemented for the d1 backend and this install declares ` +
        `${expectedBackend || "no"} storage, so no freshness claim is made either way`,
    }];
  }
  if (!ok) {
    return [{
      name: HEADLINE,
      status: FAIL,
      detail:
        `the freshness endpoint did not answer (HTTP ${status ?? "?"}). Freshness is UNVERIFIED: ` +
        `this install cannot tell you whether any source has stopped updating. Upgrade the ` +
        `Worker, then re-run.`,
    }];
  }
  if (payload?.unavailable) {
    return [{
      name: HEADLINE,
      status: FAIL,
      detail: "the Worker could not read its sources table, so no source's freshness could be checked",
    }];
  }
  const sources = Array.isArray(payload?.sources) ? payload.sources : null;
  if (!sources) {
    return [{
      name: HEADLINE,
      status: FAIL,
      detail: "the freshness endpoint returned no per-source list, so freshness is unverified",
    }];
  }
  if (!sources.length) {
    return [{
      name: HEADLINE,
      status: WARN,
      detail:
        "no sources are registered in this install, so nothing here can be judged fresh or stale. " +
        "Register the corpora with `brain sources <manifest> --add <name>`.",
    }];
  }

  const dead = sources.filter(stoppedUpdating);
  // Without a schedule nothing is late, also when its last load stopped part way.
  const unscheduled = sources.filter((s) => s.state === "unscheduled" || (s.state === "stale" && !stoppedUpdating(s)));
  const manual = sources.filter((s) => s.state === "manual");
  const indexing = sources.filter((s) => s.state === "indexing");
  const current = sources.filter((s) => s.state === "ok");
  const judged = dead.length + current.length + indexing.length;

  const aside = [
    unscheduled.length ? `${unscheduled.length} unscheduled` : null,
    manual.length ? `${manual.length} loaded by hand and never judged stale` : null,
    indexing.length ? `${indexing.length} mid-sync` : null,
  ].filter(Boolean);

  // "0 of 0 current" is a vacuous green, and a vacuous green is the same lie
  // in a smaller font. When nothing in the install is expected to refresh, say
  // that instead of reporting a perfect score over an empty set.
  const headline = judged === 0
    ? {
        name: HEADLINE,
        status: WARN,
        detail:
          `no source in this install is expected to refresh, so nothing here is being kept ` +
          `current${aside.length ? ` (${aside.join("; ")})` : ""}`,
      }
    : {
        name: HEADLINE,
        status: dead.length ? FAIL : PASS,
        detail: dead.length
          ? `${dead.length} of ${judged} scheduled source(s) have stopped updating: ` +
            `${dead.map(shortLabel).join(", ")}` +
            (aside.length ? ` (${aside.join("; ")})` : "")
          : `${current.length + indexing.length} of ${judged} scheduled source(s) current` +
            (aside.length ? ` (${aside.join("; ")})` : ""),
      };
  const out = [headline];

  // One line per source that is not current, because "something is stale" is
  // not something anyone can act on.
  for (const s of dead) {
    out.push({
      name: `freshness: ${s.name}`,
      status: FAIL,
      detail: `${String(s.state).toUpperCase().replace(/_/g, " ")} — ` +
        `${(FRESHNESS_SENTENCE[s.state] || (() => s.state))(s)}`,
    });
  }
  // Not a failure and not a pass. Nothing on this machine refreshes this
  // source, which is the honest state on a platform where the product installs
  // no scheduler at all, and it must be visible rather than quietly green.
  for (const s of unscheduled) {
    out.push({
      name: `freshness: ${s.name}`,
      status: WARN,
      detail:
        "NO REFRESH IS SCHEDULED. It can be refreshed automatically but nothing on this " +
        "install does, so it will not update until a schedule is set, and no staleness " +
        "claim is made about it either way.",
    });
  }
  return out;
}

/**
 * How long acceptance waits out a transient retrieval failure before failing.
 *
 * Measured on 2026-09-17 against a 192,082-document / 1,700,842-chunk brain
 * whose vector projection was verified complete (expected_vectors ==
 * actual_vectors, backlog 0). Sustained or concurrent request streams saturate
 * D1, which is single-threaded per database, and the Worker then fast-fails:
 * 246-606 ms, `degraded: "retrieval"`, `degraded_reason:
 * "keyword-and-vector-query-failed"`, `status: "search_unavailable"`. Healthy
 * calls on the same brain cost 2.5-17.3 s. The failures are POSITIONAL, not
 * probe-bound: three failing runs that morning hit three different probe sets,
 * and the only constant was position at the tail of a sustained run. Run alone,
 * the same fifteen saved probes passed 15/15, twice.
 *
 * The acceptance suite runs those fifteen probes back-to-back immediately after
 * activation inside `brain update`, which is the most sustained sequence the
 * brain ever sees, and it produced a false FAIL twice that day on a brain that
 * was healthy. That false FAIL stops the update in front of the customer.
 *
 * Two properties are load-bearing and neither is negotiable:
 *
 *  - SPACED. A deliberate four-way burst went healthy -> partial -> total
 *    fast-fail in three rounds over ~50 s. Retrying immediately into a
 *    saturated D1 fails too, and adds to the load that caused the failure.
 *  - SEQUENTIAL. One call at a time, one probe at a time. Concurrency is the
 *    thing being worked around; a parallel retry would recreate it.
 *
 * The budget is fixed, and it is sized to the ONE recovery interval anyone has
 * actually measured. A301BB4-DECISION-2026-09-17 §4 condition 1: burst round 3
 * fast-failed 4/4 at 249-383 ms, and "60 s is empirically sufficient (r2 tail ->
 * r3 fully clean)". A 30 s per-probe ceiling is therefore below the only
 * interval the retry was built to cover, and would give up exactly one attempt
 * short of the evidence. Four attempts 15 s apart spans that 60 s and keeps the
 * spacing well clear of the tight-loop failure mode.
 *
 * Anything longer than that is a real fault and must still FAIL, because "wait
 * long enough and it turns green" is how a tolerance becomes a cover-up.
 *
 * THE WORST CASE, stated honestly, because the first version of this comment
 * understated it by counting only the sleeping. Two things are bounded here and
 * only one of them is sleep:
 *
 *  - SLEEPING is capped by `tierBudgetMs` at 240 s across the whole tier.
 *  - EXTRA REQUESTS are capped at tierBudgetMs / spacingMs = 16, because every
 *    retry costs one full spacing interval out of the same tier budget. Each of
 *    those requests is itself a live call that can take as long as a healthy
 *    call took on the measured brain: 2.5-17.3 s (§1(b)).
 *
 * So the true ceiling is 240 s of sleeping + 16 x 17.3 s = ~277 s of requests,
 * about 8.6 minutes added to an install. The realistic figure is far smaller,
 * and it is the one this is designed around: a retry only fires because D1 is
 * fast-failing, and a fast-fail costs 246-606 ms, so 240 s of sleeping + 16 x
 * 0.6 s = ~10 s of requests, a little over 4 minutes. The 8.6 minute number is
 * the case where every retried call is slow AND still wrong, which is a brain
 * that is going to FAIL anyway.
 */
export const RETRIEVAL_RETRY_DEFAULTS = Object.freeze({
  /** Retries after the first attempt, per probe. */
  attempts: 4,
  /** Wait between attempts. Spaced, never immediate. */
  spacingMs: 15_000,
  /** Ceiling on waiting for ONE probe: 4 x 15 s, spanning the measured 60 s. */
  probeBudgetMs: 60_000,
  /** Ceiling on waiting across the WHOLE tier, however many probes there are. */
  tierBudgetMs: 240_000,
});

/**
 * Waiting budget shared by every probe in one tier.
 *
 * Counts time spent WAITING, not wall clock, so the budget is exactly the
 * arithmetic the policy above describes and a test with an injected sleep
 * observes it directly instead of racing a timer. Fifteen probes cannot turn
 * into fifteen separate half-minutes of hope: the tier ceiling binds first.
 */
export function retrievalRetryBudget(policy = RETRIEVAL_RETRY_DEFAULTS) {
  let tierSpent = 0;
  return {
    get tierSpentMs() { return tierSpent; },
    probe() {
      let probeSpent = 0;
      return {
        get spentMs() { return probeSpent; },
        allows(ms) {
          return probeSpent + ms <= policy.probeBudgetMs && tierSpent + ms <= policy.tierBudgetMs;
        },
        take(ms) { probeSpent += ms; tierSpent += ms; },
      };
    },
  };
}

/**
 * "; recovered after 2 retries" / "; still degraded after 4 retries" /
 * "; still empty after 4 retries".
 *
 * `outcome` is explicit rather than a boolean pair because the three endings
 * are three different findings. A probe that came back empty from a Worker
 * that reported NO degradation did not stay degraded -- it stayed empty, and
 * saying "still degraded" there invents a Worker report that never happened.
 */
function retryNote(retries, outcome) {
  if (!retries) return "";
  const plural = retries === 1 ? "retry" : "retries";
  const ending = outcome === "recovered"
    ? "recovered"
    : outcome === "empty" ? "still empty" : "still degraded";
  return `; ${ending} after ${retries} ${plural}`;
}

/**
 * Every `degraded` token the Worker can put on the wire, classified.
 *
 * This table exists because "any non-null `degraded`" is not the same question
 * as "did semantic retrieval fail", and conflating them is a false-FAIL source.
 * The Worker emits six distinct tokens from two sites -- `store-d1.js` (the D1
 * backend, five tokens) and `store.js` (the legacy Supabase backend, two) --
 * and most of them describe a state that is expected, deliberate, or simply not
 * about the vector path at all. Failing acceptance on `scoped-vector`, which
 * means "an exact-document scope was applied so the unscoped index was
 * deliberately not queried", would fail a brain for behaving correctly.
 *
 * So only the tokens that mean a retrieval path FAILED are counted, and that
 * set is exactly what commit a301bb4 counted (`vector`) plus the one token
 * added since to name the worse case explicitly (`retrieval`).
 *
 * `vector` is kept a failure even though two of its three reasons
 * (`projection-incomplete`, `entity-vector-authority-unindexed`) are ordinary
 * states of a young or entity-filtered brain: that is the behaviour a301bb4
 * shipped and this change is not the place to narrow it. The reason rides the
 * detail text either way, so the reader can tell which one they have.
 *
 * `test/acceptance-verdict.test.mjs` pins these keys against the Worker source,
 * so another token cannot silently become either a failure or a benign state.
 */
export const RETRIEVAL_FAILURE_DEGRADED = Object.freeze({
  vector: "the vector modality did not serve this request",
  retrieval: "both keyword and vector retrieval failed",
});

/** Expected states; bounded-keyword additionally requires its completion reason. */
export const EXPECTED_DEGRADED = Object.freeze({
  "bounded-keyword": "bounded keyword recovery completed with partial search coverage; its reason must prove completion",
  fts: "keyword search was unavailable; the semantic modality still ran",
  "scoped-vector": "a document or zone scope was applied, so the unscoped semantic index was deliberately not queried",
  "no-embedding": "the embedding model did not answer, so this request was keyword-only",
  "document-access-unavailable": "the legacy Supabase backend cannot serve a scoped request",
});

/** The whole vocabulary, token -> "failure" | "expected". Pinned by test. */
export const DEGRADED_CLASSIFICATION = Object.freeze({
  ...Object.fromEntries(Object.keys(RETRIEVAL_FAILURE_DEGRADED).map((k) => [k, "failure"])),
  ...Object.fromEntries(Object.keys(EXPECTED_DEGRADED).map((k) => [k, "expected"])),
});

/** The wire value as a bounded token, or null when nothing was reported. */
export function degradedToken(value) {
  if (value === null || value === undefined || value === false) return null;
  const token = String(value).trim().slice(0, 40);
  return token || null;
}

/**
 * Did semantic retrieval actually fail?
 *
 * An unknown token answers NO. A token this file has never seen is a Worker
 * change, and the honest response to a Worker change is a failing pin test in
 * development, not a FAIL invented in front of a customer during an install.
 */
export function isRetrievalFailureDegradation(value, reason) {
  const token = degradedToken(value);
  // This token covers both a completed partial reading and failed recovery.
  // Without exact completion proof, acceptance must not certify retrieval.
  if (token === "bounded-keyword") return reason !== "bounded-keyword-recovery";
  return token !== null && DEGRADED_CLASSIFICATION[token] === "failure";
}

/**
 * What the WORKER said about a search it could not complete, or null.
 *
 * The text this replaces asserted a cause acceptance never measured. It counted
 * `degraded === "vector"` and then blamed an empty vector index — provably the
 * one condition that CANNOT produce that value, because `searchVector` returns
 * `[]` on an empty Vectorize result without setting `vectorFailed`, so an empty
 * index degrades nothing. Meanwhile the real reasons (`projection-incomplete`,
 * `vector-query-failed`, `keyword-and-vector-query-failed`) already ride the
 * wire as `degraded_reason`, beside `status`, and were simply never read.
 *
 * So: report the Worker's own vocabulary, verbatim and bounded. These are fixed
 * tokens from `retrieval-status.js`, not free text, and slicing keeps a future
 * one from turning a check detail into a payload.
 */
export function workerDegradationDetail(json) {
  const token = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
  const degraded = json?.degraded === null || json?.degraded === undefined || json?.degraded === false
    ? ""
    : token(String(json.degraded), 40);
  const status = token(json?.status, 40);
  const reason = token(json?.degraded_reason, 80);
  const head = status || degraded;
  if (head && reason) return `${head}: ${reason}`;
  return head || reason || null;
}

/**
 * The Worker's `status` alone, bounded the same way.
 *
 * Needed on the one path where there is no degradation to describe: a response
 * that returned zero rows and reported no `degraded` field at all. That shape
 * is healthy in structure -- `coverage_incomplete` with no degradation is the
 * ordinary state of a brain whose declared source history is partial -- and the
 * detail has to say what the Worker actually said rather than borrowing the
 * vocabulary of a degradation that was never reported.
 */
export function workerStatusToken(json) {
  const status = typeof json?.status === "string" ? json.status.trim().slice(0, 40) : "";
  return status || null;
}

export class Acceptance {
  constructor({
    base, adminKey, manifest, expectVersion = null, fetchImpl = fetch, tolerateStaleSources = false,
    sleepImpl = null, retrievalRetry = null, deferInstallVersionCheck = false, versionReadbackAfterAcceptance = false,
    priorCorpusHadDocuments = false,
    emptyCorpusVerified = true,
    transientRetrievalAsWarnings = false, checkerReasonAsWarning = false,
    proveFirstReads = false, signal,
  }) {
    this.base = String(base).replace(/\/+$/, "");
    this.key = adminKey;
    this.m = manifest || {};
    this.fetch = signal ? (url, init = {}) => {
      signal.throwIfAborted();
      return fetchImpl(url, {...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal});
    } : fetchImpl;
    this.signal = signal;
    this.expectVersion = expectVersion;
    this.deferInstallVersionCheck = deferInstallVersionCheck;
    this.versionReadbackAfterAcceptance = versionReadbackAfterAcceptance;
    this.priorCorpusHadDocuments = priorCorpusHadDocuments === true;
    this.emptyCorpusVerified = emptyCorpusVerified === true;
    this.transientRetrievalAsWarnings = transientRetrievalAsWarnings === true;
    this.checkerReasonAsWarning = checkerReasonAsWarning === true;
    this.proveFirstReads = proveFirstReads === true;
    // Freshness is a fact about a SOURCE, not about the brain or a release.
    // An update runs this suite after the new code is already live, and a
    // Google grant that lapsed last week made every such update report
    // UPGRADE_FAILED and leave the version stamp unrecorded. The update asks
    // for stale sources as warnings; a standalone `brain test` keeps them as
    // failures, because there the question is "is this brain proven".
    this.tolerateStaleSources = tolerateStaleSources === true;
    this.results = [];
    // The first failed tier and an intentional early stop are different facts.
    // Tier 2+ failures stay recorded while the independent later tiers run.
    this.tierFailed = null;
    this.stoppedAtTier = null;
    // Capabilities the run could not exercise at all. A skip inside a tier is
    // a detail; a whole capability going untested changes what "passed" means,
    // so the summary carries it and the verdict has to say it.
    this.untested = [];
    // Injectable so the retry tests are arithmetic rather than minutes of real
    // waiting. Nothing else in this suite sleeps.
    this.sleep = sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retrievalRetry = Object.freeze({ ...RETRIEVAL_RETRY_DEFAULTS, ...(retrievalRetry || {}) });
  }

  /**
   * Run one retrieval probe, repeating it only while it is still failing and
   * only while the budget allows. Strictly sequential: one call in flight at a
   * time, and the next probe does not start until this one is finished.
   *
   * `run` returns { failing, value }. The retry changes nothing about what
   * counts as a pass — the LAST attempt is judged exactly as the only attempt
   * was before this existed — so a probe that never recovers fails identically
   * to today, with the same check name and the same status.
   */
  async retryTransientProbe(budget, run) {
    const spend = budget.probe();
    const attempt = async () => {
      try { return await run(); }
      catch (error) {
        if (!transientProbeError(error)) throw error;
        return { failing: true, error };
      }
    };
    let outcome = await attempt();
    let retries = 0;
    while (
      outcome.failing &&
      retries < this.retrievalRetry.attempts &&
      spend.allows(this.retrievalRetry.spacingMs)
    ) {
      spend.take(this.retrievalRetry.spacingMs);
      await this.sleep(this.retrievalRetry.spacingMs);
      outcome = await attempt();
      retries += 1;
    }
    if (outcome.error) throw outcome.error;
    return { ...outcome, retries, waitedMs: spend.spentMs, recovered: retries > 0 && !outcome.failing };
  }

  static isFreshnessCheck(name) {
    return name === "every source expected to refresh is current" || String(name).startsWith("freshness: ");
  }

  record(tier, name, status, detail, diagnostic) {
    let downgraded = false;
    if (status === FAIL && this.tolerateStaleSources && Acceptance.isFreshnessCheck(name)) {
      status = WARN;
      downgraded = true;
    }
    const rollout = checkDecision('acceptance', name, status);
    status = rollout.status;
    this.results.push({ tier, name, ...rollout, detail, ...(downgraded ? { downgraded } : {}),
      ...(diagnostic ? { diagnostic } : {}) });
    if (status === FAIL && this.tierFailed === null) this.tierFailed = tier;
    return status;
  }

  async request(path, { auth = true, method = "GET", body, signal } = {}) {
    const init = {
      method,
      // A cold read must finish or enter the existing bounded retry policy.
      signal: AbortSignal.timeout(60_000),
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    };
    const res = auth
      ? await fetchBrainWithAdminKey(this.fetch, this.base + path, init, () => this.key)
      : await this.fetch(this.base + path, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON is itself a finding */
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  async get(path, options = {}) {
    return this.request(path, options);
  }

  async post(path, body, options = {}) {
    return this.request(path, { ...options, method: "POST", body });
  }

  async proveUpdateReads() {
    const budget = retrievalRetryBudget(this.retrievalRetry);
    const check = async (name, path, body, passed) => {
      const result = await this.retryTransientProbe(budget, async () => {
        try {
          const response = await this.post(path, body, { signal: AbortSignal.timeout(15_000) });
          const value = response.status === 200 && passed(response.json);
          return { value, failing: !value && (response.status === 200 || response.status === 429 || response.status >= 500) };
        } catch {
          return { value: false, failing: true };
        }
      });
      this.record(3, name, result.value ? PASS : FAIL,
        result.value ? "completed" : "did not complete within the update's retry window");
    };
    // This reads the finance table without returning any account fields. An
    // empty table is a valid money read on a Brain with no bank connection.
    await check("money read after update", "/api/admin/brain/money-query",
      { sql: "SELECT 1 AS update_probe FROM fin_accounts LIMIT 1", max_rows: 1 },
      json => json && !json.code && !json.error && !json.truncated && Array.isArray(json.rows) &&
        json.row_count === json.rows.length && json.rows.length <= 1 && json.rows.every(row => row.update_probe === 1));
    await check("search after update", "/api/rag/unified",
      { q: PUBLIC_INSTALL_SMOKE_TITLE, limit: 1, rerank: 0 },
      json => json && Array.isArray(json.results) && !json.error && json.status !== "search_unavailable" &&
        !degradedToken(json.degraded) && !json.degraded_reason &&
        !json.gaps?.some(gap => gap?.type === "coverage_unavailable"));
  }

  /* ------------------------------------------------------- tier 1: reach */

  async tierReach() {
    const t = 1;
    try {
      const h = await this.get("/health", { auth: false });
      if (!h.ok) return this.record(t, "health responds", FAIL, `HTTP ${h.status}`);
      const observedVersion = h.json?.version ?? null;
      this.observedVersion = observedVersion;
      if (this.expectVersion && observedVersion !== this.expectVersion) {
        return this.record(
          t,
          "health responds",
          FAIL,
          `expected version ${this.expectVersion}, received ${observedVersion || "none"}`,
        );
      }
      this.record(t, "health responds", PASS, `version ${observedVersion ?? "?"}`);
    } catch (e) {
      return this.record(t, "health responds", FAIL, e.message);
    }

    // Auth must actually be enforced. An install that answers without a key is
    // a public copy of the client's private records, which is the single worst
    // outcome this system can produce.
    const noKey = await this.post("/api/rag/unified", { q: "test" }, { auth: false });
    this.record(
      t,
      "unauthenticated request is refused",
      noKey.status === 401 ? PASS : FAIL,
      `HTTP ${noKey.status}${noKey.status !== 401 ? " — THE BRAIN IS ANSWERING WITHOUT A KEY" : ""}`
    );

    const badKey = await fetchBrainWithAdminKey(this.fetch, `${this.base}/api/rag/unified`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "test" }),
    }, () => "definitely-not-the-key");
    this.record(
      t,
      "wrong key is refused",
      badKey.status === 401 ? PASS : FAIL,
      `HTTP ${badKey.status}`
    );

    const good = await this.get("/api/admin/brain/documents");
    this.record(t, "correct key is accepted", good.ok ? PASS : FAIL, `HTTP ${good.status}`);
  }

  /* -------------------------------------------------------- tier 2: data */

  async tierData() {
    const t = 2;
    const docs = await this.get("/api/admin/brain/documents");
    if (!docs.ok) return this.record(t, "corpus summary", FAIL, `HTTP ${docs.status}`);

    const expectedBackend = String(
      this.m.infrastructure?.cloudflare?.storage || "d1",
    ).trim().toLowerCase();
    const rows = docs.json?.rows;
    const informational = docs.json?.summary?.status === "informational";
    // Missing or malformed inventory is never evidence of an empty install.
    if (!Array.isArray(rows) || rows.some(row => !row || (informational
      ? typeof row.has_documents !== "boolean"
      : row.total === null || row.total === undefined ||
        !["number", "string"].includes(typeof row.total) ||
        (typeof row.total === "string" && !/^\d+$/u.test(row.total)) ||
        !Number.isSafeInteger(Number(row.total)) || Number(row.total) < 0))) {
      return this.record(t, "corpus summary", FAIL, "the Worker did not provide a valid document inventory");
    }
    const total = informational
      ? null
      : rows.reduce((a, r) => a + Number(r.total || 0), 0);
    const hasDocuments = informational
      ? rows.some((row) => row?.has_documents === true)
      : total > 0;
    this.corpusHasDocuments = expectedBackend === "d1" ? hasDocuments : undefined;
    this.record(
      t,
      "corpus is not empty",
      hasDocuments ? PASS : this.priorCorpusHadDocuments || !this.emptyCorpusVerified || expectedBackend !== "d1" ? FAIL : WARN,
      !hasDocuments
        ? this.priorCorpusHadDocuments
          ? "Previously saved documents are now missing. Possible data loss; keep the recovery checkpoint and investigate before loading more documents."
          : expectedBackend !== "d1"
            ? "No documents were verified in the configured storage backend."
            : !this.emptyCorpusVerified
              ? "Document writes were not verified quiet during update; an empty inventory cannot be certified. Keep the recovery checkpoint and verify the writer state before retrying."
              : "No documents saved yet; nothing to check yet. Load the first documents, then verify retrieval with a citation."
        : informational
        ? `${rows.length} source type(s); exact size is not counted on large Brains; run \`brain report\` for the full count`
        : `${total} document(s) across ${rows.length} source type(s)`
    );

    const unembedded = informational
      ? Number(docs.json?.vector_backlog?.pending)
      : rows.reduce(
        (a, r) => a + (Number(r.total || 0) - Number(r.embedded || 0)),
        0
      );
    const unembeddedLabel = docs.json?.vector_backlog?.pending_is_capped === true
      ? "10,000+"
      : String(unembedded);
    // A backlog is normal mid-ingest; a large one means the embedder is stuck,
    // and the symptom a user sees is simply "search does not find my document".
    this.record(
      t,
      "embedding backlog is small",
      Number.isSafeInteger(unembedded) && unembedded >= 0
        ? unembedded === 0 ? PASS : unembedded < 1000 ? WARN : FAIL
        : FAIL,
      Number.isSafeInteger(unembedded) && unembedded >= 0
        ? `${unembeddedLabel} vector operation(s) awaiting visibility`
        : "the exact vector backlog was unavailable"
    );

    // D1 is the product default everywhere else (setup, update, and health).
    // Do not let an endpoint choose its own expected backend here: a misbound
    // Supabase Worker could otherwise make a manifest with omitted storage
    // silently skip every exact Vectorize readiness check.
    const actualBackend = String(docs.json?.backend || "").trim().toLowerCase();
    this.record(
      t,
      "storage backend matches manifest",
      actualBackend === expectedBackend ? PASS : FAIL,
      `expected ${expectedBackend || "an explicit backend"}, received ${actualBackend || "none"}`,
    );
    if (expectedBackend === "d1") {
      const readiness = docs.json?.vector_readiness;
      const valid = readiness && typeof readiness === "object" && !Array.isArray(readiness) &&
        !Object.hasOwn(readiness, "error") && typeof readiness.ready === "boolean" &&
        Number.isSafeInteger(readiness.expected_vectors) && readiness.expected_vectors >= 0 &&
        Number.isSafeInteger(readiness.actual_vectors) && readiness.actual_vectors >= 0 &&
        Number.isSafeInteger(readiness.pending) && readiness.pending >= 0 &&
        Number.isSafeInteger(readiness.submitted) && readiness.submitted >= 0 &&
        readiness.submitted <= readiness.pending;
      const ready = valid && readiness.ready === true && readiness.pending === 0 &&
        readiness.submitted === 0 && readiness.actual_vectors === readiness.expected_vectors &&
        (hasDocuments || readiness.expected_vectors === 0);
      // Query availability does not certify full projection. Only the update
      // path may carry this measured, small backlog as an explicit warning;
      // standalone exact acceptance and health retain their original gate.
      const catchingUp = this.transientRetrievalAsWarnings && valid && hasDocuments &&
        readiness.query_ready === true && projectionQueryCatchupEligible(readiness);
      const readinessPendingLabel = readiness?.pending_is_capped === true
        ? "10,000+"
        : String(readiness?.pending);
      this.record(
        t,
        "semantic index is query-ready",
        ready ? PASS : catchingUp ? WARN : FAIL,
        valid
          ? `${readiness.actual_vectors}/${readiness.expected_vectors} vector(s), ${readinessPendingLabel} operation(s) pending` +
            (ready ? "" : `; ${readiness.action || "run brain drain, then brain diagnose"}`)
          : "the Worker did not provide a valid Vectorize visibility receipt",
      );
    }

    // Freshness is a PER-SOURCE claim and never a corpus-wide one. Ask the
    // Worker's expectation-aware surface rather than re-deriving staleness
    // here, so this check and `brain sources` can never disagree about which
    // source is dead.
    const freshness = await this.get("/api/admin/brain/freshness");
    if (freshness.ok && !freshness.json?.unavailable && Array.isArray(freshness.json?.sources)) {
      this.sources = freshness.json.sources;
    }
    for (const verdict of freshnessVerdicts({
      ok: freshness.ok,
      status: freshness.status,
      payload: freshness.json,
      expectedBackend,
    })) {
      this.record(t, verdict.name, verdict.status, verdict.detail);
    }
  }

  /* ---------------------------------- tier 3: optional owner-question checks */

  async tierRetrieval(probes) {
    const t = 3;
    // Saved owner questions are an optional regression aid. Setup and handoff
    // do not depend on the owner preparing a question list: the technician
    // proves one real item separately through accepted, stored with provenance,
    // projected, and query-visible with citation. When questions are present,
    // keep exercising the full retrieval and answer contracts below.
    const savedQuestions = Array.isArray(probes)
      ? probes.filter((question) => String(question || "").trim())
      : [];
    if (!savedQuestions.length || this.corpusHasDocuments === false) {
      this.untested.push("optional_owner_questions");
      return this.record(
        t,
        "optional owner-question checks",
        SKIP,
        this.corpusHasDocuments === false
          ? "No documents saved yet; optional document questions have nothing to check yet. Run them after loading the first documents."
          : "none saved; zero are required for setup, adaptive acceptance, or handoff"
      );
    }

    // One waiting budget for the whole tier, spent strictly sequentially.
    const budget = retrievalRetryBudget(this.retrievalRetry);
    let answered = 0;
    let boundedProbes = 0;
    let degradedProbes = 0;
    let recoveredProbes = 0;
    const finalReasons = new Set();
    const expectedStates = new Set();
    const observations = [];
    const diagnostic = readings => ({
      reason_code: readings[0]?.reason ?? "acceptance-check-failed",
      reason_codes: [...new Set(readings.map(reading => reading.reason))],
      http_ok: readings.every(reading => reading.http === 200),
      both_search_paths_failed: readings.some(reading => reading.degraded === "retrieval" ||
        reading.reason === "keyword-and-vector-query-failed"),
    });
    let probeIndex = 0;
    for (const q of savedQuestions) {
      probeIndex++;
      // Zero results and a degradation that means a retrieval path FAILED are
      // the two shapes the transient D1 saturation takes, and both clear on
      // their own within a minute on a brain that is actually healthy.
      //
      // An expected degradation is neither. `scoped-vector` will still be
      // `scoped-vector` after four retries and a minute of waiting, because it
      // is a description of the request, not a fault -- retrying it buys an
      // extra minute of install time and then fails the brain anyway. It is
      // recorded in the detail and nothing else. Everything else is judged on
      // the first answer, exactly as before.
      const attempt = await this.retryTransientProbe(budget, async () => {
        const r = await this.post("/api/rag/unified", { q, limit: 5, rerank: 0 });
        const n = r.json?.results?.length || 0;
        const degraded = degradedToken(r.json?.degraded);
        const failure = isRetrievalFailureDegradation(degraded, r.json?.degraded_reason);
        const setAside = r.json?.documents_set_aside;
        const bounded = r.status === 200 && !failure && n === 0 && Number.isSafeInteger(setAside) && setAside > 0 &&
          r.json.answer_contract?.rung === 4 && r.json.answer_contract.retrieved_count === setAside &&
          Array.isArray(r.json.gaps) && r.json.gaps.some(gap => gap?.type === 'sensitive_documents_withheld') &&
          (mailListProbe({ ...r.json, mode: 'think', citations: [] }, r.json.mode === 'unified' && Array.isArray(r.json.citations) && !r.json.citations.length) ||
            answerResponseContractDiagnostic({ ...r.json, mode: 'think', citations: [] }) === null);
        return {
          failing: transientProbeHttp(r.status) || (n === 0 && !bounded) || failure,
          value: {
            n,
            degraded,
            failure,
            bounded,
            why: workerDegradationDetail(r.json),
            status: workerStatusToken(r.json),
            observation: { reason: r.json?.degraded_reason, http: r.status, degraded },
          },
        };
      });
      const { n, degraded, why, status, observation, bounded } = attempt.value;
      const failure = attempt.value.failure || (this.transientRetrievalAsWarnings && observation.http !== 200);
      if (failure || (n === 0 && !bounded)) observations.push(observation);
      if (n > 0) answered++;
      if (bounded) boundedProbes++;
      // Only the LAST attempt counts. A probe that recovered was a stall, not
      // a degraded brain, and must not be reported as one.
      if (failure) {
        degradedProbes++;
        if (why) finalReasons.add(why);
      } else if (degraded !== null && why) {
        expectedStates.add(why);
      }
      if (attempt.recovered) recoveredProbes++;
      // Three different findings, three different sentences. The last one is
      // the zero-result response that reported NO degradation: it must say so,
      // because claiming a degradation the Worker never reported sends the
      // reader to look for an outage that does not exist.
      let observed = "";
      if (failure && why) observed = `; the Worker reported ${why}`;
      else if (degraded !== null) observed = `; the Worker reported the expected state ${why || degraded}, not a retrieval failure`;
      else if (n === 0 && !bounded) {
        observed = status
          ? `; the Worker reported status ${status} with no degradation`
          : "; the Worker reported no degradation";
      }
      this.record(
        t,
        `probe: ${q.slice(0, 48)}`,
        bounded ? WARN : n > 0 && !(this.transientRetrievalAsWarnings && observation.http !== 200) ? PASS : FAIL,
        (bounded ? "Matching records were outside this reading" : `${n} result(s)`) +
          observed +
          retryNote(attempt.retries, attempt.recovered ? "recovered" : failure ? "degraded" : "empty"),
        { ...diagnostic([observation]), probe_index: probeIndex },
      );
    }
    this.record(
      t,
      "probe coverage",
      answered === savedQuestions.length ? PASS : answered + boundedProbes > 0 ? WARN : FAIL,
      `${answered}/${savedQuestions.length} probes returned sources` +
        (boundedProbes ? `. ${boundedProbes} checked the search with records outside the reading` : "") +
        (recoveredProbes ? `; ${recoveredProbes} recovered after a retry` : ""),
      diagnostic(observations),
    );
    // The retry never softens this verdict; it only decides WHEN the verdict is
    // taken. What changed is that the detail now names the reason the Worker
    // itself gave instead of asserting a Vectorize cause acceptance never read,
    // and that the tally counts only degradations that mean a retrieval path
    // failed. Expected states are reported here and fail nothing.
    const expectedNote = expectedStates.size
      ? `; expected states reported, none of them a retrieval failure: ${[...expectedStates].join(", ")}`
      : "";
    this.record(
      t,
      "semantic retrieval is active",
      degradedProbes === 0 ? PASS : FAIL,
      (degradedProbes === 0
        ? "no probe degraded to keyword-only retrieval" +
          (recoveredProbes ? `; ${recoveredProbes} probe(s) recovered after a retry` : "")
        : `${degradedProbes}/${savedQuestions.length} probe(s) were still degraded after the retry budget; ` +
          (finalReasons.size
            ? `the Worker reported ${[...finalReasons].join(", ")}`
            : "the Worker reported no reason")) + expectedNote,
      diagnostic(observations),
    );

    // `think` must degrade rather than 500. This is the path most likely to
    // break quietly, because it only fails when the LLM key, the spend cap or
    // the model name is wrong, none of which show up until someone asks a
    // question.
    const configuredAnswer = answerSetupOf(this.m) !== "built-in";
    const expectedAnswerModel = resolvedAnswerModels(this.m).answer_model;
    const answerProbeLimit = configuredAnswer ? 3 : 1;
    let answerProbeCount = 0;
    let thinkAttempt;
    let ledgerAttempt;
    let allWithheldCleanly = false;
    let recoveredRetries = 0;
    for (const q of savedQuestions) {
      const attempt = await this.retryTransientProbe(budget, async () => {
        const r = await this.post("/api/rag/think", { q, limit: 5 });
        // Preserve the existing transient-retrieval retry classification and
        // the shared tier budget for every saved answer probe. A busy database
        // can also leave the owner's own corrections unread (none, with a notice).
        const correctionsUnread = Boolean(r.json?.owner_correction_notice) && r.json.owner_corrections?.length === 0;
        return { failing: transientProbeHttp(r.status) || correctionsUnread || isRetrievalFailureDegradation(r.json?.degraded, r.json?.degraded_reason), value: r };
      });
      const response = attempt.value;
      const diagnostic = response.ok ? answerUnavailableDiagnostic(response.json) : null;
      if (diagnostic?.stage === "money_handoff") {
        // A saved money question must not strand an already deployed update.
        // Keep the limitation visible and spend the unchanged document-probe
        // budget on later questions instead. Iteration is bounded by the saved
        // list and every request still shares the same retry budget.
        this.record(t, "think money hand-off", WARN, diagnostic.detail);
        continue;
      }
      if (attempt.recovered) recoveredRetries += attempt.retries;
      // A deterministic bank reading is not a document/model probe either.
      // Like a hand-off it spends none of the document-probe budget and
      // cannot replace an earlier document receipt; it is reported only
      // when no saved question reached the document answer path.
      if (response.ok && ledgerAnswerProbe(response.json)) {
        ledgerAttempt = attempt;
        continue;
      }
      thinkAttempt = attempt;
      answerProbeCount++;
      allWithheldCleanly = configuredAnswer && thinkAttempt.value.ok &&
        cleanConfiguredWithhold(thinkAttempt.value.json, expectedAnswerModel);
      if (!allWithheldCleanly || answerProbeCount >= answerProbeLimit) break;
    }
    // An all-money list proves routing only. Its warnings must not become a
    // false claim that an answer model ran or a factual answer was cited.
    thinkAttempt ??= ledgerAttempt;
    if (!thinkAttempt) return;
    const think = thinkAttempt.value;
    this.documentAnswerHttpStatus = think.status;
    if (isRetrievalFailureDegradation(think.json?.degraded, think.json?.degraded_reason)) {
      const why = workerDegradationDetail(think.json);
      // `retrieval` means NEITHER modality ran. Calling that "keyword-only"
      // would describe a fallback that did not happen.
      const headline = degradedToken(think.json?.degraded) === "bounded-keyword"
        ? "the answer path did not complete bounded keyword recovery"
        : degradedToken(think.json?.degraded) === "retrieval"
        ? "the answer path completed no retrieval at all"
        : "the answer path degraded to keyword-only retrieval";
      this.record(
        t,
        "think uses semantic retrieval",
        FAIL,
        headline +
          (why ? `; the Worker reported ${why}` : "") +
          retryNote(thinkAttempt.retries, "degraded"),
        diagnostic([{ reason: think.json?.degraded_reason, http: think.status, degraded: degradedToken(think.json?.degraded) }]),
      );
    } else if (recoveredRetries > 0) {
      // Recorded only when an answer probe actually had to recover, so a
      // healthy run's result list is byte-for-byte what it was before.
      this.record(
        t,
        "think uses semantic retrieval",
        PASS,
        `the answer path used semantic retrieval${retryNote(recoveredRetries, "recovered")}`,
      );
    }
    if (!think.ok || (this.transientRetrievalAsWarnings && think.status !== 200)) {
      this.record(t, "think endpoint", FAIL, `HTTP ${think.status}`);
    } else if (ledgerAnswerProbe(think.json)) {
      this.record(t, "document answer probe", WARN,
        "saved answer probes returned deterministic bank readings or lists of saved mail; document synthesis and the configured answer model remain unverified");
    } else {
      // Validate the complete public response envelope before trusting answer
      // text. A malformed 200 containing plausible prose is not proof that the
      // Worker ran the reviewed answer path, and must never turn acceptance
      // green merely because `answer` is truthy.
      const payload = think.json;
      let diagnostic = answerUnavailableDiagnostic(payload);
      const answerPresent = typeof payload?.answer === "string" && payload.answer.trim().length > 0;
      const documentAnswer = answerPresent && payload.answer_contract?.kind === "document";
      // The verifier's free-form reason can trip the boundary-text check by
      // quoting the source. Recheck the entire response with only that prose removed.
      if (this.checkerReasonAsWarning && documentAnswer && diagnostic.stage === "response_contract" &&
          typeof payload.evidence_gate?.reason === "string") {
        const { reason, ...evidenceGate } = payload.evidence_gate;
        const rechecked = answerUnavailableDiagnostic({ ...payload, evidence_gate: evidenceGate });
        if (rechecked.stage !== "response_contract") {
          diagnostic = rechecked;
          this.record(t, "think response contract", WARN, "checker wording triggered the response contract check");
        }
      }
      // Legacy acceptance admits an exact evidence refusal for compatibility.
      // An update must instead prove the current five-part document reading;
      // otherwise that refusal could incorrectly authorize retrieval warnings.
      this.documentAnswerVerified = documentAnswer && diagnostic.stage !== "response_contract";
      // The finalizer can replace a missing or rejected draft with source
      // extracts or a bounded no-match/screened reading. The complete contract
      // above validates that answer; it does not certify model execution.
      // Keep that limitation visible without stranding an already deployed
      // update for returning the owner's required reading.
      const boundaryReading = this.documentAnswerVerified && [2, 3, 4].includes(payload.answer_contract.rung);
      if (boundaryReading) {
        const percent = think.json.confidence?.percent;
        this.record(t, "document boundary reading", WARN,
          think.json.answer_contract.rung === 4
            ? "bounded no-match or screened reading returned; no source claim to cite; document synthesis and configured answer-model execution remain unverified"
            : "attributed source reading returned below High confidence; document synthesis and configured answer-model execution remain unverified",
          Number.isInteger(percent) && percent >= 0 && percent <= 100 ? { confidence_percent: percent } : undefined);
      }
      if (configuredAnswer && diagnostic.stage !== "response_contract" && !boundaryReading) {
        if (allWithheldCleanly) {
          this.record(t, "configured answer model ran", WARN,
            "answers were honestly withheld by the evidence check");
        } else {
          this.record(
            t,
            "configured answer model returned an answer",
            answerPresent ? PASS : FAIL,
            answerPresent
              ? `${expectedAnswerModel} returned answer text`
              : `expected ${expectedAnswerModel}, but no answer text was returned`,
          );
        }
        if (answerPresent) {
          const observedModel = typeof think.json?.model === "string" ? think.json.model : "none";
          this.record(
            t,
            "configured answer model matches",
            observedModel === expectedAnswerModel ? PASS : FAIL,
            observedModel === expectedAnswerModel
              ? `received the configured model ${expectedAnswerModel}`
              : `expected ${expectedAnswerModel}; received ${observedModel}`,
          );
        }
      }
      if (diagnostic.stage === "response_contract" ||
          (this.transientRetrievalAsWarnings && !this.documentAnswerVerified)) {
        this.record(t, "think response contract", FAIL, diagnostic.stage === "response_contract"
          ? diagnostic.detail : "the Worker did not return the required document answer contract");
      } else if (think.json?.answer) {
        const answer = think.json.answer;
        this.record(t, "think returns an answer", PASS, `${answer.length} chars`);
        // A validated rung-4 reading describes the bounded search or screen,
        // not a source fact. It owes no invented citation. Legacy Workers'
        // canonical refusal retains its existing compatibility discipline.
        const isRefusal = answerIsRefusal(answer);
        const cited = /\[\d+\]/.test(answer);
        if (boundaryReading && think.json.answer_contract.rung === 4) {
          this.record(t, "answer citation discipline", PASS, "validated bounded reading, no source claim to cite");
        } else if (isRefusal && !cited) {
          this.record(t, "answer citation discipline", PASS, "honest refusal, nothing to cite");
        } else {
          this.record(
            t,
            "answer carries inline citations",
            cited ? PASS : FAIL,
            cited ? "found [n] markers" : "the answer makes claims but cites nothing"
          );
        }
      } else {
        // A complete null-answer response proves the endpoint degraded rather
        // than crashed. Its reviewed fields identify the stage without
        // exposing model- or provider-generated private text.
        if (!configuredAnswer) {
          this.record(
            t,
            "think degrades cleanly",
            PASS,
            `no answer; stage ${diagnostic.stage}: ${diagnostic.detail}`
          );
        }
        this.record(
          t,
          `answer unavailable at ${diagnostic.stage}`,
          WARN,
          diagnostic.detail
        );
      }
    }
    this.record(
      t,
      "gap analysis present",
      Array.isArray(think.json?.gaps) ? PASS : FAIL,
      `${think.json?.gaps?.length ?? 0} gap(s) reported`
    );
  }

  /* ------------------------------------------------------ tier 4: safety */

  async tierSafety() {
    const t = 4;
    // Synthetic, never a live key. Shaped like a real Cloudflare token so the
    // CONFIRMED tier fires.
    const canary = "cfut_" + "Kd9Xm2Pq7Rv4Tz8Ly6Wn3Bc5Hj1Gs0Ae4Uf7Yx2Mq";
    const sourceId = "acceptance/credential-gate-probe";
    const res = await fetchBrainWithAdminKey(this.fetch, `${this.base}/api/admin/brain/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_type: "curated",
        source_id: sourceId,
        title: "acceptance probe",
        content: `Acceptance probe. Deploy with CLOUDFLARE_API_TOKEN=${canary} and it works.`,
      }),
    }, () => this.key);
    const text = await res.text();

    const gate = credentialGateRefusalVerdict({ status: res.status, text });

    if (gate.accepted) {
      this.record(t, "credential gate refuses a token", PASS, `HTTP ${res.status}, ${gate.reason}`);
    } else if (res.ok) {
      // The probe just wrote a synthetic credential into a live brain, because
      // the gate that should have stopped it is not running. There is no
      // delete endpoint to undo it with, so the only honest thing is to shout
      // the exact identifier needed to remove it by hand. A test that
      // pollutes a corpus and stays quiet about it is worse than no test.
      this.record(
        t,
        "credential gate refuses a token",
        FAIL,
        `THE GATE IS NOT ACTIVE — this probe was STORED. Remove it now:\n` +
          `        delete from brain.documents where source_type='curated' and source_id='${sourceId}';\n` +
          `        delete from public.notes_rag_documents where source_id='${sourceId}';\n` +
          `        Then deploy a build with the credential scanner enabled.`
      );
    } else {
      this.record(
        t,
        "credential gate refuses a token",
        FAIL,
        `the exact refusal contract was not observed: ${gate.reason}`,
      );
    }

    // The refusal must name the provider without quoting the secret, or the
    // error message becomes its own leak.
    if (text.includes(canary)) {
      this.record(
        t,
        "refusal does not echo the secret",
        FAIL,
        "the error response contained the credential value"
      );
    } else {
      this.record(t, "refusal does not echo the secret", PASS, "value not present in the response");
    }
  }

  /* -------------------------------------------------- tier 5: operations */

  async tierOperations(installState) {
    const t = 5;
    if (!installState) {
      return this.record(t, "install_state", SKIP, "not readable from here");
    }
    this.record(
      t,
      "schema is migrated",
      Number(installState.schema_version) > 0 ? PASS : FAIL,
      `schema version ${installState.schema_version}`
    );
    this.record(
      t,
      "credential gate version recorded",
      Number(installState.gate_version) >= 2 ? PASS : WARN,
      `gate version ${installState.gate_version}`
    );
    // Compare what is LIVE against what the operator asked for. On 2026-09-03 a
    // 0.2.0 -> 0.3.4 update printed "install 0.2.0, manifest 0.2.0" as a PASS
    // because both values were read before the update; the live Worker said
    // 0.3.4. A check that never looks at the artifact certifies nothing.
    const target = this.expectVersion || this.m.brain?.version || null;
    const live = this.observedVersion ?? null;
    if (target) {
      this.record(
        t,
        "deployed version matches the manifest",
        live && live === target ? PASS : WARN,
        `live ${live ?? "unknown"}, expected ${target}`
      );
    }
    // Upgrade commits only after acceptance, then independently requires exact readback.
    if (!this.deferInstallVersionCheck && !this.versionReadbackAfterAcceptance && live && installState.product_version && installState.product_version !== live) {
      this.record(
        t,
        "install state records the running version",
        WARN,
        `install state ${installState.product_version}, live ${live}; the version commit has not landed yet`
      );
    }
    const cap = this.m.safety?.daily_llm_spend_cap_usd;
    this.record(
      t,
      "daily spend cap configured",
      cap ? PASS : WARN,
      cap ? `$${cap}/day` : "no cap set, a runaway loop is a billing incident"
    );
  }

  /* ---------------------------------------------------------------- run */

  async run({ probes, installState } = {}) {
    await this.tierReach();
    this.signal?.throwIfAborted();
    // Everything downstream reads the brain, so a broken tier 1 makes the rest
    // noise rather than signal.
    if (this.tierFailed === 1) {
      this.stoppedAtTier = 1;
      return this.summary();
    }
    await this.tierData();
    this.signal?.throwIfAborted();
    if (this.proveFirstReads) await this.proveUpdateReads();
    await this.tierRetrieval(probes);
    this.signal?.throwIfAborted();
    await this.tierSafety();
    this.signal?.throwIfAborted();
    await this.tierOperations(installState);
    return this.summary();
  }

  summary() {
    const results = updateRetrievalWarnings(this.results, {
      enabled: this.transientRetrievalAsWarnings, answerHttpStatus: this.documentAnswerHttpStatus,
      documentAnswerVerified: this.documentAnswerVerified,
    });
    const counts = { pass: 0, fail: 0, warn: 0, skip: 0 };
    for (const r of results) counts[r.status]++;
    return {
      results,
      counts,
      passed: counts.fail === 0,
      firstFailedTier: results.find(row => row.status === FAIL)?.tier ?? null,
      stoppedAtTier: this.stoppedAtTier,
      untested: [...this.untested],
    };
  }
}

/**
 * The one-line verdict a person reads last, with any honesty qualifiers.
 *
 * Saved owner questions are optional. Their absence is reported without
 * turning onboarding into homework. The separate same-item evidence gate is
 * what proves retrieval before handoff. A legacy summary that says the whole
 * retrieval capability went untested remains qualified so old results cannot
 * be mistaken for evidence.
 *
 * Exit semantics are the caller's and stay unchanged: a failed suite still
 * fails, a passed-but-unqualified suite still exits clean.
 */
export function acceptanceVerdict(summary) {
  if (!summary?.passed) return { headline: "acceptance suite FAILED", warnings: [], notes: [] };
  const untested = Array.isArray(summary.untested) ? summary.untested : [];
  if (untested.includes("retrieval")) {
    return {
      headline: "automated checks passed; query-visible retrieval still needs evidence",
      warnings: [
        "This older result did not include query-visible retrieval proof.",
        "Do not ask the owner to prepare a question list. Prove one approved",
        "low-sensitivity item as accepted, stored with provenance, projected,",
        "and query-visible with a citation before handoff.",
      ],
      notes: [],
    };
  }
  const notes = untested.includes("optional_owner_questions")
    ? [
        "No owner-authored regression questions were run. Zero are required for setup, adaptive acceptance, or handoff.",
        "Owner handoff still requires the separate same-item evidence gate: accepted, stored with provenance, projected, and query-visible with a citation.",
        "Add saved owner questions later only if they would be useful for repeatable regression checks.",
      ]
    : [];
  return { headline: "automated acceptance checks passed", warnings: [], notes };
}
