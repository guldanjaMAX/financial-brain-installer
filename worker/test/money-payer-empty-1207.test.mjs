import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/clean-money-fixture.mjs';
import {queryMoney} from '../src/lib/money-query.js';
import worker from '../src/index.js';

const now=()=>Date.parse('2026-12-07T19:00:00Z');
for(const payee of ['', '   ', null])test(`missing structured payer retains description attribution (${JSON.stringify(payee)})`,async t=>{
  t.mock.method(Date,'now',now);
  const f=fixture(t);
  f.env.BRAIN_TIMEZONE='America/Phoenix';
  f.account('cash',{mode:'manual'});
  f.coverage('cash','2026-09-01','2026-12-07');
  f.row('prior','cash',120000,{day:'2026-10-03',payee:'Synthetic payer',memo:'Synthetic payer'});
  f.row('current','cash',120000,{day:'2026-11-02',payee,memo:'Synthetic payer'});
  const result=await queryMoney(f.env,{from:'2026-11-01',through:'2026-11-30',sql:
    "SELECT currency,payer_group,SUM(income_minor) AS figure FROM txn WHERE posted_on BETWEEN '2026-11-01' AND '2026-11-30' GROUP BY currency,payer_group"},{now});
  assert.ok(f.calls.some(sql=>sql.includes('mq_txn_all')),'real clean transaction projection was read');
  assert.equal(result.rows.length,1,'posted receipt reached payer attribution');
  assert.deepEqual(result.rows.map(r=>({...r})),[{currency:'USD',payer_group:'synthetic payer',figure:120000}]);
  const admin=crypto.randomUUID();
  for(const question of [5,8]){
    const response=await worker.fetch(new Request('https://synthetic.invalid/api/admin/brain/answer-selfcheck',{
      method:'POST',headers:{'X-Admin-Key':admin,'Content-Type':'application/json'},body:JSON.stringify({question}),
    }),{...f.env,ADMIN_KEY:admin},{});
    assert.equal(response.status,200);
    const receipt=await response.json();
    assert.equal(receipt.money.length,1);
    assert.equal(receipt.money[0].question,question,'selected comparison decision reached');
    assert.equal(receipt.money[0].pass,true,'largest payer and repeating deposit agree with independent raw oracle');
    assert.equal(receipt.money[0].difference,'none');
  }
  f.row('returned','cash',120000,{day:'2026-11-05',direction:'outflow',memo:'Returned deposit'});
  const signed=await queryMoney(f.env,{from:'2026-11-01',through:'2026-11-30',sql:
    "SELECT payer_group,SUM(income_minor) AS figure FROM txn WHERE income_minor<>0 GROUP BY payer_group"},{now});
  assert.equal(signed.rows.reduce((n,r)=>n+r.figure,0),0,'the actual signed return was included');
  assert.deepEqual(signed.rows.map(r=>({...r})),[{payer_group:'synthetic payer',figure:0}],
    'a return retains the same payer as its proved original receipt');
});

for(const payee of ['', '   '])test(`absent description retains unnamed signed group (${JSON.stringify(payee)})`,async t=>{
  const f=fixture(t);f.account('cash',{mode:'manual'});
  f.row('receipt','cash',120000,{day:'2026-11-02',payee});
  f.row('returned','cash',120000,{day:'2026-11-05',direction:'outflow',memo:'Returned deposit'});
  const result=await queryMoney(f.env,{from:'2026-11-01',through:'2026-11-30',sql:
    'SELECT payer_group,SUM(income_minor) AS figure FROM txn WHERE income_minor<>0 GROUP BY payer_group'},{now});
  assert.equal(result.rows.reduce((n,r)=>n+r.figure,0),0,'signed receipt and return both reached the actual query');
  assert.deepEqual(result.rows.map(r=>({...r})),[{payer_group:'',figure:0}],
    'a fallback with no description must preserve the unnamed group rather than split its signed contributions');
});

test('distinct description payers retain separate figures when structured payer text is empty', async t=>{
  t.mock.method(Date,'now',now);
  const f=fixture(t);f.account('cash',{mode:'manual'});
  f.coverage('cash','2026-09-01','2026-12-07');
  f.row('one','cash',120000,{day:'2026-11-02',payee:'',memo:'Synthetic payer one'});
  f.row('two','cash',80000,{day:'2026-11-03',payee:'',memo:'Synthetic payer two'});
  const result=await queryMoney(f.env,{from:'2026-11-01',through:'2026-11-30',sql:
    "SELECT currency,payer_group,SUM(income_minor) AS figure FROM txn WHERE posted_on BETWEEN '2026-11-01' AND '2026-11-30' GROUP BY currency,payer_group ORDER BY figure DESC,payer_group"},{now});
  assert.ok(f.calls.some(sql=>sql.includes('mq_txn_all')),'actual payer aggregation reached');
  assert.equal(result.rows.reduce((sum,row)=>sum+row.figure,0),200000,'overall receipt arithmetic is preserved');
  assert.ok(result.confidence.percent<90,'unresolved payer attribution cannot establish High');
  assert.deepEqual(result.rows.map(row=>({...row})),[
    {currency:'USD',payer_group:'synthetic payer one',figure:120000},
    {currency:'USD',payer_group:'synthetic payer two',figure:80000},
  ]);
});
