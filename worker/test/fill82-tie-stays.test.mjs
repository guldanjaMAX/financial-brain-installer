// A tie the owner approved holds when only the guessed kind or the typed bank name changes. Made-up rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney } from '../src/lib/money-query.js';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';
import { decideFeedReplacement } from '../src/lib/feed-replaces-import.js';
import { readEffectiveAccounts, readEffectiveTransactions } from '../src/lib/ledger-reader.js';
import { fixture } from './helpers/clean-money-fixture.mjs';

const set = (f, slug, values) => f.run(`UPDATE fin_accounts SET ${Object.keys(values).map(k => `${k}=?`).join(',')} WHERE account_slug=? AND superseded_by_id IS NULL`, ...Object.values(values), slug);
const CARD = { account_kind: 'card', balance_role: 'liability' }, OTHER = { account_kind: 'other', balance_role: 'neither' }, CHECKING = { account_kind: 'checking', balance_role: 'asset' };
function setup(t) {
  const f = fixture(t);
  f.account('file', { mode: 'manual', mask: null }); f.account('live', { mask: null });
  set(f, 'file', CARD); set(f, 'live', CARD);
  [['file', '2026-08-20'], ['file', '2026-08-27'], ['live', '2026-08-20'], ['live', '2026-08-27'], ['live', '2026-09-03']].forEach(([slug, day], i) => {
    f.row(`p${i}`, slug, 1000 + Number(day.slice(8)), { day, direction: 'outflow', memo: slug === 'live' ? 'Orbit' : 'ORBIT GROCERY 0042' });
    if (slug === 'live') f.run("UPDATE fin_transactions SET provenance='feed',source_feed='made-up' WHERE txn_uid=?", `p${i}`);
  });
  for (const slug of ['file', 'live']) f.coverage(slug, '2026-01-01', '2026-12-31');
  return f;
}
const tie = async (f, more = {}) => { const args = { manualSlug: 'file', liveSlug: 'live', ...more }, plan = await maintainAccountLink(f.env, args);
  return plan.blocked ? 'refused' : (await maintainAccountLink(f.env, { ...args, dryRun: false, approve: plan.plan_hash })).complete ? 'tied' : 'open'; };
async function payments(f) {
  const { rows } = await queryMoney(f.env, { from: '2026-08-01', through: '2026-09-30', sql: 'SELECT count(*) AS n FROM txn' }, { now: () => Date.parse('2026-12-29T12:00:00Z') });
  const read = await readEffectiveTransactions(f.env, await readEffectiveAccounts(f.env), { from: '2026-08-01', to: '2026-09-30' });
  assert.equal(read.length, rows[0].n, 'both readers agree');
  return rows[0].n;
}

for (const [name, slug, values] of [
  ['the live card is overpaid and stops looking like a card', 'live', OTHER],
  ['the file is loaded again as another kind', 'file', OTHER],
  ['the file is loaded again with another bank name', 'file', { institution: 'Made-up Bank, N.A.' }],
]) test(`the tie holds when ${name}`, async t => {
  const f = setup(t); assert.equal(await tie(f), 'tied'); await decideFeedReplacement(f.env, { selector: 'live', undo: false });
  assert.equal(await payments(f), 3);
  set(f, slug, values);
  assert.equal(await payments(f), 3, 'no payment comes back twice');
  assert.equal(await tie(f), 'tied', 'the tie command agrees');
});

test('a live account the bank link cannot name yet can be tied; a clear mismatch cannot', async t => {
  const f = setup(t); set(f, 'live', CHECKING); assert.equal(await tie(f), 'refused');
  set(f, 'live', OTHER); assert.equal(await tie(f), 'tied');
});

test('the tie still ends when the live link becomes another account', async t => {
  for (const values of [{ external_ref: 'another-account' }, { institution: 'Another Bank' }, { mask: '9999' }]) {
    const f = setup(t); assert.equal(await tie(f), 'tied'); await decideFeedReplacement(f.env, { selector: 'live', undo: false });
    set(f, 'live', values); assert.equal(await tie(f), 'refused');
    const { rows } = await queryMoney(f.env, { from: '2026-08-01', through: '2026-09-30', sql: 'SELECT count(*) AS n FROM txn' }, { now: () => Date.parse('2026-12-29T12:00:00Z') });
    assert.equal(rows[0].n, 5, 'an old approval is not used for another account');
  }
});
