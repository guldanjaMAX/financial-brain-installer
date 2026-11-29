import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';

const fallback = 'This bank reading contains no quantified amount for the requested scope; the account or period evidence is incomplete.';
const firstGap = {
  reason: 'period_outside_coverage',
  detail: 'Bank history is missing for both requested accounts.',
  accounts: [{ account_mask: '1234' }, { account_mask: '5678' }],
  from: '2026-09-01',
  to: '2026-09-30',
};
const secondGap = {
  reason: 'ledger_unavailable',
  detail: 'The bank connection also needs review.',
  accounts: [{ account_mask: '9999' }],
  from: '2026-10-01',
  to: '2026-10-31',
};
const finalize = gaps => finalizeOwnerLedgerAnswer({ answer: null, ledger: null, gaps });
const coverage = answer => answer.split('\n').find(line => line.startsWith('Coverage: '));
const requestedScope = 'Coverage: Accounts: ending 1234, ending 5678. Dates: 2026-09-01 through 2026-09-30.';

test('a refusal leads with the missing evidence and names the requested scope', () => {
  const { answer } = finalize([firstGap]);
  assert.ok(answer.startsWith(firstGap.detail + '\n'));
  assert.equal(coverage(answer), requestedScope);
});

test('the first gap leads and the answer flags further gaps', () => {
  const { answer } = finalize([firstGap, secondGap]);
  assert.ok(answer.startsWith(firstGap.detail + '\n'));
  assert.match(answer, /Additional evidence gaps were found\./);
  assert.equal(coverage(answer), requestedScope);
});

test('a refusal without gaps retains the exact fallback sentence', () => {
  const { answer } = finalize([]);
  assert.equal(answer.split('\n')[0], fallback);
});

test('refusals preserve base confidence and add no monetary amounts', () => {
  const amounts = answer => answer
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\bending \d{1,4}\b/g, '')
    .match(/\d[\d,.]*/g) || [];
  const base = finalize([]);
  assert.deepEqual(amounts(base.answer), []);
  for (const gaps of [[], [firstGap], [firstGap, secondGap]]) {
    const result = finalize(gaps);
    assert.equal(result.confidence.percent, 0);
    assert.equal(result.confidence.level, 'Low');
    assert.equal(result.confidence.band, 'Low');
    assert.deepEqual(result.confidence, { ...base.confidence,
      basis: [...base.confidence.basis, ...gaps.map(gap => gap.detail)],
    });
    assert.deepEqual(amounts(result.answer), amounts(base.answer));
  }
});
