import assert from 'node:assert/strict';
import test from 'node:test';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { moneyConfidenceSnapshotSql } from '../src/lib/money-confidence.js';

function fixture(t, mode) {
  const f = overviewFixture(t);
  if (mode === 'sandbox') Object.assign(f.env, { BANK_FEED_PROVIDER:'plaid', BANK_FEED_ENV:'sandbox' });
  t.mock.method(Date, 'now', () => Date.parse('2026-01-01T02:00:00Z'));
  f.account('cash', 'live');
  f.connection('cash', 'plaid', 'connected', mode);
  f.coverage('cash','2025-12-01','2025-12-31');
  f.row('credit','cash','2025-12-15',12347,'inflow',{description:'Client payment for services'});
  f.row('hold','cash','2025-12-15',8901,'inflow',{pending:true});
  f.row('debit','cash','2025-12-15',305,'outflow',{description:'Office supplies'});
  return f;
}
const args = { preset:'summary', measure:'received', period:'this_month' };
const derived = f => f.calls.filter(s=>s.startsWith('WITH mq_input_rows')).length;
for (const mode of ['production','sandbox']) {
  test(mode+' keeps two guarded observations but derives unchanged rows once', async t => {
    const f = fixture(t, mode);
    const a = await queryMoney(f.env,args);
    assert.equal(a.rows?.[0]?.cents,12347);
    assert.equal(a.example.cents,12347);
    assert.equal(f.calls.filter(s=>s.includes('AS mq_snapshot')).length,2);
    assert.equal(derived(f),1);
    assert.ok(f.calls.every(s=>Buffer.byteLength(s)<=100000));
    f.run("UPDATE fin_transactions SET amount_minor=12448 WHERE txn_uid='credit'");
    const b = await queryMoney(f.env,args);
    assert.equal(b.rows[0].cents,12448);
    assert.equal(derived(f),2,'no reuse across calls');
  });
}
test('changing one cent before the independent batch forces fresh evidence', async t => {
  const f = fixture(t,'sandbox'), batch = f.env.DB.batch;
  f.env.DB.batch = async statements => {
    f.run("UPDATE fin_transactions SET amount_minor=12348 WHERE txn_uid='credit'");
    return batch(statements);
  };
  const a = await queryMoney(f.env,args);
  assert.equal(derived(f),2);
  assert.equal(a.rows[0].cents,12347);
  assert.equal(a.confidence.percent,0);
  assert.match(a.confidence.reasons.join(' '),/snapshot changed/);
});

test('an adapter without batch still identifies a changed amount', async t => {
  const f = fixture(t,'production');
  const a = await queryMoney(f.env,args,{execute:async(sql,{binds})=>{
    const results = f.db.prepare(sql).all(...binds);
    if (sql.includes('AS mq_example')) f.run("UPDATE fin_transactions SET amount_minor=777 WHERE txn_uid='credit'");
    return {results};
  }});
  assert.equal(a.rows[0].cents,12347);
  assert.equal(a.confidence.percent,0);
  assert.match(a.confidence.reasons.join(' '),/snapshot changed/);
});

test('a linked correction and an unmatched removal keep separate evidence', t=>{
  const f = fixture(t,'production');
  f.run(`INSERT INTO plaid_item_replacements (tenant_id,operation_ref,old_item_ref,state,snapshot_json,plan_hash,
    diagnosis_json,approved_at,expires_at,updated_at) VALUES ('primary','test','cash','history_review','{}','x','{}','a','b','c')`);
  f.run(`INSERT INTO plaid_replacement_aliases SELECT 'primary','test','old','cash',id,'a'
    FROM fin_transactions WHERE txn_uid='credit'`);
  for (const [index,id,payload] of [[0,'old',{operation:'modified',amount:9876,direction:'inflow',currency:'USD',date:'2025-12-16'}],
    [1,'missing',{operation:'removed'}],[2,'new',{operation:'added',amount:101,direction:'outflow',currency:'USD',date:'2025-12-21'}]]) {
    f.run("INSERT INTO plaid_replacement_events VALUES ('primary','test',1,?,?,NULL,?,'x')",index,id,JSON.stringify(payload));
  }
  for (const occurrence of [false,true]) {
    const rows=f.db.prepare(moneyConfidenceSnapshotSql(true,occurrence,'production',Date.now())).all();
    const effects=JSON.parse(rows.find(r=>r.snapshot_kind==='confidence_accounts').value).replacement_review_values;
    assert.deepEqual(effects.map(r=>[r.phase,r.amount]).sort(),[['incoming',101],['incoming',9876],['saved',12347],['unknown',null]]);
  }
});
