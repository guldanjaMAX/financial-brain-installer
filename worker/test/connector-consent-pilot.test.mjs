import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';
import { cleanupPublicAuthState } from '../src/lib/public-request-guard.js';
import { moneyGuideFor } from '../src/lib/money-query-contract.js';

const ORIGIN = 'https://brain.invalid';
const CALLBACK = 'https://assistant.invalid/callback';
const NOW = Date.parse('2026-11-29T12:00:00Z');
const TOOLS = ['ask', 'search', 'fetch', 'brain_money_overview', 'brain_money_guide', 'brain_money_query', 'send_help_note', 'conversations'];
const hash = value => createHash('sha256').update(value).digest('hex');
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
let blockedNetworkCalls = 0;
beforeEach(() => {
  Date.now = () => NOW;
  blockedNetworkCalls = 0;
  globalThis.fetch = async () => { blockedNetworkCalls++; throw new Error('offline fixture attempted network'); };
});
afterEach(() => {
  Date.now = originalNow; globalThis.fetch = originalFetch;
  assert.equal(blockedNetworkCalls, 0, 'no provider fetch was attempted');
});

test('pilot regression participates in the existing ordered test chain', async () => {
  const { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS } = await import('../../scripts/run-test-chain.mjs');
  const command = 'node --test worker/test/connector-consent-pilot.test.mjs';
  assert.equal(TEST_COMMANDS.filter(value => value === command).length, 1);
  assert.equal(POST_LAUNCHER_TEST_COMMANDS.filter(value => value === command).length, 1);
});

test('new consent migration resumes at every statement without changing existing state', async () => {
  const source = readFileSync(new URL('../../migrations/d1/0076_connector_consent.sql', import.meta.url), 'utf8');
  for (let stop = 0; stop <= 6; stop++) {
    const f = await createProductFixture({ migrationThrough: 75 });
    try {
      const statements = f.splitStatements(source);
      assert.equal(statements.length, 6);
      for (const statement of statements.slice(0, stop)) f.sqlite.exec(statement);
      for (const statement of statements) f.sqlite.exec(statement);
      for (const statement of statements) f.sqlite.exec(statement);
      assert.equal(f.first("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'connector_%'").n, 4);
      assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    } finally { f.close(); }
  }
});

async function fixtureFor(t, pilot = true) {
  const f = await createProductFixture({ env: pilot ? { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } : {} });
  t.after(() => f.close());
  const credential = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', credential.pair.publicKey);
  f.raw(`INSERT INTO owner_passkeys
    (credential_id, public_key_jwk, alg, sign_count, nickname, created_at)
    VALUES (?, ?, -7, 0, 'Owner device', ?)`, credential.credentialId, JSON.stringify(jwk), NOW);
  f.headers = await f.ownerHeaders({ credentialId: credential.credentialId });
  f.credential = credential;
  return f;
}

async function page(f, changes = {}) {
  const registered = await (await f.post('/oauth/register', {
    client_name: 'Assistant', redirect_uris: [CALLBACK],
  })).json();
  assert.ok(registered.client_id, 'registration control reached');
  const verifier = 'v'.repeat(64);
  const params = new URLSearchParams({
    client_id: registered.client_id, redirect_uri: CALLBACK, response_type: 'code',
    scope: 'librarian', resource: ORIGIN + '/mcp', state: 'fixture-state',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...changes,
  });
  const response = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + params), f.env, {});
  const html = await response.text();
  if (response.status !== 200) return { response, html, params, verifier };
  const literal = html.match(/const q = ("(?:[^"\\]|\\.)*");/);
  assert.ok(literal, 'real page emits the decision query');
  return { response, html, params: new URLSearchParams(JSON.parse(literal[1])), verifier };
}

const decide = (f, p, body = {}, headers = f.headers) =>
  f.post('/oauth/authorize/decision?' + p.params, body, headers);
const decisions = f => f.seen.sql.filter(sql => /FROM connector_consent_intents/.test(sql)).length;
const active = f => f.first('SELECT COUNT(*) AS n FROM connector_grants').n;

async function signed(f, p, { credential = f.credential, uv = true, counter = 1 } = {}) {
  const response = await decide(f, p, { action: 'options' });
  const options = await response.json();
  assert.equal(response.status, 200, 'fresh challenge decision reached');
  assert.ok(options.challenge, 'fresh challenge returned');
  return { credentialId: credential.credentialId, ...await signAssertion({
    pair: credential.pair, rpId: 'brain.invalid', challenge: options.challenge,
    origin: ORIGIN, counter, uv,
  }) };
}

async function connect(f) {
  const p = await page(f);
  assert.equal(p.response.status, 200);
  const assertion = await signed(f, p);
  const approved = await decide(f, p, { assertion });
  const result = await approved.json();
  assert.equal(approved.status, 200, 'matching owner assertion is the green control');
  const code = new URL(result.redirect).searchParams.get('code');
  assert.ok(code);
  const tokenResponse = await f.post('/oauth/token', {
    grant_type: 'authorization_code', code, client_id: p.params.get('client_id'),
    redirect_uri: CALLBACK, code_verifier: p.verifier, resource: ORIGIN + '/mcp',
  });
  const token = await tokenResponse.json();
  assert.equal(tokenResponse.status, 200, 'real token exchange control');
  return { p, assertion, token: token.access_token };
}

const mcp = (f, token, method, params = {}) => f.post('/mcp',
  { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer ' + token });

test('pilot warm session reaches consent validation but cannot activate a grant', async t => {
  const f = await fixtureFor(t);
  const p = await page(f);
  const before = decisions(f);
  const response = await decide(f, p);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'fresh_consent_required');
  assert.ok(decisions(f) > before, 'consent validator reached');
  assert.equal(active(f), 0);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 0);
  await connect(f);
  assert.equal(active(f), 1, 'matching fresh assertion succeeds');
});

test('displayed immutable intent activates exactly once with the six reader permissions', async t => {
  const f = await fixtureFor(t);
  const { p, assertion, token } = await connect(f);
  const grant = f.first('SELECT * FROM connector_grants');
  assert.equal(grant.owner_id, 'primary');
  assert.equal(grant.client_id, p.params.get('client_id'));
  assert.equal(grant.redirect_uri, CALLBACK);
  assert.equal(grant.resource, ORIGIN + '/mcp');
  assert.equal(grant.scope, 'librarian');
  assert.equal(grant.authorization_epoch, 1);
  assert.deepEqual(JSON.parse(grant.tools_json), TOOLS);
  assert.deepEqual(JSON.parse(grant.boundaries_json), { sources: 'all', categories: 'all', accounts: 'all', mode: 'read-only' });
  for (const value of [CALLBACK, ORIGIN + '/mcp', ...TOOLS, new Date(grant.expires_at).toISOString()]) {
    assert.ok(p.html.includes(value), 'exact approved permission is displayed');
  }
  assert.equal(active(f), 1);
  const before = decisions(f);
  assert.equal((await decide(f, p, { assertion })).status, 409);
  assert.ok(decisions(f) > before, 'replay validator reached');
  assert.equal(active(f), 1);
  assert.equal((await mcp(f, token, 'ping')).status, 200);
  assert.throws(() => f.raw("UPDATE connector_grants SET scope = 'technician'"), /immutable/);
  assert.throws(() => f.raw("UPDATE connector_consent_intents SET resource = 'https://other.invalid/mcp'"), /immutable/);
});

for (const [field, value] of [
  ['client_id', 'swapped-client'], ['redirect_uri', 'https://other.invalid/callback'],
  ['resource', 'https://other.invalid/mcp'], ['scope', 'structured-contributor'],
  ['state', 'swapped-state'], ['code_challenge', 'x'.repeat(43)],
]) {
  test('signed intent rejects swapped ' + field + ' and retains a valid control', async t => {
    const f = await fixtureFor(t);
    const p = await page(f);
    const assertion = await signed(f, p);
    const swapped = { ...p, params: new URLSearchParams(p.params) };
    swapped.params.set(field, value);
    const before = decisions(f);
    assert.equal((await decide(f, swapped, { assertion })).status, 403);
    assert.ok(decisions(f) > before, 'intent validator reached');
    assert.equal(active(f), 0);
    assert.equal((await decide(f, p, { assertion })).status, 200, 'unmodified intent remains usable');
    assert.equal(active(f), 1);
  });
}

for (const arm of ['expired', 'expired-challenge', 'cancelled', 'restricted', 'no-uv', 'invalid-signature', 'foreign-intent', 'counter-regressed']) {
  test('fresh consent rejects ' + arm + ' after reaching validation, then green control connects', async t => {
    const f = await fixtureFor(t);
    const p = await page(f);
    const assertion = await signed(f, p, { uv: arm !== 'no-uv' });
    let target = p;
    if (arm === 'expired') Date.now = () => NOW + 121_000;
    if (arm === 'expired-challenge') f.raw('UPDATE auth_challenges SET expires_at = ?', NOW - 1);
    if (arm === 'cancelled') assert.equal((await decide(f, p, { action: 'cancel' })).status, 200);
    if (arm === 'restricted') f.raw('UPDATE owner_passkeys SET grant_id = ? WHERE credential_id = ?', 'restricted', f.credential.credentialId);
    if (arm === 'invalid-signature') assertion.signature = 'AA';
    if (arm === 'counter-regressed') f.raw('UPDATE owner_passkeys SET sign_count = 2 WHERE credential_id = ?', f.credential.credentialId);
    if (arm === 'foreign-intent') target = await page(f);
    const before = decisions(f);
    const response = await decide(f, target, { assertion });
    assert.ok([401, 403, 409, 410].includes(response.status));
    assert.ok(decisions(f) > before, 'consent validator reached');
    assert.equal(active(f), 0);
    Date.now = () => NOW;
    if (arm === 'restricted') f.raw('UPDATE owner_passkeys SET grant_id = NULL WHERE credential_id = ?', f.credential.credentialId);
    if (arm === 'counter-regressed') f.raw('UPDATE owner_passkeys SET sign_count = 0 WHERE credential_id = ?', f.credential.credentialId);
    await connect(f);
    assert.equal(active(f), 1);
  });
}

test('pilot denies elevated scopes before creating consent and preserves a reader control', async t => {
  const f = await fixtureFor(t);
  for (const scope of ['technician', 'break-glass', 'owner-assistant', 'librarian technician']) {
    const before = f.seen.sql.length;
    const p = await page(f, { scope });
    assert.equal(p.response.status, 400);
    assert.ok(f.seen.sql.slice(before).some(sql => /FROM oauth_clients/.test(sql)), 'registered client validation reached');
    assert.equal(active(f), 0);
  }
  await connect(f);
  assert.equal(active(f), 1);
});

test('pilot lists seven reader tools and direct write/admin attempts do no corpus or financial writes', async t => {
  const f = await fixtureFor(t);
  const { token } = await connect(f);
  const listed = await (await mcp(f, token, 'tools/list')).json();
  assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), [...TOOLS].sort());
  const initialized = await (await mcp(f, token, 'initialize', {
    protocolVersion: '2025-03-26', profile: 'owner-assistant', scope: 'structured-contributor',
  })).json();
  assert.match(initialized.result.instructions, /librarian profile/);
  const start = f.seen.sql.length;
  for (const name of ['remember', 'diagnose', 'forget', 'delete_preview', 'owner-assistant', 'structured-contributor']) {
    const response = await (await mcp(f, token, 'tools/call', { name, arguments: { confirm: true, profile: 'owner-assistant' } })).json();
    assert.equal(response.error?.code, -32602, 'direct call reaches the approved-tool authorization decision');
    assert.match(response.error.message, /MCP_CONSENT_TOOL_DENIED/);
  }
  for (const path of ['/api/admin/brain/money-query', '/api/admin/health', '/api/ingest']) {
    let authorizationChecks = 0;
    const request = new Request(ORIGIN + path, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'X-Brain-App': '1', 'Content-Type': 'application/json' }, body: '{}' });
    const get = request.headers.get.bind(request.headers);
    request.headers.get = name => {
      if (String(name).toLowerCase() === 'x-admin-key') authorizationChecks++;
      return get(name);
    };
    const response = await f.worker.fetch(request, f.env, {});
    assert.ok([401, 403].includes(response.status), 'real router denies remote admin/write authority');
    assert.ok(authorizationChecks >= 2, 'route authorization reached after the initial timing check');
  }
  assert.ok(f.seen.sql.slice(start).some(sql => /(?:FROM|UPDATE) oauth_tokens/.test(sql)), 'bearer authorization reached');
  assert.equal(f.seen.sql.slice(start).filter(sql => /\b(INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+(documents|chunks|fin_)/i.test(sql)).length, 0);
  // Without a section the guide is its basics part. The stored tables are named in the later parts.
  const guide = async section => {
    const { result } = await (await mcp(f, token, 'tools/call', { name: 'brain_money_guide', ...(section && { arguments: { section } }) })).json();
    assert.notEqual(result.isError, true, `permitted ${section ?? 'default'} guide`);
    return result.content[0].text.split('\nToday is ')[0];
  };
  for (const section of [undefined, 'examples', 'reference'])
    assert.equal(await guide(section), moneyGuideFor({ section: section ?? 'basics' }).split('\nToday is ')[0], 'permitted read control works');
  for (const section of ['examples', 'reference']) assert.ok((await guide(section)).includes('fin_transactions'));
});

test('valid reader controls fetch independent text and return an independent query value', async t => {
  const f = await fixtureFor(t);
  f.raw(`INSERT INTO documents (doc_uid, source, source_id, title, ingested_at, content_hash)
    VALUES ('fixture:one', 'fixture', 'one', 'Record', ?, ?)`, NOW, 'a'.repeat(64));
  f.raw(`INSERT INTO chunks (chunk_uid, doc_uid, chunk_ix, text, source, title)
    VALUES ('fixture:one:0', 'fixture:one', 0, 'The approved amount is 42 units.', 'fixture', 'Record')`);
  const stamp = new Date(NOW).toISOString();
  f.raw(`INSERT INTO fin_entities (entity_slug, legal_name, kind, provenance, basis_state, recorded_at)
    VALUES ('owner-business', 'Owner business', 'business', 'owner_stated', 'confirmed', ?)`, stamp);
  f.raw(`INSERT INTO fin_accounts
    (account_slug, entity_slug, label, account_kind, balance_role, mask, feed_mode, provenance, basis_state, recorded_at)
    VALUES ('operating', 'owner-business', 'Operating', 'checking', 'asset', '1111', 'manual', 'owner_stated', 'confirmed', ?)`, stamp);
  for (const [uid, amount] of [['first', 10050], ['second', 2500]]) f.raw(`INSERT INTO fin_transactions
    (txn_uid, account_slug, posted_on, amount_minor, direction, currency, provenance, basis_state, recorded_at)
    VALUES (?, 'operating', '2026-11-20', ?, 'inflow', 'USD', 'owner_stated', 'confirmed', ?)`, uid, amount, stamp);
  const { token } = await connect(f);
  const fetched = await (await mcp(f, token, 'tools/call', { name: 'fetch', arguments: { id: 'fixture:one' } })).json();
  assert.ok(fetched.result.content[0].text.includes('The approved amount is 42 units.'));
  const queried = await (await mcp(f, token, 'tools/call', {
    name: 'brain_money_query', arguments: { sql: 'SELECT 42 AS approved_value' },
  })).json();
  const value = JSON.parse(queried.result.content[0].text);
  assert.equal(value.rows[0].approved_value, 42);
  assert.ok(f.seen.sql.some(sql => /FROM chunks/.test(sql)), 'document read reached');
  const sql = "SELECT SUM(amount_minor) AS amount_minor FROM fin_transactions WHERE tenant_id='primary' AND account_slug='operating' AND direction='inflow' AND posted_on BETWEEN '2026-11-01' AND '2026-11-29'";
  const money = JSON.parse((await (await mcp(f, token, 'tools/call', {
    name: 'brain_money_query', arguments: { sql },
  })).json()).result.content[0].text);
  assert.equal(money.rows[0].amount_minor, 12550, 'independent two-deposit truth, in minor units');
  const owner = await (await f.post('/api/admin/brain/money-query', { sql }, { 'X-Admin-Key': f.env.ADMIN_KEY })).json();
  assert.deepEqual(money.rows, owner.rows, 'pilot reuses the owner calculator unchanged');
  const { confidence } = money;
  for (const field of ['level', 'percent', 'reasons', 'missing', 'period_end', 'may_only_lower',
    'evidence_percent', 'basis', 'selection_score', 'caveats']) {
    assert.deepEqual(confidence[field], owner.confidence[field], `pilot preserves ${field}`);
  }
  const expandedGaps = confidence.gaps.map(({ reason_index, missing_index, ...gap }) => ({
    ...gap,
    ...(reason_index === undefined ? {} : { why: confidence.reasons[reason_index] }),
    ...(missing_index === undefined ? {} : { missing: confidence.missing[missing_index] }),
  }));
  assert.deepEqual(expandedGaps, owner.confidence.gaps.filter(gap => gap.code !== 'evidence_score'));
  const attemptedWrite = await (await mcp(f, token, 'tools/call', {
    name: 'brain_money_query', arguments: { sql: 'UPDATE fin_transactions SET amount_minor = 0', profile: 'owner-assistant' },
  })).json();
  assert.equal(attemptedWrite.result.isError, true);
  assert.equal(JSON.parse(attemptedWrite.result.content[0].text).code, 'MONEY_QUERY_INVALID', 'SQL write validator reached');
  assert.equal(f.first('SELECT SUM(amount_minor) AS n FROM fin_transactions').n, 12550, 'financial rows remain intact');
  for (const [name, args] of [['search', { query: 'approved amount' }],
    ['ask', { question: 'What does the record say about the approved amount?' }], ['brain_money_overview', {}]]) {
    const read = await (await mcp(f, token, 'tools/call', { name, arguments: args })).json();
    assert.equal(read.result.isError, undefined, 'permitted tool reaches its real reader: ' + name);
    assert.ok(read.result.content[0].text.length > 0);
    if (name === 'search') assert.ok(read.result.content[0].text.includes('fixture:one'), 'independent record is found');
  }
});

test('legacy consent defaults to librarian and preserves local maintenance authority', async t => {
  const f = await fixtureFor(t, false);
  const p = await page(f, { scope: 'structured-contributor' });
  assert.equal(p.response.status, 200);
  assert.ok(!p.params.has('consent_intent'));
  const response = await decide(f, p);
  assert.equal(response.status, 200, 'existing warm-session flow preserved outside pilot');
  assert.equal(f.first('SELECT scope FROM oauth_codes').scope, 'librarian');
  const read = await f.post('/api/admin/brain/money-query', { sql: 'SELECT 42 AS approved_value' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(read.status, 200, 'local owner maintenance authority preserved');
});

test('identical displayed requests get distinct intent challenges even at the same clock instant', async t => {
  const f = await fixtureFor(t);
  const first = await page(f);
  const inbound = new URLSearchParams(first.params);
  inbound.delete('consent_intent');
  const second = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + inbound), f.env, {});
  assert.equal(second.status, 200);
  const html = await second.text();
  const params = new URLSearchParams(JSON.parse(html.match(/const q = ("(?:[^"\\]|\\.)*");/)[1]));
  assert.notEqual(params.get('consent_intent'), first.params.get('consent_intent'));
  const assertion = await signed(f, first);
  const before = decisions(f);
  assert.equal((await decide(f, { params }, { assertion })).status, 403);
  assert.ok(decisions(f) > before, 'separate intent challenge validator reached');
  assert.equal(active(f), 0);
  assert.equal((await decide(f, first, { assertion })).status, 200);
});

test('legacy opaque tokens cannot collide with the pilot token discriminator', async t => {
  const f = await fixtureFor(t, false);
  const token = ['ct_', 'z'.repeat(40)].join('');
  f.raw(`INSERT INTO oauth_tokens
    (token_hash, client_id, scope, session_generation, created_at, expires_at)
    VALUES (?, 'legacy-client', 'technician', 1, ?, ?)`, hash(token), NOW, NOW + 60_000);
  assert.equal((await mcp(f, token, 'ping')).status, 200);
  f.env.BRAIN_CONNECTOR_CONSENT_PILOT = '1';
  assert.equal((await mcp(f, token, 'ping')).status, 200);
});

for (const mode of ['cancel', 'epoch', 'revoke', 'restrict', 'database']) {
  test('atomic activation rechecks ' + mode + ' at the durable decision with a fresh green control', async t => {
    const f = await fixtureFor(t);
    const p = await page(f);
    const assertion = await signed(f, p);
    const device = f.first('SELECT * FROM owner_passkeys WHERE credential_id = ?', f.credential.credentialId);
    const batch = f.env.DB.batch.bind(f.env.DB);
    let reached = 0;
    f.env.DB.batch = async statements => {
      reached++;
      if (mode === 'cancel') f.raw("UPDATE connector_consent_intents SET state = 'cancelled' WHERE intent_id = ?", p.params.get('consent_intent'));
      if (mode === 'epoch') f.raw('UPDATE install_state SET session_generation = 2');
      if (mode === 'revoke') f.raw('DELETE FROM owner_passkeys WHERE credential_id = ?', f.credential.credentialId);
      if (mode === 'restrict') f.raw('UPDATE owner_passkeys SET document_grant_id = ? WHERE credential_id = ?', 'restricted-document', f.credential.credentialId);
      if (mode === 'database') f.control.failOn = /INSERT INTO oauth_codes/;
      return batch(statements);
    };
    const response = await decide(f, p, { assertion });
    assert.ok([409, 503].includes(response.status));
    assert.equal(reached, 1, 'durable consent batch reached');
    assert.equal(active(f), 0);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 0);
    if (mode === 'database') {
      assert.equal(f.first('SELECT state FROM connector_consent_intents WHERE intent_id = ?', p.params.get('consent_intent')).state, 'pending');
      assert.equal(f.first('SELECT sign_count FROM owner_passkeys WHERE credential_id = ?', f.credential.credentialId).sign_count, 0);
      assert.equal(f.first('SELECT COUNT(*) AS n FROM auth_challenges').n, 1, 'failed batch restores the signed challenge');
    }
    f.env.DB.batch = batch;
    f.control.failOn = null;
    f.raw('UPDATE install_state SET session_generation = 1');
    if (mode === 'revoke') f.raw(`INSERT INTO owner_passkeys
      (credential_id, public_key_jwk, alg, sign_count, created_at) VALUES (?, ?, ?, ?, ?)`,
      device.credential_id, device.public_key_jwk, device.alg, device.sign_count, device.created_at);
    if (mode === 'restrict') f.raw('UPDATE owner_passkeys SET document_grant_id = NULL WHERE credential_id = ?', f.credential.credentialId);
    await connect(f);
    assert.equal(active(f), 1);
  });
}

test('concurrent matching approvals serialize to one grant and one code', async t => {
  const f = await fixtureFor(t);
  const p = await page(f);
  const assertion = await signed(f, p);
  const before = decisions(f);
  const responses = await Promise.all([decide(f, p, { assertion }), decide(f, p, { assertion })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.ok(decisions(f) >= before + 2, 'both consent validators reached');
  assert.equal(active(f), 1);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 1);
});

test('a restricted assertion cannot use a separate warm owner session', async t => {
  const f = await fixtureFor(t);
  const restricted = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', restricted.pair.publicKey);
  f.raw(`INSERT INTO owner_passkeys
    (credential_id, public_key_jwk, alg, sign_count, created_at, grant_id)
    VALUES (?, ?, -7, 0, ?, 'restricted')`, restricted.credentialId, JSON.stringify(jwk), NOW);
  const p = await page(f);
  const assertion = await signed(f, p, { credential: restricted });
  const before = decisions(f);
  assert.equal((await decide(f, p, { assertion })).status, 403);
  assert.ok(decisions(f) > before);
  assert.equal(active(f), 0);
  assert.equal((await decide(f, p, { assertion: await signed(f, p) })).status, 200);
});

for (const mode of ['disabled', 'grant-expired', 'epoch', 'scope', 'resource']) {
  test('issued pilot token enforces ' + mode + ' before protected reads', async t => {
    const f = await fixtureFor(t);
    const { token } = await connect(f);
    assert.equal((await mcp(f, token, 'ping')).status, 200, 'live bearer control');
    if (mode === 'disabled') delete f.env.BRAIN_CONNECTOR_CONSENT_PILOT;
    if (mode === 'grant-expired') Date.now = () => NOW + 31 * 86400_000;
    if (mode === 'epoch') f.raw('UPDATE install_state SET session_generation = 2');
    if (mode === 'scope') f.raw("UPDATE oauth_tokens SET scope = 'structured-contributor'");
    const before = f.seen.sql.length;
    const request = new Request((mode === 'resource' ? 'https://other.invalid' : ORIGIN) + '/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id: 'fixture:one' } } }),
    });
    assert.equal((await f.worker.fetch(request, f.env, {})).status, 401);
    assert.ok(f.seen.sql.slice(before).some(sql => /(?:FROM|UPDATE) oauth_tokens/.test(sql)), 'bearer validator reached');
    assert.equal(f.seen.sql.slice(before).filter(sql => /FROM (documents|chunks|fin_)/i.test(sql)).length, 0);
  });
}

test('existing auth cleanup removes expired pilot tokens and retains a live legacy control', async t => {
  const f = await fixtureFor(t);
  f.sqlite.exec('PRAGMA foreign_keys = ON');
  const { token } = await connect(f);
  const legacy = 'l'.repeat(43);
  f.raw(`INSERT INTO oauth_tokens
    (token_hash, client_id, scope, session_generation, created_at, expires_at)
    VALUES (?, 'legacy-client', 'librarian', 1, ?, ?)`, hash(legacy), NOW, NOW + 100 * 86400_000);
  assert.equal((await mcp(f, token, 'ping')).status, 200, 'live pilot control before expiry');
  Date.now = () => NOW + 39 * 86400_000;
  const before = f.seen.sql.length;
  const receipt = await cleanupPublicAuthState(f.env);
  assert.equal(receipt.cleaned.oauth_tokens, 1);
  assert.ok(f.seen.sql.slice(before).some(sql => /DELETE FROM oauth_tokens/.test(sql)), 'existing cleanup decision reached');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM connector_token_grants').n, 0);
  assert.equal((await mcp(f, token, 'ping')).status, 401);
  assert.equal((await mcp(f, legacy, 'ping')).status, 200, 'unrelated unexpired control remains usable');
});
