import test from 'node:test';
import assert from 'node:assert/strict';
import { book, SQL_SCOPE } from './helpers/moneyscope-fixture.mjs';

test('a purchase category vetoes card-payment exclusion even with an equal card credit', async t => {
  const f = book(t);
  f.run("UPDATE fin_transactions SET category='OFFICE_SUPPLIES' WHERE txn_uid='card-payment-out'");
  const result = await f.ask('SUM(expense_minor) spending');
  assert.equal(result.rows[0].spending, 67000);
});

test('paying the linked card is separate from spending while card purchases remain spending', async t => {
  const f = book(t);
  const result = await f.ask('SUM(expense_minor) spending');
  assert.equal(result.rows[0].spending, 52000);
  const rows = await f.ask('txn_uid,money_kind,expense_minor,amount_minor');
  assert.equal(rows.rows.find(r => r.txn_uid === 'card-payment-out').money_kind, 'card_payment');
  assert.equal(rows.rows.find(r => r.txn_uid === 'card-payment-out').expense_minor, 0);
  assert.equal(rows.rows.find(r => r.txn_uid === 'purchase').expense_minor, 15000);
});
