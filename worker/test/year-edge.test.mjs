import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

for (const gap of [1,3,4]) test('linked file and feed at New Year, days apart ' + gap, async t=>{
  const f=fixture(t);
  f.account('file',{mode:'manual'});
  f.account('bank');
  f.link('file','bank');
  f.row('paper','file',4200,{day:'2025-12-31',direction:'outflow',payee:'Shop'});
  const liveDay = '2026-01-0'+gap;
  f.row('posted','bank',4200,{day:liveDay,direction:'outflow',payee:'Shop'});
  f.run("UPDATE fin_transactions SET provenance='feed',source_feed='synthetic-feed' WHERE txn_uid='posted'");
  const query = body => queryMoney(f.env,body,{now:()=>Date.parse('2026-12-22T12:00:00Z')});
  const ledger=await query({sql:'SELECT count(*) AS n FROM txn',from:'2025-12-01',through:'2026-01-31'});
  assert.equal(ledger.rows[0].n, gap<=3 ? 1 : 2);
  const read = async year => (await query({preset:'year_coverage',year})).rows;
  const dec=await read(2025), jan=await read(2026);
  const count = (rows,month) => rows.reduce((sum,r)=>sum+r.months[month].row_count,0);
  assert.equal(count(jan,0),1);
  assert.equal(count(dec,11)+count(jan,0),ledger.rows[0].n);
  assert.equal(count(dec,0)+count(jan,11),0);
  assert.deepEqual(dec.map(r=>r.last_row).filter(Boolean),gap<=3?[]:['2025-12-31']);
  assert.deepEqual(jan.map(r=>r.first_row).filter(Boolean),[liveDay]);
});
