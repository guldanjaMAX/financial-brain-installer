// Presentation only. Canonical scores and their reasons remain available to
// calibration, evidence gates and receipts; hiding a badge cannot change them.
// Both ledger readers can describe the same missing check. Translate before
// deduplication, without touching the quoted records or transaction amounts.
const bankCheck = 'I have not checked when bank records were last updated, whether any accounts or dates are missing, or which transactions need review.';
const bankGap = 'The money-tool assessment of connected accounts, synced dates, missing periods and uncertain movements.';
const evidenceWording = new Map([
  ['The compatibility ledger reading has no money-tool confidence assessment.', bankCheck],
  ['The recorded ledger reading has no connection, freshness and ambiguity confidence assessment.', bankCheck],
  [bankGap, bankCheck],
  ['cited evidence is undated', 'I could not verify the date'],
  ['a cited date is unverified', 'I could not verify the date of a cited record'],
  ['current claim rests only on historical recollection, with no T1 or T2 authority',
    'I found only past accounts and could not verify the current situation'],
  ['Other query shapes need their own reviewed proof before High confidence.',
    'Other query shapes still need their own reviewed evidence checks.'],
  ['the SQL is outside the explicit High-confidence allow-list.',
    'this query has not passed the required evidence checks.'],
  ['Resolve each contributing party, verify its SQL grouping, and read and reconcile its complete history before using High confidence.',
    'Resolve each contributing party, verify its SQL grouping, and read and reconcile its complete history before treating these figures as verified.'],
]);
function metadataWording(text) {
  if (/\[\d+\]/.test(text)) return text; // Source quotations keep their own wording.
  if (/no high-authority agreement bonus|independent corroboration is not established|^single supporting document$/i.test(text))
    return 'I could not confirm this with a second independent source';
  if (/high-authority citations resolve/i.test(text)) return 'Some citations refer to the same original record';
  // Positive scoring decisions and draft bookkeeping add no evidence gaps.
  if (/^(?:\d+ source records? read;|Read \d+ of \d+ retrieved records;|evidence gate approved |strongest evidence is |every cited date is reliable|(?:two|\d+) independent source families agree)/i.test(text)) return '';
  const plain = [...evidenceWording].reduce((value, [internal, owner]) => value.replaceAll(internal, owner), text);
  return /\b(?:confidence|T\d+|unknown lineage|corroboration credit|high-authority|agreement bonus|derivation famil(?:y|ies)|weak signal)\b/i.test(plain) ? '' : plain;
}

export function ownerEvidenceNote(confidence, answer = '') {
  if (confidence?.percent === 100 && Array.isArray(confidence.missing) && confidence.missing.length === 0) return '';
  // Compare prose on both sides, ignoring presentation punctuation, so the
  // five-part answer keeps its exact facts without a repeated assessment panel.
  const comparable = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const shown = comparable(String(answer));
  const seen = new Set();
  const list = values => Array.isArray(values) ? values : [];
  const omitted = new Set();
  for (const item of list(confidence?.deductions)) {
    if (item?.connector || item?.private_detail) {
      omitted.add(item.reason);
      omitted.add(item.missing);
    } else if (item?.missing && String(answer).includes(item.missing)) {
      // Coverage already names the missing evidence for this check.
      omitted.add(item.reason);
    }
  }
  const remaining = values => (Array.isArray(values) ? values : []).filter(value => typeof value === 'string')
    .filter(value => !omitted.has(value))
    .map(value => ownerOutputText(value).split(/(?<=\n)/).map(metadataWording).join('')
      .trim().replace(/[.!?;\s]+$/, ''))
    .filter(value => {
      const key = comparable(value);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return !` ${shown} `.includes(` ${key} `);
    });
  const reasons = remaining([...list(confidence?.basis), ...list(confidence?.reasons)]);
  const missing = remaining(confidence?.missing);
  if (!reasons.length && !missing.length && seen.size) return '';
  const detail = [reasons.join('; '), missing.length ? `Still needed: ${missing.join('; ')}` : ''].filter(Boolean).join('; ');
  return detail ? `${detail}; this answer may be incomplete.`
    : 'Some supporting evidence is still missing, so this answer may be incomplete.';
}

// The only removable answer format is the standalone server score line from
// money-confidence.js:confidenceText and money-query-confidence.js:moneyConfidence.
// Frozen money baselines preserve that same format in line/display fields.
// Document ownerConfidenceLine appends Why/Missing on the same line: preserve
// that entire line, because removing any part could erase evidence. Model
// labels, tables and split blocks deliberately remain outside this boundary.
export function ownerOutputText(answer) {
  if (typeof answer !== 'string') return answer;
  const serverLine = /^Confidence: (?:High|Medium|Low) \((?:100|[1-9]?\d)%\)$/;
  const isServerLine = line => {
    // Normalize only the comparison copy. Kept lines, including their original
    // whitespace and terminators, must never be rewritten or trimmed.
    const plain = line.trim()
      .replace(/^(?:(?:>[ \t]*|[-+*][ \t]+|\d+[.)][ \t]+))*/, '')
      .replace(/[*_]/g, '').trim();
    return serverLine.test(plain);
  };
  // The ledger also uses its missing check as the default gap in incomplete
  // readings. Match only that generated footer, leaving cited prose intact.
  const estimates = answer.lastIndexOf('\nEstimates: ');
  if (estimates >= 0 && (answer.startsWith('\nEstimates: Unproved movements are likely classifications based on the recorded ledger,', estimates)
      || answer.startsWith('\nEstimates: Transaction categories may be estimates. I have not checked for missing records', estimates))) {
    const missing = answer.lastIndexOf('\nMissing or counted twice: ', estimates);
    if (missing >= 0 && answer.startsWith('\nMissing or counted twice: ' + bankGap, missing)
        && answer.indexOf('\n', missing + 1) === estimates) {
      answer = answer.slice(0, missing) + answer.slice(missing).replace(bankGap, bankCheck);
    }
  }
  return answer.split(/(?<=\n)/).filter(line => !isServerLine(line)).join('');
}

// Compatibility export; every consumer uses the same whole-line boundary.
export const hideConfidenceLine = ownerOutputText;
