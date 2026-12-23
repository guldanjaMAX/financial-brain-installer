// A customer's wire names its sender in a fixed field. It is income to count
// and check, never the owner's own money left out of the total.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z', CODE = 'TRANSFER_IN_ACCOUNT_TRANSFER';
function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const db = new DatabaseSync(':memory:'), dir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  t.after(() => db.close());
  const run = (sql, ...binds) => db.prepare(sql).run(...binds);
  const statement = (sql, binds = []) => ({ bind: (...values) => statement(sql, values),
    all: async () => ({ success: true, results: db.prepare(sql).all(...binds) }), first: async () => db.prepare(sql).get(...binds) ?? null });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) } };
  for (const [slug, name, kind] of [['cafe', 'Pinecone Cafe LLC', 'business'], ['home', 'Whitlock Household', 'household']])
    run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES (?,?,?,'owner_stated','confirmed',?)`, slug, name, kind, at);
  run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,institution_label)
    VALUES ('fixture','c3ludGhldGljc3RvcmFnZQ','c3ludGhldGljaXY','production','connected',?,?,'Fixture Bank')`, at, at);
  for (const [slug, entity, kind, mask, bank] of [['cafe-checking', 'cafe', 'checking', '4401', 'Fixture Bank'], ['home-checking', 'home', 'checking', '6604', 'Fixture Bank'], ['home-savings', 'home', 'savings', '6605', 'Northwind Bank']])
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,?,?,?,?,'asset',?,'USD','live','feed','bank-feed:fixture','confirmed',?)`, slug, entity, slug.replace('-', ' '), bank, kind, mask, at);
  // The bank sent no merchant: only its own text tells who paid.
  const row = (uid, slug, cents, text, day = '2026-11-18') => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,'inflow','USD',?,NULL,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, cents, text, CODE, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid),
      JSON.stringify({ original_description: text, payment_channel: 'other', category_primary: 'TRANSFER_IN', category_detailed: CODE, counterparties: [] }));
  };
  return { row, query: async sql => (await queryMoney(env, { sql })).rows.map(r => ({ ...r })) };
}

test('a wire that names a customer is counted and stays open to check', async t => {
  const f = fixture(t);
  f.row('wire', 'cafe-checking', 730000, 'FEDWIRE CREDIT VIA: LAKE CITY BANK/021000021 B/O: MERIDIAN GROUP INC REF: CATERING NOV');
  assert.deepEqual(await f.query('SELECT income_minor,money_kind,estimated,estimate_reason FROM txn'),
    [{ income_minor: 730000, money_kind: 'ordinary', estimated: 1, estimate_reason: 'possible_own_transfer_counted' }]);
});

test('the sender is found in the wire and ACH forms of the large banks', async t => {
  const f = fixture(t), texts = ['BOOK TRANSFER CREDIT B/O: MERIDIAN GROUP INC TRN: 1234500123FF',
    'ORIG CO NAME:MERIDIAN GROUP ORIG ID:1234567890 DESC DATE:NOV CO ENTRY DESCR:PAYABLES SEC:CCD',
    'WIRE TYPE:WIRE IN DATE: 261118 TIME:1024 ET TRN:2026111800345678 SEQ:123 ORIG:JORDAN PRICE ID:0099 SND BK:LAKE CITY BANK',
    'WT FED#01234 LAKE CITY BANK /ORG=MERIDIAN GROUP INC SRF# 123456 TRN#261118012345', 'WIRE CREDIT REF000123 LAKE CITY BANK ORG=MERIDIAN GROUP INC',
    'REAL TIME TRANSFER RECD FROM ABA/CONTR BNK-021000021 FROM: BNF-PINECONE CAFE REF: MERIDIAN GROUP INC',
    'MERIDIAN GROUP DES:PAYABLES ID:55 INDN:PINECONE CAFE LLC CO ID:1234567890 CCD', 'MERIDIAN GROUP INC PAYABLES 261118 12345 PINECONE CAFE LLC',
    'MERIDIAN GROUP INC; PAYABLES; PINECONE CAFE LLC', 'BOOK TRANSFER CREDIT B/O: PINECONE SUPPLY INC TRN: 77'];
  texts.forEach((text, i) => f.row('in-' + i, 'cafe-checking', 1000 + i, text));
  for (const row of await f.query('SELECT description,amount_minor,income_minor FROM txn ORDER BY amount_minor')) assert.equal(row.income_minor, row.amount_minor, row.description);
});

test('own names, banks, lenders and unnamed transfers stay out of income', async t => {
  const f = fixture(t), texts = ['FEDWIRE CREDIT VIA: LAKE CITY BANK/021000021 B/O: PINECONE CAFE LLC REF: DRAW', 'WIRE CREDIT LAKE CITY BANK ORG=DANA WHITLOCK',
    'ORIG CO NAME:CAPITAL ONE ORIG ID:9541719318 DESC DATE:261118 CO ENTRY DESCR:TRANSFER SEC:PPD', 'FEDWIRE CREDIT VIA: LAKE CITY BANK/021000021',
    'ORIG CO NAME:NORTHWIND BANK ORIG ID:77 CO ENTRY DESCR:P2P', 'ONLINE TRANSFER', 'ACH CREDIT TRACE 0099812', 'NORTHWIND BANK $TRANSFER',
    'HARBOR MONEY DES:EXT TRNSFR ID:5 INDN:DANA WHITLOCK CO ID:77 PPD', 'ORIG CO NAME:PINECONE CAFE LL ORIG ID:77 CO ENTRY DESCR:DRAW', 'FID BKG SVC LLC MONEYLINE 261118 5 DANA WHITLOCK',
    'WIRE TYPE:WIRE IN SEQ:123 ORIG: ID:0099 SND BK:LAKE CITY BANK', 'FEDWIRE CREDIT B/O: LAKE CITY LENDING LLC REF: 77', 'ACH CREDIT COMPANY ID 9541719318', 'ACH CREDIT 261118 12345 PINECONE CAFE LLC'];
  texts.forEach((text, i) => f.row('in-' + i, 'home-checking', 1000 + i, text));
  for (const row of await f.query('SELECT description,income_minor,money_kind FROM txn')) assert.deepEqual([row.income_minor, row.money_kind], [0, 'own_transfer'], row.description);
});
