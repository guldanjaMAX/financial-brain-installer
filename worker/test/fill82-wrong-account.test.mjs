// A slip in the account, the company or the tie is refused with the reason, before any month is wrong. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';
import { runLedgerLink } from '../../operations/ledger-rekey.mjs';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';

const day = (month, n) => `2026-${month}-${String(n).padStart(2, '0')}`;
// 12 payments a month from August to November; `shift` makes the amounts of another account.
const payments = shift => ['08', '09', '10', '11'].flatMap((m, k) => Array.from({ length: 12 }, (_, i) => [day(m, 2 + i * 2), `PAYMENT ${shift} ${m} ${i}`, 1000 + shift + k * 131 + i * 17]));
const csv = rows => `Date,Description,Debit,Credit\n${rows.map(([d, text, cents]) => `${d},${text},${(cents / 100).toFixed(2)},`).join('\n')}\n`;
async function open(t) {
  const fx = await createProductFixture({ productRoot: fileURLToPath(new URL('../..', import.meta.url)) });
  t.after(() => fx.close?.()); seedOwnedEntity(fx, 'maple-cafe', 'Maple Cafe'); seedOwnedEntity(fx, 'cedar-rentals', 'Cedar Rentals');
  const all = async (sql, ...binds) => (await fx.env.DB.prepare(sql).bind(...binds).all()).results;
  const load = async (rows, account = 'checking-file', more = {}) => importBankExport(fx.env,
    readBankExport(Buffer.from(csv(rows)), { name: 'made-up.csv', format: 'csv', accountHint: { accountKey: account, accountKind: 'checking' } }), { entitySlug: 'maple-cafe', ...more });
  const live = async (slug, rows, entitySlug = 'maple-cafe') => { // the same importer that the bank link uses
    const envelope = readBankExport(Buffer.from(csv(rows)), { name: 'x.csv', format: 'csv', accountHint: { accountKey: slug, accountKind: 'checking' } });
    envelope.accounts[0].transactions.forEach((r, i) => { r.externalId = `${slug}-${i}`; });
    assert.equal((await importBankExport(fx.env, envelope, { entitySlug, origin: { provenance: 'feed', sourceFeed: 'made-up-feed' } })).imported, true); };
  const count = async () => (await all("SELECT count(*) AS n FROM fin_transactions WHERE provenance='extracted' AND removed_at IS NULL"))[0].n;
  return { env: fx.env, all, load, live, count };
}
const preview = (b, manualSlug, liveSlug) => maintainAccountLink(b.env, { manualSlug, liveSlug });

test('a tie to another account is refused and names the numbers; the right one shows them too', async t => {
  const b = await open(t), rows = payments(0); await b.load(rows); await b.live('live-right', rows.slice(12)); await b.live('live-wrong', payments(7).slice(12));
  const wrong = await preview(b, 'checking-file', 'live-wrong'); assert.equal(wrong.blocked, true);
  assert.match(wrong.blocked_reason, /From 2026-09-02 to 2026-11-24 only \d+ of the 36 different amounts in the file are in the live account too\. This looks like another account/);
  await assert.rejects(maintainAccountLink(b.env, { manualSlug: 'checking-file', liveSlug: 'live-wrong', dryRun: false, approve: wrong.plan_hash }), /looks like another account/);
  const right = await preview(b, 'checking-file', 'live-right'); assert.equal(right.blocked, false); assert.deepEqual(right.amounts_in_both, { from: '2026-09-02', through: '2026-11-24', in_file: 36, in_both: 36 });
  assert.equal((await maintainAccountLink(b.env, { manualSlug: 'checking-file', liveSlug: 'live-right', dryRun: false, approve: right.plan_hash })).complete, true);
});

test('a right tie still goes through when the live link misses a third of the payments and dates the rest later', async t => {
  const b = await open(t), rows = payments(0); await b.load(rows);
  await b.live('live-right', rows.slice(12).filter((_, i) => i % 3).map(([d, ...rest]) => [d.slice(0, 8) + String(Number(d.slice(8)) + 1).padStart(2, '0'), ...rest]));
  const plan = await preview(b, 'checking-file', 'live-right'); assert.equal(plan.blocked, false, plan.blocked_reason);
});

test('too few shared days to compare: allowed, and the helper is told to check the last digits', async t => {
  const b = await open(t), rows = payments(0); await b.load(rows.slice(0, 14)); await b.live('live-new', rows.slice(12));
  const said = [], receipt = await preview(b, 'checking-file', 'live-new'); assert.equal(receipt.blocked, false);
  await runLedgerLink({ manualSlug: 'checking-file', liveSlug: 'live-new', unlink: false, dryRun: true, approve: null }, { write: line => said.push(line), manifest: { brain: { domain: 'brain.example.com' } }, credential: 'made-up',
    fetchImpl: async () => new Response(JSON.stringify(receipt), { status: 200, headers: { 'content-type': 'application/json' } }) }).catch(error => said.push(`cli: ${error.message}`));
  assert.match(said.join('\n'), /2 of the 2 different amounts in the file are in the live account too\. That is too few to tell: compare the last digits/);
});

test('every refused tie says why', async t => {
  const b = await open(t), rows = payments(0); await b.load(rows); await b.live('live-cedar', rows, 'cedar-rentals'); await b.live('live-right', rows); await b.live('live-second', rows);
  assert.match((await preview(b, 'no-such-file', 'live-right')).blocked_reason, /no account named "no-such-file"/);
  assert.match((await preview(b, 'checking-file', 'live-cedar')).blocked_reason, /company "maple-cafe" and the live one to "cedar-rentals"/);
  const plan = await preview(b, 'checking-file', 'live-right'); await maintainAccountLink(b.env, { manualSlug: 'checking-file', liveSlug: 'live-right', dryRun: false, approve: plan.plan_hash });
  assert.match((await preview(b, 'checking-file', 'live-second')).blocked_reason, /already tied to another account/);
});

test('one bank account keeps one name', async t => {
  const b = await open(t), rows = payments(0); await b.load(rows); const n = await b.count();
  for (const more of [rows, [...rows, [day('11', 29), 'NEW ONE', 777]]]) { // the same file, and a newer download
    const again = await b.load(more, 'checking-two'); assert.equal(again.imported, false); assert.match(again.reason, /48 of its 4[89] payments are already here under the name "checking-file"/);
  }
  assert.equal(await b.count(), n);
  assert.equal((await b.load(payments(7), 'savings-file')).imported, true, 'another account is taken');
  const allowance = [1, 2, 3].map(m => [day(`0${m}`, 5), 'ALLOWANCE', 2500]);
  assert.equal((await b.load(allowance, 'child-one')).imported && (await b.load(allowance, 'child-two')).imported, true, 'two small accounts may look alike');
});

test('a live account, an unknown company and an account of another company are refused in plain words', async t => {
  const b = await open(t), rows = payments(0); await b.live('live-right', rows);
  assert.match((await b.load(rows, 'live-right')).reason, /"live-right" is the live bank link itself/);
  assert.match((await b.load(rows, 'checking-file', { entitySlug: 'maple-caffe' })).reason, /no company "maple-caffe" here, only: .*cedar-rentals.*maple-cafe/);
  assert.equal((await b.all("SELECT count(*) AS n FROM fin_entities WHERE entity_slug='maple-caffe'"))[0].n, 0);
  assert.equal((await b.load(payments(7), 'new-file', { entitySlug: 'birch-books', entityLabel: 'Birch Books' })).imported, true, 'a new company with its name is fine');
  assert.equal((await b.load(rows)).imported, true);
  assert.match((await b.load(rows, 'checking-file', { entitySlug: 'cedar-rentals' })).reason, /kept under the company "maple-cafe", not "cedar-rentals"/);
});
