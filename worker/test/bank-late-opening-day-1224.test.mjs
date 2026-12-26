// A payment dated the opening day can be listed after the opening balance was
// read, although that balance already held it. The saved data looks the same when
// an entry is missing or came in twice, so the difference stays open, with a
// sentence that says what is likely and asks for nothing. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { encryptAccessReference } from '../src/lib/bank-feed.js';
import { runPlaidFeedSlice, runPlaidMaintenance } from '../src/lib/plaid-bank-feed.js';
import { bankBalanceCheckReason, readBankBalanceChecks, reviewBankOpening } from '../src/lib/bank-balance-tie-out.js';
import { queryMoney } from '../src/lib/money-query.js';

const at = (day, time = '13:00') => `2026-12-${day}T${time}:00.000Z`;
const pay = (id, amount, day, extra = {}) => ({ transaction_id:id, account_id:'synthetic-account', amount,
  iso_currency_code:'USD', date:'2026-12-' + day, pending:false, name:'Synthetic ' + id, ...extra });
const LATE = pay('late', 120, '15');

async function bank(t, { type = 'depository', subtype = 'checking', zone = 'UTC' } = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('endpoint contact forbidden'); });
  const f = await createProductFixture({ env:{ BANK_FEED_PROVIDER:'plaid', BANK_FEED_ENV:'production', BRAIN_TIMEZONE:zone,
    BANK_FEED_CLIENT_ID:'synthetic-client', BANK_FEED_SECRET:randomBytes(16).toString('hex'),
    BANK_FEED_WRAPPING_KEY_V2:'v2.' + randomBytes(32).toString('base64url') } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const sealed = await encryptAccessReference(f.env, randomBytes(18).toString('hex'));
  f.raw(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at)
    VALUES ('synthetic-item',?,?,?,'production','connected',?)`, sealed.ciphertext, sealed.iv, sealed.keyVersion, at('14'));
  f.raw(`INSERT INTO plaid_account_entity_assignments
    (item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('synthetic-item','synthetic-account',?,'owner-business',?,?,?,?)`, 'acct_' + 'a'.repeat(32), at('14'), at('14'), at('14'), at('14'));
  const saved = () => f.first('SELECT * FROM bank_balance_checks');
  let now;
  // An older version saved only the net of the opening day.
  const older = () => f.raw("UPDATE bank_balance_checks SET anchor_json=json_remove(anchor_json,'$.openingRows','$.lateOpening')");
  const pull = async (day, balance, added = [], { removed = [], modified = [], time, daily = true } = {}) => {
    now = at(day, time);
    f.raw("UPDATE plaid_reconciliation SET state='pending',due_at=?,provider_retry_not_before=NULL", now);
    const result = await (daily ? runPlaidMaintenance : runPlaidFeedSlice)(f.env, { now, daily, actor:'cloud', fetchImpl:async url =>
      new URL(String(url)).pathname === '/transactions/sync'
        ? Response.json({ added, modified, removed:removed.map(transaction_id => ({ transaction_id })), has_more:false,
          next_cursor:'synthetic-cursor-' + now, transactions_update_status:'HISTORICAL_UPDATE_COMPLETE' })
        : Response.json({ accounts:[{ account_id:'synthetic-account', name:'Synthetic checking', type, subtype, mask:'1234',
          balances:{ current:balance, iso_currency_code:'USD' } }] }) });
    assert.equal((result.sync || result).items[0]?.ok, true, 'the bank was read');
    const row = saved();
    return row.unresolved_gap ? row.gap_minor : row.state === 'match' ? 0 : row.state;
  };
  // Every pull checks the total that an answer gives, so the money never moves.
  const spent = async () => {
    const { rows } = await queryMoney(f.env, { sql:"SELECT SUM(amount_minor) AS spent, COUNT(*) AS n FROM fin_transactions WHERE direction='outflow' AND pending=0 AND removed_at IS NULL",
      period_end:'2026-12-31' }, { now:() => Date.parse(now) });
    return [Number(rows[0]?.spent ?? 0), Number(rows[0]?.n ?? 0)];
  };
  const read = async owner => readBankBalanceChecks(f.env, { now:Date.parse(now) + 60_000, owner });
  const review = options => reviewBankOpening(f.env, { kind:'bank_opening', account_slug:saved().account_slug, ...options });
  return { f, pull, saved, older, spent, read, review };
}

const LIKELY = /Your bank listed exactly this amount for 2026-12-15 after I had read the opening balance, so that balance may already include it\. A missing or repeated entry would look the same, so I’m keeping this open\. Compare that day with your bank\. This note can stay even when that day is right\./;
// steps: [day, balance, added, options]. Every later day must keep this difference.
async function staysOpen(t, name, steps, gap, { bank:options, older, likely = false } = {}) {
  const s = await bank(t, options);
  let last, comparable = 0;
  for (const [day, balance, added, extra] of steps) {
    last = await s.pull(day, balance, added, extra);
    if (older) s.older();
    if (last !== 'opening_required') comparable++;
  }
  assert.ok(comparable >= 3, name + ': several later days were compared');
  assert.equal(last, gap, name);
  assert.equal(await bankBalanceCheckReason(s.f.env), 'tie_out_gap', name);
  const { checks, reason } = await s.read(true);
  assert.equal(reason, 'tie_out_gap', name);
  assert.match(checks[0].text, /Off by USD/, name);
  assert.doesNotMatch(checks[0].text, /The totals add up|Based on your review/, name);
  if (likely !== null) (likely ? assert.match : assert.doesNotMatch)(checks[0].text, LIKELY, name);
  // The owner is never sent to a review that this bank link does not have.
  assert.doesNotMatch(checks[0].text, /ask me|review/, name);
  assert.equal((await s.review({ dry_run:true })).blocked, true, name);
  return s;
}
const quiet = balance => ['17', '18', '19', '23'].map(day => [day, balance, []]);

test('a late opening-day payment stays open and says what is likely', async t => {
  for (const older of [false, true]) {
    const s = await staysOpen(t, 'a payment', [['15', 1000, []], ['16', 1000, [LATE]], ['17', 970, [pay('later', 30, '17')]], ...quiet(970).slice(1)], 12000, { older, likely:true });
    assert.deepEqual(await s.spent(), [15000, 2]);
    // Another fault after it always shows.
    assert.equal(await s.pull('24', 925), 7500);
    assert.doesNotMatch((await s.read(true)).checks[0].text, LIKELY);
    await staysOpen(t, 'beside a known row', [['15', 1000, [pay('known', 25, '15')]], ['16', 1000, [LATE]], ...quiet(1000)], 12000, { older, likely:true });
  }
  await staysOpen(t, 'a card purchase', [['15', 500, []], ['16', 500, [pay('late', 40, '15')]], ...quiet(500)], 4000, { likely:true, bank:{ type:'credit', subtype:'credit card' } });
  await staysOpen(t, 'a payment and a deposit', [['15', 1000, []], ['16', 1000, [LATE, pay('deposit', -50, '15')]], ...quiet(1000)], 7000, { likely:true });
  await staysOpen(t, 'six rows', [['15', 1000, []], ['16', 1000, [10, 11, 12, 13, 14, 15].map(n => pay('late' + n, n, '15'))], ...quiet(1000)], 7500, { likely:true });
});

test('no answer of the owner closes a difference of this bank link', async t => {
  const s = await bank(t);
  await s.pull('15', 1000);
  await s.pull('16', 1000, [LATE]);
  const before = { ...s.saved() };
  for (const options of [{ dry_run:true }, { dry_run:false, approve:'0'.repeat(64), statement:"That's right" }])
    assert.deepEqual([(await s.review(options)).saved, (await s.review(options)).blocked], [false, true]);
  assert.deepEqual({ ...s.saved() }, before);
  assert.equal(await s.pull('17', 1000), 12000);
  // The balance moves later, so the books agree. A deposit that then never reaches the list still shows.
  for (const day of ['18', '19']) assert.equal(await s.pull(day, 880), 0);
  for (const day of ['20', '21']) assert.equal(await s.pull(day, 1000), 12000);
  assert.equal(await bankBalanceCheckReason(s.f.env), 'tie_out_gap');
});

test('a payment that is stored twice in other pieces, on another day or with another amount stays open', async t => {
  const second = pay('second', 120, '15');
  for (const older of [false, true]) {
    await staysOpen(t, 'two rows, then their sum', [['15', 1000, [pay('a', 70, '15'), pay('b', 50, '15')]], ['16', 1000, [second]], ...quiet(1000)], 12000, { older, likely:true });
    await staysOpen(t, 'the sum, then two rows', [['15', 1000, [LATE]], ['16', 1000, [pay('a', 70, '15'), pay('b', 50, '15')]], ...quiet(1000)], 12000, { older, likely:true });
    await staysOpen(t, 'a payment and a refund, then their net', [['15', 1000, [pay('a', 200, '15'), pay('b', -80, '15')]], ['16', 1000, [second]], ...quiet(1000)], 12000, { older, likely:null });
    await staysOpen(t, 'six days apart', [['15', 1000, [pay('a', 120, '09')]], ['16', 1000, [second]], ...quiet(1000)], 12000, { older, likely:true });
    await staysOpen(t, 'the first posting had another amount', [['15', 1000, [pay('a', 100, '15')]], ['16', 1000, [second]], ...quiet(1000)], 12000, { older, likely:true });
  }
  await staysOpen(t, 'a second id for a later payment that matched', [['15', 1000, []], ['16', 970, [pay('x', 30, '16')]], ['17', 970, []],
    ['21', 850, [pay('a', 120, '21')]], ['22', 850, []], ['23', 850, [second]], ['24', 850, []], ['25', 850, []]], 12000, { likely:null });
  await staysOpen(t, 'a hold that posts twice', [['15', 1000, [pay('h', 100, '15', { pending:true })]],
    ['16', 1000, [{ ...second, pending_transaction_id:'h' }, pay('c', 100, '15')], { removed:['h'] }], ...quiet(1000)], 22000, { likely:true });
});

test('a missing refund, deposit or payment of the same amount is never closed by waiting', async t => {
  await staysOpen(t, 'a refund', [['15', 1000, []], ['16', 1000, [LATE]], ...quiet(1000)], 12000, { likely:true });
  await staysOpen(t, 'a payment', [['15', 1000, []], ['16', 1000, [pay('late', -120, '15')]], ...quiet(1000)], -12000, { likely:true });
  await staysOpen(t, 'a deposit beside two late rows', [['15', 1000, []], ['16', 1000, [pay('a', 200, '15'), pay('b', -80, '15')]], ...quiet(1000)], 12000, { likely:true });
});

test('a balance of the opening evening or the local day that speaks against it is respected', async t => {
  await staysOpen(t, 'the balance moved the same evening', [['15', 1000, []], ['15', 850, [], { time:'23:00', daily:false }],
    ['16', 970, [LATE, pay('e', 30, '16')]], ...quiet(970)], 12000);
  const time = { time:'05:09' };
  await staysOpen(t, 'dated after the opening on the clock of the owner', [['16', 1000, [], time], ['17', 1000, [pay('a', 120, '16')], time],
    ...['18', '19', '23'].map(day => [day, 1000, [], time])], 12000, { bank:{ zone:'America/Phoenix' } });
});

test('a balance that the bank updates late clears its difference by itself', async t => {
  const s = await bank(t);
  await s.pull('15', 1000);
  for (const day of ['16', '17']) assert.equal(await s.pull(day, 1000, day === '16' ? [LATE] : []), 12000);
  for (const day of ['18', '19', '23']) assert.equal(await s.pull(day, 880), 0);
  const midnight = await bank(t);
  await midnight.pull('15', 1000, [], { time:'23:50' });
  assert.equal(await midnight.pull('16', 1000, [LATE], { time:'23:57' }), 12000);
  assert.equal(await midnight.pull('17', 1000, [], { time:'00:07' }), 12000);
  for (const day of ['18', '19']) assert.equal(await midnight.pull(day, 880), 0);
});

test('an opening-day entry that the bank withdraws is not read as a late one', async t => {
  const out = pay('out', 50, '15'), back = pay('back', -50, '15');
  for (const older of [false, true]) {
    for (const [name, opening, removed, gap] of [['the payment', [out, back], 'out', -5000], ['the deposit', [out, back], 'back', 5000],
      ['one of two', [LATE, pay('other', 25, '15')], 'late', -12000], ['the first rows equal the saved net', [pay('b', 30, '15'), pay('c', -30, '15'), LATE], 'late', -12000]]) {
      const s = await staysOpen(t, name, [['15', 1000, opening], ['16', 1000, [], { removed:[removed] }], ...quiet(1000)], gap, { older });
      assert.doesNotMatch((await s.read(true)).checks[0].text, /listed|stored twice/, name);
    }
  }
});

test('a payment that could be stored twice says so', async t => {
  const cases = {
    'listed at the opening too':[[LATE], [pay('again', 120, '15')]],
    'listed twice late':[[], [LATE, pay('again', 120, '15')]],
    'three days before':[[pay('again', 120, '12')], [LATE]],
  };
  for (const [name, [first, second]] of Object.entries(cases)) for (const older of [false, true]) {
    const s = await staysOpen(t, name, [['15', 1000, first], ['16', 1000, second], ...quiet(1000)], name === 'listed twice late' ? 24000 : 12000, { older });
    assert.match((await s.read(true)).checks[0].text, /could be stored twice/, name);
  }
  // The other way round: the real payment is listed the next day.
  await staysOpen(t, 'the next day', [['15', 1000, []], ['16', 880, [LATE, pay('again', 120, '16')]], ...quiet(880)], 12000);
});

test('a late payment that moved the balance after the opening never explains a later difference', async t => {
  for (const old of [false, true]) {
    const s = await bank(t);
    await s.pull('15', 1000);
    assert.equal(await s.pull('16', 880, [LATE]), 0);
    if (old) s.older();
    // Later a deposit of the same amount reaches the balance but never the list.
    for (const day of ['19', '20', '21', '23']) assert.equal(await s.pull(day, 1000), 12000, day);
    assert.equal((await s.read(true)).reason, 'tie_out_gap');
  }
});

test('a hold that equals the difference is the only reason that is named', async t => {
  const s = await bank(t);
  await s.pull('15', 1000);
  await s.pull('16', 1000, [LATE, pay('hold', -120, '16', { pending:true })]);
  assert.equal(await s.pull('17', 1000), 12000);
  const { text } = (await s.read(true)).checks[0];
  assert.match(text, /Pending holds may explain the difference\./);
  assert.doesNotMatch(text, /listed|stored twice/);
});
