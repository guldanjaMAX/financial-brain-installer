import { fetchBrainWithAdminKey } from '../components/brain-http.mjs';
import { ANSWER_SELFCHECK_REASONS } from '../worker/src/lib/answer-selfcheck-reasons.mjs';
import { createUpdateReadRetry, isTransientUpdateRead, UPDATE_READ_BUDGET_MS } from './update-read-retry.mjs';
import { boundedUpdateFinishRead } from './update-finish-checks.mjs';

const ANSWER_SELFCHECK_PATH = '/api/admin/brain/answer-selfcheck';
const differences = ['none', 'small', 'large', 'unknown'];
const confidences = ['High', 'Medium', 'Low', 'unknown'];
const coverages = ['verified', 'limited', 'no_records', 'incomplete'];
const diagnosticReasons = new Set(['CONFIDENCE_UNAVAILABLE','ORACLE_LIMIT_EXCEEDED','ENGINE_INCOMPLETE','ENGINE_TRUNCATED',
  'FIGURE_UNAVAILABLE','RESULT_KEYS_MISMATCH','FIGURE_MISMATCH','NO_RECORDS','CHECK_OK','SELFCHECK_QUERY_FAILED']);
const mismatch = row => ['small', 'large'].includes(row?.difference) ||
  row?.pass === false && row?.difference === 'unknown' && ['verified', 'limited'].includes(row?.coverage);

// Only these classifications may enter the local support journal. Never add
// query text, amounts, identifiers, titles, paths, raw errors or a whole receipt.
export function canonicalAnswerSelfcheckNote(value) {
  const keys = ['question', 'pass', 'difference', 'confidence', 'coverage'];
  if (!value || Object.keys(value).length !== keys.length ||
      Object.keys(value).some(key => !keys.includes(key)) ||
      !(Number.isInteger(value.question) && value.question >= 1 && value.question <= 10 ||
        ['document', 'receipt'].includes(value.question)) || typeof value.pass !== 'boolean' ||
      !differences.includes(value.difference) || !confidences.includes(value.confidence) ||
      !coverages.includes(value.coverage)) throw new TypeError('invalid answer self-check note');
  return Object.freeze(Object.fromEntries(keys.map(key => [key, value[key]])));
}

const unknownNote = question => ({ question, pass: false, difference: 'unknown', confidence: 'unknown', coverage: 'incomplete' });
const validMoneyRow = (row, question) => row?.question === question && typeof row.pass === 'boolean' &&
  differences.includes(row.difference) && confidences.includes(row.confidence) && coverages.includes(row.coverage) &&
  (!row.pass || row.difference === 'none' && row.confidence !== 'unknown' && row.coverage !== 'incomplete');
function validReceipt(receipt) {
  return Array.isArray(receipt?.money) && receipt.money.length === 10 &&
    receipt.money.every((row, index) => validMoneyRow(row, index + 1)) &&
    typeof receipt.document === 'boolean';
}

function assessment(receipt) {
  // Look for numeric or result-key disagreement before validating the rest: a
  // damaged receipt or contradictory pass flag must never turn it into success.
  const mismatches = Array.isArray(receipt?.money) ? receipt.money.filter(mismatch) : [];
  const valid = validReceipt(receipt);
  const notes = valid ? receipt.money.filter(row => !row.pass || mismatch(row)).map(row =>
    canonicalAnswerSelfcheckNote(Object.fromEntries(['question', 'pass', 'difference', 'confidence', 'coverage'].map(key => [key, row[key]]))))
    : mismatches.map(row => ({ ...unknownNote(Number.isInteger(row.question) && row.question >= 1 && row.question <= 10 ? row.question : 'receipt'),
      difference: row.difference, confidence: confidences.includes(row.confidence) ? row.confidence : 'unknown',
      coverage: coverages.includes(row.coverage) ? row.coverage : 'incomplete' }));
  if (!valid) notes.push(unknownNote('receipt'));
  else if (!receipt.document) notes.push(unknownNote('document'));
  return { valid, notes, state: mismatches.length || valid && !receipt.document && receipt.document_not_finished === false ? 'mismatch'
    : valid && receipt.document && receipt.money.every(row => row.pass) ? 'passed' : 'not_finished' };
}

export function answerSelfcheckLines(receipt, { details = false, noteSaved } = {}) {
  const { valid, state } = assessment(receipt);
  const reasons = new Set(valid ? receipt.money.filter(row => !row.pass && !mismatch(row))
    .map(row => Object.hasOwn(ANSWER_SELFCHECK_REASONS, row.reason) ? row.reason : 'receipt_invalid')
    : [Object.hasOwn(ANSWER_SELFCHECK_REASONS, receipt?.reason) ? receipt.reason : 'receipt_invalid']);
  if (valid && !receipt.document) reasons.add('citation_unavailable');
  const explanation = state === 'mismatch' ? '' : [...reasons].map(reason => ANSWER_SELFCHECK_REASONS[reason]).join(' ');
  const nextFor = reason => reason === 'balance_observation_missing'
    ? ' Confirm or add the missing dated balance observation in the bank records.'
    : reason === 'authentication' ? ' Restore the saved Brain access key, then run doctor.'
    : reason === 'own_transfer_unproved' ? ' You do not have to do anything. To look at it, ask your Brain "Which deposits may be my own transfers?"'
    : ['query_limit','oracle_limit'].includes(reason) ? ' Ask the installer to review the reading limit for this check.'
    : ' Run doctor after the next daily refresh; a pending automatic repair retries this check itself.';
  const next = state === 'passed' || state === 'mismatch' ? '' : nextFor(
    ['balance_observation_missing','authentication','query_limit','oracle_limit'].find(reason=>reasons.has(reason)) ??
      (reasons.size === 1 && reasons.has('own_transfer_unproved') ? 'own_transfer_unproved' : undefined));
  if (details && valid) return [
    ...receipt.money.map(row => {
      const { question, pass, difference, coverage } = row;
      const reason = Object.hasOwn(ANSWER_SELFCHECK_REASONS, row.reason) ? row.reason : 'receipt_invalid';
      // An unproved move is not a wrong figure, so the line does not call it one.
      const open = !mismatch(row) && ['own_transfer_unproved', 'movement_unsettled'].includes(reason);
      return `Money answer ${question}: ${pass ? 'pass' : open ? 'not settled' : 'fail'} [difference=${difference}; coverage=${coverage}]` +
        (!pass && !mismatch(row) ? ` ${ANSWER_SELFCHECK_REASONS[reason]}${nextFor(reason)}` : '');
    }),
    `Document citation check: ${receipt.document ? 'pass' : 'fail'}` + (!receipt.document ? ` ${ANSWER_SELFCHECK_REASONS.citation_unavailable}${nextFor('citation_unavailable')}` : ''),
  ];
  if (state === 'passed') return ['Answer checks completed.'];
  const summary = state === 'mismatch' ? (receipt.money?.some(mismatch)
    ? 'A money check needs an installer review.' : 'A document check needs an installer review.')
    : 'Some answer checks are not complete yet.';
  const note = noteSaved === true ? ' A local support note has been saved.'
    : noteSaved === false ? ' The local support note could not be saved.' : '';
  return [summary + note + (explanation ? ' ' + explanation : '') + next];
}

export async function readAnswerSelfcheck({ baseUrl, request, resolveKey, details = false, ownerDetails = false, recordNote, perQuestion = false,
  deadlineAt = Infinity, now = Date.now, retryTransient = false, sleep, checkBudgetMs = UPDATE_READ_BUDGET_MS }) {
  let receipt;
  let collectionError;
  const collectionErrors = new Map();
  const money = [];
  const privateRead = perQuestion && details && ownerDetails;
  const ownerLines = [];
  let document = false, citationProof, checkedAt;
  let keyRead = false, key, keyError, target;
  const credential = () => {
    if (!keyRead) {
      keyRead = true;
      try { key = resolveKey(); } catch { keyError = true; }
      if (typeof key !== 'string' || !key) keyError = true;
    }
    if (keyError) throw Object.assign(new Error(), { selfcheckReason: 'authentication' });
    return key;
  };
  for (let question = 1; question <= (perQuestion ? 10 : 1); question++) {
    const questionDeadline = Math.min(deadlineAt, now() + checkBudgetMs);
    const retry = retryTransient ? createUpdateReadRetry({deadlineAt: questionDeadline, now, sleep}) : () => 0;
    if (now() >= deadlineAt) {
      money.push({ ...unknownNote(question), reason: 'time_budget' });
      continue;
    }
    let remaining = Math.min(45_000, questionDeadline - now());
    for (;;) { try {
      target ??= new URL(ANSWER_SELFCHECK_PATH, await baseUrl());
      // Keep headers and body inside one bound. Aborting after headers alone
      // would cancel a real fetch response before its JSON could be consumed.
      const value = await boundedUpdateFinishRead(async signal => {
        const response = await fetchBrainWithAdminKey((url, init) => request(url, {...init, signal}, Math.min(45_000, remaining)), target,
          { method: 'POST', headers: { Accept: 'application/json', ...(perQuestion ? { 'Content-Type': 'application/json' } : {}),
              ...(privateRead ? { 'X-Brain-Owner-Details':'1' } : {}) },
            ...(perQuestion ? { body: JSON.stringify({ question, ...(checkedAt ? { checked_at: checkedAt } : {}) }) } : {}) }, credential);
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw Object.assign(new Error(), { status: response.status });
        }
        try {return await response.json();}
        catch (error) {
          if (isTransientUpdateRead(error)) throw error;
          throw Object.assign(new Error(), {selfcheckReason:'receipt_invalid', selfcheckCode:'INVALID_DATA'});
        }
      }, Math.min(45_000, remaining, questionDeadline - now()));
      // A preceding Worker generation ignores question selection. Preserve even
      // its partial legacy evidence; the strict assessment still cannot pass it.
      const legacy = !perQuestion || question === 1 && (validReceipt(value) ||
          value?.protocol === undefined && Array.isArray(value?.money));
      if (!legacy && (value?.protocol !== 2 || value.money?.length !== 1 || value.money[0]?.question !== question ||
          typeof value.checked_at !== 'string' || !Number.isFinite(Date.parse(value.checked_at)) ||
          (checkedAt && value.checked_at !== checkedAt) ||
          (question === 1 && typeof value.document !== 'boolean'))) throw Object.assign(new Error(), {selfcheckReason:'receipt_invalid', selfcheckCode:'RECEIPT_INVALID'});
      // Validate before retrying. Never replace a numeric/key mismatch or an
      // incomplete engine snapshot with a later green receipt. The document
      // check shares the cold database with question one and must be re-proven.
      const rowsValid = legacy ? validReceipt(value) : validMoneyRow(value.money[0], question);
      const citationTransient = !legacy && question === 1 && value.document === false && value.document_retryable === true;
      if (question === 1 && rowsValid && citationProof !== false) {
        // Only a completed lookup can establish a negative. Keep it across retries.
        citationProof = citationTransient || (!legacy && value.document_not_finished === true) ? undefined : value.document;
        document = citationProof === true;
      }
      const transient = rowsValid && value.money.every(row => !mismatch(row) && (row.pass ||
        row.coverage === 'incomplete' && ['query_timeout', 'query_unavailable', 'oracle_unavailable'].includes(row.reason))) &&
        (value.money.some(row => !row.pass) || citationTransient && citationProof !== false);
      if (transient && (remaining = await retry())) {
        if (!legacy && question === 1) checkedAt ??= value.checked_at;
        continue;
      }
      if (legacy) {
        receipt = citationProof === false && value.document === true ? { ...value, document: false } : value;
        break;
      }
      const {owner_lines, ...row} = value.money[0];
      if (privateRead && rowsValid && Array.isArray(owner_lines))
        for (const line of owner_lines) if (typeof line==='string' && /^[ -~]{1,300}$/.test(line)) ownerLines.push(line);
      money.push(row);
      if (question === 1) {
        if (typeof value.checked_at === 'string' && Number.isFinite(Date.parse(value.checked_at))) checkedAt = value.checked_at;
      }
      break;
    } catch (error) {
      if (isTransientUpdateRead(error) && (remaining = await retry())) continue;
      const code = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? `HTTP_${error.status}` : ['INVALID_DATA','RECEIPT_INVALID'].includes(error?.selfcheckCode)
          ? error.selfcheckCode : 'TRANSPORT_FAILED';
      collectionError ??= code;
      collectionErrors.set(question, code);
      const reason = ['authentication','receipt_invalid'].includes(error?.selfcheckReason) ? error.selfcheckReason
        : [401,403].includes(error?.status) ? 'authentication'
        : Number.isInteger(error?.status) ? 'service_unavailable'
        : ['AbortError','TimeoutError'].includes(error?.name) ? 'query_timeout' : 'transport';
      money.push({ ...unknownNote(question), reason });
      if (!perQuestion) receipt = { reason };
      break;
    } }
    if (receipt) break;
  }
  if (!receipt && perQuestion) receipt = { money, document, document_not_finished: citationProof === undefined };
  const { state, notes } = assessment(receipt);
  let noteSaved;
  if (notes.length && typeof recordNote === 'function') {
    noteSaved = true;
    for (const note of notes) {
      try {
        const event = await boundedUpdateFinishRead(() => recordNote(note), 5_000);
        if (!/^evt_[0-9a-f]{32}$/.test(event?.event_id ?? '')) noteSaved = false;
      } catch { noteSaved = false; }
    }
  }
  // The support projection retains every question, including passed rows. The
  // journal deliberately remains the smaller, existing issue-only contract.
  const observedRows = Array.isArray(receipt?.money) ? receipt.money.filter(row =>
    Number.isInteger(row?.question) && row.question >= 1 && row.question <= 10 && typeof row.pass === 'boolean' &&
    differences.includes(row.difference) && confidences.includes(row.confidence) && coverages.includes(row.coverage)) : [];
  const diagnostics = observedRows.length ? observedRows.map(row => ({
    question: row.question,
    status: mismatch(row) ? 'fail' : row.pass ? 'pass' : 'not-checked',
    reason_code: collectionErrors.get(row.question) ?? (diagnosticReasons.has(row.reason_code) ? row.reason_code : mismatch(row) ? 'SAFETY_REVIEW_REQUIRED' : row.pass ? 'CHECK_OK'
      : ['incomplete', 'no_records'].includes(row.coverage) ? 'COVERAGE_INCOMPLETE' : 'UPDATE_SELFCHECK_NOT_CHECKED'),
    difference: row.difference, coverage: row.coverage,
    // The finer reason, from a closed list. The help note prints it in fixed words.
    ...(!row.pass && !mismatch(row) && ['own_transfer_unproved', 'movement_unsettled'].includes(row.reason) ? { reason: row.reason } : {}),
  })) : [{ question: null, status: 'not-checked', reason_code: collectionError ?? (receipt ? 'RECEIPT_INVALID' : 'TRANSPORT_FAILED'),
    difference: 'unknown', coverage: 'incomplete' }];
  const figureMismatchOnly = state === 'mismatch' && validReceipt(receipt) && receipt.document &&
    receipt.money.every(row => row.pass || (row.reason_code === 'FIGURE_MISMATCH' &&
      ['small', 'large'].includes(row.difference) && row.confidence !== 'unknown' &&
      ['verified', 'limited'].includes(row.coverage)));
  return { lines: [...answerSelfcheckLines(receipt, { details, noteSaved }), ...ownerLines], state, passed: state === 'passed', figureMismatchOnly, diagnostics,
    noteSaved, moneyMismatch: Array.isArray(receipt?.money) && receipt.money.some(mismatch),
    diagnosticDocument: typeof receipt?.document === 'boolean' ? receipt.document : undefined,
    diagnosticReceiptCode: collectionError ?? (validReceipt(receipt) ? 'CHECK_OK' : receipt ? 'RECEIPT_INVALID' : 'TRANSPORT_FAILED') };
}
