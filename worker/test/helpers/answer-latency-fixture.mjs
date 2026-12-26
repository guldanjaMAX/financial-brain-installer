import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { overviewFixture } from './money-overview-fixture.mjs';
import { handleMcp } from '../../src/lib/mcp-endpoint.js';
import { searchKeyword } from '../../src/lib/store-d1.js';

export const ANSWER_INSTANT = Date.parse('2026-01-01T02:00:00Z');

// Apply every shipped migration, then insert the same columns as the existing
// large-book fixture. Only the asynchronous D1 transport is simulated.
export function answerLatencyFixture(t) {
  const f = overviewFixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  t.mock.method(Date, 'now', () => ANSWER_INSTANT);
  f.run(`INSERT INTO install_state (id,client_slug,product_version,schema_version,gate_version,installed_at,ring)
    VALUES (1,'fixture','0.0.0-test',88,0,?,'test')`, '2026-01-01T02:00:00Z');
  f.db.exec('BEGIN');
  for (let a = 0; a < 12; a++) {
    const slug = `account-${a}`;
    f.account(slug, 'live'); f.connection(slug);
    f.run('UPDATE fin_accounts SET mask=? WHERE account_slug=?', String(1000 + a), slug);
    f.coverage(slug, '2025-01-01', '2025-12-31');
    for (let month = 1; month <= 12; month++) {
      const day = `2025-${String(month).padStart(2, '0')}-15`;
      f.row(`in-${a}-${month}`, slug, day, 10001 + a, 'inflow', { description: 'Payroll deposit' });
      f.row(`out-${a}-${month}`, slug, day, 2001 + a, 'outflow', { description: 'Synthetic purchase' });
    }
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-12-31T20:00:00Z');
  for (let i = 0; i < 200; i++) {
    const id = `records:record-${i}`, title = `Synthetic policy ${i}`;
    const text = i === 0 ? 'The renewal notice period is thirty days.' : 'Synthetic unrelated record.';
    f.run(`INSERT INTO documents (doc_uid,source,source_id,title,document_date,date_source,date_reliable,
      ingested_at,content_hash,text_source,text_reliable)
      VALUES (?,'records',?,?,?,'document',1,?,?,'native',1)`,
    id, `record-${i}`, title, ANSWER_INSTANT - 86400000, ANSWER_INSTANT,
    createHash('sha256').update(text).digest('hex'));
    f.run(`INSERT INTO chunks (chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
      VALUES (?,?,0,?,'records',?,?)`, `chunk-${i}`, id, text, title, ANSWER_INSTANT - 86400000);
  }
  f.db.exec('COMMIT');
  const prepare = f.env.DB.prepare;
  f.reads = 0;
  f.env.DB.prepare = sql => {
    const wrap = statement => ({
      ...statement,
      bind: (...values) => wrap(statement.bind(...values)),
      all: async () => { f.reads++; return statement.all(); },
      first: async () => { f.reads++; return statement.first(); },
    });
    return wrap(prepare(sql));
  };
  f.toolCalls = 0; f.replyBytes = 0; f.toolMetrics = [];
  f.tool = async (name, args = {}) => {
    f.toolCalls++;
    const url = new URL('https://fixture.invalid/mcp');
    const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }) }), url, { grant: { profile: 'librarian' },
      search: async ({ q, limit }) => ({ results: (await searchKeyword(f.env, q, { limit })).map(row => ({
        ...row, ts: new Date(row.document_date).toISOString(), snippet: row.text,
      })), gaps: [] }),
    });
    const wire = await response.text(), envelope = JSON.parse(wire);
    f.replyBytes += Buffer.byteLength(wire);
    assert.equal(response.status, 200);
    assert.equal(envelope.error, undefined);
    assert.equal(envelope.result.isError, undefined, 'tool must retain a useful result');
    const payload = JSON.parse(envelope.result.content[0].text);
    // The assistant gets each moment on the owner's own clock. The digest is of the moments themselves.
    const sha = value => createHash('sha256').update(JSON.stringify(value).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?[+-]\d\d:\d\d/g,
      (at, fraction = '') => new Date(at).toISOString().replace(/\.\d+Z$/, fraction + 'Z'))).digest('hex');
    f.toolMetrics.push({ name, bytes: Buffer.byteLength(wire),
      ...(name === 'brain_money_overview' ? {
        // The same facts written as dollars. money-in-dollars-1222.test.mjs checks them.
        facts_digest: sha({ ...payload, in_dollars: undefined, confidence: undefined, confidence_text: undefined }),
        assessment_digest: sha({ ...payload.confidence, gaps: payload.confidence.gaps?.filter(g => g.code !== 'evidence_score') }),
      } : {}),
    });
    assert.deepEqual(envelope.result.structuredContent, payload, 'full wire includes both fact representations');
    return payload;
  };
  return f;
}

export const MONEY_QUESTIONS = [
  { id: 'received-last-month', column: 'amount_minor', direction: 'inflow', cents: 120078 },
  { id: 'spent-last-month', column: 'amount_minor', direction: 'outflow', cents: 24078 },
];

export async function commonQuestion(f, question) {
  if (question === 'document-notice-period') {
    const found = await f.tool('search', { query: 'renewal notice' });
    assert.equal(found.results.length, 1, 'real FTS decision returns the matching stored document');
    const document = await f.tool('fetch', { id: found.results[0].id });
    assert.match(document.text, /thirty days/);
    return;
  }
  const q = MONEY_QUESTIONS.find(q => q.id === question);
  const overview = await f.tool('brain_money_overview');
  assert.equal(overview.today, '2025-12-31');
  assert.equal(overview.accounts.length, 12);
  // Guide is prose, so measure it separately from the JSON-shaped read tools.
  const url = new URL('https://fixture.invalid/mcp');
  const guide = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'brain_money_guide', arguments: {} },
  }) }), url, { grant: { profile: 'librarian' } });
  const wire = await guide.text();
  f.toolCalls++; f.replyBytes += Buffer.byteLength(wire);
  f.toolMetrics.push({ name: 'brain_money_guide', bytes: Buffer.byteLength(wire) });
  assert.ok(JSON.parse(wire).result.structuredContent.guide.length > 0);
  const amount = await f.tool('brain_money_query', {
    sql: `SELECT currency,SUM(${q.column}) AS cents FROM txn WHERE direction='${q.direction}' AND posted_on BETWEEN '2025-12-01' AND '2025-12-31' GROUP BY currency`,
    period_from: '2025-12-01', period_to: '2025-12-31',
  });
  assert.deepEqual(amount.rows, [{ currency: 'USD', cents: q.cents }]);
  assert.ok(amount.confidence.reasons.length && amount.confidence.missing.length);
}

export async function measureCommonQuestions(t) {
  const f = answerLatencyFixture(t), rows = [];
  for (const id of [...MONEY_QUESTIONS.map(q => q.id), 'document-notice-period']) {
    for (const temperature of ['first', 'repeat']) {
      const before = { calls: f.toolCalls, bytes: f.replyBytes, reads: f.reads }, start = performance.now();
      await commonQuestion(f, id);
      rows.push({ id, temperature, tools: f.toolCalls - before.calls, round_trips: f.toolCalls - before.calls,
        d1_reads: f.reads - before.reads, reply_bytes: f.replyBytes - before.bytes,
        elapsed_ms: Math.round((performance.now() - start) * 100) / 100,
        per_tool: f.toolMetrics.slice(before.calls) });
    }
  }
  return rows;
}
