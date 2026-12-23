import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import { queryMoney } from '../src/lib/money-query.js';
import { withLedgerAnswer } from '../src/lib/ledger-answer.js';
import { finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { answerText } from '../src/lib/answer-render.js';
import { recordBankBalanceCheck, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';

const STAMP = '2026-12-05T18:00:00Z';
const NOW = Date.parse(STAMP);
const FROM = '2026-10-01', TO = '2026-11-30';
const SQL = `SELECT SUM(income_minor) AS income_minor FROM txn WHERE posted_on BETWEEN '${FROM}' AND '${TO}' AND currency='USD'`;

function book(t) {
  const f = overviewFixture(t);
  f.env.DB.batch = async statements => {
    f.db.exec('BEGIN');
    try {
      const results = [];
      for (const s of statements) results.push(await s.all());
      f.db.exec('COMMIT');
      return results;
    } catch (error) { f.db.exec('ROLLBACK'); throw error; }
  };
  for (const [suffix, mask, amount] of [['a', '1111', 10000], ['b', '2222', 20000]]) {
    f.account('archive-' + suffix); f.account('feed-' + suffix, 'live');
    f.run('UPDATE fin_accounts SET mask=? WHERE account_slug IN (?,?)', mask, 'archive-' + suffix, 'feed-' + suffix);
    f.connection('feed-' + suffix);
    f.coverage('archive-' + suffix, '2026-01-01', '2026-08-31');
    f.coverage('feed-' + suffix, '2026-01-01', '2026-12-04');
    f.row('old-' + suffix, 'archive-' + suffix, '2026-08-31', amount, 'inflow', { description: 'client revenue' });
    f.row('current-' + suffix, 'feed-' + suffix, '2026-10-10', amount, 'inflow', { description: 'client revenue' });
    const get = slug => f.db.prepare('SELECT * FROM fin_accounts WHERE account_slug=?').get(slug);
    f.run(`INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
      VALUES ('primary',?,?,?,?,?)`, 'archive-' + suffix, 'feed-' + suffix,
      JSON.stringify([accountLinkIdentity(get('archive-' + suffix)), accountLinkIdentity(get('feed-' + suffix))]), 'a'.repeat(64), STAMP);
  }
  f.account('new-account', 'live'); f.connection('new-account');
  f.run("UPDATE fin_accounts SET mask='3333',opened_on='2026-12-05' WHERE account_slug='new-account'");
  f.coverage('new-account', '2026-12-05', '2026-12-05');
  f.row('new-posting', 'new-account', '2026-12-05', 40000, 'inflow', { description: 'client revenue' });
  f.run("UPDATE fin_transactions SET payee='Synthetic customer',description='Client payment'");
  f.run('UPDATE bank_feed_items SET last_synced_at=?', STAMP);
  const read = async (extra = {}, sql = SQL) => {
    const before = f.db.prepare('SELECT total_changes() AS n').get().n;
    const r = await queryMoney(f.env, { sql, period_from: FROM, period_to: TO, ...extra }, { now: () => NOW });
    assert.ok(f.calls.some(sql => sql.startsWith('EXPLAIN')), 'real query planning reached');
    assert.ok(f.calls.some(sql => sql.includes("'confidence_accounts'")), 'private coverage decision reached');
    assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n, before, 'coverage assessment is read-only');
    assert.equal(r.complete, true, 'the amount read completed');
    return r;
  };
  return { ...f, read };
}

async function verifyIndependentBankBalances(f) {
  const env = { ...f.env, DB: { prepare(sql) {
    return { bind(...binds) {
      return {
        ...f.env.DB.prepare(sql).bind(...binds),
        run: async () => f.db.prepare(sql).run(...binds),
      };
    } };
  } } };
  for (const now of ['2026-12-05T06:00:00Z', STAMP]) {
    for (const itemRef of ['feed-a', 'feed-b', 'new-account']) {
      await recordBankBalanceCheck(env, { itemRef, provider: 'plaid', now,
        balances: [{ providerAccountId: 'synthetic', asOf: now, positionMinor: 100_000, currency: 'USD' }] });
    }
  }
  const { checks } = await readBankBalanceChecks(f.env, {now: NOW});
  assert.deepEqual(checks.map(check => check.state), ['net_only', 'net_only', 'net_only']);
}

test('CONFOLD: owner-linked empty imports and a recorded later opening do not create period gaps', async t => {
  const f = book(t);
  await verifyIndependentBankBalances(f);
  const r = await f.read();
  assert.equal(r.rows[0].income_minor, 30000, 'only the live postings contribute');
  t.diagnostic(JSON.stringify({ probe: 'linked-imports', amount_minor: r.rows[0].income_minor, percent: r.confidence.percent }));
  assert.equal(r.confidence.evidence_percent, 95);
  assert.equal(r.confidence.percent, 95);
  assert.equal(r.confidence.may_only_lower, true);
  assert.doesNotMatch(r.confidence.reasons.join(' '), /not connected for the needed period|no rows or verified coverage/);
});

test('CONFOLD: a bounded input window retains the same amount and coverage decision', async t => {
  const f = book(t);
  await verifyIndependentBankBalances(f);
  const r = await f.read({ from: FROM, through: TO });
  assert.equal(r.rows[0].income_minor, 30000);
  t.diagnostic(JSON.stringify({ probe: 'bounded-input', amount_minor: r.rows[0].income_minor, percent: r.confidence.percent }));
  assert.equal(r.confidence.evidence_percent, 95);
  assert.equal(r.confidence.percent, 89, 'bounded history still cannot certify the full party history');
});

const guards = [
  ['unlinked matching masks', f => f.run('DELETE FROM fin_account_links'), {}, 30000],
  ['stale link identity', f => f.run("UPDATE fin_accounts SET institution='Changed synthetic bank' WHERE account_slug='archive-a'"), {}, 30000],
  ['live missing days', f => f.run("UPDATE fin_account_coverage SET covered_to='2026-11-20' WHERE account_slug='feed-a'"), {}, 30000],
  ['unverified live coverage', f => f.run("UPDATE fin_account_coverage SET basis_state='proposed' WHERE account_slug='feed-a'"), {}, 30000],
  ['impossible live dates', f => f.run("UPDATE fin_account_coverage SET covered_from='2026-02-30' WHERE account_slug='feed-a'"), {}, 30000],
  ['disconnected live twin', f => f.run("UPDATE bank_feed_items SET status='reauth_required' WHERE item_ref='feed-a'"), {}, 30000],
  ['missing live sync receipt', f => f.run("UPDATE bank_feed_items SET last_synced_at=NULL WHERE item_ref='feed-a'"), {}, 30000],
  ['unproved transfer', f => {
    f.row('possible-out', 'feed-a', '2026-10-20', 7500, 'outflow', { description: 'ACH transfer' });
    f.row('possible-in', 'feed-b', '2026-10-20', 7500, 'inflow', { description: 'ACH transfer' });
  }, {}, null],
  ['unmatched imported posting', f => f.row('extra-import', 'archive-a', '2026-10-12', 2500, 'inflow', { description: 'client revenue' }), {}, 32500],
  ['true repeated live posting', f => f.row('extra-live', 'feed-a', '2026-10-10', 10000, 'inflow', { description: 'client revenue' }), {}, 40000],
  ['unreadable imported amount', f => {
    f.row('unreadable-import', 'archive-a', '2026-10-12', 2500);
    f.run("UPDATE fin_transactions SET amount_minor=NULL,direction=NULL,basis_state='unparsed',unparsed_reason='Unreadable synthetic statement' WHERE txn_uid='unreadable-import'");
  }, {}, 30000],
  ['pending imported posting', f => f.row('pending-import', 'archive-a', '2026-11-28', 2500, 'inflow', { pending: true }), {}, 30000],
  ['late history without opening evidence', f => f.run("UPDATE fin_accounts SET opened_on=NULL WHERE account_slug='new-account'"), {}, 30000],
  ['posting before recorded opening', f => f.row('before-opening', 'new-account', '2026-10-12', 2500, 'inflow', { description: 'client revenue' }), {}, 32500],
  ['live twin outside selected account scope', () => {}, { account_slugs: ['archive-a'] }, null],
  ['live twin outside literal SQL scope', () => {}, {}, null, SQL + " AND account_slug='archive-a'"],
];

for (const [label, mutate, extra, expected, sql] of guards) test(`CONFOLD wrong-high: ${label}`, async t => {
  const f = book(t); mutate(f);
  const r = await f.read(extra, sql);
  if (expected !== null) assert.equal(r.rows[0].income_minor, expected);
  t.diagnostic(JSON.stringify({ probe: label, amount_minor: r.rows[0].income_minor, percent: r.confidence.percent }));
  assert.ok(r.confidence.percent < 90, label);
  assert.ok(r.confidence.reasons.length && r.confidence.missing.length, 'uncertainty remains explicit');
});

test('CONFOLD: owner rendering keeps the amount, all five parts and internal confidence', async t => {
  const f = book(t);
  let models = 0, documents = 0;
  const response = await withLedgerAnswer({ env: f.env, question: 'How much money came in October 2026?', now: NOW,
    grantScope: { all: true }, scopePrincipalKind: 'owner',
    callLLM: async () => { models++; throw Error('offline model tripwire'); } }, async () => {
    documents++; return Response.json({ answer: null, results: [] });
  });
  assert.ok(f.calls.some(sql => sql.includes('FROM fin_accounts a')), 'owner account admission reached');
  const body = await response.json();
  assert.equal(models, 0); assert.equal(documents, 0);
  const result = finalizeOwnerLedgerAnswer(body), text = answerText(result);
  // The compatibility reader retains its existing partial-scope paragraph.
  // This change must preserve its supported figure and complete answer parts.
  assert.match(text, /Combined recorded inflow: \$300\.00/);
  for (const part of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /Confidence:|\b(?:High|Medium|Low)\b|\d+%/);
});
