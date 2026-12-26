// BANKBACK-1224. A bank check is saved under its UTC day. In an American evening
// that day is already tomorrow, so "Transactions through" and "Balance" showed a
// day that had not come yet. Every date here is read the way the pages read it:
// through the owner's own routes. All names and amounts are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { fixture, randomKey } from './bank-replacement-fixture.mjs';
import { handleBankFeed } from '../src/lib/bank-feed.js';
import { handleFinApi } from '../src/lib/fin-api.js';
import { syncPlaidItem } from '../src/lib/plaid-bank-feed.js';
import { assignPlaidAccountEntity } from '../src/lib/plaid-account-entities.js';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinOwnerAccountStatus } from '../src/lib/simplefin-bank-feed.js';
import { ownerStatusAnswer } from '../src/lib/owner-status-answer.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { queryMoney } from '../src/lib/money-query.js';
import { readBankBalanceChecks, recordBankBalanceCheck } from '../src/lib/bank-balance-tie-out.js';
import { bankDayForOwner } from '../src/lib/money-format.js';

const ZONES={ Phoenix:'America/Phoenix', 'Los Angeles':'America/Los_Angeles', 'New York':'America/New_York' };
/** The instant of a clock time in a zone, found without any product code. */
function at(zone,day,time) {
  const wall=Date.parse(`${day}T${time}:00Z`);
  for(let hours=-14;hours<=14;hours++) {
    const instant=new Date(wall+hours*3600000);
    if(instant.toLocaleString('sv-SE',{timeZone:zone}).slice(0,16)===`${day} ${time}`) return instant.toISOString();
  }
  throw Error('no such clock time');
}
async function bank(zone,checkedAt,{kinds=['checking'],complete=true,rows=[['2026-06-03','12.00']]}={}) {
  const f=await fixture();seedOwnedEntity(f,'owned','Example business');
  f.raw("DELETE FROM bank_feed_items WHERE item_ref='old'"); // the owner has one bank
  if(zone) f.env.BRAIN_TIMEZONE=zone;
  f.check=async now=>{
    const fetchImpl=async url=>new URL(url).pathname==='/accounts/get'
      ? Response.json({accounts:kinds.map(kind=>({account_id:'example-'+kind,name:'Example '+kind,mask:'1234',
        type:kind==='mortgage'?'loan':'depository',subtype:kind,balances:{iso_currency_code:'USD',current:'50.00',available:'45.00'}}))})
      : Response.json({added:rows.map(([date,amount],i)=>({transaction_id:'example-'+i,account_id:'example-checking',amount,iso_currency_code:'USD',date,
        pending:false,name:'Example Store',merchant_name:null,pending_transaction_id:null})),modified:[],removed:[],next_cursor:'cursor-'+(f.turn=(f.turn || 0)+1),has_more:false,
        transactions_update_status:complete?'HISTORICAL_UPDATE_COMPLETE':'INITIAL_UPDATE_COMPLETE'});
    return syncPlaidItem(f.env,'healthy',{fetchImpl,now});
  };
  assert.equal((await f.check(checkedAt)).status,'assignment_required');
  for(const [i,a] of f.rows("SELECT account_ref FROM plaid_account_entity_assignments WHERE item_ref='healthy'").entries())
    await assignPlaidAccountEntity(f.env,{request_id:'example-assignment-'+i,account_ref:a.account_ref,entity_slug:'owned'},{now:checkedAt});
  await f.check(checkedAt);await f.check(checkedAt);
  return f;
}
/** What Settings, Home and This year get to print at this moment. */
async function pages(f,now) {
  const headers=await f.ownerHeaders(),url=new URL('https://brain.invalid/api/bank-feed/accounts');
  const {accounts}=await (await handleBankFeed(f.env,new Request(url,{headers}),url,url.pathname,{bankFeedNow:now})).json();
  const snapshot=await ledger(f),account=accounts.find(a=>/checking/.test(a.masked_identifier));
  return { through:account.coverage.covered_to, balance:(snapshot.cash.own_dates || snapshot.cash.covered)[0].as_of, home:snapshot.cash.as_of, total:snapshot.cash.total_minor,
    year:snapshot.accounts.find(a=>a.label==='Example checking').covered_to, owed:snapshot.obligations?.[0]?.balance_as_of, cash:snapshot.cash };
}
async function ledger(f) {
  const headers=await f.ownerHeaders(),books=new URL('https://brain.invalid/api/fin/snapshot');
  const response=await handleFinApi(f.env,new Request(books,{method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({sections:['accounts','cash','obligations'],own_dates:true})}),books,books.pathname);
  assert.equal(response.status,200);
  return response.json();
}
const nextDay=day=>new Date(Date.parse(day)+86400000).toISOString().slice(0,10);

for(const [city,zone] of Object.entries(ZONES)) for(const [what,day] of [['an ordinary day','2026-11-17'],['the last day of a month','2026-11-30'],
  ['the last day of a month in summer','2026-07-31'],['the last day of the year','2026-12-31']])
  test(`${city}, ${what}: a check at 5 pm, 11:59 pm or 00:01 shows the owner's own day`,async t=>{
    for(const time of ['00:01','17:00','23:59']) {
      const f=await bank(zone,at(zone,day,time),{kinds:['checking','mortgage']});t.after(()=>f.close());
      const {through,balance,home,year,owed}=await pages(f,at(zone,day,time));
      assert.deepEqual({through,balance,home,year,owed},{through:day,balance:day,home:day,year:day,owed:day},`checked at ${time}`);
      // Two minutes past midnight nothing new was read, so nothing moves.
      const later=await pages(f,at(zone,nextDay(day),'00:01'));
      assert.deepEqual([later.through,later.balance],[day,day],`checked at ${time}, read after midnight`);
    }
  });

test('two banks checked on one evening, before and after 5 pm, count in one total',async t=>{
  const zone=ZONES.Phoenix,f=await bank(zone,at(zone,'2026-11-17','16:30'));t.after(()=>f.close());
  // A second bank of the same owner, read forty minutes later: UTC has a new day by then.
  const slug=f.first('SELECT account_slug FROM fin_accounts').account_slug,read=at(zone,'2026-11-17','17:10');
  f.raw(`INSERT INTO fin_accounts (tenant_id,account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,feed_mode,external_ref,source_feed,provenance,basis_state,recorded_at)
    SELECT tenant_id,'second','owned','Second bank','Second checking',account_kind,balance_role,'5678',currency,feed_mode,'second',source_feed,provenance,basis_state,? FROM fin_accounts WHERE account_slug=?`,read,slug);
  f.raw(`INSERT INTO fin_balance_snapshots (tenant_id,account_slug,as_of_date,current_minor,currency,provenance,source_feed,basis_state,recorded_at)
    SELECT tenant_id,'second',?,2500,currency,provenance,source_feed,basis_state,? FROM fin_balance_snapshots WHERE account_slug=?`,read.slice(0,10),read,slug);
  const {home,total,cash}=await pages(f,read);
  assert.deepEqual([home,total,cash.missing],['2026-11-17',7500,[]]);
});

test('a payment keeps its own date, a statement keeps its closing day, and an owner without a time zone keeps UTC',async t=>{
  const zone=ZONES.Phoenix,read=at(zone,'2026-11-17','18:00');
  // History that is still arriving is dated by its last payment, which is no moment.
  const arriving=await bank(zone,read,{complete:false,rows:[['2026-11-12','12.00']]});t.after(()=>arriving.close());
  assert.equal((await pages(arriving,read)).through,'2026-11-12');
  arriving.raw(`INSERT INTO fin_statements (tenant_id,statement_uid,account_slug,period_start,period_end,opening_balance_minor,closing_balance_minor,currency,parse_state,provenance,source_doc_uid,basis_state,recorded_at)
    SELECT tenant_id,'example',account_slug,'2026-11-01','2026-11-30',0,5000,'USD','parsed','extracted','example-statement','confirmed','2026-12-01T01:00:00.000Z' FROM fin_accounts`);
  assert.equal((await pages(arriving,read)).balance,'2026-11-30');
  const plain=await bank(null,read);t.after(()=>plain.close());
  assert.equal((await pages(plain,read)).through,'2026-11-18');
});

test('the answers in words, the year view and the balance check say the same day',async t=>{
  const zone=ZONES.Phoenix,read=at(zone,'2026-11-30','17:00'),now=Date.parse(read),f=await bank(zone,read,{kinds:['checking','savings']});t.after(()=>f.close());
  // The daily comparison with the bank: an opening balance one evening, a match the next.
  for(const now of [at(zone,'2026-11-29','17:00'),read]) await recordBankBalanceCheck(f.env,{itemRef:'healthy',provider:'plaid',now,
    balances:['checking','savings'].map(kind=>({providerAccountId:'example-'+kind,currency:'USD',positionMinor:5000,asOf:now}))});
  const told={ connected:await ownerStatusAnswer(f.env,'Which bank accounts are connected?',now),
    missing:await ownerStatusAnswer(f.env,'Are any bank transactions or dates missing this month?',now),
    overview:(await overviewMoney(f.env,{now:()=>now})).accounts, checks:(await readBankBalanceChecks(f.env,{now,owner:true})).checks.map(c=>c.text) };
  // A saved moment has its time behind it; a bare day is a day the owner reads.
  for(const [what,value] of Object.entries(told)) assert.doesNotMatch(JSON.stringify(value),/2026-12-01(?!T)/,what);
  assert.match(JSON.stringify(told.connected),/2026-11-30/);
  // The savings account has no payments yet, so the bank comparison names no day for it.
  assert.match(told.checks.find(line=>line.includes('checking')),/ as of 2026-11-30\..* checked since 2026-11-29\./);
  assert.deepEqual(told.overview.map(a=>a.covered_to),['2026-11-30','2026-11-30']);
});

test('the money answer names the last update by the owner\'s day',async t=>{
  const zone=ZONES.Phoenix,read=at(zone,'2026-11-30','17:00'),f=await bank(zone,read);t.after(()=>f.close());
  const spent=await queryMoney(f.env,{sql:"SELECT SUM(expense_minor) AS total_minor FROM txn WHERE posted_on BETWEEN '2026-01-01' AND '2026-11-30'"},{now:()=>Date.parse(read)});
  assert.deepEqual(spent.bank_history_gaps.map(gap=>gap.last_sync),['2026-11-30']);
  assert.doesNotMatch(JSON.stringify(spent.confidence),/2026-12-01(?!T)/);
});

// SimpleFIN gives a moment for the balance and for each payment, and no days.
async function simpleFin(t,zone,read,{balanceAt,paidAt}) {
  const f=await createProductFixture({env:{BANK_FEED_PROVIDER:'simplefin',BANK_FEED_ENV:'production',BANK_FEED_WRAPPING_KEY_V2:randomKey(),BRAIN_TIMEZONE:zone}});
  t.after(()=>f.close());seedOwnedEntity(f,'owned','Example business');
  const access=new URL('https://bridge.invalid/feed');access.username='example';access.password=crypto.randomUUID();
  await claimSimpleFinAccess(f.env,{requestId:crypto.randomUUID(),now:read,setupToken:btoa('https://bridge.invalid/claim'),fetchImpl:async()=>new Response(access.href)});
  const pull=()=>runSimpleFinMaintenance(f.env,{now:read,daily:true,scheduled:true,fetchImpl:async()=>Response.json({accounts:[{id:'example-checking',name:'Example checking',currency:'USD',
    balance:'50.00','balance-date':Date.parse(balanceAt)/1000,transactions:[{id:'example-1',posted:Date.parse(paidAt)/1000,amount:'-12.00',description:'Example Store'}]}]})});
  await pull();
  await assignSimpleFinAccountEntity(f.env,{request_id:crypto.randomUUID(),entity_slug:'owned',account_ref:f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref},{now:read});
  await pull();
  return f;
}
for(const [city,zone] of Object.entries(ZONES)) test(`${city}, SimpleFIN: a late payment is not dated tomorrow, and last evening's balance read this morning keeps last evening's day`,async t=>{
  const evening=at(zone,'2026-11-30','23:59'),morning=at(zone,'2026-12-01','08:00');
  const late=await simpleFin(t,zone,evening,{balanceAt:evening,paidAt:at(zone,'2026-11-30','23:30')});
  assert.equal((await simpleFinOwnerAccountStatus(late.env,{now:Date.parse(evening)})).accounts[0].coverage.covered_to,'2026-11-30');
  assert.equal((await ledger(late)).cash.as_of,'2026-11-30');
  const next=await simpleFin(t,zone,morning,{balanceAt:evening,paidAt:at(zone,'2026-11-28','12:00')});
  assert.equal((await ledger(next)).cash.as_of,'2026-11-30');
});

test('the owner day of a check',()=>{
  const evening='2026-11-18T01:00:00.000Z',day=(...args)=>bankDayForOwner(...args);
  assert.equal(day('2026-11-18',evening,'America/Phoenix'),'2026-11-17');
  for(const other of ['2026-11-12','2026-11-19']) assert.equal(day(other,evening,'America/Phoenix'),other,'another day belongs to a payment or a statement');
  assert.equal(day('2026-11-17','2026-11-17T22:00:00.000Z','Asia/Tokyo'),'2026-11-18','the owner is ahead of UTC');
  assert.equal(day('2026-11-18',evening,'not a zone'),'2026-11-18');
  assert.equal(day('2026-11-18',null,'America/Phoenix'),'2026-11-18');
  assert.equal(day(null,evening,'America/Phoenix'),null);
});
