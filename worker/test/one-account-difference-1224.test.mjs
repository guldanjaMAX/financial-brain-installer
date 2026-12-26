// A difference on one bank account belongs to that account. The words name it
// and its day, and never make the other accounts look broken. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { ask as askBrain, brain, emptyBrain } from './owner-status-fixture.mjs';
import { recordBankBalanceCheck, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';
import { queryMoney } from '../src/lib/money-query.js';
import { overviewMoney } from '../src/lib/money-overview.js';

const FINE = /Only Account ending 1001 differs\. Your other linked bank accounts are fine\./g;

async function accounts(t, ends) {
  const f = book(t);
  let mask = 1000;
  for (const [slug, end] of Object.entries(ends)) {
    f.account(slug, { mask:String(++mask) });
    f.connection(slug);
    f.row(slug, 5000, { day:'2026-10-10' });
    for (const [day, positionMinor] of [['13', 10000], ['14', end]]) {
      if (positionMinor === null) continue;
      const now = `2026-11-${day}T17:00:00.000Z`;
      await recordBankBalanceCheck(f.env, { itemRef:slug, provider:'plaid', now,
        balances:[{ providerAccountId:'synthetic', currency:'USD', positionMinor, asOf:now }] });
    }
  }
  return { ...f, read:options => readBankBalanceChecks(f.env, { now:NOW, owner:true, ...options }) };
}
const ask = f => queryMoney(f.env, { sql:"SELECT SUM(amount_minor) AS cents FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'",
  period_from:'2026-10-01', period_to:'2026-10-31' }, { now:() => NOW });

test('one open difference names its account and day, and the others are fine', async t => {
  const f = await accounts(t, { one:9000, two:10000, three:10000 });
  const { checks, checkup_lines, others_note } = await f.read();
  const by = Object.fromEntries(checks.map(check => [check.account_slug, check.text]));
  assert.match(by.one, /^Account ending 1001: Off by USD 10\.00 as of 2026-11-14\. /);
  assert.equal(others_note, 'Only Account ending 1001 differs. Your other linked bank accounts are fine.');
  for (const slug of ['two', 'three']) assert.doesNotMatch(by[slug], /Off by|differs|other bank accounts/);
  // An account's own check never depends on the accounts beside it.
  assert.deepEqual(checks.find(check => check.account_slug === 'one'), (await (await accounts(t, { one:9000 })).read()).checks[0]);
  assert.equal(checkup_lines.length, 1);
  assert.match(checkup_lines[0], /^Account ending 1001\. .*Your other linked bank accounts are fine\.$/);
  const money = await ask(f), overview = await overviewMoney(f.env, { now:() => NOW });
  assert.equal(money.rows[0].cents, 15000);
  for (const result of [money, overview]) {
    assert.equal(result.bank_tie_out.coverage_text.match(FINE)?.length, 1);
    const reasons = result.confidence.reasons.join('\n');
    assert.match(reasons, /Account ending 1001 has an open bank difference\. The other bank accounts here are not part of it\./);
    assert.doesNotMatch(reasons, /comparisons remain unverified/);
    assert.ok(result.confidence.percent <= 69, 'the total still includes that account');
  }
});

test('the other accounts are only called fine when their own checks are', async t => {
  const several = await accounts(t, { one:9000, two:8000, three:10000 });
  const text = (await several.read()).coverage_text;
  assert.doesNotMatch(text, FINE);
  assert.equal(text.match(/Only Account ending 1001 and Account ending 1002 differ\. Your other linked bank accounts are fine\./g)?.length, 1);
  // The third account has no finished check yet.
  const waiting = await accounts(t, { one:9000, two:10000, three:null });
  assert.doesNotMatch((await waiting.read()).coverage_text, /other (?:linked )?bank accounts are fine/);
  const alone = await accounts(t, { one:9000 });
  assert.doesNotMatch((await alone.read()).coverage_text, /other (?:linked )?bank accounts/);
  // A question about one account never speaks for the accounts it did not read.
  const narrow = await accounts(t, { one:9000, two:10000 });
  assert.doesNotMatch((await narrow.read({ accountSlugs:['one'] })).coverage_text, /other (?:linked )?bank accounts/);
  const healthy = await accounts(t, { one:10000, two:10000 });
  assert.doesNotMatch((await healthy.read()).coverage_text, /other (?:linked )?bank accounts/);
});

test('accounts that were not checked are never called fine', async t => {
  const f = await accounts(t, { one:9000, two:10000 });
  const note = async () => (await f.read()).others_note;
  const fine = 'Only Account ending 1001 differs. Your other linked bank accounts are fine.';
  assert.equal(await note(), fine);
  const during = async (name, change, undo) => {
    assert.equal(f.run(change).changes, 1, name);
    assert.equal(await note(), undefined, name);
    assert.doesNotMatch((await f.read()).checkup_lines.join(), /other (?:linked )?bank accounts/, name);
    f.run(undo);
    assert.equal(await note(), fine, name);
  };
  await during('a sign-in is needed', "UPDATE bank_feed_items SET status='reauth_required',status_detail='Synthetic' WHERE item_ref='two'",
    "UPDATE bank_feed_items SET status='connected',status_detail=NULL WHERE item_ref='two'");
  await during('the last read failed', "INSERT INTO bank_feed_health(tenant_id,item_ref,last_error_code) VALUES ('primary','two','ITEM_LOGIN_REQUIRED') ON CONFLICT DO UPDATE SET last_error_code=excluded.last_error_code",
    "UPDATE bank_feed_health SET last_error_code=NULL WHERE item_ref='two'");
  await during('rows are still coming in', "INSERT INTO bank_feed_backfill(item_ref,state,requested_days,queued_at) VALUES ('two','queued',730,'2026-11-14T10:00:00Z') ON CONFLICT DO UPDATE SET state='queued'",
    "DELETE FROM bank_feed_backfill WHERE item_ref='two'");
  await during('a new bank has no account yet', `INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at)
    VALUES ('three','c3ludGhldGljY2lwaGVydGV4dA==','c3ludGhldGljaXY=','production','connected','2026-11-14T10:00:00Z')`, "DELETE FROM bank_feed_items WHERE item_ref='three'");
  // A loan with only a balance has nothing to compare. Its balance may have moved.
  f.account('home', { kind:'loan', mask:'1009' });
  f.connection('home');
  for (const [day, positionMinor] of [['13', -90000], ['14', -80000]]) {
    const now = `2026-11-${day}T17:00:00.000Z`;
    await recordBankBalanceCheck(f.env, { itemRef:'home', provider:'plaid', now, balances:[{ providerAccountId:'synthetic', currency:'USD', positionMinor, asOf:now }] });
  }
  assert.equal(await note(), 'Only Account ending 1001 differs. The other accounts that I could compare are fine.');
});

test('an account loaded from files was never compared, so the words are about linked accounts', async t => {
  const f = await accounts(t, { one:9000, two:10000 });
  f.account('old-file', { mask:'5678' });
  f.row('old-file', 700, { day:'2026-10-20' });
  const { others_note, coverage_text } = await f.read();
  assert.equal(others_note, 'Only Account ending 1001 differs. Your other linked bank accounts are fine.');
  assert.doesNotMatch(coverage_text, /5678|other bank accounts/);
});

test('the status answer names the account and the day once', async t => {
  const f = await brain(t);
  f.raw("UPDATE simplefin_account_assignments SET connection_id='fixture-connection' WHERE item_ref='item-juniper'");
  const positions = savings => ({ 'juniper-checking':500000, 'juniper-savings':savings, 'juniper-reserve':100000 });
  for (const [now, savings] of [['2026-12-21T18:00:00.000Z', 900000], ['2026-12-22T18:00:00.000Z', 890000]])
    await recordBankBalanceCheck(f.env, { itemRef:'item-juniper', provider:'simplefin', now, balances:Object.entries(positions(savings))
      .map(([slug, positionMinor]) => ({ providerAccountId:'source-' + slug, connectionId:'fixture-connection', positionMinor, currency:'USD', asOf:now })) });
  const words = "the saved rows and the bank's balance do not match for Juniper Bank Savings ending 5678";
  const told = async () => (await askBrain(f, 'is anything wrong with my bank accounts')).answer;
  // Another bank waits for a sign-in here, so the others are not called fine.
  assert.ok((await told()).includes(words + ' (checked December 22);'));
  assert.equal(f.raw("UPDATE bank_feed_items SET removed_at='2026-12-22T18:30:00.000Z' WHERE institution_label='Saguaro Credit Union'").changes, 1);
  // A bank that is no longer connected was not checked either.
  let text = await told();
  assert.ok(text.includes(words + ' (checked December 22); 1 bank account is not connected to a bank now'), text);
  assert.equal(f.raw("UPDATE fin_accounts SET status='closed',closed_on='2026-12-22' WHERE institution='Saguaro Credit Union'").changes, 1);
  // Nor is one whose rows are still coming in.
  const history = state => f.raw(`INSERT INTO bank_feed_backfill(item_ref,state,requested_days,queued_at,finished_at) VALUES ('item-juniper',?,730,?1,?1)
    ON CONFLICT(tenant_id,item_ref) DO UPDATE SET state=excluded.state`.replaceAll('?1', "'2026-12-22T18:00:00.000Z'"), state);
  history('queued');
  text = await told();
  assert.ok(text.includes(words + ' (checked December 22)'), text);
  assert.doesNotMatch(text, /other (?:linked )?bank accounts are fine/);
  history('complete');
  // The reserve has a balance but no rows, so there was nothing to compare.
  text = await told();
  assert.ok(text.includes(words + ' (checked December 22; the other accounts that I could compare are fine)'), text);
  f.rowsIn('juniper-reserve', [6], { item:'item-juniper' });
  await recordBankBalanceCheck(f.env, { itemRef:'item-juniper', provider:'simplefin', now:'2026-12-22T18:40:00.000Z', balances:Object.entries(positions(890000))
    .map(([slug, positionMinor]) => ({ providerAccountId:'source-' + slug, connectionId:'fixture-connection', positionMinor, currency:'USD', asOf:'2026-12-22T18:40:00.000Z' })) });
  text = await told();
  assert.ok(text.includes(words + ' (checked December 22; your other linked bank accounts are fine)'), text);
  assert.equal(text.match(/other linked bank accounts are fine/g)?.length, 1);
  const { answer } = await askBrain(f, 'Are any bank transactions or dates missing this month?');
  assert.match(answer, /Account ending 5678: Off by .*Only Account ending 5678 differs\. Your other linked bank accounts are fine \[\d+\]\./);
  assert.equal(answer.match(/other linked bank accounts are fine/g)?.length, 1);
});

test('"Do my bank balances match?" gives the saved check of every linked account', async t => {
  const f = await brain(t);
  f.raw("UPDATE simplefin_account_assignments SET connection_id='fixture-connection' WHERE item_ref='item-juniper'");
  for (const [now, savings] of [['2026-12-21T18:00:00.000Z', 900000], ['2026-12-22T18:00:00.000Z', 890000]])
    await recordBankBalanceCheck(f.env, { itemRef:'item-juniper', provider:'simplefin', now, balances:Object.entries({ 'juniper-checking':500000, 'juniper-savings':savings })
      .map(([slug, positionMinor]) => ({ providerAccountId:'source-' + slug, connectionId:'fixture-connection', positionMinor, currency:'USD', asOf:now })) });
  for (const question of ['Do my bank balances match?', 'do my balances match my bank', 'Does my bank balance match?', 'Do all my bank account balances match the banks?']) {
    const result = await askBrain(f, question);
    assert.equal(result.answer_contract?.kind, 'ledger', question);
    assert.match(result.answer, /Account ending 1234: The totals add up\. The difference is USD 0\.00 as of 2026-12-22\./);
    assert.match(result.answer, /Account ending 5678: Off by USD 100\.00 as of 2026-12-22\./);
    assert.match(result.answer, /Account ending 9012: The daily bank comparison has not run\./);
    assert.match(result.answer, /Accounts loaded from files have no bank balance to compare with\./);
    assert.equal(result.citations.length, (await readBankBalanceChecks(f.env, { now:Date.now(), owner:true })).checks.length);
  }
  // Another question about balances keeps its own answer.
  for (const question of ['Do my balances match my budget?', 'What are my bank balances?'])
    assert.doesNotMatch((await askBrain(f, question)).answer ?? '', /no bank balance to compare with/, question);
});

test('"Do my bank balances match?" without a linked bank says that there is no comparison', async t => {
  const result = await askBrain(await emptyBrain(t), 'Do my bank balances match?');
  assert.match(result.answer, /^No bank comparison is available\./);
  assert.equal(result.citations.length, 0);
});
