// Found with a real Claude (REALCLAUDE82A-1224). 104 of 140 answers said that
// the last four digits are not recorded, right beside names that show them:
// SimpleFIN puts them in the account's name, "Downtown Checking (4410)".
import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { moneyBankAccount } from '../src/lib/money-format.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';

const NOW = Date.parse('2025-12-31T19:00:00Z'), now = () => NOW;
const UNKNOWN = /last (?:4|four) not recorded|ending unavailable|last four unknown|last four unavailable/i;
function book(t, label = 'Downtown Checking (4410)', mask = null) {
  t.mock.method(Date, 'now', now);
  const f = overviewFixture(t);
  f.account('downtown', 'live'); f.connection('downtown', 'simplefin');
  f.run('UPDATE fin_accounts SET mask=?,label=?,institution=?', mask, label, 'Desert First Bank');
  f.row('sale', 'downtown', '2025-12-10', 12500, 'inflow', { description: 'Client payment' });
  f.row('rent', 'downtown', '2025-12-11', 42000, 'outflow', { description: 'Office rent' });
  return f;
}
const summary = f => queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: '2025-12-01', period_to: '2025-12-31', include_coverage: true }, { now });
const texts = result => JSON.stringify([result.bank_tie_out, result.bank_history_gaps, result.evidence, result.confidence.missing, result.coverage_text, result.accounts]);

test('a total names the account by the digits in its name', async t => {
  const result = await summary(book(t));
  assert.equal(result.rows[0].cents, 42000);
  assert.equal(result.evidence.accounts[0].last4, '4410');
  assert.doesNotMatch(texts(result), UNKNOWN);
  assert.match(result.bank_tie_out.coverage_text, /^Downtown Checking \(4410\) \(Desert First Bank\)/);
});

test('so do the overview, the balances and a payment that was looked for', async t => {
  const f = book(t), overview = await overviewMoney(f.env, { now });
  assert.equal(overview.accounts[0].last4, '4410');
  assert.doesNotMatch(texts(overview), UNKNOWN);
  assert.doesNotMatch(JSON.stringify(await queryMoney(f.env, { preset: 'balances' }, { now })), UNKNOWN);
  const found = await queryMoney(f.env, { preset: 'find_payment', amount: 420, date: '2025-12-11' }, { now });
  assert.equal(found.rows[0].account_last4, '4410');
  assert.doesNotMatch(JSON.stringify([found.answer, found.rows]), UNKNOWN);
});

test('an account without digits is still said to have none, and stored digits win', async t => {
  await t.test('no digits', async t => {
    const result = await summary(book(t, 'Downtown Checking'));
    assert.equal(result.evidence.accounts[0].last4, null);
    assert.match(result.bank_tie_out.coverage_text, /last four not recorded/);
  });
  await t.test('stored digits', async t => {
    const result = await summary(book(t, 'Old card (4410)', '1234'));
    assert.equal(result.evidence.accounts[0].last4, '1234');
    assert.match(result.bank_tie_out.coverage_text, /^Account ending 1234/);
  });
  assert.equal(moneyBankAccount({ institution: 'Desert First Bank', label: 'Old card (4410)', mask: '1234' }), 'Desert First Bank, Old card (4410) (your account ending 1234)');
  assert.equal(moneyBankAccount({ institution: 'Desert First Bank', label: 'Card (1234)', mask: '1234' }), 'Desert First Bank, Card (1234)', 'the digits once');
});

test('the digits in a name change no reading: the ledger column stays as recorded', async t => {
  const f = book(t), result = await queryMoney(f.env, { sql: 'SELECT account,money_kind,estimate_reason FROM txn ORDER BY id' }, { now });
  assert.deepEqual(result.rows.map(row => row.account), [null, null]);
});
