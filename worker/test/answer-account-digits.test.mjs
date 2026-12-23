// A feed that sends no account number: the digits stand only in the account name and in the bank text. Made-up rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { readEffectiveAccounts } from '../src/lib/ledger-reader.js';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';

const NOW = '2026-10-29T12:00:00.000Z', STAMP = '2026-10-29T11:55:00.000Z', FEED = 'bank-feed:fixture-feed';
async function ask(t, question, rows, { twin = false } = {}) {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner', 'Owner');
  f.raw(`INSERT INTO bank_feed_items (item_ref,institution_label,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at)
    VALUES ('fixture-feed','Fixture Bank',?,?,'production','connected',?,?)`, randomBytes(24).toString('base64'), randomBytes(12).toString('base64'), STAMP, STAMP);
  for (const [slug, label, kind] of [['shop', 'Shop Checking ...7001', 'checking'], ['reserve', 'Reserve Savings ...7002', 'savings'],
    ['home', 'Home Checking ...7003', 'checking'], ['plastic', 'Shop Card ...7004', 'card'], ...(twin ? [['twin', 'Other Card ...7004', 'card']] : [])]) {
    f.raw(`INSERT INTO fin_accounts (account_slug,entity_slug,institution,label,account_kind,balance_role,mask,currency,feed_mode,status,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'owner','Fixture Bank',?,?,?,NULL,'USD','live','open','feed',?,'confirmed',?)`, slug, label, kind, kind === 'card' ? 'liability' : 'asset', FEED, STAMP);
    // A read that began late: the feed cannot prove the older history, as with a newly connected bank.
    f.raw(`INSERT INTO fin_account_coverage (account_slug,coverage_status,covered_from,covered_to,basis_note,computed_at,provenance,source_feed,basis_state,recorded_at)
      VALUES (?,'partial','2026-10-25','2026-10-29','Fixture partial coverage.',?,'feed',?,'confirmed',?)`, slug, STAMP, FEED, STAMP);
  }
  rows.forEach(([slug, day, direction, amount, text], i) => f.raw(`INSERT INTO fin_transactions
    (txn_uid,account_slug,posted_on,amount_minor,direction,raw_amount_minor,currency,description,provenance,source_feed,source_provider,basis_state,recorded_at)
    VALUES (?,?,?,?,?,?,'USD',?,'feed',?,'simplefin','confirmed',?)`, 'row' + i, slug, day, amount, direction, direction === 'outflow' ? -amount : amount, text, FEED, STAMP));
  const accounts = await readEffectiveAccounts(f.env);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM fin_accounts WHERE mask IS NOT NULL').get().n, 0, 'no number was stored');
  const response = await withLedgerAnswer({ env: f.env, question, now: NOW, grantScope: { all: true }, scopePrincipalKind: 'owner' },
    async gap => Response.json({ answer: null, citations: [], gaps: gap ? [gap] : [] }));
  return { accounts, ...(await response.json()) };
}
const STORE = ['shop', '2026-09-08', 'outflow', 12345, 'CORNER HARDWARE STORE'];
const MOVED = [['reserve', '2026-09-09', 'outflow', 90000, 'ONLINE TRANSFER TO CHECKING ...7001'], ['shop', '2026-09-09', 'inflow', 90000, 'ONLINE TRANSFER FROM SAVINGS ...7002'],
  ['shop', '2026-09-10', 'outflow', 90000, 'ONLINE TRANSFER TO CHECKING ...7003 DRAW'], ['home', '2026-09-10', 'inflow', 90000, 'ONLINE TRANSFER FROM CHECKING ...7001']];
const CARD = (text = 'ANY ISSUER PAYMENT ...7004') => [['shop', '2026-09-15', 'outflow', 41200, text], ['plastic', '2026-09-15', 'inflow', 41200, 'PAYMENT THANK YOU']];
const spent = 'how much did I spend in September 2026?';

test('own moves and the card payment stay out of spending, and accounts are called by their digits', async t => {
  const r = await ask(t, spent, [STORE, ...MOVED, ...CARD()]);
  assert.match(r.answer, /^\$123\.45 /);
  assert.match(r.answer, /ending 7001/); assert.doesNotMatch(r.answer, /ending unavailable/);
});
test('own moves stay out of the money that came in from outside', async t => {
  const r = await ask(t, 'how much money came in in September 2026?', [['shop', '2026-09-08', 'inflow', 55500, 'CUSTOMER SALES'], ...MOVED]);
  assert.match(r.answer, /from outside these accounts: \$555\.00/);
});
test('a payment to an unknown card, a fee, an invoice, or digits that two cards share stays spending', async t => {
  for (const [rows, options] of [[CARD('ANY ISSUER PAYMENT ...7099')], [CARD('ANY ISSUER PAYMENT FEE ...7004')], [CARD('CUSTOMER INVOICE PAYMENT ...7004')], [CARD(), { twin: true }]])
    assert.match((await ask(t, spent, [STORE, ...rows], options)).answer, /^\$535\.45 /, rows[0][4]);
});
