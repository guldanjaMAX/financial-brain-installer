import test from 'node:test';
import assert from 'node:assert/strict';
import { book, SQL_SCOPE } from './helpers/moneyscope-fixture.mjs';

test('own linked funding and inter-entity loans are separate from income; external transfers remain income', async t => {
  const f = book(t);
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.rows[0].income, 112000);
  const rows = await f.ask('txn_uid,money_kind,income_minor,expense_minor,amount_minor', SQL_SCOPE + " AND direction='inflow'");
  for (const uid of ['personal-transfer-in', 'entity-transfer-in', 'entity-loan-in']) {
    const row = rows.rows.find(r => r.txn_uid === uid);
    assert.ok(row, 'excluded funding remains readable');
    assert.ok(['own_transfer', 'loan_proceeds'].includes(row.money_kind));
    assert.equal(row.income_minor, 0);
  }
});

test('ambiguous counterparts remain counted and cannot score High', async t => {
  const f = book(t);
  f.row('ambiguous-source', 'personal', 25000, { day: '2026-10-03', direction: 'outflow', memo: 'ACH debit', payee: 'Synthetic Trading LLC', category: 'TRANSFER' });
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.rows[0].income, 137000);
  assert.ok(result.confidence.percent < 90);
});

test('a named owned funding source without its counter-entry is excluded as a disclosed estimate', async t => {
  const f = book(t);
  f.run("DELETE FROM fin_transactions WHERE txn_uid IN ('personal-transfer-out','entity-transfer-out','entity-loan-out')");
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.rows[0].income, 112000);
  assert.ok(result.confidence.percent < 90);
  assert.match(result.confidence.reasons.join(' '), /excluded own-transfer postings have no proved equal-amount counterpart/i);
  assert.match(result.confidence.missing.join(' '), /statement|other account/i);
});

test('directed linked-account memos with owned-entity payees remain transfers', async t => {
  const f = book(t);
  f.run("UPDATE fin_transactions SET description='Transfer to account 1101' WHERE txn_uid='personal-transfer-out'");
  f.run("UPDATE fin_transactions SET description='Transfer from account 2201' WHERE txn_uid='personal-transfer-in'");
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.rows[0].income, 112000);
  f.run("UPDATE fin_transactions SET description='Transfer from account 2204' WHERE txn_uid='personal-transfer-in'");
  const conflict = await f.ask('SUM(income_minor) income');
  assert.equal(conflict.rows[0].income, 132000);
  assert.ok(conflict.confidence.percent < 90);
});

test('unowned entities and operating expenses never acquire an own-transfer exclusion', async t => {
  const f = book(t);
  f.run("UPDATE fin_entities SET relationship='counterparty' WHERE entity_slug='household'");
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.rows[0].income, 197000);
  assert.ok(result.confidence.percent < 90);
});
