import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { compareFixtureBankBalances } from './helpers/bank-balance-comparison-fixture.mjs';

const { queryMoney } = await import(process.env.MONEY_QUERY_TEST_MODULE || '../src/lib/money-query.js');
const NOW = Date.parse('2026-12-08T23:00:00Z');
const BODY = { from:'2026-10-13', through:'2026-11-11', sql:
  "SELECT currency,SUM(income_minor) AS received_minor,SUM(expense_minor) AS spending_minor FROM txn WHERE account_slug='checking' AND posted_on BETWEEN '2026-10-13' AND '2026-11-11' GROUP BY currency" };

async function fixture(t) {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => NOW);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('checking', 'live'); f.connection('checking');
  f.coverage('checking', '2026-10-01', '2026-12-08');
  f.run('UPDATE bank_feed_items SET last_synced_at=?', new Date(NOW).toISOString());
  f.row('receipt', 'checking', '2026-10-14', 100000, 'inflow', { description:'Payroll income' });
  for (let i=0;i<81;i++) f.row(`expense-${i}`, 'checking', `2026-10-${String(14+i%17).padStart(2,'0')}`,
    100+i, 'outflow', { description:'Groceries' });
  await compareFixtureBankBalances(f.db, f.env, NOW, [{itemRef:'checking'}]);
  // Use D1's real two-statement batch shape, not the non-native UNION fallback.
  f.env.DB.batch = async statements => {
    f.db.exec('BEGIN');
    try { const results=[]; for (const statement of statements) results.push(await statement.all());
      f.db.exec('COMMIT'); return results;
    } catch (error) { f.db.exec('ROLLBACK'); throw error; }
  };
  return f;
}

test('readable bank evidence survives a later confidence deadline without changing the 82-row amount', async t => {
  const f = await fixture(t);
  const control = await queryMoney(f.env, BODY, {now:()=>NOW});
  assert.deepEqual(control.rows.map(r=>({...r})), [{currency:'USD',received_minor:100000,spending_minor:11340}]);
  assert.match(control.bank_tie_out.coverage_text, /The totals add up\. The difference is USD 0\.00 as of 2026-12-08.*statement yet/);
  assert.doesNotMatch(control.confidence.reasons.join(' '), /confidence evidence could not|freshness could not/);
  t.mock.timers.enable({apis:['setTimeout']});
  let entered, stalls=0, databaseReads=0;
  const reached = new Promise(resolve=>{entered=resolve;});
  const prepare = f.env.DB.prepare;
  f.env.DB.prepare = sql => {
    databaseReads++;
    if (sql.includes("'confidence_accounts'")) return { all:async()=>{
      stalls++; entered(); return new Promise(()=>{});
    } };
    return prepare(sql);
  };
  const pending = queryMoney(f.env, BODY, {now:()=>NOW,timeoutMs:10000,
    cooldown:{get:async()=>0,set:async()=>{}}});
  await reached;
  const readsAtDeadline=databaseReads;
  t.mock.timers.tick(10001);
  const result=await pending;
  assert.equal(stalls,1,'the actual atomic confidence read reached the stall');
  assert.equal(databaseReads,readsAtDeadline,'an expired request starts no later database reads');
  assert.deepEqual(result.rows,control.rows,'the real aggregate still contains one inflow and 81 outflows');
  assert.equal(result.confidence.percent,0,'missing confidence proof cannot become High');
  assert.match(result.confidence.reasons.join(' '),/confidence evidence could not be completed/);
  t.diagnostic(JSON.stringify({stalls,bankUnavailable:Boolean(result.bank_tie_out.unavailable),
    freshnessUnavailable:result.confidence.reasons.some(r=>/freshness could not be verified/.test(r))}));
  assert.equal(result.bank_tie_out.unavailable,undefined,'a later optional confidence timeout must retain the completed bank comparison');
  assert.deepEqual(result.bank_tie_out,control.bank_tie_out);
  assert.doesNotMatch(result.confidence.reasons.join(' '),/Bank connection freshness could not be verified/);
});

test('a real failed bank read remains missing evidence with the successful amount retained', async t => {
  const f=await fixture(t), prepare=f.env.DB.prepare;
  let bankFailures=0;
  f.env.DB.prepare=sql=>{
    if(sql.includes('b.ledger_fingerprint,b.unresolved_gap,b.state')) return {bind:()=>({all:async()=>{
      bankFailures++; throw Error('synthetic private bank failure');
    }})};
    return prepare(sql);
  };
  const result=await queryMoney(f.env,BODY,{now:()=>NOW});
  assert.equal(bankFailures,1,'the bank comparison failure decision was reached');
  assert.equal(result.rows[0].spending_minor,11340);
  assert.equal(result.bank_tie_out.unavailable,true);
  assert.match(result.bank_tie_out.coverage_text,/could not be read/);
  assert.ok(result.confidence.percent<90);
  assert.doesNotMatch(JSON.stringify(result),/synthetic private bank failure/);
});


test('a stalled owner correction lookup keeps the amount and obeys the same deadline', async t => {
  const f = await fixture(t), prepare = f.env.DB.prepare;
  t.mock.timers.enable({apis:['setTimeout']});
  let entered, stalls = 0, reads = 0;
  const reached = new Promise(resolve => { entered = resolve; });
  f.env.DB.prepare = sql => {
    reads++;
    if (sql.includes("owner_correction.version")) return { all: async () => {
      stalls++; entered(); return new Promise(() => {});
    }};
    return prepare(sql);
  };
  const pending = queryMoney(f.env, BODY, {now:()=>NOW, timeoutMs:10000,
    cooldown:{get:async()=>0,set:async()=>{}}});
  await reached;
  const before = reads;
  t.mock.timers.tick(10001);
  const result = await pending;
  assert.equal(stalls, 1, 'the correction lookup reached the stalled database operation');
  assert.equal(reads, before, 'no new database read starts after the deadline');
  assert.equal(result.rows[0].received_minor, 100000);
  assert.equal(result.rows[0].spending_minor, 11340);
  assert.match(result.owner_correction_notice, /could not be checked/);
  assert.ok(result.confidence.percent < 90);
});
