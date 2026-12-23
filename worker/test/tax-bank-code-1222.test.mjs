// "How much tax did I pay this year" must hold what the bank coded as a tax
// payment and the tax that a payroll company collects in a debit of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z', TAX = 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT', SERVICE = 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES';
function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const db = new DatabaseSync(':memory:'), dir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  t.after(() => db.close());
  const run = (sql, ...binds) => db.prepare(sql).run(...binds);
  const statement = (sql, binds = []) => ({ bind: (...values) => statement(sql, values),
    all: async () => ({ success: true, results: db.prepare(sql).all(...binds) }), first: async () => db.prepare(sql).get(...binds) ?? null });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) } };
  run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('cafe','Fixture Cafe LLC','business','owner_stated','confirmed',?)`, at);
  run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,institution_label)
    VALUES ('fixture','c3ludGhldGljc3RvcmFnZQ','c3ludGhldGljaXY','production','connected',?,?,'Fixture Bank')`, at, at);
  for (const [slug, kind, role, mask] of [['checking', 'checking', 'asset', '4401'], ['card', 'card', 'liability', '7702']])
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'cafe',?,'Fixture Bank',?,?,?,'USD','live','feed','bank-feed:fixture','confirmed',?)`, slug, slug + ' account', kind, role, mask, at);
  // Plus is money in. As in the sync, the merchant name wins over the bank text.
  const row = (uid, slug, day, cents, text, { code = null, merchant = null, party = 'merchant' } = {}) => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: 'other', category_primary: null, category_detailed: code,
      counterparties: merchant ? [{ name: merchant, type: party, entity_id: null }] : [] }));
  };
  const taxes = (args = {}) => queryMoney(env, { preset: 'tax_payments', year: 2026, ...args }, { now: () => Date.parse('2026-12-22T18:00:00Z') });
  return { row, run, taxes };
}

test('taxes paid this year hold bank-coded tax and payroll tax, not wages', async t => {
  const f = fixture(t);
  f.row('irs', 'checking', '2026-09-15', -150000, 'IRS USATAXPYMT 270699123456', { merchant: 'Internal Revenue Service', code: TAX });
  f.row('state', 'checking', '2026-10-20', -42018, 'WEBFILE TAX PYMT DD 902/12345678', { merchant: 'Texas Comptroller of Public Accounts', code: TAX });
  f.row('county', 'checking', '2026-10-31', -123400, 'LAKE COUNTY TREASURER 5551', { merchant: null, code: TAX });
  f.row('payroll-tax', 'checking', '2026-11-13', -91140, 'GUSTO TAX 293847', { merchant: 'Gusto', code: SERVICE });
  f.row('wages', 'checking', '2026-11-13', -318022, 'GUSTO NET 293847', { merchant: 'Gusto', code: SERVICE });
  f.row('fee', 'checking', '2026-11-14', -4900, 'GUSTO FEE 293847', { merchant: 'Gusto', code: SERVICE });
  f.row('refund', 'checking', '2026-11-20', 64000, 'STATE TAX REFUND', { code: 'INCOME_TAX_REFUND' });
  const result = await f.taxes();
  assert.deepEqual(result.rows.map(r => [r.txn_uid, r.amount_minor, r.type_status, r.found_by]), [
    ['irs', 150000, 'type_unproved', 'bank_tax_category'], ['state', 42018, 'type_unproved', 'bank_tax_category'],
    ['county', 123400, 'type_unproved', 'bank_tax_category'], ['payroll-tax', 91140, 'type_unproved', 'payroll_company_tax_debit']]);
  assert.equal(result.rows.reduce((sum, r) => sum + r.amount_minor, 0), 406558);
});

test('the tax debit of payroll companies is found in the common bank wordings', async t => {
  const f = fixture(t), texts = ['ORIG CO NAME:GUSTO ORIG ID:9138864007 DESC DATE:261113 CO ENTRY DESCR:TAX 293847 SEC:CCD IND NAME:FIXTURE CAFE LLC',
    'GUSTO DES:TAX 293847 ID:6semk INDN:FIXTURE CAFE LLC CO ID:9138864007 CCD', 'ADP TAX PAYMENT 77', 'PAYCHEX TPS TAXES 0099', 'TOAST PAYROLL TAX COLLECT', 'PATRIOT SOFTWARE PAYROLLTAX'];
  texts.forEach((text, i) => f.row('tax-' + i, 'checking', '2026-11-13', -1000 - i, text, { merchant: 'Payroll Company', code: SERVICE }));
  assert.deepEqual((await f.taxes()).rows.map(r => r.amount_minor), texts.map((_, i) => 1000 + i));
});

test('tax software, tax preparers, wages and an owner-confirmed category are not taxes paid', async t => {
  const f = fixture(t);
  for (const [i, text] of ['INTUIT *TURBOTAX', 'H&R BLOCK TAX PREP', 'GUSTO NET 293847 261113 5 SMITH TAX SERVICES', 'ORIG CO NAME:GUSTO CO ENTRY DESCR:NET 293847 IND NAME:SMITH TAX SERVICES',
    'ADP PAYROLL FEES ADP FEES 261113 SMITH TAX SERVICES', 'ADP 401K 261113 SMITH TAX SERVICES', 'QUICKBOOKS SALES TAX COURSE'].entries()) f.row('no-' + i, 'checking', '2026-11-13', -1000 - i, text, { merchant: 'Some Company', code: SERVICE });
  f.row('owner', 'checking', '2026-11-14', -7700, 'CITY PERMIT OFFICE', { merchant: 'City Permit Office', code: TAX });
  f.run("UPDATE fin_transactions SET category='Permits',category_basis_state='confirmed' WHERE txn_uid='owner'");
  assert.deepEqual((await f.taxes()).rows.map(r => r.txn_uid), []);
});
