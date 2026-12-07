import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { ANSWER_SELFCHECK_REASONS } from '../src/lib/answer-selfcheck-reasons.mjs';
import { answerSelfcheckLines } from '../../operations/answer-selfcheck.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import worker from '../src/index.js';

const now = () => Date.parse('2026-11-12T12:00:00Z');

function ledger(t) {
  const f = fixture(t);
  f.account('checking');
  f.account('savings', { kind: 'savings', mask: '2222' });
  f.account('card', { kind: 'card', mask: '3333' });
  f.row('in-sep', 'checking', 183741, { day: '2026-09-02', payee: 'Synthetic payer' });
  f.row('in-oct', 'checking', 183741, { day: '2026-10-02', payee: 'Synthetic payer' });
  f.row('spend', 'checking', 5241, { direction: 'outflow' });
  f.row('transfer-out', 'checking', 14567, { direction: 'outflow', memo: 'TRANSFER TO ACCOUNT 2222' });
  f.row('transfer-in', 'savings', 14567, { memo: 'TRANSFER FROM ACCOUNT 1111' });
  f.row('payment-out', 'checking', 24568, { direction: 'outflow', memo: 'PAYMENT TO CARD 3333' });
  f.row('payment-in', 'card', 24568, { memo: 'PAYMENT THANK YOU' });
  f.row('spend-card', 'card', 5241, { direction: 'outflow' });
  f.row('pending', 'checking', 427, { pending: 1 });
  for (const account of ['checking', 'savings']) {
    f.run("INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?,'2026-10-31',918273,'USD','owner_stated','confirmed','2026-11-01')", account);
  }
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  f.run("INSERT INTO documents(doc_uid,source,source_id,title,uri,ingested_at,content_hash) VALUES ('synthetic-old','drive','old','Earlier synthetic file','https://example.invalid/old',1,'old'), ('synthetic-doc','gmail','new','Synthetic document','https://example.invalid/doc',2,'new')");
  f.run("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) VALUES ('synthetic-chunk','synthetic-doc',0,'Synthetic document body','gmail','Synthetic document')");
  return f;
}

const cited = async newest => newest.doc_uid === 'synthetic-doc';

test('checks ten figures and newest citation without exporting private values', async t => {
  const { env } = ledger(t);
  const result = await answerSelfcheck(env, { now, retrieve: cited });
  assert.deepEqual(result.money.map(({ pass }) => pass), Array(10).fill(true));
  assert.equal(result.document, true);
  assert.equal(result.money[8].coverage, 'no_records');
  assert.doesNotMatch(JSON.stringify(result), /183741|5241|918273|Synthetic|example\.invalid|synthetic-doc/);
  assert.equal(answerSelfcheckLines(result, { details: true }).length, 11);
});

test('wrong engine arithmetic fails while exact zero in an uncovered month stays flagged', async t => {
  const { env } = ledger(t);
  const query = async (env, body, options) => {
    const result = await queryMoney(env, body, options);
    if (body.sql.includes('SUM(income_minor)') && result.rows.length) result.rows[0].figure += 1;
    return result;
  };
  const result = await answerSelfcheck(env, { now, query, retrieve: cited });
  assert.equal(result.money[0].pass, false);
  assert.equal(result.money[0].difference, 'small');
  assert.equal(result.money[8].coverage, 'no_records');
});

test('citation must reference the newest item and output rejects malformed receipts', async t => {
  const { env } = ledger(t);
  const result = await answerSelfcheck(env, { now, retrieve: async newest => newest.doc_uid === 'synthetic-old' });
  assert.equal(result.document, false);
  assert.equal(answerSelfcheckLines(result, { details: true }).at(-1), 'Document citation check: fail The newest document citation could not be verified. Run doctor after the next daily refresh; a pending automatic repair retries this check itself.');
  assert.equal(answerSelfcheckLines({ ...result, money: result.money.slice(1) }).length, 1);
});

test('the deployed Worker verifies the exact citation when schema 95 has no index', async t => {
  const f = ledger(t);
  f.db.exec('DROP INDEX IF EXISTS idx_documents_answer_selfcheck_newest');
  const result = await answerSelfcheck(f.env, { now, question: 1, retrieve: cited });
  const citationQueries = f.calls.filter(sql => sql.includes('SELECT doc_uid,source,title FROM documents'));
  assert.equal(citationQueries.length, 2);
  assert.match(citationQueries[0], /INDEXED BY idx_documents_answer_selfcheck_newest/u);
  assert.doesNotMatch(citationQueries[1], /INDEXED BY/u);
  assert.equal(result.document, true);
  assert.equal(result.money[0].pass, true);
});

test('admin route returns the sanitized receipt and exercises keyword retrieval', async t => {
  t.mock.method(Date, 'now', now);
  const f = ledger(t);
  const { env } = f;
  f.run("DELETE FROM fin_balance_snapshots WHERE account_slug='savings'");
  const key = crypto.randomUUID();
  const route = 'https://brain.invalid/api/admin/brain/answer-selfcheck';
  const request = (method, headers) => worker.fetch(new Request(route, { method, headers }), {
    ...env, ADMIN_KEY: key,
  }, {});
  assert.equal((await request('POST')).status, 401);
  assert.equal((await request('GET', { 'X-Admin-Key': key })).status, 405);
  const response = await request('POST', { 'X-Admin-Key': key });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const receipt = await response.json();
  assert.equal(receipt.money.length, 10);
  assert.equal(receipt.document, true);
  assert.deepEqual(Object.keys(receipt).sort(), ['document', 'money']);
  for (const row of receipt.money) {
    const keys = ['confidence', 'coverage', 'difference', 'pass', 'question', 'reason_code'];
    if (Object.hasOwn(row, 'reason')) {
      assert.ok(Object.hasOwn(ANSWER_SELFCHECK_REASONS, row.reason), 'only a closed diagnostic reason may leave the route');
      keys.push('reason');
    }
    assert.deepEqual(Object.keys(row).sort(), keys.sort());
    assert.ok(['CONFIDENCE_UNAVAILABLE', 'ORACLE_LIMIT_EXCEEDED', 'ENGINE_INCOMPLETE', 'ENGINE_TRUNCATED',
      'FIGURE_UNAVAILABLE', 'RESULT_KEYS_MISMATCH', 'FIGURE_MISMATCH', 'NO_RECORDS', 'CHECK_OK',
      'SELFCHECK_QUERY_FAILED'].includes(row.reason_code), 'every observed question retains a closed support code');
  }
  const missingBalance = receipt.money.find(row => row.question === 4);
  assert.equal(missingBalance.pass, false, 'the route reaches the missing balance decision');
  assert.equal(missingBalance.reason, 'balance_observation_missing');
  assert.equal(missingBalance.reason_code, 'FIGURE_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(receipt), /Synthetic|example\.invalid|synthetic-doc/);
});

test('admin citation receipt distinguishes D1 keyword overload from a permanent query failure', async t => {
  t.mock.method(Date, 'now', now);
  const { env } = ledger(t);
  const key = crypto.randomUUID();
  const prepare = env.DB.prepare.bind(env.DB);
  let fault;
  env.DB.prepare = sql => {
    if (fault && sql.includes('chunks_fts MATCH')) throw fault;
    return prepare(sql);
  };
  const read = async () => {
    const response = await worker.fetch(new Request('https://brain.invalid/api/admin/brain/answer-selfcheck', {
      method: 'POST', headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' }, body: '{"question":1}',
    }), { ...env, ADMIN_KEY: key }, {});
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.money[0].pass, true);
    return receipt;
  };
  fault = Object.assign(new Error('D1 DB is overloaded'), { code: 7429 });
  const busy = await read();
  assert.equal(busy.document, false);
  assert.equal(busy.document_retryable, true);
  fault = new Error('D1_ERROR: no such table: synthetic');
  const failed = await read();
  assert.equal(failed.document, false);
  assert.equal(Object.hasOwn(failed, 'document_retryable'), false);
  fault = null;
  assert.equal((await read()).document, true);
});
