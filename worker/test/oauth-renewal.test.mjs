import { test } from 'node:test';
import { handleToken } from '../src/lib/oauth.js';
import { revokeConnection } from '../src/lib/connections.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';

const ORIGIN = 'https://brain.invalid';
const RESOURCE = `${ORIGIN}/mcp`;
const CALLBACK = 'https://assistant.invalid/callback';
const START = Date.parse('2026-11-29T12:00:00Z');
const DAY = 86400000;
const hash = value => createHash('sha256').update(value).digest('hex');
const ctx = { waitUntil() {} };
globalThis.fetch = async () => { throw new Error('offline test forbids external transport'); };

async function setup(options = {}) {
  const fixture = await createProductFixture(options);
  fixture.env.CONNECTOR_RENEWAL_PILOT = '1';
  const credential = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', credential.pair.publicKey);
  fixture.raw(`INSERT INTO owner_passkeys(credential_id, public_key_jwk, alg, sign_count, nickname, created_at)
    VALUES (?, ?, -7, 0, 'Owner device', ?)`, credential.credentialId, JSON.stringify(jwk), START);
  let consentChecks = 0;
  fixture.env.OAUTH_DECISION = () => { consentChecks++; };
  let now = START;
  fixture.env.OAUTH_CLOCK = { now: () => now };
  fixture.advance = ms => { now += ms; };
  fixture.now = () => now;
  fixture.owner = async () => {
    const headers = await fixture.ownerHeaders();
    const generation = fixture.first('SELECT session_generation FROM install_state').session_generation;
    const cookie = await fixture.mintSessionCookie(fixture.env, generation, { credentialId: credential.credentialId });
    return { ...headers, Cookie: cookie.split(';')[0] };
  };
  fixture.register = async () => {
    const response = await fixture.post('/oauth/register', { client_name: 'Reader', redirect_uris: [CALLBACK] });
    assert.equal(response.status, 201);
    return (await response.json()).client_id;
  };
  fixture.page = async (client, overrides = {}) => {
    const verifier = randomBytes(48).toString('base64url');
    const params = new URLSearchParams({ client_id: client, redirect_uri: CALLBACK, response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', resource: RESOURCE, scope: 'librarian offline_access', ...overrides });
    const response = await fixture.worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${params}`), fixture.env, ctx);
    if (response.status !== 200) return { response, verifier };
    const html = await response.text();
    const literal = html.match(/const q = ("(?:[^"\\]|\\.)*");/);
    assert.ok(literal, 'real consent script reached');
    return { response, verifier, params: new URLSearchParams(JSON.parse(literal[1])) };
  };
  fixture.approve = async page => {
    const beforeChecks = consentChecks;
    const before = fixture.seen.sql.length;
    let decisionBody;
    if (page.params.has('consent_intent') && fixture.env.CONNECTOR_RENEWAL_PILOT === '1') {
      const options = await fixture.post('/oauth/authorize/decision?' + page.params, { action: 'options' }, await fixture.owner());
      if (options.status !== 200) {
        assert.ok(fixture.seen.sql.slice(before).some(sql => /connector_consent_intents/.test(sql)), 'invalid consent decision reached');
        return { response: options, code: null };
      }
      decisionBody = { assertion: { credentialId: credential.credentialId, ...await signAssertion({
        pair: credential.pair, rpId: 'brain.invalid', origin: ORIGIN, challenge: (await options.json()).challenge,
        counter: fixture.first('SELECT sign_count FROM owner_passkeys').sign_count + 1, uv: true,
      }) } };
    }
    const response = await fixture.post('/oauth/authorize/decision?' + page.params, decisionBody || {}, await fixture.owner());
    assert.ok(consentChecks > beforeChecks, 'approval validator reached, including disabled pilot');
    const body = await response.json();
    return { response, code: body.redirect ? new URL(body.redirect).searchParams.get('code') : null };
  };
  fixture.code = async client => {
    const page = await fixture.page(client);
    assert.equal(page.response.status, 200);
    const approval = await fixture.approve(page);
    assert.equal(approval.response.status, 200, 'matching consent control');
    assert.ok(approval.code);
    return { code: approval.code, client_id: client, redirect_uri: CALLBACK, code_verifier: page.verifier,
      grant_type: 'authorization_code', resource: RESOURCE };
  };
  fixture.exchange = async payload => {
    const before = fixture.seen.sql.length;
    const response = await fixture.post('/oauth/token', payload);
    const sql = fixture.seen.sql.slice(before);
    assert.ok(sql.some(s => /oauth_codes|oauth_refresh_tokens/.test(s)), 'token validator reached');
    assert.equal(sql.filter(s => /FROM documents|FROM fin_transactions/.test(s)).length, 0, 'token route never reads protected data');
    return { response, body: await response.json() };
  };
  fixture.issue = async client => {
    const result = await fixture.exchange(await fixture.code(client));
    assert.equal(result.response.status, 200, 'successful exchange control');
    assert.ok(result.body.access_token);
    return result.body;
  };
  fixture.renew = (client, refresh, overrides = {}) => fixture.exchange({
    grant_type: 'refresh_token', client_id: client, refresh_token: refresh, resource: RESOURCE, ...overrides,
  });
  let readId = 0;
  fixture.read = async (token, expected) => {
    const before = fixture.seen.sql.length;
    const response = await fixture.post('/mcp', { jsonrpc: '2.0', id: ++readId, method: 'tools/call',
      params: { name: 'fetch', arguments: { id: 'fixture:record' } } }, { Authorization: `Bearer ${token}` });
    const sql = fixture.seen.sql.slice(before);
    assert.ok(sql.some(s => /oauth_tokens/.test(s)), 'access validator reached');
    const reads = sql.filter(s => /FROM documents/.test(s)).length;
    assert.equal(response.status, expected ? 200 : 401);
    assert.equal(reads > 0, expected, 'denial must precede protected data access');
    if (expected) {
      const body = await response.json();
      assert.match(body.result.content[0].text, /Independent evidence is 42/);
    }
    return response;
  };
  fixture.disconnect = async client => {
    const before = fixture.seen.sql.length;
    const response = await fixture.post('/api/app/connections/revoke', { client_id: client }, await fixture.owner());
    assert.equal(response.status, 200);
    assert.ok(fixture.seen.sql.slice(before).some(s => /UPDATE oauth_/.test(s)), 'revocation decision reached');
  };
  fixture.signout = async () => {
    const response = await fixture.post('/api/app/signout-all', {}, await fixture.owner());
    assert.equal(response.status, 200);
    assert.ok(fixture.first('SELECT session_generation FROM install_state').session_generation > 1);
  };
  fixture.raw(`INSERT INTO sources(name,kind,created_at) VALUES ('fixture','upload','2026-11-29')`);
  fixture.raw(`INSERT INTO documents(doc_uid,source,source_id,title,content_hash,ingested_at) VALUES (?,?,?,?,?,?)`,
    'fixture:record', 'fixture', 'record', 'Synthetic record', hash('evidence'), START);
  fixture.raw(`INSERT INTO chunks(chunk_uid,doc_uid,source,chunk_ix,text) VALUES (?,?,?,?,?)`,
    'fixture-chunk', 'fixture:record', 'fixture', 0, 'Independent evidence is 42.');
  return fixture;
}

test('ten-minute access, rotating refresh, no-store responses, and absolute family deadline', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const code = await f.code(client);
    const { response, body: token } = await f.exchange(code);
    assert.equal(response.status, 200);
    await f.read(token.access_token, true);
    assert.equal(token.expires_in, 600);
    assert.ok(token.refresh_token);
    assert.match(response.headers.get('Cache-Control') || '', /no-store/);
    const familyEnd = f.now() + 30 * DAY;
    f.advance(600000);
    await f.read(token.access_token, false);
    const next = await f.renew(client, token.refresh_token);
    assert.equal(next.response.status, 200);
    assert.notEqual(next.body.refresh_token, token.refresh_token);
    await f.read(next.body.access_token, true);
    f.advance(familyEnd - f.now() - 1000);
    const last = await f.renew(client, next.body.refresh_token);
    assert.equal(last.response.status, 200);
    assert.equal(last.body.expires_in, 1, 'access cannot outlive its family');
    f.advance(1000);
    await f.read(last.body.access_token, false);
    assert.equal((await f.renew(client, last.body.refresh_token)).response.status, 400);
  } finally { f.close(); }
});

test('discovery advertises renewal only under explicit pilot opt-in', async () => {
  const f = await setup();
  try {
    const metadata = async () => (await f.worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), f.env, ctx)).json();
    assert.deepEqual((await metadata()).grant_types_supported, ['authorization_code', 'refresh_token']);
    delete f.env.CONNECTOR_RENEWAL_PILOT;
    assert.deepEqual((await metadata()).grant_types_supported, ['authorization_code']);
  } finally { f.close(); }
});

test('the connection stays listed while renewal is live after access expiry', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    f.advance(600000);
    await f.read(token.access_token, false);
    const me = await (await f.post('/api/app/me', {}, await f.owner())).json();
    assert.equal(me.connections.some(row => row.client_id === client), true);
    await f.disconnect(client);
    const after = await (await f.post('/api/app/me', {}, await f.owner())).json();
    assert.equal(after.connections.some(row => row.client_id === client), false);
  } finally { f.close(); }
});

test('an access token is not accepted at another resource origin using the same database', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    const before = f.seen.sql.length;
    const response = await f.worker.fetch(new Request('https://other.invalid/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id: 'fixture:record' } } }),
    }), f.env, ctx);
    assert.equal(response.status, 401);
    const sql = f.seen.sql.slice(before);
    assert.ok(sql.some(s => /UPDATE oauth_tokens/.test(s)), 'resource admission validator reached');
    assert.equal(sql.some(s => /FROM documents/.test(s)), false);
    await f.read(token.access_token, true);
  } finally { f.close(); }
});

test('a failed disconnect rolls back the epoch, tokens and families together', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    const before = f.first('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?', client).authorization_epoch;
    f.control.failOn = /UPDATE oauth_refresh_families/;
    const count = f.seen.sql.length;
    await assert.rejects(() => revokeConnection(f.env, client), /fixture database unavailable/);
    assert.ok(f.seen.sql.slice(count).some(s => /UPDATE oauth_clients/.test(s)), 'epoch mutation reached before rollback');
    assert.equal(f.first('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?', client).authorization_epoch, before);
    const route = f.seen.sql.length;
    const failed = await f.post('/api/app/connections/revoke', { client_id: client }, await f.owner());
    assert.ok(f.seen.sql.slice(route).some(s => f.control.failOn.test(s)), 'HTTP disconnect reached the family fault');
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: 'Internal request failure' });
    assert.match(failed.headers.get('Cache-Control'), /no-store/);
    assert.equal(f.first('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?', client).authorization_epoch, before);
    f.control.failOn = null;
    await f.read(token.access_token, true);
    await f.disconnect(client);
    await f.read(token.access_token, false);
  } finally { f.close(); }
});

test('default policy preserves local and legacy remote access; disabling pilot never admits pilot tokens', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const token = await f.issue(client);
    await f.read(token.access_token, true);
    const legacyClient = await f.register();
    const legacy = randomBytes(32).toString('base64url');
    f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
      VALUES (?,?,?,1,?,?)`, hash(legacy), legacyClient, 'librarian', START, START + 30 * DAY);
    delete f.env.CONNECTOR_RENEWAL_PILOT;
    await f.read(legacy, true);
    await f.read(token.access_token, false);
    assert.equal((await f.post('/api/app/me', {}, await f.owner())).status, 200);
  } finally { f.close(); }
});

test('rollback cannot revive an unbound grant superseded by pilot approval', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const legacy = randomBytes(32).toString('base64url');
    f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
      VALUES (?,?,?,1,?,?)`, hash(legacy), client, 'librarian', START, START + 30 * DAY);
    const pilot = await f.issue(client);
    await f.read(pilot.access_token, true);
    delete f.env.CONNECTOR_RENEWAL_PILOT;
    await f.read(legacy, false);
    assert.equal((await f.approve(await f.page(client))).response.status, 400);
  } finally { f.close(); }
});

test('default policy works on the pre-pilot schema without a forced reconnect', async () => {
  const f = await setup({ migrationThrough: 75 });
  try {
    delete f.env.CONNECTOR_RENEWAL_PILOT;
    const client = await f.register();
    const token = await f.issue(client);
    await f.read(token.access_token, true);
    await f.disconnect(client);
    await f.read(token.access_token, false);
  } finally { f.close(); }
});

test('a pilot consent page cannot become a legacy authorization on rollback', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const page = await f.page(client);
    await f.read((await f.issue(client)).access_token, true);
    delete f.env.CONNECTOR_RENEWAL_PILOT;
    assert.equal((await f.approve(page)).response.status, 403);
  } finally { f.close(); }
});

for (const [label, patch] of [
  ['PKCE', { code_verifier: 'x'.repeat(64) }],
  ['client', { client_id: 'other-client' }],
  ['callback', { redirect_uri: `${CALLBACK}/other` }],
  ['resource', { resource: 'https://other.invalid/mcp' }],
]) test(`wrong ${label} fails at the token validator with a valid read control`, async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const control = await f.issue(client);
    await f.read(control.access_token, true);
    const code = await f.code(client);
    const before = f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n;
    const denied = await f.exchange({ ...code, ...patch });
    assert.equal(denied.response.status, 400);
    assert.equal(denied.body.access_token, undefined);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, before);
    const matching = await f.exchange(code);
    assert.equal(matching.response.status, 200, 'the same code succeeds with only the invalid field restored');
    await f.read(matching.body.access_token, true);
  } finally { f.close(); }
});

test('S256 and canonical resource are required at authorization', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    assert.equal((await f.page(client)).response.status, 200);
    for (const patch of [{ code_challenge_method: 'plain' }, { resource: 'https://other.invalid/mcp' }]) {
      const before = f.seen.sql.length;
      const page = await f.page(client, patch);
      assert.ok(f.seen.sql.slice(before).some(s => /oauth_clients/.test(s)), 'client validator reached');
      assert.notEqual(page.response.status, 200);
    }
  } finally { f.close(); }
});

test('pilot requires an explicit resource on both authorization and token requests', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    await f.read((await f.issue(client)).access_token, true);
    const code = await f.code(client);
    delete code.resource;
    assert.equal((await f.exchange(code)).response.status, 400);
    const page = await f.page(client);
    page.params.delete('resource');
    assert.equal((await f.approve(page)).response.status, 403);
  } finally { f.close(); }
});

test('simultaneous renewal has one winner and replay ends the family', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    const results = await Promise.all([f.renew(client, token.refresh_token), f.renew(client, token.refresh_token)]);
    assert.deepEqual(results.map(r => r.response.status).sort(), [200, 400]);
    const winner = results.find(r => r.response.status === 200);
    await f.read(winner.body.access_token, false);
    assert.equal((await f.renew(client, winner.body.refresh_token)).response.status, 400);
    await f.read((await f.issue(client)).access_token, true);
  } finally { f.close(); }
});

test('wrong refresh client, resource and scope leave the matching family usable', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    for (const patch of [{ client_id: 'other-client' }, { resource: 'https://other.invalid/mcp' }, { scope: 'break-glass' }]) {
      assert.equal((await f.renew(client, token.refresh_token, patch)).response.status, 400);
      await f.read(token.access_token, true);
    }
    const next = await f.renew(client, token.refresh_token);
    assert.equal(next.response.status, 200);
    assert.equal(next.body.scope, 'librarian offline_access');
    await f.read(next.body.access_token, true);
  } finally { f.close(); }
});

test('failed issuance rolls back code consumption; a retry returns a usable grant', async () => {
  const f = await setup();
  try {
    const client = await f.register(), code = await f.code(client);
    f.control.failOn = /INSERT INTO oauth_refresh_families/;
    const before = f.seen.sql.length;
    const request = new Request(ORIGIN + '/oauth/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(code),
    });
    await assert.rejects(() => handleToken(f.env, request), /fixture database unavailable/);
    assert.ok(f.seen.sql.slice(before).some(s => /UPDATE oauth_codes/.test(s)), 'claim point reached before forced failure');
    const route = f.seen.sql.length;
    const failed = await f.exchange(code);
    assert.ok(f.seen.sql.slice(route).some(s => f.control.failOn.test(s)), 'HTTP issuance reached the family fault');
    assert.equal(failed.response.status, 500);
    assert.deepEqual(failed.body, { error: 'Internal request failure' });
    assert.match(failed.response.headers.get('Cache-Control'), /no-store/);
    assert.equal(f.first('SELECT used_at FROM oauth_codes WHERE code_hash = ?', hash(code.code)).used_at, null);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
    f.control.failOn = null;
    const retry = await f.exchange(code);
    assert.equal(retry.response.status, 200);
    await f.read(retry.body.access_token, true);
    const stored = JSON.stringify(f.rows('SELECT * FROM oauth_codes')) + JSON.stringify(f.rows('SELECT * FROM oauth_tokens')) +
      JSON.stringify(f.rows('SELECT * FROM oauth_refresh_tokens'));
    for (const opaque of [code.code, retry.body.access_token, retry.body.refresh_token]) {
      assert.equal(stored.includes(opaque), false, 'only hashes of opaque credentials are stored');
    }
  } finally { f.close(); }
});

for (const action of ['disconnect', 'signout']) test(`${action} wins a renewal paused before commit`, async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    const gate = pauseRead(f, /SELECT r.consumed_at/);
    const pending = f.renew(client, token.refresh_token);
    await gate.reached;
    if (action === 'disconnect') await f.disconnect(client); else await f.signout();
    gate.resume();
    assert.equal((await pending).response.status, 400);
    await f.read(token.access_token, false);
    await f.read((await f.issue(client)).access_token, true);
  } finally { f.close(); }
});

test('a read admitted before revocation may finish; subsequent requests are denied', async () => {
  const f = await setup();
  try {
    const client = await f.register(), token = await f.issue(client);
    await f.read(token.access_token, true);
    const gate = pauseRead(f, /FROM documents/);
    const running = f.read(token.access_token, true);
    await gate.reached;
    await f.disconnect(client);
    gate.resume();
    await running;
    await f.read(token.access_token, false);
  } finally { f.close(); }
});

function pauseRead(f, pattern) {
  const prepare = f.DB.prepare.bind(f.DB);
  let resume, reached;
  const released = new Promise(resolve => { resume = resolve; });
  const gate = { resume: () => resume(), reached: new Promise(resolve => { reached = resolve; }) };
  let intercepted = false;
  f.DB.prepare = sql => {
    const statement = prepare(sql);
    if (pattern.test(sql) && !intercepted) {
      const bind = statement.bind;
      statement.bind = (...params) => {
        const bound = bind(...params), first = bound.first;
        bound.first = async () => {
          const result = await first();
          if (!intercepted) { intercepted = true; reached(); await released; }
          return result;
        };
        return bound;
      };
    }
    return statement;
  };
  return gate;
}

test('one code has one winner under simultaneous exchanges and reuse', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    const code = await f.code(client);
    const results = await Promise.all([f.exchange(code), f.exchange(code)]);
    assert.deepEqual(results.map(r => r.response.status).sort(), [200, 400]);
    const winner = results.find(r => r.response.status === 200);
    await f.read(winner.body.access_token, true);
    assert.equal((await f.exchange(code)).response.status, 400);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 1);
  } finally { f.close(); }
});

test('refresh replay ends its family while an unrelated grant stays usable', async () => {
  const f = await setup();
  try {
    const a = await f.register(), b = await f.register();
    const first = await f.issue(a), other = await f.issue(b);
    const next = await f.renew(a, first.refresh_token);
    assert.equal(next.response.status, 200);
    await f.read(next.body.access_token, true);
    assert.equal((await f.renew(a, first.refresh_token)).response.status, 400);
    await f.read(next.body.access_token, false);
    await f.read(first.access_token, false);
    assert.equal((await f.renew(a, next.body.refresh_token)).response.status, 400);
    await f.read(other.access_token, true);
  } finally { f.close(); }
});

for (const action of ['disconnect', 'signout']) {
  test(`${action} cannot be undone by exchanging an already-approved code`, async () => {
    const f = await setup();
    try {
      const client = await f.register();
      await f.read((await f.issue(client)).access_token, true);
      const code = await f.code(client);
      if (action === 'disconnect') await f.disconnect(client); else await f.signout();
      assert.equal((await f.exchange(code)).response.status, 400);
    } finally { f.close(); }
  });
  test(`${action} invalidates a displayed but unapproved consent`, async () => {
    const f = await setup();
    try {
      const client = await f.register();
      await f.read((await f.issue(client)).access_token, true);
      const page = await f.page(client);
      if (action === 'disconnect') await f.disconnect(client); else await f.signout();
      assert.equal((await f.approve(page)).response.status, 403);
    } finally { f.close(); }
  });
  test(`${action} invalidates access, renewal, pending code and outstanding consent; fresh approval works`, async () => {
    const f = await setup();
    try {
      const a = await f.register(), b = await f.register();
      const token = await f.issue(a), other = await f.issue(b);
      const code = await f.code(a), page = await f.page(a);
      await f.read(token.access_token, true);
      if (action === 'disconnect') await f.disconnect(a); else await f.signout();
      await f.read(token.access_token, false);
      assert.equal((await f.renew(a, token.refresh_token)).response.status, 400);
      assert.equal((await f.exchange(code)).response.status, 400);
      assert.equal((await f.approve(page)).response.status, 403);
      await f.read(other.access_token, action === 'disconnect');
      await f.read((await f.issue(a)).access_token, true);
    } finally { f.close(); }
  });
}

test('injected clock expires pending codes and consent without waiting', async () => {
  const f = await setup();
  try {
    const client = await f.register();
    await f.read((await f.issue(client)).access_token, true);
    const code = await f.code(client), page = await f.page(client);
    f.advance(300000);
    assert.equal((await f.exchange(code)).response.status, 400);
    assert.equal((await f.approve(page)).response.status, 410);
  } finally { f.close(); }
});

test('owner databases reject each other\'s access and refresh tokens before reading data', async () => {
  const a = await setup(), b = await setup();
  try {
    const ca = await a.register(), cb = await b.register();
    const ta = await a.issue(ca), tb = await b.issue(cb);
    await a.read(ta.access_token, true); await b.read(tb.access_token, true);
    await a.read(tb.access_token, false); await b.read(ta.access_token, false);
    assert.equal((await a.renew(ca, tb.refresh_token)).response.status, 400);
    assert.equal((await b.renew(cb, ta.refresh_token)).response.status, 400);
    await a.read(ta.access_token, true); await b.read(tb.access_token, true);
  } finally { a.close(); b.close(); }
});

for (const action of ['disconnect', 'signout']) test(`${action} wins a paused exchange before its atomic commit`, async () => {
  const f = await setup();
  try {
    const client = await f.register();
    await f.read((await f.issue(client)).access_token, true);
    const code = await f.code(client);
    const original = f.DB.prepare.bind(f.DB);
    let reached, resume;
    const paused = new Promise(resolve => { reached = resolve; });
    const released = new Promise(resolve => { resume = resolve; });
    let intercepted = false;
    f.DB.prepare = sql => {
      const statement = original(sql);
      if (/oauth_codes/.test(sql) && /SELECT|RETURNING/.test(sql) && !intercepted) {
        const bind = statement.bind;
        statement.bind = (...params) => {
          const bound = bind(...params), first = bound.first;
          bound.first = async () => {
            const result = await first();
            if (result && !intercepted) { intercepted = true; reached(); await released; }
            return result;
          };
          return bound;
        };
      }
      return statement;
    };
    const exchanging = f.exchange(code);
    await paused;
    assert.equal(intercepted, true, 'exchange read decision reached');
    if (action === 'disconnect') await f.disconnect(client); else await f.signout();
    resume();
    const result = await exchanging;
    assert.equal(result.response.status, 400);
    if (result.body.access_token) await f.read(result.body.access_token, false);
    await f.read((await f.issue(client)).access_token, true);
  } finally { f.close(); }
});
