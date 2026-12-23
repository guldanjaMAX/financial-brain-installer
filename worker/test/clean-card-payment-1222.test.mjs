import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

/** One checking account and one card. The card's purchase of 100.00 is always there. */
function book(t, { bank = null, mask = null, kind = 'card' } = {}) {
  const f = fixture(t);
  f.account('chk'); f.account('visa', { kind, mask });
  f.run('UPDATE fin_accounts SET institution=? WHERE account_slug=?', bank, 'visa');
  f.row('buy', 'visa', 10000, { direction: 'outflow', day: '2026-10-01', memo: 'SAFEWAY 1711' });
  const spent = async () => (await f.query('SELECT COALESCE(SUM(expense_minor),0) AS n FROM txn'))[0].n;
  const pay = (paid, thanks = 'PAYMENT THANK YOU', { cents = 45000, day = '2026-10-20', later = day, n = 1, payee = null } = {}) => {
    f.row(`paid-${n}`, 'chk', cents, { direction: 'outflow', day, memo: paid, payee }); if (thanks) f.row(`thanks-${n}`, 'visa', cents, { day: later, memo: thanks });
  };
  return { f, spent, pay };
}

for (const [name, card, paid, thanks] of [
  ['digits', { mask: '7003' }, 'PALO VERDE VISA PAYMENT 7003', 'PAYMENT THANK YOU'],
  ['Chase', { bank: 'Chase' }, 'CHASE CREDIT CRD AUTOPAY 261121', 'AUTOMATIC PAYMENT - THANK YOU'],
  ['Capital One', { bank: 'Capital One' }, 'CAPITAL ONE MOBILE PMT 261121', 'CAPITAL ONE MOBILE PYMT'],
  ['Wells Fargo', { bank: 'Wells Fargo' }, 'WF Credit Card AUTO PAY 261121', 'AUTOMATIC PAYMENT - THANK YOU'],
  ['American Express', { bank: 'American Express' }, 'AMEX EPAYMENT ACH PMT', 'ONLINE PAYMENT - THANK YOU'],
  ['Citi', { bank: 'Citibank' }, 'CITI CARD ONLINE PAYMENT', 'ONLINE PAYMENT, THANK YOU'],
]) test(`${name}: paying the card is not spending a second time`, async t => {
  const { f, spent, pay } = book(t, card);
  pay(paid, thanks, { later: '2026-10-21' });
  assert.equal(await spent(), 10000);
  const row = (await f.query("SELECT estimated,estimate_reason FROM txn WHERE txn_uid='paid-1'"))[0];
  assert.equal(row.estimated, 1, 'it stays marked likely');
});

for (const payee of ['Card Payment', 'Palo Verde Visa', 'Visa', 'Payment'])
  test(`the payee "${payee}" is still the card`, async t => {
    const { spent, pay } = book(t, { mask: '7003', bank: 'Palo Verde Credit Union' });
    pay('PALO VERDE VISA PAYMENT 7003', 'PAYMENT THANK YOU', { payee });
    assert.equal(await spent(), 10000);
  });

// The attacks: each of these must stay counted.
for (const [name, card, paid, thanks, options] of [
  ['the text names no card', { bank: 'Chase', mask: '7003' }, 'ISSUER CREDIT CRD AUTOPAY', 'PAYMENT THANK YOU'],
  ['the issuer matches but the card number conflicts', { bank: 'Chase', mask: '7003' }, 'Payment to Chase card ending in 1234', 'PAYMENT THANK YOU'],
  ['another bank is named', { bank: 'Chase' }, 'DISCOVER E-PAYMENT', 'PAYMENT THANK YOU'],
  ['the card does not say thank you', { mask: '7003' }, 'VISA PAYMENT 7003', 'MERCHANT CREDIT'],
  ['the card is not connected', { mask: '7003' }, 'VISA PAYMENT 7003', null],
  ['the payment came back', { mask: '7003' }, 'VISA PAYMENT 7003 RETURNED', 'PAYMENT THANK YOU'],
  ['a fee for a late payment', { mask: '7003' }, 'LATE PAYMENT FEE CARD 7003', 'PAYMENT THANK YOU'],
  ['the word charge, which may be a fee', { mask: '7003' }, 'ONLINE PAYMENT TO CHARGE CARD 7003', 'PAYMENT THANK YOU'],
  ['the payee is somebody else', { mask: '7003' }, 'VISA PAYMENT 7003', 'PAYMENT THANK YOU', { payee: 'Client unit' }],
  ['a week apart', { mask: '7003' }, 'VISA PAYMENT 7003', 'PAYMENT THANK YOU', { later: '2026-10-27' }],
]) test(`${name}: it stays counted`, async t => {
  const { spent, pay } = book(t, card);
  pay(paid, thanks, options);
  assert.equal(await spent(), 55000);
});
test('a plain bank word such as "First" or "Credit Union" names nobody', async t => {
  const { spent, pay } = book(t, { bank: 'First Credit Union' });
  pay('FIRST CREDIT UNION CARD PAYMENT');
  assert.equal(await spent(), 55000);
});

test('the spending answer explains the amount excluded and how to check it', async t => {
  const { f, pay } = book(t, { mask: '7003' });
  pay('VISA PAYMENT 7003');
  const result = await queryMoney(f.env, { sql: "SELECT SUM(expense_minor) AS spent FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'" },
    { now: () => Date.parse('2026-11-01T12:00:00Z') });
  assert.equal(result.rows[0].spent, 10000);
  const reason = result.confidence.gaps.flatMap(g => g.reasons || []).find(r => r.reason === 'card_payment_matched_credit_excluded');
  assert.equal(reason.treatment, 'left_out');
  assert.equal(reason.outflow_minor, 45000);
  assert.match(reason.note, /bank.*names.*card.*left.*spending.*statement/i);
});
