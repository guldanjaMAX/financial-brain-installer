import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFixtureBankBalances } from './helpers/bank-balance-comparison-fixture.mjs';
import { fixture, NOW, STAMP, OCT } from './fixtures/money-history-safety.mjs';
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from '../src/lib/bank-feed-profiles.js';
import { maintainSimpleFinCoverage } from '../src/lib/simplefin-coverage-review.js';
import { readEffectiveAccounts, effectivePeriodCovered } from '../src/lib/ledger-reader.js';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { answerText } from '../src/lib/answer-render.js';
import { moneyConfidenceSnapshotSql, limitMoneyConfidence } from '../src/lib/money-confidence.js';
import { TEST_COMMANDS } from '../../scripts/run-test-chain.mjs';
import { maintainAccountLink } from '../src/lib/fin-account-links.js';
import { simpleFinCoverageSummaryStatement } from '../src/lib/simplefin-ledger.js';

const sql = "SELECT SUM(expense_minor) AS expense FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31' AND currency='USD'";

// This is persisted pre-upgrade state. No sync or maintenance prepares the read.
function stored(t) {
  const f = fixture(t);
  f.account(); f.row('saved-purchase', 'operating', 9750);
  f.coverage('operating');
  const ref = f.connection('operating', 'simplefin');
  f.run("UPDATE simplefin_account_assignments SET connection_id='fixture-connection',source_account_id=provider_account_id");
  const revision = SIMPLEFIN_POSTED_HISTORY_REVISION + 'fixture-current';
  f.run(`INSERT INTO simplefin_sync_windows
    (item_ref,window_start,window_end,state,errlist_json,fetched_at,promoted_at,revision,staging_revision)
    VALUES ('operating','2026-10-01','2026-10-31','promoted','[]',?,?,?,?)`, STAMP, STAMP, revision, revision);
  f.run(`INSERT INTO simplefin_account_windows
    (tenant_id,item_ref,account_ref,window_start,window_end,revision,complete,recorded_at)
    VALUES ('primary','operating',?,'2026-10-01','2026-10-31',?,1,?)`, ref, revision, STAMP);
  f.run(`UPDATE fin_account_coverage SET provenance='feed',source_feed='bank-feed:operating',
    basis_note='Saved daily bank balances reconcile with signed posted transactions for this bounded interval.'`);
  return { f, ref };
}

async function review(f, ref) {
  const scope = { accountRef: ref, from: OCT.period_from, to: OCT.period_to, now: STAMP };
  const plan = await maintainSimpleFinCoverage(f.env, scope);
  assert.equal(plan.blocked, false, 'real current review decision reached');
  assert.equal(plan.transaction_count, 1, 'review binds the nonempty transaction set');
  const applied = await maintainSimpleFinCoverage(f.env, { ...scope, dryRun: false,
    approve: plan.plan_hash, confirmSourceComparison: true });
  assert.equal(applied.complete, true);
  await compareFixtureBankBalances(f.db, f.env, NOW, [{ itemRef: 'operating' }]);
}

async function query(f) {
  const before = f.first('SELECT total_changes() AS n').n;
  const a = await f.ask(sql);
  assert.ok(f.calls.some(c => c.mode === 'all' && c.sql.startsWith('EXPLAIN')), 'actual SQL plan reached');
  assert.equal(a.rows[0].expense, 9750, 'same-scope observed arithmetic is unchanged');
  assert.equal(f.first('SELECT total_changes() AS n').n, before, 'read qualification never writes');
  return a;
}

async function owner(f, question = 'What were my expenses in October 2026?') {
  let models = 0, documents = 0;
  const result = await withLedgerAnswer({ env: f.env, question, now: NOW,
    grantScope: { all: true }, scopePrincipalKind: 'owner',
    callLLM: async () => { models++; throw Error('offline model tripwire'); } }, async () => {
    documents++; return Response.json({ answer: null, results: [] });
  });
  const body = await result.json();
  assert.ok(f.calls.some(c => c.sql.includes('FROM fin_accounts a')), 'actual owner account admission reached');
  assert.equal(models, 0); assert.equal(documents, 0);
  const final = finalizeOwnerLedgerAnswer(body), text = answerText(final);
  return { body, final, text };
}

test('stored balance-only complete certificate is unverified before any sync', async t => {
  const { f } = stored(t);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM simplefin_coverage_reviews').n, 0);
  const a = await query(f);
  assert.equal(a.evidence.accounts[0].coverage_verified, false);
  assert.ok(a.confidence.percent < 90);
  assert.ok(a.confidence.reasons.length && a.confidence.missing.length);
  assert.match(a.confidence_text, /without confirmed complete coverage/);
  const privateRead = await f.env.DB.prepare(moneyConfidenceSnapshotSql()).all();
  assert.equal(JSON.parse(privateRead.results.find(r => r.snapshot_kind === 'confidence_accounts').value).coverage_confirmed, 0);
  const overview = await f.overview();
  assert.equal(overview.accounts[0].coverage_confirmed, 0, 'private confidence reader uses the same qualification');
  const accounts = await readEffectiveAccounts(f.env);
  assert.equal(effectivePeriodCovered(accounts[0], OCT.period_from, OCT.period_to), false, 'compatibility reader also qualifies old state');
});

test('persisted omission witness keeps 570 observed minor units without certifying 40570 truth', async t => {
  const { f } = stored(t);
  f.run('UPDATE fin_transactions SET amount_minor=570');
  const a = await f.ask(sql);
  assert.ok(f.calls.some(c => c.sql.startsWith('EXPLAIN')), 'real stored query plan reached');
  assert.equal(a.rows[0].expense, 570);
  // Independent omitted receipt/payment pair changes gross spending, not net.
  const omitted = [40000, -40000];
  assert.equal(omitted.reduce((n, x) => n + x, 0), 0);
  assert.equal(a.rows[0].expense - omitted[1], 40570);
  assert.ok(a.confidence.percent < 90);
  assert.equal(a.evidence.accounts[0].coverage_verified, false);
  const { final, text } = await owner(f);
  assert.match(text, /^\$5\.70.*October/, 'the stored witness leads with its observed amount and period');
  assert.match(text, /missing amounts are unknown/);
  assert.match(text, /Coverage:.*ending 1111/);
  assert.match(text, /Missing or counted twice:.*unknown/);
  assert.match(text, /Estimates: Transaction categories may be estimates\. I have not checked for missing records/);
  assert.match(text, /How to check:.*statements/);
  assert.ok(final.confidence.percent < 90);
});

test('current exact independent source comparison can still earn High', async t => {
  const { f, ref } = stored(t);
  await review(f, ref);
  const a = await query(f);
  assert.equal(a.evidence.accounts[0].coverage_verified, true);
  assert.ok(a.confidence.percent >= 90, 'no blanket Low ceiling');
  assert.deepEqual((await query(f)).confidence, a.confidence, 'same evidence computes the same score');
  assert.equal(limitMoneyConfidence(a.confidence, 'Ambiguous question', 'Clarify the period', 100).percent, a.confidence.percent, 'an adjustment cannot raise the computed score');
  assert.equal(limitMoneyConfidence(a.confidence, 'Ambiguous question', 'Clarify the period', 60).percent, 60);
  assert.equal((await f.overview()).accounts[0].coverage_confirmed, 1);
  const accounts = await readEffectiveAccounts(f.env);
  assert.equal(effectivePeriodCovered(accounts[0], OCT.period_from, OCT.period_to), true);
  assert.match((await owner(f)).text, /\$97\.50/);
});

for (const [title, mutate] of [
  ['changed transaction set', f => f.row('new-purchase', 'operating', 0)],
  ['changed account identity', f => f.run("UPDATE fin_accounts SET institution='Changed synthetic bank'")],
  ['stale source revision', f => f.run("UPDATE simplefin_sync_windows SET staging_revision='unverified-revision'")],
  ['revoked approval', f => f.run('UPDATE simplefin_coverage_reviews SET revoked_at=?', STAMP)],
]) test(`stored approval cannot certify a ${title}`, async t => {
  const { f, ref } = stored(t);
  await review(f, ref);
  const green = await query(f);
  assert.ok(green.confidence.percent >= 90, 'the same fixture has a valid green peer');
  mutate(f);
  const a = await query(f);
  assert.equal(a.evidence.accounts[0].coverage_verified, false);
  assert.ok(a.confidence.percent < 90);
  assert.equal((await f.overview()).accounts[0].coverage_confirmed, 0);
  const accounts = await readEffectiveAccounts(f.env);
  assert.equal(effectivePeriodCovered(accounts[0], OCT.period_from, OCT.period_to), false);
  assert.match((await owner(f)).text, /\$97\.50/, 'downgrading old state must retain the supported figure');
});

test('unverified stored history retains the figure and all five rendered answer parts', async t => {
  const { f } = stored(t);
  const { body, final, text } = await owner(f);
  assert.equal(body.code, 'coverage_review_required', 'real coverage decision is retained');
  assert.match(text.split('\n')[0], /^\$97\.50.*October/, 'the number leads the rendered answer');
  assert.match(text, /Coverage:.*ending 1111/);
  assert.match(text, /2026-10-01 through 2026-10-31/);
  assert.match(text, /Missing or counted twice:.*unknown/i);
  assert.match(text, /Estimates: Transaction categories may be estimates\. I have not checked for missing records/i);
  assert.match(text, /How to check:.*statements/i);
  assert.ok(final.confidence.percent < 90);
  assert.ok(final.confidence.reasons.length && final.confidence.missing.length);
  assert.equal(body.ledger.complete, false);
  assert.doesNotMatch(text, /\$0 (?:excluded|missing)|no excluded/i);
});

test('lifecycle follow-up finds excluded dollars without changing headline arithmetic', async t => {
  const f = fixture(t); f.account(); f.coverage('operating');
  f.row('posted', 'operating', 12500); f.row('removed', 'operating', 14000); f.row('old-copy', 'operating', 14000);
  const id = f.first("SELECT id FROM fin_transactions WHERE txn_uid='posted'").id;
  f.run("UPDATE fin_transactions SET removed_at=?,removal_reason='removed' WHERE txn_uid='removed'", STAMP);
  f.run("UPDATE fin_transactions SET superseded_by_id=? WHERE txn_uid='old-copy'", id);
  const a = await f.ask(sql);
  assert.equal(a.rows[0].expense, 12500);
  assert.ok(f.calls.some(c => c.sql.includes('superseded_by_id IS NOT NULL')), 'actual lifecycle collection reached');
  assert.equal(a.evidence.accounts[0].excluded.reduce((n, x) => n + x.outflow_minor, 0), 28000);
  const { text } = await owner(f);
  assert.match(text, /\$125\.00/);
  assert.match(text, /I have not checked for missing records or how changes to earlier transactions affect these figures\./i, 'compatibility renderer cannot infer zero exclusions');
});

test('observed continuation keeps the selected account denominator', async t => {
  const { f } = stored(t);
  f.account('reserve', { mask: '2222', kind: 'savings' });
  f.coverage('reserve'); f.row('other-scope', 'reserve', 50000);
  const { body, text } = await owner(f, 'How much did I spend in account 1111 in October 2026?');
  assert.match(text, /\$97\.50/);
  assert.equal(body.ledger.accounts.length, 1);
  assert.equal(body.ledger.accounts[0].account_mask, '1111');
  assert.doesNotMatch(text, /\$597\.50|\$500\.00/);
});

for (const question of [
  'How much money went out in October 2026?',
  'How much did I spend at Supply vendor in October 2026?',
]) test(`stored incomplete source preserves the requested measure: ${question}`, async t => {
  const { f } = stored(t);
  const { body, text } = await owner(f, question);
  assert.match(text, /\$97\.50/);
  assert.equal(body.ledger.complete, false);
  assert.match(text, /unknown.*|unverified/i);
});

test('stored incomplete receipts preserve gross inflow without calling it income', async t => {
  const { f } = stored(t);
  f.run("UPDATE fin_transactions SET direction='inflow'");
  const a = await f.ask("SELECT SUM(amount_minor) AS receipts FROM txn WHERE direction='inflow' AND posted_on BETWEEN '2026-10-01' AND '2026-10-31'");
  assert.equal(a.rows[0].receipts, 9750);
  assert.ok(a.confidence.percent < 90);
  const { body, text } = await owner(f, 'How much money came in October 2026?');
  assert.match(text, /\$97\.50/);
  assert.match(text, /^\$97\.50.*October/, 'gross receipts lead with the same supported amount');
  assert.match(text, /gross|not established income/);
  assert.equal(body.ledger.complete, false);
  assert.equal(body.ledger.combined_inflow_minor, 9750);
});

test('mandatory history safety suite appears exactly once in the active graph', () => {
  assert.equal(TEST_COMMANDS.filter(command => command.split(' ').includes('worker/test/money-history-safety.test.mjs')).length, 1);
});

test('gross-history downgrade preserves approved source precedence and its saved figure', async t => {
  const { f, ref } = stored(t);
  await review(f, ref);
  f.account('manual-copy'); f.coverage('manual-copy');
  f.row('manual-copy-purchase', 'manual-copy', 9750);
  const scope = { manualSlug: 'manual-copy', liveSlug: 'operating', now: STAMP };
  const plan = await maintainAccountLink(f.env, scope);
  assert.equal(plan.blocked, false, 'real exact link decision reached');
  const linked = await maintainAccountLink(f.env, { ...scope, dryRun: false, approve: plan.plan_hash });
  assert.equal(linked.complete, true);
  assert.match((await owner(f)).text, /\$97\.50/, 'current independent comparison is the green peer');
  assert.equal(f.run('UPDATE simplefin_coverage_reviews SET revoked_at=?', STAMP).changes, 1);
  const a = await query(f);
  assert.ok(a.confidence.percent < 90);
  const { body, text } = await owner(f);
  assert.equal(body.code, 'coverage_review_required');
  assert.match(text, /\$97\.50/);
  assert.doesNotMatch(text, /\$195\.00/);
  assert.equal(body.ledger.complete, false);
  // The next summary must retain diagnostic bounds for the same approved
  // source precedence without relabelling those bounds as complete history.
  f.run('UPDATE fin_transactions SET raw_amount_minor=-amount_minor');
  for (const [day, position] of [['2026-10-01',100000],['2026-10-15',90250],['2026-10-31',90250]]) {
    f.run(`INSERT INTO fin_balance_snapshots (account_slug,as_of_date,current_minor,provider_position_minor,
      currency,source_feed,provenance,basis_state,recorded_at)
      VALUES ('operating',?,?,?,'USD','bank-feed:operating','feed','confirmed',?)`, day, position, position, STAMP);
  }
  await simpleFinCoverageSummaryStatement(f.env, { tenantId: 'primary', itemRef: 'operating', stamp: STAMP,
    account: { account_ref: ref, account_slug: 'operating' } }).run();
  assert.equal(f.first('SELECT coverage_status FROM fin_account_coverage WHERE account_slug=?','operating').coverage_status, 'partial');
  const refreshed = await owner(f);
  assert.match(refreshed.text, /\$97\.50/);
  assert.doesNotMatch(refreshed.text, /\$195\.00/);
  assert.equal(refreshed.body.ledger.complete, false);
});
