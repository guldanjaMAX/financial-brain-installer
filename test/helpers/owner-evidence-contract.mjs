import assert from 'node:assert/strict';

// The owner keeps the evidence, while canonical score fields stay testable in
// the response object. Compare words so punctuation changes cannot hide a gap.
const words = text => String(text).replace(/\x1b\[[0-9;]*m/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const bankCheck = 'I have not checked when bank records were last updated, whether any accounts or dates are missing, or which transactions need review.';
const ownerWording = new Map([
  ['The compatibility ledger reading has no money-tool confidence assessment.', bankCheck],
  ['The recorded ledger reading has no connection, freshness and ambiguity confidence assessment.', bankCheck],
  ['The money-tool assessment of connected accounts, synced dates, missing periods and uncertain movements.', bankCheck],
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
export function assertOwnerEvidence(text, confidence) {
  assert.equal(typeof text, 'string');
  assert.ok(text.trim(), 'owner output is populated');
  assert.doesNotMatch(text, /\bConfidence:\s*(?:High|Medium|Low)\b|\b(?:High|Medium|Low)\s*\(\s*\d+(?:\.\d+)?\s*%\s*\)/i,
    'computed confidence labels and percentages stay internal');
  if (!confidence || confidence.percent === 100 && !confidence.missing?.length) return;
  assert.doesNotMatch(text, /\b(?:confidence|T\d+|corroboration credit|high-authority|agreement bonus|unknown lineage|weak signal)\b/i);
  const details = [...(confidence.basis || []), ...(confidence.reasons || []), ...(confidence.missing || [])];
  assert.ok(details.length, 'the expected evidence decision is populated');
  for (const detail of details) {
    // A paired check is represented by its missing evidence in coverage.
    if (confidence.deductions?.some(d => d.reason === detail && d.missing && text.includes(d.missing))) continue;
    if (/^(?:\d+ source records? read;|Read \d+ of \d+ retrieved records;|evidence gate approved |strongest evidence is |every cited date is reliable|(?:two|\d+) independent (?:T1 or T2 )?source families agree)/i.test(detail)) continue;
    let expected = detail;
    if (/unknown lineage/.test(detail)) continue;
    if (/no high-authority agreement bonus|independent corroboration is not established|^single supporting document$/.test(detail))
      expected = 'I could not confirm this with a second independent source';
    if (/high-authority citations resolve/.test(detail)) expected = 'Some citations refer to the same original record';
    for (const [internal, owner] of ownerWording) expected = expected.replaceAll(internal, owner);
    assert.ok(` ${words(text)} `.includes(` ${words(expected)} `), 'each computed reason and missing record stays in the owner answer');
  }
}
