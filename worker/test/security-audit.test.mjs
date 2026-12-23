import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { createGrant } from '../src/lib/auth-store.js';
import { handleToken } from '../src/lib/oauth.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import worker from '../src/index.js';
import { revokeConnection } from '../src/lib/connections.js';
import { bumpSessionGeneration, storePasskey, sha256Hex } from '../src/lib/auth-store.js';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';
import { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS } from '../../scripts/run-test-chain.mjs';
import { recoveryExportTables, recoveryBoundarySeedResetSql } from '../../operations/cloudflare-recovery-adapter.mjs';

// Real SQLite transactions and migrations, not a SQL-pattern mock. Any
// attempted provider call fails the harness before it can leave the process.
globalThis.fetch = async () => { throw new Error('offline_test_network_forbidden'); };
const audit = await import('../src/lib/security-audit.js').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return null;
});
const FIXED_TIME = Date.UTC(2026, 10, 1, 12);
const ORIGIN = 'https://brain.example.invalid';
const uuid = () => crypto.randomUUID();

function database() {
  const sql = new DatabaseSync(':memory:');
  const migrationDir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrationDir), 'utf8'));
  }
  const calls = { audit: 0, mutation: 0, batches: 0, rollback: 0, checkpoint: 0 };
  const db = {
    sql, calls, failAudit: false, failAll: false,
    withSession() { return db; },
    prepare(text) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        execute() {
          if (/SELECT.*checkpoint_json/.test(text)) calls.checkpoint++;
          if (/INSERT INTO security_audit_events/.test(text)) {
            calls.audit++;
            if (db.failAudit) throw new Error('fixture_primary_unavailable');
          }
          if (db.failAll) throw new Error('fixture_database_unavailable');
          if (/INSERT INTO grants/.test(text)) calls.mutation++;
          const prepared = sql.prepare(text);
          const before = sql.prepare('SELECT total_changes() AS n').get().n;
          const results = prepared.columns().length ? prepared.all(...values) : [];
          if (!prepared.columns().length) prepared.run(...values);
          const changed = sql.prepare('SELECT total_changes() AS n').get().n - before;
          return { success: true, results, meta: { changes: changed } };
        },
        async first() { return statement.execute().results[0] || null; },
        async all() {
          const hook = db.beforeAll;
          db.beforeAll = null;
          if (hook) await hook(text);
          return statement.execute();
        },
        async run() { return statement.execute(); },
      };
      return statement;
    },
    async batch(statements) {
      calls.batches++;
      sql.exec('BEGIN IMMEDIATE');
      try {
        const result = statements.map(statement => statement.execute());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        calls.rollback++;
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return db;
}

async function fixture() {
  const DB = database();
  const AUDIT_SPOOL = database();
  const AUDIT_SIGNING_KEY = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify'],
  );
  return {
    DB, AUDIT_SPOOL, AUDIT_ENABLED: '1', AUDIT_SIGNING_KEY,
    AUDIT_KEY_ID: uuid(), AUDIT_LOG_ID: uuid(), AUDIT_CLOCK: () => FIXED_TIME,
    SESSION_SIGNING_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
    STORAGE: 'd1',
  };
}

function core() {
  assert.ok(audit, 'the production audit module must exist');
  return audit;
}

function rows(db) {
  return db.sql.prepare('SELECT * FROM security_audit_events ORDER BY sequence').all();
}

function grantInput() {
  return { grantId: uuid(), displayName: 'Reader', capabilities: ['ask'], createdBy: 'owner' };
}

async function ask(env, think) {
  const url = new URL('/mcp', ORIGIN);
  return handleMcp(env, new Request(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'ask', arguments: { question: 'What is the documented conclusion?' } } }),
  }), url, { grant: { profile: 'librarian', clientId: 'fixture-client', tokenHash: 'fixture-grant' }, think });
}

function thought() {
  return { answer: 'The documented total is 120 USD for October 2026.',
    results: [], citations: [], confidence: 100 };
}

test('real grant mutation reaches the receipt gate and rolls back on receipt failure', async () => {
  const env = await fixture();
  env.DB.failAudit = true;
  await assert.rejects(createGrant(env, grantInput()));
  assert.ok(env.DB.calls.audit > 0, 'receipt persistence decision reached');
  assert.equal(env.DB.calls.mutation, 0);
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM grants').get().n, 0);
  env.DB.failAudit = false;
  await createGrant(env, grantInput());
  assert.equal(env.DB.calls.mutation, 1, 'green control reaches mutation');
  assert.equal(rows(env.DB).length, 1);
});

test('real MCP answer survives primary log failure with durable start and outcome', async () => {
  const env = await fixture();
  env.DB.failAudit = true;
  let reached = 0;
  const reply = await ask(env, async () => { reached++; return thought(); });
  assert.match((await reply.json()).result.content[0].text, /120 USD/);
  assert.equal(reached, 1);
  assert.ok(env.DB.calls.audit >= 2, 'both primary persistence decisions reached');
  const spooled = rows(env.AUDIT_SPOOL).map(row => JSON.parse(row.event_json));
  assert.deepEqual(spooled.map(event => event.phase), ['start', 'complete']);
  assert.equal(spooled[0].request_id, spooled[1].request_id);
  assert.equal(spooled[0].grant_ref, spooled[1].grant_ref);
  const healthy = await fixture();
  await ask(healthy, async () => thought());
  assert.equal(rows(healthy.DB).length, 2, 'healthy primary control');
  assert.equal(rows(healthy.AUDIT_SPOOL).length, 0);
});

test('concurrent appenders have contiguous unique order and stable request/grant references', async () => {
  const env = await fixture();
  const { recordAuditEvent, verifyAuditChain, auditCheckpoint } = core();
  const requests = Array.from({ length: 24 }, uuid);
  await Promise.all(requests.map(requestId => recordAuditEvent(env, {
    kind: 'tool', phase: 'start', outcome: 'unknown', tool: 'search', requestId, grant: 'fixture-grant',
  })));
  const events = rows(env.DB);
  assert.deepEqual(events.map(row => row.sequence), requests.map((_, i) => i + 1));
  assert.equal(new Set(events.map(row => JSON.parse(row.event_json).request_id)).size, 24);
  assert.equal(new Set(events.map(row => JSON.parse(row.event_json).grant_ref)).size, 1);
  assert.equal((await verifyAuditChain(env, events, await auditCheckpoint(env))).ok, true);
});

test('tamper, reorder and suffix truncation fail against a retained authenticated checkpoint', async () => {
  const env = await fixture();
  const { recordAuditEvent, auditCheckpoint, verifyAuditChain } = core();
  for (let i = 0; i < 4; i++) await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'success' });
  const intact = rows(env.DB);
  const checkpoint = structuredClone(await auditCheckpoint(env));
  assert.equal((await verifyAuditChain(env, intact, checkpoint)).ok, true);
  const edited = structuredClone(intact);
  edited[1].event_json = edited[1].event_json.replace('success', 'failure');
  for (const altered of [edited, [intact[1], intact[0], ...intact.slice(2)], intact.slice(0, -1)]) {
    const checked = await verifyAuditChain(env, altered, checkpoint);
    assert.equal(checked.ok, false);
    assert.ok(checked.checked > 0, 'validator reached authenticated chain decision');
  }
  const forged = { ...checkpoint, sequence: 1, hash: intact[0].event_hash };
  assert.equal((await verifyAuditChain(env, intact.slice(0, 1), forged)).ok, false);
  const other = await fixture();
  assert.equal((await verifyAuditChain(other, intact, checkpoint)).ok, false, 'cross-owner checkpoint denied');
});

test('mutation SQL failure rolls back its receipt and checkpoint as well', async () => {
  const env = await fixture();
  const { securityBatch } = core();
  await assert.rejects(securityBatch(env, { kind: 'sensitive_change', action: 'grant_create' }, [
    env.DB.prepare('INSERT INTO table_that_is_absent VALUES (1)'),
  ]));
  assert.ok(env.DB.calls.audit > 0);
  assert.equal(env.DB.calls.rollback, 1);
  assert.equal(rows(env.DB).length, 0);
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM security_audit_checkpoints').get().n, 0);
  await createGrant(env, grantInput());
  assert.equal(rows(env.DB).length, 1, 'green control after rollback');
});

test('spool recovery is idempotent through crash after primary commit but before acknowledgement', async () => {
  const env = await fixture();
  const { recoverAuditSpool, recordAuditEvent } = core();
  env.DB.failAudit = true;
  await recordAuditEvent(env, { kind: 'tool', phase: 'start', outcome: 'unknown', tool: 'search' });
  await recordAuditEvent(env, { kind: 'tool', phase: 'complete', outcome: 'success', tool: 'search' });
  assert.equal(rows(env.AUDIT_SPOOL).length, 2);
  env.DB.failAudit = false;
  env.AUDIT_SPOOL.failAll = true;
  await assert.rejects(recoverAuditSpool(env));
  env.AUDIT_SPOOL.failAll = false;
  // Simulate the precise crash window by refusing only acknowledgement writes.
  const original = env.AUDIT_SPOOL.batch.bind(env.AUDIT_SPOOL);
  env.AUDIT_SPOOL.batch = async () => { throw new Error('fixture_ack_unavailable'); };
  await assert.rejects(recoverAuditSpool(env));
  assert.equal(rows(env.DB).length, 1, 'primary commit decision reached');
  env.AUDIT_SPOOL.batch = original;
  const recovered = await recoverAuditSpool(env);
  assert.equal(recovered.delivered, 2);
  assert.equal(rows(env.DB).length, 2);
  assert.equal((await recoverAuditSpool(env)).delivered, 0);
  assert.equal(rows(env.AUDIT_SPOOL).length, 2, 'protected spool remains append-only');
});

test('receipt allowlist discards content and pseudonymizes references', async () => {
  const env = await fixture();
  const { recordAuditEvent } = core();
  const privateMarker = ['fixture', 'private', 'payload'].join('_');
  await recordAuditEvent(env, { kind: 'consent', phase: 'complete', outcome: 'denied',
    grant: privateMarker, actor: privateMarker, prompt: privateMarker, answer: privateMarker,
    title: privateMarker, error: privateMarker, account: privateMarker, credential: privateMarker });
  const stored = JSON.stringify(rows(env.DB));
  assert.equal(stored.includes(privateMarker), false);
  const event = JSON.parse(rows(env.DB)[0].event_json);
  assert.match(event.grant_ref, /^[0-9a-f]{64}$/);
  assert.notEqual(event.grant_ref, event.actor_ref, 'reference domains are separated');
  assert.equal(event.occurred_at, FIXED_TIME);
  const writes = env.DB.calls.audit;
  await assert.rejects(recordAuditEvent(env, { kind: privateMarker, phase: 'complete', outcome: 'success' }));
  assert.equal(env.DB.calls.audit, writes, 'unrecognized event kind cannot become a content channel');
});

test('start without a completion remains unknown, never successful', async () => {
  const env = await fixture();
  const { recordAuditEvent, auditCallOutcomes } = core();
  const requestId = uuid();
  await recordAuditEvent(env, { kind: 'tool', phase: 'start', outcome: 'unknown', requestId, tool: 'fetch' });
  assert.deepEqual(auditCallOutcomes(rows(env.DB)), [{ request_id: requestId, outcome: 'unknown' }]);
  await recordAuditEvent(env, { kind: 'tool', phase: 'complete', outcome: 'success', requestId, tool: 'fetch' });
  assert.deepEqual(auditCallOutcomes(rows(env.DB)), [{ request_id: requestId, outcome: 'success' }]);
});

test('total durable-path loss is explicit while an available supported answer survives', async () => {
  const env = await fixture();
  env.DB.failAudit = true;
  env.AUDIT_SPOOL.failAudit = true;
  let reached = 0;
  const reply = await ask(env, async () => { reached++; return thought(); });
  assert.equal(reached, 1);
  assert.match((await reply.json()).result.content[0].text, /120 USD/);
  assert.equal(reply.headers.get('X-Brain-Audit-Status'), 'unavailable');
  assert.ok(env.DB.calls.audit > 0 && env.AUDIT_SPOOL.calls.audit > 0);
  assert.equal(rows(env.DB).length + rows(env.AUDIT_SPOOL).length, 0);
  const healthy = await fixture();
  const control = await ask(healthy, async () => thought());
  assert.match((await control.json()).result.content[0].text, /120 USD/);
  assert.equal(control.headers.get('X-Brain-Audit-Status'), null);
  assert.equal(rows(healthy.DB).length, 2);
});

test('disabled pilot preserves existing behavior and needs no audit credentials', async () => {
  const DB = database();
  const env = { DB, STORAGE: 'd1' };
  await createGrant(env, grantInput());
  assert.equal(DB.calls.audit, 0);
  assert.equal(DB.calls.mutation, 1);
  let reached = 0;
  assert.match((await (await ask(env, async () => { reached++; return thought(); })).json()).result.content[0].text, /120 USD/);
  assert.equal(reached, 1);
});

test('other existing security mutations gate on receipt persistence and retain green controls', async () => {
  for (const [label, run] of [
    ['disconnect', env => revokeConnection(env, 'fixture-client')],
    ['signout', env => bumpSessionGeneration(env)],
    ['passkey', env => storePasskey(env, { credentialId: 'fixture-device', jwk: {}, alg: -7, signCount: 0 })],
  ]) {
    const env = await fixture();
    env.DB.sql.prepare(`INSERT INTO oauth_tokens
      (token_hash, client_id, scope, session_generation, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run('fixture-token-hash', 'fixture-client', 'librarian', 1, FIXED_TIME, FIXED_TIME + 1000);
    env.DB.sql.prepare(`INSERT INTO install_state
      (id, client_slug, product_version, schema_version, installed_at) VALUES (1, ?, ?, 75, ?)`)
      .run('fixture', '0.4.36', new Date(FIXED_TIME).toISOString());
    env.DB.failAudit = true;
    const state = () => JSON.stringify(['owner_passkeys', 'oauth_tokens', 'install_state'].map(table => env.DB.sql.prepare(`SELECT * FROM ${table}`).all()));
    const before = state();
    await assert.rejects(run(env), label);
    assert.ok(env.DB.calls.audit > 0, `${label}: audit decision reached`);
    assert.equal(state(), before);
    env.DB.failAudit = false;
    await run(env);
    assert.equal(rows(env.DB).length, 1, `${label}: green receipt`);
    assert.notEqual(state(), before, `${label}: green control actually changes security state`);
  }
});

test('real router records denied login and a valid login-options control', async () => {
  const env = await fixture();
  const post = (path, body) => worker.fetch(new Request(new URL(path, ORIGIN), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Brain-App': '1' }, body: JSON.stringify(body),
  }), env, {});
  const denied = await post('/auth/login/verify', {});
  assert.equal(denied.status, 403);
  const failures = rows(env.DB).map(row => JSON.parse(row.event_json)).filter(event => event.kind === 'login' && event.phase === 'complete');
  assert.equal(failures.length, 1, 'denied route reaches audited outcome');
  assert.equal(failures[0].outcome, 'denied');
  const accepted = await post('/auth/login/options', {});
  assert.equal(accepted.status, 200);
  const events = rows(env.DB).map(row => JSON.parse(row.event_json));
  assert.ok(events.some(event => event.kind === 'login' && event.phase === 'complete' && event.outcome === 'success'));
});

test('real OAuth exchange records atomic code/token mutations and denied replay', async () => {
  const env = await fixture();
  // Token commit is fenced by the stored installation generation. A healthy
  // exchange control must include that real authority row, not its fallback.
  env.DB.sql.prepare(`INSERT INTO install_state
    (id, client_slug, product_version, schema_version, installed_at)
    VALUES (1, 'fixture', '0.4.36', 83, ?)`)
    .run(new Date(FIXED_TIME).toISOString());
  const code = crypto.randomUUID();
  const verifier = ['fixture', 'verifier', 'v'.repeat(48)].join('-');
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  env.DB.sql.prepare(`INSERT INTO oauth_codes
    (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(await sha256Hex(code), 'fixture-client', ORIGIN + '/callback', challenge, 'librarian', 8_640_000_000_000_000);
  const tokenRequest = () => new Request(ORIGIN + '/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'authorization_code', code, code_verifier: verifier,
      client_id: 'fixture-client', redirect_uri: ORIGIN + '/callback' }),
  });
  const exchange = () => worker.fetch(tokenRequest(), env, {});
  env.DB.failAudit = true;
  await assert.rejects(handleToken(env, tokenRequest()));
  assert.ok(env.DB.calls.audit > 0);
  const { audit: attempts, rollback } = env.DB.calls;
  const failure = await exchange();
  assert.ok(env.DB.calls.audit > attempts && env.DB.calls.rollback > rollback, 'HTTP exchange reached the audit fault and rolled back');
  assert.equal(failure.status, 500);
  assert.match(failure.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await failure.json(), { error: 'Internal request failure' });
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM oauth_codes').get().n, 1, 'code not consumed without receipt');
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
  env.DB.failAudit = false;
  assert.equal((await exchange()).status, 200);
  assert.equal((await exchange()).status, 400);
  const events = rows(env.DB).map(row => JSON.parse(row.event_json));
  assert.ok(events.some(event => event.action === 'token_issue'));
  assert.ok(events.some(event => event.kind === 'replay' && event.outcome === 'denied'));
  const issued = events.find(event => event.action === 'token_issue');
  const consumed = events.find(event => event.action === 'code_consume' && event.request_id === issued.request_id);
  assert.ok(consumed, 'same HTTP exchange binds both mutation receipts');
});

test('optional analytics failure cannot erase a durable receipt or the supported answer', async () => {
  const env = await fixture();
  let reached = 0;
  env.AUDIT_ANALYTICS = { writeDataPoint() { reached++; throw new Error('fixture_analytics_unavailable'); } };
  const response = await ask(env, async () => thought());
  assert.match((await response.json()).result.content[0].text, /120 USD/);
  assert.equal(reached, 2);
  assert.equal(rows(env.DB).length, 2);
  env.AUDIT_ANALYTICS = { writeDataPoint() { reached++; } };
  await ask(env, async () => thought());
  assert.equal(reached, 4, 'healthy analytics control');
});

test('missing checkpoint never becomes a newly signed empty history', async () => {
  const env = await fixture();
  const { recordAuditEvent, auditCheckpoint } = core();
  await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'success' });
  assert.equal((await auditCheckpoint(env)).sequence, 1);
  env.DB.sql.exec('DELETE FROM security_audit_checkpoints');
  const reached = env.DB.calls.checkpoint;
  await assert.rejects(auditCheckpoint(env));
  assert.ok(env.DB.calls.checkpoint > reached);
});

test('an authenticated checkpoint in the wrong sequence slot cannot authorize a mutation', async () => {
  const env = await fixture();
  const { recordAuditEvent, auditCheckpoint } = core();
  await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'success' });
  const checkpoint = await auditCheckpoint(env);
  await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'failure' });
  env.DB.sql.prepare('UPDATE security_audit_head SET event_hash = ?').run(checkpoint.hash);
  env.DB.sql.prepare('UPDATE security_audit_checkpoints SET checkpoint_json = ? WHERE sequence = 2').run(JSON.stringify(checkpoint));
  const reached = env.DB.calls.checkpoint;
  await assert.rejects(createGrant(env, grantInput()));
  assert.ok(env.DB.calls.checkpoint > reached);
  assert.equal(env.DB.calls.mutation, 0);
  const control = await fixture();
  await createGrant(control, grantInput());
  assert.equal(control.DB.calls.mutation, 1);
});

test('recovery tolerates concurrent spool append and defers it to the next prefix', async () => {
  const env = await fixture();
  const { recordAuditEvent, recoverAuditSpool } = core();
  env.DB.failAudit = true;
  await recordAuditEvent(env, { kind: 'tool', phase: 'start', outcome: 'unknown', tool: 'fetch' });
  env.DB.failAudit = false;
  let reached = 0;
  env.AUDIT_SPOOL.beforeAll = async () => {
    reached++;
    env.DB.failAudit = true;
    await recordAuditEvent(env, { kind: 'tool', phase: 'complete', outcome: 'success', tool: 'fetch' });
    env.DB.failAudit = false;
  };
  assert.equal((await recoverAuditSpool(env)).delivered, 1);
  assert.equal(reached, 1);
  assert.equal(rows(env.DB).length, 1);
  assert.equal((await recoverAuditSpool(env)).delivered, 1, 'healthy next prefix control');
  assert.equal(rows(env.DB).length, 2);
});

test('real passkey login produces a bound successful outcome and denied replay', async () => {
  const env = await fixture();
  const { pair, credentialId } = await makeCredential({ rpId: new URL(ORIGIN).hostname });
  await storePasskey(env, { credentialId, jwk: await crypto.subtle.exportKey('jwk', pair.publicKey), alg: -7, signCount: 0 });
  const post = (path, body) => worker.fetch(new Request(ORIGIN + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Brain-App': '1' }, body: JSON.stringify(body),
  }), env, {});
  const options = await (await post('/auth/login/options', {})).json();
  const assertion = await signAssertion({ pair, rpId: new URL(ORIGIN).hostname, origin: ORIGIN, challenge: options.challenge, counter: 1 });
  const payload = { credentialId, ...assertion };
  const signedIn = await post('/auth/login/verify', payload);
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.headers.has('Set-Cookie'));
  const replay = await post('/auth/login/verify', payload);
  assert.equal(replay.status, 403);
  assert.equal(replay.headers.has('Set-Cookie'), false);
  const events = rows(env.DB).map(row => JSON.parse(row.event_json));
  const used = events.find(event => event.action === 'passkey_use');
  assert.ok(used, 'actual passkey mutation reached');
  assert.ok(events.some(event => event.request_id === used.request_id && event.kind === 'login' && event.phase === 'complete' && event.outcome === 'success'));
  assert.ok(events.some(event => event.kind === 'login' && event.phase === 'complete' && event.outcome === 'denied'));
  const signout = await worker.fetch(new Request(ORIGIN + '/api/app/signout', {
    method: 'POST', headers: { 'X-Brain-App': '1', Cookie: signedIn.headers.get('Set-Cookie').split(';')[0] },
  }), env, {});
  assert.equal(signout.status, 200);
  assert.ok(rows(env.DB).map(row => JSON.parse(row.event_json)).some(event => event.kind === 'disconnect' && event.phase === 'complete' && event.outcome === 'success'));
});

test('real router records a body-limit decision and a healthy ceremony control', async () => {
  const env = await fixture();
  const post = body => worker.fetch(new Request(ORIGIN + '/auth/login/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Brain-App': '1' }, body,
  }), env, {});
  const blocked = await post(JSON.stringify({ padding: 'x'.repeat(70_000) }));
  assert.equal(blocked.status, 413, 'real body guard decision reached');
  const events = rows(env.DB).map(row => JSON.parse(row.event_json));
  assert.ok(events.some(event => event.kind === 'limit' && event.action === 'body_limit' && event.outcome === 'denied'));
  assert.ok(events.some(event => event.kind === 'login' && event.phase === 'complete' && event.outcome === 'denied'));
  assert.equal(env.DB.sql.prepare('SELECT count(*) AS n FROM auth_challenges').get().n, 0);
  const control = await post('{}');
  assert.equal(control.status, 403, 'valid-size body reaches the real ceremony');
  assert.ok(rows(env.DB).map(row => JSON.parse(row.event_json)).some(event => event.kind === 'login' && event.phase === 'start'));
});

test('audit acceptance suite is registered in the full host chain without changing legacy commands', () => {
  const command = 'node --test worker/test/security-audit.test.mjs';
  assert.equal(TEST_COMMANDS.filter(value => value === command).length, 1);
  assert.equal(POST_LAUNCHER_TEST_COMMANDS.filter(value => value === command).length, 1);
});

test('disabled audit preserves single-statement passkey storage without a batch dependency', async () => {
  const DB = database();
  DB.batch = undefined;
  await storePasskey({ DB }, { credentialId: 'fixture-device', jwk: {}, alg: -7, signCount: 0 });
  assert.equal(DB.sql.prepare('SELECT count(*) AS n FROM owner_passkeys').get().n, 1);
  assert.equal(DB.calls.audit, 0);
});

test('pending optional analytics never holds the durable receipt or answer open', async () => {
  const env = await fixture();
  const { recordAuditEvent } = core();
  let reached;
  const decision = new Promise(resolve => { reached = resolve; });
  let release;
  const analytics = new Promise(resolve => { release = resolve; });
  env.AUDIT_ANALYTICS = { writeDataPoint() { reached(); return analytics; } };
  let returned = false;
  const writing = recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'success' }).then(() => { returned = true; });
  await decision;
  await new Promise(setImmediate);
  try {
    assert.equal(returned, true, 'analytics decision reached, durable receipt returns while optional work is pending');
    assert.equal(rows(env.DB).length, 1);
  } finally { release(); await writing; }
  env.AUDIT_ANALYTICS = { writeDataPoint() {} };
  const response = await ask(env, async () => thought());
  assert.match((await response.json()).result.content[0].text, /120 USD/);
});

test('selected recovery data restores authenticated history and accepts the next atomic append', async () => {
  const env = await fixture();
  const { recordAuditEvent, auditCheckpoint, verifyAuditChain } = core();
  await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'success' });
  await recordAuditEvent(env, { kind: 'login', phase: 'complete', outcome: 'failure' });
  const retained = await auditCheckpoint(env);
  const target = database();
  const selected = recoveryExportTables([{ version: 81 }]);
  assert.ok(selected.includes('documents'), 'nonempty recovery plan reached');
  target.sql.exec(recoveryBoundarySeedResetSql([{ version: 81 }]));
  const tables = ['security_audit_head', 'security_audit_events', 'security_audit_checkpoints', 'security_audit_spool_deliveries'];
  for (const table of tables) {
    assert.ok(selected.includes(table), 'actual selector retains ' + table);
    // SQL exports need not sort rows. Restoring historical rows is distinct
    // from admitting a new live append and must preserve the recorded head.
    for (const row of env.DB.sql.prepare(`SELECT * FROM ${table}`).all().reverse()) {
      const values = Object.values(row);
      target.sql.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(',')})`).run(...values);
    }
  }
  assert.equal((await verifyAuditChain({ ...env, DB: target }, rows(target), retained)).ok, true);
  assert.deepEqual(await auditCheckpoint({ ...env, DB: target }), retained);
  await createGrant({ ...env, DB: target }, grantInput());
  assert.equal(rows(target).at(-1).sequence, 3);
  assert.equal(target.calls.mutation, 1, 'restored audit admits a real green mutation');
  assert.equal(target.sql.prepare('SELECT count(*) AS n FROM security_audit_append_guard').get().n, 0);
});
