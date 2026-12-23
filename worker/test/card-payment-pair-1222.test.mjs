// A card payment between two connected accounts is one payment. The purchases
// on the card already are the spending; counting the payment too doubles them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z', PAYMENT = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT';
function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const db = new DatabaseSync(':memory:'), dir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  t.after(() => db.close());
  const run = (sql, ...binds) => db.prepare(sql).run(...binds);
  const statement = (sql, binds = []) => ({ bind: (...values) => statement(sql, values),
    all: async () => ({ success: true, results: db.prepare(sql).all(...binds) }), first: async () => db.prepare(sql).get(...binds) ?? null });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) } };
  run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('home','Fixture Household','household','owner_stated','confirmed',?)`, at);
  run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,institution_label)
    VALUES ('fixture','c3ludGhldGljc3RvcmFnZQ','c3ludGhldGljaXY','production','connected',?,?,'Fixture Bank')`, at, at);
  const account = (slug, kind, mask, bank) => run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,
    feed_mode,provenance,source_feed,basis_state,recorded_at) VALUES (?,'home',?,?,?,?,?,'USD','live','feed','bank-feed:fixture','confirmed',?)`,
  slug, slug + ' account', bank, kind, kind === 'card' ? 'liability' : 'asset', mask, at);
  // Plaid rows: plus is money in. The feed category stays proposed, as in production.
  const row = (uid, slug, day, cents, text, { code = PAYMENT, bank = null } = {}) => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', bank || text, bank, code, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: 'other', category_primary: code.startsWith('LOAN') ? 'LOAN_PAYMENTS' : null, category_detailed: code,
      counterparties: bank ? [{ name: bank, type: 'financial_institution', entity_id: null }] : [] }));
  };
  const query = async sql => (await queryMoney(env, { sql })).rows.map(r => ({ ...r }));
  const totals = async () => (await query('SELECT SUM(expense_minor) AS spent,SUM(income_minor) AS income,SUM(paid_minor) AS paid FROM txn'))[0];
  return { account, row, query, totals, reply: sql => queryMoney(env, { sql }) };
}
function home(t) {
  const f = fixture(t);
  f.account('checking', 'checking', '6604', 'Wells Fargo'); f.account('savings', 'savings', '6605', 'Wells Fargo');
  f.account('citi', 'card', '8806', 'Citibank'); f.account('chase', 'card', '7702', 'Chase');
  return f;
}

test('a card payment the bank coded on both sides is not spending a second time', async t => {
  const f = home(t);
  f.row('costco', 'citi', '2026-11-03', -100936, 'COSTCO WHSE #0412', { code: 'GENERAL_MERCHANDISE_SUPERSTORES' });
  f.row('hotel', 'citi', '2026-11-08', -41100, 'MARRIOTT RALEIGH', { code: 'TRAVEL_LODGING' });
  f.row('credit', 'citi', '2026-11-13', 142036, 'ONLINE PAYMENT, THANK YOU');
  f.row('debit', 'checking', '2026-11-16', -142036, 'CITI CARD ONLINE PAYMENT 431122334455', { bank: 'Citi' });
  assert.deepEqual(await f.totals(), { spent: 142036, income: 0, paid: 142036 });
  const [debit] = await f.query("SELECT money_kind,estimated,estimate_reason,transfer_basis,paid_to_account FROM txn WHERE txn_uid='debit'");
  assert.deepEqual(debit, { money_kind: 'card_payment', estimated: 1, estimate_reason: 'card_payment_bank_code_only_excluded',
    transfer_basis: 'bank_coded_card_payment', paid_to_account: '8806' }, 'the exclusion stays a likely reading and names its reason');
});

test('the owner is told which card payment was left out and how to check it', async t => {
  const f = home(t);
  f.row('credit', 'chase', '2026-11-16', 127530, 'AUTOMATIC PAYMENT - THANK');
  f.row('debit', 'checking', '2026-11-17', -127530, 'Payment to Chase card ending in 7702 11/17', { bank: 'Chase' });
  const reply = await f.reply("SELECT SUM(expense_minor) AS spent FROM txn WHERE posted_on BETWEEN '2026-11-01' AND '2026-11-30'");
  assert.equal(reply.rows[0].spent, 0);
  const reason = reply.confidence.gaps.flatMap(gap => gap.reasons || []).find(item => item.reason === 'card_payment_bank_code_only_excluded');
  assert.equal(reason.treatment, 'left_out'); assert.equal(reason.outflow_minor, 127530);
  assert.match(reason.note, /Match the card statement; if the payment went to another card, add these outflow dollars to spending/);
});

test('an equal savings move on the same days does not put the payment back into spending', async t => {
  const f = home(t);
  f.row('credit', 'citi', '2026-11-13', 50000, 'ONLINE PAYMENT, THANK YOU');
  f.row('debit', 'checking', '2026-11-13', -50000, 'CITI CARD ONLINE PAYMENT', { bank: 'Citi' });
  f.row('move-out', 'checking', '2026-11-13', -50000, 'Online Transfer to SAV ...6605 11/13', { code: 'TRANSFER_OUT_ACCOUNT_TRANSFER' });
  f.row('move-in', 'savings', '2026-11-13', 50000, 'Online Transfer from CHK ...6604', { code: 'TRANSFER_IN_ACCOUNT_TRANSFER' });
  assert.deepEqual(await f.totals(), { spent: 0, income: 0, paid: 50000 });
});

test('equal payments to two cards on one day follow the issuer the bank named', async t => {
  const f = home(t);
  for (const [bank, card] of [['Citi', 'citi'], ['Chase', 'chase']]) {
    f.row('credit-' + card, card, '2026-11-13', 50000, 'PAYMENT THANK YOU - WEB');
    f.row('debit-' + card, 'checking', '2026-11-14', -50000, bank.toUpperCase() + ' CARD PAYMENT', { bank });
  }
  assert.deepEqual(await f.totals(), { spent: 0, income: 0, paid: 100000 });
  assert.deepEqual(await f.query("SELECT txn_uid,paid_to_account FROM txn WHERE direction='outflow' ORDER BY txn_uid"),
    [{ txn_uid: 'debit-chase', paid_to_account: '7702' }, { txn_uid: 'debit-citi', paid_to_account: '8806' }]);
});

test('a payment to a card that is not connected stays spending', async t => {
  // The same amount reached a connected card, but the debit names someone else.
  for (const [text, bank] of [['CAPITAL ONE MOBILE PMT', 'Capital One'], ['AMERICAN EXPRESS ACH PMT', 'American Express'],
    ['Payment to Chase card ending in 1234 11/14', 'Chase']]) {
    const f = home(t);
    f.row('credit', 'chase', '2026-11-13', 50000, 'PAYMENT THANK YOU - WEB');
    f.row('debit', 'checking', '2026-11-14', -50000, text, { bank });
    assert.equal((await f.totals()).spent, 50000, text);
  }
  const alone = home(t);
  alone.row('debit', 'checking', '2026-11-14', -50000, 'CITI CARD ONLINE PAYMENT', { bank: 'Citi' });
  assert.equal((await alone.totals()).spent, 50000, 'no card credit, no exclusion');
});

test('a shop refund or an uncoded credit of the same amount never proves a card payment', async t => {
  for (const [text, code] of [['PURCHASE REFUND', PAYMENT], ['MARRIOTT RALEIGH', 'TRAVEL_LODGING']]) {
    const f = home(t);
    f.row('credit', 'citi', '2026-11-13', 41078, text, { code });
    f.row('debit', 'checking', '2026-11-14', -41078, 'CITI CARD ONLINE PAYMENT', { bank: 'Citi' });
    assert.equal((await f.totals()).spent, 41078, text);
  }
});

test('one debit with two equal card credits stays counted until a statement settles it', async t => {
  const f = home(t);
  f.row('credit-1', 'citi', '2026-11-12', 50000, 'ONLINE PAYMENT, THANK YOU');
  f.row('credit-2', 'citi', '2026-11-13', 50000, 'ONLINE PAYMENT, THANK YOU');
  f.row('debit', 'checking', '2026-11-14', -50000, 'CITI CARD ONLINE PAYMENT', { bank: 'Citi' });
  assert.equal((await f.totals()).spent, 50000);
});
