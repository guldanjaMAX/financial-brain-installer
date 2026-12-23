// Money the owner moves between two connected accounts is neither income nor
// spending, whichever way the banks word it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z';
function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const db = new DatabaseSync(':memory:'), dir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  t.after(() => db.close());
  const run = (sql, ...binds) => db.prepare(sql).run(...binds);
  const statement = (sql, binds = []) => ({ bind: (...values) => statement(sql, values),
    all: async () => ({ success: true, results: db.prepare(sql).all(...binds) }), first: async () => db.prepare(sql).get(...binds) ?? null });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) } };
  run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('home','Whitlock Household','household','owner_stated','confirmed',?)`, at);
  run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,institution_label)
    VALUES ('fixture','c3ludGhldGljc3RvcmFnZQ','c3ludGhldGljaXY','production','connected',?,?,'Fixture Bank')`, at, at);
  for (const [slug, kind, label, bank, mask] of [['checking', 'checking', 'Everyday Checking', 'Fixture Bank', '6604'], ['savings', 'savings', 'Way2Save Savings', 'Harbor Bank', '6605']])
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'home',?,?,?,'asset',?,'USD','live','feed','bank-feed:fixture','confirmed',?)`, slug, label, bank, kind, mask, at);
  // Plus is money in. As in the sync, the merchant name wins over the bank text.
  const row = (uid, slug, day, cents, text, { code = null, merchant = null, party = 'merchant' } = {}) => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: 'other', category_primary: null, category_detailed: code,
      counterparties: merchant ? [{ name: merchant, type: party, entity_id: null }] : [] }));
  };
  // One movement per case, each with its own amount: money out of checking and into savings.
  const move = (i, out, into, code = 'ACCOUNT_TRANSFER', day = '2026-11-03') => {
    row('out-' + i, 'checking', '2026-11-03', -50000 - i, out, { code: 'TRANSFER_OUT_' + code });
    row('in-' + i, 'savings', day, 50000 + i, into, { code: 'TRANSFER_IN_' + code });
  };
  const read = async () => (await queryMoney(env, { sql: 'SELECT txn_uid,amount_minor,income_minor,expense_minor,money_kind FROM txn ORDER BY id', max_rows: 100 })).rows.map(r => ({ ...r }));
  return { row, move, read };
}

test('own moves are recognized in the wordings of the large banks', async t => {
  const f = fixture(t), wordings = [
    ['ONLINE TRANSFER REF #IB0ABCDEF TO WAY2SAVE SAVINGS XXXXXX6605 ON 11/03/26', 'ONLINE TRANSFER REF #IB0ABCDEF FROM EVERYDAY CHECKING XXXXXX6604 ON 11/03/26'],
    ['ONLINE TRANSFER TO WHITLOCK D WAY2SAVE SAVINGS XXXXXX6605 REF #IB0ABCDEF', 'ONLINE TRANSFER FROM WHITLOCK D EVERYDAY CHECKING XXXXXX6604 REF #IB0ABCDEF'],
    ['Online scheduled transfer to SAV 6605 Confirmation# 1234567890', 'Online scheduled transfer from CHK 6604 Confirmation# 1234567890'],
    ['Internet Banking Transfer Withdrawal To Account ********6605', 'Internet Banking Transfer Deposit From Account ********6604'],
    ['Mobile Banking Transfer Withdrawal To Account 1234566605', 'Mobile Banking Transfer Deposit From Account 1234566604'],
    ['Withdrawal to 360 Performance Savings XXXXXXX6605', 'Deposit from 360 Checking XXXXXXX6604', 'SAVINGS'],
    ['Transfer to Mercury Savings ••6605', 'Transfer from Mercury Checking ••6604'],
    ['HARBOR BANK $TRANSFER 021000021', 'Requested transfer from FIXTURE BANK checking account ending in 6604', 'ACCOUNT_TRANSFER', '2026-11-04'],
    ['ORIG CO NAME:HARBOR BANK CO ENTRY DESCR:TRANSFER SEC:PPD', 'FIXTURE BANK DES:TRANSFER ID:77 INDN:DANA WHITLOCK'],
    ['Online Transfer', 'Online Transfer', 'SAVINGS'],
    ['TRANSFER WITHDRAWAL', 'TRANSFER DEPOSIT'],
  ];
  wordings.forEach((w, i) => f.move(i, ...w));
  for (const row of await f.read()) assert.deepEqual([row.income_minor, row.expense_minor, row.money_kind], [0, 0, 'own_transfer'], row.txn_uid + ' ' + wordings[row.txn_uid.split('-')[1]].join(' | '));
});

test('a movement that names another account, bank or person is not called an own move', async t => {
  const f = fixture(t), wordings = [
    ['ONLINE TRANSFER TO WAY2SAVE SAVINGS XXXXXX9999', 'Online Transfer'],
    ['ONLINE TRANSFER TO EVERYDAY CHECKING XXXXXX6605', 'Online Transfer'],
    ['ONLINE TRANSFER FROM WAY2SAVE SAVINGS XXXXXX6605', 'Online Transfer'],
    ['TRANSFER TO JORDAN PRICE', 'Online Transfer'],
    ['LAKESIDE BANK $TRANSFER', 'Requested transfer from FIXTURE BANK checking account ending in 6604'],
    ['HARBOR BANK $TRANSFER ACCOUNT ENDING IN 9999', 'Online Transfer'],
    ['HARBOR BANK $TRANSFER', 'Requested transfer from LAKESIDE BANK checking account ending in 7777'],
    ['FEDWIRE DEBIT VIA: HARBOR BANK/021000021 A/C: LAKE CITY SUPPLY INC', 'TRANSFER DEPOSIT'],
    ['WT FED#01234 HARBOR BANK /FTR/BNF=LAKE CITY SUPPLY INC', 'TRANSFER DEPOSIT'],
  ];
  wordings.forEach((w, i) => f.move(i, ...w));
  // Two equal deposits leave no single match for the money that left.
  f.move(70, 'ONLINE TRANSFER', 'ONLINE TRANSFER', 'SAVINGS');
  f.row('in-70b', 'savings', '2026-11-04', 50070, 'ONLINE TRANSFER', { code: 'TRANSFER_IN_SAVINGS' });
  for (const row of (await f.read()).filter(r => r.txn_uid.startsWith('out-')))
    assert.deepEqual([row.expense_minor, row.money_kind], [row.amount_minor, 'ordinary'], row.txn_uid);
});
