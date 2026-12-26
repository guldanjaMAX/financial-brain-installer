import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { SURFACES } from './helpers/money-surfaces.mjs';
import { inDollars } from '../src/lib/money-in-dollars.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { boundMoneyMcpReply, moneyReplyBytes } from '../src/lib/money-query-contract.js';

// A made-up household: bank history with holes, deposits and payments that nobody has sorted.
function household(t, size = 5, rows = 5) {
  const f = book(t), accounts = [['cash', '1001', 'checking'], ['shop', '1002', 'checking'], ['save', '1003', 'savings'], ['card', '1004', 'card'], ['loan', '1005', 'loan']].slice(0, size);
  t.mock.method(Date, 'now', () => NOW);
  for (const [slug, mask, kind] of accounts) f.account(slug, { mask, kind });
  f.coverage('cash', '2026-10-04', '2026-10-27');
  f.coverage('shop', '2026-10-10', '2026-10-31');
  if (size > 2) f.coverage('save', '2026-10-01', '2026-10-20');
  let cents = 101137;
  for (const [slug] of accounts)
    for (const [day, direction, memo] of [['2026-10-05', 'inflow', 'ACH CREDIT'], ['2026-10-11', 'outflow', 'PAYPAL TRANSFER'], ['2026-10-12', 'outflow', 'Zelle to Sam Rivers'],
      ['2026-10-17', 'inflow', 'PAYMENT THANK YOU'], ['2026-10-23', 'outflow', 'Online transfer to savings']].slice(0, rows)) f.row(slug, cents += 1317, { day, direction, memo });
  return f;
}
const PERIOD = { period_from: '2026-10-01', period_to: '2026-10-31' };
const SPENT = "SELECT SUM(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'";
const ROWS = "SELECT posted_on,account,direction,amount_minor FROM txn WHERE account<>'1005' AND posted_on BETWEEN '2026-10-01' AND '2026-10-31' ORDER BY posted_on,id";
const FIGURE = /(?:[A-Z]{2,3} ?)?[$€£]?\d[\d,]*\.\d{2}|\d{4}-\d{2}-\d{2}|\d+ days/g;
const holds = (said, line, name) => { for (const figure of [...line.match(FIGURE) ?? [], ...line.match(/^Account (?:ending )?(\d{4})/)?.slice(1) ?? []]) assert.ok(said.includes(figure), `${name}: ${figure} of ${line}`); };
/** A sentence without its account, amounts and dates. Two of these are the same reason said twice. */
const words = line => line.replace(FIGURE, '#').replace(/\b\d{4}\b/g, '#').replace(/(?:#|and|through|,|;|\(|\)| )+/g, ' ');
const twice = lines => lines.map(words).filter((text, at, all) => all.indexOf(text) !== at);
const size = value => JSON.stringify(value).length;

test('a money reply says each reason once and keeps every amount, date, account and measured gap', async t => {
  const f = household(t);
  for (const args of [{ preset: 'summary', measure: 'spent', include_coverage: true, ...PERIOD }, { sql: SPENT, ...PERIOD }, { sql: ROWS, ...PERIOD }]) {
    const read = await queryMoney(f.env, args), full = JSON.parse(JSON.stringify(inDollars(read, args.sql)(read)));
    assert.ok(twice(full.confidence.reasons).length > 5, 'the evidence check itself still writes a line for each account');
    for (const [where, call] of SURFACES) {
      const name = `${where} ${args.preset ?? args.sql.slice(0, 20)}`;
      const { payload } = await call(f.env, 'brain_money_query', args), { confidence } = payload, before = full.confidence;
      assert.deepEqual(twice(confidence.reasons), [], name);
      assert.deepEqual(twice(confidence.missing), [], name);
      const said = confidence.reasons.join('\n'), asked = confidence.missing.join('\n');
      for (const line of before.reasons) holds(said, line, name);
      for (const line of before.missing) for (const figure of line.match(FIGURE) ?? []) assert.ok(said.includes(figure) || asked.includes(figure), `${name}: ${figure} of ${line}`);
      // Rows, evidence, dates and dollars beside the reasons are the same.
      assert.deepEqual(payload.rows, full.rows, name);
      assert.deepEqual(payload.in_dollars, full.in_dollars, name);
      assert.deepEqual(payload.certificate, full.certificate, name);
      assert.deepEqual([confidence.percent, confidence.level, confidence.caveats], [before.percent, before.level, before.caveats], name);
      // Every measured gap is there with its amounts, and points to the line that holds its own words.
      const bare = ({ why, missing, reason_index, missing_index, ...gap }) => gap;
      assert.deepEqual(confidence.gaps.map(bare), before.gaps.filter(gap => args.preset || gap.code !== 'evidence_score').map(bare), name);
      for (const gap of confidence.gaps) if (gap.reason_index !== undefined) assert.ok(confidence.reasons[gap.reason_index], name);
      assert.ok(size([confidence.reasons, confidence.missing]) < size([before.reasons, before.missing]) * 0.75, `${name}: ${size([confidence.reasons, confidence.missing])} of ${size([before.reasons, before.missing])}`);
    }
  }
});

for (const [name, accounts, rows, detail] of [['a small book', 1, 1, undefined], ['a household', 5, 5, 'summary']]) test(`the overview of ${name} says each reason once in a chat, with its accounts, and changes no month or balance`, async t => {
  const f = household(t, accounts, rows);
  const full = JSON.parse(JSON.stringify(await overviewMoney(f.env))), before = full.confidence;
  for (const [where, call] of SURFACES) {
    const { payload } = await call(f.env, 'brain_money_overview'), { confidence } = payload;
    assert.equal(payload.coverage_detail, detail, where);
    assert.deepEqual(twice(confidence.reasons), [], where);
    assert.deepEqual(twice(confidence.missing), [], where);
    assert.equal(payload.confidence_text, `Confidence: ${confidence.level} (${confidence.percent}%)`, 'the same lines are not sent a second time as one text');
    const said = confidence.reasons.join('\n');
    for (const line of before.reasons) holds(said, line, where);
    assert.deepEqual([payload.months, payload.window, confidence.percent, confidence.gaps?.length], [full.months, full.window, before.percent, before.gaps?.length], where);
    assert.equal(payload.accounts.length, accounts);
    for (const [at, { unverified_dates, ...account }] of payload.accounts.entries()) {
      for (const [field, value] of Object.entries(account)) assert.deepEqual(value, full.accounts[at][field], `${where}: ${field}`);
      if (detail) assert.deepEqual(unverified_dates, full.accounts[at].gaps.map(({ from, to }) => [from, to]), where);
    }
  }
});

const reply = (reasons, missing, gaps = [], more = {}) => boundMoneyMcpReply({ rows: [{ cents: 500 }], complete: true, evidence: { accounts: [] },
  confidence: { percent: 50, level: 'Low', reasons, missing, gaps }, ...more }, moneyReplyBytes).confidence;
const PROOF = 'with posted statement rows, a proved owned counterpart for transfers/payments, or confirmed classification evidence.';

test('the shared sentences keep each account beside its own amount and dates, also for a certified total', () => {
  const reasons = ['Account ending 1001 has guessed classification: USD $5.00 (inflow), 2026-10-02 through 2026-10-09.',
    'Account ending 1001 has guessed classification: USD $7.10 (outflow), 2026-10-03 through 2026-10-03.',
    'Account ending 1002 has guessed classification: USD $9.03 (outflow), 2026-10-04 through 2026-10-08.',
    'Account ending 1002 has unproved transfer: USD $1.25 (inflow), 2026-10-05 through 2026-10-05.',
    'Account ending 1001 has 3 days without confirmed complete coverage: 2026-10-01 through 2026-10-03; missing dollar impact is unknown.',
    'Account ending 1002 has 9 days without confirmed complete coverage: 2026-10-01 through 2026-10-09; missing dollar impact is unknown.',
    'Account ending 1001 has no verified successful sync time at this evidence instant.', 'Account ending 1002 has no verified successful sync time at this evidence instant.',
    'Account 1001: $5.00 of inflow for 2026-10-01 through 2026-10-31 (postings 2026-10-02 through 2026-10-09) have unproved income, expense or payment membership.',
    'Account 1001: $7.10 of outflow for 2026-10-01 through 2026-10-31 (postings 2026-10-02 through 2026-10-09) have unproved income, expense or payment membership.',
    'Account 1002: $9.03 of outflow for 2026-10-01 through 2026-10-31 (postings 2026-10-04 through 2026-10-08) have unproved income, expense or payment membership.'];
  const supply = 'Supply complete statements or successfully synced history and confirm these coverage dates.';
  const missing = [...reasons.slice(0, 4).map(line => line.replace(' has ', ': resolve ').replace(/\.$/, ' ' + PROOF)),
    'Account ending 1001: 2026-10-01 through 2026-10-03 (3 days). ' + supply, 'Account ending 1002: 2026-10-01 through 2026-10-09 (9 days). ' + supply,
    ...['1001', '1002'].map(last4 => `Account ${last4}: deposit source, category or payment records proving those rows' membership.`)];
  const gaps = [{ code: 'uncertain', why: reasons[2], missing: missing[2], amount_minor: 903 }];
  for (const more of [{}, { certificate: { id: 'made-up' } }, { preset: 'summary' }]) {
    const c = reply(reasons, missing, gaps, more);
    assert.deepEqual(c.reasons, [
      'Guessed classification, by account ending: 1001: USD $5.00 (inflow), 2026-10-02 through 2026-10-09, USD $7.10 (outflow), 2026-10-03; 1002: USD $9.03 (outflow), 2026-10-04 through 2026-10-08.',
      reasons[3],
      'Days without confirmed complete coverage; their missing dollar impact is unknown. By account ending: 1001: 3 days (2026-10-01 through 2026-10-03); 1002: 9 days (2026-10-01 through 2026-10-09).',
      'Accounts ending 1001 and 1002 have no verified successful sync time at this evidence instant.',
      'Unproved income, expense or payment membership for 2026-10-01 through 2026-10-31, by account: 1001: $5.00 of inflow, $7.10 of outflow (postings 2026-10-02 through 2026-10-09); 1002: $9.03 of outflow (postings 2026-10-04 through 2026-10-08).']);
    assert.deepEqual(c.missing, ['Resolve each listed guessed classification and unproved transfer ' + PROOF,
      'Accounts ending 1001 and 1002: supply complete statements or successfully synced history for the listed days without confirmed coverage, and confirm these coverage dates.',
      "Accounts 1001 and 1002: deposit source, category or payment records proving those rows' membership."]);
    assert.deepEqual(c.gaps, [{ code: 'uncertain', amount_minor: 903, reason_index: 0, missing_index: 0 }]);
  }
});

test('a check without its reason keeps its amounts, equal payments both stay, and counts are not run together', () => {
  const party = 'USD $5.00 for one has no complete party type certificate: no name. The figure remains provisional.';
  const unreadable = last4 => `Account ending ${last4} has 2 unreadable rows in its read history; their period and dollar impact are unknown.`;
  const resolve = (last4, dollars) => `Account ending ${last4}: resolve guessed classification: USD $${dollars} (outflow), 2026-10-03 through 2026-10-03 ${PROOF}`;
  const c = reply([party, party, unreadable('1001'), unreadable('1002'), 'The total may be low.', 'The total may be low.'], [resolve('1001', '7.10'), resolve('1002', '9.03')]);
  assert.deepEqual(c.reasons, ['USD $5.00 and USD $5.00 for one. Each has no complete party type certificate: no name. The figure remains provisional.',
    unreadable('1001'), unreadable('1002'), 'The total may be low.']);
  assert.deepEqual(c.missing, [`Resolve guessed classification, by account ending: 1001: USD $7.10 (outflow), 2026-10-03; 1002: USD $9.03 (outflow), 2026-10-03, ${PROOF}`]);
});
