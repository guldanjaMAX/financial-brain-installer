import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { recordBankBalanceCheck, readBankBalanceChecks, bankBalanceCheckReason, helpBankTieOutStatus } from '../src/lib/bank-balance-tie-out.js';

function loan(t, kind = 'loan') {
  const f = book(t);
  f.account('home', { kind });
  f.connection('home');
  const record = async (day, positionMinor) => {
    const now = '2026-11-' + day + 'T17:00:00.000Z';
    await recordBankBalanceCheck(f.env, { itemRef: 'home', provider: 'plaid', now,
      balances: [{ providerAccountId: 'synthetic', asOf: now, currency: 'USD', positionMinor }] });
    const saved = f.db.prepare('SELECT * FROM bank_balance_checks').get();
    assert.equal(saved.checked_at, now);
    assert.equal(saved.bank_position_minor, positionMinor);
    return saved;
  };
  return { ...f, record, read: owner => readBankBalanceChecks(f.env, { now: NOW, owner }) };
}

test('a mortgage with only balances has nothing to compare, even after a payment', async t => {
  const f = loan(t);
  f.account('cash');
  f.row('cash', 12500, { day: '2026-11-13', memo: 'Mortgage payment' });
  for (const [day, amount] of [[12, -90000], [13, -80000], [14, -80000]]) {
    const saved = await f.record(day, amount);
    assert.equal(saved.unresolved_gap, 0);
    assert.equal(saved.gap_minor, null);
    if (day === 12) continue;
    for (const owner of [true, false]) {
      const { checks, reason, checkup_lines } = await f.read(owner);
      assert.equal(checks[0].state, 'empty');
      assert.match(checks[0].text, /nothing to compare/);
      assert.doesNotMatch(checks[0].text, /matches|off by/i);
      assert.equal(checks[0].gap_minor, null);
      assert.equal(reason, null);
      assert.deepEqual(checkup_lines, []);
    }
    assert.equal(await bankBalanceCheckReason(f.env), null);
    assert.equal(await helpBankTieOutStatus(f.env, { now: NOW }), 'unavailable');
  }
});

for (const loss of ['removed', 'gone']) test('prior loan history cannot become empty: ' + loss, async t => {
  const f = loan(t);
  f.row('home', 10000, { day: '2026-10-10', direction: 'inflow' });
  await f.record(12, -90000);
  assert.equal((await f.record(13, -90000)).state, 'match');
  const change = loss === 'removed' ? "UPDATE fin_transactions SET removal_reason='source_removed',removed_at='2026-11-14T10:00:00Z'" : 'DELETE FROM fin_transactions';
  assert.equal(f.run(change).changes, 1);
  assert.equal((await f.record(14, -80000)).gap_minor, 10000);
  assert.equal((await f.read(true)).reason, 'tie_out_gap');
  assert.equal(await bankBalanceCheckReason(f.env), 'tie_out_gap');
});

test('a one cent checking fault still opens a bank difference', async t => {
  const f = loan(t, 'checking');
  await f.record(13, 10000);
  assert.equal((await f.record(14, 10001)).gap_minor, 1);
  const check = (await f.read(true)).checks[0];
  assert.equal(check.state, 'gap');
  assert.match(check.text, /Off by USD 0.01/);
});

test('the first balance and an old saved false difference both read as empty', async t => {
  const f = loan(t);
  await f.record(13, -90000);
  const first = await f.read(true);
  assert.equal(first.checks[0].state, 'empty');
  assert.equal(f.run(`UPDATE bank_balance_checks SET state='gap',unresolved_gap=1,
    bank_position_minor=-85000,computed_position_minor=-90000,gap_minor=5000`).changes, 1);
  const old = await f.read(true);
  assert.equal(old.checks[0].state, 'empty');
  assert.equal(old.reason, null);
  assert.equal(await bankBalanceCheckReason(f.env), null);
  const next = await f.record(14, -84000);
  assert.equal(next.unresolved_gap, 0);
  assert.equal(next.gap_minor, null);
});

test('lost history is still a warning even if the bank balance did not move', async t => {
  const f = loan(t);
  f.row('home', 3000, { day: '2026-10-10', direction: 'inflow' });
  await f.record(13, -90000);
  assert.equal(f.run('DELETE FROM fin_transactions').changes, 1);
  assert.equal((await f.read(true)).reason, 'tie_out_gap');
  await f.record(14, -90000);
  const read = await f.read(true);
  assert.equal(read.checks[0].state, 'ledger_unverified');
  assert.equal(read.reason, 'tie_out_gap');
});

test('a balance-only loan cannot hide a checking gap on the same book', async t => {
  const f = loan(t);
  await f.record(13, -90000);
  assert.equal(f.run(`UPDATE bank_balance_checks SET state='gap',unresolved_gap=1,
    bank_position_minor=-85000,computed_position_minor=-90000,gap_minor=5000`).changes, 1);
  f.account('cash');
  f.connection('cash');
  for (const [day, positionMinor] of [[13, 10000], [14, 9999]]) {
    const now = '2026-11-' + day + 'T17:00:00.000Z';
    await recordBankBalanceCheck(f.env, { itemRef: 'cash', provider: 'plaid', now,
      balances: [{ providerAccountId: 'synthetic', asOf: now, currency: 'USD', positionMinor }] });
  }
  const { checks, checkup_lines } = await f.read(true);
  assert.equal(checks.length, 2);
  assert.equal(checkup_lines.length, 1);
  assert.equal(await bankBalanceCheckReason(f.env), 'tie_out_gap');
});

test('a repeated loan posting keeps the comparison until the posting disappears', async t => {
  const f = loan(t);
  f.row('home', 3000, { day: '2026-11-13', direction: 'inflow' });
  await f.record(13, -90000);
  const saved = await f.record(14, -90000);
  assert.equal(saved.state, 'match');
  assert.equal(saved.gap_minor, 0);
  const before = await f.read(true);
  assert.equal(before.checks.length, 1);
  assert.ok(['match', 'net_only'].includes(before.checks[0].state));

  const stamp = '2026-11-14T17:30:00Z';
  assert.equal(f.run('UPDATE fin_transactions SET recorded_at=? WHERE recorded_at<>?', stamp, stamp).changes, 1);
  const repeated = await f.read(true);
  assert.equal(repeated.checks[0].state, before.checks[0].state);
  assert.equal(repeated.reason, null);
  assert.equal(f.db.prepare('SELECT sum(amount_minor) AS total FROM fin_transactions').get().total, 3000);

  assert.equal(f.run('DELETE FROM fin_transactions').changes, 1);
  const missing = await f.read(true);
  assert.equal(missing.checks[0].state, 'ledger_unverified');
  assert.equal(missing.reason, 'tie_out_gap');
  // The bank keeps the newest observation. A repeat of day 14 cannot write this check.
  const later = await f.record(15, -90000);
  assert.ok(later.checked_at > saved.checked_at);
  assert.equal(later.unresolved_gap, 1);
});

test('a first loan payment that is listed late still matches', async t => {
  const pay = (f, day, cents = 40000) => f.row('home', cents, { day:'2026-11-' + day, direction:'inflow' });
  const steady = loan(t);
  for (const day of [10, 11, 12, 13]) await steady.record(day, -900000);
  pay(steady, 12);
  for (const day of [14, 15]) assert.equal((await steady.record(day, -860000)).state, 'match');
  pay(steady, 16);
  assert.equal((await steady.record(16, -820000)).state, 'match');
  // The balance moves first. The payment comes later, dated on or before that day.
  for (const dated of [12, 13]) {
    const f = loan(t);
    for (const [day, amount] of [[11, -900000], [12, -900000], [13, -860000]]) assert.equal((await f.record(day, amount)).unresolved_gap, 0);
    pay(f, dated);
    assert.equal((await f.record(14, -860000)).state, 'match');
    assert.equal((await f.record(15, -860000)).state, 'match');
    // From here on it is an account like any other.
    assert.equal((await f.record(16, -850000)).gap_minor, 10000);
    assert.equal((await f.record(17, -850000)).gap_minor, 10000);
  }
  // A first payment that the balance does not show yet waits, and heals.
  const slow = loan(t);
  for (const day of [12, 13]) await slow.record(day, -900000);
  pay(slow, 14);
  assert.equal((await slow.record(14, -900000)).gap_minor, -40000);
  assert.equal((await slow.record(15, -860000)).state, 'match');
  // An amount that fits no saved balance stays open.
  const wrong = loan(t);
  for (const [day, amount] of [[11, -900000], [12, -870000]]) await wrong.record(day, amount);
  pay(wrong, 13);
  for (const day of [13, 14, 15]) assert.equal((await wrong.record(day, -825000)).gap_minor, 5000);
});

test('a loan entry that the bank withdraws opens no difference by itself', async t => {
  const withdraw = f => assert.equal(f.run("UPDATE fin_transactions SET removal_reason='source_removed',removed_at='2026-11-13T10:00:00Z'").changes, 1);
  for (const [name, options] of [['posted', { day:'2026-11-01' }], ['hold', { day:'2026-11-12', pending:1 }]]) {
    const f = loan(t);
    f.row('home', 4000, { ...options, direction:'inflow' });
    await f.record(12, -900000);
    withdraw(f);
    for (const day of [13, 14]) assert.equal((await f.record(day, -900000)).unresolved_gap, 0, name);
    const { checks, reason, checkup_lines } = await f.read(true);
    assert.equal(checks[0].state, 'empty', name);
    assert.equal(reason, null, name);
    assert.deepEqual(checkup_lines, [], name);
    assert.equal(await bankBalanceCheckReason(f.env), null, name);
  }
  // A withdrawn payment that the balance still holds is measured, and shows.
  const f = loan(t);
  await f.record(12, -900000);
  f.row('home', 4000, { day:'2026-11-13', direction:'inflow' });
  assert.equal((await f.record(13, -896000)).state, 'match');
  withdraw(f);
  for (const day of [14, 15]) assert.equal((await f.record(day, -896000)).gap_minor, 4000);
});
