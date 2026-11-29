import { fetchBrainWithAdminKey } from '../components/brain-http.mjs';

const ANSWER_SELFCHECK_PATH = '/api/admin/brain/answer-selfcheck';
const differences = ['none', 'small', 'large', 'unknown'];
const confidences = ['High', 'Medium', 'Low', 'unknown'];
const coverages = ['verified', 'limited', 'no_records', 'incomplete'];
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
function validReceipt(receipt) {
  return Array.isArray(receipt?.money) && receipt.money.length === 10 &&
    receipt.money.every((row, index) => row?.question === index + 1 && typeof row.pass === 'boolean' &&
      differences.includes(row.difference) && confidences.includes(row.confidence) && coverages.includes(row.coverage) &&
      (!row.pass || row.difference === 'none' && row.confidence !== 'unknown' && row.coverage !== 'incomplete')) &&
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
  return { valid, notes, state: mismatches.length ? 'mismatch'
    : valid && receipt.document && receipt.money.every(row => row.pass) ? 'passed' : 'incomplete' };
}

export function answerSelfcheckLines(receipt, { details = false, noteSaved } = {}) {
  const { valid, state } = assessment(receipt);
  if (details && valid) return [
    ...receipt.money.map(({ question, pass, difference, confidence, coverage }) =>
      `Money answer ${question}: ${pass ? 'pass' : 'fail'} [difference=${difference}; coverage=${coverage}; confidence=${confidence}]`),
    `Document citation check: ${receipt.document ? 'pass' : 'fail'}`,
  ];
  if (state === 'passed') return ['Answer checks completed.'];
  const summary = state === 'mismatch' ? 'A money check needs an installer review.'
    : 'Some answer checks are not complete yet.';
  const note = noteSaved === true ? ' A local support note has been saved.'
    : noteSaved === false ? ' The local support note could not be saved.' : '';
  return [summary + note];
}

export async function readAnswerSelfcheck({ baseUrl, request, resolveKey, details = false, recordNote }) {
  let receipt;
  try {
    const response = await fetchBrainWithAdminKey(request, new URL(ANSWER_SELFCHECK_PATH, await baseUrl()),
      { method: 'POST', headers: { Accept: 'application/json' } }, resolveKey);
    receipt = response.ok ? await response.json() : null;
  } catch { /* Keep transport failures distinct from a numeric mismatch. */ }
  const { state, notes } = assessment(receipt);
  let noteSaved;
  if (notes.length && typeof recordNote === 'function') {
    noteSaved = true;
    for (const note of notes) {
      try {
        const event = await recordNote(note);
        if (!/^evt_[0-9a-f]{32}$/.test(event?.event_id ?? '')) noteSaved = false;
      } catch { noteSaved = false; }
    }
  }
  return { lines: answerSelfcheckLines(receipt, { details, noteSaved }), passed: state === 'passed' };
}
