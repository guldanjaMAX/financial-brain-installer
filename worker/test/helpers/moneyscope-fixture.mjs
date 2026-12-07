import assert from 'node:assert/strict';
import { fixture } from './clean-money-fixture.mjs';
import { queryMoney } from '../../src/lib/money-query.js';

export const FROM = '2026-08-01', TO = '2026-12-04';
export const SQL_SCOPE = "account_slug IN ('operating','card')";
export function book(t) {
  const f = fixture(t);
  t.mock.method(Date, 'now', () => Date.parse('2026-12-05T12:00:00Z'));
  for (const [slug, entity, mask, kind] of [
    ['operating', 'business', '1101', 'checking'], ['card', 'business', '1102', 'card'],
    ['personal', 'household', '2201', 'checking'], ['reserve', 'household', '2202', 'savings'],
    ['other-card', 'household', '2203', 'card'], ['other-bank', 'household', '2204', 'checking'],
  ]) {
    f.account(slug, { mode: 'manual', entity, mask, kind });
    if (entity === 'business') f.coverage(slug, FROM, TO);
  }
  f.run("UPDATE fin_entities SET legal_name=CASE entity_slug WHEN 'business' THEN 'Synthetic Trading LLC' ELSE 'Synthetic Holding LLC' END");
  f.row('sale', 'operating', 100000, { payee: 'Outside customer', memo: 'Invoice receipt', category: 'SALES' });
  f.row('external-credit', 'operating', 12000, { payee: 'Outside payer', memo: 'ACH credit', category: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  f.row('rent', 'operating', 30000, { direction: 'outflow', payee: 'Outside landlord', memo: 'Office rent', category: 'RENT' });
  f.row('purchase', 'card', 15000, { direction: 'outflow', payee: 'Outside supplier', memo: 'Supplies', category: 'OFFICE_SUPPLIES' });
  f.row('external-debit', 'operating', 7000, { direction: 'outflow', payee: 'Outside recipient', memo: 'ACH debit', category: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  for (const [uid, source, cents, day, debit, credit, category] of [
    ['personal-transfer', 'personal', 20000, '2026-09-03', 'ACH debit', 'ACH credit', 'TRANSFER'],
    ['entity-transfer', 'reserve', 25000, '2026-10-03', 'ACH debit', 'ACH credit', 'TRANSFER'],
    ['entity-loan', 'other-bank', 40000, '2026-11-03', 'Intercompany loan', 'Intercompany loan', 'TRANSFER'],
  ]) {
    f.row(uid + '-out', source, cents, { day, direction: 'outflow', memo: debit, payee: 'Synthetic Trading LLC', category });
    f.row(uid + '-in', 'operating', cents, { day, memo: credit, payee: 'Synthetic Holding LLC', category });
  }
  f.run("UPDATE fin_accounts SET label='Synthetic Card' WHERE account_slug='card'");
  f.row('card-payment-out', 'operating', 15000, { day: '2026-12-02', direction: 'outflow',
    memo: 'Credit card online payment', payee: 'Synthetic Card', category: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  f.row('card-payment-in', 'card', 15000, { day: '2026-12-03', memo: 'Autopay payment thank you' });
  f.row('unrelated', 'other-card', 999999, { direction: 'outflow', memo: 'Unrelated purchase' });
  assert.equal(f.db.prepare('SELECT count(*) n FROM fin_entities').get().n, 2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM fin_accounts').get().n, 6);
  const ask = async (projection, where = SQL_SCOPE, extra = {}) => {
    const result = await queryMoney(f.env, { sql: `SELECT ${projection} FROM txn WHERE ${where} AND posted_on BETWEEN '${FROM}' AND '${TO}'`, ...extra });
    assert.ok(f.calls.some(sql => sql.includes('mq_snapshot')), 'real clean snapshot decision reached');
    assert.ok(result.rows?.length, 'actual SQL result returned');
    return result;
  };
  return { ...f, ask };
}
