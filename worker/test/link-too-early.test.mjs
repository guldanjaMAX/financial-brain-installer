import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../src/lib/simplefin-bank-feed.js';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';
import { queryMoney } from '../src/lib/money-query.js';
import { parseLedgerLinkArgs, runLedgerLink } from '../../operations/ledger-rekey.mjs';

// The older months are filled from a bank file: only what the live account does not have, then the link. A bank
// that delivers more than 90 days needs some daily reads for them, and it lists a payment a day or two after its
// date. What the file holds of those comes in once more, in the bank's other words, and counts twice.
const at = (day, hour = 15) => new Date(Date.UTC(2026, 11, day, hour, 2)).toISOString();
const GROCER = ['2026-07-14', 'SYNTHETIC GROCER', -50], COFFEE = ['2026-12-04', 'SYNTHETIC COFFEE', -4.5], SHOP = ['2026-12-12', 'SYNTHETIC SHOP', -31.5];
const inTheFile = ([day, text, amount]) => `${day},POS PURCHASE 4411 ${text.slice(10)},${(-amount).toFixed(2)},`;

async function bank(t) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  const access = new URL('https://bridge.invalid/feed');
  access.username = randomBytes(8).toString('hex'); access.password = randomBytes(8).toString('hex');
  await claimSimpleFinAccess(f.env, { requestId: 'early-claim-000001', now: at(7),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  const read = async (day, rows) => assert.equal((await runSimpleFinMaintenance(f.env, { now: at(day), daily: true, scheduled: true, fetchImpl: async request => {
    const query = new URL(request.url ?? request).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
    return Response.json({ accounts: [{ id: 'synthetic-account', name: 'Business Checking', currency: 'USD', balance: '100.00', 'balance-date': Date.parse(at(day, 9)) / 1000,
      transactions: rows.map(([posted, description, amount]) => ({ id: description, posted: Date.parse(posted + 'T12:00:00Z') / 1000, amount: amount.toFixed(2), description }))
        .filter(row => row.posted >= start && row.posted < end) }] });
  } })).items[0].ok, true);
  await read(7, [GROCER, COFFEE]);
  await assignSimpleFinAccountEntity(f.env, { request_id: 'early-assign-00001', entity_slug: 'owner-business',
    account_ref: f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref }, { now: at(7) });
  // The current reader uses 45-day slices. Start three days earlier to
  // reach the same point in the full 730-day history on December 13.
  for (const day of [8, 9, 10]) await read(day, [GROCER, COFFEE]);
  const live = 'simplefin-' + f.first('SELECT account_ref FROM simplefin_account_assignments').account_ref.slice(4), said = [];
  const fill = async (day, rows) => assert.equal((await importBankExport(f.env, readBankExport(['Date,Description,Debit,Credit', ...rows.map(inTheFile), ''].join('\n'),
    { name: 'older.csv', format: 'csv', accountHint: { accountKey: 'house-older', institution: 'Example Bank', accountKind: 'checking' } }),
  { entitySlug: 'owner-business', now: at(day, 18) })).imported, true);
  const link = (...rest) => runLedgerLink(parseLedgerLinkArgs(['link-accounts', 'synthetic.manifest.json', '--manual', 'house-older', '--live', live, ...rest]), {
    manifest: { brain: { domain: 'brain.invalid' } }, credential: () => 'k'.repeat(64), write: line => said.push(line),
    fetchImpl: async (_url, init) => { const body = JSON.parse(init.body);
      return Response.json(await maintainAccountLink(f.env, { manualSlug: body.manual_account_slug, liveSlug: body.live_account_slug, unlink: body.unlink,
        dryRun: body.dry_run, approve: body.approve })); } });
  const spent = async day => (await queryMoney(f.env, { sql: "SELECT SUM(amount_minor) AS cents FROM txn WHERE direction='outflow'",
    period_from: '2026-01-01', period_to: '2026-12-31' }, { now: () => Date.parse(at(day, 19)) })).rows[0].cents / 100;
  return { f, read, fill, link, spent, said };
}

test('K11: the link asks to wait while the bank feed still loads its history', async t => {
  const s = await bank(t);
  await s.fill(10, [GROCER]);
  const preview = await s.link('--preview');
  assert.deepEqual([preview.blocked, preview.feed_still_brings], [false, 'history']);
  assert.match(s.said.at(-1), /^Wait with this link\. .*still loading older payments.*would then count twice.*ledger remove-import/);
  assert.doesNotMatch(s.said.at(-1), /--apply/);
  // It is a warning, not a lock: a history that never ends must not keep the owner out. This is what it warns of.
  assert.equal((await s.link('--apply', '--approve', preview.plan_hash)).complete, true);
  assert.equal(await s.spent(10), 54.5);
  for (const day of [11, 12, 13, 14]) await s.read(day, [GROCER, COFFEE]);
  assert.equal(await s.spent(14), 104.5);
});

test('K11: the link asks to leave out the days that the next read of the bank feed covers', async t => {
  const s = await bank(t);
  for (const day of [11, 12, 13]) await s.read(day, [GROCER, COFFEE]);
  await s.fill(13, [['2026-01-05', 'SYNTHETIC RENT', -800], SHOP]);
  const preview = await s.link('--preview');
  assert.deepEqual([preview.blocked, preview.feed_still_brings], [false, '2026-12-12']);
  assert.match(s.said.at(-1), /^Wait with this link\. The bank feed can still bring payments from 2026-12-12 on\..*without the payments from that day on/);
  assert.equal((await s.link('--apply', '--approve', preview.plan_hash)).complete, true);
  await s.read(14, [GROCER, COFFEE, SHOP]);
  assert.equal(await s.spent(14), 50 + 4.5 + 800 + 31.5 * 2);
});

test('K11: with the history loaded and no such days in the file the link reads as before', async t => {
  const s = await bank(t);
  for (const day of [11, 12, 13]) await s.read(day, [GROCER, COFFEE]);
  await s.fill(13, [['2026-01-05', 'SYNTHETIC RENT', -800], ['2026-12-11', 'SYNTHETIC FUEL', -40]]);
  const preview = await s.link('--preview');
  assert.deepEqual([preview.blocked, Object.hasOwn(preview, 'feed_still_brings')], [false, false]);
  assert.match(s.said.at(-1), /^Review both accounts .*--apply --approve/);
  assert.equal((await s.link('--apply', '--approve', preview.plan_hash)).complete, true);
  assert.equal((await s.link('--preview')).complete, true);
  assert.match(s.said.at(-1), /^Review both accounts/);
});
