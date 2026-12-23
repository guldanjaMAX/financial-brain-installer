import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { POSTED_HISTORY_REVISION, assignSimpleFinAccountEntity, claimSimpleFinAccess, repairSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';

// SimpleFIN recommends at most 45 days for one request and says that a longer one may be cut. A cut
// answer looks complete, so days would be missing without a word. This made-up SimpleFIN is strict:
// it refuses a longer request, and one from a program that does not give its name.
const TODAY = '2026-12-22', DAY = 86_400;
const noon = day => Date.parse(`${day}T12:00:00Z`) / 1000, dayOf = epoch => new Date(epoch * 1000).toISOString().slice(0, 10);
const later = (day, days) => dayOf(noon(day) + days * DAY), dollars = minor => (minor / 100).toFixed(2);
// One made-up payment every third day for two years, each with its own amount.
const LEDGER = Array.from({ length: 243 }, (_, n) => ({ id: `fee-${n}`, day: later(TODAY, -3 * n), minor: 1_000 + 37 * n })).reverse();
const between = (from, to) => LEDGER.filter(fee => fee.day >= from && fee.day <= to);
const shown = fee => ({ id: fee.id, posted: noon(fee.day), amount: '-' + dollars(fee.minor), description: 'SYNTHETIC ' + fee.id });
const saves = fees => fees.map(({ day, minor }) => ({ day, minor }));

async function bank(t) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43) } });
  t.after(() => f.close());
  const access = new URL('https://bridge.invalid/access'), names = [];
  access.username = 'synthetic'; access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'short-request-claim-01', now: `${TODAY}T15:00:00.000Z`, setupToken: btoa('https://bridge.invalid/claim'),
    fetchImpl: async request => { names.push(request.headers.get('user-agent')); return new Response(access.href); } });
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  /** One daily read. `edit` changes what this answer shows, `asked` lists the first and last day of every request. */
  const run = async (day, { edit = accounts => accounts, clock = '16:00:00' } = {}) => {
    const asked = [];
    const report = await runSimpleFinMaintenance(f.env, { now: `${day}T${clock}.000Z`, daily: true, scheduled: true, fetchImpl: async request => {
      const query = new URL(request.url).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
      const range = { from: dayOf(start), to: dayOf(end - 1) };
      asked.push(`${range.from} to ${range.to}`);
      names.push(request.headers.get('user-agent'));
      if (end - start > 45 * DAY || !request.headers.get('user-agent')) return new Response('', { status: 400 });
      const accounts = edit([{ id: 'main', name: 'Checking', currency: 'USD', balance: dollars(5_000_000 - LEDGER.reduce((sum, fee) => sum + fee.minor, 0)),
        'balance-date': noon(day), transactions: between(range.from, range.to).map(shown) }], range);
      return accounts instanceof Response ? accounts : Response.json({ errlist: [], accounts });
    } });
    return { ...report.items[0], asked };
  };
  const assign = async () => assignSimpleFinAccountEntity(f.env, { request_id: 'short-request-assign-01', entity_slug: 'owner-business',
    account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: `${TODAY}T17:00:00.000Z` });
  const saved = () => f.rows('SELECT posted_on AS day,amount_minor AS minor FROM fin_transactions WHERE removed_at IS NULL AND superseded_by_id IS NULL ORDER BY posted_on').map(row => ({ ...row }));
  const history = (from, to) => f.raw('UPDATE simplefin_connections SET backfill_start=?,backfill_next=?,backfill_end=?', from, from, to);
  return { f, run, assign, saved, history, names };
}

test('every request to SimpleFIN gives the name of the program', async t => {
  const s = await bank(t);
  s.history('2026-12-20', '2026-12-21');
  await s.run(TODAY);
  await repairSimpleFinAccess(s.f.env, { itemRef: s.f.first('SELECT item_ref FROM simplefin_connections').item_ref, now: `${TODAY}T18:00:00.000Z`,
    fetchImpl: async request => { s.names.push(request.headers.get('user-agent')); return new Response('', { status: 503 }); } }).catch(() => {});
  assert.ok(s.names.length >= 3, 'the claim, the read and the repair of the sign-in');
  assert.deepEqual([...new Set(s.names)], ['FinancialBrain']);
});

const PARTS = ['2026-09-24 to 2026-11-07', '2026-11-08 to 2026-12-22'];

test('the first day brings 90 days and the next days two years, never more than 45 days at a time and exact to the cent', async t => {
  const s = await bank(t);
  const first = await s.run(TODAY);
  assert.deepEqual([first.ok, first.partial, first.asked], [true, false, PARTS]);
  await s.assign();
  assert.deepEqual(s.saved(), saves(between('2026-09-24', TODAY)));
  let day = TODAY, runs = 0;
  while (s.f.first('SELECT backfill_next<=backfill_end AS owed FROM simplefin_connections').owed) {
    const next = await s.run(day = later(day, 1));
    assert.deepEqual([next.ok, next.partial], [true, false]);
    assert.ok(next.asked.length <= 4, 'three requests for the history and the one for today');
    assert.ok(++runs <= 6, 'two years are in after a week');
  }
  assert.deepEqual(s.saved(), saves(LEDGER));
  assert.deepEqual({ ...s.f.first('SELECT state,gap_minor FROM bank_balance_checks') }, { state: 'match', gap_minor: 0 });
});

// Before this change one request could ask for 90 days. One that is still open keeps its own dates.
const open = (s, from, to, n) => s.f.raw(`INSERT INTO simplefin_sync_windows (item_ref,window_start,window_end,state,fetched_at,staging_revision)
  SELECT item_ref,?,?,'staged','2026-12-21T16:00:00.000Z',? FROM simplefin_connections`, from, to, `${POSTED_HISTORY_REVISION}~2026-12-21:0${n}:earlier`);

test('older requests for 90 days that are still open are asked in two parts and closed as they were, inside three requests a run', async t => {
  const s = await bank(t);
  s.history('2026-09-24', '2026-12-21');
  await s.run(TODAY); await s.assign();
  s.f.raw("UPDATE simplefin_connections SET backfill_start='2026-03-28',backfill_next='2026-03-28',backfill_end='2026-09-23'");
  open(s, '2026-03-28', '2026-06-25', 1); open(s, '2026-06-26', '2026-09-23', 2);
  assert.deepEqual((await s.run('2026-12-23')).asked, ['2026-12-21 to 2026-12-23', '2026-03-28 to 2026-05-11', '2026-05-12 to 2026-06-25']);
  assert.deepEqual((await s.run('2026-12-24')).asked, ['2026-12-22 to 2026-12-24', '2026-06-26 to 2026-08-09', '2026-08-10 to 2026-09-23']);
  assert.equal(s.f.first("SELECT COUNT(*) AS n FROM simplefin_sync_windows WHERE state<>'promoted' OR revision<>staging_revision").n, 0);
  assert.equal(s.f.first('SELECT backfill_next FROM simplefin_connections').backfill_next, '2026-09-24');
  assert.deepEqual(s.saved(), saves(between('2026-03-28', TODAY)));
});

const border = shown(LEDGER.find(fee => fee.day >= '2026-11-08'));
const older = range => range.to === '2026-11-07', addTo = (accounts, row) => accounts.map(account => ({ ...account, transactions: [...account.transactions, row] }));

test('a payment that both parts show is counted once', async t => {
  const s = await bank(t);
  assert.equal((await s.run(TODAY, { edit: (accounts, range) => older(range) ? addTo(accounts, border) : accounts })).ok, true);
  await s.assign();
  assert.deepEqual(s.saved(), saves(between('2026-09-24', TODAY)));
});

for (const [name, edit] of Object.entries({
  'the same payment with another amount': accounts => addTo(accounts, { ...border, amount: '-0.01' }),
  'another currency for the same account': accounts => accounts.map(account => ({ ...account, currency: 'EUR' })),
})) test(`${name} in the other part: nothing is saved`, async t => {
  const s = await bank(t);
  assert.equal((await s.run(TODAY, { edit: (accounts, range) => older(range) ? edit(accounts) : accounts })).code, 'simplefin_response_invalid');
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM simplefin_stage_accounts').n, 0);
});

for (const [name, edit] of Object.entries({ 'leaves out the account': () => [], 'shows the account without its payments': accounts => accounts.map(({ transactions, ...account }) => account) }))
  for (const [part, at] of [['older', older], ['newer', range => !older(range)]]) test(`the ${part} part ${name}: the 90 days stay open and come in on the next day`, async t => {
    const s = await bank(t);
    const first = await s.run(TODAY, { edit: (accounts, range) => at(range) ? edit(accounts) : accounts });
    assert.deepEqual(first.asked, PARTS);
    await s.assign();
    // Keep every returned posting, but leave the omitted half and the whole window unverified.
    const returned = part === 'older' ? between('2026-11-08', TODAY) : between('2026-09-24', '2026-11-07');
    assert.ok(returned.length > 0);
    assert.deepEqual([s.saved(), s.f.first('SELECT state FROM simplefin_sync_windows').state], [saves(returned), 'staged']);
    assert.deepEqual(s.saved().filter(row => part === 'older' ? row.day <= '2026-11-07' : row.day >= '2026-11-08'), []);
    assert.deepEqual((await s.run('2026-12-23')).asked.slice(1), PARTS);
    assert.deepEqual(s.saved(), saves(between('2026-09-24', TODAY)));
  });

test('the second part is refused: nothing is saved, and an hour later both parts are asked again', async t => {
  const s = await bank(t);
  const failed = await s.run(TODAY, { edit: (accounts, range) => older(range) ? accounts : new Response('', { status: 503 }) });
  assert.deepEqual([failed.ok, failed.code, failed.asked], [false, 'simplefin_pull_refused', PARTS]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM simplefin_stage_accounts').n, 0);
  assert.deepEqual((await s.run(TODAY, { clock: '17:00:00' })).asked, PARTS);
  await s.assign();
  assert.deepEqual(s.saved(), saves(between('2026-09-24', TODAY)));
});

test('each part counts for the limit of 24 requests a day', async t => {
  const s = await bank(t);
  s.f.raw(`UPDATE simplefin_connections SET request_day='${TODAY}',requests_today=23`);
  const stopped = await s.run(TODAY);
  assert.deepEqual([stopped.code, stopped.asked], ['simplefin_daily_request_limit', PARTS.slice(0, 1)]);
  assert.equal(s.f.first('SELECT COUNT(*) AS n FROM simplefin_stage_accounts').n, 0);
});

test('a same-day retry shares three requests between current activity and unfinished history', async t => {
  const s = await bank(t);
  const first = await s.run(TODAY);
  assert.deepEqual(first.asked, PARTS);
  await s.assign();
  const day = later(TODAY, 1);
  const refusal = await s.run(day, { edit: () => new Response('', { status: 503 }) });
  assert.deepEqual([refusal.code, refusal.asked.length], ['simplefin_pull_refused', 1]);
  const retry = await s.run(day, { clock: '17:00:00' });
  assert.ok(retry.ok && !retry.partial);
  assert.equal(retry.asked[0], '2026-12-21 to 2026-12-23');
  assert.equal(retry.asked.length, 3);
  assert.equal(s.f.first('SELECT requests_today FROM simplefin_connections').requests_today, 4);
  const cursor = s.f.first('SELECT backfill_next FROM simplefin_connections').backfill_next;
  const next = await s.run(later(day, 1));
  assert.ok(next.ok && next.asked[1].startsWith(cursor + ' to '));
});
