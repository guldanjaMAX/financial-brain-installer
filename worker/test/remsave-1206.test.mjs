// Remote save consent acceptance probes. Synthetic data, real routes and SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { splitStatements, runRestartSafeMigrationStatements } from '../../brain.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';

const ORIGIN = 'https://brain.invalid';
const RESOURCE = ORIGIN + '/mcp';
const CALLBACK = 'https://assistant.invalid/callback';
const START = Date.parse('2026-12-06T12:00:00Z');
const hash = value => createHash('sha256').update(value).digest('hex');
globalThis.fetch = async () => { throw new Error('offline probe forbids external transport'); };

async function setup(t, { renewal = true, audit = false, migrationThrough } = {}) {
  const f = await createProductFixture({ migrationThrough });
  t.after(() => f.close());
  if (renewal) f.env.CONNECTOR_RENEWAL_PILOT = '1';
  f.env.OAUTH_CLOCK = { now: () => START };
  if (audit) {
    f.env.AUDIT_ENABLED = '1';
    f.env.AUDIT_CLOCK = () => START;
    f.env.AUDIT_SIGNING_KEY = await crypto.subtle.generateKey(
      { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
    f.env.AUDIT_LOG_ID = '11111111-1111-4111-8111-111111111111';
    f.env.AUDIT_KEY_ID = '22222222-2222-4222-8222-222222222222';
  }
  const credential = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', credential.pair.publicKey);
  f.raw(`INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at)
    VALUES (?,?,-7,0,'Owner device',?)`, credential.credentialId, JSON.stringify(jwk), START);
  f.owner = () => f.ownerHeaders({ credentialId: credential.credentialId });
  let decisions = 0;
  f.env.OAUTH_DECISION = () => { decisions++; };
  f.page = async (scope = 'librarian offline_access') => {
    const registered = await f.post('/oauth/register', {
      client_name: 'Synthetic connector', redirect_uris: [CALLBACK],
    });
    assert.equal(registered.status, 201, 'registration route reached');
    const client = (await registered.json()).client_id;
    const verifier = randomBytes(48).toString('base64url');
    const params = new URLSearchParams({ client_id: client, redirect_uri: CALLBACK,
      response_type: 'code', scope, resource: RESOURCE,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256' });
    const before = f.seen.sql.length;
    const response = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + params), f.env, { waitUntil() {} });
    assert.ok(f.seen.sql.slice(before).some(sql => /oauth_clients/.test(sql)), 'authorization validator reached');
    const html = await response.text();
    const literal = html.match(/const q = ("(?:[^"\\]|\\.)*");/);
    return { response, html, client, verifier, params: literal ? new URLSearchParams(JSON.parse(literal[1])) : params };
  };
  f.decision = async (page, body, params = page.params) => {
    const before = decisions;
    const response = await f.post('/oauth/authorize/decision?' + params, body, await f.owner());
    assert.ok(decisions > before, 'real approval decision reached');
    return response;
  };
  f.options = async (page, save) => {
    const options = await f.decision(page, { action: 'options', ...(save ? { save_notes: true } : {}) });
    assert.equal(options.status, 200, 'matching owner consent options control');
    const data = await options.json();
    const params = new URLSearchParams(page.params);
    params.set('consent_intent', data.consent_intent);
    return { params, body: { assertion: { credentialId: credential.credentialId, ...await signAssertion({
        pair: credential.pair, rpId: 'brain.invalid', origin: ORIGIN,
        challenge: data.challenge, uv: true,
        counter: f.first('SELECT sign_count FROM owner_passkeys WHERE credential_id=?', credential.credentialId).sign_count + 1,
      }) } } };
  };
  f.approve = async (page, { save = false } = {}) => {
    const choice = renewal ? await f.options(page, save) : { body: save ? { save_notes: true } : {} };
    const response = await f.decision(page, choice.body, choice.params);
    assert.equal(response.status, 200, 'matching owner approval control');
    const code = new URL((await response.json()).redirect).searchParams.get('code');
    const exchanged = await f.post('/oauth/token', { grant_type: 'authorization_code',
      code, client_id: page.client, redirect_uri: CALLBACK, code_verifier: page.verifier, resource: RESOURCE });
    assert.equal(exchanged.status, 200, 'real code exchange reached');
    const token = await exchanged.json();
    assert.ok(token.access_token, 'usable token control');
    return token;
  };
  f.mcp = async (token, method, params) => {
    const before = f.seen.sql.length;
    const response = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method, params },
      { Authorization: 'Bearer ' + token.access_token });
    assert.ok(f.seen.sql.slice(before).some(sql => /oauth_tokens/.test(sql)), 'MCP admission reached');
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  return f;
}

test('unchecked owner consent remains librarian and exposes no remember tool', async t => {
  const f = await setup(t), page = await f.page();
  assert.equal(page.response.status, 200);
  const token = await f.approve(page);
  assert.equal(token.scope, 'librarian offline_access');
  const tools = (await f.mcp(token, 'tools/list')).tools;
  assert.ok(tools.some(tool => tool.name === 'fetch'), 'nonempty permitted catalog reached');
  assert.equal(tools.some(tool => tool.name === 'remember'), false);
});

test('consent page offers the requested default-off owner save choice', async t => {
  const f = await setup(t), page = await f.page();
  assert.equal(page.response.status, 200, 'real rendered consent page reached');
  const inputs = page.html.match(/<input\b[^>]*type=["']checkbox["'][^>]*>/gi) || [];
  assert.equal(inputs.length, 1, 'one explicit owner choice is required');
  assert.doesNotMatch(inputs[0], /\bchecked\b/);
  assert.match(page.html, /Let this app save notes to my Brain \(each save still asks you first\)/);
});

test('renewal authorization accepts contributor requests but defaults the actual grant to librarian', async t => {
  const f = await setup(t), page = await f.page('structured-contributor offline_access');
  assert.equal(page.response.status, 200, 'client request must still reach owner choice');
  const token = await f.approve(page);
  assert.equal(token.scope, 'librarian offline_access');
});

test('legacy client scope alone cannot select the write-enabled profile', async t => {
  const f = await setup(t, { renewal: false }), page = await f.page('structured-contributor');
  assert.equal(page.response.status, 200);
  const token = await f.approve(page);
  assert.ok(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n > 0, 'token issuance decision reached');
  assert.equal(token.scope, 'librarian', 'no owner save checkbox was submitted');
});

test('0096 preserves existing bindings and permits only the two immutable permission profiles', async t => {
  const f = await setup(t, { migrationThrough: 95 }), page = await f.page();
  const reader = await f.approve(page);
  const tables = ['connector_consent_intents', 'connector_grants', 'connector_code_grants',
    'connector_token_grants', 'oauth_refresh_families', 'oauth_refresh_tokens'];
  const snapshot = () => tables.map(table => f.rows('SELECT * FROM ' + table));
  const previous = snapshot();
  const migration = new URL('../../migrations/d1/0096_connector_save_consent.sql', import.meta.url);
  const statements = splitStatements(readFileSync(migration, 'utf8'));
  const query = async sql => ({ results: f.rows(sql) });
  const migrate = () => runRestartSafeMigrationStatements(statements, query, {
    migrationName: '0096_connector_save_consent',
  });
  assert.ok(previous.every(rows => rows.length > 0), 'the old grant has live code, token, and renewal bindings');
  f.raw(statements[0]);
  f.raw(statements[1]);
  await migrate(); // Resume immediately after the first column drop.
  assert.deepEqual(snapshot(), previous);
  assert.deepEqual(f.rows('PRAGMA foreign_key_check'), []);
  const renewed = await f.post('/oauth/token', { grant_type: 'refresh_token', client_id: page.client,
    refresh_token: reader.refresh_token, resource: RESOURCE });
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).scope, 'librarian offline_access');
  const writer = await f.approve(await f.page(), { save: true });
  assert.equal(writer.scope, 'structured-contributor offline_access');
  const after = snapshot();
  await migrate();
  assert.deepEqual(snapshot(), after, 'replaying the completed migration retains contributor rows');
  for (const table of ['connector_consent_intents', 'connector_grants']) {
    const contributor = f.first(`SELECT * FROM ${table} WHERE scope='structured-contributor'`);
    assert.ok(contributor, 'owner opt-in stored a real contributor snapshot');
    assert.throws(() => f.raw(`UPDATE ${table} SET scope='librarian' WHERE scope='structured-contributor'`), /immutable/);
    const row = { ...contributor, scope: 'technician' };
    row.intent_id = randomBytes(24).toString('hex');
    if (table === 'connector_consent_intents') row.intent_hash = hash(row.intent_id);
    if (table === 'connector_grants') row.grant_id = randomBytes(24).toString('hex');
    const keys = Object.keys(row);
    let attempted = 0;
    assert.throws(() => {
      attempted++;
      f.raw(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(key => row[key]));
    }, /CHECK constraint failed: scope IN/);
    assert.equal(attempted, 1, 'actual SQLite insert reached the scope constraint');
  }
});

test('librarian renewal preserves its profile and rejects a requested upgrade', async t => {
  const f = await setup(t), page = await f.page(), token = await f.approve(page);
  const payload = { grant_type: 'refresh_token', client_id: page.client,
    refresh_token: token.refresh_token, resource: RESOURCE };
  const before = f.seen.sql.length;
  const upgrade = await f.post('/oauth/token', { ...payload, scope: 'structured-contributor offline_access' });
  assert.ok(f.seen.sql.slice(before).some(sql => /oauth_refresh_tokens/.test(sql)), 'refresh validator reached');
  assert.equal(upgrade.status, 400);
  const renewed = await f.post('/oauth/token', payload);
  assert.equal(renewed.status, 200);
  const next = await renewed.json();
  assert.equal(next.scope, 'librarian offline_access');
  assert.equal((await f.mcp(next, 'tools/list')).tools.some(tool => tool.name === 'remember'), false);
});

test('an owner-approved save grant is audited and visible in Connected AI', async t => {
  const f = await setup(t, { renewal: false, audit: true });
  const page = await f.page('librarian');
  await f.approve(page, { save: true });
  assert.equal(f.first('SELECT scope FROM oauth_tokens').scope, 'structured-contributor', 'real write grant issued');
  const audit = f.rows('SELECT event_json FROM security_audit_events').map(row => JSON.parse(row.event_json));
  assert.ok(audit.some(event => event.kind === 'consent' && event.action === 'consent_approve' &&
    event.outcome === 'committed' && event.grant_ref && event.actor_ref), 'security commit reached');
  const me = await f.post('/api/app/me', {}, await f.owner());
  assert.equal(me.status, 200);
  const connection = (await me.json()).connections.find(item => item.client_id === page.client);
  assert.equal(connection?.can_write, true);
  assert.deepEqual(connection.profiles, ['structured-contributor']);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM owner_mail_outbox').n, 0);
});

test('a checked consent retains remember after renewal and audits the approved write', async t => {
  const f = await setup(t, { audit: true });
  const page = await f.page();
  const unchecked = await f.options(page, false);
  const checked = await f.options(page, true);
  assert.notEqual(checked.params.get('consent_intent'), unchecked.params.get('consent_intent'));
  assert.equal((await f.decision(page, unchecked.body, checked.params)).status, 403, 'a reader challenge cannot approve save access');
  assert.equal((await f.decision(page, unchecked.body, unchecked.params)).status, 409, 'the replaced intent cannot be approved');
  const original = await f.approve({ ...page, params: checked.params }, { save: true });
  assert.equal(original.scope, 'structured-contributor offline_access');
  const refresh = await f.post('/oauth/token', { grant_type: 'refresh_token', client_id: page.client,
    refresh_token: original.refresh_token, resource: RESOURCE, scope: original.scope });
  assert.equal(refresh.status, 200);
  const token = await refresh.json();
  assert.equal(token.scope, original.scope);
  const tools = (await f.mcp(token, 'tools/list')).tools;
  const remember = tools.find(tool => tool.name === 'remember');
  assert.match(remember?.description, /receive the current user's approval for every write call/);
  const result = await f.mcp(token, 'tools/call', { name: 'remember', arguments: {
    records: [{ title: 'Synthetic weekly preference',
      body: 'The owner directly requested a concise weekly recap on Friday.',
      confidence: 'verified', verification: 'The owner explicitly approved this exact synthetic note.' }],
  } });
  assert.notEqual(result.isError, true);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.confirmed_count, 1);
  const stored = f.first('SELECT doc_uid FROM documents WHERE doc_uid=?', receipt.confirmed[0].doc_uid);
  assert.equal(stored?.doc_uid, receipt.confirmed[0].doc_uid);
  const audit = f.rows('SELECT event_json FROM security_audit_events').map(row => JSON.parse(row.event_json));
  assert.ok(audit.some(event => event.kind === 'consent' && event.action === 'consent_approve' && event.outcome === 'committed'));
  assert.ok(audit.some(event => event.kind === 'tool' && event.tool === 'remember' && event.phase === 'complete' && event.outcome === 'success'));
});
