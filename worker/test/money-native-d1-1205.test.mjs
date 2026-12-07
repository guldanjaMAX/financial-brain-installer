import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { seedMoneyScaleFixture } from './helpers/money-scale-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const STAMP = '2026-12-05T19:00:00Z';
const bindings = environment => ({ STORAGE: 'd1', BRAIN_TIMEZONE: 'America/Los_Angeles', BANK_FEED_PROVIDER: 'plaid', BANK_FEED_ENV: environment });

for (const environment of ['production', 'sandbox']) test(`native D1 money queries preserve the scale witness in ${environment}`, async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(STAMP));
  seedMoneyScaleFixture(f, 2200, environment, STAMP);
  f.run("UPDATE fin_transactions SET posted_on='2026-11-20' WHERE posted_on='2026-11-28'");
  // Retain the full scale history and add synthetic accounts' incident-shaped
  // amounts. These labels and records do not identify any owner's accounts.
  for (let i = 0; i < 30; i++) f.row(`witness-${i}`, i < 23 ? 'deposit-a' : 'deposit-b',
    '2026-12-02', i < 22 ? 18000 : i === 22 ? 18554 : i === 23 ? 477740 : i < 29 ? 12000 : 15379,
    i === 23 ? 'inflow' : 'outflow', { description: 'Synthetic ordinary merchant purchase' });
  const witness = [
    { account: '1001', direction: 'outflow', n: 23, cents: 414554 },
    { account: '1002', direction: 'inflow', n: 1, cents: 477740 },
    { account: '1002', direction: 'outflow', n: 6, cents: 75379 },
  ];
  const cases = [
    ['COUNT', "SELECT COUNT(*) n FROM txn WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-04'", [{ n: 30 }]],
    ['GROUPED', "SELECT account,direction,COUNT(*) n,SUM(amount_minor) cents FROM txn WHERE posted_on BETWEEN '2026-11-27' AND '2026-12-04' GROUP BY account,direction", witness],
  ];
  const reference = {};
  for (const [label, sql, expected] of cases) {
    const result = await queryMoney(f.env, { sql });
    assert.deepEqual(result.rows.map(row => ({ ...row })), expected);
    reference[label] = result.confidence;
  }
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { handleMoneyQuery } from './worker/src/lib/money-query.js';
    import { assignedMoneyFeedSyncSql } from './worker/src/lib/money-feed-assignment.js';
    export default { async test(_, env) {
      Date.now=()=>Date.parse('${STAMP}');
      await seedDatabase(env);
      assert.equal((await env.DB.prepare('SELECT count(*) n FROM fin_transactions').first()).n,2230);
      const witness=${JSON.stringify(witness)};
      const raw=await env.DB.prepare(\`SELECT a.mask account,t.direction,COUNT(*) n,SUM(t.amount_minor) cents
        FROM fin_transactions t JOIN fin_accounts a ON a.tenant_id=t.tenant_id AND a.account_slug=t.account_slug
        WHERE t.posted_on BETWEEN '2026-11-27' AND '2026-12-04' AND t.pending=0 AND t.removed_at IS NULL
          AND t.superseded_by_id IS NULL GROUP BY a.mask,t.direction ORDER BY a.mask,t.direction\`).all();
      assert.deepEqual(raw.results,witness,'direct D1 read establishes the independent witness');
      const prepare=env.DB.prepare.bind(env.DB),batch=env.DB.batch.bind(env.DB);
      let reads=0,batches=0,largest=0;
      env.DB.prepare=sql=>{
        reads++;const bytes=new TextEncoder().encode(sql).length;largest=Math.max(largest,bytes);
        assert.ok(bytes<100000,'every product SQL statement remains below 100,000 bytes');
        const statement=prepare(sql),all=statement.all.bind(statement);
        statement.all=async()=>{try{return await all();}catch(error){console.log('D1 read #'+reads+': '+error.message);throw error;}};
        return statement;
      };
      // Delegating spies retain native statements, replies, throws and binds.
      env.DB.batch=async statements=>{
        batches++;assert.equal(statements.length,2);
        try {return await batch(statements);} catch (error) {
          console.log('native confidence batch: '+error.message);
          throw error;
        }
      };
      const errors=[];
      const reference=${JSON.stringify(reference)};
      for(const [label,sql,expected] of ${JSON.stringify(cases)}) {
        const response=await handleMoneyQuery(env,new Request('https://brain.invalid/api/admin/brain/money-query',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sql})
        }));
        const result=await response.json();
        console.log(label+': '+JSON.stringify({status:response.status,code:result.code,reason:result.reason,rows:result.rows}));
        try {
          assert.equal(response.status,200);assert.deepEqual(result.rows,expected);
          assert.deepEqual(result.confidence,reference[label],'native D1 must retain all confidence evidence');
        }catch(error){
          if (error.message === 'native D1 must retain all confidence evidence') {
            console.log(label+' confidence difference '+JSON.stringify(Object.keys(reference[label]).filter(key =>
              JSON.stringify(reference[label][key]) !== JSON.stringify(result.confidence?.[key])).map(key => [key, reference[label][key], result.confidence?.[key]])));
          }
          errors.push(label+': '+error.message);
        }
      }
      console.log('product SQL reads='+reads+'; native evidence batches='+batches+'; largest SQL='+largest+' bytes');
      assert.deepEqual(errors,[]);
      assert.equal(batches,2,'both native confidence batch decisions reached');

      // Exercise the actual timestamp selector on D1. Its former 65-byte GLOB
      // exceeds D1's 50-byte pattern limit even though node:sqlite accepts it.
      await assert.rejects(()=>prepare("SELECT 'x' GLOB '"+'x'.repeat(51)+"'").all(),/pattern too complex/);
      const selector='SELECT '+assignedMoneyFeedSyncSql('${environment}',Date.now())+" stamp FROM fin_accounts a WHERE account_slug='deposit-a'";
      let checked=0;
      for(const [stamp,expected] of [
        ['${STAMP}','${STAMP}'],['2026-12-05T18:00:00.123Z','2026-12-05T18:00:00.123Z'],
        ['2026-12-05T11:00:00-07:00','2026-12-05T11:00:00-07:00'],['2026-12-05T18:00Z','2026-12-05T18:00Z'],
        [null,null],['',null],['2026-12-05',null],['2026-12-05T18:00:00',null],
        ['2026-12-05T24:00:00Z',null],['2026-12-05T18:60:00Z',null],['2026-11-31T18:00:00Z',null],
        ['2026-12-06T18:00:00Z',null],['2026-12-05t18:00:00Z',null],['2026-12-05T18:00:00Zjunk',null],
      ]) {
        await prepare("UPDATE bank_feed_items SET last_synced_at=? WHERE item_ref='deposit-a'").bind(stamp).run();
        assert.equal((await prepare(selector).first()).stamp,expected);checked++;
      }
      assert.equal(checked,14,'valid and rejected timestamp decisions reached');
      console.log('timestamp decisions='+checked);
    } };
  `, bindings(environment));
  t.diagnostic(run.output);
  assert.equal(run.status, 0, `native D1 probe failed (${run.error || run.signal || 'assertion'}):\n${run.output}`);
});

test('native D1 headline replay retains atomic confidence evidence', t => {
  const f = overviewFixture(t);
  f.account('deposit'); f.coverage('deposit', '2026-10-01', '2026-10-31');
  f.row('purchase', 'deposit', '2026-10-15', 1000, 'outflow');
  f.run("UPDATE fin_transactions SET payee='Synthetic vendor',category='SOFTWARE',category_basis_state='confirmed'");
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { queryMoney } from './worker/src/lib/money-query.js';
    export default { async test(_, env) {
      Date.now=()=>Date.parse('${STAMP}');await seedDatabase(env);
      const prepare=env.DB.prepare.bind(env.DB),batch=env.DB.batch.bind(env.DB);let batches=0;
      env.DB.prepare=sql=>{assert.ok(new TextEncoder().encode(sql).length<100000);return prepare(sql);};
      env.DB.batch=statements=>{batches++;assert.equal(statements.length,2);return batch(statements);};
      const period={period_from:'2026-10-01',period_to:'2026-10-31'};
      const where="posted_on BETWEEN '2026-10-01' AND '2026-10-31' AND expense_minor>0";
      const headline=await queryMoney(env,{...period,sql:'SELECT payee AS vendor,currency,SUM(expense_minor) AS cents,COUNT(*) AS n FROM txn WHERE '+where+' GROUP BY payee,currency'});
      assert.ok(headline.certificate?.id);assert.ok(headline.confidence.percent>=90);
      const detail=await queryMoney(env,{...period,supports:headline.certificate,
        sql:'SELECT txn_uid,posted_on,account_slug,currency,payee,amount_minor,expense_minor FROM txn WHERE '+where+' ORDER BY posted_on'});
      assert.equal(detail.rows[0].amount_minor,1000);assert.equal(detail.support.consistent_with_certificate,true);
      assert.equal(detail.answer_confidence.percent,headline.confidence.percent);
      assert.ok(batches>=3,'headline, detail and support replay reached native D1 batches');
      console.log('headline support native evidence batches='+batches);
    } };
  `, bindings('production'));
  t.diagnostic(run.output);
  assert.equal(run.status, 0, `native D1 replay failed:\n${run.output}`);
});
