import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { queryMoney } from '../src/lib/money-query.js';

const stamp = day => '2026-12-' + String(day).padStart(2,'0') + 'T12:00:00.000Z';
const epoch = day => Date.parse(stamp(day))/1000;
for (const mode of ['separate','shared','ordinary']) test('reversal respects account scope, ' + mode, async t => {
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:'simplefin', BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.' + randomBytes(32).toString('base64url')}});
  t.after(() => f.close());
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  seedOwnedEntity(f,'shop','Shop');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex');
  access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, {requestId:'scope-claim-request-001',now:stamp(1),
    setupToken:btoa('https://bridge.invalid/claim'),fetchImpl:async () => new Response(access.href)});
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const credit = {id:'credit',posted:epoch(3),amount:'10.00',description:'Deposit'};
  // A later posting distinguishes this reversal from a cut-off listing.
  const newer = {id:'later',posted:epoch(5),amount:'1.00',description:'Deposit'};
  const late = {id:'42',posted:epoch(4),amount:'-20.00',description:'Postage'};
  const ordinary = {...late,id:mode==='shared' ? '42' : '51',amount:'-30.00',description:'Printing'};
  const reads = [];
  for (let day=1;day<=9;day++) {
    const pending = day===6 || day===7;
    const fetchImpl = async req => {
      const p = new URL(req.url).searchParams;
      const from = Number(p.get('start-date')), to = Number(p.get('end-date'));
      reads.push([day,from,to]);
      const account = (id,balance,rows) => ({ id,name:'Checking '+id,currency:'USD',balance:balance.toFixed(2),
        'balance-date':epoch(day),transactions:rows.filter(r=>r.posted>=from && r.posted<to) });
      return Response.json({ accounts:[
        account('a',(day < 3 ? 100 : pending ? 90 : 110) + Number(day>=5),day===7 || (mode==='ordinary' && day===6) ? [credit,late,newer] : [credit,newer]),
        account('b',day < 4 ? 100 : 70,[ordinary]),
      ]});
    };
    const result=await runSimpleFinMaintenance(f.env,{now:stamp(day),daily:true,fetchImpl});
    assert.equal(result.items[0]?.ok,true);
    if (day===1) for (const row of f.rows('SELECT account_ref,source_account_id FROM simplefin_account_assignments'))
      await assignSimpleFinAccountEntity(f.env,{request_id:'scope-assignment-request-'+row.source_account_id,
        account_ref:row.account_ref,entity_slug:'shop'},{now:stamp(day)});
    if (day===6 && mode!=='ordinary') assert.equal(f.first("SELECT gap_minor FROM bank_balance_checks WHERE unresolved_gap=1").gap_minor,-2000);
    if (day===7) assert.equal(f.first("SELECT count(*) n FROM fin_transactions WHERE direction='outflow' AND removed_at IS NULL").n,2);
  }
  assert.ok(reads.some(([day,from])=>day===9 && from<=epoch(3)), 'checked older days after reversal');
  const answer = await queryMoney(f.env,{sql:"SELECT SUM(amount_minor) AS total FROM txn WHERE direction='outflow'",
    from:'2026-12-01',through:'2026-12-09'},{now:() => Date.parse(stamp(9))});
  assert.equal(answer.rows[0].total,mode==='ordinary' ? 5000 : 3000);
  if (mode==='ordinary') {
    assert.equal(f.first('SELECT gap_minor FROM bank_balance_checks WHERE unresolved_gap=1').gap_minor,2000);
    return;
  }
  assert.equal(f.first("SELECT amount_minor FROM fin_transactions WHERE removed_at IS NOT NULL").amount_minor,2000);
});
