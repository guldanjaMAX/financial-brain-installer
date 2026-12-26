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

test('a file with only older payments shares no day with the live account: the balances and the bank decide, and the owner is asked', async t => {
  const b = await open(t), said = [];
  // The account goes on from the file's last balance; the other one does not. Every row is a payment out.
  const put = async (slug, institution, rows, start, live) => {
    let left = start; const text = `Date,Description,Amount,Running Bal.\n${rows.map(([d, words, cents]) => `${d},${words},-${(cents / 100).toFixed(2)},${((left -= cents) / 100).toFixed(2)}`).join('\n')}\n`;
    const envelope = readBankExport(Buffer.from(text), { name: 'made-up.csv', format: 'csv', accountHint: { accountKey: slug, accountKind: 'checking', institution } });
    if (live) envelope.accounts[0].transactions.forEach((r, i) => { r.externalId = `${slug}-${i}`; });
    assert.equal((await importBankExport(b.env, envelope, { entitySlug: 'maple-cafe', ...(live ? { origin: { provenance: 'feed', sourceFeed: 'made-up-feed' } } : {}) })).imported, true); return left; };
  const rows = payments(0), join = await put('older-file', 'Fixture National Bank', rows.slice(0, 24), 9000000);
  await put('live-right', 'Fixture Bank', rows.slice(24), join, true); await put('live-wrong', 'Harbor Bank', payments(7).slice(24), 4000000, true); await put('live-same-bank', 'Fixture Bank', payments(9).slice(24), 5000000, true);
  const show = async liveSlug => { const receipt = await preview(b, 'older-file', liveSlug); said.length = 0;
    await runLedgerLink({ manualSlug: 'older-file', liveSlug, unlink: false, dryRun: true, approve: null }, { write: line => said.push(line), manifest: { brain: { domain: 'brain.example.com' } }, credential: 'made-up',
      fetchImpl: async () => new Response(JSON.stringify(receipt), { status: 200, headers: { 'content-type': 'application/json' } }) }); assert.doesNotMatch(said.join('\n'), /0 of the 0/); return receipt; };
  const wrong = await show('live-wrong'); assert.equal(wrong.blocked, true);
  assert.match(said.join('\n'), /from Fixture National Bank and the live account is at Harbor Bank.*does not lead to the live account's balance.*looks like another account/);
  await assert.rejects(maintainAccountLink(b.env, { manualSlug: 'older-file', liveSlug: 'live-wrong', dryRun: false, approve: wrong.plan_hash }), /looks like another account/);
  assert.equal((await show('live-same-bank')).blocked, false, 'one sign alone is a question, not a stop');
  assert.match(said.join('\n'), /is "older-file" at Fixture National Bank the same account as "live-same-bank" at Fixture Bank\?.*\n.*does not lead to the live account's balance/);
  const right = await show('live-right'); assert.equal(right.balances_join, true);
  assert.match(said.join('\n'), /share no days.*\n.*leads to the live account's balance, to the cent/);
  assert.equal((await maintainAccountLink(b.env, { manualSlug: 'older-file', liveSlug: 'live-right', dryRun: false, approve: right.plan_hash })).complete, true);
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

test('only exact bank aliases change a balance mismatch from a stop to a question', async t => {
  const b = await open(t), rows = payments(0);
  assert.equal((await b.load(rows.slice(0, 24))).imported, true);
  await b.live('live-gap', rows.slice(36));
  await b.live('live-overlap', payments(7).slice(12));
  await b.all(`INSERT INTO fin_balance_snapshots (account_slug,as_of_date,current_minor,provenance,basis_state,recorded_at) VALUES
    ('checking-file','2026-09-24',500000,'owner_stated','confirmed','2026-09-24T00:00:00Z'),
    ('live-gap','2026-11-24',300000,'owner_stated','confirmed','2026-11-24T00:00:00Z')`);
  const names = (file, bank) => b.all("UPDATE fin_accounts SET institution=CASE WHEN account_slug='checking-file' THEN ? ELSE ? END", file, bank);
  const pairs = [['BofA', 'Bank of America'], ['Citi', 'Citibank'], ['CapOne', 'Capital One'],
    ['BECU', 'Boeing Employees Credit Union'], ['PenFed', 'Pentagon Federal Credit Union'], ['Wells Fargo', 'WellsFargo'],
    ['三菱UFJ銀行', '三菱UFJ']];
  // Merged banks were two banks. An owner can still hold an account at each.
  const merged = [['First Republic', 'JPMorgan Chase Bank'], ['First Republic', 'JPMorgan Chase'], ['First Republic Bank', 'Chase'],
    ['Bank of the West', 'BMO'], ['Bank of the West', 'BMO Harris Bank'], ['SunTrust', 'Truist'], ['SunTrust Bank', 'Truist Bank']];
  for (const [a, bName] of [...pairs, ...pairs.map(([a, b]) => [b.toUpperCase(), a.toLowerCase()])]) {
    await names(a, bName);
    const gap = await preview(b, 'checking-file', 'live-gap');
    assert.equal(gap.balances_join, false);
    assert.equal(gap.blocked, false, gap.blocked_reason);
    assert.equal(gap.complete, false);
    assert.equal(gap.mutation_count, 0);
    const wrong = await preview(b, 'checking-file', 'live-overlap');
    assert.equal(wrong.amounts_in_both.in_file, 12);
    assert.equal(wrong.blocked, true);
    assert.match(wrong.blocked_reason, /of the 12 different amounts/);
  }
  for (const [file, bank] of [['BofA', 'American Bank'], ['CapOne', 'Capital City'], ['Citi', 'Citizens Bank'],
    ['SunTrust', 'Harbor Bank'], ['Citi West', 'Citibank'], ['Chase', 'SimpleFIN Bridge'],
    ...merged, ...merged.map(([a, b]) => [b.toUpperCase(), a.toLowerCase()])]) {
    await names(file, bank);
    const wrong = await preview(b, 'checking-file', 'live-gap');
    assert.equal(wrong.balances_join, false);
    assert.equal(wrong.blocked, true);
    assert.match(wrong.blocked_reason, /looks like another account/);
    await assert.rejects(maintainAccountLink(b.env, { manualSlug: 'checking-file', liveSlug: 'live-gap',
      dryRun: false, approve: wrong.plan_hash }), /looks like another account/);
  }
  assert.equal((await b.all('SELECT count(*) AS n FROM fin_account_links'))[0].n, 0);
});

test('a closed file ending at zero cannot tie itself to the later payments of an unrelated bank', async t => {
  const b = await open(t), rows = payments(0);
  const older = rows.slice(0, 24), newer = payments(7).slice(24);
  assert.equal((await b.load(older)).imported, true);
  await b.live('live-new', newer);
  await b.all("UPDATE fin_accounts SET institution=CASE WHEN account_slug='checking-file' THEN 'Birch Bank' ELSE 'Harbor Bank' END");
  const total = newer.reduce((sum, row) => sum - row[2], 0);
  await b.all(`INSERT INTO fin_balance_snapshots (account_slug,as_of_date,current_minor,provenance,basis_state,recorded_at) VALUES
    ('checking-file','2026-09-23',1250,'owner_stated','confirmed','2026-09-23T00:00:00Z'),
    ('checking-file','2026-09-24',0,'owner_stated','confirmed','2026-09-24T00:00:00Z'),
    ('live-new','2026-11-24',?,'owner_stated','confirmed','2026-11-24T00:00:00Z')`, total);
  const plan = await preview(b, 'checking-file', 'live-new');
  assert.deepEqual(plan.amounts_in_both, { from: '2026-10-02', through: '2026-09-24', in_file: 0, in_both: 0 });
  const said = [];
  await runLedgerLink({ manualSlug: 'checking-file', liveSlug: 'live-new', unlink: false, dryRun: true, approve: null }, {
    write: line => said.push(line), manifest: { brain: { domain: 'brain.invalid' } }, credential: 'made-up',
    fetchImpl: async () => Response.json(plan),
  });
  assert.ok(said.length > 1);
  assert.doesNotMatch(said.join('\n'), /to the cent|--apply/);
  assert.equal(plan.balances_join, undefined, 'zero gives no proof in either direction');
  assert.equal(plan.blocked, true);
  assert.match(plan.blocked_reason, /zero/i);
  await assert.rejects(maintainAccountLink(b.env, { manualSlug: 'checking-file', liveSlug: 'live-new',
    dryRun: false, approve: plan.plan_hash }), /zero/i);
  assert.equal((await b.all('SELECT count(*) AS n FROM fin_account_links'))[0].n, 0);

  await b.all("UPDATE fin_accounts SET institution='Birch Bank'");
  const same = await preview(b, 'checking-file', 'live-new');
  assert.equal(same.blocked, false, 'a shared bank still permits the existing owner question');
  assert.equal(same.balances_join, undefined);
  await b.all("UPDATE fin_balance_snapshots SET current_minor=current_minor+1 WHERE account_slug='live-new'");
  assert.equal((await preview(b, 'checking-file', 'live-new')).balances_join, false, 'a real mismatch remains a mismatch');
  await b.all("UPDATE fin_balance_snapshots SET current_minor=1 WHERE account_slug='checking-file' AND as_of_date='2026-09-24'");
  assert.equal((await preview(b, 'checking-file', 'live-new')).balances_join, true, 'even one nonzero cent is still compared');
});
