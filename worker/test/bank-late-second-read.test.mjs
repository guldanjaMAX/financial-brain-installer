import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { bankBalanceCheckReason, helpBankTieOutStatus, readBankBalanceChecks, reviewBankOpening } from '../src/lib/bank-balance-tie-out.js';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { queryMoney } from '../src/lib/money-query.js';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';
import { decideFeedReplacement } from '../src/lib/feed-replaces-import.js';

// A payment the bank lists after the usual three days was never saved, and its
// difference stayed open. While a difference is open, a second step asks once a
// day for the older days. These run the real daily read with a bank's clock: the
// balance is taken at 9:02, the read is at 15:02, and an ordinary payment is
// listed and counted the morning after its date. Day 1 is 2026-12-01.
const at = (day, hour = 15) => new Date(Date.UTC(2026, 10, 30 + day, hour, 2)).toISOString();
const noon = day => Date.UTC(2026, 10, 30 + day, 12) / 1000;
const date = day => at(day).slice(0, 10);
// listed: the first day the bank shows it. counted: the first day its balance holds it.
const pay = (id, day, amount, listed = day + 1, counted = day + 1, extra = {}) => ({ id, day, amount, listed, counted, ...extra });

async function bank(t, { accounts = [{ id: 'main', opening: 10000 }], hour = 9 } = {}) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId: 'second-claim-000001', now: at(1),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  const requests = [];
  const shown = (rows, day, start, end) => rows.filter(r => r.listed <= day && (r.gone ?? Infinity) > day && noon(r.day) >= start && noon(r.day) < end)
    .map(r => ({ id: r.id, posted: noon(r.day), amount: r.amount.toFixed(2), description: r.text ?? 'SYNTHETIC ' + r.id,
      ...(r.transacted && { transacted_at: noon(r.transacted) }),
      ...(r.pending !== undefined && { pending: r.pending }) }));
  // `longer` answers the extra read of that day instead of the bank.
  const day = async (d, rows, { longer = null, options = {} } = {}) => {
    const report = await runSimpleFinMaintenance(f.env, { now: at(d), daily: true, scheduled: true, ...options, fetchImpl: async (request, init) => {
      const query = new URL(request.url ?? request).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
      const second = requests.some(r => r.day === d);
      requests.push({ day: d, days: (end - start) / 86400, from: new Date(start * 1000).toISOString().slice(0, 10) });
      const reply = { accounts: accounts.map(a => {
        const own = rows.filter(r => (r.account ?? 'main') === a.id);
        const balance = a.opening + own.reduce((sum, r) => sum + (r.counted <= d ? r.amount : 0), 0);
        return { id: a.id, name: a.name ?? 'Business Checking', currency: 'USD', balance: balance.toFixed(2),
          'balance-date': Math.floor(Date.parse(at(d, hour)) / 1000), transactions: shown(own, d, start, end) };
      }) };
      return second && longer ? longer(reply, init) : Response.json(reply);
    } });
    return report.items[0];
  };
  const through = async (from, to, rows, options) => { for (let d = from; d <= to; d++) assert.equal((await day(d, rows, options)).ok, true); };
  const ref = id => f.first('SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id=?', id).account_ref;
  const check = (id = 'main') => f.first('SELECT * FROM bank_balance_checks WHERE account_ref=?', ref(id));
  const saved = (id = 'main') => f.rows(`SELECT external_id,posted_on,direction,amount_minor FROM fin_transactions
    WHERE account_slug=? AND removed_at IS NULL AND superseded_by_id IS NULL ORDER BY posted_on,external_id`, 'simplefin-' + ref(id).slice(4))
    .map(r => [r.external_id, r.posted_on, (r.direction === 'inflow' ? 1 : -1) * r.amount_minor / 100]);
  const told = async d => (await readBankBalanceChecks(f.env, { now: Date.parse(at(d)) + 60_000, owner: true })).coverage_text;
  await day(1, []);
  for (const [i, a] of accounts.entries()) await assignSimpleFinAccountEntity(f.env, { request_id: 'second-assign-0000' + i,
    entity_slug: 'owner-business', account_ref: ref(a.id) }, { now: at(1) });
  await day(2, []);
  assert.equal(check().state, 'opening_required');
  requests.length = 0;
  return { f, day, through, check, saved, told, ref, requests, asked: d => requests.filter(r => r.day === d).map(r => r.days) };
}
const state = c => [c.state, c.gap_minor, c.unresolved_gap];
const usual = [3];

for (const late of [4, 5, 10, 20, 30, 45]) test(`a payment listed ${late} days after its date is saved once and closes its own difference that day`, async t => {
  const s = await bank(t), listed = 5 + late;
  const rows = [pay('rent', 4, -900), pay('late', 5, -20, listed, 6), pay('card', 6, -31.5)];
  await s.through(3, listed - 1, rows);
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
  assert.deepEqual(s.saved().map(r => r[0]), ['rent', 'card']);
  await s.day(listed, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  assert.deepEqual(s.saved(), [['rent', date(4), -900], ['late', date(5), -20], ['card', date(6), -31.5]]);
  assert.match(await s.told(listed), new RegExp(`The totals add up[.] The difference is USD 0[.]00 as of ${date(listed)}.*statement yet`));
  assert.equal(await bankBalanceCheckReason(s.f.env), null);
  await s.through(listed + 1, listed + 4, rows);
  assert.equal(s.saved().length, 3);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  // Never more than one longer request a day, and none once the difference is closed.
  for (let d = 3; d <= listed + 4; d++) assert.ok(s.asked(d).length <= (d > 6 && d <= listed ? 2 : 1), `day ${d}: ${s.asked(d)}`);
  assert.ok(s.requests.every(r => r.days <= 45));
});

test('a payment listed and counted on the same late day closes at the next daily read', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.5), pay('backdated', 5, -20, 12, 12), pay('pay', 10, 500)];
  await s.through(3, 11, rows);
  assert.deepEqual([state(s.check()), s.requests.every(r => r.days === 3)], [['match', 0, 0], true]);
  await s.day(12, rows);
  assert.deepEqual([state(s.check()), s.asked(12)], [['gap', -2000, 1], usual]);
  await s.day(13, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  assert.deepEqual(s.saved().map(r => r[0]), ['coffee', 'backdated', 'pay']);
});

for (const [name, day, counted, listed] of [['an overnight payment', 6, 7, 11], ['a payment dated the day after the balance moved', 8, 7, 12],
  ['a payment dated two days after the balance moved', 9, 7, 14]]) for (const amount of [-20, 20])
  test(`${name} that is listed late closes its difference once (${amount})`, async t => {
    const s = await bank(t), rows = [pay('rent', 4, -900), pay('moved', day, amount, listed, counted), pay('card', 9, -31.5)];
    await s.through(3, listed - 1, rows);
    assert.deepEqual(state(s.check()), ['gap', amount * 100, 1]);
    await s.day(listed, rows);
    assert.deepEqual(state(s.check()), ['match', 0, 0]);
    assert.equal(s.saved().filter(r => r[0] === 'moved').length, 1);
  });

test('a payment dated on the day the comparison opened closes the difference it left', async t => {
  const s = await bank(t), rows = [pay('first', 2, -20, 9, 3)];
  await s.through(3, 8, rows);
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
  await s.day(9, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['match', 0, 0], [['first', date(2), -20]]]);
});

test('the saved payment is the row the usual read would have saved', async t => {
  const row = async listed => {
    const s = await bank(t);
    await s.through(3, 10, [pay('late', 5, -20.05, listed, 6, { text: '  A ' + 'long '.repeat(120) })]);
    assert.deepEqual(state(s.check()), ['match', 0, 0]);
    // Every column but the row's own number and the time it was recorded.
    const { id, recorded_at: recorded, ...rest } = s.f.first('SELECT * FROM fin_transactions');
    assert.ok(id > 0 && recorded >= at(listed));
    return rest;
  };
  const late = await row(10), onTime = await row(6);
  // The account reference belongs to each made-up connection; everything else is equal.
  const plain = r => JSON.stringify(r).replaceAll(/simplefin-[a-f0-9]{32}/g, 'ACCOUNT').replaceAll(/bank-feed:[^#"]+/g, 'FEED');
  assert.equal(plain(late), plain(onTime));
  assert.ok(Object.keys(late).length > 30);
});

test('on the day it closes, the account reads as if the payment had been listed on time', async t => {
  const reading = async listed => {
    const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', 5, -20, listed, 6), pay('card', 8, -31.5)];
    await s.through(3, 11, rows);
    const coverage = s.f.rows('SELECT * FROM fin_account_coverage WHERE superseded_by_id IS NULL').map(({ id, ...row }) => row);
    const { ledger_fingerprint: marks, ...check } = s.check();
    assert.ok(marks);
    return JSON.stringify([coverage, check, s.saved(), await s.told(11)]).replaceAll(s.ref('main').slice(4), 'ACCOUNT').replaceAll(check.item_ref, 'BANK');
  };
  assert.equal(await reading(11), await reading(6));
});

test('the added payment stays one row when a later usual read lists it again', async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6)];
  await s.through(3, 10, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  // Days without a run make the next usual read reach back over the added payment.
  s.f.raw("DELETE FROM simplefin_sync_windows WHERE window_end>'2026-12-04'");
  await s.day(12, rows);
  assert.ok(s.asked(12)[0] > 7);
  assert.deepEqual([state(s.check()), s.saved()], [['match', 0, 0], [['late', date(5), -20]]]);
});

test('a difference that is already there when the update arrives closes the same way', async t => {
  const s = await bank(t), rows = [pay('pay', 4, 500), pay('late', 5, -20, 14, 6)];
  // The version before this one never asked for older days. Its database looks like this one after refused longer reads.
  await s.through(3, 13, rows, { longer: () => new Response('', { status: 400 }) });
  s.f.raw('DELETE FROM bank_balance_check_attempts');
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
  await s.day(14, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['match', 0, 0], 2]);
});

test('two payments missing together are both saved, and one alone proves nothing', async t => {
  const s = await bank(t), rows = [pay('twin-a', 5, -20, 9, 6), pay('twin-b', 5, -20, 11, 6), pay('pay', 7, 500)];
  await s.through(3, 10, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['gap', -4000, 1], ['pay']]);
  await s.day(11, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['match', 0, 0], ['twin-a', 'twin-b', 'pay']]);
});

test('two ways to make the difference change nothing', async t => {
  // The bank lists 10, and also 4 and 6. Only 10 has moved the balance, and nothing says which.
  const s = await bank(t), rows = [pay('ten', 5, -10, 10, 6), pay('four', 5, -4, 10, 99), pay('six', 6, -6, 10, 99)];
  await s.through(3, 13, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['gap', -1000, 1], []]);
});

test('a payment that explains only part of the difference is not added', async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6), pay('never', 6, -7, 99, 7)];
  await s.through(3, 12, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['gap', -2700, 1], []]);
});

for (const [name, back] of [['a new reference', { id: 'new' }], ['a new reference and a corrected date', { id: 'new', day: 7 }], ['a corrected date', { day: 7 }]])
  test(`a saved payment that comes back with ${name} is never counted twice`, async t => {
    // Another payment of the same size is missing, so counting it again would fit to the cent.
    const s = await bank(t), first = pay('old', 4, -20), rows = [{ ...first, gone: 10 }, { ...first, ...back, listed: 10, counted: 99 }, pay('missing', 8, -20, 99, 9)];
    await s.through(3, 14, rows);
    assert.deepEqual([state(s.check()), s.saved()], [['gap', -2000, 1], [['old', date(4), -20]]]);
  });

test('a payment from before the opening that comes back with a later date is never counted twice', async t => {
  // The opening balance of day 2 already holds it. The payment that is really missing is never listed.
  const s = await bank(t), rows = [pay('old', 1, -20, 3, 99, { gone: 10 }), pay('again', 3, -20, 10, 99), pay('rent', 4, -900), pay('missing', 8, -20, 99, 9)];
  await s.through(3, 13, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0]), s.asked(10).length], [['gap', -2000, 1], ['old', 'rent'], 2]);
});

test('a saved payment that comes back changed does not block a late payment of another size', async t => {
  const s = await bank(t), first = pay('old', 4, -20);
  const rows = [{ ...first, gone: 9 }, { ...first, id: 'new', day: 6, listed: 9, counted: 99 }, pay('late', 5, -35, 11, 6)];
  await s.through(3, 14, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['match', 0, 0], [['old', date(4), -20], ['late', date(5), -35]]]);
});

test('a pending payment is never money, and its late posting is counted once', async t => {
  const s = await bank(t), rows = [pay('hold-1', 5, -20, 6, 6, { pending: true, gone: 12 }), pay('posted-9', 6, -20, 12, 99), pay('pay', 7, 500)];
  await s.through(3, 11, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['gap', -2000, 1], ['pay']]);
  await s.day(12, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['match', 0, 0], ['posted-9', 'pay']]);
});

test('a late payment that another source has already saved is never counted twice', async t => {
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', 5, -20, 10, 6), pay('missing', 8, -20, 99, 9)];
  await s.through(3, 6, rows);
  // The owner's own import holds the late payment. Another one of the same size goes missing later.
  s.f.raw(`INSERT INTO fin_transactions (tenant_id,txn_uid,account_slug,posted_on,amount_minor,direction,raw_amount_minor,raw_sign_convention,currency,
      description,pending,provenance,basis_state,recorded_at) SELECT tenant_id,'own-import:1',account_slug,'${date(5)}',2000,direction,-2000,raw_sign_convention,currency,
      'Own import',0,'owner_stated',basis_state,recorded_at FROM fin_transactions WHERE external_id='rent'`);
  await s.through(7, 8, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await s.through(9, 13, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[2])], [['gap', -2000, 1], [-900, -20]]);
});

for (const [name, saved] of [['beside', {}], ['instead of', { gone: 13 }]])
  test(`a reference that is already saved is never added a second time, listed ${name} the saved payment`, async t => {
    // One reference twice in a reply proves nothing, and one reference is one payment.
    const s = await bank(t), rows = [pay('repeat', 4, -20, 5, 5, saved), pay('repeat', 9, -33, 13, 10)];
    await s.through(3, 15, rows);
    assert.deepEqual([state(s.check()), s.saved()], [['gap', -3300, 1], [['repeat', date(4), -20]]]);
  });

const answers = {
  'refused': () => new Response('', { status: 400 }),
  'unavailable': () => new Response('', { status: 504 }),
  'broken off': () => { throw Error('socket closed'); },
  'too large': () => new Response('{}', { headers: { 'content-length': String(6 * 1024 * 1024) } }),
  'not readable': () => new Response('<html>'),
  'with a bank problem': reply => Response.json({ ...reply, errlist: [{ code: 'con.auth', msg: 'Synthetic bank needs attention' }] }),
  'with an unclear pending mark': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: a.transactions.map(r => ({ ...r, pending: 'yes' })) })) }),
  'with one reference twice': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: [...a.transactions, a.transactions.at(-1)] })) }),
  'with an unreadable amount': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: [...a.transactions, { id: 'x', posted: noon(6), amount: 'n/a' }] })) }),
  'with a payment the usual read did not show': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: [...a.transactions, { id: 'x', posted: noon(9), amount: '-7.00', description: 'x' }] })) }),
  'with another amount on a saved payment': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: a.transactions.map(r => r.id === 'card' ? { ...r, amount: '-33.50' } : r) })) }),
  'without the list': reply => Response.json({ accounts: reply.accounts.map(({ transactions, ...a }) => a) }),
  'with another balance': reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, balance: (Number(a.balance) - 5).toFixed(2) })) }),
  'without the account': () => Response.json({ accounts: [] }),
};
for (const [name, longer] of Object.entries(answers)) test(`a longer reply that is ${name} changes nothing, and the next day clears it`, async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6), pay('card', 6, -31.5), pay('today', 9, -7)];
  await s.through(3, 9, rows);
  const windows = () => s.f.rows('SELECT window_start,window_end,state FROM simplefin_sync_windows ORDER BY window_start');
  const item = await s.day(10, rows, { longer });
  assert.deepEqual([item.ok, item.partial, s.asked(10).length], [true, false, 2]);
  assert.deepEqual([state(s.check()), s.check().checked_at], [['gap', -2000, 1], at(10)]);
  assert.deepEqual(s.saved().map(r => r[0]), ['card', 'today']);
  assert.ok(windows().every(w => w.state === 'promoted'));
  assert.deepEqual({ ...s.f.first('SELECT status,status_detail,last_error_at FROM bank_feed_items') }, { status: 'connected', status_detail: null, last_error_at: null });
  assert.equal(s.f.first('SELECT last_errlist_json FROM simplefin_connections').last_errlist_json, '[]');
  assert.match(await s.told(10), /Off by USD 20.00 as of 2026-12-10/);
  await s.day(11, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['match', 0, 0], 3]);
});

test('a longer reply with a newer balance time and the same balance closes the difference', async t => {
  const s = await bank(t, { accounts: [{ id: 'main', opening: 10000 }, { id: 'card', opening: -1200, name: 'Credit Card' }] });
  const rows = [pay('late', 5, -20, 10, 6), pay('dinner', 6, -48, 7, 7, { account: 'card' })];
  await s.through(3, 9, rows);
  await s.day(10, rows, { longer: reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, 'balance-date': Date.parse(at(10)) / 1000 + 3 })) }) });
  assert.deepEqual([state(s.check()), s.check().as_of, s.saved().map(r => r[0])], [['match', 0, 0], at(10, 9), ['late']]);
  assert.deepEqual([state(s.check('card')), s.check('card').as_of], [['match', 0, 0], at(10, 9)]);
});

test('a longer reply that never comes is given up after a short wait', async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6)];
  await s.through(3, 9, rows);
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => wait(run, Math.min(ms, 30), ...rest));
  let stopped = null;
  assert.equal((await s.day(10, rows, { longer: (_reply, init) => { stopped = init.signal; return new Promise(() => {}); } })).ok, true);
  assert.equal(stopped.aborted, true);
  assert.deepEqual([state(s.check()), s.saved()], [['gap', -2000, 1], []]);
});

test('the longer read is made once a day and inside the daily limit', async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 12, 6)];
  await s.through(3, 10, rows);
  assert.equal(s.asked(10).length, 2);
  s.f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(10));
  await s.day(10, rows);
  assert.deepEqual(s.asked(10).filter(days => days === 3).length, 2);
  assert.equal(s.asked(10).length, 3);
  // The usual read takes the last request of the day; the difference waits.
  s.f.raw('UPDATE simplefin_connections SET request_day=?,requests_today=23', date(12));
  await s.day(12, rows);
  assert.deepEqual([s.asked(12), state(s.check())], [usual, ['gap', -2000, 1]]);
  await s.day(13, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
});

test('a difference that is new today asks only for the usual days in a second read of the same day', async t => {
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', 8, -20, 12)];
  await s.through(3, 9, rows);
  s.f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(9));
  await s.day(9, rows);
  assert.deepEqual([s.asked(9), state(s.check())], [[3, 3], ['gap', -2000, 1]]);
});

for (const [who, options, asks] of [['the timer', {}, true], ["the daily job of the owner's computer", { scheduled: false, maxItems: 10, maxRequestsPerItem: 4 }, true],
  ['a sync by hand', { daily: false, scheduled: false }, false]]) test(`${who} ${asks ? 'asks' : 'does not ask'} for the older days`, async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6)];
  await s.through(3, 9, rows);
  assert.equal((await s.day(10, rows, { options })).ok, true);
  assert.deepEqual([s.asked(10).length, state(s.check()), s.saved().length], asks ? [2, ['match', 0, 0], 1] : [1, ['gap', -2000, 1], 0]);
  await s.day(11, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['match', 0, 0], [['late', date(5), -20]]]);
});

test('a second account in the same reply is left exactly as it is', async t => {
  const s = await bank(t, { accounts: [{ id: 'main', opening: 10000 }, { id: 'card', opening: -1200, name: 'Credit Card' }] });
  // The card's own late row never moved its balance, so the card has no difference.
  const rows = [pay('late', 5, -20, 10, 6), pay('quiet', 5, -11, 10, 99, { account: 'card' }), pay('dinner', 6, -48, 7, 7, { account: 'card' })];
  await s.through(3, 9, rows);
  await s.day(10, rows);
  assert.deepEqual([state(s.check()), state(s.check('card'))], [['match', 0, 0], ['match', 0, 0]]);
  assert.deepEqual(s.saved('card').map(r => r[0]), ['dinner']);
});

test('two accounts in one reply each keep and close their own difference', async t => {
  const s = await bank(t, { accounts: [{ id: 'main', opening: 10000 }, { id: 'card', opening: -1200, name: 'Credit Card' }, { id: 'save', opening: 4000, name: 'Savings' }] });
  const rows = [pay('late', 5, -20, 10, 6), pay('dinner', 5, -77, 12, 6, { account: 'card' }), pay('both-a', 6, 15, 10, 7, { account: 'save' })];
  await s.through(3, 9, rows);
  assert.deepEqual(['main', 'card', 'save'].map(id => state(s.check(id))), [['gap', -2000, 1], ['gap', -7700, 1], ['gap', 1500, 1]]);
  await s.day(10, rows);
  assert.deepEqual(['main', 'card', 'save'].map(id => state(s.check(id))), [['match', 0, 0], ['gap', -7700, 1], ['match', 0, 0]]);
  assert.deepEqual([s.check('card').checked_at, s.check('card').as_of, s.saved('card')], [at(10), at(10, 9), []]);
  assert.equal(s.asked(10).length, 2);
  await s.through(11, 12, rows);
  assert.deepEqual(['main', 'card', 'save'].map(id => [state(s.check(id))[0], s.saved(id).length]), [['match', 1], ['match', 1], ['match', 1]]);
});

for (const amount of [-77, 300]) test(`a late ${amount < 0 ? 'purchase' : 'payment'} on a credit card closes its own difference`, async t => {
  const s = await bank(t, { accounts: [{ id: 'main', opening: -1200, name: 'Credit Card' }] });
  const rows = [pay('c1', 4, -31.2), pay('late', 6, amount, 11, 7), pay('c2', 8, -18.4)];
  await s.through(3, 10, rows);
  assert.deepEqual([state(s.check()), s.f.first('SELECT balance_role FROM fin_accounts').balance_role], [['gap', amount * 100, 1], 'liability']);
  await s.day(11, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['match', 0, 0], 3]);
});

test('weekly pay, twins and repeats beside a late payment of the same size are each counted once', async t => {
  const s = await bank(t);
  const rows = [4, 11, 18, 25].flatMap(d => [pay('pay-a' + d, d, -800, d === 18 ? 23 : d + 1), pay('pay-b' + d, d, -650), pay('sub' + d, d, -20)])
    .concat([5, 6, 7].flatMap(d => [pay('coffee-a' + d, d, -4.5), pay('coffee-b' + d, d, -4.5)]));
  await s.through(3, 22, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['gap', -80000, 1], rows.length - 4]);
  await s.day(23, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['match', 0, 0], rows.length - 3]);
  await s.through(24, 28, rows);
  assert.deepEqual([state(s.check()), s.saved().length, s.requests.filter(r => r.day > 23).every(r => r.days === 3)], [['match', 0, 0], rows.length, true]);
});

test('six ordinary weeks ask only for the usual days', async t => {
  const s = await bank(t), rows = [];
  for (let d = 3; d < 42; d++) {
    if (d % 7 === 5) rows.push(pay('a' + d, d, -800), pay('b' + d, d, -650), pay('in' + d, d, 2500));
    if (d % 3 === 0) rows.push(pay('buy' + d, d, -21.4, d + 2), pay('same' + d, d, -21.4, d + 2));
    if (d % 10 === 1) rows.push(pay('refund' + d, d, 21.4));
  }
  for (let d = 3; d <= 44; d++) {
    await s.day(d, rows);
    assert.deepEqual(s.asked(d), usual, date(d));
    assert.equal(s.saved().length, rows.filter(r => r.listed <= d).length);
  }
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM bank_balance_check_attempts').n, 0);
});

for (const [name, amount] of [['equal', () => -20], ['different', d => -d - 0.25]])
  test(`a bank that lists ${name} daily payments two days after their date asks only for the usual days`, async t => {
    // Every day starts with a difference, and every day the usual read solves it. Today's is always a new one.
    const s = await bank(t), rows = [];
    for (let d = 5; d < 18; d++) rows.push(pay('day' + d, d, amount(d), d + 2));
    await s.through(3, 16, rows);
    assert.deepEqual([state(s.check()), s.saved().length], [['gap', amount(15) * 100, 1], 10]);
    assert.ok(s.requests.every(r => r.days === 3));
  });

test('a difference that the usual read has just closed asks for nothing extra', async t => {
  // The balance of day 8 already holds a payment dated that day and listed the next morning.
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('overnight', 8, -20, 9, 8)];
  await s.through(3, 8, rows);
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
  await s.day(9, rows);
  assert.deepEqual([state(s.check()), s.asked(9)], [['match', 0, 0], usual]);
});

test('a difference that belongs to the opening balance asks for nothing extra', async t => {
  // The payment dated the opening day was already in that balance; the one before it cleared after.
  for (const row of [pay('inside', 2, -20, 3, 99), pay('before', 1, -20, 3, 3)]) {
    const s = await bank(t);
    await s.through(3, 12, [row, pay('rent', 6, -900)]);
    assert.deepEqual(state(s.check()), ['gap', row.id === 'inside' ? 2000 : -2000, 1]);
    assert.ok(s.requests.every(r => r.days === 3), row.id);
  }
});

test('equal purchases around the opening do not hide one that is missing later', async t => {
  // One was in the opening balance, one was booked on its own morning, and the third is listed late.
  const s = await bank(t), rows = [pay('cup-1', 1, -4.5, 3, 99), pay('cup-3', 3, -4.5, 4, 3), pay('cup-6', 6, -4.5, 12, 7), pay('rent', 8, -900)];
  await s.through(3, 11, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['gap', -450, 1], 3]);
  await s.day(12, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['match', 0, 0], ['cup-1', 'cup-3', 'cup-6', 'rent']]);
});

test('a difference that began after a matching day does not ask for the opening day', async t => {
  // This bank's balance has the time of the read and holds the payments of its own day.
  const s = await bank(t, { hour: 15 }), rows = [pay('deposit', 3, 5, 3, 3), pay('late', 4, -11, 8, 4), pay('refund', 5, 5, 5, 5)];
  await s.day(3, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await s.through(4, 5, rows);
  assert.deepEqual([state(s.check()), s.asked(4), s.asked(5)], [['gap', -1100, 1], usual, usual]);
  await s.through(6, 8, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['match', 0, 0], ['deposit', 'late', 'refund']]);
});

for (const counted of [10, 9, 8, 7]) test(`a payment dated day 9 and counted on day ${counted} is still added 45 days after its date`, async t => {
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', 9, -20, 54, counted)];
  await s.through(3, 53, rows);
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
  await s.day(54, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['match', 0, 0], ['rent', 'late']]);
});

test('a difference older than 45 days no longer asks for older days', async t => {
  const s = await bank(t), rows = [pay('never', 5, -20, 999, 6)];
  await s.through(3, 58, rows);
  assert.deepEqual([s.asked(40).length, s.asked(50).length, s.asked(56), s.asked(58)], [2, 2, usual, usual]);
  assert.deepEqual(state(s.check()), ['gap', -2000, 1]);
});

for (const day of [5, 8]) test(`a payment of day ${day}, inside days the owner has reviewed, is not added`, async t => {
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', day, -20, 14)];
  await s.through(3, 11, rows);
  const scope = { accountRef: s.ref('main'), from: date(3), to: date(9), now: at(11) };
  const preview = await maintainSimpleFinCoverage(s.f.env, scope);
  await maintainSimpleFinCoverage(s.f.env, { ...scope, dryRun: false, approve: preview.plan_hash, confirmSourceComparison: true });
  await s.through(12, 16, rows);
  assert.deepEqual([state(s.check()), s.saved().map(r => r[0])], [['gap', -2000, 1], ['rent']]);
  assert.equal(s.f.first('SELECT revoked_at FROM simplefin_coverage_reviews').revoked_at, null);
});

test('a ledger that changes during the longer read is left alone', async t => {
  const s = await bank(t), rows = [pay('rent', 4, -900), pay('late', 5, -20, 10, 6)];
  await s.through(3, 9, rows);
  await s.day(10, rows, { longer: reply => { s.f.raw("UPDATE fin_transactions SET description='edited' WHERE external_id='rent'"); return Response.json(reply); } });
  assert.deepEqual([s.check().gap_minor, s.saved().map(r => r[0])], [-2000, ['rent']]);
});

test('money answers use the late payment as soon as the difference closes', async t => {
  const s = await bank(t), rows = [pay('late', 5, -20, 10, 6)];
  const ask = async d => queryMoney(s.f.env, { sql: "SELECT COUNT(*) AS postings, SUM(amount_minor) AS total FROM fin_transactions WHERE posted_on BETWEEN '2026-12-01' AND '2026-12-10'",
    period_end: '2026-12-10' }, { now: () => Date.parse(at(d)) + 60_000 });
  await s.through(3, 9, rows);
  assert.equal((await ask(9)).bank_tie_out.reason, 'tie_out_gap');
  await s.day(10, rows);
  const answer = await ask(10);
  assert.deepEqual([answer.rows[0].postings, answer.rows[0].total, answer.bank_tie_out?.reason ?? null], [1, 2000, null]);
});

/* ---------- cases of the attack on this step. The label is the one in the attacker's report. ---------- */

const without = (rows, ...ids) => rows.filter(r => !ids.includes(r.id)).map(r => r.id);
const names = s => s.saved().map(r => r[0]);
// Already in the opening balance, so it never moves the balance again.
const held = (id, day, amount, listed) => pay(id, day, amount, listed, 99);

test('F1: a payment the opening balance already held is never saved for a later one of the same size', async t => {
  // Both of 800.00. The old one is dated the opening day and is listed three days later.
  const s = await bank(t), rows = [held('old', 2, -800, 5), pay('shop', 6, -31.5), pay('new', 14, -800, 16, 14)];
  await s.through(3, 13, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await s.through(14, 15, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -80000, 1], ['shop']]);
  await s.through(16, 20, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['shop', 'new']]);
});

test('F1c: an equal payment on the day after the opening does not open the way to the old one', async t => {
  const s = await bank(t), rows = [held('old', 2, -12, 5), pay('next', 3, -12, 4, 3), pay('later', 16, -12, 18, 16)];
  await s.through(3, 17, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -1200, 1], ['next']]);
  await s.through(18, 21, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['next', 'later']]);
});

for (const day of [3, 4]) test(`K3: a payment of day ${day} that the opening balance of day 2 already held is never saved for a later one`, async t => {
  // Both of 800.00. Every balance after that day agreed without the old one, so it cannot be the one that is missing.
  const s = await bank(t), rows = [held('old', day, -800, day + 4), pay('shop', 6, -31.5), pay('new', 14, -800, 17, 14)];
  await s.through(3, 13, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['shop']]);
  await s.through(14, 16, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -80000, 1], ['shop']]);
  await s.through(17, 20, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['shop', 'new']]);
});

for (const [day, counted] of [[3, 3], [3, 4], [3, 5], [4, 3], [4, 5], [4, 6]]) test(`K3: a payment of day ${day} that is missing since the balance of day ${counted} is still added`, async t => {
  const s = await bank(t), rows = [pay('late', day, -20, 9, counted), pay('shop', 6, -31.5)];
  await s.through(3, 8, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -2000, 1], ['shop']]);
  await s.through(9, 11, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['late', 'shop']]);
});

test('F2: a payment this step added is taken back when the bank lists it no more, and saved once when it returns', async t => {
  // `undone` is never listed: it is how the balance gets the money back on day 13. On day 20 the bank books it again.
  const s = await bank(t), late = pay('late', 6, -120, 12, 7), undone = pay('undone', 13, 120, 99, 13);
  const rows = [pay('coffee', 4, -4.75), { ...late, gone: 13 }, undone, pay('shop', 9, -31.5), { ...late, listed: 20, counted: 20 }];
  await s.through(3, 12, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'late', 'shop']]);
  await s.day(13, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'late', 'shop']]);
  await s.day(14, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'shop']]);
  await s.through(15, 19, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'shop']]);
  await s.through(20, 22, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'late', 'shop']]);
});

test('F2: a hold this step added gives way to the final amount', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('hold', 6, -100, 12, 7, { gone: 15 }), pay('released', 15, 100, 99, 15), pay('final', 7, -112.5, 15, 15), pay('shop', 9, -31.5)];
  await s.through(3, 14, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'hold', 'shop']]);
  await s.through(15, 17, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'final', 'shop']]);
});

test('F2: a payment this step added is counted once again after the bank moves its date into the usual days', async t => {
  const s = await bank(t), late = pay('late', 6, -120, 12, 7);
  const rows = [pay('coffee', 4, -4.75), { ...late, gone: 15 }, { ...late, day: 14, listed: 15, counted: 99 }, pay('shop', 9, -31.5)];
  await s.through(3, 14, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await s.through(15, 18, rows);
  assert.deepEqual([state(s.check()), s.saved()], [['match', 0, 0], [['coffee', date(4), -4.75], ['shop', date(9), -31.5], ['late', date(14), -120]]]);
});

test('F2: a payment of the usual read is never taken back', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('usual', 6, -120, 7, 7, { gone: 12 }), pay('undone', 12, 120, 99, 12), pay('shop', 9, -31.5)];
  await s.through(3, 16, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'usual', 'shop']]);
});

// A longer reply that shows only these payments, as if the bank had cut the list off.
const onlyThese = (...ids) => reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, transactions: a.transactions.filter(r => ids.includes(r.id)) })) });
for (const [name, ...left] of [['ends early', 'coffee'], ['has a hole in the middle', 'coffee', 'fuel']])
  test(`K1: a longer list that ${name} takes no saved payment back`, async t => {
    // The refund is in the balance of day 14 and is listed on day 17. On day 15 its difference has the size of the payment
    // this step added on day 12. Other saved payments are missing from that list too, so the list is not whole.
    const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('late', 6, -120, 12, 7), pay('shop', 9, -31.5), pay('fuel', 13, -40), pay('refund', 14, 120, 17, 14)];
    await s.through(3, 14, rows);
    assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'late', 'shop', 'fuel']]);
    await s.day(15, rows, { longer: onlyThese(...left) });
    assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'late', 'shop', 'fuel']]);
    await s.through(16, 18, rows);
    assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'late', 'shop', 'fuel', 'refund']]);
  });

test('K1: a longer list that ends before our payment takes it back only once it shows a newer one', async t => {
  // Nothing newer is saved, so no other missing payment shows that the list was cut off.
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('late', 6, -120, 12, 7), pay('refund', 14, 120, 17, 14)];
  await s.through(3, 14, rows);
  for (const d of [15, 16]) await s.day(d, rows, { longer: onlyThese('coffee') });
  assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'late']]);
  await s.through(17, 18, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'late', 'refund']]);
  // This one the bank has really dropped.
  const r = await bank(t), dropped = [pay('coffee', 4, -4.75), pay('late', 6, -120, 12, 7, { gone: 13 }), pay('undone', 13, 120, 99, 13), pay('shop', 16, -31.5)];
  await r.through(3, 16, dropped);
  assert.deepEqual([state(r.check()), names(r)], [['gap', 12000, 1], ['coffee', 'late']]);
  await r.through(17, 18, dropped);
  assert.deepEqual([state(r.check()), names(r)], [['match', 0, 0], ['coffee', 'shop']]);
});

test('K1: a payment the bank has dropped is taken back even when another one has only got a new reference', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('late', 6, -120, 12, 7, { gone: 13 }), pay('shop', 9, -31.5, 10, 10, { gone: 13 }),
    pay('shop-new', 9, -31.5, 13, 99), pay('undone', 13, 120, 99, 13)];
  await s.through(3, 14, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'shop']]);
});

const reviewDays = async (s, from, to, now) => {
  const scope = { accountRef: s.ref('main'), from: date(from), to: date(to), now: at(now) }, preview = await maintainSimpleFinCoverage(s.f.env, scope);
  await maintainSimpleFinCoverage(s.f.env, { ...scope, dryRun: false, approve: preview.plan_hash, confirmSourceComparison: true });
};
for (const [name, longer, before] of [
  ['the list is older than the balance', reply => Response.json({ accounts: reply.accounts.map(a => ({ ...a, 'balance-date': a['balance-date'] - 86400 })) })],
  ['the owner has confirmed what the payment is', null, s => s.f.raw("UPDATE fin_transactions SET category='rent',category_basis_state='confirmed' WHERE external_id='late'")],
  ['the owner has compared those days with the bank', null, s => reviewDays(s, 3, 8, 12)],
]) test(`F2: nothing is taken back when ${name}`, async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('bread', 6, -3.1), pay('late', 7, -120, 12, 8, { gone: 13 }), pay('undone', 13, 120, 99, 13), pay('shop', 9, -31.5)];
  await s.through(3, 12, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await before?.(s);
  await s.through(13, 16, rows, { longer });
  assert.deepEqual([state(s.check()), names(s)], [['gap', 12000, 1], ['coffee', 'bread', 'late', 'shop']]);
});

test('F3: pay, a purchase and its own refund, all listed late, are the whole difference and are all saved', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('payroll', 11, -800, 14, 11), pay('tools', 11, -64.2, 14, 11), pay('tools-back', 11, 64.2, 14, 11)];
  await s.through(3, 13, rows);
  assert.deepEqual(state(s.check()), ['gap', -80000, 1]);
  await s.day(14, rows);
  assert.deepEqual([state(s.check()), names(s).sort()], [['match', 0, 0], ['coffee', 'payroll', 'tools', 'tools-back']]);
});

test('K2: a listed payment is not left out while its refund is still on the way', async t => {
  // On day 13 the refund of the tools is in the balance but not in the list, so the rent alone makes the difference.
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('tools', 8, -64.2, 13, 9), pay('rent', 9, -35, 13, 10), pay('tools-back', 12, 64.2, 16, 13)];
  await s.through(3, 15, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -3500, 1], ['coffee']]);
  await s.through(16, 18, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'tools', 'rent', 'tools-back']]);
});

test('K2: a payment the opening balance may have held does not hold up a later one', async t => {
  // The opening balance of day 2 held the payment dated day 5. It is listed late, and so is the one that is missing.
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), held('early', 5, -12, 9), pay('late', 8, -20, 12, 9)];
  await s.through(3, 11, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -2000, 1], ['coffee']]);
  await s.through(12, 14, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'late']]);
});

test('F4: saved payments that get new references do not hide a late payment', async t => {
  const s = await bank(t), plain = [];
  for (let d = 3; d < 24; d++) plain.push(pay('a' + d, d, -5 - d / 100), pay('b' + d, d, -60 - d / 100));
  // The bank gives every payment a new reference five days after its date.
  const rows = plain.flatMap(r => [{ ...r, gone: r.day + 5 }, { ...r, id: 'new-' + r.id, listed: r.day + 5, counted: 99 }]).concat(pay('late', 12, -1234.56, 20, 13));
  await s.through(3, 19, rows);
  assert.deepEqual(state(s.check()), ['gap', -123456, 1]);
  await s.day(20, rows);
  assert.deepEqual([state(s.check()), names(s).filter(id => id === 'late').length, s.saved().length], [['match', 0, 0], 1, plain.filter(r => r.listed <= 20).length + 1]);
});

test('F5: an account that is swept to the same balance every day finds its late sweep', async t => {
  const s = await bank(t, { accounts: [{ id: 'main', opening: 2500 }] }), rows = [];
  for (let d = 3; d < 15; d++) rows.push(pay('in' + d, d, 300 + d), pay('sweep' + d, d, -300 - d, d === 7 ? 12 : d + 1));
  await s.through(3, 11, rows);
  assert.deepEqual([state(s.check()), s.check().bank_position_minor], [['gap', -30700, 1], 250000]);
  await s.day(12, rows);
  assert.deepEqual([state(s.check()), names(s).includes('sweep7')], [['match', 0, 0], true]);
});

test('F6: a list of the last 30 days does not hide a missing weekly payment', async t => {
  // Older payments of the same size have only left the list; the new one is not one of them.
  const s = await bank(t), rows = [4, 11, 18, 25, 32, 39, 46].map(d => pay('pay' + d, d, -800, d === 39 ? 44 : d + 1, d + 1, { gone: d + 31 }));
  await s.through(3, 43, rows);
  assert.deepEqual(state(s.check()), ['gap', -80000, 1]);
  await s.day(44, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], without(rows, 'pay46')]);
});

test('F8: among many missing payments a part that fits by accident proves nothing', async t => {
  // The bank never lists a deposit of 10.00. All seven payments but the one of 10.00 make the difference to the cent.
  const s = await bank(t), late = [10, 20, 40, 80, 160, 320, 640].map(usd => pay('out' + usd, 11, -usd, 14, 11));
  const rows = [pay('coffee', 4, -4.75), ...late, pay('never', 11, 10, 99, 11)];
  await s.through(3, 18, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -126000, 1], ['coffee']]);
});

test('F9: eighteen payments in and out that were missing at the update are all saved together', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75)];
  for (const d of [11, 18, 25, 32, 39, 46]) rows.push(pay('pay' + d, d, -800, d + 3), pay('card' + d, d, -31.25 - d, d + 3), pay('deposit' + d, d, 912.4 + d, d + 3));
  // Until day 50 every longer read is refused: the database of the version before this one.
  await s.through(3, 50, rows, { longer: () => new Response('', { status: 400 }) });
  assert.deepEqual([state(s.check())[0], names(s)], ['gap', ['coffee']]);
  await s.day(51, rows);
  assert.deepEqual([state(s.check()), s.saved().length], [['match', 0, 0], 19]);
});

test('F10: a missing payment of the opening day closes although another one of that day cleared later', async t => {
  const s = await bank(t), rows = [pay('missing', 2, -514.36, 7, 3), pay('slow', 2, -10, 3, 4)];
  await s.through(3, 6, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -51436, 1], ['slow']]);
  await s.day(7, rows);
  assert.deepEqual([state(s.check()), names(s).sort()], [['match', 0, 0], ['missing', 'slow']]);
});

test("F11: a payment inside the days of the owner's confirmed opening is not added, and the confirmation stays", async t => {
  const s = await bank(t), rows = [held('inside', 2, -90, 3), pay('shop', 5, -31.5), pay('late', 8, -300, 12, 10)];
  await s.through(3, 8, rows);
  assert.deepEqual(state(s.check()), ['gap', 9000, 1]);
  const ask = { kind: 'bank_opening', account_slug: s.check().account_slug }, preview = await reviewBankOpening(s.f.env, { ...ask, dry_run: true });
  assert.equal((await reviewBankOpening(s.f.env, { ...ask, dry_run: false, approve: preview.plan_hash, statement: "That's right" })).saved, true);
  await s.day(9, rows);
  assert.deepEqual(state(s.check()), ['match', 0, 0]);
  await s.through(10, 16, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -30000, 1], ['inside', 'shop']]);
});

test('F13: the longer read asks for at most 45 days, whatever the bank says about longer ones', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('late', 55, -20, 60, 56), pay('shop', 57, -31.5)];
  await s.through(3, 59, rows);
  const longer = reply => Response.json({ ...reply, ...(s.asked(60)[1] > 45 && { errlist: [{ code: 'gen.api', msg: 'This range was cut to 45 days.' }] }) });
  await s.day(60, rows, { longer });
  assert.deepEqual([state(s.check()), names(s), s.asked(60)], [['match', 0, 0], ['coffee', 'late', 'shop'], [3, 45]]);
});

test('F13: a read cut to 45 days tells nothing about the last days: an equal payment saved there is not gone', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.75), pay('late', 10, -20, 46, 11), pay('same', 45, -20)];
  await s.through(3, 46, rows);
  assert.deepEqual([state(s.check()), names(s), s.asked(46)], [['match', 0, 0], ['coffee', 'late', 'same'], [3, 45]]);
});

// The owner fills the older months from a bank file: only what the live account does not have, then the link.
const fill = async (s, day, rows) => {
  const usd = amount => amount > 0 ? amount.toFixed(2) : '';
  const csv = ['Date,Description,Debit,Credit', ...rows.map(([d, text, amount]) => [date(d), text, usd(-amount), usd(amount)].join()), ''].join('\n');
  const envelope = readBankExport(csv, { name: 'older.csv', format: 'csv', accountHint: { accountKey: 'house-older', institution: 'Example Bank', accountKind: 'checking' } });
  assert.equal((await importBankExport(s.f.env, envelope, { entitySlug: 'owner-business', now: at(day) })).imported, true);
  const link = { manualSlug: 'house-older', liveSlug: s.check().account_slug, now: at(day) }, plan = await maintainAccountLink(s.f.env, link);
  assert.equal((await maintainAccountLink(s.f.env, { ...link, dryRun: false, approve: plan.plan_hash })).complete, true);
};
for (const [name, late, older] of [
  ['the words of the bank file', ['late'], [[6, 'POS PURCHASE 4411 STORE', -120]]],
  ['the words of the bank file one day earlier', ['late'], [[5, 'POS PURCHASE 4411 STORE', -120]]],
  ['the same words twice', ['late-a', 'late-b'], [[6, 'SYNTHETIC STORE', -120], [6, 'SYNTHETIC STORE', -120]]],
]) test(`K4: a late payment that the linked older bank file already holds is counted once, with ${name}`, async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.5), ...late.map(id => pay(id, 6, -120, 14, 7, { text: 'SYNTHETIC STORE' })), pay('shop', 9, -31.5)];
  const spent = async d => (await queryMoney(s.f.env, { sql: "SELECT SUM(amount_minor) AS cents FROM txn WHERE direction='outflow'",
    period_from: date(-58), period_to: date(31) }, { now: () => Date.parse(at(d)) + 60_000 })).rows[0].cents / 100;
  await s.through(3, 10, rows);
  await fill(s, 10, [[-58, 'SYNTHETIC GROCER', -50], ...older]);
  const right = 4.5 + 31.5 + 50 + 120 * late.length;
  assert.equal(await spent(10), right);
  await s.through(11, 16, rows);
  // The live account is still short of it, and the page keeps saying so.
  assert.deepEqual([await spent(16), state(s.check()), names(s)], [right, ['gap', -12000 * late.length, 1], ['coffee', 'shop']]);
});

test('K4: once the owner has chosen the bank feed for those dates, the late payment is added and counted once', async t => {
  // Two real, equal purchases. The file holds only the late one, and the choice pairs it with the other one: one too few until the bank lists it.
  const s = await bank(t), rows = [pay('coffee', 4, -4.5), pay('late', 6, -4.5, 14, 7), pay('shop', 9, -31.5)];
  const spent = async d => (await queryMoney(s.f.env, { sql: "SELECT SUM(amount_minor) AS cents FROM txn WHERE direction='outflow'",
    period_from: date(-58), period_to: date(31) }, { now: () => Date.parse(at(d)) + 60_000 })).rows[0].cents / 100;
  await s.through(3, 10, rows);
  await fill(s, 10, [[-58, 'SYNTHETIC GROCER', -50], [6, 'POS PURCHASE 4411 CAFE', -4.5]]);
  await decideFeedReplacement(s.f.env, { selector: s.check().account_slug, undo: false, now: at(10) });
  assert.equal(await spent(10), 50 + 4.5 + 31.5);
  await s.through(11, 16, rows);
  assert.deepEqual([await spent(16), state(s.check()), names(s)], [50 + 4.5 + 4.5 + 31.5, ['match', 0, 0], ['coffee', 'late', 'shop']]);
});

test('K4: a late payment that only the file holds does not keep the next late one out, and the choice of the bank feed ends the difference', async t => {
  const s = await bank(t), rows = [pay('coffee', 4, -4.5), pay('late', 6, -120, 14, 7), pay('shop', 9, -31.5), pay('next', 18, -35, 26, 19), pay('fuel', 21, -40)];
  const spent = async d => (await queryMoney(s.f.env, { sql: "SELECT SUM(amount_minor) AS cents FROM txn WHERE direction='outflow'",
    period_from: date(-58), period_to: date(31) }, { now: () => Date.parse(at(d)) + 60_000 })).rows[0].cents / 100;
  await s.through(3, 10, rows);
  await fill(s, 10, [[-58, 'SYNTHETIC GROCER', -50], [6, 'POS PURCHASE 4411 STORE', -120]]);
  await s.through(11, 25, rows);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -15500, 1], ['coffee', 'shop', 'fuel']]);
  await s.through(26, 27, rows);
  assert.deepEqual([await spent(27), state(s.check()), names(s)], [50 + 4.5 + 120 + 31.5 + 35 + 40, ['gap', -12000, 1], ['coffee', 'shop', 'next', 'fuel']]);
  await decideFeedReplacement(s.f.env, { selector: s.check().account_slug, undo: false, now: at(27) });
  await s.day(28, rows);
  assert.deepEqual([await spent(28), state(s.check()), names(s)], [50 + 4.5 + 120 + 31.5 + 35 + 40, ['match', 0, 0], ['coffee', 'late', 'shop', 'next', 'fuel']]);
});

test('K4: a late payment that the linked older bank file does not hold is still added', async t => {
  // The file has the same amount four days earlier, and coming in instead of going out.
  const s = await bank(t), rows = [pay('coffee', 4, -4.5), pay('shop', 9, -31.5), pay('late', 10, -120, 14, 11)];
  await s.through(3, 10, rows);
  await fill(s, 10, [[-58, 'SYNTHETIC GROCER', -50], [6, 'SYNTHETIC STORE', -120], [10, 'SYNTHETIC STORE', 120]]);
  await s.through(11, 16, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['coffee', 'shop', 'late']]);
});

/* ---------- what must stay as it is ---------- */

test('one ordinary account beside a late payment does not change at all', async t => {
  // The same card twice: once beside an account whose late payment is found on day 10, once beside a quiet one.
  const card = [pay('fuel', 4, -31.2), pay('same-1', 6, -4.5), pay('same-2', 6, -4.5), pay('refund', 9, 12, 11), pay('paid', 12, 300)].map(r => ({ ...r, account: 'card' }));
  const read = async (rows, watched) => {
    const s = await bank(t, { accounts: [{ id: 'main', opening: 10000 }, { id: 'card', opening: -1200, name: 'Credit Card' }] }), slug = 'simplefin-' + s.ref('card').slice(4), days = [];
    // After the usual read of day 10 every write to a row of the card is noted.
    const longer = reply => {
      if (watched) for (const [table, key, value] of [['fin_transactions', 'account_slug', slug], ['fin_accounts', 'account_slug', slug], ['fin_account_coverage', 'account_slug', slug],
        ['fin_balance_snapshots', 'account_slug', slug], ['bank_balance_checks', 'account_ref', s.ref('card')], ['simplefin_account_assignments', 'account_ref', s.ref('card')]])
        for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) s.f.env.DB.exec(`CREATE TABLE IF NOT EXISTS touched (what TEXT);
          CREATE TRIGGER touched_${table}_${event} AFTER ${event} ON ${table} WHEN ${row}.${key}='${value}' BEGIN INSERT INTO touched VALUES ('${event} ${table}'); END`);
      return Response.json(reply);
    };
    for (let d = 3; d <= 14; d++) {
      await s.day(d, rows, d === 10 ? { longer } : {});
      if (d === 10 && watched) {
        assert.deepEqual([s.asked(10).length, state(s.check())], [2, ['match', 0, 0]]);
        assert.deepEqual(s.f.rows('SELECT what,COUNT(*) AS n FROM touched GROUP BY what'), []);
        for (const { name } of s.f.rows("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'touched_%'")) s.f.env.DB.exec(`DROP TRIGGER ${name}`);
      }
      const told = (await readBankBalanceChecks(s.f.env, { now: Date.parse(at(d)) + 60_000, owner: true })).checks.find(c => c.account_slug === slug);
      const { ledger_fingerprint: _marks, ...check } = s.check('card');
      days.push(JSON.stringify([d, told, check, s.f.rows(`SELECT * FROM fin_transactions WHERE account_slug=? ORDER BY txn_uid`, slug).map(({ id, ...row }) => row),
        s.f.rows('SELECT * FROM fin_account_coverage WHERE account_slug=? ORDER BY id', slug).map(({ id, ...row }) => row)])
        .replaceAll(slug.slice(10), 'ACCOUNT').replaceAll(check.item_ref, 'BANK').replaceAll(/:event:[a-f0-9]{64}/g, ':event').replaceAll(/\[(\d+),\\"primary/g, '[ROW,\\"primary'));
    }
    return days;
  };
  const beside = await read([...card, pay('late', 5, -20, 10, 6)], true), alone = await read(card, false);
  assert.deepEqual(beside, alone);
});

for (const [name, stop, rows, ...either] of [
  ['adds', 10, [pay('coffee', 4, -4.75), pay('late', 5, -20, 10, 6), pay('late-2', 6, -7.5, 10, 7)], ['coffee'], ['coffee', 'late', 'late-2']],
  ['takes back', 14, [pay('coffee', 4, -4.75), pay('late', 6, -120, 12, 7, { gone: 13 }), pay('undone', 13, 120, 99, 13), pay('shop', 9, -31.5)], ['coffee', 'late', 'shop'], ['coffee', 'shop']],
]) test(`a run that is stopped at any point while it ${name} saves nothing twice and loses nothing`, async t => {
  for (let k = 0, total = Infinity; k <= total; k++) {
    const s = await bank(t), live = s.f.env.DB;
    await s.through(3, stop - 1, rows);
    assert.deepEqual([state(s.check())[0], names(s)], ['gap', either[0]]);
    // After the longer reply only k more calls reach the database, as if the Worker had been stopped there.
    let done = 0, over = false;
    const gate = async call => { if (over && done >= k) throw Error('stopped'); if (over) done++; return call(); };
    const wrap = q => ({ ...q, bind: (...values) => wrap(q.bind(...values)), all: () => gate(() => q.all()), first: () => gate(() => q.first()), run: () => gate(() => q.run()) });
    s.f.env.DB = { prepare: sql => wrap(live.prepare(sql)), exec: sql => gate(() => live.exec(sql)), batch: list => gate(() => live.batch(list)) };
    await s.day(stop, rows, { longer: reply => { over = true; return Response.json(reply); } });
    s.f.env.DB = live;
    if (done < k) total = k;
    assert.ok(either.some(ids => String(ids) === String(names(s))), `stopped after ${k}: ${names(s)}`);
    await s.through(stop + 1, stop + 2, rows);
    assert.deepEqual([k, state(s.check()), names(s)], [k, ['match', 0, 0], either[1]]);
    assert.ok(s.asked(stop).length === 2 && s.asked(stop + 2).length === 1);
  }
});

test('A late list that fits today still leaves an earlier unexplained round trip open', async t => {
  const s = await bank(t);
  const rows = [pay('first', 4, -5), pay('tools', 6, -170, 16), pay('rent', 8, -55, 14),
    pay('refund', 11, 170, 16), pay('credit', 12, 226, 14)];
  await s.through(3, 14, rows);
  assert.ok(s.asked(14).length === 2);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -5500, 1], ['first', 'credit']]);
  await s.through(15, 17, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['first', 'tools', 'rent', 'refund', 'credit']]);
});

test('An earlier charge cannot fill the gap left by a second charge after a refund', async t => {
  const s = await bank(t);
  const rows = [pay('first', 4, -5), pay('tools', 6, -138, 10), pay('rent', 8, -54, 13),
    pay('refund', 11, 138, 15), pay('other', 12, -138, 16), pay('credit', 12, 281, 13)];
  await s.through(3, 13, rows);
  assert.ok(s.asked(13).length === 2);
  assert.deepEqual([state(s.check()), names(s)], [['gap', -19200, 1], ['first', 'credit']]);
  await s.through(14, 17, rows);
  assert.deepEqual([state(s.check()), names(s).sort()], [['match', 0, 0], ['credit', 'first', 'other', 'refund', 'rent', 'tools']]);
});

test('opposite omissions leave a useful balance and subtotal without certifying either gross total', async t => {
  const s = await bank(t);
  const rows = [pay('listed', 4, -20), pay('unlisted', 6, -81.43, 99), pay('unlisted-return', 6, 81.43, 99)];
  await s.through(3, 12, rows);
  assert.deepEqual([state(s.check()), names(s)], [['match', 0, 0], ['listed']]);
  const now = Date.parse(at(12)) + 60_000;
  const answer = await queryMoney(s.f.env, { sql: 'SELECT SUM(amount_minor) AS cents FROM fin_transactions',
    period_end: date(12) }, { now: () => now });
  assert.equal(answer.rows[0].cents, 2000);
  assert.ok(answer.confidence.percent < 90);
  const owner = await readBankBalanceChecks(s.f.env, { now, owner: true });
  assert.equal(owner.checks[0].state, 'net_only');
  assert.equal(owner.reason, null);
  assert.deepEqual(owner.checkup_lines, []);
  for (const text of [owner.coverage_text, answer.bank_tie_out.coverage_text]) {
    assert.match(text, /add up.*USD 0\.00.*2026-12-12.*statement/i);
    assert.doesNotMatch(text, /Matches the bank|off by|confidence|\d+%/i);
  }
});

test('a current statement comparison proves the postings only while those exact rows are covered', async t => {
  const s = await bank(t);
  await s.through(3, 12, [pay('listed', 4, -20), pay('received', 6, 40)]);
  const scope = { accountRef: s.ref('main'), from: date(2), to: date(12), now: at(12, 16) };
  const preview = await maintainSimpleFinCoverage(s.f.env, scope);
  assert.equal(preview.transaction_count, 2);
  const approved = await maintainSimpleFinCoverage(s.f.env, { ...scope, dryRun: false, approve: preview.plan_hash, confirmSourceComparison: true });
  assert.equal(approved.mutation_count, 1);
  const read = async () => (await readBankBalanceChecks(s.f.env, {now: Date.parse(at(12, 17)), owner: true})).checks[0];
  const checked = await read();
  assert.equal(checked.state, 'match');
  assert.match(checked.text, /Matches the bank as of 2026-12-12/);
  const help = () => helpBankTieOutStatus(s.f.env, { now: Date.parse(at(12, 17)) });
  assert.equal(await help(), 'verified');
  s.f.raw("UPDATE fin_transactions SET description='Edited after comparison' WHERE external_id='listed'");
  const changed = await read();
  assert.equal(changed.state, 'net_only');
  assert.equal(await help(), 'unavailable');
  assert.match(changed.text, /statement/);
  assert.doesNotMatch(changed.text, /Matches the bank/);
});

test('a different bank reference stays visible outside spending until both payments appear together', async t => {
  const s = await bank(t), first = pay('original', 5, -120), next = pay('second', 5, -120, 7);
  await s.through(3, 6, [first]);
  assert.deepEqual(names(s), ['original']);
  await s.day(7, [{ ...first, gone: 7 }, next]);
  assert.equal(s.f.first("SELECT COUNT(*) n FROM simplefin_stage_transactions WHERE provider_transaction_id='second'").n, 1);
  assert.deepEqual(names(s), ['original']);
  assert.equal(s.check().gap_minor, -12000);
  assert.match(await s.told(7), /possible repeat.*USD 120\.00.*2026-12-05.*statement/i);
  await s.day(8, [first, next]);
  assert.deepEqual(names(s), ['original', 'second']);
  assert.equal(s.check().gap_minor, 0);
  assert.doesNotMatch(await s.told(8), /possible repeat|Matches the bank/i);
});

test('a longer read cannot use a renamed reference to pay for an unseen debit', async t => {
  const s = await bank(t), first = pay('original', 4, -20);
  const rows = [{...first, gone: 10}, {...first, id: 'renamed', listed: 10, counted: 99}, pay('missing', 8, -20, 99)];
  await s.through(3, 12, rows);
  assert.equal(s.asked(12).length, 2);
  assert.deepEqual([s.check().gap_minor, names(s)], [-2000, ['original']]);
  assert.match(await s.told(12), /possible repeat.*USD 20\.00.*2026-12-04.*statement/i);
});

test('a return across the first full pair of daily balances cannot hide the earlier purchase', async t => {
  const s = await bank(t);
  const rows = [pay('first', 4, -86), pay('tools', 5, -64.20, 10), pay('rent', 6, -35, 10),
    pay('return', 8, 64.20, 13), pay('credit', 10, 15.35)];
  await s.through(3, 18, rows);
  assert.ok(s.asked(10).length === 2);
  assert.deepEqual(names(s), ['first', 'tools', 'rent', 'return', 'credit']);
  assert.equal(s.check().gap_minor, 0);
});

test('a linked file arriving after equal purchases and a credit keeps each movement once in both money readers', async t => {
  const { readEffectiveAccounts, readEffectiveTransactions } = await import('../src/lib/ledger-reader.js');
  const s = await bank(t);
  await s.through(3, 9, [pay('one', 5, -120), pay('two', 5, -120), pay('back', 6, 120.01)]);
  await fill(s, 9, [[5, 'OLDER PURCHASE', -120], [5, 'OLDER PURCHASE', -120], [6, 'OLDER CREDIT', 120.01]]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n, 6);
  const args = {from:date(1), through:date(9), sql:"SELECT id,amount_minor,direction FROM txn ORDER BY id"};
  const answer = await queryMoney(s.f.env,args,{now:()=>Date.parse(at(9))+60000});
  const ledger = await readEffectiveTransactions(s.f.env, await readEffectiveAccounts(s.f.env), {from:date(1),to:date(9)});
  assert.deepEqual(answer.rows.map(r=>[r.amount_minor,r.direction]), [[12000,'outflow'],[12000,'outflow'],[12001,'inflow']]);
  assert.deepEqual(ledger.map(r=>r.id).sort(), answer.rows.map(r=>r.id).sort());
  assert.match(answer.bank_tie_out.coverage_text,/possible repeat.*file.*statement/i);
  assert.ok(answer.confidence.percent < 90);
});

test('an exact replacement proposal retains both source rows but contributes only one payment', async t => {
  const s = await bank(t);
  const original = pay('before', 5, -120, 6, 6, { transacted: 4, text: 'CARD PAYMENT' });
  const rows = [{ ...original, gone: 7 }, { ...original, id: 'after', listed: 7, counted: 99 }];
  await s.through(3, 7, rows);
  assert.equal(s.f.first('SELECT COUNT(*) n FROM simplefin_transaction_lineage WHERE revoked_at IS NULL').n, 1);
  assert.equal(s.saved().length, 2);
  const query = async () => queryMoney(s.f.env, { sql: 'SELECT SUM(amount_minor) AS cents FROM txn',
    from:date(1), through:date(8) }, { now: () => Date.parse(at(7)) + 60000 });
  const answer = await query();
  assert.equal(answer.rows[0].cents, 12000);
  assert.match(answer.bank_tie_out.coverage_text, /possible repeat.*USD 120\.00.*statement/i);
  assert.ok(answer.confidence.percent < 90);
});

test('the repeat notice names the one bank payment set aside when the file lists two', async t => {
  const s = await bank(t);
  await s.through(3, 9, [pay('one', 5, -120)]);
  await fill(s, 9, [[5, 'OLDER PURCHASE', -120], [5, 'OLDER PURCHASE', -120]]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n, 3);
  const answer = await queryMoney(s.f.env, { sql: 'SELECT SUM(amount_minor) AS cents FROM txn',
    from: date(1), through: date(9) }, { now: () => Date.parse(at(9)) + 60_000 });
  assert.equal(answer.rows[0].cents, 24000);
  assert.match(answer.bank_tie_out.coverage_text, /Bank payments totaling USD 120\.00 on 2026-12-05/);
  assert.doesNotMatch(answer.bank_tie_out.coverage_text, /240\.00/);
});

test('a late bank reference set aside for a linked file is visible until the owner selects the feed', async t => {
  const s = await bank(t);
  const rows = [pay('coffee', 4, -4.5), pay('late', 6, -120, 14, 7), pay('shop', 9, -31.5)];
  await s.through(3, 10, rows);
  await fill(s, 10, [[6, 'OLDER PURCHASE', -120]]);
  await s.through(11, 16, rows);
  assert.equal(s.asked(16).length, 2);
  assert.deepEqual([s.check().gap_minor,names(s)], [-12000,['coffee','shop']]);
  assert.match(await s.told(16), /Bank payments totaling USD 120\.00 on 2026-12-06/);
  await decideFeedReplacement(s.f.env, { selector: s.check().account_slug, undo: false, now: at(16) });
  await s.through(17, 18, rows);
  assert.deepEqual([s.check().gap_minor,names(s)], [0,['coffee','late','shop']]);
  assert.doesNotMatch(await s.told(18), /possible repeats/i);
});

test('a file that mirrors several bank days and adds a second equal debit keeps that debit in both readers', async t => {
  const { readEffectiveAccounts, readEffectiveTransactions } = await import('../src/lib/ledger-reader.js');
  const s = await bank(t);
  const days = [4, 5, 6, 7, 8];
  const payments = days.map(day => pay('card-' + day, day, -day));
  await s.through(3, 10, payments);
  await fill(s, 10, [...days.map(day => [day, 'EARLIER COPY', -day]), [6, 'EXTRA DEBIT', -6]]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM fin_transactions').n, 11);
  const answer = await queryMoney(s.f.env, { sql: 'SELECT id,amount_minor FROM txn ORDER BY id',
    from: date(1), through: date(10) }, { now: () => Date.parse(at(10)) + 60_000 });
  assert.deepEqual(answer.rows.map(r => r.amount_minor).sort(), [400,500,600,600,700,800]);
  // Three agreeing daily balances establish a live interval for the ledger reader.
  await s.day(11, payments);
  const ledger = await readEffectiveTransactions(s.f.env, await readEffectiveAccounts(s.f.env), { from: date(1), to: date(10) });
  assert.deepEqual(ledger.map(r => r.id).sort(), answer.rows.map(r => r.id).sort());
  assert.match(answer.bank_tie_out.coverage_text, /possible repeat.*statement/i);
  assert.ok(answer.confidence.percent < 90);
});
