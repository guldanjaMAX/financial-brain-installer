import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cmdDoctor, readOwnerCheckupEvidence } from '../../brain.mjs';
import { readFileSync } from 'node:fs';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { claimSimpleFinAccess, assignSimpleFinAccountEntity, runSimpleFinMaintenance, simpleFinFeedStatus } from '../src/lib/simplefin-bank-feed.js';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { recordBankBalanceCheck, readBankBalanceChecks, bankBalanceCheckReason, helpBankTieOutStatus, bankPositionMinor } from '../src/lib/bank-balance-tie-out.js';
import { bankHealthMap, reconcileBankFeedHealth } from '../src/lib/bank-feed-health.js';
import { maintainAccountKind } from '../src/lib/fin-account-kinds.js';
import { freshnessReport } from '../src/lib/store-d1.js';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { runPlaidMaintenance } from '../src/lib/plaid-bank-feed.js';

const stamp = day => `2026-12-${day}T12:00:00.000Z`;
const epoch = day => Date.parse(stamp(day)) / 1000;

test('daily provider truth exposes an omitted posting through the real maintenance and money paths', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('endpoint contact forbidden'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER:'simplefin', BANK_FEED_ENV:'production',
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+randomBytes(32).toString('base64url'), BRAIN_TIMEZONE:'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId:'tie-out-claim-000001', now:stamp('01'),
    setupToken:btoa('https://bridge.invalid/claim'), fetchImpl:async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  let calls = 0;
  const pull = async (day, balance) => runSimpleFinMaintenance(f.env, { now:stamp(day), maxRequestsPerItem:1,
    fetchImpl:async () => { calls++; return Response.json({ accounts:[{ id:'synthetic-checking',name:'Checking',currency:'USD',
      balance, 'balance-date':epoch(day), transactions:[] }] }); } });
  await pull('01','100.00');
  await assignSimpleFinAccountEntity(f.env, { request_id:'tie-out-assign-00001',
    account_ref:f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref,
    entity_slug:'owner-business' }, { now:stamp('01') });
  await pull('02','100.00');
  await pull('03','90.00'); // Bank moved; the provider omitted the $10 debit.
  assert.equal(calls, 4, 'the provider decision point was reached, on the first day with two requests');
  const before = f.first('SELECT COUNT(*) AS n FROM fin_transactions').n;
  const answer = await queryMoney(f.env, { sql:'SELECT COUNT(*) AS postings FROM fin_transactions', period_end:'2026-12-03' },
    { now:() => Date.parse(stamp('03')) });
  assert.ok(answer.rows.length, 'the real money query completed');
  assert.equal(answer.bank_tie_out.reason, 'tie_out_gap');
  assert.match(answer.bank_tie_out?.coverage_text || '', /Off by USD 10\.00 as of 2026-12-03/);
  assert.ok(answer.confidence.percent < 90, 'a known gap cannot score High internally');
  const status = await simpleFinFeedStatus(f.env, { now:stamp('03') });
  assert.match(status.connections[0].health.tie_out_text, /Off by USD 10\.00/);
  assert.match(status.connections[0].status_line, /Off by USD 10\.00/);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions').n, before, 'tie-out never alters the ledger');
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  const overview = await overviewMoney(f.env,{now:() => Date.parse(stamp('03'))});
  assert.match(overview.coverage_text,/Off by USD 10\.00/);
  assert.doesNotMatch(overview.coverage_text,/Confidence:|\b(?:High|Medium|Low)\b|\d+%/);
});

async function setup(t, { missing = false, provider = 'plaid', kind = 'checking' } = {}) {
  t.mock.method(globalThis,'fetch',async () => { throw Error('endpoint contact forbidden'); });
  const f = await createProductFixture({env:{BANK_FEED_PROVIDER:provider,BANK_FEED_ENV:'production',BRAIN_TIMEZONE:'UTC'}});
  t.after(() => f.close());
  seedOwnedEntity(f,'owner-business','Synthetic business');
  f.raw(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at)
    VALUES ('synthetic-item','c3ludGhldGljY2lwaGVydGV4dA==','c3ludGhldGljaXY=' ,'production','connected',?)`,stamp('01'));
  const ref = (provider === 'plaid' ? 'acct_' : 'sfa_') + 'a'.repeat(32);
  if (provider === 'plaid') f.raw(`INSERT INTO plaid_account_entity_assignments
    (item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('synthetic-item','synthetic-account',?,'owner-business',?,?,?,?)`,ref,stamp('01'),stamp('01'),stamp('01'),stamp('01'));
  else {
    f.raw(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at)
      VALUES ('synthetic-item','2026-12-01','2026-12-01','2026-12-01',?,?)`,stamp('01'),stamp('01'));
    f.raw(`INSERT INTO simplefin_account_assignments
      (item_ref,provider_account_id,source_account_id,account_ref,currency,entity_slug,first_seen_at,last_seen_at)
      VALUES ('synthetic-item','synthetic-storage-key','synthetic-account',?,'USD','owner-business',?,?)`,ref,stamp('01'),stamp('01'));
  }
  if (!missing) f.raw(`INSERT INTO fin_accounts
    (account_slug,entity_slug,external_ref,source_feed,label,mask,account_kind,balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
    VALUES ('checking','owner-business',?,'bank-feed:synthetic-item','Synthetic account','1234',?,?,'USD','live','open','feed','confirmed',?)`,
    provider === 'plaid' ? 'synthetic-account' : ref,kind,kind === 'card' ? 'liability' : 'asset',stamp('01'));
  const row = (id,amount,direction='outflow',pending=0,day='02') => f.raw(`INSERT INTO fin_transactions
    (txn_uid,account_slug,source_feed,posted_on,amount_minor,direction,currency,pending,provenance,basis_state,recorded_at)
    VALUES (?,'checking','bank-feed:synthetic-item',?,?,?,'USD',?,'feed','confirmed',?)`,id,`2026-12-${day}`,amount,direction,pending,stamp(day));
  const capture = (day,position=10000,extra={}) => recordBankBalanceCheck(f.env,{itemRef:'synthetic-item',provider,now:stamp(day),
    balances:[{providerAccountId:'synthetic-account',currency:'USD',positionMinor:position,asOf:stamp(day)}],...extra});
  const read = (day='02') => readBankBalanceChecks(f.env,{now:Date.parse(stamp(day))});
  return { f,row,capture,read };
}

test('SimpleFIN type review cannot strand a healthy feed in Plaid document indexing or clear a gap', async t => {
  const { f,capture } = await setup(t,{provider:'simplefin'});
  f.raw("INSERT INTO bank_feed_health(tenant_id,item_ref,last_successful_sync_at) VALUES ('primary','synthetic-item',?)",stamp('02'));
  f.raw('UPDATE simplefin_connections SET next_pull_at=?',stamp('03'));
  await reconcileBankFeedHealth(f.env,stamp('02'));
  await capture('01'); await capture('02',9000);
  const review = {selector:'checking',kind:'card'};
  const plan = await maintainAccountKind(f.env,review);
  await maintainAccountKind(f.env,{...review,dryRun:false,approve:plan.plan_hash});
  const source = async () => (await freshnessReport(f.env,{now:Date.parse(stamp('02')),includeStorageCounts:false})).sources.find(s=>s.name==='bank_activity');
  f.raw("UPDATE sources SET stale_reason=NULL WHERE name='bank_activity'"); // A prior health write.
  f.raw("INSERT INTO sync_runs(run_id,source,lane,started_at) VALUES ('active','bank_activity','manual',?)",Date.parse(stamp('02')));
  await reconcileBankFeedHealth(f.env,stamp('02'));
  assert.equal((await source()).state,'indexing');
  f.raw("UPDATE sync_runs SET finished_at=? WHERE run_id='active'",Date.parse(stamp('02')));
  await reconcileBankFeedHealth(f.env,stamp('02'));
  assert.equal((await source()).state,'ok');
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  f.raw("UPDATE bank_feed_health SET last_error_code='BANK_SYNC_PARTIAL'");
  await reconcileBankFeedHealth(f.env,stamp('02'));
  assert.equal((await source()).state,'broken');
});

test('matching posted change uses the fixed opening and never certifies gross history', async t => {
  const s = await setup(t);
  assert.equal((await s.capture('01')).accounts,1);
  assert.equal((await s.read('01')).checks[0].state,'opening_required');
  s.row('posted',500);
  await s.capture('02',9500);
  const check = (await s.read()).checks[0];
  assert.equal(check.state,'net_only');
  assert.match(check.text,/The totals add up\. The difference is USD 0\.00 as of 2026-12-02.*statement yet/);
  assert.match(check.text,/matching net balances do not prove complete income or spending history/);
  assert.equal(await bankBalanceCheckReason(s.f.env),null);
  assert.equal(await helpBankTieOutStatus(s.f.env,{now:Date.parse(stamp('02'))}),'unavailable');
  assert.equal(await helpBankTieOutStatus(s.f.env,{now:Date.parse(stamp('04'))}),'unavailable','a stale match cannot certify a current tie-out');
});

test('a one-cent pending-only gap remains off and explicitly unproved', async t => {
  const s = await setup(t); await s.capture('01'); s.row('pending',1,'outflow',1);
  await s.capture('02',9999);
  const result = await s.read();
  assert.equal(result.checks[0].state,'pending_gap');
  assert.match(result.coverage_text,/Off by USD 0\.01.*gap equals the net pending holds.*does not prove a match/);
  assert.equal(result.reason,'tie_out_gap');
});

test('real gaps persist across daily pulls and unavailable balances without rebasing', async t => {
  const s = await setup(t); await s.capture('01'); await s.capture('02',9999);
  assert.equal((await s.read()).checks[0].state,'gap');
  const anchor = s.f.first('SELECT anchor_json FROM bank_balance_checks').anchor_json;
  await s.capture('03',9999);
  assert.match((await s.read('03')).coverage_text,/Off by USD 0\.01/);
  assert.equal(s.f.first('SELECT anchor_json FROM bank_balance_checks').anchor_json,anchor);
  await s.capture('04',null,{balances:[]});
  assert.equal((await s.read('04')).checks[0].state,'provider_unavailable');
  assert.match((await s.read('04')).coverage_text,/provider current balance is unavailable/);
  assert.equal(await bankBalanceCheckReason(s.f.env),'tie_out_gap','an unresolved gap survives provider unavailability');
  assert.equal(await helpBankTieOutStatus(s.f.env,{now:Date.parse(stamp('04'))}),'gap');
  await s.capture('05',9999);
  assert.match((await s.read('05')).coverage_text,/Off by USD 0\.01/);
});

test('an account missing from the Brain is visible from provider inventory', async t => {
  const s = await setup(t,{missing:true});
  assert.equal((await s.capture('01')).accounts,1);
  const result = await s.read('01');
  assert.equal(result.checks.length,1);
  assert.equal(result.checks[0].state,'account_missing');
  assert.match(result.coverage_text,/provider account is missing from the Brain ledger/);
});

test('provider current balance unavailable never substitutes available or zero', async t => {
  const s = await setup(t); s.row('readable',1234,'inflow',0,'01'); await s.capture('01',null);
  const answer = await queryMoney(s.f.env,{sql:'SELECT SUM(amount_minor) AS amount FROM fin_transactions',period_end:'2026-12-01'},
    {now:() => Date.parse(stamp('01'))});
  assert.equal(answer.rows[0].amount,1234,'provider balance failure preserves the readable amount');
  assert.ok(answer.confidence.percent<90);
  assert.equal((await s.read('01')).checks[0].state,'provider_unavailable');
  assert.equal(s.f.first('SELECT anchor_json FROM bank_balance_checks').anchor_json,null);
});

test('stale, future and ambiguous intraday timestamps never become matches', async t => {
  const s = await setup(t); await s.capture('01'); s.row('posted',500);
  await s.capture('02',9500,{balances:[{providerAccountId:'synthetic-account',currency:'USD',positionMinor:9500,asOf:'2026-12-02T00:00:00.000Z'}]});
  assert.equal((await s.read()).checks[0].state,'time_unverified');
  await s.capture('03',9500,{balances:[{providerAccountId:'synthetic-account',currency:'USD',positionMinor:9500,asOf:stamp('04')}]});
  assert.equal((await s.read('03')).checks[0].state,'time_unverified');
});

test('a saved match expires and a changed ledger invalidates it before an answer', async t => {
  const s = await setup(t); await s.capture('01'); await s.capture('02');
  assert.equal((await s.read('04')).checks[0].state,'stale');
  s.row('late',100);
  assert.equal((await s.read()).checks[0].state,'ledger_unverified');
  const answer = await queryMoney(s.f.env,{sql:'SELECT COUNT(*) AS n FROM fin_transactions',period_end:'2026-12-02'},
    {now:() => Date.parse(stamp('02'))});
  assert.equal(answer.rows[0].n,1);
  assert.ok(answer.confidence.percent < 90);
  assert.match(answer.bank_tie_out.coverage_text,/changed since the bank check/);
});

test('SimpleFIN pending is unknown and cannot explain a gap', async t => {
  const s = await setup(t,{provider:'simplefin'}); await s.capture('01'); s.row('hold',1,'outflow',1); await s.capture('02',9999);
  assert.equal((await s.read()).checks[0].state,'gap');
  assert.match((await s.read()).coverage_text,/Pending is not collected.*amount is unknown/);
});

test('current balance conversion is exact for both signs and currency exponents', () => {
  assert.equal(bankPositionMinor('12.34','USD'),1234);
  assert.equal(bankPositionMinor('12.34','USD',true),-1234);
  assert.equal(bankPositionMinor('-12.34','USD'),-1234);
  assert.equal(bankPositionMinor('12.345','KWD'),12345);
  assert.equal(bankPositionMinor('12','JPY'),12);
  for (const value of [null,undefined,'',NaN,'12.345','9007199254740992']) assert.equal(bankPositionMinor(value,'USD'),null);
});

test('health and private help expose only the closed gap code', async t => {
  const s = await setup(t); await s.capture('01'); await s.capture('02',9000);
  const health = (await bankHealthMap(s.f.env,stamp('02'))).get('synthetic-item');
  assert.equal(health.tie_out_reason,'tie_out_gap');
  assert.match(health.tie_out_text,/Off by USD 10\.00/);
  const publicResponse = await s.f.worker.fetch(new Request('https://brain.invalid/health'),s.f.env,{});
  const publicBody = await publicResponse.json();
  assert.equal(publicBody.bank_tie_out_reason,'tie_out_gap');
  assert.equal(publicBody.bank,'needs_attention');
  assert.equal(publicBody.bank_reason,'key_missing', 'a separate balance gap must preserve the connection error');
  assert.doesNotMatch(JSON.stringify(publicBody),/1234|synthetic-account|synthetic-item|10\.00/);
  const helpResponse = await s.f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness',
    {headers:{'X-Admin-Key':s.f.env.ADMIN_KEY}}),s.f.env,{});
  assert.equal(helpResponse.status,200);
  assert.equal((await helpResponse.json()).help_diagnostics.bank_tie_out_reason,'tie_out_gap');
  const sealed = await s.f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness?sealed_help=1',
    {headers:{'X-Admin-Key':s.f.env.ADMIN_KEY}}),s.f.env,{});
  assert.equal(sealed.status,200);
  assert.equal(Object.hasOwn(await sealed.json(),'bank_balance_check_lines'),false);
});

test('ambiguous ledger identities never get a match', async t => {
  const s = await setup(t); await s.capture('01');
  s.f.raw(`INSERT INTO fin_accounts
    (account_slug,entity_slug,external_ref,source_feed,currency,account_kind,balance_role,feed_mode,status,provenance,basis_state,recorded_at)
    VALUES ('second','owner-business','synthetic-account','bank-feed:synthetic-item','USD','checking','asset','live','open','feed','confirmed',?)`,stamp('01'));
  await s.capture('02');
  const r = await s.read();
  assert.ok(r.checks.length > 0,'the identity decision was reached');
  assert.ok(r.checks.every(c => c.state === 'ledger_unverified'));
});

test('Plaid maintenance reads the live current balance once daily and never writes it into the ledger', async t => {
  const s = await setup(t);
  Object.assign(s.f.env,{BANK_FEED_CLIENT_ID:'synthetic-client',BANK_FEED_SECRET:randomBytes(16).toString('hex'),
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+randomBytes(32).toString('base64url')});
  const sealed = await encryptAccessReference(s.f.env,randomBytes(18).toString('hex'));
  s.f.raw('UPDATE bank_feed_items SET access_ciphertext=?,access_iv=?,key_version=?',sealed.ciphertext,sealed.iv,sealed.keyVersion);
  const calls = []; let balance = '100.00';
  const fetchImpl = async (url,init) => {
    const path = new URL(String(url)).pathname; calls.push(path);
    if (path === '/accounts/get' || path === '/accounts/balance/get') return Response.json({accounts:[{
      account_id:'synthetic-account',name:'Synthetic checking',type:'depository',subtype:'checking',mask:'1234',
      balances:{current:path === '/accounts/balance/get' ? balance : '100.00',available:'1.00',iso_currency_code:'USD'},
    }]});
    if (path === '/transactions/sync') return Response.json({added:balance === '90.00' ? [{
      transaction_id:'synthetic-debit',account_id:'synthetic-account',amount:'10.00',iso_currency_code:'USD',
      date:'2026-12-03',pending:false,name:'Synthetic debit'}] : [],modified:[],removed:[],has_more:false,
      next_cursor:'synthetic-cursor',transactions_update_status:'HISTORICAL_UPDATE_COMPLETE'});
    throw Error('unexpected synthetic endpoint');
  };
  const run = async day => {
    s.f.raw("UPDATE plaid_reconciliation SET state='pending',due_at=?,provider_retry_not_before=NULL",stamp(day));
    return runPlaidMaintenance(s.f.env,{now:stamp(day),fetchImpl,daily:true});
  };
  await run('01');
  await run('02');
  balance = '90.00';
  await run('03');
  const result = await s.read('03');
  assert.ok(calls.includes('/accounts/balance/get'),'live provider balance decision was reached');
  assert.match(result.coverage_text,/Off by USD 10\.00/,'a cached balance cannot certify a wrong balance headline even when the posted net change matches the bank');
  assert.equal(s.f.first('SELECT current_minor FROM fin_balance_snapshots ORDER BY id DESC LIMIT 1').current_minor,10000,
    'the separate live truth check never replaces a ledger balance snapshot');
  const before = calls.filter(p => p === '/accounts/balance/get').length;
  await run('03');
  assert.equal(calls.filter(p => p === '/accounts/balance/get').length,before,'no second live balance request that day');
  s.f.control.failOn = /INSERT INTO bank_balance_checks/;
  const failedCapture = await run('04');
  assert.ok(failedCapture.sync.items.length,'daily balance decision reached despite failed receipt write');
  const failedBefore = calls.filter(p => p === '/accounts/balance/get').length;
  assert.equal(failedBefore,before+1,'a live balance request was attempted on the new day');
  await run('04');
  assert.equal(calls.filter(p => p === '/accounts/balance/get').length,failedBefore,'failed receipt storage must not bypass the daily live-balance budget');
});


test('migration 0090 replays without changing the opening checkpoint or ledger', async t => {
  const s = await setup(t); await s.capture('01'); s.row('posted',500); await s.capture('02',9500);
  const before = s.f.first('SELECT anchor_json,bank_position_minor,computed_position_minor,state FROM bank_balance_checks');
  const rows = s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n;
  s.f.sqlite.exec(readFileSync(new URL('../../migrations/d1/0093_bank_balance_checks.sql',import.meta.url),'utf8'));
  assert.deepEqual(s.f.first('SELECT anchor_json,bank_position_minor,computed_position_minor,state FROM bank_balance_checks'),before);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,rows);
  assert.equal((await s.read()).checks[0].state,'net_only');
});

test('backfilled history before the opening does not move the computed current balance', async t => {
  const s = await setup(t);
  s.row('old-known',1000,'outflow',0,'01');
  await s.capture('02',10000);
  s.row('old-backfill',2000,'outflow',0,'01');
  s.row('current-posted',500,'outflow',0,'03');
  await s.capture('03',9500);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n,3,'both history and current posting were recorded');
  assert.equal((await s.read('03')).checks[0].state,'net_only','pre-opening backfill is already contained in the opening bank position');
});

test('the real comparison writes diagnostics and leaves every financial row unchanged', async t => {
  const s = await setup(t); s.row('posted-before',1234,'inflow',0,'01');
  const ledger = () => JSON.stringify(['fin_accounts','fin_transactions','fin_balance_snapshots'].map(table =>
    s.f.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
  const before = ledger(); s.f.seen.sql.length = 0;
  assert.equal((await s.capture('01')).accounts,1,'the bank/account comparison was reached');
  await s.capture('02');
  assert.equal((await s.read()).checks[0].state,'net_only');
  assert.ok(s.f.seen.sql.some(sql => /FROM fin_transactions/.test(sql)),'the real ledger was read');
  assert.equal(ledger(),before);
  assert.ok(s.f.seen.sql.every(sql => !/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+(?:main\.)?fin_/i.test(sql)),
    'only diagnostic tables can be written');
});


test('owner checkup prints the exact private balance gap with its opening date and retry', async t => {
  const s = await setup(t);
  t.mock.method(Date, 'now', () => Date.parse(stamp('02')));
  await s.capture('01'); await s.capture('02',9000);
  const requests = [];
  const evidence = await readOwnerCheckupEvidence('/synthetic/manifest.json', 'https://brain.invalid', {
    resolveKey: () => s.f.env.ADMIN_KEY,
    request: async url => {
      requests.push(new URL(url).pathname);
      return s.f.worker.fetch(new Request(url, { headers: { 'X-Admin-Key':s.f.env.ADMIN_KEY } }), s.f.env, {});
    },
  });
  assert.ok(requests.includes('/api/admin/brain/freshness'), 'the real private checkup read was reached');
  assert.ok(s.f.seen.sql.some(sql => /ledger_fingerprint.*unresolved_gap/s.test(sql)), 'the saved comparison was read');
  const expected = 'Account ending 1234. On 2026-12-02 the bank reported $90.00, $10.00 less than the expected balance of $100.00. Compare the opening balance and posted entries since 2026-12-01 with your statement.';
  assert.deepEqual(evidence.bankBalanceLines, [expected]);
  // A stale second connection must be visible independently of the balance gap.
  evidence.diagnostics.bank = [{state:'connected'}, {state:'attention'}];
  assert.doesNotMatch(JSON.stringify(evidence.diagnostics), /10\.00|synthetic-account|1234/);
  const root = mkdtempSync(join(process.env.HOME, 'balance-checkup-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const manifest = join(root, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ brain:{domain:'brain.invalid',worker_name:'synthetic'},
    infrastructure:{cloudflare:{account_id:'a'.repeat(32),storage:'d1',d1_database_id:'11111111-2222-4333-8444-555555555555',vectorize_index:'synthetic'}} }));
  const lines = [];
  await cmdDoctor(manifest, {
    doctorRunAll:async () => [], withAvailableCloudflareToken:async run => run(),
    buildUpgradePauseCheck:async () => ({name:'upgrade state',status:'ok'}),
    buildAnthropicWorkerSecretCheck:async () => ({name:'Anthropic Worker key',status:'ok'}),
    buildChecksumDriftCheck:async () => ({name:'migration checksums',status:'ok'}),
    readOwnerDaily:async () => ({present:false,requiredSources:[]}),
    readOwnerCheckupEvidence:async () => evidence,
    reportChecklist:line => lines.push(line),
  });
  assert.equal(lines.filter(line => line === expected).length, 1, 'doctor renders the line exactly once');
  assert.equal(lines.filter(line => /1 bank connection needs attention\. Open Connections in your Brain\./.test(line)).length, 1);
  assert.doesNotMatch(lines.join('\n'), /tie_out_gap|confidence|\d+%/i);
  // A later verified agreement clears the owner line; it must not keep an old gap.
  await s.capture('03',10000);
  const cleared = await s.f.worker.fetch(new Request('https://brain.invalid/api/admin/brain/freshness?status_only=1',
    {headers:{'X-Admin-Key':s.f.env.ADMIN_KEY}}), s.f.env, {});
  assert.deepEqual((await cleared.json()).bank_balance_check_lines, []);
});


for (const [currency, position, amount] of [['USD',9999,'$0.01'], ['USD',10001,'$0.01'], ['JPY',9999,'JPY 1'], ['KWD',8766,'KWD 1.234']]) {
  test(`checkup gap units remain exact for ${currency} at ${position}`, async t => {
    const s = await setup(t);
    s.f.raw('UPDATE fin_accounts SET currency=?', currency);
    const capture = (day, value) => s.capture(day, value, {balances:[{providerAccountId:'synthetic-account',currency,positionMinor:value,asOf:stamp(day)}]});
    await capture('01',10000); await capture('02',position);
    const result = await s.read();
    assert.equal(result.checks[0].state, 'gap', 'the real saved comparison reached its gap decision');
    assert.ok(result.checkup_lines[0].includes(amount + (position<10000 ? ' less' : ' more')));
    assert.match(result.checkup_lines[0],/1234.*2026-12-02.*posted entries since 2026-12-01/);
    assert.match((await s.read('04')).checkup_lines[0], /last checked 2026-12-02/);
    s.row('changed-ledger',100);
    const changed = await s.read();
    assert.equal(changed.checks[0].state,'ledger_unverified');
    assert.match(changed.checkup_lines[0],/1234.*current difference is unknown.*2026-12-02.*posted entries since 2026-12-01/);
  });
}

async function plaidGap(t) {
  const { f } = await setup(t);
  Object.assign(f.env,{BANK_FEED_CLIENT_ID:'synthetic-client',BANK_FEED_SECRET:randomBytes(16).toString('hex'),
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+randomBytes(32).toString('base64url')});
  const sealed = await encryptAccessReference(f.env,randomBytes(18).toString('hex'));
  f.raw('UPDATE bank_feed_items SET access_ciphertext=?,access_iv=?,key_version=?',sealed.ciphertext,sealed.iv,sealed.keyVersion);
  const bank = { current:'100.00', added:[], partial:false, calls:[] };
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    bank.calls.push(path);
    if (bank.unavailable && path === '/accounts/balance/get') return Response.json({error_code:'INTERNAL_SERVER_ERROR'},{status:500});
    if (path === '/accounts/get' || path === '/accounts/balance/get') return Response.json({accounts:[{
      account_id:'synthetic-account',name:'Synthetic checking',type:'depository',subtype:'checking',mask:'1234',
      balances:{current:bank.current,iso_currency_code:'USD'},
    }]});
    if (path === '/transactions/sync') return Response.json({added:bank.added,modified:[],removed:[],has_more:false,
      next_cursor:'synthetic-cursor',transactions_update_status:bank.partial ? 'INITIAL_UPDATE_COMPLETE' : 'HISTORICAL_UPDATE_COMPLETE'});
    throw Error('unexpected synthetic endpoint');
  };
  const cloud = async now => (await runPlaidMaintenance(f.env,{now,actor:'cloud',fetchImpl})).sync.items[0];
  const saved = () => f.first('SELECT checked_at,anchor_json,state,gap_minor,unresolved_gap FROM bank_balance_checks');
  assert.equal((await cloud(stamp('01'))).ok,true);
  const opening = saved().anchor_json;
  bank.current = '90.00';
  assert.equal((await cloud(stamp('02'))).ok,true);
  assert.equal(saved().gap_minor,-1000);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  bank.calls.length = 0;
  return { f, bank, fetchImpl, cloud, saved, opening };
}

const later = minutes => new Date(Date.parse(stamp('02')) + minutes * 60000).toISOString();
const lateDebit = {transaction_id:'late-debit',account_id:'synthetic-account',amount:'10.00',iso_currency_code:'USD',
  date:'2026-12-02',pending:false,name:'Synthetic debit'};

test('gap catch-up schedules a same-day sync and clears only on a fresh match', async t => {
  const { f, bank, cloud, saved, opening } = await plaidGap(t);
  const status = async now => {
    const res = await f.worker.fetch(new Request('https://brain.invalid/api/bank-feed/status',
      {headers:await f.ownerHeaders()}),f.env,{bankFeedNow:now});
    assert.equal(res.status,200);
    return (await res.json()).connections[0];
  };
  const before = await status(later(1));
  assert.equal(before.health.tie_out_reason,'tie_out_gap');
  assert.equal(before.action,null);
  assert.equal(await cloud(later(4)),undefined);
  assert.deepEqual(bank.calls,[]);
  assert.equal((await cloud(later(5)))?.ok,true,'the open gap brought the next sync forward');
  assert.equal(saved().gap_minor,-1000,'a complete sync alone cannot clear an omitted debit');
  assert.equal(await cloud(later(19)),undefined,'second retry backs off');
  bank.added = [lateDebit];
  assert.equal((await cloud(later(20)))?.ok,true);
  assert.deepEqual(bank.calls,['/accounts/get','/transactions/sync','/accounts/balance/get',
    '/accounts/get','/transactions/sync','/accounts/balance/get']);
  assert.equal(saved().anchor_json,opening);
  assert.equal(saved().state,'match');
  assert.equal(f.first('SELECT SUM(amount_minor) AS amount FROM fin_transactions').amount,1000);
  assert.equal((await status(later(21))).health.tie_out_reason,null);
  assert.equal(await cloud(later(45)),undefined,'match ends catch-up');
});

test('gap catch-up stops on a persistent difference even across repeated scheduler wakes', async t => {
  const { bank, cloud, saved, opening } = await plaidGap(t);
  for (const minute of [5,6,10,15,20,21,35,50,90,150]) await cloud(later(minute));
  assert.equal(bank.calls.filter(p=>p==='/transactions/sync').length,2);
  assert.equal(bank.calls.filter(p=>p==='/accounts/balance/get').length,2);
  assert.equal(saved().anchor_json,opening);
  assert.equal(saved().unresolved_gap,1);
  assert.equal(saved().gap_minor,-1000);
});

test('an early webhook cannot spend or postpone the due gap check', async t => {
  const { f, bank, cloud, saved } = await plaidGap(t);
  f.raw("UPDATE plaid_reconciliation SET reason='webhook',due_at=?",later(2));
  assert.equal((await cloud(later(2))).ok,true);
  assert.deepEqual(bank.calls,['/accounts/get','/transactions/sync']);
  bank.added = [lateDebit];
  assert.equal((await cloud(later(5)))?.ok,true);
  assert.equal(saved().state,'match');
});

test('a genuine login error still allows repair but a healthy gap cannot replay its token', async t => {
  const { f } = await plaidGap(t);
  const headers = await f.ownerHeaders();
  const paths = [];
  const request = () => f.worker.fetch(new Request('https://brain.invalid/api/bank-feed/link-token',{
    method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({mode:'reauthorise',item_ref:'synthetic-item',request_id:'synthetic-repair-session'}),
  }), f.env, {bankFeedFetchImpl:async url => {
    paths.push(new URL(url).pathname);
    return Response.json({link_token:'synthetic-link'});
  }});
  f.raw("UPDATE bank_feed_health SET last_error_code='ITEM_LOGIN_REQUIRED'");
  assert.equal((await request()).status,200);
  f.raw("UPDATE bank_feed_health SET last_error_code=NULL");
  assert.equal((await request()).status,409);
  assert.deepEqual(paths,['/link/token/create']);
});

test('gap catch-up on the owner page can wake a laptop item, respects cooldown and never opens Link', async t => {
  const { f, bank, fetchImpl, saved } = await plaidGap(t);
  f.raw("UPDATE bank_feed_items SET refresh_owner='laptop'");
  const jobs = [], headers = await f.ownerHeaders();
  const post = (path, minute, extra = {}, auth = headers) => f.worker.fetch(new Request('https://brain.invalid/api/bank-feed/'+path,{
    method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({item_ref:'synthetic-item',...extra}),
  }), f.env, {bankFeedNow:later(minute),bankFeedFetchImpl:fetchImpl,waitUntil(job){ jobs.push(job); }});
  const link = await post('link-token',1,{mode:'reauthorise',request_id:'synthetic-repair-request'});
  assert.equal(link.status,409);
  assert.equal((await link.json()).code,'plaid_update_not_needed');
  assert.equal((await post('catch-up',5,{},{})).status,401);
  // Simulate a pre-upgrade sync that left an older comparison behind.
  f.raw("UPDATE bank_feed_health SET last_attempt_at=?, last_successful_sync_at=?",later(6),later(6));
  f.raw("UPDATE plaid_reconciliation SET provider_retry_not_before=?,due_at=?",later(12),later(360));
  await post('catch-up',11);
  await Promise.all(jobs);
  assert.deepEqual(bank.calls,[]);
  bank.added = [lateDebit];
  const concurrent = await Promise.all([post('catch-up',12),post('catch-up',12)]);
  assert.ok(concurrent.some(r=>r.status===202));
  await Promise.all(jobs);
  await post('catch-up',13);
  await Promise.all(jobs);
  assert.deepEqual(bank.calls,['/accounts/get','/transactions/sync','/accounts/balance/get']);
  assert.equal(saved().state,'match');
  assert.equal(f.first('SELECT refresh_owner FROM bank_feed_items').refresh_owner,'laptop');
});

test('laptop daily rechecks a Plaid gap and clears it only after the missing debit posts', async t => {
  const { f, bank, fetchImpl, saved, opening } = await plaidGap(t);
  f.raw("UPDATE bank_feed_items SET refresh_owner='laptop'");
  const daily = async day => {
    bank.calls.length = 0;
    const response = await f.worker.fetch(new Request('https://brain.invalid/api/bank-feed/sync', {
      method:'POST', headers:{'X-Admin-Key':f.env.ADMIN_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({daily:true,max_items:10}),
    }), f.env, {bankFeedNow:stamp(day),bankFeedFetchImpl:fetchImpl});
    assert.equal(response.status,200);
    const sync = await response.json();
    assert.equal(sync.ran,1);
    assert.equal(sync.items[0].ok,true);
    assert.equal(bank.calls.filter(path => path === '/transactions/sync').length,1);
    return bank.calls.filter(path => path === '/accounts/balance/get').length;
  };
  assert.equal(await daily('03'),1,'a terminal daily sync must compare the still-open gap');
  assert.equal(saved().checked_at,stamp('03'));
  assert.equal(saved().gap_minor,-1000);
  assert.equal(saved().unresolved_gap,1);
  bank.added = [{transaction_id:'delayed-debit',account_id:'synthetic-account',amount:'10.00',iso_currency_code:'USD',
    date:'2026-12-02',pending:false,name:'Synthetic debit'}];
  assert.equal(await daily('04'),1);
  assert.equal(f.first('SELECT SUM(amount_minor) AS amount FROM fin_transactions').amount,1000);
  assert.equal(saved().anchor_json,opening);
  assert.equal(saved().state,'match');
  assert.equal(saved().unresolved_gap,0);
  assert.equal(await bankBalanceCheckReason(f.env),null);
  bank.added = [];
  assert.equal(await daily('05'),0,'a healthy item needs no additional laptop balance request');
});

test('a slow Plaid gap recheck cannot hold the completed laptop sync receipt', async t => {
  const { f, bank, fetchImpl, saved } = await plaidGap(t);
  f.raw("UPDATE bank_feed_items SET refresh_owner='laptop'");
  bank.current = '100.00';
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const ctx = {
    bankFeedNow:stamp('03'), jobs:[],
    waitUntil(job) { this.jobs.push(job); },
    async bankFeedFetchImpl(url) {
      if (new URL(url).pathname === '/accounts/balance/get') {
        entered.resolve();
        await release.promise;
      }
      return fetchImpl(url);
    },
  };
  const call = f.worker.fetch(new Request('https://brain.invalid/api/bank-feed/sync', {
    method:'POST', headers:{'X-Admin-Key':f.env.ADMIN_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({daily:true,max_items:10}),
  }), f.env, ctx);
  await entered.promise;
  const response = await Promise.race([call, new Promise(resolve => setImmediate(resolve))]);
  assert.equal(saved().unresolved_gap,1);
  release.resolve();
  await call;
  await Promise.all(ctx.jobs);
  assert.equal(response?.status,200,'receipt must arrive while the balance read is blocked');
  assert.equal((await response.json()).items[0].ok,true);
  assert.equal(saved().state,'match');
  assert.equal(saved().unresolved_gap,0);
});

test('a partial Plaid sync cannot spend the gap recheck before a same-day terminal retry', async t => {
  const { f, bank, cloud, saved, opening } = await plaidGap(t);
  bank.partial = true;
  assert.equal((await cloud(stamp('03'))).partial,true);
  assert.equal(bank.calls.includes('/accounts/balance/get'),false);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
  bank.partial = false;
  bank.current = '100.00';
  assert.equal((await cloud('2026-12-03T20:00:00.000Z')).ok,true);
  assert.equal(bank.calls.filter(path => path === '/transactions/sync').length,2);
  assert.equal(bank.calls.filter(path => path === '/accounts/balance/get').length,1,'the retry still has its live read');
  assert.equal(saved().anchor_json,opening);
  assert.equal(saved().state,'match');
  assert.equal(await bankBalanceCheckReason(f.env),null);
});

test('a failed Plaid gap recheck uses one request and cannot clear or retry the gap that day', async t => {
  const { f, bank, cloud, saved, opening } = await plaidGap(t);
  bank.unavailable = true;
  assert.equal((await cloud(stamp('03'))).ok,true);
  assert.equal(saved().state,'provider_unavailable');
  assert.equal(saved().unresolved_gap,1);
  bank.unavailable = false;
  assert.equal((await cloud('2026-12-03T20:00:00.000Z')).ok,true);
  assert.equal(bank.calls.filter(path => path === '/transactions/sync').length,2);
  assert.equal(bank.calls.filter(path => path === '/accounts/balance/get').length,1);
  assert.equal(saved().anchor_json,opening);
  assert.equal(await bankBalanceCheckReason(f.env),'tie_out_gap');
});

test('owner coverage keeps cited spending separate from a scoped bank gap and later net match', async t => {
  const {f,row,capture} = await setup(t);
  let day = '02';
  t.mock.method(Date,'now',() => Date.parse(stamp(day)));
  row('opening',2500,'outflow',0,'01');
  await capture('01');
  row('known',500);
  await capture('02',8500);
  f.raw(`INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,basis_state,recorded_at)
    VALUES ('checking','complete','2026-12-01','2026-12-09',?,'owner_stated','confirmed',?)`,stamp(day),stamp(day));
  async function ask(total) {
    const headers = await f.ownerHeaders();
    const start = f.seen.sql.length;
    const response = await f.post('/api/rag/think',{q:'How much did I spend on account ending 1234 this month?'},headers);
    assert.equal(response.status,200);
    const body = await response.json();
    assert.equal(body.ledger.total_minor,total);
    assert.equal(body.citations.reduce((sum,r)=>sum+r.amount_minor,0),total);
    assert.ok(body.answer.split('\n')[0].includes('$'+(total/100).toFixed(2)));
    assert.ok(f.seen.sql.slice(start).some(sql=>sql.includes('bank_balance_checks')));
    assert.doesNotMatch(body.answer,/\b(?:confidence|high|medium|low|refused)\b|\d+\s*%/i);
    assert.ok(!('confidence' in body || 'confidence_text' in body));
    return body;
  }
  const gap = await ask(3000);
  const lead = gap.answer.split('\n').slice(0, 2).join('\n');
  assert.match(lead, /ending 1234.*2026-12-02.*\$85\.00.*\$10\.00 less.*\$95\.00.*unknown/i);
  assert.match(gap.answer,/Coverage:.*Account ending 1234: Off by USD 10\.00 as of 2026-12-02/);
  assert.equal(gap.answer.match(/Off by/g)?.length, 1);
  assert.equal(gap.ledger.complete,false);
  assert.equal(gap.evidence_gate.complete,false);
  assert.match(gap.answer,/Missing or counted twice:.*unknown/i);
  f.control.failOn = /bank_balance_checks/;
  assert.match((await ask(3000)).answer,/comparison could not be read/);
  f.control.failOn = null;
  day = '09';
  row('late',1000);
  await capture(day,8500);
  const recovered = await ask(4000);
  assert.match(recovered.answer,/The totals add up\. The difference is USD 0\.00 as of 2026-12-09.*statement yet.*Matching net balances do not prove every deposit or payment was recorded/);
  assert.doesNotMatch(recovered.answer,/Off by/);
  assert.doesNotMatch(recovered.answer,/less than|more than/);
});

test('a positive difference is directional only while the saved comparison still applies', async t => {
  const {f,row,capture,read} = await setup(t);
  await capture('01');
  row('known',500);
  await capture('02',10500);
  assert.match((await read()).coverage_text, /\$105\.00.*\$10\.00 more.*\$95\.00/);
  row('late',1000);
  const changed = await readBankBalanceChecks(f.env, {owner:true, now:Date.parse(stamp('02'))});
  assert.equal(changed.checks[0].difference, null);
  assert.match(changed.coverage_text, /Checking again.*current difference is unknown/);
  assert.doesNotMatch((await read()).coverage_text, /\$105\.00|\$95\.00/);
});

test('observed spending does not call its own source account excluded', async t => {
  const {f,row,capture} = await setup(t,{provider:'simplefin'});
  t.mock.method(Date,'now',() => Date.parse(stamp('02')));
  await capture('01');
  row('known',500);
  await capture('02',9500);
  f.raw("INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,basis_state,recorded_at) VALUES ('checking','complete','2026-12-01','2026-12-02',?,'owner_stated','confirmed',?)",stamp('02'),stamp('02'));
  const ask = async q => (await f.post('/api/rag/think',{q},await f.ownerHeaders())).json();
  const body = await ask('How much did I spend this month?');
  assert.equal(body.ledger.total_minor,500);
  assert.equal(body.ledger.complete,false);
  assert.match(body.answer,/Bank history:.*1234.*incomplete|Bank history:.*unverified.*1234/);
  assert.doesNotMatch(body.answer,/excluded your account ending 1234/);
  assert.match(body.answer,/Missing or counted twice:.*check.*statements.*1234.*2026-12-01 through 2026-12-02/i);
  assert.doesNotMatch(body.answer,/transactions are missing for/i);
});

test('a top vendor question cites unnamed payments without ranking them as a vendor', async t => {
  const {f,row,capture} = await setup(t,{provider:'simplefin'});
  t.mock.method(Date,'now',() => Date.parse(stamp('02')));
  await capture('01');
  row('known',500);
  row('unknown',900);
  f.raw("UPDATE fin_transactions SET payee='Supply Outlet' WHERE txn_uid='known'");
  await capture('02',8600);
  f.raw("INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,basis_state,recorded_at) VALUES ('checking','complete','2026-12-01','2026-12-02',?,'owner_stated','confirmed',?)",stamp('02'),stamp('02'));
  const body = await (await f.post('/api/rag/think',{q:'Who are my top 10 vendors this month?'},await f.ownerHeaders())).json();
  assert.equal(body.ledger?.total_minor,1400);
  assert.match(body.answer,/vendor names.*missing.*ranking/i);
  assert.match(body.answer,/supply outlet: \$5\.00.*\[2\]/i);
  assert.match(body.answer,/unknown merchant: \$9\.00.*\[1\]/i);
  assert.equal(body.citations.length,2);
  assert.equal(body.ledger.complete,false);
});

test('omitting the scan window uses the bounded snapshot plan at mismatch and recovery', async t => {
  const {f,row,capture} = await setup(t);
  row('opening',2500,'outflow',0,'01');
  await capture('01');
  row('known',500);
  for (const day of ['02','09']) {
    if (day === '09') row('late',1000);
    await capture(day,8500);
    const through = stamp(day).slice(0,10);
    const args = {period_from:'2026-12-01',period_to:through,account_slugs:['checking'],
      sql:`SELECT SUM(amount_minor) AS total FROM txn WHERE account_slug='checking' AND currency='USD'
        AND posted_on BETWEEN '2026-12-01' AND '${through}' AND direction='outflow'`};
    const options = {now:()=>Date.parse(stamp(day))};
    const bounded = await queryMoney(f.env,{...args,from:args.period_from,through},options);
    const start = f.seen.sql.length;
    const result = await queryMoney(f.env,args,options);
    assert.equal(bounded.rows[0].total,day === '02' ? 3000 : 4000);
    assert.deepEqual(result.rows,bounded.rows);
    assert.equal(result.evidence.accounts.length,1);
    assert.deepEqual(result.bank_tie_out,bounded.bank_tie_out);
    // Older SQLite versions compile plans that fail before executing on 3.54.
    // Reserve 512 of the 4096 cursor IDs for compiler and guard expansion.
    const snapshots = f.seen.sql.slice(start).filter(sql=>sql.includes('AS mq_snapshot'));
    assert.ok(snapshots.length);
    for (const sql of new Set(snapshots)) {
      const ops = f.sqlite.prepare('EXPLAIN '+sql).all().filter(r=>/^(Open|SorterOpen|VOpen)/.test(r.opcode));
      assert.ok(ops.length);
      const highest = Math.max(...ops.map(r=>r.p1));
      t.diagnostic('highest guarded cursor '+highest);
      assert.ok(highest < 4096-512, 'snapshot opens cursor '+highest);
    }
  }
});

// Keep the independent bank-history review cases in the existing chain.
import './bank-reviewed-opening.test.mjs';

test('a partial Plaid pull checks again from the last comparable balance without spending the live read', async t => {
  const {f,bank,cloud,saved,opening} = await plaidGap(t);
  bank.partial = true;
  assert.equal((await cloud(stamp('03'))).partial,true);
  assert.deepEqual(bank.calls.filter(path => path.endsWith('/sync')),['/transactions/sync']);
  assert.equal(bank.calls.includes('/accounts/balance/get'),false);
  const held = await readBankBalanceChecks(f.env,{now:Date.parse(stamp('03')),owner:true});
  assert.equal(held.reason,'tie_out_gap');
  assert.equal(held.checks[0].gap_minor,null);
  assert.match(held.coverage_text,/Checking.*USD 10\.00.*2026-12-02.*current difference is unknown/);
  assert.equal(saved().anchor_json,opening);
  bank.partial = false;
  bank.current = '85.00';
  bank.added = [{transaction_id:'new-debit',account_id:'synthetic-account',amount:'5.00',iso_currency_code:'USD',
    date:'2026-12-03',pending:false,name:'Synthetic debit'}];
  assert.equal((await cloud('2026-12-03T20:00:00.000Z')).ok,true);
  assert.equal(bank.calls.filter(path => path.endsWith('/balance/get')).length,1);
  assert.equal(saved().gap_minor,-1000,'the new $5 interval balances but the missing $10 still matters');
  assert.equal(saved().unresolved_gap,1);
  assert.equal(saved().anchor_json,opening);
  bank.added = [{...bank.added[0],transaction_id:'missing-debit',date:'2026-12-02',amount:'10.00'}];
  assert.equal((await cloud(stamp('04'))).ok,true);
  assert.equal(saved().state,'match');
  assert.equal(await bankBalanceCheckReason(f.env),null);
});

for (const provider of ['simplefin','plaid']) {
  test(provider+' keeps an open difference through incomplete and out-of-order balances',async t=>{
    const s = await setup(t,{provider});
    await s.capture('01');
    await s.capture('02',8000);
    assert.equal((await s.read()).checks[0].gap_minor,-2000);
    await s.capture('03',10000,{complete:false,now:'2026-12-03T11:00:00.000Z'});
    const held = await s.read('03');
    assert.equal(held.reason,'tie_out_gap');
    assert.match(held.coverage_text,/Checking.*USD 20\.00.*2026-12-02/);
    await s.capture('03',10000,{now:stamp('03'),balances:[{
      providerAccountId:'synthetic-account',currency:'USD',positionMinor:10000,asOf:stamp('02')}]});
    assert.equal((await s.read('03')).reason,'tie_out_gap');
    assert.equal((await s.read('03')).checks[0].state,'time_unverified');
    assert.equal((await s.capture('04',8000)).accounts,1);
    assert.equal((await s.read('04')).checks[0].gap_minor,-2000);
    s.row('arrived',2000);
    await s.capture('05',8000);
    assert.equal((await s.read('05')).checks[0].state,'net_only');
  });

  for (const scenario of ['duplicate','overwrite','missing']) test(provider+' retains '+scenario+' across a balanced new interval',async t=>{
    const s = await setup(t,{provider});
    await s.capture('01');
    s.row('first',2000);
    await s.capture('02',8000);
    assert.equal((await s.read()).checks[0].state,'net_only');
    if (scenario==='duplicate') s.row('copy',2000);
    if (scenario==='overwrite') s.f.raw("UPDATE fin_transactions SET amount_minor=700, posted_on='2026-12-03' WHERE txn_uid='first'");
    const bank = scenario==='duplicate' ? 8000 : scenario==='overwrite' ? 7300 : 6000;
    const gap = scenario==='duplicate' ? 2000 : -2000;
    await s.capture('03',bank);
    assert.equal((await s.read('03')).checks[0].gap_minor,gap);
    await s.capture('04',bank,{complete:false});
    s.row('next',500,'outflow',0,'05');
    await s.capture('05',bank-500);
    const result = await s.read('05');
    assert.equal(result.checks[0].gap_minor,gap);
    assert.equal(result.reason,'tie_out_gap');
    assert.match(result.coverage_text,/Off by USD 20\.00 as of 2026-12-05/);
  });
}

test('the overview and a scoped answer keep the figure and just one dated difference per account',async t=>{
  const {f,row,capture} = await setup(t);
  await capture('01');
  row('purchase',750);
  await capture('02',7250);
  const now = () => Date.parse(stamp('02'));
  const ask = () => queryMoney(f.env,{sql:'SELECT SUM(amount_minor) AS total FROM fin_transactions',period_end:'2026-12-02'},{now});
  const query = await ask();
  assert.equal(query.rows[0].total,750);
  const overview = await overviewMoney(f.env,{now});
  const line = 'Account ending 1234: Off by USD 20.00 as of 2026-12-02. I’ll recheck your bank balance against the records since 2026-12-01 after the next complete update.';
  for (const result of [query,overview]) {
    assert.equal(result.bank_tie_out.reason,'tie_out_gap');
    assert.ok(result.confidence.percent<90);
    assert.equal(result.bank_tie_out.coverage_text,line);
  }
  assert.equal(overview.coverage_text.split(line).length,2);
  assert.equal((await readBankBalanceChecks(f.env,{owner:true,now:now()})).coverage_text,line);
  const privateRead = await readBankBalanceChecks(f.env,{now:now()});
  assert.match(privateRead.coverage_text,/Off by USD 20\.00 as of 2026-12-02.*Net change checked since 2026-12-01T/);
  await capture('03',7250,{complete:false});
  const partial = await ask();
  assert.equal(partial.rows[0].total,750);
  assert.equal(partial.bank_tie_out.coverage_text,'Account ending 1234: Checking again after the next complete bank update. The last difference was USD 20.00 on 2026-12-02. The current difference is unknown.');
  assert.doesNotMatch(partial.bank_tie_out.coverage_text,/confidence|%|everything else is current/i);
});


async function askOwner(f, q) {
  const response = await f.post('/api/rag/think', { q }, await f.ownerHeaders());
  assert.equal(response.status, 200);
  return response.json();
}

test('connected bank inventory uses bound items and successful updates without exposing a balance', async t => {
  t.mock.method(Date, 'now', () => Date.parse(stamp('19')));
  const { f } = await setup(t);
  f.raw("UPDATE bank_feed_items SET last_synced_at=?, institution_label='Example Bank'", stamp('14'));
  const question = 'Which of my bank accounts are connected?';
  const result = await askOwner(f, question);
  assert.match(result.answer, /Example Bank.*1234.*2026-12-14.*\[1\]/);
  assert.equal(result.citations.length, 1);
  assert.doesNotMatch(result.answer, /\$|%|Confidence:|synthetic-item/);
  f.raw("UPDATE fin_accounts SET external_ref='other'");
  const unbound = await askOwner(f, question);
  assert.match(unbound.answer, /no confirmed bank connections/i);
  assert.doesNotMatch(unbound.answer, /1234|Example Bank/);
});

test('month-to-date cash movement uses posted cents and keeps income and missing history unverified', async t => {
  t.mock.method(Date, 'now', () => Date.parse(stamp('19')));
  const { f, row } = await setup(t, { provider: 'simplefin' });
  row('credit', 2091, 'inflow');
  row('debit', 905);
  row('pending', 1203, 'outflow', 1);
  const question = 'What was my cash flow this month?';
  const result = await askOwner(f, question);
  assert.match(result.answer.split('\n')[0], /\+\$11\.86.*\$20\.91.*\$9\.05.*\[1\].*\[2\]/);
  assert.match(result.answer, /partial month/i);
  assert.match(result.answer, /income.*unverified/i);
  assert.equal(result.ledger.net_minor, 1186);
  assert.equal(result.evidence_gate.complete, false);
  assert.deepEqual(result.citations.map(c => c.amount_minor).sort(), [2091, 905]);
  row('other', 1300);
  const loss = await askOwner(f, question);
  assert.match(loss.answer, /^.*-\$1\.14/);
  assert.equal(loss.ledger.net_minor, -114);
});

test('an exact posted payee answers spend-on when category and history are unverified', async t => {
  t.mock.method(Date, 'now', () => Date.parse(stamp('19')));
  const { f, row } = await setup(t, { provider: 'simplefin' });
  row('utility', 8081);
  row('unnamed', 4500);
  f.raw("UPDATE fin_transactions SET payee='Example Utility' WHERE txn_uid='utility'");
  const question = 'How much did I spend on Example Utility this month?';
  const result = await askOwner(f, question);
  assert.match(result.answer.split('\n')[0], /\$80\.81.*posted debit.*Example Utility.*\[1\]/i);
  assert.equal(result.citations[0].amount_minor, 8081);
  assert.match(result.answer, /history is unverified/i);
  assert.equal(result.evidence_gate.complete, false);
  f.raw("UPDATE fin_transactions SET payee=NULL,description='Example Utility' WHERE txn_uid='utility'");
  const memo = await askOwner(f, question);
  assert.equal(memo.gaps[0].reason, 'coverage_review_required');
  assert.doesNotMatch(memo.answer.split('\n')[0], /\$80\.81/);
});

test('monthly missing-date answer preserves the effective difference and dates a stale comparison', async t => {
  t.mock.method(Date, 'now', () => Date.parse(stamp('19')));
  const { f, capture, row } = await setup(t);
  const question = 'Are any bank transactions or dates missing this month?';
  await capture('01');
  await capture('14');
  f.raw('UPDATE bank_feed_items SET last_synced_at=?', stamp('13'));
  const stale = await askOwner(f, question);
  assert.match(stale.answer, /1234.*out of date.*2026-12-14.*2026-12-13.*\[1\]/i);
  await capture('19', 8999);
  const gap = await askOwner(f, question);
  assert.match(gap.answer, /Off by USD 10\.01 as of 2026-12-19.*\[1\]/);
  assert.match(gap.answer, /which.*missing/i);
  row('late', 1001);
  const changed = await askOwner(f, question);
  assert.match(changed.answer, /current difference is unknown/i);
  assert.doesNotMatch(changed.answer, /Off by|less than the expected/i);
});

test('freshness question uses one owner status per source and keeps the stale bank visible', async t => {
  t.mock.method(Date, 'now', () => Date.parse(stamp('19')));
  const { f, capture } = await setup(t);
  await capture('01');
  await capture('14');
  for (const [name, kind, day] of [['mail','gmail','19'], ['files','drive','04'], ['orders','custom_api','18']]) {
    f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES (?,?,'ready',?,?,?,86400)",
      name, kind, stamp('01'), stamp(day), stamp(day));
  }
  f.raw("UPDATE sources SET stale_reason='AUTH_EXPIRED' WHERE name='files'");
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  const result = await askOwner(f, 'What data is missing or out of date in my Brain?');
  assert.equal(result.answer_contract.kind, 'status');
  assert.match(result.answer, /^- Gmail is up to date\. Last good load today at 5:00 AM\.$/m);
  assert.match(result.answer, /^- Google Drive needs you to sign in again\. Nothing that came in after Friday, December 4 at 5:00 AM \(15 days ago\) is here\.$/m);
  assert.match(result.answer, /^- Business data \(orders\) is up to date\. Last good load yesterday at 5:00 AM\.$/m);
  assert.match(result.answer, /^- Your bank: last balance from the bank Monday, December 14 at 5:00 AM \(5 days ago\)\..*ending 1234/m);
  assert.match(result.answer, /^2 things need you\. Start with this one: Your bank had no good check for more than 2 days\..*After that: sign in to Google again\./m);
  assert.doesNotMatch(result.answer, /AUTH_EXPIRED|CHECK_OK|Confidence:|\d+%/);
  assert.equal(result.evidence_gate.complete, false);
});
