// A tax refund is government money. It must not lower what the owner spent,
// also when Plaid stored the tax office's name instead of the bank's text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';

const at = '2026-05-02T12:00:00Z';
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
  run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
    VALUES ('checking','home','Checking','Fixture Bank','checking','asset','6604','USD','live','feed','bank-feed:fixture','confirmed',?)`, at);
  const row = (uid, day, cents, text, { code, merchant = null }) => run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
    category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,'checking',?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
  uid, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at);
  const totals = async () => ({ ...(await queryMoney(env, { sql: 'SELECT SUM(expense_minor-refund_minor) AS net_spent,SUM(refund_minor) AS refunds,SUM(income_minor) AS income FROM txn' })).rows[0] });
  return { row, totals };
}

test('a tax refund stored under the tax office name leaves spending alone', async t => {
  for (const [text, merchant] of [['IRS TREAS 310 TAX REF', 'Internal Revenue Service'], ['STATE TAX REFUND', 'State Department of Revenue'],
    ['FRANCHISE TAX BD CASTTAXRFD', 'Franchise Tax Board'], ['DOR TAXREFUND 0099', null]]) {
    const f = fixture(t);
    f.row('groceries', '2026-04-02', -100000, 'COSTCO WHSE', { merchant: 'Costco', code: 'GENERAL_MERCHANDISE_SUPERSTORES' });
    f.row('refund', '2026-04-10', 64000, text, { merchant, code: 'INCOME_TAX_REFUND' });
    assert.deepEqual(await f.totals(), { net_spent: 100000, refunds: 0, income: 0 }, text);
  }
});

test('a shop refund still lowers spending', async t => {
  const f = fixture(t);
  f.row('groceries', '2026-04-02', -100000, 'COSTCO WHSE', { merchant: 'Costco', code: 'GENERAL_MERCHANDISE_SUPERSTORES' });
  f.row('back', '2026-04-10', 14500, 'COSTCO REFUND', { code: 'GENERAL_MERCHANDISE_SUPERSTORES' });
  assert.deepEqual(await f.totals(), { net_spent: 85500, refunds: 14500, income: 0 });
});
