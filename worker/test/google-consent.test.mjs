import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker from '../src/index.js';
import { splitStatements } from '../../brain.mjs';
import { mintSessionCookie } from '../src/lib/sessions.js';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const BASE = 'https://brain.invalid';
const PREFIX = '/api/oauth/google';
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/drive.readonly'];

async function fixture(t) {
  t.mock.method(Date, 'now', () => NOW);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of readdirSync(new URL('../../migrations/d1/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()) {
    for (const sql of splitStatements(readFileSync(new URL(`../../migrations/d1/${file}`, import.meta.url), 'utf8'))) db.exec(sql);
  }
  db.exec(`INSERT INTO install_state (id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0-test','2026-01-01');
    INSERT INTO owner_passkeys (credential_id,public_key_jwk,alg,sign_count,nickname,created_at,grant_id,document_grant_id)
    VALUES ('fixture-owner','{}',-7,0,'Owner',1,NULL,NULL);`);
  const calls = { sql: [], provider: [], identity: [] };
  const statement = (sql, params = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => { calls.sql.push(sql); return db.prepare(sql).get(...params) ?? null; },
    all: async () => { calls.sql.push(sql); return { results: db.prepare(sql).all(...params) }; },
    run: async () => { calls.sql.push(sql); return { meta: { changes: Number(db.prepare(sql).run(...params).changes) } }; },
  });
  const env = {
    STORAGE: 'd1', DB: { prepare: sql => statement(sql), async batch(statements) {
      db.exec('BEGIN');try { const results=[];for(const s of statements)results.push(await s.run());db.exec('COMMIT');return results; }
      catch(error){db.exec('ROLLBACK');throw error;}
    } }, VECTORIZE: {},
    ADMIN_KEY: 'fixture-admin', SESSION_SIGNING_KEY: 'fixture-session-signing-key-0123456789',
    GOOGLE_CLIENT_ID: 'fixture-web-client', GOOGLE_CLIENT_SECRET: 'fixture-client-secret',
    GOOGLE_TOKEN_SEAL_KEY: Buffer.alloc(32, 7).toString('base64'),
    GOOGLE_OAUTH_REDIRECT_URI: `${BASE}${PREFIX}/callback`,
    CLOUD_GOOGLE_ENABLED: '1',
    GOOGLE_OAUTH_OBSERVABILITY_REVIEWED: '1',
  };
  const cookie = (await mintSessionCookie(env, 1, { grantId: null, credentialId: 'fixture-owner' })).split(';')[0];
  const owner = { Cookie: cookie, 'X-Brain-App': '1', Origin: BASE };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.provider.push({ url: String(url), options });
    throw new Error('Unexpected provider request');
  });
  const call = (path, { method = 'GET', headers = {}, body } = {}) => worker.fetch(new Request(`${BASE}${PREFIX}${path}`, {
    method, headers, ...(body === undefined ? {} : { body }),
  }), env, { waitUntil() {} });
  const start = () => call('/start', { method: 'POST', headers: owner });
  return { db, env, owner, calls, call, start };
}

test('owner starts fresh read-only Google consent through the real Worker route', async t => {
  const f = await fixture(t);
  const response = await f.start();
  assert.equal(response.status, 200, 'owner must reach the Google consent start route');
  const body = await response.json();
  const url = new URL(body.authorization_url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.pathname, '/o/oauth2/v2/auth');
  assert.deepEqual(url.searchParams.get('scope').split(' ').sort(), [...SCOPES].sort());
  assert.equal(url.searchParams.get('redirect_uri'), f.env.GOOGLE_OAUTH_REDIRECT_URI);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(url.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.calls.provider.length, 0);
  assert.ok(f.calls.sql.some(sql => /INSERT INTO google_cloud_connections/.test(sql)), 'consent decision must write a pending row');
});

async function flow(f) {
  const response = await f.start();
  assert.equal(response.status, 200, 'green control: owner reached consent start');
  const url = new URL((await response.json()).authorization_url);
  const browser = response.headers.get('Set-Cookie');
  assert.match(browser, /; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
  return {
    url, state: url.searchParams.get('state'), cookie: browser.split(';')[0],
    callback: `/callback?state=${url.searchParams.get('state')}&code=fixture-code`,
  };
}
function provider(t, f, { grant = {}, duringExchange } = {}) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if(new URL(url).pathname==='/drive/v3/about'){f.calls.identity.push(String(url));return Response.json({user:{permissionId:'00000000000000000001'}});}
    f.calls.provider.push({ url: String(url), options });
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    assert.equal(options.redirect, 'manual');
    if (duringExchange) await duringExchange();
    return Response.json({ access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token',
      scope: SCOPES.join(' '), token_type: 'Bearer', expires_in: 3600, ...grant });
  });
}
const tokenRow = f => f.db.prepare('SELECT * FROM google_cloud_connections').get();
async function connected(f) {
  const response = await f.call('/status', { headers: f.owner });
  assert.equal(response.status, 200);
  return (await response.json()).connected;
}
function cleanReturn(response) {
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), `${PREFIX}/result`);
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.match(response.headers.get('Set-Cookie'), /Max-Age=0/);
}

test('callback exchanges PKCE once and stores only sealed tokens; status never returns credentials', async t => {
  const f = await fixture(t), consent = await flow(f);
  provider(t, f);
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.provider.length, 1);
  const exchange = f.calls.provider[0];
  assert.equal(exchange.options.redirect, 'manual');
  assert.equal(exchange.options.method, 'POST');
  assert.ok(exchange.options.signal instanceof AbortSignal);
  const body = new URLSearchParams(exchange.options.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('redirect_uri'), f.env.GOOGLE_OAUTH_REDIRECT_URI);
  assert.equal(body.get('client_id'), f.env.GOOGLE_CLIENT_ID);
  assert.equal(body.get('client_secret'), f.env.GOOGLE_CLIENT_SECRET);
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')))).toString('base64url');
  assert.equal(challenge, consent.url.searchParams.get('code_challenge'));
  const row = tokenRow(f);
  assert.equal(row.verifier_sealed, null);
  assert.equal(row.claimed, 1);
  assert.ok(row.token_sealed, 'token persistence decision reached');
  const serialized = JSON.stringify(row);
  for (const value of ['fixture-code', 'fixture-access-token', 'fixture-refresh-token', consent.state,
    consent.cookie.split('=')[1], body.get('code_verifier'), f.env.GOOGLE_CLIENT_SECRET]) {
    assert.ok(!serialized.includes(value), 'durable row must not contain raw OAuth material');
  }
  const { readGoogleCloudToken } = await import('../src/lib/google-consent.js');
  const token = await readGoogleCloudToken(f.env);
  assert.ok(token.refresh_token === 'fixture-refresh-token', 'sealed credential can be recovered only inside the Worker');
  assert.equal(token.expires_at, NOW + 3600_000);
  assert.equal(await connected(f), true);
  const status = await f.call('/status', { headers: f.owner });
  const statusText = await status.text();
  assert.ok(!/fixture-(access|refresh)-token|token_sealed|ciphertext/.test(statusText));
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.provider.length, 1, 'replayed callback never exchanges twice after a successful exchange');
});

test('owner and CSRF gates exclude anonymous, admin-only, proxy and scoped sessions', async t => {
  const f = await fixture(t);
  await flow(f);
  const { createGrant } = await import('../src/lib/auth-store.js');
  await createGrant(f.env, { grantId: 'cap_fixture', displayName: 'Scoped fixture',
    capabilities: ['ask', 'administer'], expiresAt: NOW + 60_000, createdBy: 'owner' });
  f.db.exec("INSERT INTO owner_passkeys (credential_id,public_key_jwk,alg,sign_count,nickname,created_at,grant_id,document_grant_id) VALUES ('fixture-grant','{}',-7,0,'Scoped',1,'cap_fixture',NULL)");
  const scoped = (await mintSessionCookie(f.env, 1, { grantId: 'cap_fixture', credentialId: 'fixture-grant' })).split(';')[0];
  const { ownerSessionPrincipal } = await import('../src/lib/owner-auth.js');
  const principal = await ownerSessionPrincipal(new Request(`${BASE}${PREFIX}/status`, {
    headers: { Cookie: scoped, 'X-Brain-App': '1' },
  }), f.env);
  assert.equal(principal?.kind, 'grant', 'green control: scoped cookie resolves to a live grant');
  assert.equal(principal?.denied, undefined);
  for (const headers of [{}, { 'X-Admin-Key': f.env.ADMIN_KEY }, { 'X-Admin-Key': 'fixture-proxy' },
    { Cookie: f.owner.Cookie }, { Cookie: scoped, 'X-Brain-App': '1' }]) {
    for (const [path, method] of [['/start', 'POST'], ['/status', 'GET'], ['/disconnect', 'POST']]) {
      const response = await f.call(path, { method, headers });
      assert.equal(response.status, 401);
    }
  }
  assert.ok(tokenRow(f).state_hash, 'green control pending row survives all unauthorized requests');
  assert.equal(f.calls.provider.length, 0);
});

test('wrong browser, missing cookie, wrong state, duplicates and expiry reach validation without exchanging', async t => {
  const f = await fixture(t), consent = await flow(f);
  const initialReads = f.calls.sql.filter(s => /SELECT \* FROM google_cloud_connections/.test(s)).length;
  const attempts = [
    [consent.callback, {}],
    [consent.callback, { Cookie: `__Host-brain-google-consent=${'x'.repeat(43)}` }],
    [`/callback?state=${'y'.repeat(43)}&code=fixture-code`, { Cookie: consent.cookie }],
    [`${consent.callback}&state=${consent.state}`, { Cookie: consent.cookie }],
  ];
  for (const [path, headers] of attempts) cleanReturn(await f.call(path, { headers }));
  assert.ok(f.calls.sql.filter(s => /SELECT \* FROM google_cloud_connections/.test(s)).length > initialReads,
    'wrong browser and wrong state must reach the durable binding lookup');
  f.db.prepare('UPDATE google_cloud_connections SET expires_at = ?').run(NOW);
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.provider.length, 0);
  assert.equal(tokenRow(f).claimed, 0);
  assert.equal(tokenRow(f).token_sealed, null);
});

test('concurrent callbacks claim exactly once', async t => {
  const f = await fixture(t), consent = await flow(f);
  provider(t, f);
  const responses = await Promise.all([1, 2].map(() => f.call(consent.callback, { headers: { Cookie: consent.cookie } })));
  responses.forEach(cleanReturn);
  assert.equal(f.calls.provider.length, 1);
  assert.equal(await connected(f), true);
});

for (const [label, grant] of [
  ['write scope', { scope: `${SCOPES.join(' ')} https://www.googleapis.com/auth/drive` }],
  ['partial grant', { scope: SCOPES[0] }],
  ['missing scopes', { scope: undefined }],
  ['missing refresh token', { refresh_token: undefined }],
  ['missing access token', { access_token: undefined }],
  ['invalid expiry', { expires_in: '3600' }],
]) test(`provider ${label} cannot create a connected credential`, async t => {
  const f = await fixture(t), consent = await flow(f);
  provider(t, f, { grant });
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.provider.length, 1, 'token validation reached after provider exchange');
  assert.equal(tokenRow(f).claimed, 1);
  assert.equal(tokenRow(f).token_sealed, null);
  assert.equal(await connected(f), false);
});

test('denial consumes the pending flow and strips provider errors', async t => {
  const f = await fixture(t), consent = await flow(f);
  const response = await f.call(`/callback?state=${consent.state}&error=access_denied&error_description=fixture-private-detail`, { headers: { Cookie: consent.cookie } });
  cleanReturn(response);
  assert.equal(tokenRow(f).claimed, 1, 'denial reached and consumed its exact pending flow');
  assert.equal(f.calls.provider.length, 0);
  assert.equal(await response.text(), '');
  assert.equal(await connected(f), false);
});

test('sealing authenticates the row purpose, client and installation origin', async t => {
  const f = await fixture(t), consent = await flow(f);
  const pendingSeal = tokenRow(f).verifier_sealed;
  provider(t, f);
  await f.call(consent.callback, { headers: { Cookie: consent.cookie } });
  assert.equal(await connected(f), true, 'green control before binding mutations');
  const { readGoogleCloudToken } = await import('../src/lib/google-consent.js');
  for (const env of [{ ...f.env, GOOGLE_CLIENT_ID: 'other-client' },
    { ...f.env, GOOGLE_OAUTH_REDIRECT_URI: `https://other.invalid${PREFIX}/callback` },
    { ...f.env, GOOGLE_TOKEN_SEAL_KEY: Buffer.alloc(32, 8).toString('base64') }]) {
    await assert.rejects(() => readGoogleCloudToken(env));
  }
  const tokenSeal = tokenRow(f).token_sealed;
  f.db.prepare('UPDATE google_cloud_connections SET token_sealed = ?').run(pendingSeal);
  await assert.rejects(() => readGoogleCloudToken(f.env), 'PKCE ciphertext cannot become a token');
  const tampered = JSON.parse(tokenSeal);
  tampered.ciphertext = (tampered.ciphertext[0] === 'A' ? 'B' : 'A') + tampered.ciphertext.slice(1);
  f.db.prepare('UPDATE google_cloud_connections SET token_sealed = ?').run(JSON.stringify(tampered));
  const response = await f.call('/status', { headers: f.owner });
  assert.equal(response.status, 503, 'tampered token must not show connected');
});

test('disconnect and a newer start fence an exchange already in flight', async t => {
  const f = await fixture(t);
  for (const action of ['disconnect', 'restart']) {
    const consent = await flow(f);
    provider(t, f, { duringExchange: async () => {
      if (action === 'disconnect') {
        const response = await f.call('/disconnect', { method: 'POST', headers: f.owner });
        assert.equal(response.status, 200);
      } else await flow(f);
    } });
    const before = f.calls.provider.length;
    cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
    assert.equal(f.calls.provider.length, before + 1, 'exchange must be in flight at the fence');
    assert.equal(await connected(f), false);
  }
});

test('disconnect removes the sealed credential even if the Google client secret is absent', async t => {
  const f = await fixture(t), consent = await flow(f);
  provider(t, f);
  await f.call(consent.callback, { headers: { Cookie: consent.cookie } });
  assert.equal(await connected(f), true);
  delete f.env.GOOGLE_CLIENT_SECRET;
  const response = await f.call('/disconnect', { method: 'POST', headers: f.owner });
  assert.equal(response.status, 200);
  assert.equal(tokenRow(f), undefined);
  assert.equal(f.calls.provider.length, 1, 'disconnect never contacts Google');
});

test('the real consent callback works with the Worker manual-redirect transport contract', async t => {
  const f=await fixture(t),consent=await flow(f);const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const endpoint=new URL(url);
    calls.push([endpoint.origin,endpoint.pathname,options.redirect]);
    assert.equal(options.redirect,'manual','Workerd must never follow a provider redirect');
    if(endpoint.origin==='https://www.googleapis.com' && endpoint.pathname==='/drive/v3/about') {
      return Response.json({user:{permissionId:'00000000000000000001'}});
    }
    assert.equal(endpoint.href,'https://oauth2.googleapis.com/token');
    return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',expires_in:3600,scope:SCOPES.join(' ')});
  });
  cleanReturn(await f.call(consent.callback,{headers:{Cookie:consent.cookie}}));
  assert.deepEqual(calls,[['https://oauth2.googleapis.com','/token','manual'],
    ['https://www.googleapis.com','/drive/v3/about','manual']]);
  assert.ok(tokenRow(f).token_sealed,'the Worker-compatible exchange reached sealed persistence');
});

test('missing configuration, cross-origin writes and upgrade pause do not start consent', async t => {
  const f = await fixture(t);
  await flow(f);
  const before = tokenRow(f).state_hash;
  for (const [field, value] of [['GOOGLE_TOKEN_SEAL_KEY', 'invalid'], ['GOOGLE_CLIENT_SECRET', ''],
    ['GOOGLE_OAUTH_OBSERVABILITY_REVIEWED', '0'], ['GOOGLE_OAUTH_REDIRECT_URI', `${BASE}/wrong`],
    ['VECTOR_DRAIN_MODE', 'paused-for-upgrade']]) {
    const original = f.env[field]; f.env[field] = value;
    const response = await f.start();
    assert.equal(response.status, 503);
    f.env[field] = original;
    assert.equal(tokenRow(f).state_hash, before, 'pending decision is unchanged');
  }
  const response = await f.call('/start', { method: 'POST', headers: { ...f.owner, Origin: 'https://other.invalid' } });
  assert.equal(response.status, 403);
  assert.equal(tokenRow(f).state_hash, before);
  assert.equal(f.calls.provider.length, 0);
});

test('provider failures and oversized responses are private and cannot connect', async t => {
  const f = await fixture(t);
  const messages = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => messages.push(args));
  for (const outcome of ['throw', 'http', 'oversized', 'malformed']) {
    const consent = await flow(f);
    t.mock.method(globalThis, 'fetch', async () => {
      f.calls.provider.push({});
      if (outcome === 'throw') throw new Error('fixture-private-detail');
      if (outcome === 'http') return new Response('fixture-private-detail', { status: 400 });
      return new Response(outcome === 'oversized' ? 'x'.repeat(32_769) : '{malformed');
    });
    const before = f.calls.provider.length;
    cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
    assert.equal(f.calls.provider.length, before + 1, 'failure must occur after the exchange decision');
    assert.equal(tokenRow(f).claimed, 1);
    assert.equal(tokenRow(f).token_sealed, null);
  }
  assert.equal(messages.length, 0, 'no OAuth material or raw errors may reach logs');
});

test('public callback quota is reached and stops work before the consent lookup', async t => {
  const f = await fixture(t), consent = await flow(f);
  for (let i = 0; i < 30; i++) cleanReturn(await f.call(consent.callback, { headers: {
    Cookie: `__Host-brain-google-consent=${'z'.repeat(43)}`,
  } }));
  const lookups = f.calls.sql.filter(sql => /SELECT \* FROM google_cloud_connections/.test(sql)).length;
  assert.ok(lookups > 0, 'green control: within-quota requests reach the binding decision');
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.sql.filter(sql => /SELECT \* FROM google_cloud_connections/.test(sql)).length, lookups,
    'exhausted callback quota must stop the consent lookup');
  assert.ok(f.calls.sql.some(sql => /INSERT INTO public_request_quotas/.test(sql)), 'quota decision reached');
  assert.equal(f.calls.provider.length, 0);
  assert.equal(tokenRow(f).claimed, 0);
});

test('the real npm test dispatcher schedules the consent regression', async () => {
  const { runTestCommands, POST_LAUNCHER_TEST_COMMANDS, parseTestCommand } = await import('../../scripts/run-test-chain.mjs');
  const calls = [];
  const result = runTestCommands({
    npmExecPath: '/fixture/npm-cli.js', nodeExecutable: '/fixture/node', env: {},
    spawnSyncImpl: (command, args) => { calls.push({ command, args }); return { status: 0 }; },
    logger: { error() {} },
  });
  assert.equal(result.ok, true);
  assert.ok(calls.length > 0, 'green control: the actual dispatcher reached its spawn decision');
  assert.equal(calls.filter(c => c.args.includes('worker/test/google-consent.test.mjs')).length, 1,
    'CI must execute the consent regression exactly once');
  assert.ok(POST_LAUNCHER_TEST_COMMANDS.some(command =>
    parseTestCommand(command).args.includes('worker/test/google-consent.test.mjs')));
});

test('an in-flight consent exchange cannot publish after the durable gate closes', async t => {
  const f = await fixture(t);
  const consent = await flow(f);
  provider(t, f, { duringExchange() {
    f.db.exec("UPDATE write_barrier SET state='paused', epoch=epoch+1 WHERE id=1");
  } });
  cleanReturn(await f.call(consent.callback, { headers: { Cookie: consent.cookie } }));
  assert.equal(f.calls.provider.length, 1);
  assert.equal(tokenRow(f).claimed, 1);
  assert.equal(tokenRow(f).token_sealed, null);
  assert.equal((await f.start()).status, 503);
});

test('an outstanding or denied Google reconnect cannot show the retained grant as the new sign-in', async t => {
  const f = await fixture(t);
  provider(t,f);
  const first = await flow(f);
  await f.call(first.callback,{headers:{Cookie:first.cookie}});
  assert.equal(await connected(f),true);
  const saved = tokenRow(f).token_sealed;
  const next = await flow(f);
  for (const claimed of [0,1]) {
    if (claimed) await f.call('/callback?state='+next.state+'&error=access_denied',{headers:{Cookie:next.cookie}});
    assert.equal(tokenRow(f).claimed,claimed);
    assert.ok(saved && tokenRow(f).token_sealed === saved);
    const status = await f.call('/status',{headers:f.owner});
    assert.equal(status.status,200);
    const body = await status.json();
    assert.equal(body.connected,false);
    assert.deepEqual(body.scopes,[]);
    assert.equal(body.enrollment.enrolled,false);
    assert.equal(f.calls.provider.length,1);
  }
});

test('browser return distinguishes a stale Google tab without clearing the pending sign-in', async t => {
  const f = await fixture(t);
  provider(t,f);
  const pending = await flow(f);
  const headers = {Cookie:pending.cookie,Accept:'text/html'};
  const stale = await f.call(pending.callback+'&state=duplicate',{headers});
  assert.equal(stale.status,303);
  assert.equal(tokenRow(f).claimed,0);
  assert.equal(stale.headers.get('Location'),PREFIX+'/result?retry=1');
  assert.equal(stale.headers.get('Set-Cookie'),null);
  const page = await f.call('/result?retry=1');
  assert.match(await page.text(),/Sign-in could not be confirmed/);
  assert.equal(f.calls.provider.length,0);
  cleanReturn(await f.call(pending.callback,{headers}));
  assert.equal(await connected(f),true);
});
