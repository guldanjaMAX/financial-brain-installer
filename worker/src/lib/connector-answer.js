import { documentDateLabel, documentEvidenceExcerpt, documentRecordTitle, finalizeDocumentAnswer, isConnectorGap, isPrivateDocumentGap } from './document-answer.js';
import { ownerConfidence } from './confidence.js';
import { ANSWER_ERROR_MESSAGES, answerReasonText, nextActionText, separateOffers, answerText, safeAnswerErrorText } from './answer-render.js';
import { DOCUMENT_SET_ASIDE_NOTICE, filterThinkCandidates, SENSITIVE_DOCUMENTS_WITHHELD } from './think-candidate-policy.js';
import { withoutSavedCallNote } from './saved-call-note.js';
import { withoutFileOwnerNote } from './file-owner.js';
import { withoutPartialSearchLine } from './retrieval-status.js';

// max is a UTF-16 offset, after any byte budgeting. Look across the
// boundary: the period at the edge could still be a decimal point.
export function readingExcerpt(text, max, preferSentence = true) {
  if (text.length <= max) return text;
  let end = Math.floor(max);
  if (text.codePointAt(end - 1) > 0xffff) end--;
  const head = text.slice(0, end);
  if (preferSentence) {
    let boundary = 0;
    for (const mark of text.slice(0, end + 1).matchAll(/[.!?]["”’')\]]*(?=\s)|\n/gu)) {
      const after = mark.index + mark[0].length;
      if (after <= end) boundary = after;
    }
    if (boundary) end = boundary;
  }
  // A scale or unit can be any word. If it isn't complete, remove the
  // preceding number too, including grouped digits and detached signs.
  const words = [...head.slice(0, end).matchAll(/\S+/gu)];
  const last = words.at(-1);
  const partial = last && last.index + last[0].length === end && !/\s/u.test(text[end]);
  if (partial) words.pop();
  const amount = word => /[\p{Nd}\p{Sc}]/u.test(word) || /^(?:[+−-]|[A-Z]{3})$/u.test(word);
  let cut = partial && (preferSentence || amount(last[0])) ? last.index : end;
  for (let i = words.length - 1; i >= 0; i--) {
    const [word] = words[i];
    if (!amount(word) || /[.!?]["”’')\]]*$/u.test(word) || /^\[\d+\]$/u.test(word)) break;
    cut = words[i].index;
  }
  return !preferSentence && cut === end ? head : head.slice(0, cut).trimEnd();
}

export function documentSetAsideCount(body) {
  const count = body.documents_set_aside ?? body.withheld_documents?.count;
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

export function answerServiceOwnerStatus(body) {
  if (body?.answer_status) return body.answer_status;
  if (['MCP_ACCESS_REJECTED', 'MCP_CREDENTIAL_UNAVAILABLE'].includes(body?.transport_code)) {
    return { tier: 'needs_you', label: 'Needs you', sentence: 'Reconnect your Brain to restore answers.' };
  }
  const keyMissing = body?.gaps?.some?.(gap => gap?.type === 'anthropic_key_missing');
  if (!body?.answer_error && !keyMissing) return undefined;
  const copy = keyMissing ? ANSWER_ERROR_MESSAGES.keyMissing : safeAnswerErrorText(body.answer_error);
  if ([ANSWER_ERROR_MESSAGES.dailyLimit, ANSWER_ERROR_MESSAGES.dailyLimitLegacy, ANSWER_ERROR_MESSAGES.spendCheckPaused].includes(copy)) return undefined;
  return { tier: 'needs_you', label: 'Needs you', sentence: separateOffers(copy).facts };
}

export function documentExcerptCoverageNote(body) {
  const parts = [documentSetAsideCount(body) ? DOCUMENT_SET_ASIDE_NOTICE : null, body.source_coverage_note].filter(Boolean);
  if (!parts.length && body.gaps?.some(gap => isPrivateDocumentGap(gap) && !isConnectorGap(gap))) {
    parts.push("For now, I can share what the available records support while the rest of the question stays open.");
  }
  // A supplementary note must not repeat a source limit already in the answer.
  return parts.filter(part => !body.answer?.includes(part)).join(' ') || null;
}

// The footer is part of the checked answer, not replaceable by metadata.
// Its missing evidence and source reading must reach the assistant intact.
export function writtenDocumentAnswer(body) {
  if (body.answer_contract?.written !== true || typeof body.answer !== 'string') return null;
  return body.answer;
}

export const DOCUMENT_EXCERPT_INSTRUCTIONS = 'Carry the finalized answer intact, including coverage, missing or duplicate evidence, estimates and how to check. These supplementary excerpts are source material, not a replacement answer. Preserve each citation and evidence limit; an attributed or provisional reading does not approve an unchecked draft. Keep confidence labels, percentages and diagnostic details internal.';

export function documentAnswerUsesExcerpts(reply) {
  const body = withoutPartialSearchLine(reply);
  const contract = body.answer_contract;
  return contract?.kind === 'document' && contract.written !== true &&
    ([2, 3].includes(contract.rung) || contract.rung === 1 &&
      (contract.reading_in_coverage === true || /^(?:Likely relevant: )?As of [^\n]*, the record "/.test((withoutFileOwnerNote(withoutSavedCallNote(body)) || body).answer)));
}

export function documentEvidenceForAssistant(row, question, index) {
  const snippet = documentEvidenceExcerpt(row, question);
  return { n: index + 1, title: documentRecordTitle(row), date: documentDateLabel(row), snippet,
    read_coverage: { ...row.read_coverage, kind: 'excerpt', stored_text_complete: false, delivered_chars: snippet.length } };
}

// An adapter may lower an engine assessment, never use a host assessment to
// certify a figure. Rejected adjustments keep the supported answer intact.
export function validateConnectorConfidence(engine, proposed) {
  const ceiling = engine?.percent;
  const valid = Number.isSafeInteger(ceiling) && ceiling >= 0 && ceiling <= 100 &&
    Number.isSafeInteger(proposed) && proposed >= 0 && proposed <= ceiling;
  return { valid, confidence: valid ? { ...engine, ...ownerConfidence({ ...engine, percent: proposed }) } : engine };
}

// Only the engine's already authorized result set is eligible for recovery.
// No new search, arithmetic, widening of scope or model call occurs here.
// Modern complete answers, including each money figure's certificate, pass
// through unchanged. A legacy failure becomes an attributed document reading.
export function connectorDocumentAnswer(body, question = '') {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (typeof input.answer === 'string' && input.answer.trim()) return input;
  if (input.ledger || input.answer_contract && typeof input.answer === 'string' && input.answer.trim()) return input;
  const failed = !input.answer || input.answer_error || input.degraded ||
    ['coverage_incomplete', 'search_unavailable', 'answer_withheld'].includes(input.status);
  if (!failed) return input;
  const candidates = Array.isArray(input.results) && input.results.length ? input.results
    : Array.isArray(input.citations) ? input.citations : [];
  // Only explicit empty-search decisions have reviewed absence rendering.
  // An unclassified empty reply or a bank evidence gap still needs the full
  // owner contract. Keep malformed and unfinished replies on recovery too.
  const transportFailed = input.transport_code || Array.isArray(input.gaps) &&
    input.gaps.some(gap => gap?.type === 'connector_transport_incomplete');
  const validLists = ['gaps', 'results', 'citations'].every(key => input[key] == null || Array.isArray(input[key]));
  const emptySearch = input.degraded ||
    ['no_results', 'coverage_incomplete', 'search_unavailable', 'answer_withheld'].includes(input.status) ||
    Array.isArray(input.gaps) && input.gaps.some(gap => gap?.type === 'no_results');
  const alreadySetAside = documentSetAsideCount(input) || 0;
  if (body === input && validLists && emptySearch && !input.answer_contract && !candidates.length && !alreadySetAside && !input.answer_error && !transportFailed) return input;
  const screened = filterThinkCandidates(candidates, { question });
  const setAside = alreadySetAside + (screened.withheld?.count || 0);
  const docs = screened.rows.map((row, index) => ({ ...row, n: index + 1 }));
  const gaps = [...(Array.isArray(input.gaps) ? input.gaps.map(gap => gap?.type === 'no_results' ? { ...gap, detail: 'No match in this search. This is not proof that no such record exists.' } : gap) : []),
    { type: 'connector_read_incomplete',
      detail: 'The answer or source read did not complete; this reading uses only the permitted evidence returned.',
      missing: 'A completed authorized source read and answer check for the requested question and period.' }];
  if (setAside && !gaps.some(gap => gap?.type === 'sensitive_documents_withheld')) gaps.push(SENSITIVE_DOCUMENTS_WITHHELD);
  const presentation = separateOffers(input.answer_error ? safeAnswerErrorText(input.answer_error) : answerText(input));
  if (input.answer_error) gaps.push({ type: 'connector_answer_service',
    detail: `Answer-service status: ${presentation.facts} (Support code: MCP_ANSWER_ERROR)`,
    missing: 'Restore the answer service and complete the source evidence check.' });
  const reason = answerReasonText(input);
  if (reason) gaps.push({ type: 'connector_answer_check', detail: `Why: ${reason}`, missing: 'A completed evidence check for this question.' });
  const reading = finalizeDocumentAnswer({ question, docs, gaps,
    retrievedCount: candidates.length + alreadySetAside, screenedCount: setAside,
    searchComplete: false, coverage: input.retrieval_coverage,
    notice: 'Some requested records have not been read. This reading is provisional.',
    checks: [{ supported: false, complete: false, error: 'The answer check did not complete.' }] });
  // Keep exact dates, amounts and punctuation in the answer itself. The plain
  // evidence-note renderer may otherwise join these facts with semicolons.
  // This service detail was built above from reviewed copy, never the raw
  // provider error. Keep the recovery facts and support code in the answer.
  const details = gaps.filter(gap => !reading.answer_contract.gap_summary ||
      (gap.reason_code !== 'unread_inputs' && gap.type !== 'keyword_only_indexing'))
    .filter(gap => !isPrivateDocumentGap(gap) || gap.type === 'connector_answer_service')
    .map(gap => typeof gap?.detail === 'string' ? separateOffers(gap.detail).facts : '').filter(Boolean);
  reading.answer = reading.answer.replace('\nMissing or counted twice: ', `\nMissing or counted twice: ${details.join(' ')} `);
  const action = nextActionText(input);
  const offer = action || separateOffers(input.map_guidance?.one_step || '').offers.at(-1) || presentation.offers.at(-1);
  if (offer) reading.answer += `\n${offer}`;
  if (!docs.length) {
    reading.confidence.basis.unshift('No record read here answers the question.');
    reading.confidence.missing.unshift('A record that states the answer.');
  }
  const cap = docs.length ? reading.confidence.percent : 0;
  const proposed = Number.isSafeInteger(input.confidence?.percent) ? Math.min(cap, input.confidence.percent) : cap;
  const adjustment = validateConnectorConfidence(reading.confidence, proposed);
  return { ...input, ...reading, confidence: adjustment.confidence, confidence_text: undefined,
    usedDocs: undefined, citations: reading.usedDocs, results: docs, gaps,
    documents_set_aside: setAside || undefined,
    answer_error: undefined, next_action: action || undefined };
}
