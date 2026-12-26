import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { ANSWER_SELFCHECK_REASONS } from '../src/lib/answer-selfcheck-reasons.mjs';
import { answerSelfcheckLines, readAnswerSelfcheck } from '../../operations/answer-selfcheck.mjs';
import { maintainAccountKind } from '../src/lib/fin-account-kinds.js';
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

test('one current type review changes both income months and both cash checks together', async t => {
  const f = fixture(t);
  f.account('cash');
  f.account('second', { mask:'2222' });
  f.account('reserve', { kind:'savings', mask:'3333' });
  for (const [slug, amount] of [['cash',50000],['second',7500],['reserve',10000]])
    f.run("INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?,'2026-11-30',?,'USD','owner_stated','confirmed','2026-11-30')",slug,amount);
  for (const month of ['09','10','11']) {
    f.row('customer'+month,'cash',30000,{day:'2026-'+month+'-02',payee:'Synthetic client'});
    if (month !== '10') f.row('credit'+month,'second',month==='09'?1234:2222,{day:'2026-'+month+'-06',payee:'Synthetic other'});
  }
  const options = { now:() => Date.parse('2026-12-21T12:00:00Z') };
  const check = async () => {
    const figures = [];
    const { money } = await answerSelfcheck(f.env,{...options,query:async (...args) => {
      const result = await queryMoney(...args);
      figures.push(result.rows[0]?.figure);
      return result;
    }});
    assert.deepEqual(money.filter(r=>!r.pass).map(r=>[r.question,r.reason_code,r.difference]), []);
    return [1,3,9,10].map(q=>figures[q-1]);
  };
  const original = [32222,57500,31234,67500];
  assert.deepEqual(await check(),original);
  const review = { selector:'second',kind:'card' };
  const plan = await maintainAccountKind(f.env,review);
  await maintainAccountKind(f.env,{...review,dryRun:false,approve:plan.plan_hash});
  assert.deepEqual(await check(),[30000,50000,30000,60000]);
  for (const [question,amount,ref] of [[1,'22.22','posting #5'],[3,'75.00','balance #2'],
    [9,'12.34','posting #2'],[10,'75.00','balance #2']]) {
    const {money:[row]} = await answerSelfcheck(f.env,{...options,question,ownerDetails:true});
    assert.equal(row.pass,true);
    assert.ok(row.owner_lines?.[0].includes('before account type reviews') && row.owner_lines[0].includes(amount+' lower'));
    assert.ok(row.owner_lines?.[1].includes('second '+ref),row.owner_lines?.join('\n'));
  }
  const {money:[fault]} = await answerSelfcheck(f.env,{...options,question:3,ownerDetails:true,query:async (...args)=>{
    const answer = await queryMoney(...args);
    answer.rows[0].figure++;
    return answer;
  }});
  assert.equal(fault.reason_code,'FIGURE_MISMATCH');
  assert.match(fault.owner_lines.join(' '),/500\.01.*500\.00.*0\.01 higher.*Could not verify/);
  f.run("UPDATE fin_accounts SET mask='4321' WHERE account_slug='second'");
  assert.deepEqual(await check(),original,'a stale review is no evidence');
});

test('only private doctor details identify the actual disputed posting and signed difference', async t => {
  t.mock.method(Date,'now',now);
  const f = ledger(t);
  f.row('private-id','checking',10205,{memo:'CHARGEBACK', payee:'Private payee'});
  const key = crypto.randomUUID(), notes = [];
  const unauthorized = await worker.fetch(new Request('https://brain.invalid/api/admin/brain/answer-selfcheck',{
    method:'POST',headers:{'X-Brain-Owner-Details':'1'},body:'{"question":1}'
  }),{...f.env,ADMIN_KEY:key},{});
  assert.equal(unauthorized.status,401);
  const read = async ownerDetails => readAnswerSelfcheck({
    baseUrl:async ()=>'https://brain.invalid', resolveKey:()=>key, perQuestion:true, details:true, ownerDetails,
    recordNote:note=>{notes.push(note);return {event_id:'evt_'+'a'.repeat(32)};},
    request:async (url,init)=>{
      const response = await worker.fetch(new Request(url,init),{...f.env,ADMIN_KEY:key},{});
      assert.match(response.headers.get('cache-control'),/no-store/);
      if (!ownerDetails) assert.doesNotMatch(await response.clone().text(),/10205|private-id|Private payee|checking/);
      return response;
    }
  });
  const ordinary = await read(false), owner = await read(true);
  // Money given back is not settled, not wrong. The installer still sees the row.
  assert.equal(owner.state,'not_finished');
  assert.deepEqual(owner.diagnostics,ordinary.diagnostics);
  assert.match(owner.lines.join('\n'),/USD.*1,837\.41.*1,939\.46.*102\.05 lower/);
  assert.match(owner.lines.join('\n'),/2026-10-02.*checking.*posting #10.*refund.*0\.00.*102\.05.*102\.05 lower/);
  assert.doesNotMatch(owner.lines.join('\n'),/private-id|Private payee|posting #9\b/);
  assert.doesNotMatch(JSON.stringify([notes,ordinary,owner.diagnostics]),/10205|102\.05|checking|private-id|Private payee/);
});

test('balance differences stay separate by currency and point to the selected observation', async t => {
  const f = fixture(t);
  for (const currency of ['JPY','KWD']) {
    const slug = currency.toLowerCase();
    f.account(slug,{currency});
    for (const date of ['2026-10-01','2026-11-11'])
      f.run("INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at) VALUES (?,?,10000,?,'owner_stated','confirmed',?)",slug,date,currency,date);
  }
  for (const question of [3,10]) {
    const {money:[row]} = await answerSelfcheck(f.env,{now,question,ownerDetails:true,query:async (...args)=>{
      f.run("UPDATE fin_balance_snapshots SET current_minor=CASE currency WHEN 'JPY' THEN 10100 ELSE 9999 END WHERE as_of_date='2026-11-11'");
      try { return await queryMoney(...args); }
      finally { f.run('UPDATE fin_balance_snapshots SET current_minor=10000'); }
    }});
    assert.equal(row.reason_code,'FIGURE_MISMATCH');
    const lines = row.owner_lines.join(' ');
    assert.match(lines,/JPY.*10,100.*10,000.*100 higher.*2026-11-11 jpy balance #2/);
    assert.match(lines,/KWD.*9\.999.*10\.000.*0\.001 lower.*2026-11-11 kwd balance #4/);
    assert.doesNotMatch(lines,/2026-10-01/);
  }
});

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

// Q5 expectations are authored from postings, without consulting a classifier.
const q5Now = () => Date.parse('2026-12-18T19:00:00Z');
const day = '2026-11-12';
function payerBook(t) {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('cash');
  f.row('a1', 'cash', 25000, { day: '2026-11-01', payee: 'Row A' });
  f.row('a2', 'cash', 35000, { day: '2026-11-30', payee: ' row a ' });
  return f;
}

async function checkPayers(f, expected, change = () => {}) {
  const start = f.calls.length, grouped = [];
  const result = await answerSelfcheck(f.env, { question: 5, now: q5Now, query: async (env, body, options) => {
    const answer = await queryMoney(env, body, options);
    grouped.push([body.from, body.through, answer.rows.map(r => [r.currency, r.label, r.figure])]);
    change(answer);
    return answer;
  } });
  const raw = f.calls.slice(start).filter(sql => sql.startsWith('WITH posted AS MATERIALIZED'));
  assert.deepEqual(grouped, [['2026-11-01', '2026-11-30', expected]]);
  assert.ok(raw.length && raw.every(sql => sql.includes('fin_transactions') && !/\btxn\b/.test(sql)));
  assert.deepEqual(result.money.map(r => r.question), [5]);
  // An answer that agrees is looked at once more for own transfers. That look
  // compares no figure, so the count of comparison reads stays as it was.
  const looks = raw.filter(sql => sql.includes('AS out_payee')).length;
  assert.equal(looks, Number(result.money[0].pass));
  return { row: result.money[0], reads: raw.length - looks, result };
}

const winner = ['USD', 'row a', 60000];
const identities = ['Stripe', 'Square', 'PayPal', 'Shopify', 'Etsy', 'eBay', 'DoorDash'];
const cases = [
  ...identities.map(payee => [payee]),
  ...identities.map(name => [name + ' Plumbing', null, true]),
  ['E.T.S.Y., Inc.'], ['EBAY PAYMENTS'], [null, 'ACH CREDIT DoorDash Payments PAYOUT 123'],
  ['Row C', 'Shopify Inc Deposit 123'], ['Row C', 'ORIG CO NAME PAYPAL ORIG ID 12 AB CO ENTRY DESCR PAYOUT'],
  [null, 'Transfer from Etsy'], ['Row C', 'SQUARE INC SQ123456 AB12'], ['Row C', 'Stripe Payout 1'],
  [null, 'EBAY rolling reserve 2'], ['Row C', 'Etsy Transfer 42'], ['Row C', 'Square Refund 123'],
  ['Row C', 'Shopify Dispute 123'], ['Row C', 'PayPal Chargeback 123'],
  ['Row B', null, true], ['Squarely', null, true], [null, 'Square Plumbing', true],
  ['Row B', 'Etsy Payouts Studio', true], ['Row B', 'Square Inc Depositworks', true],
  [null, 'Etsy', true], ['Row B', 'transfer from etsy services', true], ['Row B', 'SQUARE INC SQ12345 AB12', true],
  ['Square', 'Capital Advance', true], ['Stripe', 'loan funding', true],
  ['Row B', 'ACH Credit PayPal Payout loan', true], ['DoorDash', 'loan funding'], ['PayPal', 'ACH Credit payout'],
];
for (const [index, [payee, memo, ordinary]] of cases.entries()) {
  test('Q5 recorded payer and descriptor boundaries ' + (index + 1), async t => {
    const f = payerBook(t);
    f.row('b', 'cash', 90000, { day, payee, memo });
    const { row, reads } = await checkPayers(f, ordinary ? [['USD', (payee || memo).toLowerCase(), 90000]] : [winner]);
    assert.deepEqual([row.pass, row.reason_code, reads], [true, 'CHECK_OK', 1]);
  });
}

test('Q5 separates postings before grouping and retains all tied winners per currency', async t => {
  const f = payerBook(t);
  f.account('other', { currency: 'CAD', entity: 'household', mask: '2222' });
  f.row('c', 'other', 50000, { day, payee: 'Row A', currency: 'CAD' });
  f.row('b', 'cash', 60000, { day, payee: 'Square Plumbing' });
  f.row('payout', 'cash', 90000, { day, payee: 'Row A', memo: 'Etsy payout' });
  for (const date of ['2026-10-31', '2026-12-01']) f.row(date, 'cash', 180000, { day: date, payee: 'Row C' });
  f.row('pending', 'cash', 180000, { day, payee: 'Row C', pending: 1 });
  for (const uid of ['removed', 'wrong-feed', 'superseded']) f.row(uid, 'cash', 180000, { day, payee: 'Row C' });
  f.run("UPDATE fin_transactions SET removed_at='2026-11-19',removal_reason='withdrawn' WHERE txn_uid='removed'");
  f.run("UPDATE fin_transactions SET source_feed='bank-feed:unassigned' WHERE txn_uid='wrong-feed'");
  f.run("UPDATE fin_transactions SET superseded_by_id=(SELECT id FROM fin_transactions WHERE txn_uid='b') WHERE txn_uid='superseded'");
  const { row, reads } = await checkPayers(f, [['CAD', 'row a', 50000], winner, ['USD', 'square plumbing', 60000]]);
  assert.deepEqual([row.pass, reads], [true, 1]);
});

for (const [fault, change, code, difference] of [
  ['key', r => { r.rows[0].label = 'row z'; }, 'RESULT_KEYS_MISMATCH', 'unknown'],
  ['cent', r => { r.rows[0].figure++; }, 'FIGURE_MISMATCH', 'small'],
  ['unit', r => { r.rows[0].figure += 100; }, 'FIGURE_MISMATCH', 'large'],
  ['platform promoted', r => { Object.assign(r.rows[0], { label: 'etsy', figure: 90000 }); }, 'RESULT_KEYS_MISMATCH', 'unknown'],
]) test('Q5 preserves a real review beside a platform: ' + fault, async t => {
  const f = payerBook(t);
  f.row('b', 'cash', 90000, { day, payee: 'Etsy' });
  const { row, reads, result } = await checkPayers(f, [winner], change);
  assert.deepEqual([reads, row.pass, row.reason_code, row.difference], [2, false, code, difference]);
  assert.deepEqual(answerSelfcheckLines(result), ['A money check needs an installer review.']);
});

test('Q5 losing one equal winner still requires review', async t => {
  const f = payerBook(t);
  f.row('b', 'cash', 60000, { day, payee: 'Square Plumbing' });
  const { row, reads, result } = await checkPayers(f, [winner, ['USD', 'square plumbing', 60000]], r => r.rows.pop());
  assert.deepEqual([reads, row.pass, row.reason_code], [2, false, 'RESULT_KEYS_MISMATCH']);
  assert.deepEqual(answerSelfcheckLines(result), ['A money check needs an installer review.']);
});

test('Q5 never certifies absent, truncated or unread evidence', async t => {
  const f = payerBook(t);
  const incomplete = await checkPayers(f, [winner], r => { r.complete = false; });
  const truncated = await checkPayers(f, [winner], r => { r.truncated = true; });
  assert.deepEqual([incomplete.row.pass, incomplete.row.reason_code], [false, 'ENGINE_INCOMPLETE']);
  assert.deepEqual([truncated.row.pass, truncated.row.reason_code], [false, 'ENGINE_TRUNCATED']);
  f.run("UPDATE fin_transactions SET payee='Etsy'");
  const empty = await checkPayers(f, []);
  assert.deepEqual([empty.row.pass, empty.row.reason_code], [false, 'NO_RECORDS']);
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  let attempts = 0;
  f.env.DB.prepare = sql => {
    if (sql.startsWith('WITH posted AS MATERIALIZED')) { attempts++; throw new Error(); }
    return prepare(sql);
  };
  const { money: [row] } = await answerSelfcheck(f.env, { question: 5, now: q5Now });
  assert.deepEqual([attempts, row.pass, row.reason_code], [1, false, 'SELFCHECK_QUERY_FAILED']);
});

test('Q5 keeps unresolved movement beside a platform incomplete and preserves disagreement on a failed reread', async t => {
  const f = payerBook(t);
  f.account('home', { entity: 'household', mask: '4444' });
  f.row('out', 'home', 100000, { day, direction: 'outflow', memo: 'TRANSFER TO ACCOUNT 1111' });
  f.row('in', 'cash', 100000, { day, memo: 'TRANSFER FROM ACCOUNT 4444' });
  f.row('b', 'cash', 90000, { day, payee: 'Etsy' });
  const open = await checkPayers(f, [winner]);
  assert.deepEqual([open.reads, open.row.pass, open.row.reason], [2, false, 'movement_unsettled']);
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  let attempts = 0;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.includes('mirrored AS MATERIALIZED')) { attempts++; throw new Error(); }
    return statement;
  };
  const failed = await checkPayers(f, [winner]);
  assert.deepEqual([attempts, failed.row.pass, failed.row.reason_code], [1, false, 'RESULT_KEYS_MISMATCH']);
});

test('Q5 rejects missing or partial raw readings even if only a platform was dropped', async t => {
  const f = payerBook(t);
  f.row('b', 'cash', 90000, { day, payee: 'Etsy' });
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  const counts = [];
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.startsWith('WITH posted AS MATERIALIZED')) return statement;
    return { bind: (...values) => ({ all: async () => {
      const response = await statement.bind(...values).all();
      counts.push(response.results.length);
      response.results = counts.length === 1 ? [] : response.results.filter(r => r.figure !== 90000);
      return response;
    } }) };
  };
  for (let i = 0; i < 2; i++) {
    const { money: [row] } = await answerSelfcheck(f.env, { question: 5, now: q5Now });
    assert.deepEqual([counts[i], row.pass, row.reason_code], [3, false, 'SELFCHECK_QUERY_FAILED']);
  }
});

test('Q5 owner payer list cites both figures and discloses remaining gaps', async t => {
  t.mock.method(Date, 'now', q5Now);
  const f = payerBook(t);
  f.coverage('cash', '2026-11-01', '2026-11-30');
  f.row('b', 'cash', 90000, { day, payee: 'Square Plumbing' });
  const { row } = await checkPayers(f, [['USD', 'square plumbing', 90000]]);
  assert.equal(row.pass, true);
  const key = crypto.randomUUID(), start = f.calls.length;
  const response = await worker.fetch(new Request('https://fixture.invalid/api/rag/think', {
    method: 'POST', headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: 'Who paid me last month?' }),
  }), { ...f.env, ADMIN_KEY: key, AI: { async run() { throw new Error(); } } }, {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(f.calls.slice(start).some(sql => sql.includes('fin_transactions')));
  assert.equal(body.answer_contract.kind, 'ledger');
  assert.equal(body.ledger.total_minor, 150000);
  assert.deepEqual(body.ledger.groups.map(g => g.citations.map(n => body.citations.find(c => c.n === n)?.amount_minor)),
    [[25000, 35000], [90000]]);
  const group = body.ledger.groups.find(g => g.total_minor === 90000);
  const { answerText, evidenceNoteText } = await import('../src/lib/answer-render.js');
  const rendered = [answerText(body), evidenceNoteText(body)].join('\n');
  assert.ok(rendered.includes('$900.00 [' + group.citations[0] + ']'));
  assert.match(rendered, /Coverage:.*2026-11-01 through 2026-11-30.*Missing or counted twice:.*unknown.*Estimates:.*How to check:/s);
  assert.match(rendered, /sender.*unconfirmed/i);
  assert.doesNotMatch(rendered, /confidence|\b(?:high|medium|low)\b|\d+%|cannot answer|can't answer|unable to answer/i);
});
