import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { answerSelfcheckLines } from '../../operations/answer-selfcheck.mjs';
import { queryMoney } from '../src/lib/money-query.js';

// A December run: "last month" is November, "three months back" is September.
const now = () => Date.parse('2026-12-13T21:50:00Z');
const cited = async () => true;
// The CLI's own definition of a disagreement that prints the review line.
const flagged = row => ['small', 'large'].includes(row.difference) ||
  row.pass === false && row.difference === 'unknown' && ['verified', 'limited'].includes(row.coverage);
const REVIEW = /needs an installer review/u;
const deposit = 504509, transfer = 1000000, vendor = 108829;

// The shape seen on a correct Brain: money moved from a household account to
// a business account every month. The engine reads both legs as the owner's
// own transfer. The comparison's first reading cannot pair them, because the
// accounts belong to different entities (or the bank text names no account).
function ledger(t, { out = 'TRANSFER TO ACCOUNT 1111', into = 'TRANSFER FROM ACCOUNT 4444', category = null } = {}) {
  const f = fixture(t);
  f.account('business-checking');
  f.account('home-checking', { entity: 'household', mask: '4444' });
  for (const month of ['09', '10', '11']) {
    f.row('client-a-' + month, 'business-checking', 400000, { day: `2026-${month}-03`, payee: 'Synthetic client A' });
    f.row('move-out-' + month, 'home-checking', transfer, { day: `2026-${month}-12`, direction: 'outflow', memo: out, category: category && category + '_OUT' });
    f.row('move-in-' + month, 'business-checking', transfer, { day: `2026-${month}-12`, memo: into, category: category && category + '_IN' });
  }
  f.row('client-b', 'business-checking', deposit, { day: '2026-11-17', payee: 'Synthetic client B' });
  f.row('vendor', 'business-checking', vendor, { day: '2026-11-05', direction: 'outflow', payee: 'Synthetic vendor' });
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  return f;
}

// Change one engine answer the way a real fault would, leaving the bank records alone.
const engineFault = (matches, change) => async (env, body, options) => {
  const result = await queryMoney(env, body, options);
  if (matches(body)) change(result.rows);
  return result;
};
const lastMonth = text => body => body.sql.includes(text) && body.from === '2026-11-01' && body.through === '2026-11-30';

for (const [name, wording] of Object.entries({
  'accounts in two entities': {},
  'bank category with no account named': { out: 'ONLINE TRANSFER', into: 'ONLINE TRANSFER', category: 'TRANSFER' },
  'only the paying side names the account': { into: 'DEPOSIT' },
})) {
  test(`an own transfer the first reading cannot pair is not reported as a wrong figure: ${name}`, async t => {
    const f = ledger(t, wording);
    const kinds = await f.query("SELECT DISTINCT money_kind FROM txn WHERE txn_uid LIKE 'move-%'");
    assert.deepEqual(kinds, [{ money_kind: 'own_transfer' }], 'the engine reads both legs as the owner\'s own transfer');
    const result = await answerSelfcheck(f.env, { now, retrieve: cited });
    assert.deepEqual(result.money.filter(flagged).map(row => row.question), [], 'no question is a disagreement');
    for (const question of [1, 2, 5, 6, 8, 9]) {
      const row = result.money[question - 1];
      // Not settled is never a pass: the owner line stays "not complete yet".
      assert.deepEqual([row.pass, row.difference, row.coverage, row.reason, row.reason_code],
        [false, 'unknown', 'incomplete', 'movement_unsettled', 'FIGURE_UNAVAILABLE'], `question ${question}`);
    }
    assert.equal(result.money[6].pass, true, 'the duplicate-posting question is unaffected');
    const [line] = answerSelfcheckLines(result);
    assert.doesNotMatch(line, REVIEW);
    assert.match(line, /^Some answer checks are not complete yet\./u);
    assert.doesNotMatch(JSON.stringify(result), /1000000|504509|400000|Synthetic|4444/u, 'no amount, name or account leaves the check');
  });
}

test('a loan payment to an account with no postings yet, and a refund, are not reported as wrong figures', async t => {
  const f = fixture(t);
  f.account('business-checking');
  f.account('home-checking', { entity: 'household', mask: '4444' });
  f.account('home-loan', { entity: 'household', kind: 'loan', mask: '5555' });
  f.row('client-b', 'business-checking', deposit, { day: '2026-11-17', payee: 'Synthetic client B' });
  f.row('vendor', 'business-checking', vendor, { day: '2026-11-05', direction: 'outflow', payee: 'Synthetic vendor' });
  f.row('loan-out', 'home-checking', 70318, { day: '2026-11-20', direction: 'outflow', memo: 'LOAN PAYMENT TO 5555', category: 'LOAN_PAYMENTS' });
  f.row('refund', 'business-checking', 4999, { day: '2026-11-09', memo: 'REFUND SYNTHETIC STORE', payee: 'Synthetic store' });
  assert.deepEqual(await f.query("SELECT txn_uid,money_kind FROM txn WHERE txn_uid IN ('loan-out','refund') ORDER BY txn_uid"),
    [{ txn_uid: 'loan-out', money_kind: 'loan_payment' }, { txn_uid: 'refund', money_kind: 'refund' }]);
  const result = await answerSelfcheck(f.env, { now, retrieve: cited });
  assert.deepEqual(result.money.filter(flagged).map(row => row.question), []);
  assert.deepEqual([1, 2].map(question => result.money[question - 1].reason), ['movement_unsettled', 'movement_unsettled']);
  // The same ledger with the vendor payment also missing from spending is still a wrong figure.
  const dropped = await answerSelfcheck(f.env, { now, retrieve: cited,
    query: engineFault(lastMonth('expense_minor'), rows => { rows[0].figure -= vendor; }) });
  assert.equal(flagged(dropped.money[1]), true);
});

for (const memo of ['CHARGEBACK CREDIT', 'DISPUTE WON', 'PROVISIONAL CREDIT', 'CHECK 1234 REVERSED', 'IRS TREAS 310 TAX REF']) {
  test(`money given back is not reported as a wrong income figure: ${memo}`, async t => {
    const f = fixture(t);
    f.account('business-checking');
    f.row('client-b', 'business-checking', deposit, { day: '2026-11-17', payee: 'Synthetic client B' });
    f.row('back', 'business-checking', 4999, { day: '2026-11-09', memo, payee: 'Synthetic bank' });
    assert.deepEqual(await f.query("SELECT money_kind,income_minor FROM txn WHERE txn_uid='back'"), [{ money_kind: 'refund', income_minor: 0 }]);
    const result = await answerSelfcheck(f.env, { now, retrieve: cited, question: 1 });
    assert.deepEqual([flagged(result.money[0]), result.money[0].pass, result.money[0].reason], [false, false, 'movement_unsettled']);
    // A real deposit missing beside it, or one cent too much, is still a wrong figure.
    for (const change of [-deposit, 1]) {
      const wrong = await answerSelfcheck(f.env, { now, retrieve: cited, question: 1,
        query: engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure += change; }) });
      assert.deepEqual([flagged(wrong.money[0]), wrong.money[0].reason_code], [true, 'FIGURE_MISMATCH']);
    }
  });
}

for (const [name, question, query] of [
  ['income off by one cent', 1, engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure += 1; })],
  ['a real deposit dropped from income', 1, engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure -= deposit; })],
  ['a real deposit counted twice', 1, engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure += deposit; })],
  ['the transfer counted as income and a deposit dropped', 1, engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure += transfer - deposit; })],
  ['a vendor payment dropped from spending', 2, engineFault(lastMonth('expense_minor'), rows => { rows[0].figure -= vendor; })],
  ['spending off by one cent', 2, engineFault(lastMonth('expense_minor'), rows => { rows[0].figure += 1; })],
  ['the wrong largest payer', 5, engineFault(body => body.sql.includes('ranking=1'), rows => { rows[0].label = 'synthetic client a'; })],
  ['the largest payer with the wrong total', 5, engineFault(body => body.sql.includes('ranking=1'), rows => { rows[0].figure -= 1; })],
  ['own transfers overstated', 6, engineFault(lastMonth("money_kind='own_transfer'"), rows => { rows[0].figure += vendor; })],
  ['own transfers off by one cent', 6, engineFault(lastMonth("money_kind='own_transfer'"), rows => { rows[0].figure -= 1; })],
  ['an invented recurring payer', 8, engineFault(body => body.sql.includes('prior_day'), rows => { rows.push({ currency: 'USD', label: 'synthetic client c', figure: 400000, evidence: 2 }); })],
  ['income three months back off by one cent', 9, engineFault(body => body.sql.includes('SUM(income_minor)') && body.from === '2026-09-01', rows => { rows[0].figure -= 1; })],
]) {
  test(`a real difference beside the same transfer still needs a review: ${name}`, async t => {
    const f = ledger(t);
    const result = await answerSelfcheck(f.env, { now, query, retrieve: cited });
    const row = result.money[question - 1];
    assert.equal(flagged(row), true, JSON.stringify(row));
    assert.ok(['FIGURE_MISMATCH', 'RESULT_KEYS_MISMATCH'].includes(row.reason_code));
    assert.deepEqual(answerSelfcheckLines(result), ['A money check needs an installer review.']);
  });
}

test('a difference with no transfer in the records still needs a review', async t => {
  const f = fixture(t);
  f.account('business-checking');
  f.row('client-b', 'business-checking', deposit, { day: '2026-11-17', payee: 'Synthetic client B' });
  f.row('vendor', 'business-checking', vendor, { day: '2026-11-05', direction: 'outflow', payee: 'Synthetic vendor' });
  for (const [text, change] of [['SUM(income_minor)', -deposit], ['expense_minor', -vendor], ['expense_minor', 100]]) {
    const result = await answerSelfcheck(f.env, { now, retrieve: cited,
      query: engineFault(lastMonth(text), rows => { rows[0].figure += change; }) });
    assert.deepEqual(result.money.filter(flagged).map(row => row.reason_code), ['FIGURE_MISMATCH'], text);
  }
});

test('a transfer-worded payment to an outside person is still spending the engine must count', async t => {
  const f = ledger(t);
  // No equal posting in another account, but the words alone make it unsettled.
  // The engine counts it; dropping it together with a real vendor payment is still caught.
  f.row('outside', 'business-checking', 25000, { day: '2026-11-08', direction: 'outflow', memo: 'ZELLE TRANSFER TO SYNTHETIC PERSON', payee: 'Synthetic person' });
  const dropped = await answerSelfcheck(f.env, { now, retrieve: cited,
    query: engineFault(lastMonth('expense_minor'), rows => { rows[0].figure -= 25000 + vendor; }) });
  assert.equal(flagged(dropped.money[1]), true);
});

test('known limit: one whole unsettled posting left out by the engine is reported as not settled, never as passed', async t => {
  const f = ledger(t);
  f.row('outside', 'business-checking', 25000, { day: '2026-11-08', direction: 'outflow', memo: 'ZELLE TRANSFER TO SYNTHETIC PERSON', payee: 'Synthetic person' });
  const result = await answerSelfcheck(f.env, { now, retrieve: cited,
    query: engineFault(lastMonth('expense_minor'), rows => { rows[0].figure -= 25000; }) });
  // The bank records cannot say whose money this was, so the check abstains.
  assert.deepEqual([result.money[1].pass, flagged(result.money[1]), result.money[1].reason], [false, false, 'movement_unsettled']);
  assert.match(answerSelfcheckLines(result)[0], /^Some answer checks are not complete yet\./u);
});

test('the first disagreement stands when the second reading cannot be read or is too large to prove', async t => {
  const f = ledger(t);
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = sql => {
    if (sql.includes('mirrored AS MATERIALIZED')) throw new Error('D1_ERROR: synthetic');
    return prepare(sql);
  };
  const unread = await answerSelfcheck(f.env, { now, retrieve: cited });
  assert.deepEqual(unread.money.filter(flagged).map(row => row.question), [1, 2, 5, 6, 8, 9]);
  assert.match(answerSelfcheckLines(unread)[0], REVIEW);

  const many = ledger(t);
  // Forty-one more unsettled postings in the month: too many to prove which ones explain the gap.
  for (let n = 0; n < 41; n++) {
    many.row('extra-out-' + n, 'home-checking', 1000 + n, { day: '2026-11-20', direction: 'outflow', memo: 'TRANSFER TO ACCOUNT 1111' });
    many.row('extra-in-' + n, 'business-checking', 1000 + n, { day: '2026-11-20', memo: 'TRANSFER FROM ACCOUNT 4444' });
  }
  // The engine sets all of them aside: it agrees with the whole second reading, so no search is needed.
  const whole = await answerSelfcheck(many.env, { now, retrieve: cited });
  assert.deepEqual([flagged(whole.money[0]), whole.money[0].reason], [false, 'movement_unsettled']);
  // It counts one of them as income: which one cannot be proven among so many, so the difference stands.
  const result = await answerSelfcheck(many.env, { now, retrieve: cited,
    query: engineFault(lastMonth('SUM(income_minor)'), rows => { rows[0].figure += 1000; }) });
  assert.equal(flagged(result.money[0]), true);
  assert.equal(result.money[0].reason_code, 'FIGURE_MISMATCH');
});

test('a Brain whose figures agree never runs the second reading', async t => {
  const f = fixture(t);
  f.account('business-checking');
  f.account('savings', { kind: 'savings', mask: '2222' });
  f.row('client-b', 'business-checking', deposit, { day: '2026-11-17', payee: 'Synthetic client B' });
  f.row('move-out', 'business-checking', 14567, { day: '2026-11-18', direction: 'outflow', memo: 'TRANSFER TO ACCOUNT 2222' });
  f.row('move-in', 'savings', 14567, { day: '2026-11-18', memo: 'TRANSFER FROM ACCOUNT 1111' });
  const result = await answerSelfcheck(f.env, { now, retrieve: cited });
  assert.deepEqual([1, 2, 5, 6].map(question => result.money[question - 1].pass), [true, true, true, true]);
  assert.equal(f.calls.some(sql => sql.includes('mirrored AS MATERIALIZED')), false);
});
