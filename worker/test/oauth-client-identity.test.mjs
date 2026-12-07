import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';

const ORIGIN = 'https://brain.invalid';
const META = 'https://assistant.invalid/oauth/client.json';
const CALLBACK = 'https://assistant.invalid/callback';
const NOW = Date.parse('2026-11-29T12:00:00Z');
const PUBLIC = '93.184.216.34';
const originalNow = Date.now, originalFetch = globalThis.fetch;
let ambientCalls;
beforeEach(() => {
  Date.now = () => NOW; ambientCalls = 0;
  globalThis.fetch = async () => { ambientCalls++; throw new Error('offline transport guard'); };
});
afterEach(() => { Date.now = originalNow; globalThis.fetch = originalFetch; assert.equal(ambientCalls, 0); });

async function fixture(t, options = {}) {
  const f = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1', ...options.env } });
  t.after(() => f.close());
  f.counts = { resolve: 0, fetch: 0, identity: 0, network: 0 };
  f.metadata = { client_id: META, client_name: 'Reader', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' };
  f.env.OAUTH_CLIENT_METADATA = {
    cache: new Map(),
    decision(kind) { f.counts[kind]++; },
    async resolve() { f.counts.resolve++; return [PUBLIC]; },
    async fetch(url, init) {
      f.counts.fetch++;
      assert.equal(init.redirect, 'manual'); assert.equal(init.credentials, 'omit');
      assert.deepEqual(init.addresses, [PUBLIC]); assert.ok(init.signal);
      return { response: new Response(JSON.stringify(f.metadata), { headers: {
        'Content-Type': 'application/json', 'Cache-Control': 'max-age=60',
      } }), peerAddress: PUBLIC };
    },
  };
  const credential = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', credential.pair.publicKey);
  f.raw(`INSERT INTO owner_passkeys (credential_id, public_key_jwk, alg, sign_count, nickname, created_at)
    VALUES (?, ?, -7, 0, 'Owner device', ?)`, credential.credentialId, JSON.stringify(jwk), NOW);
  f.credential = credential; f.headers = await f.ownerHeaders({ credentialId: credential.credentialId });
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES ('fixture','upload','2026-11-29')");
  f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,content_hash,ingested_at) VALUES (?,?,?,?,?,?)`,
    'fixture:record', 'fixture', 'record', 'Synthetic record', 'fixture-hash', NOW);
  f.raw('INSERT INTO chunks(chunk_uid,doc_uid,source,chunk_ix,text) VALUES (?,?,?,?,?)',
    'fixture-chunk', 'fixture:record', 'fixture', 0, 'Independent evidence is 42.');
  f.page = async (client = META, redirect = CALLBACK, scope = 'librarian offline_access', extra = {}) => {
    const verifier = 'v'.repeat(64);
    const q = new URLSearchParams({ client_id: client, redirect_uri: redirect, scope,
      resource: ORIGIN + '/mcp', response_type: 'code', state: 'fixture-state',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...extra });
    const response = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + q), f.env, {});
    const html = await response.text();
    const literal = html.match(/const q = ("(?:[^"\\]|\\.)*");/);
    return { response, html, verifier, q: literal ? new URLSearchParams(JSON.parse(literal[1])) : q };
  };
  f.connect = async (page, { exchange = true } = {}) => {
    assert.equal(page.response.status, 200, 'registration reaches real consent page');
    const decision = body => f.post('/oauth/authorize/decision?' + page.q, body, f.headers);
    const before = f.seen.sql.length;
    const options = await decision({ action: 'options' });
    assert.equal(options.status, 200, 'consent validator control');
    assert.ok(f.seen.sql.slice(before).some(sql => /FROM connector_consent_intents/.test(sql)));
    const assertion = { credentialId: credential.credentialId, ...await signAssertion({ pair: credential.pair,
      rpId: 'brain.invalid', origin: ORIGIN, challenge: (await options.json()).challenge,
      counter: f.first('SELECT sign_count FROM owner_passkeys').sign_count + 1, uv: true }) };
    const approval = await decision({ assertion });
    assert.equal(approval.status, 200);
    const callback = new URL((await approval.json()).redirect);
    assert.equal(callback.searchParams.get('iss'), ORIGIN, 'trusted authorization issuer');
    assert.equal(callback.searchParams.get('state'), 'fixture-state');
    const payload = { grant_type: 'authorization_code', client_id: page.q.get('client_id'),
      redirect_uri: page.q.get('redirect_uri'), code: callback.searchParams.get('code'),
      code_verifier: page.verifier, resource: ORIGIN + '/mcp' };
    if (!exchange) return { payload };
    const response = await f.post('/oauth/token', payload);
    assert.equal(response.status, 200, 'real code exchange');
    const token = await response.json();
    const read = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'fetch', arguments: { id: 'fixture:record' } } }, { Authorization: 'Bearer ' + token.access_token });
    assert.equal(read.status, 200);
    assert.match((await read.json()).result.content[0].text, /Independent evidence is 42/);
    return { token, payload };
  };
  f.dcr = async (redirect = CALLBACK) => {
    const r = await f.post('/oauth/register', { client_name: 'Reader', redirect_uris: [redirect] });
    assert.equal(r.status, 201); return (await r.json()).client_id;
  };
  f.pre = (redirect = CALLBACK) => {
    const id = 'fixture-pre-registered';
    f.raw('INSERT INTO oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)',
      id, 'Reader', JSON.stringify([redirect]), NOW); return id;
  };
  f.noGrant = () => {
    assert.equal(f.first('SELECT COUNT(*) AS n FROM connector_grants').n, 0);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_codes').n, 0);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
  };
  return f;
}

test('discovery advertises implemented identity and issuer only with the bounded adapter', async t => {
  const f = await fixture(t);
  const metadata = async () => (await f.worker.fetch(new Request(ORIGIN + '/.well-known/oauth-authorization-server'), f.env, {})).json();
  const m = await metadata();
  assert.equal(m.client_id_metadata_document_supported, true);
  assert.equal(m.authorization_response_iss_parameter_supported, true);
  assert.equal(m.issuer, ORIGIN);
  assert.deepEqual(m.scopes_supported, ['librarian', 'structured-contributor', 'offline_access']);
  const resource = await (await f.worker.fetch(new Request(ORIGIN + '/.well-known/oauth-protected-resource'), f.env, {})).json();
  assert.equal(resource.resource, ORIGIN + '/mcp');
  assert.deepEqual(resource.authorization_servers, [ORIGIN]);
  assert.deepEqual(resource.scopes_supported, ['librarian', 'structured-contributor']);
  delete f.env.OAUTH_CLIENT_METADATA;
  assert.notEqual((await metadata()).client_id_metadata_document_supported, true);
  assert.equal(f.counts.fetch, 0);
});

for (const path of ['metadata', 'dynamic', 'pre-registered']) test(path + ' connects through fresh consent, renewal and the reader', async t => {
  const f = await fixture(t);
  const id = path === 'metadata' ? META : path === 'dynamic' ? await f.dcr() : f.pre();
  const { token } = await f.connect(await f.page(id));
  assert.equal(token.expires_in, 600); assert.equal(token.scope, 'librarian offline_access'); assert.ok(token.refresh_token);
  assert.equal(f.first('SELECT scope FROM connector_grants').scope, 'librarian');
  const renewal = await f.post('/oauth/token', { grant_type: 'refresh_token', client_id: id,
    refresh_token: token.refresh_token, resource: ORIGIN + '/mcp', scope: 'librarian offline_access' });
  assert.equal(renewal.status, 200);
  if (path === 'metadata') { assert.ok(f.counts.identity > 0); assert.ok(f.counts.network > 0); }
  else assert.equal(f.counts.fetch, 0, 'stored registrations do not retrieve metadata');
});

test('offline access is independent of the one capability profile', async t => {
  const f = await fixture(t);
  const { token } = await f.connect(await f.page(await f.dcr(), CALLBACK, 'librarian'));
  assert.equal(token.scope, 'librarian'); assert.equal(token.refresh_token, undefined);
  assert.equal(token.expires_in, 600);
  const before = f.counts.identity;
  const denied = await f.page(META, CALLBACK, 'technician offline_access');
  assert.ok(f.counts.identity > before, 'elevated scope reaches identity and consent validation');
  assert.equal(denied.response.status, 400);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM connector_grants').n, 1, 'elevated request created no second grant');
});

for (const [registered, actual, pass] of [
  ['http://127.0.0.1/callback', 'http://127.0.0.1:51873/callback', true],
  ['http://127.0.0.1/callback/id', 'http://127.0.0.1:51873/callback/id', true],
  ['http://[::1]/callback', 'http://[::1]:51873/callback', true],
  ['http://127.0.0.1:4000/callback', 'http://127.0.0.1:5000/callback', false],
  ['http://localhost/callback', 'http://localhost:5000/callback', false],
  ['http://127.0.0.1/callback', 'http://localhost:5000/callback', false],
  ['http://127.0.0.1/callback', 'http://127.0.0.1:5000/callback/swapped', false],
  [CALLBACK, CALLBACK + '?swapped=1', false],
  [CALLBACK, CALLBACK.replace('/callback', ':8443/callback'), false],
]) test('callback policy ' + registered + ' to ' + actual, async t => {
  const f = await fixture(t); f.metadata.redirect_uris = [registered];
  const page = await f.page(META, actual);
  assert.ok(f.counts.identity > 0, 'identity decision reached');
  if (pass) await f.connect(page);
  else { assert.equal(page.response.status, 400); f.noGrant(); await f.connect(await f.page(await f.dcr())); }
});

for (const arm of ['id', 'private', 'loopback', 'mapped', 'dns-private', 'dns-mixed', 'peer-private', 'redirect-private',
  'redirect-cross-origin', 'oversized', 'stream-oversized', 'slow-headers', 'slow-body', 'slow-dns', 'malformed', 'auth-method',
  'content-type', 'oversized-header', 'auto-redirect', 'bad-response', 'empty-addresses', 'fragment', 'userinfo',
  'url-http', 'path-normalization', 'reserved', 'dns-failure']) {
  test('metadata policy reaches and rejects ' + arm + ' with a good reader control', async t => {
    const f = await fixture(t); let id = META;
    const adapter = f.env.OAUTH_CLIENT_METADATA;
    if (arm === 'id') f.metadata.client_id = META + '?swapped';
    if (arm === 'private') id = 'https://10.0.0.1/client.json';
    if (arm === 'loopback') id = 'https://127.0.0.1/client.json';
    if (arm === 'mapped') id = 'https://[::ffff:127.0.0.1]/client.json';
    if (arm === 'dns-private') adapter.resolve = async () => { f.counts.resolve++; return ['10.0.0.1']; };
    if (arm === 'dns-mixed') adapter.resolve = async () => { f.counts.resolve++; return [PUBLIC, '::1']; };
    if (arm === 'fragment') id = META + '#fragment';
    if (arm === 'userinfo') id = 'https://' + ['fixture-user', 'assistant.invalid'].join('@') + '/client.json';
    if (arm === 'url-http') id = META.replace('https:', 'http:');
    if (arm === 'path-normalization') id = 'https://assistant.invalid/oauth/../client.json';
    if (arm === 'reserved') id = 'https://169.254.169.254/client.json';
    if (arm === 'empty-addresses') adapter.resolve = async () => { f.counts.resolve++; return []; };
    if (arm === 'dns-failure') adapter.resolve = async () => { f.counts.resolve++; throw new Error('fixture resolver failed'); };
    if (arm === 'slow-dns') adapter.resolve = async () => { f.counts.resolve++; return new Promise(() => {}); };
    if (arm === 'auth-method') f.metadata.token_endpoint_auth_method = 'private_key_jwt';
    const original = adapter.fetch;
    if (arm === 'peer-private') adapter.fetch = async (...args) => ({ ...await original(...args), peerAddress: '127.0.0.1' });
    if (arm.startsWith('redirect-')) adapter.fetch = async (...args) => {
      await original(...args); return { peerAddress: PUBLIC, response: new Response(null, { status: 302,
        headers: { Location: arm === 'redirect-private' ? 'https://10.0.0.1/private' : 'https://other.invalid/client.json' } }) };
    };
    if (arm === 'content-type' || arm === 'oversized-header' || arm === 'bad-response') adapter.fetch = async (...args) => {
      await original(...args); return { peerAddress: PUBLIC, response: new Response(JSON.stringify(f.metadata), {
        status: arm === 'bad-response' ? 503 : 200,
        headers: { 'Content-Type': arm === 'content-type' ? 'text/html' : 'application/json',
          ...(arm === 'oversized-header' ? { 'Content-Length': '6000' } : {}) },
      }) };
    };
    if (arm === 'auto-redirect') adapter.fetch = async (...args) => {
      const result = await original(...args); Object.defineProperty(result.response, 'redirected', { value: true }); return result;
    };
    if (arm === 'oversized') f.metadata.client_name = 'x'.repeat(6000);
    if (arm === 'stream-oversized') adapter.fetch = async (...args) => {
      await original(...args); return { peerAddress: PUBLIC, response: new Response(new ReadableStream({
        start(c) { c.enqueue(new Uint8Array(6000)); c.close(); },
      }), { headers: { 'Content-Type': 'application/json' } }) };
    };
    if (arm === 'slow-headers') adapter.fetch = async () => { f.counts.fetch++; return new Promise(() => {}); };
    if (arm === 'slow-body') adapter.fetch = async (...args) => {
      await original(...args); return { peerAddress: PUBLIC, response: new Response(new ReadableStream({ start() {} }),
        { headers: { 'Content-Type': 'application/json' } }) };
    };
    if (arm === 'malformed') adapter.fetch = async (...args) => {
      await original(...args); return { peerAddress: PUBLIC, response: new Response('{', { headers: { 'Content-Type': 'application/json' } }) };
    };
    const page = await f.page(id);
    assert.ok(f.counts.identity > 0 && f.counts.network > 0, 'identity and network policy decisions reached');
    assert.equal(page.response.status, 400); f.noGrant();
    assert.equal(adapter.cache.size, 0, 'failures are never cached');
    assert.ok(f.counts.fetch <= 1, 'redirect targets never fetched');
    await f.connect(await f.page(await f.dcr()));
  });
}

test('self supplied names and issuer are shown only as claims beside validated origins', async t => {
  const f = await fixture(t);
  f.metadata.client_name = '<script>Official native app</script>';
  f.metadata.issuer = 'https://spoof.invalid';
  const p = await f.page();
  assert.equal(p.response.status, 200);
  assert.ok(!p.html.includes('<script>Official native app</script>'));
  assert.ok(p.html.includes('https://assistant.invalid'));
  assert.ok(p.html.includes('https://assistant.invalid/callback'));
  assert.match(p.html, /not verified|not attest/i);
  assert.ok(f.counts.identity > 0, 'identity decision reached for the spoofed label');
  const { token } = await f.connect(p); assert.ok(token.access_token);
});

test('bounded cache expires and changed callbacks never reuse a consent snapshot', async t => {
  const f = await fixture(t);
  assert.equal((await f.page()).response.status, 200); assert.equal(f.counts.fetch, 1);
  assert.equal((await f.page()).response.status, 200); assert.equal(f.counts.fetch, 1, 'cache hit');
  Date.now = () => NOW + 61000;
  f.metadata.client_id = META + '?swapped';
  assert.equal((await f.page()).response.status, 400); assert.equal(f.counts.fetch, 2, 'expired entries revalidated'); f.noGrant();
  Date.now = () => NOW;
  await f.connect(await f.page(await f.dcr()));
});

test('port exception ends at approval: code exchange requires the actual exact callback', async t => {
  const f = await fixture(t); f.metadata.redirect_uris = ['http://127.0.0.1/callback'];
  const { payload } = await f.connect(await f.page(META, 'http://127.0.0.1:51873/callback'), { exchange: false });
  const before = f.seen.sql.length;
  const response = await f.post('/oauth/token', { ...payload, redirect_uri: 'http://127.0.0.1:51874/callback' });
  assert.equal(response.status, 400);
  assert.ok(f.seen.sql.slice(before).some(sql => /oauth_codes/.test(sql)), 'exchange decision reached');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 0);
  assert.equal(f.first('SELECT used_at FROM oauth_codes').used_at, null, 'bad callback did not consume the fresh code');
  const control = await f.post('/oauth/token', payload);
  assert.equal(control.status, 200, 'only the callback is restored on the same code');
  const token = await control.json();
  const read = await f.post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'fetch', arguments: { id: 'fixture:record' } } }, { Authorization: 'Bearer ' + token.access_token });
  assert.equal(read.status, 200); assert.match((await read.json()).result.content[0].text, /Independent evidence is 42/);
  assert.equal(f.first('SELECT COUNT(*) AS n FROM oauth_tokens').n, 1);
});


test('injected clock permits fresh approval after time advances without weakening expiry', async t => {
  const f = await fixture(t);
  let now = NOW + 86400000;
  f.env.OAUTH_CLOCK = { now: () => now };
  const { token } = await f.connect(await f.page(await f.dcr()));
  assert.ok(token.refresh_token);
  now += 600001;
  const renewed = await f.post('/oauth/token', { grant_type: 'refresh_token', client_id: f.first('SELECT client_id FROM oauth_clients').client_id,
    refresh_token: token.refresh_token, resource: ORIGIN + '/mcp' });
  assert.equal(renewed.status, 200);
});


test('recovery inventory includes new live tables but never exports renewable authority', async t => {
  const f = await fixture(t);
  const { RECOVERY_DURABLE_TABLES, recoveryExportTables, RECOVERY_AGGREGATE_SQL } =
    await import('../../operations/cloudflare-recovery-adapter.mjs');
  assert.ok(RECOVERY_DURABLE_TABLES.includes('documents'), 'nonempty inventory decision reached');
  for (const table of ['oauth_consents', 'oauth_refresh_families', 'oauth_refresh_tokens']) {
    assert.ok(RECOVERY_DURABLE_TABLES.includes(table), 'migration table has a declared recovery policy');
    const selected = recoveryExportTables([{ version: 78 }]);
    assert.ok(selected.includes('documents'), 'export selector reached with green durable control');
    assert.equal(selected.includes(table), false);
    assert.equal(f.sqlite.prepare(RECOVERY_AGGREGATE_SQL).get()[table], '0');
  }
});

test('an unrelated legacy app remains visible and usable while the pilot is on', async t => {
  const f = await fixture(t);
  const client = f.pre();
  const opaque = 'l'.repeat(43);
  f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
    VALUES (?,?,?,1,?,?)`, createHash('sha256').update(opaque).digest('hex'), client, 'librarian', NOW, NOW + 86400000);
  const { token } = await f.connect(await f.page(await f.dcr()));
  assert.ok(token.access_token);
  const me = await (await f.post('/api/app/me', {}, f.headers)).json();
  assert.ok(me.connections.some(row => row.client_id === client), 'connection visibility decision reached');
  const before = f.seen.sql.length;
  const read = await f.post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'fetch', arguments: { id: 'fixture:record' } } }, { Authorization: 'Bearer ' + opaque });
  assert.equal(read.status, 200); assert.ok(f.seen.sql.slice(before).some(sql => /FROM documents/.test(sql)));
  assert.match((await read.json()).result.content[0].text, /Independent evidence is 42/);
});


test('same-origin redirects recheck transport and preserve the original exact client ID', async t => {
  const f = await fixture(t), adapter = f.env.OAUTH_CLIENT_METADATA, fetch = adapter.fetch;
  adapter.fetch = async (url, init) => {
    const control = await fetch(url, init);
    return url === META ? { peerAddress: PUBLIC, response: new Response(null, { status: 302,
      headers: { Location: '/oauth/metadata.json' } }) } : control;
  };
  await f.connect(await f.page());
  assert.equal(f.counts.fetch, 2); assert.equal(f.counts.resolve, 2);
  assert.ok(f.counts.network >= 3);
});

for (const cacheControl of ['no-store', 'no-cache', 'max-age=0', 'max-age=60']) {
  test('cache obeys ' + cacheControl + ' with response age', async t => {
    const f = await fixture(t), adapter = f.env.OAUTH_CLIENT_METADATA, fetch = adapter.fetch;
    adapter.fetch = async (...args) => {
      const result = await fetch(...args);
      result.response.headers.set('Cache-Control', cacheControl); result.response.headers.set('Age', '61'); return result;
    };
    await f.connect(await f.page());
    assert.equal((await f.page()).response.status, 200);
    assert.equal(f.counts.fetch, 2); assert.equal(adapter.cache.size, 0);
  });
}

test('cache has a fixed entry ceiling and never shares authority between client IDs', async t => {
  const f = await fixture(t), adapter = f.env.OAUTH_CLIENT_METADATA, fetch = adapter.fetch;
  adapter.fetch = async (url, init) => {
    f.metadata.client_id = url; return fetch(url, init);
  };
  const { resolveOAuthClient } = await import('../src/lib/oauth-client-identity.js');
  for (let index = 0; index < 129; index++) {
    assert.equal(await resolveOAuthClient(f.env, META + '?blocked'), null, 'query policy control');
    assert.ok(await resolveOAuthClient(f.env, META.replace('client.json', 'client-' + index + '.json')));
    assert.ok(adapter.cache.size <= 128);
  }
  assert.equal(adapter.cache.size, 128);
  assert.equal(f.counts.fetch, 129);
  f.noGrant();
  await f.connect(await f.page(await f.dcr()));
});

test('the displayed metadata identity stays immutable through approval and grant issuance', async t => {
  const f = await fixture(t);
  const page = await f.page();
  assert.equal(page.response.status, 200);
  const identity = f.first('SELECT client_identity_json FROM connector_consent_intents').client_identity_json;
  assert.equal(JSON.parse(identity).callback, CALLBACK);
  assert.equal(JSON.parse(identity).origin, new URL(META).origin);
  assert.throws(() => f.raw("UPDATE connector_consent_intents SET client_identity_json = '{}'"), /immutable/);
  f.env.OAUTH_CLIENT_METADATA.cache.clear(); f.metadata.client_name = 'Another claimed label';
  assert.equal((await f.page()).response.status, 200);
  await f.connect(page);
  assert.equal(f.first('SELECT client_identity_json FROM connector_grants').client_identity_json, identity);
  assert.throws(() => f.raw("UPDATE connector_grants SET client_identity_json = '{}'"), /immutable/);
});

test('registered callback query cannot replace the trusted issuer or code response', async t => {
  const f = await fixture(t);
  const callback = CALLBACK + '?iss=https%3A%2F%2Fspoof.invalid&code=stale';
  f.metadata.redirect_uris = [callback];
  await f.connect(await f.page(META, callback));
});

test('identity and renewal suites are in both ordered test chains exactly once', async () => {
  const { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS } = await import('../../scripts/run-test-chain.mjs');
  for (const suite of ['oauth-client-identity', 'oauth-renewal']) {
    const command = 'node --test worker/test/' + suite + '.test.mjs';
    assert.equal(TEST_COMMANDS.filter(value => value === command).length, 1);
    assert.equal(POST_LAUNCHER_TEST_COMMANDS.filter(value => value === command).length, 1);
  }
});
