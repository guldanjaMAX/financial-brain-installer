import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { connectorFixture, RESOURCE, NOW } from './connector-joined-fixture.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { handleToken } from '../src/lib/oauth.js';
import { revokeConnection } from '../src/lib/connections.js';
import { verifyAuditChain, auditCheckpoint } from '../src/lib/security-audit.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { connectorDocumentAnswer } from '../src/lib/connector-answer.js';

test('schema 81 uses the real migration splitter and resumes without resetting signed history', async t => {
  const f = await createProductFixture({ migrationThrough: 80 });
  t.after(() => f.close());
  const statements = f.splitStatements(readFileSync(new URL('../../migrations/d1/0081_security_audit.sql', import.meta.url), 'utf8'));
  assert.equal(statements.length, 7, 'five tables, one head seed and one complete trigger reach the real migration plan');
  for (let stop = 0; stop <= statements.length; stop++) {
    const db = new DatabaseSync(':memory:');
    try {
      for (const sql of statements.slice(0, stop)) db.exec(sql);
      for (const sql of statements) db.exec(sql);
      db.exec("UPDATE security_audit_head SET sequence=5,event_hash=printf('%064d',5)");
      for (const sql of statements) db.exec(sql);
      assert.equal(db.prepare('SELECT sequence FROM security_audit_head').get().sequence, 5);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='security_audit_order'").get().n, 1);
    } finally { db.close(); }
  }
});

async function audited(t) {
  const f = await connectorFixture(t);
  const spool = await createProductFixture();
  t.after(() => spool.close());
  Object.assign(f.env, {
    AUDIT_ENABLED: '1', AUDIT_SPOOL: spool.env.DB,
    AUDIT_SIGNING_KEY: await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']),
    AUDIT_LOG_ID: crypto.randomUUID(), AUDIT_KEY_ID: crypto.randomUUID(), AUDIT_CLOCK: () => NOW,
  });
  f.spool = spool;
  f.events = () => f.rows('SELECT * FROM security_audit_events ORDER BY sequence');
  return f;
}

test('healthy, primary-failed and both-audit-failed reads retain exact figures and qualified five-part answers', async t => {
  const f = await audited(t);
  const url = new URL('https://brain.invalid/mcp');
  const document = connectorDocumentAnswer({ answer: null, results: [{ n: 1, source: 'fixture', title: 'Approved record',
    snippet: 'Approved quantity is 42.', ts: '2026-11-20', date_reliable: true, text_source: 'native', text_reliable: true,
    read_coverage: { kind: 'whole', stored_text_complete: true, source_complete: true } }] }, 'What is the approved quantity?');
  let baselineMoney, baselineAnswer, reads = 0;
  const call = async (name, args) => {
    const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }) }), url, { grant: { profile: 'librarian' }, think: async () => { reads++; return document; } });
    return { body: await response.json(), auditStatus: response.headers.get('X-Brain-Audit-Status') };
  };
  for (const mode of ['healthy', 'primary-failed', 'both-failed']) {
    f.control.failOn = mode === 'healthy' ? null : /INSERT INTO security_audit_events/;
    f.spool.control.failOn = mode === 'both-failed' ? /INSERT INTO security_audit_events/ : null;
    const start = f.seen.sql.length, spoolStart = f.spool.seen.sql.length;
    const money = await call('brain_money_query', { sql: "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) AS total FROM fin_transactions WHERE account_slug='operating' AND posted_on BETWEEN '2026-11-01' AND '2026-11-29'" });
    const facts = JSON.parse(money.body.result.content[0].text);
    assert.equal(facts.rows[0].total, 12550, 'independent seeded 10050 + 2500 minor-unit truth');
    assert.ok(f.seen.sql.slice(start).some(sql => /INSERT INTO security_audit_events/.test(sql)), 'primary receipt path reached');
    if (mode !== 'healthy') assert.ok(f.spool.seen.sql.slice(spoolStart).some(sql => /INSERT INTO security_audit_events/.test(sql)), 'independent spool decision reached');
    if (baselineMoney) assert.deepEqual(facts, baselineMoney, 'answer facts, certificate, gaps and confidence survive audit failures unchanged');
    else baselineMoney = facts;
    const answer = await call('ask', { question: 'What is the approved quantity?' });
    const prose = answer.body.result.content[0].text;
    assert.match(prose, /Approved quantity is 42/);
    assert.match(prose, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    if (baselineAnswer) assert.equal(prose, baselineAnswer);
    else baselineAnswer = prose;
    assert.equal(answer.auditStatus, mode === 'both-failed' ? 'unavailable' : null);
    assert.equal(money.auditStatus, mode === 'both-failed' ? 'unavailable' : null);
  }
  assert.equal(reads, 3, 'all audit modes reached the actual answer dependency');
  assert.ok(f.spool.rows('SELECT * FROM security_audit_events').length > 0, 'primary-loss control retained durable spool history');
});

test('fresh consent activation rolls back at its receipt gate and a fresh control succeeds', async t => {
  const f = await audited(t);
  const client = await f.register('dynamic');
  const batch = f.env.DB.batch.bind(f.env.DB);
  let reached = 0, fail = true;
  f.env.DB.batch = async statements => {
    if (statements.some(statement => /UPDATE connector_consent_intents SET state = 'active'/.test(statement.sql))) {
      reached++;
      f.control.failOn = fail ? /INSERT INTO security_audit_events/ : null;
    }
    return batch(statements);
  };
  const start = f.seen.sql.length;
  await assert.rejects(f.pending(client));
  assert.equal(reached, 1, 'actual nonempty activation transaction reached');
  assert.ok(f.seen.sql.slice(start).some(sql => /INSERT INTO security_audit_events/.test(sql)), 'failed activation reached its own receipt attempt');
  assert.equal(f.first('SELECT COUNT(*) n FROM connector_grants').n, 0);
  assert.equal(f.first('SELECT COUNT(*) n FROM oauth_codes').n, 0);
  f.control.failOn = null; fail = false;
  await f.connect(client);
  assert.equal(reached, 2, 'real successful activation control');
  assert.equal(f.first('SELECT COUNT(*) n FROM connector_grants').n, 1);
});

test('pilot consent, token exchange, renewal and disconnect have atomic receipts bound to immutable consent', async t => {
  const f = await audited(t);
  const client = await f.register('dynamic');
  const token = await f.connect(client);
  const grantId = f.first('SELECT grant_id FROM connector_grants WHERE client_id=?', client).grant_id;
  const call = await f.call(token.access_token, 'fetch', { id: 'fixture:record' });
  assert.match(call.body.result.content[0].text, /Approved quantity is 42/);
  const before = f.events().length;
  const renewed = await f.renew(client, token.refresh_token);
  assert.ok(f.events().slice(before).some(row => JSON.parse(row.event_json).kind === 'renewal' && JSON.parse(row.event_json).phase === 'commit'));
  await f.call(renewed.access_token, 'fetch', { id: 'fixture:record' });
  const events = f.events().map(row => JSON.parse(row.event_json));
  const consent = events.find(event => event.kind === 'consent' && event.phase === 'commit');
  assert.ok(consent, 'fresh-passkey activation reached its atomic audit decision');
  const toolRefs = events.filter(event => event.kind === 'tool').map(event => event.grant_ref);
  assert.equal(new Set(toolRefs).size, 1, 'rotation keeps one consent audit identity');
  assert.equal(toolRefs[0], consent.grant_ref);
  assert.ok(!JSON.stringify(events).includes(grantId), 'grant identifiers are pseudonymized');
  assert.equal((await verifyAuditChain(f.env, f.events(), await auditCheckpoint(f.env))).ok, true);
  await revokeConnection(f.env, client);
  assert.ok(f.events().some(row => JSON.parse(row.event_json).kind === 'disconnect'));
  const start = f.seen.sql.length;
  assert.equal((await f.call(renewed.access_token, 'fetch', { id: 'fixture:record' })).status, 401);
  assert.ok(f.seen.sql.slice(start).some(sql => /oauth_tokens/.test(sql)), 'revoked admission reached');
  assert.equal(f.countReads(start), 0);
});

for (const phase of ['code', 'renewal', 'disconnect']) {
  test(`pilot ${phase} receipt failure reaches the commit gate and preserves authority`, async t => {
    const f = await audited(t);
    const client = await f.register('dynamic');
    const pending = await f.pending(client);
    const token = phase === 'code' ? null : await f.exchange(pending);
    const snapshot = () => JSON.stringify(['oauth_clients', 'connector_grants', 'oauth_codes', 'oauth_tokens',
      'oauth_refresh_families', 'oauth_refresh_tokens'].map(table => f.rows(`SELECT * FROM ${table}`)));
    const payload = phase === 'code' ? pending : { grant_type: 'refresh_token', client_id: client,
      refresh_token: token.refresh_token, resource: RESOURCE };
    const run = () => phase === 'disconnect' ? revokeConnection(f.env, client) : handleToken(f.env,
      new Request('https://brain.invalid/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }));
    const before = snapshot(), start = f.seen.sql.length;
    f.control.failOn = /INSERT INTO security_audit_events/;
    await assert.rejects(run());
    assert.ok(f.seen.sql.slice(start).some(sql => /INSERT INTO security_audit_events/.test(sql)), 'actual receipt decision reached');
    assert.equal(snapshot(), before, 'no code, epoch, token or family mutation without its receipt');
    f.control.failOn = null;
    const control = await run();
    if (phase === 'disconnect') assert.equal(control.revoked, true);
    else assert.equal(control.status, 200, 'successful exact-request control');
  });
}
