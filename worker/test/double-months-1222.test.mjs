import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewMoney } from '../src/lib/money-overview.js';
import { boundMoneyMcpReply } from '../src/lib/money-query-contract.js';
import { decideFeedReplacement } from '../src/lib/feed-replaces-import.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { moneyOverlapGroups } from '../src/lib/money-query-overlap.js';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';

// Every account, payment and amount in this file is made up.
const NOW = Date.parse('2026-04-20T12:00:00Z');
const MARCH = { from: '2026-03-01', through: '2026-03-31' };
const spentSql = "SELECT currency,SUM(expense_minor) AS cents FROM txn GROUP BY currency ORDER BY currency";
const uidSql = 'SELECT txn_uid FROM txn ORDER BY txn_uid';
const days = (start, count, step = 1) => Array.from({ length: count }, (_, i) =>
  new Date(Date.parse(start + 'T00:00:00Z') + i * step * 86400000).toISOString().slice(0, 10));
const later = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// One bank account the owner has twice: an old file and the bank link, already
// approved as the same account. The question about the overlap is unanswered.
function pair(f, name, { mask = '1111', kind = 'checking', entity = 'household', linked = true } = {}) {
  f.account(name + '-file', { mode: 'manual', mask, kind, entity });
  f.account(name + '-bank', { mode: 'live', mask, kind, entity });
  f.coverage(name + '-bank', '2026-01-01', '2026-04-19');
  if (linked) f.link(name + '-file', name + '-bank');
}
function filed(f, uid, account, day, cents, extras = {}) {
  f.row(uid, account + '-file', cents, { day, direction: 'outflow', memo: 'POS PURCHASE ' + uid, ...extras });
  f.run("UPDATE fin_transactions SET provenance='extracted',source_doc_uid='old-file' WHERE txn_uid=?", uid);
}
function banked(f, uid, account, day, cents, extras = {}) {
  f.row(uid, account + '-bank', cents, { day, direction: 'outflow', memo: 'Card payment ' + uid, ...extras });
  f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up-bank',source_provider='simplefin',external_id=? WHERE txn_uid=?", uid, uid);
}
const ask = (f, options = {}) => queryMoney(f.env, { sql: spentSql, ...MARCH, ...options }, { now: () => NOW });
async function cents(f, options) {
  const result = await ask(f, options);
  return Object.fromEntries(result.rows.map(r => [r.currency, r.cents]));
}
// Both money readers must keep exactly the same payments.
async function counted(f, { from, through } = MARCH) {
  const clean = (await ask(f, { sql: uidSql, from, through, max_rows: 1000 })).rows.map(r => r.txn_uid);
  const uid = f.db.prepare('SELECT txn_uid FROM fin_transactions WHERE id=?');
  const ledger = (await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from, to: through }))
    .map(r => uid.get(r.id).txn_uid).sort();
  assert.deepEqual(ledger, clean, 'the money tool and the owner reader keep the same payments');
  return clean;
}
const question = /overlaps your live bank feed .* Use only the bank feed for those dates\? Yes \/ No/;
function mirror(f, name, list, { shift = 0 } = {}) {
  for (const [i, [day, amount, extras]] of list.entries()) {
    banked(f, `${name}-b${i}`, name, later(day, shift), amount, extras);
    filed(f, `${name}-f${i}`, name, day, amount, extras);
  }
}
// Four payments no other test payment looks like. They show that the file
// repeats the link, so the payments a test is about can be judged.
const proof = [['2026-03-20', 555], ['2026-03-23', 666], ['2026-03-26', 777], ['2026-03-29', 888]];
const proofSum = proof.reduce((n, [, amount]) => n + amount, 0);
const kept = async (f, period) => (await counted(f, period)).filter(uid => !uid.startsWith('proof-'));
function proven(f, list = proof, name = 'home') {
  for (const [day, amount] of list) {
    banked(f, `proof-b${amount}`, name, day, amount);
    filed(f, `proof-f${amount}`, name, day, amount);
  }
}
const ten = days('2026-03-02', 10, 3).map((day, i) => [day, 1001 + i * 111]);
const tenSum = ten.reduce((n, [, amount]) => n + amount, 0);

test('a month in the bank link and in an old file is counted once before the owner answers', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', ten);
  const result = await ask(f);
  assert.deepEqual(result.rows.map(r => r.cents), [tenSum]);
  assert.equal(tenSum, 15005);
  const notes = result.feed_replacement_notes;
  assert.match(notes.join('\n'), /10 older copies .*\$150\.05/, 'the answer says how many were left out and what they add up to');
  assert.match(notes.join('\n'), question, 'the question stays open');
  assert.equal((await counted(f)).length, 10);
  assert.ok((await counted(f)).every(uid => uid.startsWith('home-b')), 'the bank link keeps its own payments');
  assert.ok(f.calls.every(sql => Buffer.byteLength(sql) < 100000), 'D1 accepts every statement');
});

test('the summary, the overview and the raw count all show the month once', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', ten);
  const summary = await queryMoney(f.env, { preset: 'summary', measure: 'spent', period_from: MARCH.from, period_to: MARCH.through }, { now: () => NOW });
  assert.deepEqual(summary.rows.map(r => r.cents), [tenSum]);
  assert.match(summary.feed_replacement_notes.join('\n'), /10 older copies .*\$150\.05/);
  assert.match(summary.feed_replacement_notes.join('\n'), question);
  const overview = await overviewMoney(f.env, { now: () => NOW });
  const march = overview.months.find(m => m.month === '2026-03');
  assert.deepEqual(march.totals.map(x => [x.currency, x.money_out_minor, x.expense_minor, x.row_count]), [['USD', tenSum, tenSum, 10]]);
  assert.match(overview.coverage_text, /10 older copies .*\$150\.05/);
  assert.match(overview.coverage_text, question);
  const coverage = await ask(f, { sql: 'SELECT account_slug,row_count,duplicate_rows_removed,possible_duplicate_count FROM coverage ORDER BY account_slug' });
  assert.deepEqual(coverage.rows.map(r => [r.account_slug, r.row_count, r.duplicate_rows_removed, r.possible_duplicate_count]),
    [['home-bank', 10, 0, 0], ['home-file', 0, 10, 0]], 'a copy that was left out is no longer a possible duplicate');
});

// D1 refuses statements that the test database accepts, so ask it once for real.
test('the real database gives the same answer', t => {
  const f = fixture(t);
  pair(f, 'home'); mirror(f, 'home', ten);
  filed(f, 'only-file', 'home', '2026-03-18', 6100);
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { queryMoney } from './worker/src/lib/money-query.js';
    export default { async test(_, env) {
      Date.now = () => ${NOW}; await seedDatabase(env);
      const result = await queryMoney(env, ${JSON.stringify({ sql: spentSql, ...MARCH })});
      assert.deepEqual(result.rows.map(r => r.cents), [${tenSum + 6100}]);
      assert.match(result.feed_replacement_notes.join(' '), /10 older copies left out .*150[.]05/);
    } };`, { STORAGE: 'd1' });
  assert.equal(run.status, 0, run.output);
});

test('the overview of a very large ledger also says how many older copies were left out', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', [...ten, ['2026-02-10', 4000, { direction: 'inflow' }], ['2026-02-12', 3000]]);
  // A low row limit takes the way a ledger of more than 10,000 payments takes.
  const overview = await overviewMoney(f.env, { now: () => NOW, maxScanRows: 1 });
  assert.equal(overview.measure, 'unclassified_posted_movements');
  const month = name => overview.months.find(m => m.month === name).totals.map(x => [x.money_in_minor, x.money_out_minor, x.row_count]);
  assert.deepEqual([month('2026-02'), month('2026-03')], [[[4000, 3000, 2]], [[0, tenSum, 10]]]);
  assert.match(overview.coverage_text, /12 older copies left out for these dates \(\$180\.05 going out and \$40\.00 coming in\)\. Your old file for .*ending 1111\)/);
});

test('an answer too long for a chat keeps the line about older copies and the question', async t => {
  const f = fixture(t);
  pair(f, 'home');
  // The evidence has one sentence for every shop nobody has sorted yet.
  const march = days('2026-03-02', 28);
  mirror(f, 'home', Array.from({ length: 300 }, (_, i) => [march[i % 28], 1000 + i, { payee: 'Sample Shop ' + i }]));
  const size = value => Buffer.byteLength(JSON.stringify(value));
  // Repeated evidence can now fit without losing facts. Also force true row
  // truncation with distinct bank descriptions to exercise both paths.
  const compact = boundMoneyMcpReply(await ask(f), size);
  assert.match(compact.feed_replacement_notes.join('\n'), /300 older copies left out .*\$3,448\.50/);
  assert.match(compact.feed_replacement_notes.join('\n'), question);
  f.run("UPDATE fin_transactions SET description=txn_uid || ? WHERE account_slug='home-bank'", ' long bank description'.repeat(25));
  const result = await ask(f, {sql:'SELECT txn_uid, description FROM txn ORDER BY txn_uid', max_rows:300});
  const reply = boundMoneyMcpReply(result, size);
  assert.ok(size(result) > 64000 && size(reply) <= 64000 && reply.byte_limited);
  assert.match(reply.feed_replacement_notes.join('\n'), /300 older copies left out .*\$3,448\.50/);
  assert.match(reply.feed_replacement_notes.join('\n'), question);
});

test('a connected bank account is not called unconnected or doubled because its old file was set aside', async t => {
  const f = overviewFixture(t);
  f.account('home-file'); f.account('home-bank', 'live'); f.connection('home-bank');
  f.coverage('home-bank', '2026-01-01', '2026-04-19');
  for (const [i, [day, amount]] of ten.entries()) {
    f.row('b' + i, 'home-bank', day, amount, 'outflow', { description: 'Card payment ' + i });
    f.row('f' + i, 'home-file', day, amount, 'outflow', { description: 'POS PURCHASE ' + i });
  }
  f.run("UPDATE fin_transactions SET provenance='feed',source_feed='bank-feed:home-bank',source_provider='plaid',external_id=txn_uid WHERE account_slug='home-bank'");
  f.run("UPDATE fin_transactions SET provenance='extracted',source_doc_uid='old-file' WHERE account_slug='home-file'");
  const get = slug => f.db.prepare('SELECT * FROM fin_accounts WHERE account_slug=?').get(slug);
  f.run(`INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
    VALUES ('primary','home-file','home-bank',?,?,'2026-04-19T18:00:00Z')`,
  JSON.stringify([accountLinkIdentity(get('home-file')), accountLinkIdentity(get('home-bank'))]), 'a'.repeat(64));
  f.run("UPDATE bank_feed_items SET last_synced_at='2026-04-20T11:00:00Z'");
  const result = await ask(f, { period_from: MARCH.from, period_to: MARCH.through });
  assert.deepEqual(result.rows.map(r => r.cents), [tenSum]);
  assert.match(result.feed_replacement_notes.join('\n'), /10 older copies .*\$150\.05/);
  const text = [...result.confidence.reasons, ...result.confidence.missing].join('\n');
  assert.doesNotMatch(text, /possible duplicate|counted twice|not connected|connect the account|no rows or verified coverage|amount not known/i);
});

// Some files hold only what the bank link does not have. Nothing in them is a
// copy, however equal it looks. The payments below are all different ones.
test('a file that ends where the bank link starts keeps every payment, also the equal ones of that day', async t => {
  const f = fixture(t), start = '2026-03-12', coffee = { payee: 'Sample Coffee' };
  pair(f, 'home');
  for (const [i, day] of days('2026-02-20', 21).entries()) filed(f, 'older-' + i, 'home', day, 3000 + i);
  for (const [i, day] of days(start, 19).entries()) banked(f, 'newer-' + i, 'home', day, 5000 + i);
  for (let i = 0; i < 4; i++) { filed(f, 'cup-f' + i, 'home', start, 450, coffee); banked(f, 'cup-b' + i, 'home', later(start, i % 2), 450, coffee); }
  assert.equal((await counted(f, { from: '2026-02-01', through: '2026-04-19' })).length, 21 + 19 + 8);
  assert.doesNotMatch((await ask(f)).feed_replacement_notes.join('\n'), /left out/);
});

test('a file that adds the payments a bank link lost keeps them beside equal ones', async t => {
  const f = fixture(t), coffee = { payee: 'Sample Coffee' }, lost = ['2026-03-10', '2026-03-19', '2026-03-27'];
  pair(f, 'home');
  for (const [i, day] of days('2026-02-01', 28).entries()) filed(f, 'older-' + i, 'home', day, 3000 + i);
  for (const [i, day] of days('2026-03-01', 31).entries()) {
    banked(f, 'other-' + i, 'home', day, 5000 + i);
    (lost.includes(day) ? filed : banked)(f, 'cup-' + i, 'home', day, 450, coffee);
  }
  assert.equal((await counted(f)).filter(uid => uid.startsWith('cup-')).length, 31, 'a cup every day of the month');
});

test('a few look-alikes in a file of missing payments prove nothing', async t => {
  const f = fixture(t);
  pair(f, 'home');
  for (const [day, amount] of [['2026-03-09', 2500], ['2026-03-28', 4500], ['2026-04-04', 8100], ['2026-04-10', 8200]]) banked(f, 'b' + amount, 'home', day, amount);
  // One look-alike comes a day after the bank's payment, the other five days before.
  for (const [day, amount] of [['2026-02-10', 3100], ['2026-02-20', 3200], ['2026-03-10', 2500], ['2026-03-23', 4500], ['2026-04-05', 8300]]) filed(f, 'f' + amount, 'home', day, amount);
  assert.equal((await counted(f, { from: '2026-02-01', through: '2026-04-19' })).length, 9);
});

// A payment is only ever left out for one bank payment of its own.
for (const [file, bank, total] of [[2, 2, 2], [2, 1, 2], [1, 2, 2], [3, 1, 3], [3, 2, 3], [1, 3, 3]])
  test(`one day with ${file} equal payments in the file and ${bank} in the bank link counts ${total}`, async t => {
    const f = fixture(t);
    pair(f, 'home'); proven(f);
    for (let i = 0; i < file; i++) filed(f, 'f' + i, 'home', '2026-03-10', 2500);
    for (let i = 0; i < bank; i++) banked(f, 'b' + i, 'home', '2026-03-10', 2500);
    assert.equal((await kept(f)).length, total);
    assert.deepEqual(await cents(f), { USD: total * 2500 + proofSum });
  });

test('twelve equal payments on twelve days stay twelve when the bank posts one day later', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', days('2026-03-03', 12).map(day => [day, 450]), { shift: 1 });
  banked(f, 'opening', 'home', '2026-03-02', 9900);
  assert.equal((await counted(f)).length, 13);
  assert.deepEqual(await cents(f), { USD: 12 * 450 + 9900 });
});

test('a payment only the file has stays, also between equal ones', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  // Three coffees in the file, the bank link lost the middle one.
  for (const [i, day] of ['2026-03-10', '2026-03-11', '2026-03-12'].entries()) filed(f, 'f' + i, 'home', day, 450);
  banked(f, 'b0', 'home', '2026-03-10', 450); banked(f, 'b2', 'home', '2026-03-12', 450);
  assert.deepEqual(await kept(f), ['b0', 'b2', 'f1']);
  filed(f, 'only-file', 'home', '2026-03-16', 6100);
  assert.deepEqual(await kept(f), ['b0', 'b2', 'f1', 'only-file']);
});

test('refunds and purchases of the same amount each count once, and the line names both directions', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  mirror(f, 'home', [['2026-03-05', 4000], ['2026-03-06', 4000, { direction: 'inflow', memo: 'REFUND Sample Shop' }], ['2026-03-07', 4000]]);
  assert.deepEqual(await kept(f), ['home-b0', 'home-b1', 'home-b2']);
  const flows = await ask(f, { sql: 'SELECT direction,SUM(amount_minor) AS cents FROM txn GROUP BY direction ORDER BY direction' });
  assert.deepEqual(flows.rows.map(r => [r.direction, r.cents]), [['inflow', 4000], ['outflow', 8000 + proofSum]]);
  assert.match(flows.feed_replacement_notes[0], /^7 older copies left out .*\$108\.86 going out and \$40\.00 coming in/);
});

test('a transfer between two own accounts that both have an old file stays one transfer', async t => {
  const f = fixture(t);
  pair(f, 'home'); pair(f, 'save', { mask: '2222', kind: 'savings' }); proven(f);
  for (const [n, day] of ['2026-03-03', '2026-03-17'].entries()) {
    for (const [kind, add] of [['b', banked], ['f', filed]]) {
      add(f, `out-${kind}${n}`, 'home', day, 50000, { memo: 'Transfer to savings 2222' });
      add(f, `in-${kind}${n}`, 'save', day, 50000, { direction: 'inflow', memo: 'Transfer from checking 1111' });
    }
  }
  assert.deepEqual(await kept(f), ['in-b0', 'in-b1', 'out-b0', 'out-b1']);
  const result = await ask(f, { sql: 'SELECT SUM(expense_minor) AS spent,SUM(income_minor) AS income FROM txn' });
  assert.deepEqual({ ...result.rows[0] }, { spent: proofSum, income: 0 }, 'moving own money is neither spending nor income');
});

test('a waiting payment that changes its day is never lost and never counted twice', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f); proven(f, [['2026-03-31', 911], ['2026-04-02', 922], ['2026-04-03', 933]]);
  // The file has it on the last day of March. At the bank it is still waiting.
  filed(f, 'file', 'home', '2026-03-31', 3300);
  banked(f, 'waiting', 'home', '2026-03-31', 3300, { pending: 1 });
  banked(f, 'april', 'home', '2026-04-10', 1200);
  assert.deepEqual(await kept(f), ['file'], 'a waiting row is no payment yet, so the file row stays');
  // Then the bank books it two days later under a new number.
  banked(f, 'booked', 'home', '2026-04-02', 3300);
  f.run("UPDATE fin_transactions SET pending_transaction_id='waiting' WHERE txn_uid='booked'");
  const both = { from: '2026-03-01', through: '2026-04-19' };
  assert.deepEqual(await kept(f, both), ['april', 'booked']);
  assert.deepEqual(await kept(f), []);
  assert.deepEqual(await kept(f, { from: '2026-04-01', through: '2026-04-19' }), ['april', 'booked']);
});

test('a file that covers more days than the bank link keeps every payment the link does not have', async t => {
  const f = fixture(t);
  pair(f, 'home');
  const winter = days('2026-01-05', 6, 9), spring = days('2026-03-02', 8, 3), late = days('2026-04-01', 4, 3);
  for (const [i, day] of winter.entries()) filed(f, 'winter' + i, 'home', day, 5000 + i);
  // The bank link starts on March 2 and has a hole from March 14 to April 4.
  for (const [i, day] of spring.entries()) filed(f, 'spring' + i, 'home', day, 6000 + i);
  for (const [i, day] of late.entries()) filed(f, 'late' + i, 'home', day, 7000 + i);
  for (const [i, day] of spring.slice(0, 4).entries()) banked(f, 'bank' + i, 'home', day, 6000 + i);
  banked(f, 'bank-again', 'home', '2026-04-05', 8000);
  const year = await counted(f, { from: '2026-01-01', through: '2026-04-19' });
  assert.deepEqual(year.filter(uid => uid.startsWith('winter')).length, 6);
  assert.deepEqual(year.filter(uid => uid.startsWith('spring')), ['spring4', 'spring5', 'spring6', 'spring7'], 'the hole is filled from the file');
  assert.deepEqual(year.filter(uid => uid.startsWith('late')).length, 4);
  assert.deepEqual(year.filter(uid => uid.startsWith('bank')).length, 5);
});

// The bank books each payment one day after the file dates it. The link starts
// in the middle of March, so its first payment is a file row of the day before.
test('no payment is doubled on the first day of the bank link when the two dates differ', async t => {
  const f = fixture(t);
  pair(f, 'home');
  const list = days('2026-03-01', 30).map((day, i) => [day, 2000 + i]);
  for (const [i, [day, amount]] of list.entries()) filed(f, 'f' + String(i).padStart(2, '0'), 'home', day, amount);
  for (const [i, [day, amount]] of list.slice(14).entries()) banked(f, 'b' + String(i + 14), 'home', later(day, 1), amount);
  const keptUids = await counted(f);
  assert.equal(keptUids.length, 30, 'thirty payments, each once');
  assert.deepEqual(keptUids.filter(uid => uid.startsWith('f')), days('2026-03-01', 14).map((_, i) => 'f' + String(i).padStart(2, '0')));
  assert.deepEqual(await cents(f), { USD: list.reduce((n, [, amount]) => n + amount, 0) });
  assert.deepEqual(await counted(f, { from: '2026-03-15', through: '2026-03-15' }), [], 'the question date does not matter');
});

test('a payment from before the bank link stays when the shared days do not show the same shift', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  // Both date the shared payments on the same day. The bank link has a lone
  // look-alike on its first day, the file has one the day before.
  filed(f, 'before', 'home', '2026-03-18', 3700); banked(f, 'first', 'home', '2026-03-19', 3700);
  assert.deepEqual(await kept(f), ['before', 'first']);
  // A file that stops where the link starts is not repeated at all.
  pair(f, 'next', { mask: '2222' });
  for (const [i, day] of days('2026-03-03', 4).entries()) { filed(f, 'next-f' + i, 'next', day, 4100 + i); banked(f, 'next-b' + i, 'next', later(day, 4), 4100 + i); }
  assert.equal((await counted(f)).filter(uid => uid.startsWith('next')).length, 8);
});

test('one look-alike is no proof; a file that repeats the bank link is', async t => {
  const f = fixture(t);
  pair(f, 'home');
  banked(f, 'opening', 'home', '2026-03-02', 9900); banked(f, 'closing', 'home', '2026-03-30', 9800);
  filed(f, 'repair', 'home', '2026-03-10', 2500, { memo: 'Sample Repair' });
  banked(f, 'cafe', 'home', '2026-03-10', 2500, { memo: 'Sample Cafe' });
  assert.deepEqual(await counted(f), ['cafe', 'closing', 'opening', 'repair']);
  assert.doesNotMatch(((await ask(f)).feed_replacement_notes).join('\n'), /left out/);
  const coverage = await ask(f, { sql: "SELECT possible_duplicate_count AS n FROM coverage WHERE account_slug='home-file'" });
  assert.equal(coverage.rows[0].n, 1, 'the pair that stays is still named');
  proven(f);
  assert.deepEqual(await kept(f), ['cafe', 'closing', 'opening']);
});

test('a file that mostly differs from the bank link loses nothing', async t => {
  const f = fixture(t);
  pair(f, 'home');
  for (const [i, day] of days('2026-03-02', 10, 3).entries()) {
    filed(f, 'f' + i, 'home', day, 1000 + i);
    banked(f, 'b' + i, 'home', day, i < 6 ? 1000 + i : 5000 + i);
  }
  assert.equal((await counted(f)).length, 20, 'six of ten is not two of three');
});

test('a payment over a month end counts once, in the month the bank booked it', async t => {
  const f = fixture(t);
  pair(f, 'home');
  // The bank books every payment one day after the file dates it.
  mirror(f, 'home', [...ten.slice(0, 4), ['2026-03-31', 6400]], { shift: 1 });
  assert.deepEqual(await counted(f), ['home-b0', 'home-b1', 'home-b2', 'home-b3']);
  assert.deepEqual(await counted(f, { from: '2026-04-01', through: '2026-04-19' }), ['home-b4']);
  assert.deepEqual(await counted(f, { from: '2026-03-31', through: '2026-04-01' }), ['home-b4']);
});

test('another currency, another account and an unconfirmed pair are never compared', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  filed(f, 'euro', 'home', '2026-03-10', 2500, { currency: 'EUR' }); banked(f, 'dollar', 'home', '2026-03-10', 2500);
  pair(f, 'loose', { mask: '3333', linked: false });
  mirror(f, 'loose', ten);
  pair(f, 'moved', { mask: '4444' });
  mirror(f, 'moved', ten.map(([day, amount]) => [day, amount + 7]));
  f.run("UPDATE fin_accounts SET institution='Another bank' WHERE account_slug='moved-file'");
  // A new label on the file preserves the owner's link in 0.4.82.
  const relabeled = await ask(f, { sql: uidSql, max_rows: 1000 });
  assert.equal(relabeled.rows.filter(r => r.txn_uid.startsWith('moved-')).length, 10);
  f.run("UPDATE fin_accounts SET institution='A different institution' WHERE account_slug='moved-bank'");
  const uids = await ask(f, { sql: uidSql, max_rows: 1000 });
  const count = prefix => uids.rows.filter(r => r.txn_uid.startsWith(prefix)).length;
  assert.deepEqual(['euro', 'dollar', 'loose-', 'moved-'].map(count), [1, 1, 20, 20]);
});

test('dates that differ more than usual are one payment only when both lists know both days', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  // Every other payment has one date in both lists. These differ by five days.
  filed(f, 'file', 'home', '2026-03-06', 8800); banked(f, 'bank', 'home', '2026-03-11', 8800);
  banked(f, 'opening', 'home', '2026-03-02', 9900);
  assert.deepEqual(await kept(f), ['bank', 'file', 'opening'], 'each list may miss the other one');
  proven(f, [['2026-03-06', 911], ['2026-03-11', 922]]);
  assert.deepEqual(await kept(f), ['bank', 'opening']);
  filed(f, 'file-2', 'home', '2026-03-16', 8800);
  assert.deepEqual(await kept(f), ['bank', 'file', 'file-2', 'opening'], 'an equal payment near it');
});

// The file ends on March 26. A payment the bank link lost is not the equal one
// that comes a few days later: the file could not have that one.
test('the last days of a file keep a payment the bank link lost', async t => {
  const f = fixture(t), both = { from: '2026-03-01', through: '2026-04-19' };
  pair(f, 'home');
  mirror(f, 'home', days('2026-03-02', 25).map((day, i) => [day, 1001 + i]));
  for (const [i, day] of days('2026-03-27', 20).entries()) banked(f, 'later-' + i, 'home', day, 7000 + i);
  filed(f, 'lost', 'home', '2026-03-24', 6200); banked(f, 'next', 'home', '2026-03-28', 6200);
  assert.deepEqual((await counted(f, both)).filter(uid => ['lost', 'next'].includes(uid)), ['lost', 'next']);
  // Coffee every day at one price, booked a day later. The link lost one cup.
  for (const [i, day] of days('2026-03-02', 25).entries()) filed(f, 'cup-f' + i, 'home', day, 450);
  for (const [i, day] of days('2026-03-02', 45).entries()) if (day !== '2026-03-12') banked(f, 'cup-b' + i, 'home', later(day, 1), 450);
  assert.ok((await counted(f, both)).filter(uid => uid.startsWith('cup-')).length >= 45, 'forty-five cups, none is lost');
});

test('one bank payment never explains two file rows', async t => {
  const f = fixture(t);
  pair(f, 'home'); proven(f);
  banked(f, 'bank', 'home', '2026-03-10', 2500, { memo: 'Sample Garage' });
  filed(f, 'same-words', 'home', '2026-03-12', 2500, { memo: 'Sample Garage' });
  filed(f, 'same-day', 'home', '2026-03-10', 2500, { memo: 'Sample Bakery' });
  assert.deepEqual(await kept(f), ['bank', 'same-day']);
});

test('the owner answer keeps its own rules and undo brings the first reading back', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', [...ten, ['2026-03-05', 12000, { direction: 'inflow' }], ['2026-03-12', 13000, { direction: 'inflow' }]]);
  filed(f, 'only-file', 'home', '2026-03-18', 6100);
  const before = await counted(f), notes = (await ask(f)).feed_replacement_notes;
  assert.equal(before.length, 13);
  assert.match(notes[0], /^12 older copies left out .*\$150\.05 going out and \$250\.00 coming in/);
  await decideFeedReplacement(f.env, { selector: 'home-bank', undo: false });
  assert.deepEqual(await counted(f), before, 'yes changes who decides, not the total');
  const after = (await ask(f)).feed_replacement_notes.join('\n');
  // After approval the direction-aware rule accounts for both sides once.
  assert.match(after, /12 old file entries \(\$400\.05\) were excluded/);
  assert.match(after, /1 entry \(\$61\.00\) appears only in the file .* and is still counted/);
  assert.equal((await counted(f)).filter(id => id.startsWith('home-b')).length, 12);
  await decideFeedReplacement(f.env, { selector: 'home-bank', undo: true });
  assert.deepEqual(await counted(f), before);
  assert.deepEqual((await ask(f)).feed_replacement_notes, notes);
});

test('the tax list names the copies it set aside', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', [['2026-01-15', 125000, { payee: 'IRS' }], ['2026-04-15', 130000, { payee: 'IRS' }]]);
  const tax = await queryMoney(f.env, { preset: 'tax_payments', year: 2026 }, { now: () => Date.parse('2027-01-01T05:00:00Z') });
  assert.equal(tax.rows.reduce((n, r) => n + r.amount_minor, 0), 255000);
  assert.match(tax.feed_replacement_notes.join('\n'), /2 older copies left out .*\$2,550\.00/);
});

test('two equal payments need a pattern before the bank duplicate warning clears', async t => {
  const f = fixture(t);
  f.account('solo-bank', { mask: '4321', entity: 'household' });
  f.coverage('solo-bank', '2026-01-01', '2026-04-19');
  // The same shop, the same price, four weeks apart, and one large payment.
  banked(f, 'shop-1', 'solo', '2026-03-02', 1499, { payee: 'Sample Shop', memo: 'Sample Shop order' });
  banked(f, 'shop-2', 'solo', '2026-03-30', 1499, { payee: 'Sample Shop', memo: 'Sample Shop order' });
  banked(f, 'large-1', 'solo', '2026-02-10', 275000, { payee: 'Sample Agency', memo: 'Sample Agency' });
  banked(f, 'large-2', 'solo', '2026-03-12', 275000, { payee: 'Sample Agency', memo: 'Sample Agency' });
  const result = await ask(f);
  assert.deepEqual(result.rows.map(r => r.cents), [277998]);
  assert.match(JSON.stringify(result.confidence), /possible duplicate|counted twice|same payment|imported twice|repeated/i);
  banked(f, 'shop-0', 'solo', '2026-02-02', 1499, { payee: 'Sample Shop', memo: 'Sample Shop order' });
  banked(f, 'large-0', 'solo', '2026-01-10', 275000, { payee: 'Sample Agency', memo: 'Sample Agency' });
  // The original bounded scan cannot see February 2. The full history
  // must be available to establish the pattern. Keep March as the total.
  const regular = await queryMoney(f.env, {
    sql: "SELECT currency,SUM(expense_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-03-01' AND '2026-03-31' GROUP BY currency ORDER BY currency",
    period_from: MARCH.from, period_to: MARCH.through,
  }, { now: () => NOW });
  assert.deepEqual(regular.rows.map(r => r.cents), [277998]);
  const text = JSON.stringify([regular.confidence, regular.evidence, regular.note]);
  assert.doesNotMatch(text, /possible duplicate|counted twice|same payment|imported twice|repeated/i);
});

test('the money check after an update agrees with a month whose older copies were set aside', async t => {
  const f = fixture(t);
  pair(f, 'home');
  mirror(f, 'home', [...ten, ['2026-03-05', 91000, { direction: 'inflow', payee: 'Sample Client' }]]);
  filed(f, 'only-file', 'home', '2026-03-18', 6100);
  const flagged = row => ['small', 'large'].includes(row.difference) || row.pass === false && ['verified', 'limited'].includes(row.coverage);
  const check = query => answerSelfcheck(f.env, { now: () => NOW, retrieve: async () => true, ...(query && { query }) });
  assert.deepEqual((await check()).money.filter(flagged), []);
  // A real fault is still seen: the file row that has no bank payment is lost.
  const lost = async (...args) => {
    const result = await queryMoney(...args);
    if (/expense_minor/.test(args[1].sql) && args[1].from === MARCH.from) for (const row of result.rows) row.figure -= 6100;
    return result;
  };
  assert.deepEqual((await check(lost)).money.filter(flagged).map(row => row.question), [2]);
});

// The finder below only names payments for a second look. It never drops one.
const one = (id, day, extras = {}) => ({ id, tenant_id: 'primary', account_slug: 'solo-bank', account_identity: 'solo-bank', account: '4321',
  posted_on: day, amount_minor: 1499, direction: 'outflow', currency: 'USD', payee: 'Sample Shop', description: 'Sample Shop order',
  provenance: 'feed', source_provider: 'simplefin', source_feed: 'made-up-bank', external_id: 'number-' + id, ...extras });
const line = (id, day, extras = {}) => one(id, day, { account_slug: 'solo-file', account_identity: 'solo-file', provenance: 'extracted',
  source_provider: null, source_feed: null, external_id: null, source_doc_uid: 'file-1', ...extras });
const named = rows => moneyOverlapGroups(rows).map(group => group.map(r => r.id));

for (const [what, rows] of [
  ['four weeks apart on a steady schedule', [one(1, '2026-03-02'), one(2, '2026-03-30'), one(3, '2026-04-27')]],
  ['every day of a week', days('2026-03-02', 7).map((day, i) => one(i + 1, day))],
  ['one day, two shops', [one(1, '2026-03-02'), one(2, '2026-03-02', { payee: 'Sample Kiosk', description: 'Sample Kiosk' })]],
  ['two lines of one old file', [line(1, '2026-03-02'), line(2, '2026-03-30')]],
]) test(`one list with equal payments is not called doubled: ${what}`, () => assert.deepEqual(named(rows), []));

for (const [what, rows] of [
  ['two equal purchases four weeks apart without a proven schedule', [one(1, '2026-03-02'), one(2, '2026-03-30')]],
  ['the same line twice on one day', [one(1, '2026-03-02'), one(2, '2026-03-02')]],
  ['one number used twice', [one(1, '2026-01-02'), one(2, '2026-03-30', { external_id: 'number-1' })]],
  ['no number from the bank', [one(1, '2026-03-02'), one(2, '2026-03-05', { external_id: null })]],
  ['two bank links', [one(1, '2026-03-02'), one(2, '2026-03-04', { source_feed: 'second-link' })]],
  ['the bank link and an old file', [one(1, '2026-03-02'), line(2, '2026-03-04')]],
  ['two old files', [line(1, '2026-03-02'), line(2, '2026-03-02', { source_doc_uid: 'file-2' })]],
]) test(`a payment that can be doubled is still named: ${what}`, () => assert.deepEqual(named(rows), [[1, 2]]));

test('a copy beside several payments of one list is named with one of them only', () => {
  assert.deepEqual(named([one(1, '2026-03-02'), one(2, '2026-03-30'), line(3, '2026-03-02')]), [[1, 3]]);
  const shop = { payee: 'Sample Kiosk', description: 'Sample Kiosk' };
  const day = '2026-03-02';
  const groups = named([one(1, day), one(2, day, shop), line(3, day), line(4, day, shop)]);
  assert.deepEqual(groups.map(g => g.length), [2, 2], 'two payments and two copies are two questions, not one of three');
});

test('made-up ledgers: no payment is lost, every copy has its own bank payment, all readers and dates agree', async t => {
  const f = fixture(t);
  let state = 20261222;
  const random = n => { state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0; return (state >>> 0) % n; };
  const books = Array.from({ length: 36 }, (_, i) => {
    const name = 'book' + String(i).padStart(2, '0'), missing = ['none', 'bank', 'file'][i % 3], fixed = random(4);
    pair(f, name, { mask: String(1000 + i) });
    const book = { name, missing, steady: i % 2 === 1, bank: [], file: [], truth: new Map() };
    for (let n = 0, count = 4 + random(12); n < count; n++) {
      // Few amounts and few days, so equal payments sit on and beside each other.
      const day = later('2026-02-24', random(30)), amount = 500 + random(3), direction = random(5) ? 'outflow' : 'inflow';
      const type = direction + amount, lost = missing !== 'none' && !random(4);
      book.truth.set(type, (book.truth.get(type) ?? 0) + 1);
      if (!(lost && missing === 'bank')) {
        const posted = later(day, i % 2 ? fixed : random(3));
        banked(f, `${name}-b${n}`, name, posted, amount, { direction });
        book.bank.push({ uid: `${name}-b${n}`, day: posted, type });
      }
      if (!(lost && missing === 'file')) {
        filed(f, `${name}-f${n}`, name, day, amount, { direction });
        book.file.push({ uid: `${name}-f${n}`, day, type });
      }
    }
    return book;
  });
  const all = await counted(f, { from: '2026-02-01', through: '2026-04-19' }), counts = new Set(all);
  let copies = 0;
  for (const { name, missing, steady, bank, file, truth } of books) {
    assert.ok(bank.every(r => counts.has(r.uid)), name + ': the bank link keeps every payment');
    const out = file.filter(r => !counts.has(r.uid)), first = bank.map(r => r.day).sort()[0];
    copies += out.length;
    for (const [type, real] of truth) {
      assert.ok([...bank, ...file].filter(r => r.type === type && counts.has(r.uid)).length >= real, `${name}: no ${type} payment is lost`);
      // Walk both lists by date: each copy needs a bank payment no other copy uses.
      const free = bank.filter(r => r.type === type).map(r => r.day).sort();
      for (const { day } of out.filter(r => r.type === type).sort((a, b) => a.day < b.day ? -1 : 1)) {
        const at = free.findIndex(d => Math.abs(Date.parse(d) - Date.parse(day)) <= 5 * 86400000);
        assert.ok(at >= 0, `${name}: the copy of ${day} has its own bank payment`);
        free.splice(at, 1);
      }
    }
    // At most the last file row waits for the owner in a full copy with one date difference.
    if (missing === 'none' && steady) assert.ok(file.filter(r => counts.has(r.uid) && r.day >= first).length <= 1, name + ': a full copy is left out');
  }
  assert.ok(copies > 100, 'the ledgers really hold copies');
  const open = await queryMoney(f.env, { sql: uidSql, max_rows: 1000 }, { now: () => NOW });
  assert.deepEqual(open.rows.map(r => r.txn_uid), all, 'a question without dates reads the same payments');
  for (const [from, through] of [['2026-03-01', '2026-03-31'], ['2026-03-04', '2026-03-04'], ['2026-02-27', '2026-03-09'], ['2026-03-10', '2026-03-12']]) {
    const day = new Map(books.flatMap(b => [...b.bank, ...b.file]).map(r => [r.uid, r.day]));
    assert.deepEqual(await counted(f, { from, through }), all.filter(uid => day.get(uid) >= from && day.get(uid) <= through), `${from} to ${through}`);
  }
});
