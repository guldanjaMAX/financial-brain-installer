// An owner brought the wrong file from the bank, and nothing could take it out again.
//   brain ledger remove-import <manifest> --account <file account> --preview | --apply --approve <hash>
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBook, older, sum } from './helpers/bank-months-fixture.mjs';

const NOW = '2026-12-21T15:30:00.000Z';
const live = b => b.f.rows("SELECT * FROM fin_transactions WHERE provenance='feed' ORDER BY id");
async function takeOut(b, file) {
  const plan = await b.remove(file, '--preview');
  assert.deepEqual([plan.dry_run, plan.blocked, plan.complete], [true, false, false]);
  const done = await b.remove(file, '--apply', '--approve', plan.plan_hash);
  assert.deepEqual([done.dry_run, done.blocked, done.complete], [false, false, true]);
  return plan;
}

test('one wrong file comes out: every answer is what it was before, and no live payment was touched', async t => {
  const b = await createBook(t), before = await b.answers(), liveBefore = live(b), wrong = older(b.rows('store2'));
  await b.importCsv('house-older', wrong, 'home');
  assert.equal((await b.link('house-older', 'house')).complete, true);
  assert.notDeepEqual((await b.answers()).months, before.months);
  const plan = await takeOut(b, 'house-older');
  assert.deepEqual([plan.rows, plan.in_minor, plan.out_minor, plan.first_row, plan.last_row],
    [wrong.length, sum(wrong.filter(row => row.minor > 0)), -sum(wrong.filter(row => row.minor < 0)), wrong[0].day, wrong.at(-1).day]);
  const after = await b.answers();
  assert.deepEqual(after.months, before.months);
  assert.deepEqual(after.coverage, before.coverage);
  assert.deepEqual(after.balances, before.balances);
  assert.deepEqual(after, before);
  assert.deepEqual(live(b), liveBefore);
});

test('the right file goes in again under the same name, also after the wrong company, and leaves no doubt behind', async t => {
  const b = await createBook(t, ['house']), rows = older(b.rows('house'));
  await b.importCsv('house-older', rows, 'home');
  assert.equal((await b.link('house-older', 'house')).complete, true);
  const right = await b.answers();
  assert.equal(right.months.reduce((n, row) => n + row.n, 0), b.rows('house').length);
  await takeOut(b, 'house-older');
  await b.importCsv('house-older', rows, 'store-co');
  assert.equal((await b.link('house-older', 'house')).blocked, true);
  await takeOut(b, 'house-older');
  await b.importCsv('house-older', rows, 'home');
  assert.equal((await b.link('house-older', 'house')).complete, true);
  const again = await b.answers();
  assert.deepEqual(again.months, right.months);
  assert.deepEqual(again.coverage, right.coverage);
  assert.deepEqual(again.sure, right.sure);
  assert.deepEqual(again.overview, right.overview);
});

test('a Quicken file comes out with the balance it brought, and the other files stay', async t => {
  const b = await createBook(t);
  await b.importCsv('store-2-older', older(b.rows('store2')), 'store-co');
  assert.equal((await b.link('store-2-older', 'store2')).complete, true);
  const kept = await b.answers();
  await b.importQfx(older(b.rows('house')), 'home');
  const [file] = b.files().filter(name => name !== 'store-2-older');
  const balances = () => b.f.first('SELECT COUNT(*) AS n FROM fin_balance_snapshots WHERE account_slug=?', file).n;
  assert.equal(balances(), 1);
  await takeOut(b, file);
  assert.equal(balances(), 0);
  assert.deepEqual(await b.answers(), kept);
  assert.deepEqual(b.files(), ['store-2-older']);
});

test('a look changes nothing, a live account stays, and an old approval does not count after a change', async t => {
  const b = await createBook(t, ['house']), rows = older(b.rows('house'));
  await b.importCsv('house-older', rows.slice(0, 50), 'home');
  const before = await b.answers(), plan = await b.remove('house-older', '--preview');
  assert.deepEqual(await b.answers(), before);
  for (const account of [b.slug('house'), 'no-such-account']) {
    const refused = await b.remove(account, '--preview');
    assert.equal(refused.blocked, true);
    await assert.rejects(b.remove(account, '--apply', '--approve', refused.plan_hash), /cannot be taken out/);
  }
  await b.importCsv('house-older', rows.slice(50, 60), 'home');
  await assert.rejects(b.remove('house-older', '--apply', '--approve', plan.plan_hash), /preview again/);
  assert.equal(b.f.first("SELECT COUNT(*) AS n FROM fin_transactions WHERE account_slug='house-older' AND superseded_by_id IS NULL").n, 60);
});

const claim = (f, table, uid) => f.raw(`INSERT INTO fin_reconciliation_claims
  (claim_uid,reconciliation_uid,label,amount_minor,as_of,claim_ref_table,claim_ref_uid,provenance,basis_state,recorded_at)
  VALUES ('owner-claim','owner-check','Compared with the bank',1003,'2026-03-31',?,?,'owner_stated','confirmed',?)`, table, uid, NOW);
const uses = {
  'a comparison with the bank': f => f.raw(`INSERT INTO fin_reconciliations (reconciliation_uid,account_slug,measure,computed_at,recorded_at)
    VALUES ('owner-check','house-older','period_receipts',?,?)`, NOW, NOW),
  'a closed period': f => f.raw(`INSERT INTO fin_period_closes (close_id,entity_slug,period_start,period_end,status,evidence_state,evidence_json,updated_at)
    VALUES ('owner-close','home','2026-01-01','2026-03-31','accepted','complete','{}',?)`, NOW),
  'a note about one of its payments': f => claim(f, 'fin_transactions', f.first("SELECT txn_uid AS uid FROM fin_transactions WHERE account_slug='house-older'").uid),
  'a note about its statement': f => claim(f, 'fin_statements', f.first("SELECT statement_uid AS uid FROM fin_statements WHERE account_slug='house-older'").uid),
  'a note about a balance': f => claim(f, 'fin_balance_snapshots', 'a-balance'),
};
for (const [name, use] of Object.entries(uses)) test(`a file stays when ${name} uses it`, async t => {
  const b = await createBook(t, ['house']);
  await b.importCsv('house-older', older(b.rows('house')), 'home');
  const plan = await b.remove('house-older', '--preview');
  assert.equal(plan.blocked, false);
  use(b.f);
  const refused = await b.remove('house-older', '--preview');
  assert.equal(refused.blocked, true);
  for (const { plan_hash } of [plan, refused]) await assert.rejects(b.remove('house-older', '--apply', '--approve', plan_hash), /preview again|cannot be taken out/);
  assert.deepEqual(b.files(), ['house-older']);
});
