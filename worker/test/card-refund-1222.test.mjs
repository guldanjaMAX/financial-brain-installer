// Plaid gives a card payment its own code and keeps the purchase code on a
// refund. A shop's money back must not be reported as a payment to the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z', PAYMENT = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', HOTEL = 'TRAVEL_LODGING', STORE = 'GENERAL_MERCHANDISE_SUPERSTORES';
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
  for (const [slug, kind, role, mask] of [['checking', 'checking', 'asset', '6604'], ['card', 'card', 'liability', '8806']])
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'home',?,'Fixture Bank',?,?,?,'USD','live','feed','bank-feed:fixture','confirmed',?)`, slug, slug + ' account', kind, role, mask, at);
  // Plus is money in. Plaid stores the merchant name as the description.
  const row = (uid, slug, day, cents, text, { code = null, merchant = null, channel = 'other' } = {}) => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: channel, category_primary: null, category_detailed: code,
      counterparties: merchant ? [{ name: merchant, type: 'merchant', entity_id: null }] : [] }));
  };
  const query = async sql => (await queryMoney(env, { sql })).rows.map(r => ({ ...r }));
  return { row, query, kind: async uid => (await query(`SELECT money_kind,refund_minor,paid_minor,income_minor,estimated,estimate_reason FROM txn WHERE txn_uid='${uid}'`))[0] };
}

test('a hotel refund on a card is a refund and not a card payment', async t => {
  const f = fixture(t);
  f.row('stay', 'card', '2026-11-22', -41078, 'MARRIOTT RALEIGH', { merchant: 'Marriott', code: HOTEL });
  f.row('back', 'card', '2026-11-27', 41078, 'MARRIOTT RALEIGH', { merchant: 'Marriott', code: HOTEL });
  f.row('paid', 'card', '2026-11-13', 142036, 'ONLINE PAYMENT, THANK YOU', { code: PAYMENT });
  assert.deepEqual(await f.query('SELECT money_kind,SUM(amount_minor) AS cents FROM txn WHERE direction=\'inflow\' GROUP BY money_kind ORDER BY money_kind'),
    [{ money_kind: 'card_payment', cents: 142036 }, { money_kind: 'refund', cents: 41078 }], 'the owner paid $1,420.36 to this card');
  assert.deepEqual(await f.query('SELECT SUM(expense_minor-refund_minor) AS net_spent,SUM(refund_minor) AS refunds,SUM(income_minor) AS income FROM txn'),
    [{ net_spent: 0, refunds: 41078, income: 0 }]);
  assert.deepEqual(await f.kind('back'), { money_kind: 'refund', refund_minor: 41078, paid_minor: 0, income_minor: 0, estimated: 0, estimate_reason: null },
    'the earlier stay covers the refund, so it is certain');
});

test('a refund without its purchase on file is still a refund, marked likely', async t => {
  const f = fixture(t);
  f.row('back', 'card', '2026-11-27', 6450, 'AMAZON.COM*2K4LM1', { merchant: 'Amazon', code: 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES' });
  const back = await f.kind('back');
  assert.equal(back.money_kind, 'refund'); assert.equal(back.refund_minor, 6450); assert.equal(back.estimated, 1);
});

test('a store return on a debit card is not income', async t => {
  const f = fixture(t);
  f.row('buy', 'checking', '2026-11-10', -4665, 'TARGET 00021', { merchant: 'Target', code: STORE, channel: 'in store' });
  f.row('back', 'checking', '2026-11-12', 4665, 'TARGET 00021', { merchant: 'Target', code: STORE, channel: 'in store' });
  const back = await f.kind('back');
  assert.equal(back.income_minor, 0); assert.equal(back.refund_minor, 4665); assert.equal(back.money_kind, 'refund');
});

test('payments, statement credits and seller payouts keep their reading', async t => {
  const f = fixture(t);
  // A bank sometimes gives a payment a shopping code. Its own words still win.
  f.row('miscoded', 'card', '2026-11-03', 20000, 'CAPITAL ONE MOBILE PYMT', { merchant: 'Capital One', code: 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES' });
  f.row('uncoded', 'card', '2026-11-04', 30000, 'ELECTRONIC CREDIT', {});
  f.row('coded', 'card', '2026-11-05', 40000, 'AUTOMATIC PAYMENT - THANK', { code: PAYMENT });
  for (const uid of ['miscoded', 'uncoded', 'coded']) assert.equal((await f.kind(uid)).money_kind, 'card_payment', uid);
  f.row('statement', 'card', '2026-11-06', 5000, 'TRAVEL STATEMENT CREDIT', { code: 'TRAVEL_OTHER_TRAVEL' });
  f.row('reward', 'card', '2026-11-06', 2500, 'CREDIT-CASH BACK REWARD', { code: 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES' });
  for (const uid of ['statement', 'reward']) assert.equal((await f.kind(uid)).money_kind, 'liability_credit', uid);
  // A host or a driver is paid by the same company the bank codes as a purchase.
  f.row('host', 'checking', '2026-11-07', 90000, 'AIRBNB PAYMENTS', { merchant: 'Airbnb', code: HOTEL, channel: 'online' });
  assert.equal((await f.kind('host')).income_minor, 90000);
});
