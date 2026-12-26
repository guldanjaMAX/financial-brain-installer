import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { inDollars } from '../src/lib/money-in-dollars.js';
import { queryMoney } from '../src/lib/money-query.js';
import { boundMoneyMcpReply, moneyReplyBytes } from '../src/lib/money-query-contract.js';

const expand = (gap, c) => {
  const { reason_index, missing_index, ...fields } = gap;
  if (reason_index !== undefined) fields.why = c.reasons[reason_index];
  if (missing_index !== undefined) fields.missing = c.missing[missing_index];
  return fields;
};

test('an ordinary summary sends each reason once and keeps every measured gap', async t => {
  const f = book(t);
  t.mock.method(Date, 'now', () => NOW);
  f.account('cash');
  f.coverage('cash', '2026-10-04', '2026-10-27');
  f.row('cash', 9011, { direction: 'inflow', memo: 'ACH CREDIT' });
  f.row('cash', 1201, { pending: 1 });
  const args = { preset: 'summary', measure: 'received', period_from: '2026-10-01', period_to: '2026-10-31', include_coverage: true };
  const original = await queryMoney(f.env, args);
  const full = JSON.parse(JSON.stringify(inDollars(original)(original)));
  assert.equal(full.rows[0].cents, 9011);
  assert.ok(full.confidence.gaps.some(g => full.confidence.reasons.includes(g.why)));
  for (const [where, call] of SURFACES) {
    const { payload, text } = await call(f.env, 'brain_money_query', args);
    const { confidence, ...facts } = payload, { confidence: original, ...before } = full;
    assert.deepEqual(facts, before, where);
    assert.equal(confidence.percent, original.percent);
    assert.deepEqual(confidence.gaps.map(g => expand(g, confidence)), original.gaps);
    assert.deepEqual(confidence.caveats, original.caveats);
    assert.equal(payload.confidence_text, undefined);
    assert.ok(text.length < JSON.stringify(full).length);
  }
});

test('partial rows keep unknown warnings, both assessments and exact figures', () => {
  const warning = 'The last week is missing. The amount may be low.';
  const check = 'Check the last week.';
  const gap = { code: 'input_incomplete', why: warning, missing: check, rows: 3, inflow_minor: 23456 };
  const extra = { code: 'another_check', why: 'Another check is still open.' };
  const c = { level: 'Low', percent: 0, reasons: [warning], missing: [check], gaps: [gap], selection_gaps: [gap, extra] };
  const full = { confidence: c, answer_confidence: c, complete: false, rows: [{ cents: 1412 }], row_count: 1,
    confidence_text: 'A separate warning that is not in the score.' };
  const result = boundMoneyMcpReply(full, moneyReplyBytes);
  assert.deepEqual(result.rows, full.rows);
  assert.equal(result.confidence_text, full.confidence_text);
  for (const score of [result.confidence, result.answer_confidence]) {
    assert.equal(score.gaps[0].reason_index, 0);
    assert.deepEqual(expand(score.gaps[0], score), gap);
    assert.deepEqual(score.selection_gaps.map(g => expand(g, score)), [extra]);
  }
  assert.deepEqual(full.confidence.gaps, [gap]);
});

test('shared reasons retain party amounts and point to the right checks after grouping', () => {
  const why = 'has no complete party type certificate: no name. The figure remains provisional.';
  const rows = [{ cents: 500 }, { cents: 903 }];
  const reasons = ['USD $5.00 for one ' + why, 'USD $9.03 for two ' + why, 'The total may be low.'];
  const check = 'Supply complete statements or successfully synced history and confirm these coverage dates.';
  const missing = ['Account ending 1111: 2026-09-01 through 2026-09-02 (2 days). ' + check,
    'Account ending 2222: 2026-10-01 through 2026-10-03 (3 days). ' + check, 'Check fees.'];
  const gaps = [{ code: 'fees', why: reasons[2], missing: missing[2], amount_minor: 75 }];
  const reply = boundMoneyMcpReply({ rows, complete: true, confidence: { percent: 50, level: 'Low', reasons, missing, gaps } }, moneyReplyBytes);
  assert.deepEqual(reply.rows, rows);
  const c = reply.confidence;
  assert.equal(c.reasons.length, 2);
  assert.match(c.reasons[0], /USD \$5.00 for one.*USD \$9.03 for two/);
  assert.equal(c.missing.length, 2);
  assert.ok(c.missing[0].includes(missing[0].split(check)[0].trim()));
  assert.ok(c.missing[0].includes(missing[1]));
  assert.deepEqual(expand(c.gaps[0], c), gaps[0]);
});

test('certified SQL says each reason once, keeps every amount and date, and removes duplicate gap text', () => {
  const why = 'has no complete party type certificate: no name. The figure remains provisional.';
  const reasons = ['USD $5.00 for one ' + why, 'USD $9.03 for two ' + why];
  const check = 'Supply complete statements or successfully synced history and confirm these coverage dates.';
  const missing = ['Account ending 1111: 2026-09-01 through 2026-09-02 (2 days). ' + check,
    'Account ending 2222: 2026-10-01 through 2026-10-03 (3 days). ' + check];
  const gaps = [{ code: 'uncertain', why: reasons[1], missing: missing[0], amount_minor: 903 }];
  const cert = { id: 'synthetic' };
  const receipt = boundMoneyMcpReply({ rows: [{ cents: 1403 }], complete: true, certificate: cert,
    evidence: { accounts: [] }, confidence: { percent: 50, level: 'Low', reasons, missing, gaps } }, moneyReplyBytes);
  assert.deepEqual(receipt.certificate, cert);
  assert.deepEqual(receipt.confidence.reasons, ['USD $5.00 for one, USD $9.03 for two. Each ' + why]);
  assert.deepEqual(receipt.confidence.missing, ['Account ending 1111: 2026-09-01 through 2026-09-02 (2 days). ' +
    'Account ending 2222: 2026-10-01 through 2026-10-03 (3 days). ' + check]);
  assert.deepEqual(receipt.confidence.gaps, [{ code: 'uncertain', amount_minor: 903, reason_index: 0, missing_index: 0 }]);
});

test('a certified list keeps the rows and names every amount while sharing the same warning', () => {
  const why = 'has no complete party type certificate: party identity is unresolved or maps to several groups. The figure remains provisional.';
  const reasons = ['USD $5.00 for one ' + why, 'USD $9.03 for two ' + why];
  const rows = [{ payee: 'one', cents: 500 }, { payee: 'two', cents: 903 }];
  const complete = { rows, complete: true, certificate: { id: 'list' }, evidence: { accounts: [] },
    confidence: { percent: 50, level: 'Low', reasons, missing: ['Check both payments.'], gaps: [] } };
  const result = boundMoneyMcpReply(complete, moneyReplyBytes);
  assert.deepEqual(result.rows, rows);
  assert.deepEqual(result.certificate, complete.certificate);
  assert.deepEqual(result.confidence.reasons, ['USD $5.00 for one, USD $9.03 for two. Each ' + why]);
  assert.deepEqual(result.confidence.missing, complete.confidence.missing);
});
