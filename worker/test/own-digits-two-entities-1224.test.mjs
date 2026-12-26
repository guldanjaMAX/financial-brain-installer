// Tied older bank files of two owned entities. What one entity pays another must not be gone from both without a warning.
// Every name and number is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';

/** A cafe (business) with checking 7001 and savings 7002, and a second owned entity with checking 7003. */
function book(t, secondKind) {
  const f = fixture(t);
  f.run("INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('second','second',?,'owner_stated','confirmed','2026-10-01T00:00:00Z')", secondKind);
  f.account('chk'); f.account('sav', { kind: 'savings' }); f.account('other', { entity: 'second' });
  f.run("UPDATE fin_accounts SET mask=NULL,provenance='feed',source_feed='synthetic'");
  for (const [slug, label] of [['chk', 'Cafe Checking (7001)'], ['sav', 'Cafe Savings (7002)'], ['other', 'Second Checking (7003)']])
    f.run('UPDATE fin_accounts SET label=? WHERE account_slug=?', label, slug);
  return f;
}
/** The older bank file of a live account, tied to it by the owner. */
function older(f, slug, liveSlug) {
  const of = f.db.prepare('SELECT account_kind AS kind,entity_slug AS entity FROM fin_accounts WHERE account_slug=?').get(liveSlug);
  f.account(slug, { mode: 'manual', mask: null, kind: of.kind, entity: of.entity });
  f.run("UPDATE fin_accounts SET label=NULL,institution=NULL,provenance='extracted',source_doc_uid='made-up' WHERE account_slug=?", slug);
  f.link(slug, liveSlug);
  return (uid, cents, memo) => { f.row(uid, slug, Math.abs(cents), { day: '2026-01-02', memo, direction: cents < 0 ? 'outflow' : 'inflow' });
    f.run("UPDATE fin_transactions SET provenance='extracted',source_doc_uid='made-up' WHERE txn_uid=?", uid); };
}
const rows = f => f.query('SELECT entity,income_minor AS income,expense_minor AS spent,cross_side_minor AS crossing,estimated,possible_transfer AS possible FROM txn ORDER BY direction DESC');

test('rent that one owned business pays another in tied older files stays counted for both, with the warning', async t => {
  const f = book(t, 'business'), cafe = older(f, 'file-7001', 'chk'), second = older(f, 'file-7003', 'other');
  cafe('rent', -150000, 'ONLINE TRANSFER TO CHK ...7003 RENT'); second('got', 150000, 'ONLINE TRANSFER FROM CHK ...7001 RENT');
  assert.deepEqual((await rows(f)).map(r => ({ ...r })), [
    { entity: 'business', income: 0, spent: 150000, crossing: 0, estimated: 1, possible: 1 },
    { entity: 'second', income: 150000, spent: 0, crossing: 0, estimated: 1, possible: 1 }]);
});

test('a move between the business and the personal side in tied older files still shows as money crossing sides', async t => {
  const f = book(t, 'household'), cafe = older(f, 'file-7001', 'chk'), home = older(f, 'file-7003', 'other');
  cafe('draw', -150000, 'ONLINE TRANSFER TO CHK ...7003 REF 4'); home('got', 150000, 'ONLINE TRANSFER FROM CHK ...7001 REF 4');
  assert.deepEqual((await rows(f)).map(r => [r.income, r.spent, r.crossing]), [[0, 0, 150000], [0, 0, 150000]]);
});

test('a move between two accounts of one business in tied older files is still no income and no spending', async t => {
  const f = book(t, 'business'), chk = older(f, 'file-7001', 'chk'), sav = older(f, 'file-7002', 'sav');
  chk('out', -150000, 'ONLINE TRANSFER TO SAV ...7002 REF 1'); sav('in', 150000, 'ONLINE TRANSFER FROM CHK ...7001 REF 1');
  assert.deepEqual((await rows(f)).map(r => [r.income, r.spent, r.crossing, r.estimated, r.possible]), [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]]);
});
