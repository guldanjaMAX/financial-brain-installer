import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance, simpleFinOwnerAccountStatus } from '../src/lib/simplefin-bank-feed.js';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';

// The Banks page said "Saved records Dec 12 – Dec 14" when payments were saved
// from Dec 2 to Dec 10: it showed the part that the balances prove, and that part
// starts again after a payment. It shows the first and the last saved payment
// now. The proven part stays as it is for money answers.
const at = day => new Date(Date.UTC(2026, 10, 30 + day, 15, 2)).toISOString();
const date = day => at(day).slice(0, 10);
const noon = day => Date.UTC(2026, 10, 30 + day, 12) / 1000;
// What the two pages read: the covered_ names first, then from and to.
const shown = ({ coverage }) => [coverage.covered_from || coverage.from, coverage.covered_to || coverage.to];

async function link(t, payments) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId: 'dates-claim-0000001', now: at(1), setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-12-01',backfill_next='2026-12-01',backfill_end='2026-11-30'");
  // A payment counts in the balance and is listed the morning after its date.
  const read = day => runSimpleFinMaintenance(f.env, { now: at(day), daily: true, scheduled: true, fetchImpl: async request => {
    const query = new URL(request.url ?? request).searchParams;
    return Response.json({ accounts: Object.entries(payments).map(([id, rows]) => ({ id, name: 'Checking', currency: 'USD', 'balance-date': noon(day) - 10800,
      balance: rows.reduce((sum, r) => sum + (r.day < day ? r.amount : 0), 10000).toFixed(2),
      transactions: rows.filter(r => r.day < day && noon(r.day) >= Number(query.get('start-date')) && noon(r.day) < Number(query.get('end-date')))
        .map(r => ({ id: `${id}-${r.day}`, posted: noon(r.day), amount: r.amount.toFixed(2), description: 'SYNTHETIC' })) })) });
  } });
  const ref = id => f.first('SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id=?', id).account_ref;
  await read(1);
  for (const [i, id] of Object.keys(payments).entries()) await assignSimpleFinAccountEntity(f.env, { request_id: 'dates-assign-00000' + i, entity_slug: 'owner-business', account_ref: ref(id) }, { now: at(1) });
  const account = async id => (await simpleFinOwnerAccountStatus(f.env)).accounts.find(a => a.account_ref === ref(id));
  const proven = id => f.first('SELECT coverage_status,covered_from,covered_to FROM fin_account_coverage WHERE account_slug=? AND superseded_by_id IS NULL', 'simplefin-' + ref(id).slice(4));
  return { f, read, ref, account, proven };
}

test('the Banks page shows the first and the last saved payment, not the part proven by balances', async t => {
  const s = await link(t, { main: [{ day: 2, amount: -900 }, { day: 5, amount: 40 }, { day: 10, amount: -31.5 }],
    other: [{ day: 4, amount: -7 }, { day: 6, amount: -8 }], quiet: [] });
  for (let day = 2; day <= 14; day++) await s.read(day);
  const part = { coverage_status: 'partial', covered_from: date(12), covered_to: date(14) };
  assert.deepEqual({ ...s.proven('main') }, part);
  assert.deepEqual(shown(await s.account('main')), [date(2), date(10)]);
  assert.deepEqual(shown(await s.account('other')), [date(4), date(6)]);
  // No payment saved: no dates.
  assert.deepEqual(shown(await s.account('quiet')), [null, null]);
  assert.equal((await s.account('main')).coverage.status, 'partial');
  assert.deepEqual({ ...s.proven('main') }, part);
});

test('a removed, replaced or pending payment is not a saved payment', async t => {
  const s = await link(t, { main: [2, 3, 4, 5, 6, 7, 8].map(day => ({ day, amount: -day })) });
  for (let day = 2; day <= 9; day++) await s.read(day);
  assert.deepEqual(shown(await s.account('main')), [date(2), date(8)]);
  const change = (day, sql) => s.f.raw(`UPDATE fin_transactions SET ${sql} WHERE external_id=?`, 'main-' + day);
  change(2, "removed_at='2026-12-10T00:00:00.000Z',removal_reason='provider_removed'");
  change(3, 'pending=1');
  change(8, 'superseded_by_id=(SELECT id FROM fin_transactions ORDER BY id LIMIT 1)');
  assert.deepEqual(shown(await s.account('main')), [date(4), date(7)]);
});

test('dates that the owner reviewed stay the reviewed dates on the setup page', async t => {
  const s = await link(t, { main: [{ day: 3, amount: -900 }, { day: 5, amount: 40 }] });
  for (let day = 2; day <= 9; day++) await s.read(day);
  const review = { accountRef: s.ref('main'), from: date(2), to: date(7), now: at(9) };
  const plan = await maintainSimpleFinCoverage(s.f.env, review);
  await maintainSimpleFinCoverage(s.f.env, { ...review, dryRun: false, approve: plan.plan_hash, confirmSourceComparison: true });
  const account = await s.account('main');
  assert.deepEqual([account.coverage.status, account.coverage.from, account.coverage.to], ['complete', date(2), date(7)]);
  assert.deepEqual(shown(account), [date(3), date(5)]);
});

test('K8: older months the owner filled from a bank file and linked are saved payments of this account', async t => {
  const s = await link(t, { main: [{ day: 4, amount: -900 }, { day: 9, amount: 40 }] });
  for (let day = 2; day <= 10; day++) await s.read(day);
  const envelope = readBankExport(['Date,Description,Debit,Credit', '2026-01-03,SYNTHETIC GROCER,50.00,', '2026-07-14,SYNTHETIC PAY,,900.00', ''].join('\n'),
    { name: 'older.csv', format: 'csv', accountHint: { accountKey: 'house-older', institution: 'Example Bank', accountKind: 'checking' } });
  assert.equal((await importBankExport(s.f.env, envelope, { entitySlug: 'owner-business', now: at(10) })).imported, true);
  assert.deepEqual(shown(await s.account('main')), [date(4), date(9)]);
  const pair = { manualSlug: 'house-older', liveSlug: 'simplefin-' + s.ref('main').slice(4), now: at(10) };
  const change = async more => { const plan = await maintainAccountLink(s.f.env, { ...pair, ...more });
    assert.equal((await maintainAccountLink(s.f.env, { ...pair, ...more, dryRun: false, approve: plan.plan_hash })).complete, true); };
  await change();
  assert.deepEqual(shown(await s.account('main')), ['2026-01-03', date(9)]);
  await change({ unlink: true });
  assert.deepEqual(shown(await s.account('main')), [date(4), date(9)]);
});
