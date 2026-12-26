import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { bankBalanceCheckReason, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';
import { queryMoney } from '../src/lib/money-query.js';

const stamp = day => '2026-12-' + day + 'T12:00:00.000Z';
const epoch = day => Date.parse(stamp(day)) / 1000;
const debit = { id:'late', posted:epoch('09')-3600, amount:'-20.00', description:'Synthetic payment' };
const disclosure = 'Based on your review, I counted the USD 20.00 difference for 2026-12-09 as part of the opening balance.';

async function setup(t, { opening = [], listed = [debit], balance = '80.00', supersede = false } = {}) {
  t.mock.method(globalThis,'fetch',async () => { throw Error('No external calls'); });
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:'simplefin',BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+randomBytes(32).toString('base64url'),BRAIN_TIMEZONE:'America/Phoenix'}});
  t.after(() => f.close());
  seedOwnedEntity(f,'owner-business','Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex');
  access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env,{requestId:'opening-claim-000001',now:stamp('08'),
    setupToken:btoa('https://bridge.invalid/claim'),fetchImpl:async () => new Response(access.href)});
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-08',backfill_next='2026-12-08',backfill_end='2026-12-07'");
  const saved = () => f.first('SELECT * FROM bank_balance_checks');
  async function pull(day, transactions=[], position=balance) {
    let calls = 0;
    const result = await runSimpleFinMaintenance(f.env,{now:stamp(day),maxRequestsPerItem:1,fetchImpl:async () => {
      calls++;
      return Response.json({accounts:[{id:'synthetic-account',name:'Checking',currency:'USD',balance:position,
        'balance-date':epoch(day),transactions}]});
    }});
    assert.equal(calls,day==='08' ? 2 : 1,'the first 90 days are two requests');
    assert.equal(result.items[0].ok,true);
    assert.equal(saved().checked_at,stamp(day));
    return saved();
  }
  await pull('08');
  const accountRef = f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref;
  await assignSimpleFinAccountEntity(f.env,{request_id:'opening-assign-00001',account_ref:accountRef,
    entity_slug:'owner-business'},{now:stamp('08')});
  const anchor = JSON.parse((await pull('09',opening)).anchor_json);
  assert.equal(anchor.asOf,stamp('09'));
  if (supersede) f.raw('UPDATE fin_transactions SET superseded_by_id=id+1');
  for (const day of ['10','11','18']) {
    const check = await pull(day,day==='18' ? [] : listed);
    assert.equal(check.state,'gap');
    if (day==='11' && listed.length) assert.equal(f.first('SELECT recorded_at FROM fin_transactions LIMIT 1').recorded_at,stamp(day));
    assert.deepEqual(JSON.parse(check.anchor_json),anchor);
  }
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  const review = async (from='09',to='18') => {
    const scope = {accountRef,from:stamp(from).slice(0,10),to:stamp(to).slice(0,10),now:stamp(to)};
    const preview = await maintainSimpleFinCoverage(f.env,scope);
    assert.equal(preview.blocked,false);
    const result = await maintainSimpleFinCoverage(f.env,{...scope,dryRun:false,approve:preview.plan_hash,confirmSourceComparison:true});
    assert.equal(result.complete,true);
  };
  const read = async day => (await readBankBalanceChecks(f.env,{now:Date.parse(stamp(day)),owner:true})).checks[0];
  return {f,anchor,pull,review,read};
}

test('a reviewed standing difference clears once and a later missing payment stays visible', async t => {
  const {f,anchor,review,read,pull} = await setup(t);
  await review();
  const match = await pull('19');
  assert.equal(match.state,'match');
  assert.equal(match.gap_minor,0);
  assert.equal(await bankBalanceCheckReason(f.env),null);
  const check = await read('19');
  assert.equal(check.state,'net_only');
  assert.match(check.text,/add up.*2026-12-19.*statement yet/);
  assert.ok(check.text.includes(disclosure),check.text);
  const query = await queryMoney(f.env,{sql:'SELECT SUM(amount_minor) AS amount FROM fin_transactions',period_end:'2026-12-19'},
    {now:()=>Date.parse(stamp('19'))});
  assert.equal(query.rows[0].amount,2000);
  assert.ok(query.bank_tie_out.coverage_text.includes(disclosure),query.bank_tie_out.coverage_text);
  assert.doesNotMatch(check.text,/confidence|\d+%/i);
  const fixed = JSON.parse(match.anchor_json);
  assert.deepEqual(fixed,{...anchor,reviewedOpening:{adjustment:2000,through:'2026-12-18'}});
  const loss = await pull('20',[],'60.00');
  assert.equal(loss.anchor_json,match.anchor_json);
  assert.equal(loss.gap_minor,-2000);
  // The original review cannot hide a new difference or reverse its direction.
  const current = await read('20');
  assert.equal(current.state, 'gap');
  assert.equal(current.difference,
    'On 2026-12-20 the bank reported $60.00, $20.00 less than the expected balance of $80.00.');
  assert.doesNotMatch(current.text, /confidence|\d+%/i);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  const answer = await queryMoney(f.env,{sql:'SELECT SUM(amount_minor) AS amount FROM fin_transactions',period_end:'2026-12-20'},
    {now:()=>Date.parse(stamp('20'))});
  assert.equal(answer.rows[0].amount,2000);
  assert.ok(answer.confidence.percent<90);
  assert.match(answer.bank_tie_out.coverage_text,/Off by USD 20.00 as of 2026-12-20/);
});

for (const mode of ['loss','duplicate','changed','revoked']) test('the reviewed amount cannot absorb '+mode, async t => {
  const {f,pull,review,read} = await setup(t);
  await review();
  const match = await pull('19');
  assert.equal(match.state,'match');
  if (mode==='loss') f.raw("UPDATE fin_transactions SET removed_at=?,removal_reason='withdrawn'",stamp('20'));
  if (mode==='duplicate') f.raw(`INSERT INTO fin_transactions
    (txn_uid,account_slug,source_feed,posted_on,amount_minor,direction,currency,pending,provenance,basis_state,recorded_at)
    SELECT 'copy',account_slug,source_feed,posted_on,amount_minor,direction,currency,pending,provenance,basis_state,?
    FROM fin_transactions`,stamp('20'));
  if (mode==='changed') f.raw('UPDATE fin_transactions SET amount_minor=2100');
  if (mode==='revoked') f.raw('UPDATE simplefin_coverage_reviews SET revoked_at=?',stamp('20'));
  assert.equal((await read('19')).state,'ledger_unverified');
  const next = await pull('20');
  assert.equal(next.anchor_json,match.anchor_json);
  assert.equal(next.state,'gap');
  assert.equal(next.gap_minor,{loss:-2000,duplicate:2000,changed:100,revoked:2000}[mode]);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
});

test('a short review cannot place an opening change and an exact review can',async t=>{
  const {f,pull,review} = await setup(t);
  await review('10');
  assert.equal((await pull('19')).gap_minor,2000);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  await review('09','19');
  assert.equal((await pull('20')).state,'match');
});

test('a known debit and a late refund keep their signs after repeated listings',async t=>{
  const known = {...debit,id:'known',amount:'-30.00'};
  const refund = {...debit,amount:'20.00'};
  const {f,pull,review,read} = await setup(t,{opening:[known],listed:[known,refund]});
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,2);
  await review();
  const match = await pull('19');
  assert.equal(match.state,'match');
  assert.equal((await pull('20')).anchor_json,match.anchor_json);
  assert.equal(JSON.parse(match.anchor_json).reviewedOpening.adjustment,-2000);
  assert.ok((await read('20')).text.includes(disclosure));
  assert.equal((await pull('21',[],'100.00')).gap_minor,2000);
});

test('only the reviewed single posting qualifies, never a disappeared row or second copy',async t=>{
  const lost = await setup(t,{opening:[debit],listed:[],supersede:true});
  const duplicated = await setup(t,{opening:[debit],listed:[debit,{...debit,id:'copy'}]});
  for (const [sample,count,gap] of [[lost,0,-2000],[duplicated,2,2000]]) {
    await sample.review();
    assert.equal(sample.f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE superseded_by_id IS NULL').n,count);
    const check = await sample.pull('19');
    assert.equal(check.state,'gap');
    assert.equal(check.gap_minor,gap);
    assert.equal(await bankBalanceCheckReason(sample.f.env),'tie_out_gap');
  }
  const single = await setup(t);
  await single.review();
  assert.equal((await single.pull('19')).state,'match');
});

test('a new difference after review stays open until its missing payment arrives',async t=>{
  const {f,anchor,review,pull} = await setup(t);
  await review();
  const drift = await pull('19',[],'75.00');
  assert.equal(drift.gap_minor,1500);
  assert.deepEqual(JSON.parse(drift.anchor_json),anchor);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  const payment = {...debit,id:'later',posted:epoch('19'),amount:'-5.00'};
  const recovered = await pull('20',[payment],'75.00');
  assert.equal(recovered.gap_minor,2000);
  await review('09','20');
  assert.equal((await pull('21',[payment],'75.00')).state,'match');
});

test('an exact reviewed cut survives a partial listing until the next complete comparison',async t=>{
  const {f,pull,review} = await setup(t);
  await review();
  const {recordBankBalanceCheck} = await import('../src/lib/bank-balance-tie-out.js');
  const itemRef = f.first('SELECT item_ref FROM bank_balance_checks').item_ref;
  const held = await recordBankBalanceCheck(f.env,{itemRef,provider:'simplefin',complete:false,now:stamp('19')});
  assert.equal(held.accounts,1);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  assert.equal((await pull('20')).state,'match');
  assert.equal(await bankBalanceCheckReason(f.env),null);
});

const installed = sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
async function assistant(f,profile='owner-assistant') {
  const calls = [];
  const call = async (path,{body}) => {
    calls.push(path);
    const response = await f.post(path,body,{'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status,200);
    return response.json();
  };
  const {result} = (await installed)({PROFILE:profile,call},'({runTool,TOOLS})');
  const account_slug = f.first('SELECT account_slug FROM bank_balance_checks').account_slug;
  const args = {kind:'bank_opening',account_slug};
  return {calls,tool:result.TOOLS.find(t=>t.name==='brain_remember'),
    invoke:options=>result.runTool('brain_remember',{...args,...options})};
}

test('installed owner approval binds one explicit bank-history question without changing ledger or coverage',async t=>{
  const {f,pull,read} = await setup(t);
  const local = await assistant(f);
  // A check saved by an earlier version holds the fingerprint with its time stamps.
  const from = JSON.parse(f.first('SELECT anchor_json FROM bank_balance_checks').anchor_json).asOf.slice(0,10);
  f.raw('UPDATE bank_balance_checks SET ledger_fingerprint=?',createHash('sha256').update(JSON.stringify({
    rows:f.rows('SELECT id,posted_on,amount_minor,direction,currency,pending,basis_state,recorded_at FROM fin_transactions WHERE removed_at IS NULL AND (posted_on>=? OR pending=1) ORDER BY id',from),
    balance:f.first('SELECT id,as_of_date,current_minor,provider_position_minor,currency,basis_state,recorded_at FROM fin_balance_snapshots ORDER BY as_of_date DESC LIMIT 1') })).digest('hex'));
  const money = () => JSON.stringify(['fin_transactions','fin_accounts','fin_balance_snapshots','fin_account_coverage','simplefin_coverage_reviews']
    .map(table=>f.rows('SELECT * FROM '+table)));
  const before = money();
  const preview = await local.invoke({dry_run:true});
  assert.equal(local.calls[0],'/api/admin/brain/owner-save');
  assert.equal(preview.saved,false);
  assert.equal(preview.blocked,false);
  assert.match(preview.question,/Checking.*USD 80\.00.*2026-12-09.*USD 20\.00.*1 .*2026-12-09 through 2026-12-18/);
  assert.match(preview.plan_hash,/^[a-f0-9]{64}$/);
  assert.ok(local.tool.inputSchema.properties.kind.enum.includes('bank_opening'));
  assert.match(local.tool.description,/For a SimpleFIN opening difference.*full bank history/i);
  const confirm = {dry_run:false,approve:preview.plan_hash,statement:"That's right"};
  assert.equal((await local.invoke({...confirm,statement:'My balance was $80'})).saved,false);
  assert.equal((await local.invoke({...confirm,approve:'0'.repeat(64)})).saved,false);
  assert.equal(local.calls.length,3);
  const receipt = await local.invoke(confirm);
  assert.equal(receipt.saved,true);
  assert.equal(money(),before);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap','a phrase alone is not a match');
  assert.equal((await pull('19')).state,'match');
  assert.ok((await read('19')).text.includes(disclosure));
  assert.equal(f.first('SELECT COUNT(*) n FROM simplefin_coverage_reviews').n,0);
  f.raw("UPDATE fin_transactions SET description='Changed facts'");
  assert.equal((await read('19')).state,'ledger_unverified');
  assert.equal((await pull('20')).state,'gap');
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
});

test('changed history, remote notes and contributor permissions cannot authorize an opening',async t=>{
  const {f,pull} = await setup(t);
  const local = await assistant(f);
  const preview = await local.invoke({dry_run:true});
  assert.ok(preview.plan_hash);
  const confirm = {dry_run:false,approve:preview.plan_hash,statement:'That’s right.'};
  const contributor = await assistant(f,'structured-contributor');
  assert.ok(contributor.tool);
  assert.ok(!contributor.tool.inputSchema.properties.kind.enum.includes('bank_opening'));
  await assert.rejects(contributor.invoke(confirm),/owner-assistant/);
  assert.equal(contributor.calls.length,0);
  const {saveOwnerInput} = await import('../src/lib/save-anything.js');
  const remote = await saveOwnerInput(f.env,{kind:'bank_opening',account_slug:f.first('SELECT account_slug FROM bank_balance_checks').account_slug,...confirm},{channel:'remote_mcp'});
  assert.equal(remote.saved,false);
  f.raw("UPDATE fin_transactions SET description='Different payment'");
  assert.equal((await local.invoke(confirm)).saved,false);
  assert.equal(local.calls.length,2);
  assert.equal((await pull('19')).state,'gap');
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
});

test('two equal opening-day debits cannot be approved as one',async t=>{
  const {f,pull} = await setup(t,{opening:[debit],listed:[debit,{...debit,id:'copy'}]});
  const local = await assistant(f);
  const preview = await local.invoke({dry_run:true});
  assert.equal(local.calls.length,1);
  assert.equal(preview.blocked,true);
  assert.equal(preview.plan_hash,undefined);
  assert.equal((await pull('19')).state,'gap');
});
