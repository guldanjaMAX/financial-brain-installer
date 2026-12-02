import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMoneyQuery } from '../worker/src/lib/money-query.js';
import { overviewFixture } from '../worker/test/helpers/money-overview-fixture.mjs';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
const localMcp = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const NOW = Date.parse('2025-12-31T18:00:00Z');
const BODY = { sql: "SELECT SUM(income_minor) AS income_minor FROM txn WHERE posted_on BETWEEN '2025-12-01' AND '2025-12-31'" };
for (const persistent of [false, true]) test(`local MCP cold money read: ${persistent ? 'persistent gap' : 'first-call recovery'}`, async t => {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => NOW);
  f.account('operating'); f.coverage('operating', '2025-12-01', '2025-12-31');
  f.row('payroll', 'operating', '2025-12-10', 240000, 'inflow', { description: 'Payroll income' });
  let requests = 0;
  const { result: ask } = localMcp({
    PROFILE: 'owner-assistant', TIMEOUT_MS: 15000, BASE: 'https://brain.invalid', UA: 'offline-fixture',
    CREDENTIALS: { redact: value => value, check: async () => {} },
    fetchWithBrainCredential: async (_fetch, url, options) => {
      requests++;
      assert.equal(url, 'https://brain.invalid/api/admin/brain/money-query');
      return handleMoneyQuery(f.env, new Request(url, options));
    },
    localAsOf: () => ({ local_time: '2025-12-31T10:00:00-08:00', time_zone: 'America/Los_Angeles' }),
  }, 'args => runTool("brain_money_query", args)');
  const control = await ask(BODY);
  assert.equal(control.rows[0].income_minor, 240000, 'green client reaches the real Worker route');
  const prepare = f.env.DB.prepare;
  let attempts = 0;
  f.env.DB.prepare = sql => {
    if (!sql.startsWith('SELECT name,type,tbl_name,rootpage FROM sqlite_schema ')) return prepare(sql);
    return { all: async () => {
      attempts++;
      if (persistent || attempts === 1) throw new Error('D1_ERROR: Network connection lost. synthetic-private-detail');
      return prepare(sql).all();
    } };
  };
  const result = await ask(BODY);
  assert.equal(attempts, 2, 'actual cold-read and retry decision reached');
  assert.equal(requests, 2, 'one HTTP request for the failed or recovered query, no client retry loop');
  if (persistent) {
    assert.equal(result.status, 'partial'); assert.equal(result.rows, null);
    assert.equal(result.code, 'MONEY_QUERY_UNAVAILABLE');
    assert.equal(result.reason, 'transient_read_failed');
    assert.equal(result.confidence.percent, 0);
    assert.ok(result.confidence.reasons.length && result.confidence.missing.length);
  } else {
    assert.equal(result.complete, true);
    assert.deepEqual(result.rows, control.rows);
    assert.deepEqual(result.confidence, control.confidence);
  }
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-detail/);
});

test('both cold money regressions are registered in the real ordered test graph', async () => {
  const { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS } = await import('../scripts/run-test-chain.mjs');
  assert.ok(TEST_COMMANDS.some(command => command.includes('worker/test/money-query.test.mjs')), 'green control: the existing money suite is registered');
  assert.ok(POST_LAUNCHER_TEST_COMMANDS.length > 0, 'the real legacy projection was loaded');
  for (const path of ['worker/test/money-cold-read.test.mjs', 'test/money-cold-local.test.mjs']) {
    const command = `node --test ${path}`;
    assert.equal(TEST_COMMANDS.filter(item => item === command).length, 1, `${path} runs exactly once`);
    assert.ok(POST_LAUNCHER_TEST_COMMANDS.includes(command), `${path} preserves the frozen legacy graph projection`);
  }
});
