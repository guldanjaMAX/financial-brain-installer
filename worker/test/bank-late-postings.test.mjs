import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { bankBalanceCheckReason, helpBankTieOutStatus, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';
import { queryMoney } from '../src/lib/money-query.js';

// A payment can reach the feed after the balance that already contains it. No
// single posting proves which day moved the balance, so the comparison never uses
// one to explain a difference away. These run through the real daily pull.
const at = (day, hour = 15) => new Date(Date.UTC(2026, 11, day, hour, 2)).toISOString();
const noon = day => Date.UTC(2026, 11, day, 12) / 1000;

async function bank(t, { name = 'Business Checking', opening = 100, rows = [], asOf } = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId: 'clears-claim-000001', now: at(1),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const requests = [];
  // The fake bank honors the requested days. `older` answers only the extra read.
  const pull = async (day, balance, rows = [], { asOf = at(day), older } = {}) => {
    const report = await runSimpleFinMaintenance(f.env, { now: at(day), daily: true, scheduled: true, fetchImpl: async request => {
      const query = new URL(request.url ?? request).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
      requests.push({ day, from: new Date(start * 1000).toISOString().slice(0, 10), days: (end - start) / 86400 });
      if (older && end < noon(day)) return older();
      return Response.json({ accounts: [{ id: 'synthetic-account', name, currency: 'USD', balance: balance.toFixed(2), 'balance-date': Math.floor(Date.parse(asOf) / 1000),
        transactions: rows.filter(row => noon(row.day) >= start && noon(row.day) < end)
          .map(row => ({ id: row.id, posted: noon(row.day), amount: row.amount.toFixed(2), description: 'SYNTHETIC ' + row.id })) }] });
    } });
    assert.equal(report.items[0].ok, true);
    assert.equal(report.items[0].partial, false);
    return f.first('SELECT * FROM bank_balance_checks');
  };
  await pull(1, opening, rows, { asOf });
  await assignSimpleFinAccountEntity(f.env, { request_id: 'clears-assign-00001', entity_slug: 'owner-business',
    account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: at(1) });
  assert.equal((await pull(2, opening, rows, { asOf })).state, 'opening_required');
  requests.length = 0;
  const lines = async day => (await readBankBalanceChecks(f.env, { now: Date.parse(at(day)) + 60_000 })).checkup_lines;
  return { f, pull, lines, requests, unfinished: () => f.first(`SELECT COUNT(*) AS n FROM simplefin_sync_windows
    WHERE state<>'promoted' OR revision<>staging_revision`).n };
}
test('a debit first listed six days late is saved once and closes its difference that day',async t=>{
  // Until 0.4.80 no read ever went back to older days, so this difference stayed
  // open for good. The usual read still comes first and unchanged. Only while the
  // difference is open and older days exist does one longer request a day follow.
  const s=await bank(t);
  const late={id:'late',day:3,amount:-10};
  for (const day of [3,4,5,6,7,8]) assert.equal((await s.pull(day,90)).gap_minor,-1000);
  const check=await s.pull(9,90,[late]);
  assert.equal(check.state,'match');
  assert.equal(check.gap_minor,0);
  assert.equal(check.unresolved_gap,0);
  assert.deepEqual([3,4,5,6,7,8,9].map(day=>s.requests.filter(r=>r.day===day).map(r=>r.days)),
    [[3],[3],[3,7],[3,8],[3,9],[3,10],[3,11]]);
  const answer=await queryMoney(s.f.env,{sql:"SELECT COUNT(*) AS postings FROM fin_transactions WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-09'",period_end:'2026-12-09'},{now:()=>Date.parse(at(9))+60_000});
  assert.equal(answer.rows?.[0]?.postings ?? 0,1);
  assert.equal(s.unfinished(),0);
  // The next day is an ordinary day again, with one request and one saved row.
  assert.equal((await s.pull(10,90,[late])).state,'match');
  assert.deepEqual(s.requests.filter(r=>r.day===10).map(r=>r.days),[3]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL').n,1);
});

test('a corrected posting date never counts the payment twice or hides an open difference',async t=>{
  const s=await bank(t);
  assert.equal((await s.pull(3,90)).gap_minor,-1000);
  for (const day of [4,5]) assert.equal((await s.pull(day,80,[{id:'moved',day:4,amount:-10}])).gap_minor,-1000);
  for (const day of [6,7]) {
    const check=await s.pull(day,80,[{id:'moved',day:3,amount:-10}]);
    assert.equal(check.state,'gap');
    assert.equal(check.gap_minor,-1000);
    assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL').n,1);
  }
  const answer=await queryMoney(s.f.env,{sql:"SELECT COUNT(*) AS postings, SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-03' AND '2026-12-04' GROUP BY currency",period_end:'2026-12-04'},{now:()=>Date.parse(at(7))+60_000});
  assert.deepEqual(answer.rows.map(r=>[r.postings,r.total_minor]),[[1,1000]]);
});

test('a payment dated before the opening keeps its exact difference visible',async t=>{
  const s=await bank(t);
  const row={id:'overnight',day:1,amount:-10};
  assert.equal((await s.pull(3,90,[row])).gap_minor,-1000);
  assert.equal((await s.pull(4,65,[row])).gap_minor,-3500);
  assert.equal(await bankBalanceCheckReason(s.f.env),'tie_out_gap');
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,1);
});

// The older item was already in the opening balance. A separate missing item of
// the same size moves the bank later. The older one must never explain it.
for (const [kind,amount,end] of [['payment',-10,90],['deposit',10,110],['cent control',-10,89.99]])
  test(`an older ${kind} seen on a matched day never explains a later difference`,async t=>{
    const s=await bank(t), old={id:'old',day:1,amount};
    assert.equal((await s.pull(3,100,[old])).state,'match');
    const check=await s.pull(4,end,[old]);
    assert.equal(check.state,'gap');
    assert.equal(check.gap_minor,Math.round((end-100)*100));
    const now=Date.parse(at(4))+60_000;
    const read=await readBankBalanceChecks(s.f.env,{now,owner:true});
    assert.equal(read.checks[0].state,'gap');
    assert.equal(read.reason,'tie_out_gap');
    assert.equal(await helpBankTieOutStatus(s.f.env,{now}),'gap');
    const answer=await queryMoney(s.f.env,{sql:"SELECT COUNT(*) AS postings, SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-04' GROUP BY currency",period_end:'2026-12-04'},{now:()=>now});
    assert.deepEqual(answer.rows.map(r=>[r.postings,r.total_minor]),[[1,1000]]);
    assert.equal(answer.bank_tie_out?.reason,'tie_out_gap');
  });

for (const [kind,delta] of [['payment',-10],['deposit',10],['dollar control',-11]])
  test(`new deposits on other days never hide a missing ${kind}`,async t=>{
    const s=await bank(t), old={id:'old',day:1,amount:delta<0?-10:10}, deposit={id:'deposit',day:3,amount:5};
    assert.equal((await s.pull(3,105,[old,deposit])).state,'match');
    for (const [day,balance,rows] of [[4,105+delta,[old,deposit]],[5,110+delta,[deposit,{id:'later',day:5,amount:5}]]]) {
      const check=await s.pull(day,balance,rows), now=Date.parse(at(day))+60_000;
      assert.deepEqual([check.state,check.gap_minor],['gap',delta*100]);
      assert.equal(await helpBankTieOutStatus(s.f.env,{now}),'gap');
      const answer=await queryMoney(s.f.env,{sql:"SELECT COUNT(*) AS postings, SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-03' AND '2026-12-04' GROUP BY currency",period_end:'2026-12-04'},{now:()=>now});
      assert.deepEqual(answer.rows.map(r=>[r.postings,r.total_minor]),[[1,500]]);
      assert.equal(answer.bank_tie_out?.reason,'tie_out_gap');
    }
  });

test('a payment already in the opening never clears a gap',async t=>{
  const known={id:'known',day:1,amount:-10};
  const s=await bank(t,{rows:[known]});
  assert.equal((await s.pull(3,90,[known])).gap_minor,-1000);
  assert.equal(await bankBalanceCheckReason(s.f.env),'tie_out_gap');
});
test('two payments dated before the opening never clear a larger gap',async t=>{
  const known={id:'known',day:1,amount:-10};
  const s=await bank(t,{rows:[known]});
  assert.equal((await s.pull(3,60,[known,{...known,id:'other',amount:-15}])).gap_minor,-4000);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,2);
  assert.equal(await bankBalanceCheckReason(s.f.env),'tie_out_gap');
});

test('an open difference never adds bank calls or bypasses the 24-call ceiling',async t=>{
  const s=await bank(t);
  assert.equal((await s.pull(3,90)).gap_minor,-1000);
  const force=()=>s.f.raw('UPDATE simplefin_connections SET next_pull_at=?',at(4));
  await s.pull(4,90);
  force();
  await s.pull(4,90);
  assert.deepEqual(s.requests.filter(r=>r.day===4).map(r=>r.days),[3,3]);
  s.f.raw('UPDATE simplefin_connections SET requests_today=24');
  force();
  const report=await runSimpleFinMaintenance(s.f.env,{now:at(4),daily:true,fetchImpl:async()=>{
    assert.fail('the daily limit was bypassed');
  }});
  assert.equal(report.items[0].code,'simplefin_daily_request_limit');
  assert.equal(s.f.first('SELECT requests_today FROM simplefin_connections').requests_today,24);
});

test('the daily response keeps an earlier purchase when the current listing reuses its ID',async t=>{
  const first={id:'repeat',day:2,amount:-10};
  const s=await bank(t,{rows:[first]});
  s.f.raw("UPDATE fin_transactions SET category='supplies', category_basis_state='confirmed'");
  const prior=s.f.first('SELECT id,txn_uid FROM fin_transactions');
  assert.equal((await s.pull(3,90,[first])).gap_minor,-1000);
  const both=[first,{...first,day:6}];
  for(const day of [6,7]){
    assert.equal((await s.pull(day,90,both)).state,'match');
    const rows=s.f.rows('SELECT id,txn_uid,category,posted_on,raw_amount_minor FROM fin_transactions ORDER BY posted_on');
    assert.deepEqual(rows.map(r=>[r.posted_on,r.raw_amount_minor]),[['2026-12-02',-1000],['2026-12-06',-1000]]);
    assert.deepEqual([rows[0].id,rows[0].txn_uid,rows[0].category],[prior.id,prior.txn_uid,'supplies']);
    assert.notEqual(rows[0].txn_uid,rows[1].txn_uid);
  }
  // Days four and five had no pull. After the usual request of day six,
  // one more covers the payments made after day three's morning check.
  assert.deepEqual(s.requests, [
    { day: 3, from: '2026-12-01', days: 3 },
    { day: 6, from: '2026-12-04', days: 3 },
    { day: 6, from: '2026-12-03', days: 1 },
    { day: 7, from: '2026-12-05', days: 3 },
  ]);
  assert.equal(s.unfinished(),0);
});
