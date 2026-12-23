// Pay, rent and weekly bills repeat the same amount. Calling them possible
// copies puts the owner's whole income in doubt.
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
  run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('cafe','Fixture Cafe LLC','business','owner_stated','confirmed',?)`, at);
  run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at,institution_label)
    VALUES ('fixture','c3ludGhldGljc3RvcmFnZQ','c3ludGhldGljaXY','production','connected',?,?,'Fixture Bank')`, at, at);
  for (const [slug, kind, role, mask] of [['checking', 'checking', 'asset', '4401'], ['card', 'card', 'liability', '7702']])
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'cafe',?,'Fixture Bank',?,?,?,'USD','live','feed','bank-feed:fixture','confirmed',?)`, slug, slug + ' account', kind, role, mask, at);
  // Plus is money in. As in the sync, the merchant name wins over the bank text.
  const row = (uid, slug, day, cents, text, { code = null, merchant = null, party = 'merchant' } = {}) => {
    const { lastInsertRowid } = run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at,external_id) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?,?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at, 'bank-' + uid);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: 'other', category_primary: null, category_detailed: code,
      counterparties: merchant ? [{ name: merchant, type: party, entity_id: null }] : [] }));
  };
  // A salary twice a month, the rent with a weekend shift and a weekly cleaner. Nothing here is a copy.
  const steady = () => {
    for (const day of ['2026-09-04', '2026-09-18', '2026-10-06', '2026-10-20', '2026-11-06', '2026-11-20'])
      row('pay-' + day, 'checking', day, 415061, 'NORTHGATE PAYROLL', { merchant: 'Northgate Corp', party: 'income_source', code: 'INCOME_WAGES' });
    for (const day of ['2026-09-01', '2026-10-01', '2026-11-02'])
      row('rent-' + day, 'checking', day, -240000, 'OAKMONT PROPERTY RENT', { merchant: 'Oakmont Property', code: 'RENT_AND_UTILITIES_RENT' });
    for (const day of ['2026-11-03', '2026-11-10', '2026-11-17', '2026-11-24'])
      row('clean-' + day, 'checking', day, -9000, 'BRIGHT CLEANING', { merchant: 'Bright Cleaning', code: 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES' });
  };
  // What the reply for November says about copies, in one text.
  const november = async field => {
    const r = await queryMoney(env, { sql: `SELECT SUM(${field}) AS cents FROM txn WHERE posted_on BETWEEN '2026-11-01' AND '2026-11-30'`, period_from: '2026-11-01', period_to: '2026-11-30' });
    return { cents: r.rows[0].cents, copies: r.confidence.reasons.filter(reason => /may repeat|counted twice|duplicate/i.test(reason)).join(' | ') };
  };
  return { row, run, steady, november };
}

test('pay, rent and weekly bills on a steady beat are not called copies', async t => {
  const f = fixture(t);
  f.steady();
  assert.deepEqual(await f.november('income_minor'), { cents: 830122, copies: '' });
  assert.deepEqual(await f.november('expense_minor'), { cents: 276000, copies: '' });
});

test('a copy breaks the beat and is still named with its own amount', async t => {
  const f = fixture(t);
  f.steady();
  f.row('pay-copy', 'checking', '2026-11-21', 415061, 'NORTHGATE PAYROLL', { merchant: 'Northgate Corp', party: 'income_source', code: 'INCOME_WAGES' });
  const found = await f.november('income_minor');
  assert.equal(found.cents, 1245183);
  assert.match(found.copies, /4,150\.61 may/);
  assert.doesNotMatch(found.copies, /8,301\.22|12,451\.83/, 'only the copy is in doubt, not every payday');
});

test('two equal payments without a pattern stay possible copies', async t => {
  const f = fixture(t);
  for (const day of ['2026-11-04', '2026-11-14']) f.row('sup-' + day, 'checking', day, -51000, 'LAKE CITY SUPPLY', { merchant: 'Lake City Supply', code: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE' });
  assert.match((await f.november('expense_minor')).copies, /510\.00 may/);
});

test('an irregular series and rows without a bank posting id stay possible copies', async t => {
  const f = fixture(t);
  for (const day of ['2026-10-20', '2026-11-04', '2026-11-28']) f.row('odd-' + day, 'checking', day, -51000, 'LAKE CITY SUPPLY', { merchant: 'Lake City Supply', code: 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE' });
  assert.match((await f.november('expense_minor')).copies, /510\.00 may/);
  const g = fixture(t);
  g.steady();
  g.run('UPDATE fin_transactions SET external_id=NULL');
  assert.match((await g.november('income_minor')).copies, /may/);
});
