// The comparison with the bank runs once per UTC day, and the bank is read again
// several times that day. A later read that finds the same balance and postings
// must keep the comparison. Any real change must end it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { runPlaidFeedSlice, runPlaidMaintenance } from '../src/lib/plaid-bank-feed.js';
import { readBankBalanceChecks, recordBankBalanceCheck } from '../src/lib/bank-balance-tie-out.js';

const at = (day, time = '01:00') => `2026-12-${day}T${time}:00.000Z`;
const CHANGED = /The posted ledger comparison is unavailable or has changed since the bank check\./;

test('a timestamp refresh preserves a loan comparison but cannot hide missing history', async t => {
  const f = book(t);
  f.account('home', { kind: 'loan' });
  f.connection('home');
  f.row('home', 3000, { day: '2026-10-10', direction: 'inflow' });
  for (const day of ['2026-11-13', '2026-11-14']) {
    const now = day + 'T17:00:00.000Z';
    f.snapshot('home', day, 90000);
    await recordBankBalanceCheck(f.env, { itemRef: 'home', provider: 'plaid', now,
      balances: [{ providerAccountId: 'synthetic', asOf: now, currency: 'USD', positionMinor: -90000 }] });
  }
  const read = () => readBankBalanceChecks(f.env, { now: NOW, owner: true });
  assert.equal(f.db.prepare('SELECT state FROM bank_balance_checks').get().state, 'match');
  const first = (await read()).checks[0];
  assert.equal(first.state, 'net_only'); // No independent statement review.
  assert.equal(f.run("UPDATE fin_balance_snapshots SET recorded_at='2026-11-14T17:30:00Z' WHERE as_of_date='2026-11-14'").changes, 1);
  assert.deepEqual((await read()).checks[0], first);
  assert.equal(f.run("DELETE FROM fin_transactions WHERE account_slug='home'").changes, 1);
  const lost = await read();
  assert.equal(lost.checks[0].state, 'ledger_unverified');
  assert.equal(lost.reason, 'tie_out_gap');
});

const debit = (id, amount, date, name = 'Synthetic payment') => ({ transaction_id:id, account_id:'synthetic-account',
  amount, iso_currency_code:'USD', date, pending:false, name });

// One checking account behind the real bank maintenance, with only the bank's
// answers made up. On day 02 one payment is posted and the balances agree.
async function comparedOnDay02(t, { live = '90.00', saved = '90.00' } = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('endpoint contact forbidden'); });
  const f = await createProductFixture({ env:{ BANK_FEED_PROVIDER:'plaid', BANK_FEED_ENV:'production', BRAIN_TIMEZONE:'UTC',
    BANK_FEED_CLIENT_ID:'synthetic-client', BANK_FEED_SECRET:randomBytes(16).toString('hex'),
    BANK_FEED_WRAPPING_KEY_V2:'v2.' + randomBytes(32).toString('base64url') } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const sealed = await encryptAccessReference(f.env, randomBytes(18).toString('hex'));
  f.raw(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at)
    VALUES ('synthetic-item',?,?,?,'production','connected',?)`, sealed.ciphertext, sealed.iv, sealed.keyVersion, at('01'));
  f.raw(`INSERT INTO plaid_account_entity_assignments
    (item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('synthetic-item','synthetic-account',?,'owner-business',?,?,?,?)`, 'acct_' + 'a'.repeat(32), at('01'), at('01'), at('01'), at('01'));
  const bank = { live:'100.00', saved:'100.00', added:[], modified:[], removed:[], liveReads:0 };
  const fetchImpl = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/accounts/get' || path === '/accounts/balance/get') {
      if (path === '/accounts/balance/get') bank.liveReads++;
      return Response.json({ accounts:[{ account_id:'synthetic-account', name:'Synthetic checking', type:'depository',
        subtype:'checking', mask:'1234', balances:{ current:path === '/accounts/get' ? bank.saved : bank.live, iso_currency_code:'USD' } }] });
    }
    if (path === '/transactions/sync') {
      const { added, modified, removed } = bank;
      Object.assign(bank, { added:[], modified:[], removed:[] });
      return Response.json({ added, modified, removed, has_more:false, next_cursor:'synthetic-cursor',
        transactions_update_status:'HISTORICAL_UPDATE_COMPLETE' });
    }
    throw Error('unexpected synthetic endpoint');
  };
  // The regular read in the cloud, or the one that a computer asks for.
  const sync = async (now, run = runPlaidMaintenance) => {
    f.raw("UPDATE plaid_reconciliation SET state='pending',due_at=?,provider_retry_not_before=NULL", now);
    const result = await run(f.env, { now, actor:'cloud', fetchImpl });
    assert.equal((result.sync || result).items[0]?.ok, true, 'the bank was read');
  };
  const read = async now => (await readBankBalanceChecks(f.env, { now:Date.parse(now) })).checks[0];
  const balanceStamp = () => f.first('SELECT recorded_at FROM fin_balance_snapshots ORDER BY as_of_date DESC LIMIT 1').recorded_at;
  const money = () => f.first(`SELECT bank_position_minor,computed_position_minor,gap_minor,as_of FROM bank_balance_checks`);
  await sync(at('01'));
  Object.assign(bank, { live, saved, added:[debit('rent', '10.00', '2026-12-02')] });
  await sync(at('02'));
  bank.liveReads = 0;
  return { f, bank, sync, read, money, balanceStamp };
}

test('later bank checks on the same day keep the comparison when nothing changed', async t => {
  const s = await comparedOnDay02(t);
  const first = await s.read(at('02')), money = s.money(), stamp = s.balanceStamp();
  assert.equal(first.state, 'net_only');
  assert.match(first.text, /The totals add up\. The difference is USD 0\.00 as of 2026-12-02\./);
  for (const time of ['07:00', '13:00', '19:00']) {
    await s.sync(at('02', time));
    assert.notEqual(s.balanceStamp(), stamp, 'the bank check stamped the same balance again');
    const later = await s.read(at('02', time));
    assert.doesNotMatch(later.text, CHANGED, `at ${time}`);
    assert.equal(later.state, 'net_only');
    assert.equal(later.text, first.text);
  }
  assert.equal(s.bank.liveReads, 0, 'no second comparison that day');
  assert.deepEqual(s.money(), money, 'the compared amounts are the same');
});

test('an open difference stays known when a later check finds the same balance', async t => {
  const s = await comparedOnDay02(t, { live:'85.00' });
  assert.match((await s.read(at('02'))).text, /Off by USD 5\.00 as of 2026-12-02/);
  // The two catch-up comparisons of the day are used first.
  for (const time of ['01:05', '01:20', '07:00', '13:00']) await s.sync(at('02', time));
  assert.equal(s.bank.liveReads, 2);
  const later = await s.read(at('02', '13:00'));
  assert.equal(later.state, 'gap');
  assert.match(later.text, /Off by USD 5\.00 as of 2026-12-02/);
});

test('another balance on the same day ends the comparison', async t => {
  for (const saved of ['90.01', '89.99', '-90.00', '0.00']) {
    const s = await comparedOnDay02(t);
    s.bank.saved = saved;
    await s.sync(at('02', '07:00'));
    const later = await s.read(at('02', '07:00'));
    assert.equal(later.state, 'ledger_unverified', saved);
    assert.match(later.text, CHANGED);
  }
  // Every other part of the saved balance that the comparison reads.
  for (const change of ["currency='EUR'", "basis_state='proposed'", 'provider_position_minor=8999', "as_of_date='2026-12-01'"]) {
    const s = await comparedOnDay02(t);
    s.f.raw("DELETE FROM fin_balance_snapshots WHERE as_of_date='2026-12-01'");
    s.f.raw(`UPDATE fin_balance_snapshots SET ${change}`);
    assert.equal((await s.read(at('02', '07:00'))).state, 'ledger_unverified', change);
  }
  const s = await comparedOnDay02(t);
  s.f.raw("DELETE FROM fin_balance_snapshots WHERE as_of_date='2026-12-02'");
  assert.equal((await s.read(at('02', '07:00'))).state, 'ledger_unverified', 'a removed balance');
});

test('a new, changed or removed posting ends the comparison', async t => {
  const changes = {
    'new posting':{ added:[debit('late', '1.00', '2026-12-02')] },
    // Two new postings that cancel each other leave every total as it was.
    'new payment and refund':{ added:[debit('late', '1.00', '2026-12-02'), debit('refund', '-1.00', '2026-12-02')] },
    'new hold':{ added:[{ ...debit('hold', '1.00', '2026-12-02'), pending:true }] },
    'another amount':{ modified:[debit('rent', '10.01', '2026-12-02')] },
    'another direction':{ modified:[debit('rent', '-10.00', '2026-12-02')] },
    'another day':{ modified:[debit('rent', '10.00', '2026-12-01')] },
    'pending again':{ modified:[{ ...debit('rent', '10.00', '2026-12-02'), pending:true }] },
    removed:{ removed:[{ transaction_id:'rent' }] },
    'removed and listed anew':{ removed:[{ transaction_id:'rent' }], added:[debit('rent-again', '10.00', '2026-12-02')] },
  };
  for (const [name, change] of Object.entries(changes)) {
    const s = await comparedOnDay02(t);
    Object.assign(s.bank, change);
    await s.sync(at('02', '07:00'));
    const later = await s.read(at('02', '07:00'));
    assert.equal(later.state, 'ledger_unverified', name);
    assert.match(later.text, CHANGED, name);
  }
});

test('a posting listed again with only another description keeps the comparison', async t => {
  const s = await comparedOnDay02(t);
  s.bank.modified = [debit('rent', '10.00', '2026-12-02', 'Synthetic rent')];
  await s.sync(at('02', '07:00'));
  assert.deepEqual({ ...s.f.first('SELECT description,recorded_at FROM fin_transactions') },
    { description:'Synthetic rent', recorded_at:at('02', '07:00') });
  assert.equal((await s.read(at('02', '07:00'))).state, 'net_only');
});

test('on a new day the old comparison lasts until the balance moves or the new comparison runs', async t => {
  const s = await comparedOnDay02(t);
  // A computer can read the bank before the cloud makes the comparison of the day.
  await s.sync(at('03', '00:10'), runPlaidFeedSlice);
  assert.equal(s.f.first("SELECT COUNT(*) AS n FROM fin_balance_snapshots WHERE as_of_date='2026-12-03'").n, 1);
  assert.equal((await s.read(at('03', '00:10'))).state, 'net_only');
  assert.equal((await s.read(at('03', '01:01'))).state, 'stale', 'never longer than a day');

  s.bank.saved = s.bank.live = '80.00'; // The bank moved and lists no posting for it.
  await s.sync(at('03', '00:20'), runPlaidFeedSlice);
  const moved = await s.read(at('03', '00:20'));
  assert.equal(moved.state, 'ledger_unverified', 'yesterday\'s match does not stand beside another balance');
  assert.match(moved.text, CHANGED);
  assert.equal(s.bank.liveReads, 0);

  // The compared day's own balance still counts after a later one was saved.
  s.bank.saved = s.bank.live = '90.00';
  await s.sync(at('03', '00:30'), runPlaidFeedSlice);
  assert.equal((await s.read(at('03', '00:30'))).state, 'net_only');
  s.f.raw("UPDATE fin_balance_snapshots SET current_minor=8000 WHERE as_of_date='2026-12-02'");
  assert.equal((await s.read(at('03', '00:30'))).state, 'ledger_unverified');

  s.bank.saved = s.bank.live = '80.00';
  await s.sync(at('03', '00:40'));
  assert.equal(s.bank.liveReads, 1, 'the new day has its own comparison');
  assert.match((await s.read(at('03', '00:40'))).text, /Off by USD 10\.00 as of 2026-12-03/);
});

test('a balance saved after the comparison cannot borrow its agreement', async t => {
  const s = await comparedOnDay02(t);
  const compare = now => recordBankBalanceCheck(s.f.env, { itemRef:'synthetic-item', provider:'plaid', now,
    balances:[{ providerAccountId:'synthetic-account', currency:'USD', positionMinor:9000, asOf:now }] });
  // The comparison ran while yesterday's balance, USD 100.00, was the newest one saved.
  s.f.raw("DELETE FROM fin_balance_snapshots WHERE as_of_date='2026-12-02'");
  await compare(at('02', '02:00'));
  assert.equal((await s.read(at('02', '02:00'))).state, 'net_only');
  // Today's balance arrives with yesterday's amount. The bank said USD 90.00.
  s.bank.saved = '100.00';
  await s.sync(at('02', '07:00'));
  assert.equal((await s.read(at('02', '07:00'))).state, 'ledger_unverified');
  await compare(at('02', '08:00'));
  assert.match((await s.read(at('02', '08:00'))).text, /Off by USD 10.00/, 'a new comparison finds the difference');
});

test('a comparison saved before this version stays valid until something changes', async t => {
  const s = await comparedOnDay02(t);
  const all = sql => s.f.sqlite.prepare(sql).all().map(row => ({ ...row }));
  const rows = all('SELECT id,posted_on,amount_minor,direction,currency,pending,basis_state,recorded_at FROM fin_transactions ORDER BY id');
  const [balance] = all(`SELECT id,as_of_date,current_minor,provider_position_minor,currency,basis_state,recorded_at
    FROM fin_balance_snapshots ORDER BY as_of_date DESC LIMIT 1`);
  s.f.raw('UPDATE bank_balance_checks SET ledger_fingerprint=?',
    createHash('sha256').update(JSON.stringify({ rows, balance })).digest('hex'));
  assert.equal((await s.read(at('02', '02:00'))).state, 'net_only', 'an update alone changes no balance');
  await s.sync(at('03', '00:10'), runPlaidFeedSlice);
  assert.equal((await s.read(at('03', '00:10'))).state, 'net_only');
  s.f.raw("UPDATE fin_balance_snapshots SET current_minor=8999 WHERE as_of_date='2026-12-03'");
  assert.equal((await s.read(at('03', '00:10'))).state, 'ledger_unverified', 'another balance on a later day');
  s.f.raw('UPDATE fin_balance_snapshots SET current_minor=9000');
  s.f.raw("UPDATE fin_balance_snapshots SET current_minor=8999 WHERE as_of_date='2026-12-02'");
  assert.equal((await s.read(at('03', '00:10'))).state, 'ledger_unverified', 'another balance on the compared day');
});
