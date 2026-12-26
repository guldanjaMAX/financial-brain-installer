import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { runQuickBooksBankReconciliation } from '../src/lib/qbo-bank-reconciliation.js';
import { acknowledgeOcrPageRequests } from '../src/lib/ocr-idempotency.js';

// D1 takes 100 bound values in one statement and Node's SQLite takes 32,766, so
// only workerd's own D1 can say that a list of more than 100 records is read.
const NOW = '2026-12-20T12:00:00.000Z';
const COMPANY = 'a'.repeat(64);

function onWorkerd(t, f, module, call, tables) {
  const run = nativeD1Fixture(t, f.sqlite, `
    import * as product from './worker/src/lib/${module}';
    const call = ${call};
    export default { async test(_, env) {
      await seedDatabase(env);
      const reply = await call(product, env);
      const state = [];
      for (const sql of ${JSON.stringify(tables)}) state.push((await env.DB.prepare(sql).all()).results);
      console.log('DONE' + JSON.stringify({ reply, state }) + 'END');
    } };`, { STORAGE: 'd1' });
  assert.equal(run.status, 0, run.output.slice(-1500));
  return JSON.parse(/DONE(\{.*\})END/s.exec(run.output)[1]);
}
const plain = value => JSON.parse(JSON.stringify(value));

// Every second day holds one case: the same payment on both sides, one cent
// apart, one day apart, two equal QuickBooks lines from one record, only in
// QuickBooks, or only at the bank.
function books(f) {
  seedOwnedEntity(f);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,account_kind,balance_role,provenance,source_feed,basis_state,recorded_at)
    VALUES ('checking','mesa-coffee','checking','asset','feed','bank-feed:fixture','confirmed',?)`, NOW);
  f.raw(`INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,source_feed,basis_state,recorded_at)
    VALUES ('checking','complete','2026-01-01','2026-12-31',?,'derived','bank-feed:fixture','confirmed',?)`, NOW, NOW);
  const day = n => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
  const lines = [];
  for (let i = 0; i < 150; i++) {
    const kind = i % 6, date = day(i * 2), amount = 10_000 + i * 7, doc = `quickbooks:purchase:${i}`;
    if (kind !== 5) {
      f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta)
        VALUES (?,'quickbooks',?,NULL,1,?,?)`, doc, `purchase:${i}`, `hash-${i}`, JSON.stringify({ qbo_company_fingerprint: COMPANY }));
      for (let copy = 0; copy < (kind === 3 ? 2 : 1); copy++) lines.push({
        line_uid: `purchase:${i}:${copy}`, qbo_account_id: 'qbo-35', qbo_company_fingerprint: COMPANY, posted_on: date,
        amount_minor: amount, direction: 'outflow', currency: 'USD', source_doc_uid: doc, source_locator: `QuickBooks Purchase ${i}`,
      });
    }
    if (kind !== 4) f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,provenance,source_locator,source_feed,basis_state,recorded_at)
      VALUES (?,'checking',?,?,'outflow','feed',?,'bank-feed:fixture','confirmed',?)`,
    `bank-${i}`, day(i * 2 + (kind === 2 ? 1 : 0)), amount + (kind === 1 ? 1 : 0), i % 2 ? null : `row ${i}`, NOW);
  }
  return { account_slug: 'checking', qbo_account_id: 'qbo-35', qbo_company_fingerprint: COMPANY, period_start: '2026-01-01',
    period_end: '2026-12-31', direction: 'outflow', currency: 'USD', qbo_coverage: 'complete', qbo_lines: lines };
}

test('a QuickBooks check over more than 100 records reads the bank side on workerd D1', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  const input = books(f);
  assert.equal(new Set(input.qbo_lines.map(line => line.source_doc_uid)).size, 125);
  const tables = ['fin_exceptions', 'fin_reconciliations', 'fin_reconciliation_claims', 'fin_transactions', 'documents']
    .map(name => `SELECT * FROM ${name} ORDER BY rowid`);
  const native = onWorkerd(t, f, 'qbo-bank-reconciliation.js', `(product, env) =>
    product.runQuickBooksBankReconciliation(env, ${JSON.stringify(input)}, { now: '${NOW}' })`, tables);
  const reply = await runQuickBooksBankReconciliation(f.env, input, { now: NOW });
  assert.equal(native.reply.status, 'mismatched', native.reply.error_code);
  assert.deepEqual(native, plain({ reply, state: tables.map(sql => f.rows(sql)) }));
  const cents = rows => rows.reduce((sum, row) => sum + row.amount_minor, 0);
  assert.equal(native.reply.qbo_total_minor, cents(input.qbo_lines));
  assert.equal(native.reply.bank_total_minor, cents(native.state[3]));
  assert.deepEqual(native.reply.classifications.reduce((all, row) => ({ ...all, [row.classification]: (all[row.classification] || 0) + 1 }), {}),
    { ambiguous_duplicates: 25, amount_mismatch: 25, bank_only: 25, date_mismatch: 25, exact_unique: 25, qbo_only: 25 });
});

test('a scan of 100 pages is acknowledged in one call on workerd D1', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  const ids = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'));
  const earlier = '2026-12-19T08:00:00.000Z';
  ids.forEach((id, i) => f.raw(`INSERT INTO ocr_page_requests(request_id,input_sha256,status,owner_token,started_at,
      model_started_at,completed_at,expires_at,response_status,response_json,acknowledged_at)
    VALUES (?,?,'completed',?,?,?,?,?,200,?,?)`, id, id, 'f'.repeat(32), earlier, earlier, earlier, NOW,
  JSON.stringify(i % 10 ? { page: i } : { page: i, acknowledged_at: earlier }), i % 10 ? null : earlier));
  const tables = ['SELECT * FROM ocr_page_requests ORDER BY request_id'];
  // The last page is not in the list and must stay as it was.
  const requestIds = ids.slice(0, 100), before = f.rows(tables[0])[100];
  const native = onWorkerd(t, f, 'ocr-idempotency.js', `(product, env) =>
    product.acknowledgeOcrPageRequests(env.DB, { requestIds: ${JSON.stringify(requestIds)}, now: new Date('${NOW}') })`, tables);
  const reply = await acknowledgeOcrPageRequests(f.env.DB, { requestIds, now: new Date(NOW) });
  assert.deepEqual(native, plain({ reply, state: tables.map(sql => f.rows(sql)) }));
  assert.deepEqual(native.reply, { acknowledged: 100 });
  assert.deepEqual(native.state[0][100], plain(before));
  assert.deepEqual(native.state[0].map(row => row.acknowledged_at),
    ids.map((_, i) => i === 100 || i % 10 === 0 ? earlier : NOW));
});
