import assert from 'node:assert/strict';
import test from 'node:test';
import { handleMoneyOverview, overviewMoney } from '../src/lib/money-overview.js';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { ANSWER_INSTANT, answerLatencyFixture, measureCommonQuestions } from './helpers/answer-latency-fixture.mjs';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';

const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));

// Advance only at real asynchronous boundaries. Unlike elapsed-time assertions
// this fails identically on a busy host, and does not depend on today's date.
class TransportClock {
  time = 0;
  next = 0;
  timers = new Map();
  now = () => this.time;
  constructor(t) {
    t.mock.method(globalThis, 'setTimeout', (run, ms) => {
      const id = ++this.next;
      this.timers.set(id, { at: this.time + ms, run });
      return id;
    });
    t.mock.method(globalThis, 'clearTimeout', id => this.timers.delete(id));
  }
  pause(ms, value) { return new Promise(resolve => setTimeout(() => resolve(value), ms)); }
  async finish(work) {
    let done = false, value, error;
    work.then(v => { done = true; value = v; }, e => { done = true; error = e; });
    for (let i = 0; i < 1000 && !done; i++) {
      for (let j = 0; j < 100; j++) await Promise.resolve();
      await new Promise(setImmediate);
      if (done) break;
      const [id, next] = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
      assert.ok(next, 'in-process transport or deadline must make progress');
      this.time = next.at; this.timers.delete(id); next.run();
    }
    assert.ok(done, 'bounded answer completes');
    if (error) throw error;
    return value;
  }
}

test('common money and document questions have fixed call, read and full MCP byte budgets', async t => {
  const measurements = await measureCommonQuestions(t);
  t.diagnostic(JSON.stringify(measurements));
  for (const row of measurements) {
    const money = row.id !== 'document-notice-period';
    assert.equal(row.tools, money ? 3 : 2, `${row.id}: tool round trips`);
    assert.ok(row.d1_reads > 0 && row.d1_reads <= (money ? 40 : 12), `${row.id}: actual D1 reads ${row.d1_reads}`);
    // Measured baseline is 581,231 bytes, including the unchanged 127,126-byte
    // guide. Set the target before the production fix: less than half the
    // baseline without removing guide rules or changing query evidence.
    assert.ok(row.reply_bytes <= (money ? 250000 : 18000), `${row.id}: full MCP bytes ${row.reply_bytes}`);
    if (money) {
      const overview = row.per_tool.find(tool => tool.name === 'brain_money_overview');
      assert.ok(overview.bytes <= 50000, `overview full MCP bytes ${overview.bytes}`);
      assert.equal(overview.facts_digest, '695569f9a920aef5355a0525947e67a6c10ca2d2d8971a261eb2186bc25fad00', 'figures, dates, accounts and 0.4.40 bank evidence');
      assert.equal(overview.assessment_digest, '21fa601ae1e10ae7a7f172b235e30b8912ea5a8cdf6bed1b3f32c78f58cbf3f3', 'score and every nonduplicate assessment field');
    }
  }
});

test('the installed owner MCP returns the twelve-account evidence instead of an oversized-reply redirect', async t => {
  const f = answerLatencyFixture(t);
  let wire, reached = 0;
  const { result } = localMcp({ PROFILE: 'owner-assistant',
    call: async (path, request) => {
      assert.equal(path, '/api/admin/brain/money-overview');
      reached++;
      return (await handleMoneyOverview(f.env, new Request('https://fixture.invalid' + path,
        { method: 'POST', body: JSON.stringify(request.body) }))).json();
    },
    process: { stdout: { write: line => { wire = line; } } },
  }, '({handle})');
  await result.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'brain_money_overview', arguments: {} } });
  const envelope = JSON.parse(wire), payload = JSON.parse(envelope.result.content[0].text);
  assert.equal(reached, 1, 'real HTTP function and installed dispatch both reached');
  assert.ok(f.calls.some(sql => sql.includes('mq_snapshot')), 'real SQL classification reached');
  assert.equal(envelope.result.isError, undefined);
  assert.equal(payload.code, undefined, 'read evidence must survive the local output-size decision');
  assert.equal(payload.accounts.length, 12);
  assert.equal(payload.months.at(-1).totals[0].money_in_minor, 120078);
  assert.deepEqual(payload.months.map(month => month.totals.map(total =>
    [total.currency, total.money_in_minor, total.money_out_minor])), Array.from({ length: 12 }, () => [['USD', 120078, 24078]]));
  assert.ok(payload.accounts.every(account => account.last_sync === '2025-12-31T20:00:00Z'));
  assert.match(payload.bank_tie_out.coverage_text, /The daily bank comparison has not run\./);
  assert.match(payload.coverage_text, /The daily bank comparison has not run\./);
  assert.ok(payload.confidence.reasons.length && payload.confidence.missing.length);
  assert.ok(Buffer.byteLength(wire) <= 32000, `installed MCP wire bytes ${Buffer.byteLength(wire)}`);
  t.diagnostic(JSON.stringify({ installed_overview_wire_bytes: Buffer.byteLength(wire) }));
});

for (const phase of ['classified_query', 'large_book_aggregation']) {
  test(`overview ${phase} shares the preflight's total deadline and retains completed inventory`, async t => {
    const f = overviewFixture(t), clock = new TransportClock(t);
    f.account('deposit', 'live'); f.connection('deposit');
    f.coverage('deposit', '2025-01-01', '2025-12-31');
    f.db.exec('BEGIN');
    const count = phase === 'large_book_aggregation' ? 10001 : 1;
    for (let i = 0; i < count; i++) f.row(`posted-${i}`, 'deposit', '2025-12-15', 12345);
    f.db.exec('COMMIT');
    const prepare = f.env.DB.prepare;
    let preflights = 0, laterReads = 0;
    f.env.DB.prepare = sql => {
      const statement = prepare(sql);
      if (/SELECT count\(\*\) AS n FROM \(SELECT 1 FROM main.fin_transactions mq_input/.test(sql)) {
        return { all: async () => { preflights++; const rows = await statement.all(); return clock.pause(750, rows); } };
      }
      if (phase === 'large_book_aggregation' && sql.includes("SELECT 'account' AS section")) {
        return { all: () => { laterReads++; return new Promise(() => {}); } };
      }
      return statement;
    };
    const value = await clock.finish(overviewMoney(f.env, {
      now: () => ANSWER_INSTANT, budgetNow: clock.now, timeoutMs: 1000,
      ...(phase === 'classified_query' ? { execute: () => { laterReads++; return new Promise(() => {}); } } : {}),
    }));
    assert.equal(preflights, 1, 'real preflight decision reached');
    assert.equal(laterReads, 1, 'expensive decision reached before it stalled');
    assert.equal(value.status, 'partial');
    assert.equal(value.accounts.length, 1, 'completed inventory survives');
    assert.equal(value.accounts[0].account_slug, 'deposit');
    assert.equal(value.months, null, 'incomplete money must not become a zero total');
    assert.ok(value.confidence.percent < 90);
    assert.match(value.coverage_text, /dollar impact is unknown/);
    t.diagnostic(JSON.stringify({ phase, elapsed_ms: clock.time, budget_ms: 1000, preflights, laterReads }));
    assert.equal(clock.time, 1000, 'preflight and later reads must share one total budget');
  });
}

test('a late preflight cannot start another read after the answer deadline', async t => {
  const f = overviewFixture(t), clock = new TransportClock(t);
  f.account('deposit'); f.row('posted', 'deposit', '2025-12-15', 12345);
  const prepare = f.env.DB.prepare;
  let preflights = 0, laterReads = 0, settle;
  f.env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (/SELECT count\(\*\) AS n FROM \(SELECT 1 FROM main.fin_transactions mq_input/.test(sql)) {
      return { all: async () => { preflights++; const rows = await statement.all();
        return new Promise(resolve => { settle = () => resolve(rows); }); } };
    }
    return statement;
  };
  const value = await clock.finish(overviewMoney(f.env, { now: () => ANSWER_INSTANT,
    budgetNow: clock.now, timeoutMs: 1000, execute: () => { laterReads++; return new Promise(() => {}); } }));
  assert.equal(preflights, 1, 'blocked decision point reached');
  assert.equal(value.status, 'partial');
  assert.equal(value.accounts.length, 1);
  const before = JSON.stringify(value);
  settle();
  for (let i = 0; i < 100; i++) await Promise.resolve();
  assert.equal(laterReads, 0, 'expired preflight cannot buy another classification budget');
  assert.equal(JSON.stringify(value), before, 'late evidence cannot mutate the completed answer');
});

test('completed exact totals survive an inventory timeout under the same deadline', async t => {
  const f = overviewFixture(t), clock = new TransportClock(t);
  f.account('deposit'); f.coverage('deposit', '2025-01-01', '2025-12-31');
  f.row('posted', 'deposit', '2025-12-15', 12345);
  const prepare = f.env.DB.prepare;
  let inventories = 0;
  f.env.DB.prepare = sql => sql.startsWith('SELECT a.tenant_id,a.account_slug,a.label')
    ? { all: () => { inventories++; return new Promise(() => {}); } } : prepare(sql);
  const value = await clock.finish(overviewMoney(f.env, { now: () => ANSWER_INSTANT,
    budgetNow: clock.now, timeoutMs: 1000 }));
  assert.equal(inventories, 1, 'stalled inventory decision reached');
  assert.ok(f.calls.some(sql => sql.includes('mq_snapshot')), 'real classified read completed');
  assert.equal(clock.time, 1000);
  assert.equal(value.status, 'partial');
  assert.equal(value.months.at(-1).totals[0].money_in_minor, 12345);
  assert.equal(value.accounts[0].connected, null);
  assert.ok(value.confidence.percent < 90);
  assert.match(value.coverage_text, /Connection status and effective kinds are unknown; dollar impact is unknown/);
  assert.doesNotMatch(value.coverage_text, /Confidence: (?:High|Medium|Low)|\(\d+%\)/);
});
