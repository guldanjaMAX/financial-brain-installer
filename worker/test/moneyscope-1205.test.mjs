import test from 'node:test';
import assert from 'node:assert/strict';
import { book, SQL_SCOPE } from './helpers/moneyscope-fixture.mjs';

test('asked accounts alone supply evidence and coverage, including empty scoped accounts', async t => {
  const f = book(t);
  for (const where of [SQL_SCOPE, "entity='business'", "account IN ('1101','1102')"]) {
    const result = await f.ask('SUM(income_minor) income, SUM(expense_minor) spending', where);
    assert.deepEqual(result.evidence.accounts.map(a => a.account_slug).sort(), ['card', 'operating']);
    const privateText = JSON.stringify(result.confidence);
    for (const mask of ['2201', '2202', '2203', '2204']) assert.ok(!privateText.includes(mask), 'unrelated coverage cannot affect this score');
  }
  f.run("DELETE FROM fin_transactions WHERE account_slug='card'");
  assert.deepEqual((await f.ask('COUNT(*) n')).evidence.accounts.map(a => a.account_slug).sort(), ['card', 'operating']);
});

test('excluded movements retain scoped supporting rows and explain their treatment', async t => {
  const f = book(t);
  const result = await f.ask('SUM(income_minor) income');
  assert.equal(result.evidence.excluded_movements.row_count, 5);
  assert.equal(result.evidence.excluded_movements.truncated, false);
  for (const row of result.evidence.excluded_movements.rows) {
    assert.ok(['operating','card'].includes(row.account_slug));
    assert.ok(row.why && row.posted_on && row.txn_uid, 'each excluded row explains its treatment');
  }
  assert.match(result.evidence.excluded_movements.rows.find(r=>r.txn_uid==='entity-loan-in').why, /loan/i);
});

test('unrelated pending and unreadable history cannot lower the asked accounts score', async t => {
  const f = book(t);
  const before = await f.ask('SUM(income_minor) income');
  f.row('unrelated-hold', 'other-card', 80000, { pending: 1 });
  f.run("UPDATE fin_transactions SET amount_minor=NULL,direction=NULL,basis_state='unparsed',unparsed_reason='Synthetic unreadable amount' WHERE txn_uid='unrelated'");
  f.run("UPDATE fin_accounts SET feed_mode='live' WHERE account_slug='other-card'");
  const after = await f.ask('SUM(income_minor) income');
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.confidence, before.confidence);
  assert.deepEqual(after.evidence, before.evidence);
});

test('scope body intersects SQL and keeps outside counterparts available for classification', async t => {
  const f = book(t);
  const result = await f.ask('SUM(income_minor) income,SUM(expense_minor) spending', "entity='business'", { account_slugs: ['operating'] });
  assert.deepEqual(result.evidence.accounts.map(a=>a.account_slug), ['operating']);
  assert.equal(result.rows[0].income, 112000);
  assert.equal(result.rows[0].spending, 37000);
});

test('explicit asked accounts are independent of unrelated unmapped feed discoveries', async t => {
  const f = book(t);
  const args = { account_slugs: ['operating', 'card'] };
  const before = await f.ask('SUM(income_minor) income', "currency='USD'", args);
  f.run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at)
    VALUES ('unrelated-feed',?,?,'production','connected','2026-12-04T12:00:00Z')`,
    Buffer.from('synthetic storage bytes').toString('base64'), Buffer.from('synthetic iv').toString('base64'));
  f.run(`INSERT INTO plaid_account_entity_assignments(item_ref,provider_account_id,account_ref,discovered_at,last_seen_at,updated_at)
    VALUES ('unrelated-feed','synthetic-unmapped','acct_00000000000000000000000000000000','2026-12-04T12:00:00Z','2026-12-04T12:00:00Z','2026-12-04T12:00:00Z')`);
  const after = await f.ask('SUM(income_minor) income', "currency='USD'", args);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.confidence, before.confidence);
  assert.deepEqual(after.evidence, before.evidence);
  const wholeBook = await f.ask('SUM(income_minor) income', "currency='USD'");
  assert.match(wholeBook.confidence.reasons.join(' '), /1 discovered feed accounts/,
    'the positive whole-book control proves the discovery was read and remains a gap');
});

test('OR cannot masquerade as a closed account scope', async t => {
  const f = book(t);
  const result = await f.ask('COUNT(*) n', "account_slug='operating' OR account_slug='other-card'");
  assert.equal(result.evidence.accounts.length, 6, 'unproved population stays unscoped');
  assert.ok(result.confidence.percent < 90);
});
