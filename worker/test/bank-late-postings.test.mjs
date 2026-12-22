import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { bankBalanceCheckReason, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';

// One owner's bank difference stayed open although every daily sync succeeded.
// These are the ways that can happen, through the real daily pull.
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
import {queryMoney} from '../src/lib/money-query.js';
test('a debit first listed six days late reaches the real money query once',async t=>{
  const s=await bank(t);
  const late={id:'late',day:3,amount:-10};
  for (const day of [3,4,5,6,7,8]) assert.equal((await s.pull(day,90)).gap_minor,-1000);
  const check=await s.pull(9,90,[late]);
  assert.ok(s.requests.some(r=>r.day===9));
  assert.equal(check.state,'match');
  assert.equal((await s.pull(10,90,[late])).state,'match');
  assert.deepEqual(s.requests.map(r=>r.days),[3,45,45,45,45,45,45,3]);
  assert.ok(s.requests.every(r=>r.days<=45));
  assert.equal(s.requests.filter(r=>r.day===10 && r.days>3).length,0);
  const answer=await queryMoney(s.f.env,{sql:"SELECT COUNT(*) AS postings, SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-09' GROUP BY currency",period_end:'2026-12-09'},{now:()=>Date.parse(at(10))});
  assert.equal(answer.rows.length,1);
  assert.equal(answer.rows[0].postings,1);
  assert.equal(answer.rows[0].total_minor,1000);
  assert.equal(s.unfinished(),0);
});

for (const legacy of [true,false]) test('only a new overnight listing can explain its exact difference, legacy='+legacy,async t=>{
  const s=await bank(t);
  if (legacy) s.f.raw("UPDATE bank_balance_checks SET anchor_json=json_remove(anchor_json,'$.listed')");
  const row={id:'overnight',day:1,amount:-10};
  const check=await s.pull(3,90,[row]);
  assert.ok(s.requests.some(r=>r.day===3));
  assert.equal(check.state,'match');
  assert.equal((await s.pull(4,65,[row])).gap_minor,-2500);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,1);
});
test('payments already in the opening or explaining only part never clear a gap',async t=>{
  const known={id:'known',day:1,amount:-10};
  const s=await bank(t,{rows:[known]});
  assert.equal((await s.pull(3,90,[known])).gap_minor,-1000);
  assert.equal((await s.pull(4,60,[known,{...known,id:'other',amount:-15}])).gap_minor,-4000);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,2);
  assert.equal(await bankBalanceCheckReason(s.f.env),'tie_out_gap');
});

test('the first daily reservation widens once and never bypasses the 24-call ceiling',async t=>{
  const s=await bank(t);
  assert.equal((await s.pull(3,90)).gap_minor,-1000);
  const force=()=>s.f.raw('UPDATE simplefin_connections SET next_pull_at=?',at(4));
  await s.pull(4,90);
  force();
  await s.pull(4,90);
  assert.deepEqual(s.requests.filter(r=>r.day===4).map(r=>r.days),[45,3]);
  s.f.raw('UPDATE simplefin_connections SET requests_today=24');
  force();
  const start=s.f.seen.sql.length;
  const report=await runSimpleFinMaintenance(s.f.env,{now:at(4),daily:true,fetchImpl:async()=>{
    assert.fail('the daily limit was bypassed');
  }});
  assert.ok(s.f.seen.sql.slice(start).some(sql=>sql.includes('RETURNING request_day,requests_today')));
  assert.equal(report.items[0].code,'simplefin_daily_request_limit');
  assert.equal(s.f.first('SELECT requests_today FROM simplefin_connections').requests_today,24);
});

test('changing a payment used in an overnight comparison invalidates that match',async t=>{
  const s=await bank(t);
  assert.equal((await s.pull(3,90,[{id:'overnight',day:1,amount:-10}])).state,'match');
  s.f.raw('UPDATE fin_transactions SET amount_minor=999');
  const read=await readBankBalanceChecks(s.f.env,{now:Date.parse(at(3))});
  assert.equal(read.checks[0].state,'ledger_unverified');
});

test('a widened daily response keeps an earlier purchase when the current listing reuses its ID',async t=>{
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
  assert.deepEqual(s.requests.map(r=>r.days),[3,45,3]);
  assert.equal(s.unfinished(),0);
});
