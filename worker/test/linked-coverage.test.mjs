import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

for (const mode of ['manual','touching','overlap','reversed','gap','unconfirmed','future']) {
  test('confirmed months of linked checking account, '+mode,async t=>{
    const f=fixture(t);
    const paper=mode==='reversed'?'a-file':'z-file', feed='checking';
    f.account(paper,{mode:'manual'});
    f.account(feed);
    f.row('paper',paper,2000,{day:'2026-01-02'});
    f.row('live',feed,5000,{day:'2026-09-29'});
    const start='2026-01-01', end='2026-12-20';
    f.coverage(paper,start,mode==='overlap'?'2026-08-31':'2026-06-30');
    if (mode==='unconfirmed') f.run("UPDATE fin_account_coverage SET basis_note='Read from a bank export covering 2026'");
    if (mode==='future') f.coverage(feed,'2027-01-01','2027-03-01');
    else if (mode!=='manual') f.coverage(feed,mode==='gap'?'2026-08-01':'2026-07-01',end);
    const read=async ()=>(await queryMoney(f.env,{preset:'year_coverage',year:2026},
      {now:()=>Date.parse('2026-12-22T12:00:00Z')})).rows;
    const before=await read();
    assert.equal(before.length,2);
    assert.equal(before.find(r=>r.account_slug===paper).coverage_verified,mode!=='unconfirmed');
    f.link(paper,feed);
    const rows=await read();
    assert.equal(rows.reduce((sum,r)=>sum+r.months[0].row_count+r.months[8].row_count,0),2);
    t.diagnostic('Verified ranges before and after linking = '+[before,rows].map(list=>
      list.filter(r=>r.coverage_verified).map(r=>r.covered_from+' to '+r.covered_to).join(', ')||'none').join(' / '));
    const account=rows.find(r=>r.account_slug===feed);
    assert.equal(rows.length,1);
    assert.equal(account.coverage_verified,true);
    assert.equal(account.covered_from,mode==='gap'?'2026-08-01':mode==='unconfirmed'?'2026-07-01':start);
    assert.equal(account.covered_to,mode==='manual'||mode==='future'?'2026-06-30':end);
    if (mode==='gap') assert.deepEqual(account.verified_ranges,[
      {covered_from:start,covered_to:'2026-06-30'},{covered_from:'2026-08-01',covered_to:end}]);
  });
}
