// The bank's download wraps the text of the live feed in its own words and numbers. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

async function counted(t, file, feed, { linked = true } = {}) {
  const f = fixture(t);
  f.account('file', { mode: 'manual', mask: null }); f.account('live', { mask: null });
  file.forEach(([memo, day = '2026-10-02'], i) => f.row(`file${i}`, 'file', 4300, { day, direction: 'outflow', memo }));
  feed.forEach(([memo, day = '2026-10-02'], i) => f.row(`live${i}`, 'live', 4300, { day, direction: 'outflow', memo }));
  f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up' WHERE account_slug='live'");
  for (const slug of ['file', 'live']) f.coverage(slug, '2026-01-01', '2026-12-31');
  if (linked) f.link('file', 'live');
  const [{ spending }] = await f.query("SELECT sum(expense_minor) AS spending FROM txn");
  if (linked) {
    const read = await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from: '2026-10-01', to: '2026-10-31' });
    assert.equal(read.length * 4300, spending, 'both readers agree');
  }
  return spending / 4300;
}

test('one payment in the bank file and in the live feed counts once', async t => {
  for (const [file, feed] of [['ACH DEBIT PAPER SUPPLY CO 7865775', 'Paper Supply Co'], ['ONLINE BANKING RENT LOT 9 CONF# 7960803', 'RENT LOT 9'],
    ['COUNTER DRAW BRANCH 014 TELLER 7906', 'COUNTER DRAW BRANCH 014']])
    assert.equal(await counted(t, [[file]], [[feed, '2026-10-03']]), 1, file);
});
test('other words, another number inside the text or no text keep both payments', async t => {
  for (const [file, feed] of [['ACH DEBIT PAPER SUPPLY CO REFUND DESK 7865775', 'PAPER SUPPLY CO'], ['ACH DEBIT RENT LOT 8 7865775', 'RENT LOT 9'],
    ['ACH DEBIT PAPER SUPPLY COMPANY 7865775', 'PAPER SUPPLY CO'], ['ACH DEBIT 7865775', 'DEBIT'], ['ACH DEBIT PAPER SUPPLY CO 1', null]])
    assert.equal(await counted(t, [[file]], [[feed]]), 2, file);
});
test('two possible partners, four days apart or no approved link keep both payments', async t => {
  const file = 'ACH DEBIT PAPER SUPPLY CO 7865775', feed = 'PAPER SUPPLY CO';
  assert.equal(await counted(t, [[file], ['ACH DEBIT PAPER SUPPLY CO 7865776', '2026-10-03']], [[feed]]), 3);
  assert.equal(await counted(t, [[file]], [[feed, '2026-10-06']]), 2);
  assert.equal(await counted(t, [[file]], [[feed]], { linked: false }), 2);
});

test('two payments on one day for equal amounts, in both lists, count as two in both readers', async t => {
  const file = [['ACH DEBIT PAPER SUPPLY CO 7865775'], ['ACH DEBIT SECOND STORE 7865776']];
  const feed = [['PAPER SUPPLY CO'], ['SECOND STORE']];
  assert.equal(await counted(t, file, feed), 2);
  assert.equal(await counted(t, file, feed.slice(0, 1)), 2, 'a separate file purchase must survive');
  assert.equal(await counted(t, file.slice(0, 1), feed), 2, 'a separate feed purchase must survive');
});
