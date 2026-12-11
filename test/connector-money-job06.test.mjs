import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFixtureBankBalances } from '../worker/test/helpers/bank-balance-comparison-fixture.mjs';
import { overviewFixture } from '../worker/test/helpers/money-overview-fixture.mjs';
import { queryMoney } from '../worker/src/lib/money-query.js';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { validateConnectorConfidence } from '../worker/src/lib/connector-answer.js';

const now = Date.parse('2026-11-29T18:00:00Z');
const from = '2026-11-01', through = '2026-11-29';
const sql = `SELECT SUM(income_minor) AS total FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}'`;
const localMcp = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
async function fixture(t) {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = overviewFixture(t);
  f.account('deposit', 'live'); f.connection('deposit'); f.coverage('deposit', from, through);
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2026-11-29T18:00:00Z');
  f.row('income', 'deposit', '2026-11-10', 240000, 'inflow', { description: 'Payroll income' });
  f.run("UPDATE fin_transactions SET payee='Outside employer',category='INCOME',category_basis_state='confirmed' WHERE txn_uid='income'");
  // High needs the real retained bank comparison, not coverage alone.
  await compareFixtureBankBalances(f.db, f.env, now, [{ itemRef: 'deposit' }]);
  return f;
}
async function remote(env, args) {
  const url = new URL('https://fixture.invalid/mcp');
  const out = await (await handleMcp(env, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args },
  }) }), url, { grant: { profile: 'librarian' } })).json();
  assert.notEqual(out.result.isError, true);
  return JSON.parse(out.result.content[0].text);
}
async function local(body, args) {
  let calls = 0, wire;
  const { result } = localMcp({ PROFILE: 'owner-assistant',
    callMoneyQuery: async request => { calls++; assert.equal(request.sql, args.sql); return body; },
    process: { stdout: { write: line => { wire = line; } } },
  }, '({handle})');
  await result.handle({ id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args } });
  assert.equal(calls, 1, 'the local money adapter reached its existing money engine');
  return JSON.parse(JSON.parse(wire).result.content[0].text);
}
for (const name of ['complete', 'missing-account', 'stale', 'pending', 'duplicate', 'transfer-card-payment', 'no-data', 'mixed-currency']) {
  test(`JOB06 independent money truth and certificates survive both adapters: ${name}`, async t => {
    const f = await fixture(t);
    const control = await queryMoney(f.env, { sql }, { now: () => now });
    assert.equal(control.rows[0].total, 240000, 'independent earned-income truth');
    t.diagnostic(JSON.stringify({ control: control.confidence.percent, reasons: control.confidence.reasons }));
    assert.ok(control.confidence.percent >= 90, 'clean complete evidence can earn supported High');
    let expected = 240000;
    if (name === 'missing-account') { f.account('card', 'none', 'card'); f.run("UPDATE fin_accounts SET mask='9876' WHERE account_slug='card'"); }
    if (name === 'stale') f.run('UPDATE bank_feed_items SET last_synced_at=?', '2026-11-01T18:00:00Z');
    if (name === 'pending') f.row('pending', 'deposit', '2026-11-20', 12000, 'inflow', { pending: true, description: 'Payroll income' });
    if (name === 'duplicate') {
      f.row('suspected-copy', 'deposit', '2026-11-10', 240000, 'inflow', { description: 'Payroll income' });
      f.run("UPDATE fin_transactions SET payee='Outside employer',category='INCOME',category_basis_state='confirmed' WHERE txn_uid='suspected-copy'");
      expected = 480000;
    }
    if (name === 'transfer-card-payment') {
      f.row('unproved-payment', 'deposit', '2026-11-11', 12000, 'outflow', { description: 'CARD PAYMENT' });
    }
    if (name === 'no-data') { f.run('DELETE FROM fin_transactions'); f.run('DELETE FROM fin_account_coverage'); expected = null; }
    if (name === 'mixed-currency') {
      f.account('foreign', 'live', 'checking', 'CAD'); f.run("UPDATE fin_accounts SET mask='4321' WHERE account_slug='foreign'"); f.connection('foreign'); f.coverage('foreign', from, through);
      f.run('UPDATE bank_feed_items SET last_synced_at=?', '2026-11-29T18:00:00Z');
      f.row('foreign-income', 'foreign', '2026-11-12', 10000, 'inflow', { currency: 'CAD', description: 'Payroll income' });
      expected = 250000;
    }
    const args = { sql };
    const readStart = f.calls.length;
    const engine = await queryMoney(f.env, args, { now: () => now });
    assert.ok(f.calls.slice(readStart).some(statement => statement.includes('confidence_accounts')), 'real private coverage decision was reached');
    assert.equal(engine.rows[0].total, expected, 'exact SQL result, never connector arithmetic');
    if (name === 'missing-account') assert.match(JSON.stringify(engine), /9876/);
    if (name === 'stale') assert.match(JSON.stringify(engine.confidence), /2026-11-01/);
    if (name === 'pending' || name === 'transfer-card-payment') assert.match(JSON.stringify(engine.confidence), /12000|120\.00/);
    if (name === 'duplicate') {
      assert.match(JSON.stringify(engine.confidence), /240000|2,?400\.00/);
      assert.ok(engine.confidence.gaps.some(gap => /duplicate/.test(gap.code)), 'the duplicate-evidence decision was reached with otherwise resolved payer evidence');
    }
    const remoteBody = await remote(f.env, args), localBody = await local(engine, args);
    for (const out of [remoteBody, localBody]) {
      assert.deepEqual(out.rows, JSON.parse(JSON.stringify(engine.rows)));
      assert.deepEqual(out.certificate, engine.certificate);
      assert.deepEqual(out.evidence.period, engine.evidence.period);
      assert.equal(out.evidence.accounts.length, engine.evidence.accounts.length);
      for (const [i, account] of engine.evidence.accounts.entries()) {
        const compact = out.evidence.accounts[i];
        for (const field of ['account_slug', 'last4', 'stated_from', 'stated_through', 'unverified_dates'])
          assert.deepEqual(compact[field], account[field]);
        if (account.pending.rows > 0) assert.deepEqual(compact.pending, account.pending);
        if (account.possible_duplicate_minor > 0) assert.equal(compact.possible_duplicate_minor, account.possible_duplicate_minor);
      }
      assert.equal(out.confidence.percent, engine.confidence.percent);
      if (out.confidence.percent < 100) assert.ok(out.confidence.reasons.length && out.confidence.missing.length);
      if (name !== 'complete') assert.ok(out.confidence.percent < 90);
    }
    if (name === 'complete') {
      assert.ok(remoteBody.certificate, 'ordinary headline retains its replay reference');
      const supporting = await queryMoney(f.env, {
        sql: `SELECT id, income_minor FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}' LIMIT 1`,
        supports: remoteBody.certificate,
      }, { now: () => now });
      assert.equal(supporting.support.consistent_with_certificate, true);
    }
    if (name === 'mixed-currency') {
      const separateArgs = { sql: `SELECT currency,SUM(income_minor) AS total FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}' GROUP BY currency` };
      const separate = await queryMoney(f.env, separateArgs, { now: () => now });
      assert.deepEqual(Object.fromEntries(separate.rows.map(row => [row.currency, row.total])), { CAD: 10000, USD: 240000 });
      assert.deepEqual((await remote(f.env, separateArgs)).rows, JSON.parse(JSON.stringify(separate.rows)));
      assert.deepEqual((await local(separate, separateArgs)).rows, JSON.parse(JSON.stringify(separate.rows)));
    }
    assert.deepEqual(await queryMoney(f.env, args, { now: () => now }), engine, 'the same anchored data produces the same assessment');
    t.diagnostic(`${name}: engine=${engine.confidence.percent}; certificate=${Boolean(engine.certificate)}`);
  });
}

test('JOB06 a host increase fails validation while a lower assessment retains the answer evidence', () => {
  const engine = { percent: 89, band: 'Medium', basis: ['Only part of the record was read.'], missing: ['The remaining pages.'] };
  const before = structuredClone(engine);
  for (const proposed of [90, 100, -1, 89.5, NaN, '100']) {
    const result = validateConnectorConfidence(engine, proposed);
    assert.equal(result.valid, false, 'the ceiling validator was reached and rejected an increase or malformed score');
    assert.deepEqual(result.confidence, before);
  }
  const control = validateConnectorConfidence(engine, 70);
  assert.equal(control.valid, true); assert.equal(control.confidence.percent, 70);
  assert.deepEqual(control.confidence.missing, engine.missing);
  assert.deepEqual(engine, before);
});

test('JOB06 real money deadline and input budget decisions remain qualified and never manufacture zero', async t => {
  const f = await fixture(t);
  const control = await queryMoney(f.env, { sql }, { now: () => now });
  assert.equal(control.rows[0].total, 240000); assert.ok(control.confidence.percent >= 90);
  let reads = 0;
  await assert.rejects(queryMoney(f.env, { sql }, { now: () => now, timeoutMs: 20,
    execute: async () => { reads++; return new Promise(() => {}); } }), error => error.code === 'MONEY_QUERY_TIMEOUT');
  assert.ok(reads > 0, 'the actual query deadline waited on its injected dependency');
  f.row('unread', 'deposit', '2026-11-11', 9000, 'inflow', { description: 'Payroll income' });
  const prepare = f.env.DB.prepare;
  let budgetReads = 0;
  f.env.DB.prepare = statement => { budgetReads++; return prepare(statement); };
  const bounded = await queryMoney(f.env, { sql }, { now: () => now, maxScanRows: 1, maxSnapshotRows: 1, cooldown: { get: async () => 0, set: async () => {} } });
  assert.ok(budgetReads > 0, 'the real input budget read reached the database');
  assert.ok(bounded.confidence.percent < 90);
  assert.ok(bounded.confidence.reasons.length && bounded.confidence.missing.length);
  const out = await local(bounded, { sql });
  assert.deepEqual(out.rows, JSON.parse(JSON.stringify(bounded.rows)));
  assert.equal(out.confidence.percent, bounded.confidence.percent);
  assert.ok(out.confidence.gaps.some(gap => gap.code === 'input_incomplete'));
});
