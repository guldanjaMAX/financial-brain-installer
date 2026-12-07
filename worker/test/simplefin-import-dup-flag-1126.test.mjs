import assert from 'node:assert/strict';
import test from 'node:test';
import { markFeedDuplicates } from '../src/lib/clean-money-duplicates.js';
import { moneyQueryConfidence, moneyQueryEvidence } from '../src/lib/money-query-confidence.js';

const counted = 'possible_duplicate_feed_counted';

function fixture(importOverrides = {}, feedOverrides = {}) {
  const account = (start, slug, fields) => Array.from({ length: 6 }, (_, index) => ({
    id: start + index,
    tenant_id: 'owner',
    entity: 'household',
    currency: 'USD',
    account_slug: slug,
    account_identity: slug,
    identity_basis: 'separate_account',
    posted_on: `2026-10-0${index + 1}`,
    amount_minor: 100 + index,
    direction: index % 2 ? 'inflow' : 'outflow',
    ...fields,
  }));
  return [
    ...account(1, 'statement', { account: '1234', feed_kind: 'import', ...importOverrides }),
    ...account(7, 'feed', { account: null, feed_kind: 'simplefin', ...feedOverrides }),
  ];
}

function run(rows, excluded = []) {
  const before = structuredClone(rows);
  const decisions = rows.map(({ id }) => ({ id, classification: 'expense', money_kind: 'ordinary', estimated: 0 }));
  const initial = structuredClone(decisions);
  const total = (transactions, membership) => transactions.reduce((sum, row) => {
    const decision = membership.find(({ id }) => id === row.id);
    return decision?.money_kind === 'ordinary' ? sum + row.amount_minor : sum;
  }, 0);

  markFeedDuplicates(rows, decisions);

  assert.deepEqual(rows, before);
  assert.deepEqual(decisions.map(({ id }) => id), initial.map(({ id }) => id));
  assert.equal(total(rows, decisions), total(before, initial.filter(({ id }) => !excluded.includes(id))));
  return decisions;
}

function assertFlags(rows, matched) {
  const decisions = run(rows);
  assert.deepEqual(decisions, rows.map(({ id, amount_minor, feed_kind }) => ({
    id,
    classification: 'expense',
    money_kind: 'ordinary',
    estimated: Number(matched.includes(id)),
    ...(matched.includes(id) && {
      estimate_reason: counted,
      ...(feed_kind === 'import' && { duplicate_minor: amount_minor }),
    }),
  })));
}

test('all six exact pairs are flagged and remain counted', () => {
  const rows = fixture();
  assertFlags(rows, rows.map(({ id }) => id));
});

for (const size of [3, 2, 4]) {
  test(`an exact import/feed pair preserves all overlap exposure across ${size} accounts`, () => {
    const fixtureRows = fixture();
    const pair = [fixtureRows[0], fixtureRows[6]];
    const rows = [...pair, ...Array.from({ length: size - 2 }, (_, index) => ({
      ...pair[1],
      id: 20 + index,
      account_slug: `other-feed-${index}`,
      account_identity: `other-feed-${index}`,
      posted_on: `2026-10-0${index + 2}`,
    }))].map(row => ({
      ...row, payee: 'Fixture merchant', amount_minor: 10000, basis_state: 'confirmed',
    }));
    assertFlags(rows, pair.map(({ id }) => id));
    const decisions = run(rows);
    const snapshot = { rows, coverage: rows };
    const evidence = moneyQueryEvidence({ snapshot, decisions });
    assert.equal(evidence.accounts.reduce((sum, account) => sum + account.possible_duplicate_minor, 0),
      (size - 1) * 10000);
    assert.ok(evidence.accounts.every(account => account.possible_duplicate_minor <= 10000));
    assert.equal(evidence.accounts[0].possible_duplicate_minor, 10000);
    const unmarked = decisions.map(({ duplicate_minor, ...decision }) => decision);
    assert.equal(moneyQueryConfidence({ snapshot, decisions }).percent,
      moneyQueryConfidence({ snapshot, decisions: unmarked }).percent);

    const scoped = moneyQueryEvidence({ snapshot, decisions, accountSlugs: rows.slice(1).map(row => row.account_slug) });
    assert.equal(scoped.accounts.reduce((sum, account) => sum + account.possible_duplicate_minor, 0),
      (size - 1) * 10000);
  });
}

test('only exact day, amount and direction matches are flagged', () => {
  const rows = fixture();
  rows[6].amount_minor += 1000;
  rows[7].direction = 'outflow';
  rows[8].posted_on = '2026-10-09';
  assertFlags(rows, [4, 5, 6, 10, 11, 12]);
});

test('two SimpleFIN accounts do not qualify', () => {
  assertFlags(fixture({ account: null, feed_kind: 'simplefin' }), []);
});

test('the masked mirror still excludes the same import decisions', () => {
  const identity = { institution: 'Fixture bank', account_external_ref: 'fixture-account',
    account_source_feed: 'bank-feed:fixture', account_kind: 'checking' };
  const rows = fixture(identity, { account: '1234', ...identity });
  assert.deepEqual(run(rows, [1, 2, 3, 4, 5, 6]), rows.map(({ id, amount_minor, feed_kind }) => ({
    id,
    estimated: 1,
    ...(feed_kind === 'import' ? {
      classification: 'unknown', money_kind: 'likely_duplicate', duplicate_minor: amount_minor,
      estimate_reason: 'likely_duplicate_feed_left_out', uncertain_kind: null,
    } : { classification: 'expense', money_kind: 'ordinary', estimate_reason: counted }),
  })));
});

for (const [field, value] of Object.entries({
  entity: 'business', currency: 'CAD', tenant_id: 'tester', identity_basis: 'owner_link', account: '5678',
})) {
  test(`a different ${field} does not qualify`, () => {
    assertFlags(fixture({}, { [field]: value }), []);
  });
}
