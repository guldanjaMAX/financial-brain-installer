import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { connectorQueryPermitted } from '../src/lib/connector-query-policy.js';

function decision(sql) {
  const calls = [];
  const permitted = connectorQueryPermitted(sql, value => calls.push(value));
  assert.deepEqual(calls, [{ kind: 'query_policy' }], 'the real policy decision was reached');
  return permitted;
}
const query = expression => `SELECT ${expression} AS total FROM fin_transactions`;
const control = () => assert.equal(decision(query('SUM(amount_minor)')), true, 'ordinary money control remains supported');

for (const [aggregate, expected] of [['SUM',12550],['COUNT',2],['AVG',6275],['MIN',2500],['MAX',10050]]) {
  test(`${aggregate} accepts the supported numeric CASE and independently seeded figure`, () => {
    control();
    const db = new DatabaseSync(':memory:');
    try {
      db.exec("CREATE TABLE fin_transactions(direction TEXT, amount_minor INTEGER); INSERT INTO fin_transactions VALUES ('inflow',10050),('inflow',2500)");
      const sql = query(`${aggregate}(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END)`);
      assert.equal(db.prepare(sql).get().total, expected, 'SQLite truth from independently seeded rows');
      assert.equal(decision(sql), true);
    } finally { db.close(); }
  });
}
for (const predicate of ["direction='inflow'", 'amount_minor > 0', 'amount_minor >= -1', 'amount_minor < 20000',
  'amount_minor <= 20000', 'amount_minor != 0', 'amount_minor <> 0', 'pending IS NULL', 'pending IS NOT NULL',
  "posted_on BETWEEN '2026-01-01' AND '2026-12-31'", "direction IN ('inflow','outflow')",
  "direction NOT IN ('outflow')", 'amount_minor NOT BETWEEN -1 AND 0', 'NOT (pending=1)',
  "(direction='inflow' AND amount_minor > 0) OR pending=0"]) {
  test(`numeric CASE comparison: ${predicate}`, () => {
    control();
    assert.equal(decision(query(`SUM(CASE WHEN ${predicate} THEN amount_minor ELSE 0 END)`)), true);
  });
}
for (const literal of ['0','-1','+2','1.25','- 1.25','.5','2e2','1e-2','NULL']) {
  test(`numeric CASE branch literal: ${literal}`, () => {
    control();
    assert.equal(decision(query(`SUM(CASE WHEN direction='inflow' THEN ${literal} ELSE ${literal} END)`)), true);
  });
}
test('CASE preserves qualified and quoted public columns, aliases and opaque comments/literals', () => {
  control();
  for (const sql of [
    'SELECT SUM(CASE WHEN t."direction"=\'inflow\' THEN t.[amount_minor] ELSE 0 END) FROM main.fin_transactions AS t',
    "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) FROM 'main'.'fin_transactions'",
    "SELECT SUM(CASE WHEN t.direction='inflow' THEN t.amount_minor ELSE 0 END) FROM fin_transactions AS 't'",
    "SELECT SUM(/* CASE SELECT */ CASE WHEN direction='case select' THEN amount_minor ELSE 0 END) FROM fin_transactions",
    "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END), COUNT(CASE WHEN pending=0 THEN 1 ELSE NULL END) FROM fin_transactions;",
  ]) assert.equal(decision(sql), true);
});

const blocked = [
  "SELECT SUM(CASE WHEN basis_note='value' THEN confidence_bp ELSE 0 END) FROM fin_account_coverage",
  "SELECT SUM(CASE WHEN routed_name='value' THEN confidence_bp ELSE 0 END) FROM fin_open_items",
  "UPDATE fin_transactions SET amount_minor=0",
  "DELETE FROM fin_transactions",
  "SELECT SUM(amount_minor) FROM fin_transactions; DELETE FROM fin_transactions",
  "SELECT SUM(amount_minor) FROM oauth_tokens",
  "SELECT SUM(amount_minor) FROM fin_transactions JOIN oauth_tokens ON 1=1",
  "SELECT SUM(amount_minor) FROM fin_transactions, oauth_tokens",
  "SELECT SUM(CASE WHEN direction='inflow' THEN (SELECT token_hash FROM oauth_tokens) ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) FROM private.fin_transactions",
  "SELECT SUM(CASE WHEN substr(direction,1,1)='i' THEN amount_minor ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN title='value' THEN amount_minor ELSE 0 END) FROM document_index",
  "SELECT SUM(CASE WHEN unknown_column=1 THEN amount_minor ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN description ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN unknown_minor ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE amount_minor END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN 'value' ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN hex(amount_minor) ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor+1 ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE direction WHEN 'inflow' THEN amount_minor ELSE 0 END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor END) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN CASE WHEN pending=0 THEN amount_minor ELSE 0 END ELSE 0 END) FROM fin_transactions",
  "SELECT CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END FROM fin_transactions",
  "SELECT hex(SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END)) FROM fin_transactions",
  "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) FROM fin_transactions UNION SELECT 1",
];
for (const [index, sql] of blocked.entries()) test(`blocked SQL arm ${index+1} retains a successful numeric control`, () => {
  control();
  assert.equal(decision(sql), false, 'the reached policy blocks this unsupported or private expression');
});

test('the ordered host projections register the query policy suite exactly once', async () => {
  const { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS } = await import('../../scripts/run-test-chain.mjs');
  const { renderCliCommands } = await import('../../operations/cli-guidance.mjs');
  const command=renderCliCommands('node --test worker/test/connector-query-policy.test.mjs');
  for (const list of [TEST_COMMANDS,POST_LAUNCHER_TEST_COMMANDS]) {
    assert.ok(list.length>0,'a nonempty real host projection was inspected');
    assert.equal(list.filter(value=>value===command).length,1);
  }
});

for (const [table,column] of [['fin_transactions','source_page_index'],['document_sources','document_count'],
  ['sync_runs','docs_added'],['fin_documents','available_within_days'],['coverage','pending_rows']]) {
  test(`CASE accepts the public numeric ${table}.${column} column`, () => {
    control();
    const sql=`SELECT SUM(CASE WHEN ${column}>0 THEN ${column} ELSE 0 END) AS total FROM ${table}`;
    const db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE ${table}(${column} INTEGER); INSERT INTO ${table} VALUES (40),(2)`);
      assert.equal(db.prepare(sql).get().total,42,'independent numeric-column control');
      assert.equal(decision(sql),true);
    } finally { db.close(); }
  });
}
