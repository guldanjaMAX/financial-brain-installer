import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { queryMoney } from '../src/lib/money-query.js';
import { readAnswerSelfcheck } from '../../operations/answer-selfcheck.mjs';

const now = () => Date.parse('2026-11-30T12:00:00Z');

for (const indexed of [false, true]) test(indexed
  ? 'update recovers real oracle and citation reads through the migrated index after database failure'
  : 'update recovers real oracle and citation reads after their first shared database failure', async t => {
  const f = ledger(t), prepare = f.env.DB.prepare.bind(f.env.DB);
  if (!indexed) f.db.exec("DROP INDEX IF EXISTS idx_documents_answer_selfcheck_newest");
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  f.run("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('drive:synthetic','drive','synthetic','Synthetic document',1,'synthetic')");
  let oracleReads = 0, citationReads = 0;
  f.env.DB.prepare = sql => {
    const citationStatement = sql.startsWith('SELECT doc_uid,source,title FROM documents') &&
      (indexed ? sql.includes(' INDEXED BY ') : !sql.includes(' INDEXED BY '));
    if (sql.startsWith('WITH posted AS MATERIALIZED') && ++oracleReads === 1 ||
        citationStatement && ++citationReads === 1) throw Object.assign(new Error('synthetic database busy'), { code: 7429 });
    return prepare(sql);
  };
  const receipts = [], sleeps = [];
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true,
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', sleep: async ms => { sleeps.push(ms); },
    request: async (_url, init) => {
      const body = JSON.parse(init.body);
      const receipt = await answerSelfcheck(f.env, { question: body.question,
        now: body.checked_at ? () => Date.parse(body.checked_at) : now, retrieve: async () => true });
      receipts.push(receipt);
      return Response.json(receipt);
    } });
  assert.equal(receipts[0].money[0].reason, 'oracle_unavailable');
  assert.equal(receipts[0].document, false);
  assert.equal(receipts[0].document_retryable, true);
  assert.equal(receipts[1].money[0].pass, true);
  assert.equal(receipts[1].document, true);
  assert.equal(receipts.length, 11);
  assert.ok(oracleReads > 1 && citationReads === 2, 'both real decision points were re-read');
  assert.deepEqual(sleeps, [10000]);
  assert.equal(result.passed, true);
  assert.doesNotMatch(result.lines.join(' '), /confidence|High|%|synthetic/);
});

test('a real first-call oracle timeout recovers on the next read without changing money SQL', async t => {
  const f = ledger(t), prepare = f.env.DB.prepare.bind(f.env.DB);
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  f.run("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('drive:synthetic','drive','synthetic','Synthetic document',1,'synthetic')");
  let oracleReads = 0, pending;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.startsWith('WITH posted AS MATERIALIZED') && ++oracleReads === 1) {
      const delayed = value => ({ ...value, bind: (...values) => delayed(value.bind(...values)),
        all: () => pending = new Promise(resolve => setTimeout(resolve, 10050)).then(() => value.all()) });
      return delayed(statement);
    }
    return statement;
  };
  const receipts = [];
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true,
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', sleep: async () => {},
    request: async (_url, init) => {
      const body = JSON.parse(init.body);
      const receipt = await answerSelfcheck(f.env, { question: body.question,
        now: body.checked_at ? () => Date.parse(body.checked_at) : now, retrieve: async () => true });
      receipts.push(receipt);
      return Response.json(receipt);
    } });
  await pending;
  assert.ok(pending instanceof Promise, 'latency reached the bound oracle statement');
  assert.ok(oracleReads > 1, 'the database actually reached the timeout and the next read');
  assert.equal(receipts[0].money[0].reason, 'query_timeout');
  assert.equal(receipts[1].money[0].pass, true);
  assert.equal(receipts.length, 11);
  assert.equal(result.passed, true);
});
function ledger(t) {
  const f = fixture(t);
  f.account('checking');
  f.account('savings', { kind: 'savings', mask: '2222' });
  f.row('prior', 'checking', 12000, { day: '2026-09-02', payee: 'Synthetic payer' });
  f.row('current', 'checking', 12000, { day: '2026-10-02', payee: 'Synthetic payer' });
  for (const slug of ['checking', 'savings']) f.run("INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?,'2026-10-31',50000,'USD','owner_stated','confirmed','2026-11-01')", slug);
  return f;
}

test('self-check bounds the real clean reader to each question period and uses its normal query budget', async t => {
  const f = ledger(t), reads = [];
  const receipt = await answerSelfcheck(f.env, { now, retrieve: async () => false,
    query: async (env, body, options) => {
      reads.push({ body, options });
      if (body.sql.includes('FROM txn')) {
        assert.match(body.through, /^2026-(08|10)-31$/);
        assert.match(body.from, /^2026-0[89]-01$|^2026-10-01$/);
      }
      assert.equal(options.timeoutMs, 10000);
      return queryMoney(env, body, options);
    } });
  assert.equal(reads.length, 10, 'all real question decision points were reached');
  assert.equal(receipt.money.every(row => row.pass), true);
});

test('one selected question runs only that real reader, without a model, baseline or Drive freshness gate', async t => {
  const f = ledger(t);
  let reads = 0;
  const receipt = await answerSelfcheck({ ...f.env, ANSWER_MODEL: 'claude-synthetic' }, {
    now, question: 4, retrieve: () => assert.fail('citation belongs to question one'),
    query: async (...args) => { reads++; return queryMoney(...args); },
  });
  assert.equal(reads, 1);
  assert.deepEqual(receipt.money.map(row => [row.question, row.pass]), [[4, true]]);
});

for (const [code, reason] of [['MONEY_QUERY_TIMEOUT', 'query_timeout'],
  ['MONEY_QUERY_SCAN_LIMIT', 'query_limit'], ['MONEY_QUERY_UNAVAILABLE', 'query_unavailable']]) {
  test(`${code} remains an incomplete check with a closed, useful reason`, async t => {
    const f = ledger(t); let reached = 0;
    const receipt = await answerSelfcheck(f.env, { now, question: 1,
      query: async () => { reached++; throw Object.assign(new Error('synthetic private detail'), { code }); } });
    assert.equal(reached, 1);
    assert.equal(receipt.money[0].pass, false);
    assert.equal(receipt.money[0].reason, reason);
    assert.doesNotMatch(JSON.stringify(receipt), /synthetic private detail/);
  });
}

test('missing dated savings observations are explained, never certified as zero', async t => {
  const f = ledger(t);
  f.run("DELETE FROM fin_balance_snapshots WHERE account_slug='savings'");
  let reached = 0;
  const receipt = await answerSelfcheck(f.env, { now, question: 4,
    query: async (...args) => { reached++; return queryMoney(...args); } });
  assert.equal(reached, 1);
  assert.equal(receipt.money[0].pass, false);
  assert.equal(receipt.money[0].reason, 'balance_observation_missing');
});

test('a healthy query taking longer than the old 2.5-second diagnostic cap completes through the real reader',async t=>{
  const f=ledger(t),prepare=f.env.DB.prepare.bind(f.env.DB);let delayed=0;
  f.env.DB.prepare=sql=>{
    const statement=prepare(sql);
    if(sql.startsWith('SELECT name,type,tbl_name,rootpage')&&delayed++===0){
      const all=statement.all;statement.all=async()=>{await new Promise(resolve=>setTimeout(resolve,2700));return all();};
    }return statement;
  };
  const result=await answerSelfcheck(f.env,{now,question:1});
  assert.ok(delayed>0,'the real SQL admission read reached the injected database latency');
  assert.equal(result.money[0].pass,true);
  assert.equal(result.money[0].difference,'none');
});
