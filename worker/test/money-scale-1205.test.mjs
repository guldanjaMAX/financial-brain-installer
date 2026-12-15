import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { seedMoneyScaleFixture } from './helpers/money-scale-fixture.mjs';
const { queryMoney, handleMoneyQuery } = await import(process.env.MONEY_QUERY_TEST_MODULE || '../src/lib/money-query.js');

const STAMP = '2026-12-05T19:00:00Z';
for (const [count, environment] of [[2200, 'production'], [20000, 'production'], [2200, 'sandbox']]) test(`money handler at ${count} ${environment} rows fits D1 SQL and value limits`, async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(STAMP));
  seedMoneyScaleFixture(f, count, environment, STAMP);
  const calls = [], failures = [], batches = [];
  // node:sqlite does not expose sqlite3_limit. Enforce D1's independent SQL
  // and value byte ceilings at its adapter boundary, then execute real SQLite.
  // The offline incident probe also reproduces this with sqlite3's .limit.
  const statement = (sql, binds = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => {
      calls.push(sql);
      if (Buffer.byteLength(sql) > 100000 || binds.some(v => typeof v === 'string' && Buffer.byteLength(v) > 2000000)) {
        failures.push(Buffer.byteLength(sql));
        throw Error('string or blob too big: SQLITE_TOOBIG');
      }
      const results = f.db.prepare(sql).all(...binds);
      for (const row of results) for (const value of Object.values(row))
        assert.ok(typeof value !== 'string' || Buffer.byteLength(value) <= 2000000, 'returned cell fits D1');
      return { success: true, results };
    },
  });
  const unlimited = { ...f.env, DB: {
    batch: f.env.DB.batch,
    prepare: sql => ({ all: async () => ({ success: true, results: f.db.prepare(sql).all() }),
      bind: (...binds) => ({ all: async () => ({ success: true, results: f.db.prepare(sql).all(...binds) }) }) }),
  } };
  f.env.DB = { prepare: sql => statement(sql), batch: async statements => {
    batches.push(statements.length);
    // Each .all executes synchronously before yielding; no writer can enter.
    return Promise.all(statements.map(s => s.all()));
  } };
  assert.equal(f.db.prepare('SELECT count(*) n FROM fin_transactions').get().n, count);
  assert.equal(f.db.prepare('SELECT count(*) n FROM fin_accounts').get().n, 5);
  assert.equal(f.db.prepare('SELECT count(*) n FROM fin_balance_snapshots').get().n, 234);
  for (const [from, to] of [['2026-10-01', '2026-11-26'], ['2026-11-27', '2026-12-04']]) {
    const sql = `SELECT account,direction,COUNT(*) n,SUM(amount_minor) cents FROM txn WHERE posted_on BETWEEN '${from}' AND '${to}' GROUP BY account,direction`;
    const body = { sql, period_from: from, period_to: to };
    const reference = await queryMoney(unlimited, body);
    const response = await handleMoneyQuery(f.env, new Request('https://brain.invalid/api/admin/brain/money-query', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const result = await response.json();
    if (response.status !== 200) t.diagnostic(`failed SQL byte sizes: ${failures.join(',')}`);
    assert.equal(response.status, 200);
    assert.ok(result.rows?.length, 'real handler must return the observed money rows');
    const witness = f.db.prepare(`SELECT a.mask account,t.direction,COUNT(*) n,SUM(t.amount_minor) cents
      FROM fin_transactions t JOIN fin_accounts a ON a.tenant_id=t.tenant_id AND a.account_slug=t.account_slug
      WHERE t.posted_on BETWEEN ? AND ? AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
      GROUP BY a.mask,t.direction ORDER BY a.mask,t.direction`).all(from, to).map(r => ({ ...r }));
    assert.deepEqual(result.rows, witness, 'every group and cent matches an independent raw-ledger witness');
    assert.deepEqual(result.confidence, JSON.parse(JSON.stringify(reference.confidence)), 'D1 limits must not silently discard confidence evidence');
    assert.ok(calls.some(q => q.includes('mq_snapshot')), 'snapshot decision reached');
    assert.deepEqual(failures, [], 'even optional reads stay within D1 limits');
    assert.ok(batches.length, 'the atomic evidence batch actually ran');
  }
  t.diagnostic(`${calls.length} SQL reads; largest ${Math.max(...calls.map(sql => Buffer.byteLength(sql)))} bytes; ${batches.length} atomic evidence batches`);
});

test('headline support replay preserves atomic confidence batching', async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(STAMP));
  f.account('deposit'); f.coverage('deposit', '2026-10-01', '2026-10-31');
  f.row('purchase', 'deposit', '2026-10-15', 1000, 'outflow');
  f.run("UPDATE fin_transactions SET payee='Synthetic vendor',category='SOFTWARE',category_basis_state='confirmed'");
  let batches = 0;
  f.env.DB.batch = async statements => { batches++; return Promise.all(statements.map(s => s.all())); };
  const period = { period_from: '2026-10-01', period_to: '2026-10-31' };
  const where = "posted_on BETWEEN '2026-10-01' AND '2026-10-31' AND expense_minor>0";
  const headline = await queryMoney(f.env, { ...period,
    sql: `SELECT payee AS vendor,currency,SUM(expense_minor) AS cents,COUNT(*) AS n FROM txn WHERE ${where} GROUP BY payee,currency` });
  assert.ok(headline.certificate?.id, 'headline certificate decision reached');
  assert.ok(headline.confidence.percent >= 90);
  const result = await queryMoney(f.env, { ...period, supports: headline.certificate,
    sql: `SELECT txn_uid,posted_on,account_slug,currency,payee,amount_minor,expense_minor FROM txn WHERE ${where} ORDER BY posted_on` });
  assert.equal(result.rows[0].amount_minor, 1000);
  assert.equal(result.support.consistent_with_certificate, true);
  assert.equal(result.answer_confidence.percent, headline.confidence.percent);
  assert.ok(batches >= 3, 'headline, detail and deadline-guarded replay all use atomic batches');
});

test('atomic confidence batch still detects snapshot changes and incomplete replies', async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(STAMP));
  f.account('deposit', 'live'); f.connection('deposit');
  f.coverage('deposit', '2026-10-01', '2026-10-31');
  f.row('original', 'deposit', '2026-10-15', 1000);
  const body = { sql: "SELECT SUM(amount_minor) cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'" };
  let batches = 0;
  f.env.DB.batch = async statements => { batches++; return Promise.all(statements.map(s => s.all())); };
  const control = await queryMoney(f.env, body);
  assert.equal(control.rows[0].cents, 1000);
  assert.equal(batches, 1, 'positive control reached the batch');
  f.env.DB.batch = async statements => {
    batches++;
    f.row('concurrent', 'deposit', '2026-10-16', 2000);
    return Promise.all(statements.map(s => s.all()));
  };
  const changed = await queryMoney(f.env, body);
  assert.equal(batches, 2, 'a writer changed the ledger immediately before the atomic batch');
  assert.equal(changed.rows[0].cents, 1000, 'the coherent earlier amount remains available');
  assert.equal(changed.confidence.percent, 0);
  assert.match(changed.confidence.reasons.join(' '), /snapshot.*changed|changed.*snapshot/i);
  for (const partial of [[], [{ success: true, results: [] }], [{ success: true, results: [] }, { success: false, error: 'synthetic batch read failure' }]]) {
    let reached = 0;
    f.env.DB.batch = async statements => { reached++; assert.equal(statements.length, 2); return partial; };
    const result = await queryMoney(f.env, body);
    assert.equal(reached, 1, 'malformed batch decision actually reached');
    assert.equal(result.rows[0].cents, 3000);
    assert.equal(result.confidence.percent, 0, 'an incomplete batch cannot certify the amount');
  }
});
