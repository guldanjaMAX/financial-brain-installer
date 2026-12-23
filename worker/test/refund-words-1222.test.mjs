// Plaid stores "Amazon" where the bank wrote "AMAZON.COM REFUND". The refund
// word must still reach the reader, or a shop's money back becomes income.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-12-02T12:00:00Z', SHOP = 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES';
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
  const query = async sql => (await queryMoney(env, { sql })).rows.map(r => ({ ...r }));
  return { row, query, one: async uid => (await query(`SELECT money_kind,income_minor,refund_minor,estimated,estimate_reason,description FROM txn WHERE txn_uid='${uid}'`))[0] };
}

test('a refund the bank named is money back, not income', async t => {
  const f = fixture(t);
  f.row('order', 'checking', '2026-11-04', -18458, 'AMAZON.COM*2K4LM1 SEATTLE WA', { merchant: 'Amazon', code: SHOP });
  f.row('back', 'checking', '2026-11-12', 8817, 'AMAZON.COM REFUND SEATTLE WA', { merchant: 'Amazon', code: SHOP });
  f.row('sale', 'checking', '2026-11-10', 400000, 'HARBOR EVENTS LLC INVOICE 1111', { merchant: 'Harbor Events', party: 'income_source', code: 'INCOME_OTHER_INCOME' });
  assert.deepEqual(await f.query('SELECT SUM(income_minor) AS income,SUM(refund_minor) AS refunds,SUM(expense_minor-refund_minor) AS net_spent FROM txn'),
    [{ income: 400000, refunds: 8817, net_spent: 9641 }]);
  assert.deepEqual(await f.one('back'), { money_kind: 'refund', income_minor: 0, refund_minor: 8817, estimated: 0, estimate_reason: null, description: 'Amazon' },
    'the earlier order covers it, and the stored description is not rewritten');
});

test('common bank wordings for a returned purchase are all read', async t => {
  for (const text of ['PURCHASE RETURN AUTHORIZED ON 11/10 TARGET T-0021 CARD 1234', 'TARGET 00021 11/10 PURCHASE REFUND', 'MERCHANDISE RETURN TARGET 00021', 'POS REFUND TARGET']) {
    const f = fixture(t);
    f.row('back', 'checking', '2026-11-12', 4665, text, { merchant: 'Target', code: 'GENERAL_MERCHANDISE_SUPERSTORES' });
    const back = await f.one('back');
    assert.equal(back.income_minor, 0, text); assert.equal(back.refund_minor, 4665, text);
    assert.equal(back.estimated, 1, 'without the purchase on file it stays a likely refund');
  }
});

test('an uncoded refund on a card is not a card payment', async t => {
  const f = fixture(t);
  f.row('back', 'card', '2026-11-21', 6450, 'AMAZON.COM REFUND', { merchant: 'Amazon' });
  const back = await f.one('back');
  assert.equal(back.money_kind, 'refund'); assert.equal(back.refund_minor, 6450);
});

test('customers, payouts, tax refunds and seller payouts keep their reading', async t => {
  const f = fixture(t);
  f.row('customer', 'checking', '2026-11-02', 100000, 'HARBOR EVENTS LLC INVOICE 1111', { merchant: 'Harbor Events', party: 'income_source', code: 'INCOME_OTHER_INCOME' });
  f.row('payout', 'checking', '2026-11-03', 200000, 'STRIPE TRANSFER NET OF REFUNDS ST-A1', { merchant: 'Stripe', party: 'payment_terminal', code: 'TRANSFER_IN_DEPOSIT' });
  f.row('seller', 'checking', '2026-11-04', 300000, 'AMAZON.C5E8XYZ PAYMENTS', { merchant: 'Amazon', code: SHOP });
  for (const [uid, cents] of [['customer', 100000], ['payout', 200000], ['seller', 300000]]) assert.equal((await f.one(uid)).income_minor, cents, uid);
  f.row('tax', 'checking', '2026-11-05', 50000, 'STATE OF NC TAX REFUND', { merchant: 'North Carolina Department of Revenue' });
  const tax = await f.one('tax');
  assert.equal(tax.refund_minor, 0, 'government tax money is not a shop refund'); assert.equal(tax.estimate_reason, 'possible_tax_refund_counted');
});
