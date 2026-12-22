import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { queryMoney } from '../src/lib/money-query.js';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { bankBalanceCheckReason, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';

// Which late payments may clear a shown difference, and which must stay on show.
// Every case runs through the real daily pull and checks two things: the ledger
// total to the cent, and the words the owner reads.
const at = (day, hour = 15) => new Date(Date.UTC(2026, 11, day, hour, 2)).toISOString();
const noon = day => Date.UTC(2026, 11, day, 12) / 1000;
const row = (id, day, amount, extra = {}) => ({ id, day, amount, ...extra });

async function bank(t, { opening = 100, rows = [], second = null } = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId: 'cleared-claim-00001', now: at(1),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const requests = [];
  // A null balance is a day the bank gave no answer.
  const pull = async (day, balance, rows = [], balanceHour = 15) => {
    const report = await runSimpleFinMaintenance(f.env, { now: at(day), daily: true, scheduled: true, fetchImpl: async request => {
      const query = new URL(request.url ?? request).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
      requests.push({ day, days: (end - start) / 86400 });
      if (balance === null) return new Response('', { status: 503 });
      const extra = second ? [{ id: 'second', name: 'Savings', currency: 'USD', balance: '100.00',
        'balance-date': Date.parse(at(day)) / 1000, transactions: second.filter(r => day >= 10 && noon(r.day) >= start && noon(r.day) < end)
          .map(r => ({ id: r.id, posted: noon(r.day), amount: r.amount.toFixed(2), description: 'Synthetic' })) }] : [];
      return Response.json({ accounts: [...extra, { id: 'synthetic-account', name: 'Business Checking', currency: 'USD', balance: balance.toFixed(2),
        'balance-date': Date.parse(at(day, balanceHour)) / 1000, transactions: rows.filter(r => noon(r.day) >= start && noon(r.day) < end)
          .map(r => ({ id: r.id, posted: noon(r.day), amount: r.amount.toFixed(2), description: 'SYNTHETIC ' + r.id, ...(r.occurred && { transacted_at: noon(r.occurred) }), ...(r.pending && { pending: r.pending }) })) }] });
    } });
    return { ok: report.items[0].ok, ...f.first("SELECT state,gap_minor,unresolved_gap FROM bank_balance_checks WHERE account_ref IN (SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id='synthetic-account')") };
  };
  assert.equal((await pull(1, opening, rows)).ok, true);
  await assignSimpleFinAccountEntity(f.env, { request_id: 'cleared-assign-0001', entity_slug: 'owner-business',
    account_ref: f.first("SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id='synthetic-account'").account_ref }, { now: at(1) });
  if (second) await assignSimpleFinAccountEntity(f.env, { request_id: 'cleared-assign-0002', entity_slug: 'owner-business',
    account_ref: f.first("SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id='second'").account_ref }, { now: at(1) });
  assert.equal((await pull(2, opening, rows)).state, 'opening_required');
  requests.length = 0;
  const ledger = () => f.rows(`SELECT posted_on,direction,amount_minor FROM fin_transactions WHERE removed_at IS NULL
    AND superseded_by_id IS NULL ORDER BY posted_on,id`).map(r => [r.posted_on.slice(8), (r.direction === 'inflow' ? 1 : -1) * r.amount_minor]);
  const total = () => ledger().reduce((sum, r) => sum + r[1], 0);
  const told = async day => {
    const now = Date.parse(at(day)) + 60_000;
    const [owner, assistant] = [await readBankBalanceChecks(f.env, { now, owner: true }), await readBankBalanceChecks(f.env, { now })];
    return [owner.coverage_text, ...assistant.checks.map(c => c.owner_text ?? c.text), ...assistant.checkup_lines];
  };
  return { f, pull, ledger, total, told, requests, open: async () => await bankBalanceCheckReason(f.env) === 'tie_out_gap' };
}
const says = (lines, text) => { for (const line of lines) assert.ok(line.includes(text), `missing "${text}" in: ${line}`); };

// The day it is first in a reply. "2" is listed in the evening, after that day's read.
for (const [late, listed, clears] of [[2, 6, 10], [5, 8, 10], [20, 23, 23]])
  test(`a payment listed ${late} days late clears its own difference once`, async t => {
    const s = await bank(t), payment = row('late', 3, -10);
    for (let day = 3; day < clears; day++) {
      const check = await s.pull(day, 90, day >= listed ? [payment] : []);
      assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, 0], 'day ' + day);
    }
    for (const day of [clears, clears + 1]) {
      const check = await s.pull(day, 90, [payment]);
      assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['match', 0, [['03', -1000]]]);
      assert.equal(await s.open(), false);
      says(await s.told(day), 'The bank listed a USD 10.00 payment dated 2026-12-03 late. I added it once, and it explains the difference.');
    }
    assert.equal(s.requests.length, clears - 1, 'one request a day');
    assert.ok(s.requests.every(r => r.days <= 45));
  });

test('an overnight payment dated before the opening stays on show and is named', async t => {
  const s = await bank(t), overnight = row('overnight', 1, -10);
  for (let day = 3; day <= 11; day++) {
    const check = await s.pull(day, 90, [overnight]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000], 'day ' + day);
    assert.equal(await s.open(), true);
    says(await s.told(day), 'A USD 10.00 payment dated 2026-12-01 has the same amount, but it is dated before the opening balance. I cannot prove that it explains the difference.');
  }
});

test('a row dated on the opening day never explains a difference that is already open', async t => {
  const s = await bank(t), opening = row('opening-day', 2, -10);
  // The payment behind this difference is never listed. The other one may
  // already be inside the opening balance, so an equal total proves nothing.
  assert.equal((await s.pull(3, 90)).gap_minor, -1000);
  for (let day = 4; day <= 12; day++) {
    await s.pull(day, 90, [opening]);
    assert.deepEqual([await s.open(), s.total()], [true, -1000], 'day ' + day);
    says(await s.told(day), 'The totals agree again, but I cannot prove what explains that difference, so it stays open.');
  }
});

test('a row dated on the opening day never hides a payment that goes missing on the day it is listed', async t => {
  const s = await bank(t), opening = row('opening-day', 2, -10);
  // The balance of the 3rd already agreed without this row.
  assert.equal((await s.pull(3, 100)).state, 'match');
  const check = await s.pull(4, 90, [opening]);
  assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000]);
  for (let day = 5; day <= 12; day++) {
    await s.pull(day, 90, [opening]);
    assert.equal(await s.open(), true, 'day ' + day);
    says(await s.told(day), 'The totals agree again, but I cannot prove what explains that difference, so it stays open.');
  }
});

test('an overnight payment dated yesterday counts once, also beside a real difference of the same size', async t => {
  const s = await bank(t), overnight = row('overnight', 3, -10);
  assert.equal((await s.pull(3, 100)).state, 'match');
  assert.deepEqual([(await s.pull(4, 90, [overnight])).state, s.total()], ['match', -1000]);
  // A second payment of the same size never reaches the listing.
  for (let day = 5; day <= 13; day++) {
    const check = await s.pull(day, 80, [overnight]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000], 'day ' + day);
  }
  // The same overnight payment then comes back under another reference. It must
  // not stand in for the missing one.
  for (const day of [14, 15]) {
    const check = await s.pull(day, 80, [row('renamed', 4, -10)]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000]);
    says(await s.told(day), 'The bank lists a USD 10.00 payment dated 2026-12-04 that I have not added, because I cannot prove that it explains the difference.');
  }
});

test('a pending payment that settles with a new ID counts once', async t => {
  const s = await bank(t), hold = row('hold', 4, -10), settled = row('settled', 5, -10);
  assert.equal((await s.pull(3, 100)).state, 'match');
  for (const day of [4, 5]) assert.deepEqual([(await s.pull(day, 90, [hold])).state, s.total()], ['match', -1000]);
  for (const day of [6, 7]) {
    const check = await s.pull(day, 90, [settled]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['match', 0, -1000], 'day ' + day);
    says(await s.told(day), 'The bank now lists a USD 10.00 payment dated 2026-12-05 and no longer lists the one saved for 2026-12-04. It may be the same one, so I counted it once.');
  }
  // Another payment of that size goes missing while the listing is unclear.
  const check = await s.pull(8, 80, []);
  assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000]);
});

test('a deposit that returns with a new ID beside a late payment of that size is not counted again', async t => {
  const s = await bank(t), saved = [['04', 1000], ['04', -1000]];
  await s.pull(3, 100);
  assert.equal((await s.pull(4, 100, [row('deposit', 4, 10), row('payment', 4, -10)])).state, 'match');
  await s.pull(7, 100);
  assert.equal((await s.pull(8, 90)).gap_minor, -1000);
  // Together the two new rows change nothing, so they agree with any balance.
  for (let day = 9; day <= 16; day++) {
    const check = await s.pull(day, 90, [row('payment', 4, -10), row('renamed', 8, 10), row('late', 8, -10)]);
    assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['gap', -1000, saved], 'day ' + day);
    says(await s.told(day), 'The bank lists a USD 10.00 payment dated 2026-12-08 that I have not added, because I cannot prove that it explains the difference.');
  }
});

test('a payment that returns with a new ID never stands in for one that goes missing that day', async t => {
  const s = await bank(t), old = row('old', 4, -10);
  assert.equal((await s.pull(3, 100)).state, 'match');
  for (const day of [4, 5, 6, 7]) assert.deepEqual([(await s.pull(day, 90, [old])).state, s.total()], ['match', -1000]);
  // The balance of the 7th already held every payment dated the 6th, so the
  // money that moved on the 8th belongs to a payment the bank has not listed.
  const check = await s.pull(8, 80, [row('new', 6, -10)]);
  assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['gap', -1000, [['04', -1000]]]);
  says(await s.told(8), 'The bank now lists a USD 10.00 payment dated 2026-12-06, but I cannot prove that it is a new payment. It may be the one saved for 2026-12-04, so I counted it once.');
});

test('a marked pending payment is never money, and its late posting clears the difference', async t => {
  const s = await bank(t), hold = row('hold', 3, -10, { pending: true }), settled = row('settled', 4, -10);
  for (let day = 3; day <= 9; day++) {
    const check = await s.pull(day, 90, day < 7 ? [hold] : [settled]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, 0], 'day ' + day);
  }
  assert.deepEqual([(await s.pull(10, 90, [settled])).state, s.ledger()], ['match', [['04', -1000]]]);
  says(await s.told(10), 'The bank listed a USD 10.00 payment dated 2026-12-04 late. I added it once, and it explains the difference.');
});

test('a corrected date never becomes a second payment', async t => {
  const s = await bank(t);
  for (const day of [3, 4, 5]) assert.equal((await s.pull(day, 90, [row('moved', 3, -10)])).state, 'match');
  const corrected = row('moved', 4, -10);
  const check = await s.pull(6, 90, [corrected]);
  assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['match', 0, [['03', -1000]]]);
  says(await s.told(6), 'The bank now lists a USD 10.00 payment dated 2026-12-04 with the same reference as the one saved for 2026-12-03. It may be the same one, so I counted it once.');
  // A real missing payment of that size stays on show, long read included.
  for (let day = 7; day <= 15; day++) {
    const check = await s.pull(day, 80, [corrected]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000], 'day ' + day);
  }
  // The bank's balance is often older than its newest rows. A date that moves to
  // today is still one payment, whether or not that balance can be compared.
  for (const day of [16, 17]) await s.pull(day, 70, [row('settling', day, -10)], 9);
  assert.deepEqual(s.ledger(), [['03', -1000], ['17', -1000]]);
});

test('a late payment clears only its own part of a larger difference', async t => {
  const s = await bank(t), late = row('late', 3, -10);
  assert.equal((await s.pull(3, 90)).gap_minor, -1000);
  // A second payment of another size never reaches the listing.
  for (let day = 4; day <= 9; day++) assert.equal((await s.pull(day, 65, day >= 8 ? [late] : [])).gap_minor, -3500);
  for (const day of [10, 11]) {
    const check = await s.pull(day, 65, [late]);
    assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['gap', -2500, [['03', -1000]]]);
    says(await s.told(day), 'The bank listed a USD 10.00 payment dated 2026-12-03 late. I added it once, and it explains part of the difference.');
  }
  assert.equal(await s.open(), true);
});

test('a difference left open by an earlier version clears on the first update after it', async t => {
  const s = await bank(t), payment = row('late', 3, -10);
  for (let day = 3; day <= 12; day++) await s.pull(day, 90, []);
  // Earlier versions saved the fingerprint alone.
  s.f.raw('UPDATE bank_balance_checks SET ledger_fingerprint=substr(ledger_fingerprint,1,64)');
  const check = await s.pull(13, 85, [payment, row('today', 13, -5)]);
  assert.deepEqual([check.state, s.ledger()], ['match', [['03', -1000], ['13', -500]]]);
  says(await s.told(13), 'The bank listed a USD 10.00 payment dated 2026-12-03 late. I added it once, and it explains the difference.');
});

test('an amount corrected after the usual days updates the one saved payment', async t => {
  const s = await bank(t);
  for (const day of [3, 4, 5, 6]) assert.equal((await s.pull(day, 90, [row('changed', 3, -10)])).state, 'match');
  for (let day = 7; day <= 13; day++) {
    const check = await s.pull(day, 88, [row('changed', 3, -12)]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -200, -1000], 'day ' + day);
  }
  const check = await s.pull(14, 88, [row('changed', 3, -12)]);
  assert.deepEqual([check.state, check.gap_minor, s.ledger()], ['match', 0, [['03', -1200]]]);
  says(await s.told(14), 'The bank changed the USD 10.00 payment dated 2026-12-03 to USD 12.00. I updated it, and that explains the difference.');
});

test('two equal payments on one day are both counted, and one alone proves nothing', async t => {
  const s = await bank(t), first = row('twin-1', 3, -10), second = row('twin-2', 3, -10);
  for (let day = 3; day <= 9; day++) assert.equal((await s.pull(day, 80, day >= 8 ? [first] : [])).gap_minor, -2000);
  const alone = await s.pull(10, 80, [first]);
  assert.deepEqual([alone.state, alone.gap_minor, s.total()], ['gap', -2000, 0]);
  says(await s.told(10), 'The bank lists a USD 10.00 payment dated 2026-12-03 that I have not added, because I cannot prove that it explains the difference.');
  for (const day of [11, 12]) {
    const both = await s.pull(day, 80, [second, first]);
    assert.deepEqual([both.state, both.gap_minor, s.ledger()], ['match', 0, [['03', -1000], ['03', -1000]]]);
  }
  says(await s.told(12), 'The bank listed a USD 10.00 payment dated 2026-12-03 late. I added it once');
});

test('one ID used for two payments keeps both and never stops the daily update', async t => {
  const s = await bank(t), first = row('repeat', 3, -10), second = row('repeat', 4, -10), other = row('other', 5, -5);
  assert.equal((await s.pull(3, 90, [first])).state, 'match');
  for (const [day, rows, balance] of [[4, [second, first], 80], [5, [first, second, first, other], 75], [6, [second, other], 75]]) {
    const check = await s.pull(day, balance, rows);
    assert.deepEqual([check.ok, check.state, check.gap_minor], [true, 'match', 0], 'day ' + day);
  }
  assert.deepEqual(s.ledger(), [['03', -1000], ['04', -1000], ['05', -500]]);
  says(await s.told(6), 'Matches the bank as of 2026-12-06.');
  assert.equal(s.f.first(`SELECT COUNT(*) AS n FROM simplefin_sync_windows WHERE state<>'promoted' OR revision<>staging_revision`).n, 0);
});

test('a saved payment that disappears stays counted and stops a lookalike from explaining a difference', async t => {
  const s = await bank(t), old = row('old', 3, -10);
  for (const day of [3, 4]) assert.equal((await s.pull(day, 90, [old])).state, 'match');
  for (let day = 5; day <= 11; day++) {
    const check = await s.pull(day, 80, []);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000], 'day ' + day);
  }
  for (const day of [12, 13]) {
    const check = await s.pull(day, 80, [row('lookalike', 5, -10)]);
    assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, -1000], 'day ' + day);
    says(await s.told(day), 'The bank lists a USD 10.00 payment dated 2026-12-05 that I have not added, because I cannot prove that it explains the difference.');
  }
  // Once the old payment is listed again, the two are clearly different rows.
  assert.deepEqual([(await s.pull(14, 80, [old, row('lookalike', 5, -10)])).state, s.total()], ['match', -2000]);
});

test('a refund of the same size never hides the missing payment', async t => {
  const s = await bank(t), payment = row('payment', 3, -10), refund = row('refund', 4, 10);
  assert.deepEqual([(await s.pull(3, 90)).gap_minor, s.total()], [-1000, 0]);
  const later = row('ordinary', 6, -10);
  for (const [day, balance, rows] of [[4, 100, []], [5, 100, []], [6, 90, [later]], [7, 90, [later]], [8, 90, [later]], [9, 90, []]]) {
    const check = await s.pull(day, balance, rows);
    assert.notEqual(check.state, 'match', 'day ' + day);
    assert.equal(await s.open(), true);
    says(await s.told(day), 'The totals agree again, but I cannot prove what explains that difference, so it stays open.');
  }
  assert.equal(s.total(), -1000);
  const check = await s.pull(10, 90, [payment, refund, later]);
  assert.deepEqual([check.state, s.ledger()], ['match', [['03', -1000], ['04', 1000], ['06', -1000]]]);
  assert.equal(await s.open(), false);
});

test('a day without an answer keeps the difference and the next day clears it', async t => {
  const s = await bank(t), payment = row('late', 3, -10);
  for (let day = 3; day <= 9; day++) assert.equal((await s.pull(day, 90, day >= 8 ? [payment] : [])).gap_minor, -1000);
  const silent = await s.pull(10, null);
  assert.deepEqual([silent.ok, silent.unresolved_gap, silent.gap_minor, s.total()], [false, 1, -1000, 0]);
  says(await s.told(10), '10.00');
  assert.equal(await s.open(), true);
  const check = await s.pull(11, 90, [payment]);
  assert.deepEqual([check.ok, check.state, s.ledger()], [true, 'match', [['03', -1000]]]);
  says(await s.told(11), 'The bank listed a USD 10.00 payment dated 2026-12-03 late. I added it once, and it explains the difference.');
});

test('a real reference ending like a repeat key remains distinct on replay', async t => {
  const s = await bank(t), ids = ['item', 'item\u001f2'];
  for (const d of [3, 4]) {
    const check = await s.pull(d, 80, ids.map(id => row(id, 3, -10)));
    assert.equal(check.ok, true);
    assert.equal(s.total(), -2000);
    assert.deepEqual(s.f.rows('SELECT external_id FROM fin_transactions ORDER BY external_id').map(r => r.external_id), ids);
    assert.equal(check.state, 'match');
  }
});

test('a genuine second debit survives a partial list and an equal amount', async t => {
  const s = await bank(t), first = row('first', 3, -10), next = row('another', 4, -10);
  assert.equal((await s.pull(3, 90, [first])).state, 'match');
  for (const d of [4, 5, 6]) {
    assert.equal((await s.pull(d, 80, [next])).ok, true);
    assert.deepEqual(s.ledger(), [['03', -1000], ['04', -1000]]);
    assert.equal(await s.open(), true);
    says(await s.told(d), 'I cannot tell whether these are two payments.');
  }
});

test('a new reference fitting an earlier debit survives an omitted older row', async t => {
  const s = await bank(t), first = row('first', 3, -10), next = row('another', 4, -10);
  assert.equal((await s.pull(3, 90, [first])).state, 'match');
  for (const d of [4, 5]) assert.equal((await s.pull(d, 80, [first])).gap_minor, -1000);
  assert.equal((await s.pull(6, 80, [next])).ok, true);
  assert.deepEqual(s.ledger(), [['03', -1000], ['04', -1000]]);
  assert.equal(await s.open(), true);
});

test('two ways to make the same difference cannot select an arbitrary set of late rows', async t => {
  const s = await bank(t);
  for (let d = 3; d < 10; d++) assert.equal((await s.pull(d, 90)).gap_minor, -1000);
  const rows = [row('whole', 3, -10), row('part1', 3, -4), row('part2', 3, -6)];
  for (const d of [10, 11]) {
    const check = await s.pull(d, 90, rows.reverse());
    assert.ok(s.requests.at(-1).days > 3);
    assert.deepEqual([check.ok, check.state, check.gap_minor, s.ledger()], [true, 'gap', -1000, []]);
    says(await s.told(d), 'I have not added');
  }
});

test('an opening-day arrival cannot clear a pre-upgrade gap as an amount edit', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 90)).gap_minor, -1000);
  s.f.raw('UPDATE bank_balance_checks SET ledger_fingerprint=substr(ledger_fingerprint,1,64)');
  const check = await s.pull(4, 90, [row('opening', 2, -10)]);
  assert.deepEqual([check.ok, s.total()], [true, -1000]);
  assert.equal(await s.open(), true);
  says(await s.told(4), 'The totals agree again');
});

test('a stable occurrence on an edited posting cannot pay for a missing second debit', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 90, [row('change', 3, -10, { occurred: 3 })])).state, 'match');
  const check = await s.pull(4, 80, [row('change', 4, -10, { occurred: 3 })]);
  assert.equal(check.ok, true);
  assert.deepEqual([s.ledger(), check.state, check.gap_minor], [[['04', -1000]], 'gap', -1000]);
});

test('a deposit dated after a missing credit cannot borrow a card hold', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 110)).gap_minor, 1000);
  const check = await s.pull(4, 110, [row('credit', 4, 10)]);
  assert.equal(s.total(), 1000);
  assert.equal(check.ok, true);
  assert.equal(await s.open(), true);
  says(await s.told(4), 'The totals agree again');
});

test('a current payment outside the earlier listing stays counted when a refund is missing', async t => {
  const s = await bank(t), first = row('first', 3, -10);
  for (const d of [3, 4, 5, 6]) assert.equal((await s.pull(d, 90, [first])).state, 'match');
  const check = await s.pull(7, 90, [row('next', 7, -10)]);
  assert.equal(check.ok, true);
  assert.deepEqual(s.ledger(), [['03', -1000], ['07', -1000]]);
  assert.equal(check.gap_minor, 1000);
  assert.equal(await s.open(), true);
});

test('rows with invalid pending markers in a longer read never become posted money', async t => {
  const s = await bank(t);
  for (let d = 3; d < 10; d++) assert.equal((await s.pull(d, 90)).gap_minor, -1000);
  const check = await s.pull(10, 90, [row('late', 3, -10, { pending: 'true' })]);
  assert.ok(s.requests.some(r => r.day === 10 && r.days > 3));
  assert.deepEqual([check.state, check.gap_minor, s.total()], ['gap', -1000, 0]);
});

test('a service outage is not a refusal of the wider date range', async t => {
  const s = await bank(t);
  for (let d = 3; d < 10; d++) assert.equal((await s.pull(d, 90)).gap_minor, -1000);
  assert.equal((await s.pull(10, null)).ok, false);
  const calls = s.requests.filter(r => r.day === 10);
  assert.ok(calls[0].days > 3);
  assert.equal(calls.length, 1);
  assert.equal(await s.open(), true);
});

test('a failed optional lookback still reads the usual days and keeps the gap', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 90)).gap_minor, -1000);
  const sql = /AS closed,.*SUM/s;
  s.f.control.failOn = sql;
  const check = await s.pull(4, 85, [row('ordinary', 4, -5)]);
  assert.ok(s.f.seen.sql.some(q => sql.test(q)));
  assert.deepEqual([check.ok, check.gap_minor, s.total()], [true, -1000, -500]);
  assert.deepEqual(s.requests.map(r => r.days), [3, 3]);
});

test('an uninterrupted series of checks cannot turn a later purchase into a hold without evidence', async t => {
  const s = await bank(t);
  for (let d = 3; d < 6; d++) assert.equal((await s.pull(d, 90)).gap_minor, -1000);
  const check = await s.pull(6, 90, [row('later', 6, -10)]);
  assert.equal(check.ok, true);
  assert.equal(s.total(), -1000);
  assert.equal(await s.open(), true);
  says(await s.told(6), 'The totals agree again');
});

test('a wider reply listing both earlier references together settles the uncertainty', async t => {
  const s = await bank(t), first = row('first', 3, -10), second = row('another', 4, -10);
  assert.equal((await s.pull(3, 90, [first])).state, 'match');
  for (let d = 4; d <= 10; d++) {
    assert.equal((await s.pull(d, 80, [second])).ok, true);
    assert.equal(await s.open(), true);
  }
  const check = await s.pull(11, 80, [first, second]);
  assert.ok(s.requests.at(-1).days > 3);
  assert.deepEqual([check.state, s.total()], ['match', -2000]);
  assert.equal(await s.open(), false);
});

test('a duplicate reference across missed days does not certify both entries in a money answer', async t => {
  const first = row('repeat', 2, -10), s = await bank(t, { rows: [first] });
  assert.equal((await s.pull(3, 90, [first])).gap_minor, -1000);
  const both = [first, row('repeat', 6, -10)];
  for (const d of [6, 7]) {
    const check = await s.pull(d, 90, both);
    assert.equal(check.ok, true);
    assert.deepEqual([check.state, s.total()], ['match', -2000]);
    const now = Date.parse(at(d)) + 60000;
    const answer = await queryMoney(s.f.env, {
      sql: "SELECT COUNT(*) AS postings, SUM(amount_minor) AS total_minor FROM fin_transactions WHERE posted_on BETWEEN '2026-12-02' AND '2026-12-06' GROUP BY currency",
      period_end: '2026-12-06'
    }, {now: () => now});
    assert.deepEqual(answer.rows.map(r => [r.postings, r.total_minor]), [[2, 2000]]);
    assert.match(answer.bank_tie_out.coverage_text, /same reference.*check both dates/i);
    assert.ok(answer.confidence.percent < 90);
    assert.doesNotMatch(answer.bank_tie_out.coverage_text, /confidence|\d+%/i);
  }
});

test('a disputed date stays visible in the next money answer after the row rolls off', async t => {
  const s = await bank(t);
  for (let d = 3; d <= 5; d++) assert.equal((await s.pull(d, 90, [row('moved', 3, -10)])).state, 'match');
  for (const d of [6, 7]) {
    assert.equal((await s.pull(d, 90, [row('moved', 4, -10)])).ok, true);
    assert.equal(s.total(), -1000);
    const answer = await queryMoney(s.f.env, {
      sql: "SELECT COUNT(*) AS postings FROM fin_transactions WHERE posted_on BETWEEN '2026-12-03' AND '2026-12-04'",
      period_end: '2026-12-04'
    }, {now: () => Date.parse(at(d)) + 60000});
    assert.equal(answer.rows[0].postings, 1);
    assert.match(answer.bank_tie_out.coverage_text, /same reference/);
    assert.ok(answer.confidence.percent < 90);
  }
});

test('a pre-upgrade agreement cannot let an opening entry hide a new loss', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 100)).state, 'match');
  s.f.raw('UPDATE bank_balance_checks SET ledger_fingerprint=substr(ledger_fingerprint,1,64)');
  const check = await s.pull(4, 90, [row('old', 2, -10)]);
  assert.deepEqual([check.ok, s.total()], [true, -1000]);
  assert.equal(await s.open(), true);
  says(await s.told(4), 'The totals agree again');
});

test('a reused reference cannot rewrite a reviewed purchase on a longer read', async t => {
  const s = await bank(t), first = row('change', 3, -10, { occurred: 3 });
  for (let d = 3; d <= 6; d++) assert.equal((await s.pull(d, 90, [first])).state, 'match');
  s.f.raw("UPDATE fin_transactions SET category='supplies', category_basis_state='confirmed'");
  for (let d = 7; d <= 13; d++) assert.equal((await s.pull(d, 88)).gap_minor, -200);
  const check = await s.pull(14, 88, [row('change', 3, -12, { occurred: 2 })]);
  assert.ok(s.requests.at(-1).days > 3);
  assert.deepEqual([check.ok, check.state, check.gap_minor, s.total()], [true, 'gap', -200, -1000]);
  assert.equal(s.f.first('SELECT category FROM fin_transactions').category, 'supplies');
});

test('a longer read for one account discloses an unplaced payment and refund on the other', async t => {
  const s = await bank(t, { second: [row('pair1', 4, -20), row('pair2', 4, 20)] });
  for (let d = 3; d < 10; d++) assert.equal((await s.pull(d, 90)).gap_minor, -1000);
  for (const d of [10, 11]) {
    assert.equal((await s.pull(d, 90, [row('late', 3, -10)])).state, 'match');
    assert.ok(s.requests.some(r => r.day === 10 && r.days > 3));
    assert.deepEqual(s.ledger(), [['03', -1000]]);
    const {checks} = await readBankBalanceChecks(s.f.env, {now: Date.parse(at(d)) + 60000, owner: true});
    assert.equal(checks.length, 2);
    const savings = checks.find(c => c.label.includes('Savings'));
    assert.equal(savings.state, 'ledger_unverified');
    assert.match(savings.text, /20.00 payment.*20.00 deposit|20.00 deposit.*20.00 payment/);
    assert.match(savings.text, /not added/);
  }
});

for (const [offset, label] of [[9, 'refund'], [-3, 'separate debit']]) {
  test('a partial list shows an equal debit just once before a ' + label, async t => {
    const s = await bank(t);
    assert.equal((await s.pull(3, 91, [row('first', 3, -9)])).state, 'match');
    const balance = 82 + offset;
    assert.equal((await s.pull(4, balance, [row('next', 4, -9)])).ok, true);
    const check = await s.pull(5, balance, [row('other', 4, offset)]);
    assert.equal(check.ok, true);
    assert.deepEqual(s.ledger(), [['03', -900], ['04', -900], ['04', offset * 100]]);
    assert.equal(await s.open(), true);
    says(await s.told(5), 'I cannot tell whether these are two payments.');
  });
}

test('a partial list can show an equal overnight debit only once', async t => {
  const s = await bank(t);
  assert.equal((await s.pull(3, 91, [row('first', 3, -9)])).state, 'match');
  assert.equal((await s.pull(4, 82)).gap_minor, -900);
  assert.equal((await s.pull(5, 82, [row('next', 3, -9)])).ok, true);
  assert.deepEqual(s.ledger(), [['03', -900], ['03', -900]]);
  assert.equal(await s.open(), true);
  says(await s.told(5), 'I cannot tell whether these are two payments.');
});

for (const repeated of [false, true]) {
  test('a refund posted with a disputed debit preserves both when the debit ' + (repeated ? 'reappears' : 'drops out'), async t => {
    const s = await bank(t), first = row('first', 3, -9), next = row('next', 4, -9);
    for (const d of [3, 4]) assert.equal((await s.pull(d, 91, [first])).state, 'match');
    assert.equal((await s.pull(5, 91, [next])).ok, true);
    assert.deepEqual(s.ledger(), [['03', -900]]);
    const refund = row('refund', 4, 9);
    for (const d of [6, 7]) {
      assert.equal((await s.pull(d, 91, repeated ? [next, refund] : [refund])).ok, true);
      assert.deepEqual(s.ledger().map(r => r.join('/')).sort(), ['03/-900', '04/-900', '04/900']);
      assert.equal(await s.open(), true);
      says(await s.told(d), 'I cannot tell whether these are two payments.');
    }
  });
}

for (const changed of [false, true]) {
  test('a refund one night later uses only the original receipt, changed=' + changed, async t => {
    const s = await bank(t);
    for (const d of [3, 4]) assert.equal((await s.pull(d, 91, [row('first', 3, -9)])).state, 'match');
    assert.equal((await s.pull(5, 91, [row('next', 4, -9)])).ok, true);
    assert.deepEqual(s.ledger(), [['03', -900]]);
    const receipt = s.f.first("SELECT revision FROM simplefin_sync_windows WHERE window_end='2026-12-05' AND state='promoted'");
    assert.ok(receipt.revision);
    if (changed) s.f.raw("UPDATE simplefin_stage_transactions SET amount_decimal='-8.00' WHERE revision=?", receipt.revision);
    const check = await s.pull(6, 91, [row('refund', 5, 9)]);
    assert.equal(check.ok, true);
    if (changed) {
      assert.deepEqual(s.ledger(), [['03', -900], ['05', 900]]);
      assert.equal(check.gap_minor, -900);
    } else {
      assert.deepEqual(s.ledger(), [['03', -900], ['04', -900], ['05', 900]]);
      says(await s.told(6), 'I cannot tell whether these are two payments.');
    }
    assert.equal(await s.open(), true);
  });
}
