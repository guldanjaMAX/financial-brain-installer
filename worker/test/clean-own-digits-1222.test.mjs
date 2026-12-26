import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';

/** SimpleFIN accounts: no stored digits, the last four stand in the name only. */
function book(t, names = { chk: 'Joint Checking (7001)', sav: 'Joint Savings (7002)' }) {
  const f = fixture(t);
  f.account('chk'); f.account('sav', { kind: 'savings' }); f.account('trust', { entity: 'household' });
  f.run('UPDATE fin_accounts SET mask=NULL,label=account_slug,provenance=\'feed\',source_feed=\'synthetic\'');
  for (const [slug, label] of Object.entries(names)) f.run('UPDATE fin_accounts SET label=? WHERE account_slug=?', label, slug);
  const sums = async () => (await f.query('SELECT COALESCE(SUM(income_minor),0) AS income,COALESCE(SUM(expense_minor),0) AS spent FROM txn'))[0];
  const move = (out, into, { cents = 50000, day = '2026-10-07', later = day, n = 1, from = 'chk', to = 'sav', payees = [null, null] } = {}) => {
    f.row(`out-${n}`, from, cents, { direction: 'outflow', day, memo: out, payee: payees[0] }); f.row(`in-${n}`, to, cents, { day: later, memo: into, payee: payees[1] });
    f.run("UPDATE fin_transactions SET provenance='feed',source_provider='simplefin',source_feed='synthetic'");
  };
  return { f, sums, move };
}

for (const [bank, out, into] of [
  ['credit union', 'TRANSFER TO SAVINGS 7002', 'TRANSFER FROM CHECKING 7001'],
  ['Chase', 'Online Transfer to SAV ...7002 transaction#: 19876543210 11/09', 'Online Transfer from CHK ...7001 transaction#: 19876543210'],
  ['Bank of America', 'Online Banking transfer to SAV 7002 Confirmation# 4512345678', 'Online Banking transfer from CHK 7001 Confirmation# 4512345678'],
  ['Wells Fargo', 'ONLINE TRANSFER TO FIXTURE WAY2SAVE SAVINGS XXXXXX7002 REF #IB0K7Q8ZLX', 'ONLINE TRANSFER FROM FIXTURE EVERYDAY CHECKING XXXXXX7001 REF #IB0K7Q8ZLX'],
  ['US Bank', 'Internet Banking Transfer Withdrawal To Account 7002', 'Internet Banking Transfer Deposit From Account 7001'],
]) test(`${bank}: money moved to savings is neither income nor spending`, async t => {
  const { sums, move } = book(t);
  move(out, into, { later: '2026-10-08' });
  assert.deepEqual(await sums(), { income: 0, spent: 0 });
});

test('a payee that only repeats words of the text changes nothing', async t => {
  const { sums, move } = book(t);
  move('Online Transfer to SAV ...7002 transaction#: 19876543210 11/09', 'Online Transfer from CHK ...7001 transaction#: 19876543210', { payees: ['Online Transfer to Sav', 'Online Transfer'] });
  assert.deepEqual(await sums(), { income: 0, spent: 0 });
});

// The attacks: each of these must stay counted.
test('money from somebody else stays income', async t => {
  const { sums, move } = book(t);
  move('TRANSFER TO 7002', 'TRANSFER FROM 7001', { payees: [null, 'Client unit'] });
  assert.equal((await sums()).income, 50000);
});
for (const [name, out, into] of [
  ['a direction the wrong way round', 'TRANSFER FROM X7002 TO X7001', 'TRANSFER FROM X7001 TO X7002'],
  ['a charge', 'TRANSFER TO ACCOUNT 7002 CHARGE', 'TRANSFER FROM ACCOUNT 7001'], ['longer numbers', 'TRANSFER FROM X17001 TO X17002', 'TRANSFER FROM X17001 TO X17002'],
]) test(`${name} proves no own move`, async t => {
  const { f, move } = book(t);
  move(out, into);
  assert.deepEqual((await f.query('SELECT proved FROM transfer_pairs')).map(r => r.proved), [0]);
});
test('two accounts with the same last four digits prove nothing', async t => {
  const { sums, move } = book(t, { chk: 'Joint Checking (7001)', sav: 'Joint Savings (7002)', trust: 'Trust Checking (7002)' });
  move('TRANSFER TO 7002', 'TRANSFER FROM 7001');
  assert.deepEqual(await sums(), { income: 50000, spent: 50000 });
});
test('a year at the end of a name is not enough when the texts do not name both accounts', async t => {
  const { sums, move } = book(t, { chk: 'Joint Checking (7001)', sav: 'Vacation Savings 2026' });
  move('HOTEL 2026 BOOKING', 'DEPOSIT 7001');
  assert.deepEqual(await sums(), { income: 50000, spent: 50000 });
});
for (const [name, out, into] of [
  ['neither text names an account', 'CHECK 1234', 'MOBILE DEPOSIT'], ['one text names the other account', 'TRANSFER TO 7002', 'MOBILE DEPOSIT'],
  ['a purchase that mentions the digits', 'STORE 7002 PURCHASE', 'CUSTOMER DEPOSIT'], ['a fee', 'WIRE FEE 7002', 'WIRE IN'],
]) test(`${name}: digits in the name count like stored digits, no more`, async t => {
  const named = book(t), stored = book(t);
  stored.f.run("UPDATE fin_accounts SET mask='7001' WHERE account_slug='chk'"); stored.f.run("UPDATE fin_accounts SET mask='7002' WHERE account_slug='sav'");
  for (const b of [named, stored]) b.move(out, into);
  assert.deepEqual(await named.sums(), await stored.sums());
});
test('the same amount twice within three days has no single partner and stays counted', async t => {
  const { f, sums, move } = book(t);
  move('CHECK 7002', 'DEPOSIT 7001'); f.row('sale', 'sav', 50000, { day: '2026-10-08', memo: 'CUSTOMER PAYMENT 7001' });
  const { income, spent } = await sums();
  assert.equal(spent, 50000); assert.equal(income, 100000);
});
test('an invoice paid between two owned accounts keeps its income', async t => {
  const { sums, move } = book(t);
  move('INVOICE 1041 TO 7002', 'CLIENT INVOICE 1041 FROM 7001');
  assert.deepEqual(await sums(), { income: 50000, spent: 50000 });
});
test('an amount four days apart stays counted', async t => {
  const { sums, move } = book(t);
  move('XFER 7002', 'XFER 7001', { later: '2026-10-12' });
  assert.deepEqual(await sums(), { income: 50000, spent: 50000 });
});

/** The older file of an account, with or without the owner's tie to the live link. Its rows and its name are the bank's own. */
function older(f, slug, live, { bank = null, mask = null, tied = true } = {}) {
  f.account(slug, { mode: 'manual', mask, kind: f.db.prepare('SELECT account_kind AS k FROM fin_accounts WHERE account_slug=?').get(live).k });
  f.run("UPDATE fin_accounts SET label=?,institution=?,provenance='extracted',source_doc_uid='made-up' WHERE account_slug=?", mask && `account ending ${mask}`, bank, slug);
  if (tied) f.link(slug, live);
  return (uid, cents, memo, day, payee = null) => { f.row(uid, slug, Math.abs(cents), { day, memo, payee, direction: cents < 0 ? 'outflow' : 'inflow' });
    f.run("UPDATE fin_transactions SET provenance='extracted',source_doc_uid='made-up' WHERE txn_uid=?", uid); };
}
test('tying the older file of a card does not turn the payment of the card into spending', async t => {
  const { f, sums, move } = book(t, { chk: 'Joint Checking (7001)', trust: 'Business Credit Card (7003)' });
  f.run("UPDATE fin_accounts SET account_kind='card',balance_role='liability',entity_slug='business' WHERE account_slug='trust'");
  move('Payment to credit card 7003', 'Payment thank you', { to: 'trust' });
  assert.deepEqual(await sums(), { income: 0, spent: 0 });
  older(f, 'file-7003', 'trust')('bought', -1000, 'GARDEN STORE', '2026-03-02');
  assert.deepEqual(await sums(), { income: 0, spent: 1000 });
});

// A Quicken file gives the text twice, the first time cut off after 32 letters. That start also becomes the payee.
const quicken = put => (uid, cents, text, day) => put(uid, cents, `${text.slice(0, 32)} — ${text}`, day, text.slice(0, 32));
for (const [name, tied, income] of [['tied: money moved between them is no income and no spending', true, 0], ['one not tied: it stays counted', false, 50000]])
  test(`older files of two own accounts, ${name}`, async t => {
    const { f, sums, move } = book(t);
    move('TRANSFER TO X7002', 'TRANSFER FROM X7001', { cents: 70000 }); // the newer months come from the live link
    const chk = older(f, 'file-7001', 'chk'), sav = quicken(older(f, 'bank-7002', 'sav', { mask: '7002', tied }));
    chk('to-sav', -50000, 'ONLINE TRANSFER TO SAV ...7002 REF 5460794', '2026-01-02'); sav('from-chk', 50000, 'ONLINE TRANSFER FROM CHK ...7001 REF 5460794', '2026-01-02');
    sav('to-chk', -30000, 'ONLINE TRANSFER TO CHK ...7001 REF 4093505', '2026-01-07'); chk('from-sav', 30000, 'ONLINE TRANSFER FROM SAV ...7002 REF 4093505', '2026-01-07');
    const said = await sums(); if (tied) assert.deepEqual(said, { income, spent: 0 }); else assert.ok(said.income >= income);
  });
test('older files: a payment from somebody else, or to another account, stays counted', async t => {
  const { f, sums } = book(t), chk = older(f, 'file-7001', 'chk'), sav = older(f, 'file-7002', 'sav');
  chk('a-out', -50000, 'ONLINE TRANSFER TO SAV ...7009 REF 1', '2026-01-02'); sav('a-in', 50000, 'ONLINE TRANSFER FROM CHK ...7001 REF 1', '2026-01-02');
  chk('b-out', -20000, 'ONLINE TRANSFER TO SAV ...7002 REF 2', '2026-01-12'); sav('b-in', 20000, 'TRANSFER FROM 7001', '2026-01-12', 'Client unit');
  assert.equal((await sums()).income, 70000);
});
