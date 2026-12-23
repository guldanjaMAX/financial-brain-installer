// Banks add a new code after the name on every Zelle payment. The person paid
// is still one person, or "who did I pay the most" splits and misses them.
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
      category_basis_state,pending,provenance,source_feed,source_provider,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,?,'proposed',0,'feed','bank-feed:fixture','plaid','confirmed',?)`,
    uid, slug, day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', merchant || text, merchant, code, at);
    run('INSERT INTO fin_plaid_transaction_evidence(transaction_id,plaid_details_json) VALUES (?,?)', Number(lastInsertRowid), JSON.stringify({
      original_description: text, payment_channel: 'other', category_primary: null, category_detailed: code,
      counterparties: merchant ? [{ name: merchant, type: party, entity_id: null }] : [] }));
  };
  const query = async sql => (await queryMoney(env, { sql })).rows.map(r => ({ ...r }));
  // Groups the lines the way "who did I pay the most" does: one row per person.
  const people = async lines => {
    lines.forEach(([cents, text], i) => row('z-' + i, 'checking', '2026-11-' + String(3 + i).padStart(2, '0'), cents, text,
      { code: cents < 0 ? 'TRANSFER_OUT_ACCOUNT_TRANSFER' : 'TRANSFER_IN_ACCOUNT_TRANSFER' }));
    return (await query('SELECT payer_group,COUNT(*) AS n,SUM(income_minor+expense_minor) AS cents FROM txn GROUP BY payer_group ORDER BY payer_group')).map(r => [r.payer_group, r.n, r.cents]);
  };
  return { people, query };
}

test('one person paid or paying by Zelle is one payee', async t => {
  assert.deepEqual(await fixture(t).people([
    [-34000, 'Zelle payment to MARIA LOPEZ JPM99abc1xy'], [-34000, 'Zelle payment to MARIA LOPEZ JPM99bzq7mn'],
    [-34000, 'Zelle payment to Maria Lopez 22417700982'], [-34000, 'Zelle payment to Maria Lopez Conf# m1n2b3v4c'],
    [-34000, 'Zelle payment to Maria Lopez for "cleaning nov"; Conf# q9w8e7r6t'],
    [-9000, 'ZELLE TO REED SAM ON 09/19 REF #RP0ABCD123 LAWN'], [-9500, 'ZELLE TO REED SAM ON 10/19 REF #RP0EFGH456 LAWN AND HEDGE'],
    [50000, 'Zelle payment from JORDAN PRICE WFCT0ZBD3VXL'], [50100, 'Zelle payment from JORDAN PRICE BACh7k2m9q1z'],
  ]), [['zelle payment from jordan price', 2, 100100], ['zelle payment to maria lopez', 5, 170000], ['zelle to reed sam', 2, 18500]]);
});

test('different people, and numbers that are the only name, stay apart', async t => {
  const groups = await fixture(t).people([
    [-1000, 'Zelle payment to 4165550101'], [-1100, 'Zelle payment to 4165550199'], [-1150, 'Zelle payment to 4165550101 JPM99abc1xa'], [-1160, 'Zelle payment to 4165550199 JPM99abc1xb'],
    [-1200, 'Zelle payment to STUDIO 101'], [-1300, 'Zelle payment to STUDIO 102'],
    [-1400, 'Zelle payment to MARIA LOPEZ JPM99abc1xy'], [-1500, 'Zelle payment to MARIA LOPES JPM99abc1xz'],
    [1600, 'ACH Transfer from Synthetic Tenant 22417700982'], [1700, 'ACH Transfer from Synthetic Tenant 22417700983'],
  ]);
  assert.equal(groups.length, 10, JSON.stringify(groups));
});

test('the note after the name is still read and still shown', async t => {
  const f = fixture(t);
  await f.people([[-9000, 'ZELLE TO REED SAM ON 09/19 REF #RP0ABCD123 LAWN'], [30000, 'ZELLE FROM REED SAM ON 09/25 REF #RP0ABCD777 LOAN REPAYMENT']]);
  assert.deepEqual((await f.query('SELECT description FROM txn ORDER BY id')).map(r => r.description),
    ['ZELLE TO REED SAM ON 09/19 REF #RP0ABCD123 LAWN', 'ZELLE FROM REED SAM ON 09/25 REF #RP0ABCD777 LOAN REPAYMENT']);
});
