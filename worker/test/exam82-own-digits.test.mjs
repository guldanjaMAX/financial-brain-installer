import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';

async function totals(t, { extra=false, payee=null, memo='Mobile move to 7002' }={}) {
  const f = fixture(t);
  for (const [slug,kind,label] of [['one','checking','Daily Checking (7001)'],['two','savings','Joint Savings (7002)'],
    ...(extra ? [['other','checking','Other Checking (7002)']] : [])]) {
    f.account(slug,{kind,mask:null});
    f.run("UPDATE fin_accounts SET label=?,provenance='feed',source_feed='synthetic' WHERE account_slug=?",label,slug);
    f.coverage(slug,'2026-01-01','2026-12-31');
  }
  f.row('pay','one',50000,{direction:'outflow',memo,payee});
  f.row('receipt','two',50000,{direction:'inflow',memo:'Online move from 7001'});
  f.run("UPDATE fin_transactions SET provenance='feed',source_provider='simplefin',source_feed='synthetic'");
  const [result] = await f.query('SELECT sum(income_minor) AS income,sum(expense_minor) AS spending FROM txn');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fin_accounts WHERE mask IS NOT NULL').get().n,0);
  return result;
}

test('reciprocal checking and savings digits in SimpleFIN labels move money without new income or spending', async t => {
  assert.deepEqual(await totals(t), {income:0, spending:0});
});
test('ambiguous, unrelated and longer numbers cannot hide a payment', async t => {
  for (const options of [{extra:true},{memo:'Customer invoice 7002'},{memo:'Mobile move to 17002'},
    {payee:'Client unit'},{memo:'Mobile move from 7002 to 7001'},{memo:'Mobile move to 7002 CHARGE'}])
    assert.deepEqual(await totals(t,options), {income:50000, spending:50000});
});
