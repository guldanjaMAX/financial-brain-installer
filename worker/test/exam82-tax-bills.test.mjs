import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

test('property, payroll and state tax bills are listed without guessing the type or counting prep and savings', async t => {
  const f = fixture(t);
  f.account('shop');
  f.coverage('shop','2026-01-01','2026-12-31');
  for (const [uid,memo,amount] of [
    ['county','Ridge County Treasurer property tax',93170], ['payroll','Cedar Payroll Taxes',72050],
    ['state','AZ Department of Revenue',31800], ['prep','Cedar Tax Preparation',15200],
    ['save','Transfer to tax savings',65000], ['services','Sage Tax Services',26000],
    ['refund','State tax refund',-1500]
  ]) f.row(uid,'shop',Math.abs(amount),{direction:amount<0?'inflow':'outflow', memo});
  const result = await queryMoney(f.env,{preset:'tax_payments',year:2026},{now:()=>Date.parse('2026-12-22T18:00:00Z')});
  assert.deepEqual(result.rows.map(r=>[r.txn_uid,r.amount_minor,r.type_status]),[
    ['county',93170,'type_unproved'],['payroll',72050,'type_unproved'],['state',31800,'type_unproved']
  ]);
  assert.equal(result.rows.reduce((total,r)=>total+r.amount_minor,0),197020);
});
