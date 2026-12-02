import test from 'node:test';
import assert from 'node:assert/strict';
import { queryMoney, handleMoneyQuery } from '../src/lib/money-query.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';

const NOW = Date.parse('2025-12-31T18:00:00Z');
const BODY = { sql: "SELECT SUM(income_minor) AS income_minor FROM txn WHERE posted_on BETWEEN '2025-12-01' AND '2025-12-31'" };
const CATALOGUE = 'SELECT name,type,tbl_name,rootpage FROM sqlite_schema ';
const TRANSIENT = [
  'D1_ERROR: Network connection lost.',
  'D1_ERROR: D1 DB is overloaded. Please try again later.',
  'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.',
  'D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset',
];
function fixture(t) {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => NOW);
  f.account('operating', 'live'); f.connection('operating');
  f.coverage('operating', '2025-12-01', '2025-12-31');
  f.run('UPDATE bank_feed_items SET last_synced_at=?', new Date(NOW).toISOString());
  f.row('payroll', 'operating', '2025-12-10', 240000, 'inflow', { description: 'Payroll income' });
  return f;
}
function fault(f, { message = TRANSIENT[0], failures = 1, match = sql => sql.startsWith(CATALOGUE), envelope = false } = {}) {
  const prepare = f.env.DB.prepare;
  const seen = { attempts: [], failures: 0, returned: 0 };
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    const wrap = s => ({ ...s, bind: (...binds) => wrap(s.bind(...binds)), all: async () => {
      if (!match(sql)) return s.all();
      seen.attempts.push(sql);
      if (seen.failures < failures) {
        seen.failures++;
        if (envelope) return { success: false, error: message, results: [{ income_minor: 999999999 }] };
        throw new Error(message + ' synthetic-private-detail');
      }
      seen.returned++;
      return s.all();
    } });
    return wrap(statement);
  };
  seen.restore = () => { f.env.DB.prepare = prepare; };
  return seen;
}
async function http(env, body = BODY) {
  const response = await handleMoneyQuery(env, new Request('https://brain.invalid/api/admin/brain/money-query', {
    method: 'POST', body: JSON.stringify(body),
  }));
  assert.equal(response.status, 200);
  return response.json();
}
async function mcp(env, body = BODY) {
  const url = new URL('https://brain.invalid/mcp');
  const response = await handleMcp(env, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: body },
  }) }), url, { grant: { profile: 'owner-assistant' } });
  const rpc = await response.json();
  assert.notEqual(rpc.result.isError, true, 'operational gaps remain answerable');
  return JSON.parse(rpc.result.content[0].text);
}
for (const message of TRANSIENT) test(`cold first catalogue read recovers: ${message}`, async t => {
  const f = fixture(t);
  const control = await queryMoney(f.env, BODY);
  assert.equal(control.rows[0].income_minor, 240000, 'green arithmetic control');
  const seen = fault(f, { message });
  const result = await queryMoney(f.env, BODY).catch(error => ({ code: error.code }));
  assert.equal(seen.failures, 1, 'cold transport decision point reached');
  assert.equal(seen.attempts.length, 2, 'at most one identical catalogue retry');
  assert.equal(seen.attempts[0], seen.attempts[1]);
  assert.equal(seen.returned, 1, 'retry returned the real catalogue');
  assert.equal(result.complete, true);
  assert.deepEqual(result.rows, control.rows, 'all real amount rows preserved');
  assert.deepEqual(result.confidence, control.confidence, 'retry cannot raise confidence');
  if (result.confidence.percent < 100) assert.ok(result.confidence.reasons.length && result.confidence.missing.length);
  assert.ok(f.calls.some(sql => sql.startsWith('SELECT * FROM (\n')), 'actual amount decision reached');
  const warm = await queryMoney(f.env, BODY);
  assert.equal(seen.attempts.length, 3, 'the next warm request reads once');
  assert.deepEqual(warm.rows, control.rows);
});
for (const [surface, ask] of [['HTTP', http], ['remote MCP', mcp]]) {
  test(`${surface} completes the first cold call without an owner retry`, async t => {
    const f = fixture(t); const control = await ask(f.env);
    assert.equal(control.rows[0].income_minor, 240000);
    const seen = fault(f);
    const result = await ask(f.env);
    assert.equal(seen.failures, 1, 'cold read fault executed');
    assert.equal(seen.attempts.length, 2);
    assert.equal(result.complete, true);
    assert.deepEqual(result.rows, control.rows);
    assert.deepEqual(result.confidence, control.confidence);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-detail/);
  });
  test(`${surface} persistent transient failure names the gap without a figure`, async t => {
    const f = fixture(t); const control = await ask(f.env);
    assert.equal(control.rows[0].income_minor, 240000);
    const seen = fault(f, { failures: Infinity });
    const result = await ask(f.env);
    assert.equal(seen.failures, 2, 'both bounded attempts reached the failing read');
    assert.equal(seen.attempts.length, 2, 'no third attempt');
    assert.equal(result.status, 'partial');
    assert.equal(result.code, 'MONEY_QUERY_UNAVAILABLE');
    assert.equal(result.reason, 'transient_read_failed');
    assert.equal(result.rows, null); assert.equal(result.row_count, null);
    assert.equal(result.confidence.percent, 0);
    assert.ok(result.confidence.reasons.length && result.confidence.missing.length);
    assert.match(result.next_step, /Always complete the answer from available evidence/);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-detail/);
    seen.restore();
    assert.equal((await ask(f.env)).rows[0].income_minor, 240000, 'rejected reads do not create a timeout cooldown');
  });
}
test('an explicit failed D1 envelope cannot ship its partial figures as complete', async t => {
  const f = fixture(t); const control = await http(f.env);
  assert.equal(control.rows[0].income_minor, 240000);
  const seen = fault(f, { envelope: true });
  const recovered = await http(f.env);
  assert.equal(seen.failures, 1);
  assert.equal(seen.attempts.length, 2);
  assert.deepEqual(recovered.rows, control.rows);
  assert.deepEqual(recovered.confidence, control.confidence);
});
for (const message of [
  'D1_ERROR: no such table: fin_transactions and was reset',
  'D1_ERROR: query exceeded the memory limit',
  "D1_ERROR: Your account has exceeded D1's free tier daily row read limit.",
  'D1_ERROR: unrecognized failure',
  'network connection lost',
  'D1_ERROR: no such table: missing\nnetwork connection lost',
]) test(`permanent or unproved first-read failure is not retried: ${message.split('\n')[0]}`, async t => {
  const f = fixture(t); assert.equal((await http(f.env)).rows[0].income_minor, 240000);
  const seen = fault(f, { message, failures: Infinity });
  const result = await http(f.env);
  assert.equal(seen.failures, 1, 'negative decision reached once');
  assert.equal(seen.attempts.length, 1, 'no retry for an unproved transient');
  assert.equal(result.status, 'partial'); assert.equal(result.rows, null);
  assert.equal(result.confidence.percent, 0);
  assert.ok(result.confidence.reasons.length && result.confidence.missing.length);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-detail/);
});
test('the transient retry budget belongs to the whole query, not every read', async t => {
  const f = fixture(t); assert.equal((await http(f.env)).rows[0].income_minor, 240000);
  const seen = fault(f, { failures: Infinity, match: sql => sql.startsWith(CATALOGUE) || sql.startsWith('EXPLAIN ') });
  // The first catalogue call fails, its retry succeeds, then compilation fails.
  const prepare = f.env.DB.prepare;
  let catalogueAttempts = 0;
  f.env.DB.prepare = sql => {
    if (sql.startsWith(CATALOGUE) && ++catalogueAttempts === 2) {
      return { all: async () => ({ success: true, results: f.db.prepare(sql).all() }) };
    }
    return prepare(sql);
  };
  const result = await http(f.env);
  assert.equal(catalogueAttempts, 2, 'catalogue retry reached and succeeded');
  assert.equal(seen.failures, 2, 'both distinct failed decision points were reached');
  assert.equal(seen.attempts.filter(sql => sql.startsWith('EXPLAIN ')).length, 1, 'no fresh retry budget for compilation');
  assert.equal(result.reason, 'transient_read_failed');
  assert.equal(result.status, 'partial'); assert.equal(result.rows, null);
  assert.equal(result.confidence.percent, 0);
});

test('a stalled first read times out once and is never duplicated', async t => {
  const f = fixture(t); assert.equal((await http(f.env)).rows[0].income_minor, 240000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let entered, reads = 0, signal;
  const reached = new Promise(resolve => { entered = resolve; });
  const promise = queryMoney(f.env, BODY, { timeoutMs: 50, execute: async (sql, options) => {
    reads++; signal = options.signal; entered(); return new Promise(() => {});
  } });
  await reached;
  t.mock.timers.tick(51);
  await assert.rejects(promise, error => error.code === 'MONEY_QUERY_TIMEOUT');
  assert.equal(reads, 1, 'one still-pending database operation, no duplicate');
  assert.equal(signal.aborted, true);
});

test('a rejected first read and its backoff share the original deadline', async t => {
  const f = fixture(t); assert.equal((await http(f.env)).rows[0].income_minor, 240000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const outcome = queryMoney(f.env, BODY, { timeoutMs: 50, execute: async () => {
    reads++; throw new Error(TRANSIENT[0]);
  } }).then(value => ({ value }), error => ({ error }));
  await new Promise(setImmediate);
  assert.equal(reads, 1, 'the failed read reached the retry delay');
  t.mock.timers.tick(51);
  assert.equal((await outcome).error?.code, 'MONEY_QUERY_TIMEOUT');
  assert.equal(reads, 1, 'deadline prevents starting the delayed retry');
});
test('a cold failure of the guarded amount read retains the exact SQL and score', async t => {
  const f = fixture(t);
  const control = await http(f.env); assert.equal(control.rows[0].income_minor, 240000);
  const seen = fault(f, { match: sql => sql.startsWith('SELECT * FROM (\n') });
  const result = await http(f.env);
  assert.equal(seen.failures, 1, 'guarded amount transport failed once');
  assert.equal(seen.attempts.length, 2);
  assert.equal(seen.attempts[0], seen.attempts[1], 'frozen amounts and guards are identical on retry');
  assert.equal(result.complete, true);
  assert.deepEqual(result.rows, control.rows);
  assert.deepEqual(result.confidence, control.confidence);
});
test('a wrapped D1 cause can recover without exposing the raw diagnostic', async t => {
  const f = fixture(t); const control = await http(f.env);
  assert.equal(control.rows[0].income_minor, 240000);
  const prepare = f.env.DB.prepare;
  let failures = 0;
  f.env.DB.prepare = sql => {
    if (sql.startsWith(CATALOGUE) && failures++ === 0) throw new Error('D1_ERROR', {
      cause: new Error(TRANSIENT[0] + ' synthetic-private-detail'),
    });
    return prepare(sql);
  };
  const result = await http(f.env);
  assert.equal(failures, 2, 'prepare itself failed once, then succeeded');
  assert.deepEqual(result.rows, control.rows);
  assert.deepEqual(result.confidence, control.confidence);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-detail/);
});
test('an in-flight retry still expires under the original deadline', async t => {
  const f = fixture(t); assert.equal((await http(f.env)).rows[0].income_minor, 240000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  const outcome = queryMoney(f.env, BODY, { timeoutMs: 150, execute: async (_sql, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) throw new Error(TRANSIENT[0]);
    return new Promise(() => {});
  } }).then(value => ({ value }), error => ({ error }));
  await new Promise(setImmediate);
  assert.equal(signals.length, 1, 'first rejected read reached the retry delay');
  t.mock.timers.tick(100);
  await new Promise(setImmediate);
  assert.equal(signals.length, 2, 'one retry actually started');
  assert.equal(signals[0], signals[1], 'retry reuses the original controller');
  t.mock.timers.tick(51);
  assert.equal((await outcome).error?.code, 'MONEY_QUERY_TIMEOUT');
  assert.equal(signals.length, 2, 'no third read after the original deadline');
  assert.equal(signals[1].aborted, true);
});
