import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { handleOwnerAuth } from '../src/lib/owner-auth.js';
import { validateConnectorToken } from '../src/lib/oauth.js';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const ORIGIN = 'https://brain.invalid';
const CALLBACK = 'https://assistant.invalid/callback';
let originalFetch, networkCalls = 0;
before(() => {
  mock.method(Date, 'now', () => NOW);
  originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { networkCalls++; throw new Error('offline transport forbidden'); };
});
after(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  assert.equal(networkCalls, 0, 'no network path was entered');
});

async function setup(options = {}) {
  const f = await createProductFixture(options);
  f.env.OAUTH_CLOCK = { now: () => NOW };
  if (options.audit) Object.assign(f.env, {
    AUDIT_ENABLED: '1', AUDIT_SIGNING_KEY: randomBytes(32).toString('hex'),
    AUDIT_LOG_ID: crypto.randomUUID(), AUDIT_KEY_ID: crypto.randomUUID(), AUDIT_CLOCK: () => NOW,
  });
  const owner = await f.ownerHeaders();
  f.owner = async () => {
    const generation = f.first('SELECT session_generation FROM install_state').session_generation;
    const cookie = await f.mintSessionCookie(f.env, generation, {
      credentialId: 'fixture-owner-passkey', now: NOW,
    });
    return { 'X-Brain-App': '1', Cookie: cookie.split(';')[0] };
  };
  f.oldOwner = owner;
  const registered = await f.post('/oauth/register', { client_name: 'Reader', redirect_uris: [CALLBACK] });
  assert.equal(registered.status, 201);
  const client = (await registered.json()).client_id;
  f.approval = async () => {
    const verifier = randomBytes(48).toString('base64url');
    const params = new URLSearchParams({ client_id: client, redirect_uri: CALLBACK, response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', scope: 'librarian' });
    const before = f.seen.sql.length;
    const response = await f.post('/oauth/authorize/decision?' + params, {}, await f.owner());
    assert.ok(f.seen.sql.slice(before).some(sql => /oauth_clients/.test(sql)), 'approval decision reached');
    const body = await response.json();
    return { response, body, payload: { grant_type: 'authorization_code', client_id: client,
      redirect_uri: CALLBACK, code_verifier: verifier,
      code: body.redirect ? new URL(body.redirect).searchParams.get('code') : '' } };
  };
  f.code = async () => {
    const approval = await f.approval();
    assert.equal(approval.response.status, 200, 'fresh approval control');
    assert.ok(approval.payload.code, 'a real authorization code exists');
    return approval.payload;
  };
  f.exchange = async payload => {
    const before = f.seen.sql.length;
    const response = await f.post('/oauth/token', payload);
    assert.ok(f.seen.sql.slice(before).some(sql => /oauth_codes/.test(sql)), 'code-consumption decision reached');
    return { response, body: await response.json() };
  };
  f.live = token => validateConnectorToken(new Request(`${ORIGIN}/mcp`, {
    headers: { Authorization: `Bearer ${token}` },
  }), f.env);
  f.issue = async () => {
    const result = await f.exchange(await f.code());
    assert.equal(result.response.status, 200, 'fresh exchange control');
    assert.ok(result.body.access_token, 'token issued without printing its value');
    assert.ok(await f.live(result.body.access_token), 'real token validator accepts the control');
    return result.body.access_token;
  };
  f.signout = async () => {
    const generation = f.first('SELECT session_generation FROM install_state').session_generation;
    const response = await f.post('/api/app/signout-all', {}, await f.owner());
    assert.equal(response.status, 200);
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, generation + 1,
      'global-signout mutation reached');
  };
  return f;
}

// Pause actual SQL execution or its readback, never a substitute auth path.
function pause(f, pattern, method, { afterExecution = false } = {}) {
  const original = f.DB.prepare.bind(f.DB);
  let reached, release, intercepted = false;
  const ready = new Promise(resolve => { reached = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  f.DB.prepare = sql => {
    const statement = original(sql);
    if (!pattern.test(sql)) return statement;
    const wrap = bound => {
      const execute = bound[method];
      bound[method] = async () => {
        if (intercepted) return execute();
        intercepted = true;
        const result = afterExecution ? await execute() : undefined;
        reached(); await released;
        return afterExecution ? result : execute();
      };
      return bound;
    };
    const bind = statement.bind;
    statement.bind = (...params) => wrap(bind(...params));
    return wrap(statement);
  };
  return { ready, release, get reached() { return intercepted; } };
}

for (const options of [{ migrationThrough: 75 }, {}, { audit: true }]) {
  test(`global signout invalidates outstanding codes, tokens and owner cookies (schema ${options.migrationThrough ?? 'current'}${options.audit ? ', audited' : ''})`, async () => {
    const f = await setup(options);
    try {
      const token = await f.issue();
      const pending = await f.code();
      assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 1, 'pending code exists before signout');
      await f.signout();
      assert.equal(await f.live(token), false, 'old bearer is revoked');
      const oldSession = await f.post('/api/app/signout-all', {}, f.oldOwner);
      assert.equal(oldSession.status, 401, 'old owner cookie is revoked');
      const rejected = await f.exchange(pending);
      assert.equal(rejected.response.status, 400, 'pre-signout code cannot mint authority');
      assert.equal(rejected.body.error, 'invalid_grant');
      assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 1, 'denied exchange wrote no token');
      await f.issue();
    } finally { f.close(); }
  });
}

test('a legacy exchange needs the stored installation generation to mint authority (schema 44)', async () => {
  // Schema 45 protects this singleton from deletion. Model an older, incomplete
  // installation here without dropping or weakening any production trigger.
  const f = await setup({ migrationThrough: 44 });
  try {
    const code = await f.code();
    f.raw('DELETE FROM install_state');
    const before = f.seen.sql.length;
    const result = await f.exchange(code);
    assert.ok(f.seen.sql.slice(before).some(sql => /INSERT INTO oauth_tokens/.test(sql)), 'generation fence reached');
    assert.equal(result.response.status, 400);
    assert.equal(result.body.error, 'invalid_grant');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
  } finally { f.close(); }
});

test('signout wins a legacy exchange paused after its atomic code consumption', async () => {
  const f = await setup();
  let gate;
  try {
    const code = await f.code();
    gate = pause(f, /DELETE FROM oauth_codes/, 'first', { afterExecution: true });
    const exchanging = f.exchange(code);
    await gate.ready;
    assert.equal(gate.reached, true, 'real code consumption reached');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 0, 'code already consumed');
    await f.signout(); gate.release();
    const result = await exchanging;
    assert.equal(result.response.status, 400, 'consumed old-generation code cannot mint access');
    assert.equal(result.body.error, 'invalid_grant');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
    await f.issue();
  } finally { gate?.release(); f.close(); }
});

test('signout wins a legacy approval paused before code storage', async () => {
  const f = await setup();
  let gate;
  try {
    gate = pause(f, /INSERT INTO oauth_codes/, 'run');
    const approving = f.approval();
    await gate.ready;
    assert.equal(gate.reached, true, 'authenticated approval reached its write');
    await f.signout(); gate.release();
    const result = await approving;
    assert.equal(result.response.status, 400, 'old owner approval cannot survive signout');
    assert.equal(result.body.error, 'invalid_grant');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 0);
    await f.issue();
  } finally { gate?.release(); f.close(); }
});

test('signout wins a legacy exchange paused immediately before token storage', async () => {
  const f = await setup();
  let gate;
  try {
    const code = await f.code();
    gate = pause(f, /INSERT INTO oauth_tokens/, 'run');
    const exchanging = f.exchange(code);
    await gate.ready;
    assert.equal(gate.reached, true, 'valid PKCE reached the token write');
    await f.signout(); gate.release();
    const result = await exchanging;
    assert.equal(result.response.status, 400, 'generation predicate fences the final write');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
    await f.issue();
  } finally { gate?.release(); f.close(); }
});

test('signout still revokes a token whose commit won before signout', async () => {
  const f = await setup();
  let gate;
  try {
    const code = await f.code();
    gate = pause(f, /INSERT INTO oauth_tokens/, 'run', { afterExecution: true });
    const exchanging = f.exchange(code);
    await gate.ready;
    assert.equal(gate.reached, true, 'token commit reached');
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 1);
    await f.signout(); gate.release();
    const result = await exchanging;
    assert.equal(result.response.status, 200, 'the earlier commit may finish its response');
    assert.equal(await f.live(result.body.access_token), false, 'that committed token is already revoked');
    await f.issue();
  } finally { gate?.release(); f.close(); }
});

test('failed signout rolls code revocation and generation back together', async () => {
  const f = await setup();
  try {
    const code = await f.code();
    const before = f.seen.sql.length;
    f.control.failOn = /DELETE FROM oauth_codes/;
    // The handler still rejects the failed transaction. At the fetch boundary
    // the same failure must be private, with no successful signout cookie.
    const url = new URL('/api/app/signout-all', ORIGIN);
    const request = new Request(url, { method: 'POST', body: '{}',
      headers: { 'Content-Type': 'application/json', ...await f.owner() } });
    await assert.rejects(handleOwnerAuth(f.env, request, url, url.pathname),
      { message: 'fixture database unavailable' });
    assert.ok(f.seen.sql.slice(before).some(sql => /DELETE FROM oauth_codes/.test(sql)), 'handler fault reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 1);
    const httpStart = f.seen.sql.length;
    const failure = await f.post(url.pathname, {}, await f.owner());
    assert.equal(failure.status, 500);
    assert.deepEqual(await failure.json(), { error: 'Internal request failure' });
    assert.match(failure.headers.get('Cache-Control'), /no-store/);
    assert.equal(failure.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(failure.headers.has('Set-Cookie'), false);
    assert.ok(f.seen.sql.slice(httpStart).some(sql => /DELETE FROM oauth_codes/.test(sql)), 'revocation fault reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 1);
    f.control.failOn = null;
    assert.equal((await f.exchange(code)).response.status, 200, 'rolled-back code remains usable');
    await f.signout();
  } finally { f.close(); }
});
