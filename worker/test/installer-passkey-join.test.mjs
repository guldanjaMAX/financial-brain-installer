// Entirely offline: actual invitation helper, owner handlers, SQL, page script,
// WebAuthn registration and signature verification. No browser or credential store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { randomBytes, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = process.env.BRAIN_JOIN_PRODUCT_ROOT ? pathToFileURL(resolve(process.env.BRAIN_JOIN_PRODUCT_ROOT) + '/') : new URL('../../',import.meta.url);
const { beginInstallerPasskey, readInstallerPasskeyStatus } = await import(new URL('operations/installer-passkey.mjs',root));
const { installerPasskeyPage } = await import(new URL('worker/src/lib/installer-passkey-page.js',root));
const { handleInstallerAttempt, INSTALLER_ATTEMPT_PATH } = await import(new URL('worker/src/lib/installer-passkey.js',root));
const { handleOwnerAuth, ownerNavigationPrincipal } = await import(new URL('worker/src/lib/owner-auth.js',root));
const { consumeEnrollmentCode, peekEnrollmentCode, storePasskey } = await import(new URL('worker/src/lib/auth-store.js',root));
const host = 'brain.example.invalid', account = 'a'.repeat(32);
const fixedNow = 1800000000000;
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const unb64 = value => Buffer.from(value, 'base64url');
const hash = bytes => createHash('sha256').update(bytes).digest();
async function fixture(t) {
  t.mock.method(Date, 'now', () => fixedNow);
  const full = await createProductFixture({productRoot:fileURLToPath(root)});
  t.after(()=>full.close());
  const sql=full.sqlite, env=full.env, calls=full.seen.sql;
  sql.exec(readFileSync(new URL('migrations/installer/0001_attempts.sql',root),'utf8'));
  const httpCalls = [];
  async function http(address, init) {
    const url = new URL(address); httpCalls.push({ path: url.pathname, method: init.method });
    return handleInstallerAttempt(env, new Request(url, init), url, url.pathname);
  }
  async function auth(path, payload, { hostname = host, origin = 'https://' + host, cookie, headers = {} } = {}) {
    const url = new URL('https://' + hostname + path);
    const request = new Request(url, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Brain-App': '1', 'X-Brain-Installer': '1', Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}), ...headers,
    }, body: JSON.stringify(payload) });
    return handleOwnerAuth(env, request, url, path);
  }
  const manifest = { brain: { domain: host }, infrastructure: { cloudflare: { account_id: account } } };
  async function begin() {
    let navigation;
    const attempt = await beginInstallerPasskey({ manifest, hostname: host, account, http,
      openPrivate(uri) { navigation = new URL(uri); } });
    const fragment = new URLSearchParams(navigation.hash.slice(1));
    return { attempt, navigation, code: fragment.get('enroll') };
  }
  return { env, sql, calls, httpCalls, auth, begin, http, manifest };
}
function cbor(value) {
  const head = (major, n) => n < 24 ? Buffer.from([major * 32 + n]) : n < 256 ? Buffer.from([major * 32 + 24, n]) : Buffer.from([major * 32 + 25, n >> 8, n & 255]);
  if (typeof value === 'number') return head(value < 0 ? 1 : 0, value < 0 ? -1 - value : value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') { const bytes = Buffer.from(value); return Buffer.concat([head(3, bytes.length), bytes]); }
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }), id = Buffer.from('offline-credential');
  const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, unb64(jwk.x)], [-3, unb64(jwk.y)]]);
  const client = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  let creates = 0, gets = 0;
  return { counts: () => ({ creates, gets }),
    async create({ publicKey: options }) {
      creates++; assert.equal(options.rp.id, host); assert.equal(options.authenticatorSelection.userVerification, 'required');
      const clientDataJSON = client('webauthn.create', b64(options.challenge), 'https://' + host);
      const authData = Buffer.concat([hash(host), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, cbor(cose)]);
      return { response: { clientDataJSON, attestationObject: cbor(new Map([['fmt', 'none'], ['authData', authData], ['attStmt', new Map()]])) } };
    },
    async get({ publicKey: options }) {
      gets++; assert.equal(options.rpId, host); assert.equal(options.userVerification, 'required');
      const clientDataJSON = client('webauthn.get', b64(options.challenge), 'https://' + host);
      const authenticatorData = Buffer.concat([hash(host), Buffer.from([5, 0, 0, 0, 0])]);
      const signature = sign('sha256', Buffer.concat([authenticatorData, hash(clientDataJSON)]), privateKey);
      return { id: b64(id), response: { clientDataJSON, authenticatorData, signature } };
    }
  };
}
for (const audit of [false,true]) test('real page creates and tests the passkey with real handlers; existing owner sign-in still works'+(audit?' with current security audit':''), async t => {
  const f = await fixture(t); if (audit) enableAudit(f);
  const started = await f.begin();
  assert.equal(f.httpCalls.filter(c => c.method === 'POST').length, 1, 'admin mint reached once');
  const html = await installerPasskeyPage().text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1];
  const nodes = new Map(['address', 'status', 'continue'].map(key => [key, {
    disabled: true, hidden: false, textContent: '', addEventListener(_, fn) { this.click = fn; }
  }]));
  const device = authenticator(), calls = []; let removed = 0;
  vm.runInNewContext(script, { Uint8Array, URLSearchParams, atob, btoa, setTimeout, clearTimeout, AbortController, AbortSignal,
    document: { getElementById: key => nodes.get(key) }, window: { isSecureContext: true, PublicKeyCredential: function() {} },
    location: { hash: started.navigation.hash, pathname: '/installer/passkey', hostname: host },
    history: { replaceState() { removed++; } }, addEventListener() {}, navigator: { credentials: device },
    async fetch(route, init) {
      calls.push(route); assert.equal(init.credentials, 'same-origin'); assert.equal(init.redirect, 'error');
      return f.auth(route, JSON.parse(init.body));
    }
  });
  const button = nodes.get('continue'); assert.equal(removed, 1); assert.equal(button.disabled, false);
  await button.click();
  assert.equal(button.textContent, 'Test sign-in', nodes.get('status').textContent);
  assert.deepEqual(device.counts(), { creates: 1, gets: 0 });
  const pending = await readInstallerPasskeyStatus(started.attempt);
  assert.equal(pending.enrollment, 'verified'); assert.equal(pending.testSignIn, 'pending');
  assert.equal(await peekEnrollmentCode(f.env, started.code), null, 'invite consumed by real verified registration');
  await button.click();
  assert.equal(button.hidden, true, nodes.get('status').textContent);
  assert.deepEqual(device.counts(), { creates: 1, gets: 1 });
  assert.equal((await readInstallerPasskeyStatus(started.attempt)).testSignIn, 'verified');
  assert.deepEqual(calls, ['/api/app/signout', '/auth/register/options', '/auth/register/verify', '/api/app/signout', '/auth/login/options', '/auth/login/verify', '/api/app/signout']);
  // Existing-passkey path uses the unchanged ordinary sign-in handler and cookie.
  const ordinary = await (await f.auth('/auth/login/options', {})).json();
  const assertion = await device.get({ publicKey: { rpId: ordinary.rp_id, challenge: unb64(ordinary.challenge), userVerification: 'required' } });
  const response = await f.auth('/auth/login/verify', { credentialId: assertion.id,
    ...Object.fromEntries(Object.entries(assertion.response).map(([k, v]) => [k, b64(v)])) });
  assert.equal(response.status, 200); assert.equal((await response.json()).signed_in, true);
  const cookie = response.headers.get('Set-Cookie').split(';')[0];
  const principal = await ownerNavigationPrincipal(new Request('https://' + host + '/app', { headers: { Cookie: cookie } }), f.env);
  assert.equal(principal.kind, 'owner'); assert.equal(principal.grantId, null);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM owner_passkeys').get().n, 1);
  const replay = await f.auth('/auth/register/options', { installerAttempt: started.attempt.attempt, code: started.code });
  assert.equal(replay.status, 403); assert.equal((await replay.json()).code, 'installer_attempt_inactive');
  if (audit) {
    const {verifyAuditChain,auditCheckpoint}=await import(new URL('worker/src/lib/security-audit.js',root));
    const events=f.sql.prepare('SELECT * FROM security_audit_events ORDER BY sequence').all();
    assert.ok(events.length>1,'the complete audited ceremony reached multiple durable decisions');
    assert.equal((await verifyAuditChain(f.env,events,await auditCheckpoint(f.env))).ok,true);
  }
});
test('mint uses only this exact host, a fragment, hashed storage and a 15-minute expiry', async t => {
  const f = await fixture(t), { attempt, navigation, code } = await f.begin();
  assert.equal(navigation.origin, 'https://' + host); assert.equal(navigation.pathname, '/installer/passkey'); assert.equal(navigation.search, '');
  const row = f.sql.prepare('SELECT * FROM installer_auth_attempts').get();
  assert.equal(row.expires_at - fixedNow, 15 * 60_000); assert.equal(row.attempt_id, attempt.attempt);
  assert.equal(row.invite_hash, hash(code).toString('hex')); assert.equal(row.rp_id, host);
  assert.ok(await peekEnrollmentCode(f.env, code));
  assert.deepEqual(await consumeEnrollmentCode(f.env, code), { grantId: null, documentGrantId: null });
  assert.equal(await consumeEnrollmentCode(f.env, code), false, 'second real conditional UPDATE cannot consume again');
});
for (const mode of ['expired', 'wrong-host', 'wrong-origin', 'wrong-code', 'no-invite', 'session-present']) test('reached registration gate rejects ' + mode, async t => {
  const f = await fixture(t), started = await f.begin();
  if (mode === 'expired') t.mock.method(Date, 'now', () => fixedNow + 15 * 60_000);
  const input = { installerAttempt: started.attempt.attempt, code: mode === 'wrong-code' ? 'installer_' + 'x'.repeat(32) : mode === 'no-invite' ? '' : started.code };
  const options = mode === 'wrong-host' ? { hostname: 'other.example.invalid', origin: 'https://other.example.invalid' }
    : mode === 'wrong-origin' ? { origin: 'https://other.example.invalid' }
      : mode === 'session-present' ? { cookie: 'brain_session=synthetic-invalid-session' } : {};
  const before = f.calls.length, response = await f.auth('/auth/register/options', input, options);
  assert.equal(response.status, 403); assert.ok((await response.json()).code, 'specific ceremony rejection reached');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM owner_passkeys').get().n, 0);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM auth_challenges').get().n, 0);
  if (['expired', 'wrong-host', 'wrong-code', 'no-invite'].includes(mode)) assert.ok(f.calls.length > before, 'attempt lookup reached');
});
test('expired invitation is not consumed and a cancelled device gesture remains retryable', async t => {
  const f = await fixture(t), started = await f.begin();
  const payload = { installerAttempt: started.attempt.attempt, code: started.code };
  const options = await f.auth('/auth/register/options', payload);
  assert.equal(options.status, 200, 'options decision reached');
  assert.ok(await peekEnrollmentCode(f.env, started.code), 'no verify means no consumed invite');
  t.mock.method(Date, 'now', () => fixedNow + 15 * 60_000);
  assert.equal(await consumeEnrollmentCode(f.env, started.code), false);
  assert.equal(f.sql.prepare('SELECT used_at FROM enrollment_codes').get().used_at, null);
});
test('transport rejects another host or a redirected invitation before private opening', async t => {
  const f = await fixture(t); let opens = 0, requests = 0;
  await assert.rejects(beginInstallerPasskey({ manifest: f.manifest, hostname: 'other.example.invalid', account,
    http() { requests++; }, openPrivate() { opens++; } }), { code: 'INSTALLER_PASSKEY_BINDING_INVALID' });
  assert.equal(requests, 0);
  for (const badUrl of ['https://other.example.invalid/installer/passkey', 'https://' + host + '/app', 'https://' + host + '/installer/passkey#attempt=' + 'a'.repeat(24) + '&enroll=installer_' + 'b'.repeat(32) + '&extra=1']) {
    await assert.rejects(beginInstallerPasskey({ manifest: f.manifest, hostname: host, account,
      http() { requests++; return { ok: true, status: 200, json: async () => ({ attempt: 'a'.repeat(24), rpId: host, expiresAt: fixedNow + 900000, url: badUrl }) }; },
      openPrivate() { opens++; } }), { code: 'INSTALLER_PASSKEY_BINDING_INVALID' });
  }
  assert.equal(requests, 3, 'all response binding decisions reached'); assert.equal(opens, 0);
});

// A browser or a password-manager extension can leave the device request
// unanswered and show nothing (founder's Mac Pro, Chrome + 1Password, 12-13).
test('a device request that never answers gives the owner a way forward, and the retry enrolls once', async t => {
  const f = await fixture(t);
  const started = await f.begin();
  const html = await installerPasskeyPage().text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1];
  const nodes = new Map(['address', 'status', 'continue'].map(key => [key, {
    disabled: true, hidden: false, textContent: '', addEventListener(_, fn) { this.click = fn; }
  }]));
  const real = authenticator(), signals = [], timers = [], cleared = [], fetchSignals = []; let silent = true;
  const device = { get: real.get, create(options) {
    signals.push(options.signal);
    return silent ? new Promise(() => {}) : real.create(options);
  } };
  vm.runInNewContext(script, { Uint8Array, URLSearchParams, atob, btoa, AbortController, AbortSignal,
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearTimeout(id) { cleared.push(id); },
    document: { getElementById: key => nodes.get(key) }, window: { isSecureContext: true, PublicKeyCredential: function() {} },
    location: { hash: started.navigation.hash, pathname: '/installer/passkey', hostname: host },
    history: { replaceState() {} }, addEventListener() {}, navigator: { credentials: device },
    async fetch(route, init) { fetchSignals.push(init.signal); return f.auth(route, JSON.parse(init.body)); }
  });
  const button = nodes.get('continue'), status = nodes.get('status');
  const first = button.click();
  for (let turn = 0; turn < 200 && signals.length < 1; turn++) await new Promise(setImmediate);
  assert.equal(signals.length, 1, 'device request reached');
  assert.ok(fetchSignals.every(signal => signal instanceof AbortSignal), 'every page request has a time limit');
  assert.equal(button.disabled, true); assert.equal(status.textContent, '');
  assert.equal(timers.length, 1); assert.ok(timers[0].ms >= 10_000 && timers[0].ms <= 30_000, 'wait is 10 to 30 seconds');
  timers[0].fn();
  assert.equal(button.disabled, false, 'the owner can press the button again');
  assert.match(status.textContent, /If no passkey window appeared, press the button again/);
  assert.match(status.textContent, /password manager such as 1Password/);
  assert.equal(signals[0].aborted, false, 'a slow but real device window is not cancelled by the wait');
  assert.equal((await readInstallerPasskeyStatus(started.attempt)).enrollment, 'pending');
  silent = false;
  await button.click(); await first;
  assert.equal(signals[0].aborted, true, 'the new press ends the unanswered request');
  assert.equal(signals.length, 2);
  assert.equal(button.textContent, 'Test sign-in', status.textContent);
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /Your passkey is ready/);
  assert.deepEqual(cleared, [1, 2], 'both waits were cleared');
  timers[0].fn(); timers[1].fn();
  assert.match(status.textContent, /Your passkey is ready/, 'a late timer cannot overwrite the result');
  assert.equal((await readInstallerPasskeyStatus(started.attempt)).enrollment, 'verified');
  assert.equal(await peekEnrollmentCode(f.env, started.code), null, 'the invitation was used exactly once');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM owner_passkeys').get().n, 1);
  assert.doesNotMatch(html, /sessionStorage|localStorage/, 'the private code is never stored');
});

test('the actual shipped enrollment page describes creation and retains private headers and the 16px floor', async () => {
  const response = installerPasskeyPage(), html = await response.text();
  assert.match(html, /<h1>Create your passkey to open your Brain<\/h1>/);
  assert.doesNotMatch(html, /Continue with a passkey|Welcome back/);
  assert.match(html, /font: 1\.125rem/);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
});


test('installer enrollment retains the recovery generation fence atomically',async t=>{
  const f=await fixture(t), started=await f.begin();
  const row=f.sql.prepare('SELECT * FROM installer_auth_attempts').get();
  await consumeEnrollmentCode(f.env,started.code);
  const installerAttempt={attemptId:row.attempt_id,account:row.account_id,rpId:row.rp_id,inviteHash:row.invite_hash};
  const before=f.calls.length;
  await assert.rejects(storePasskey(f.env,{credentialId:'stale-installer-credential',jwk:{kty:'EC'},alg:-7,signCount:0,
    expectedGeneration:0,installerAttempt}));
  assert.ok(f.calls.slice(before).some(sql=>/session_generation/.test(sql)),'generation-fenced insert reached');
  assert.equal(f.sql.prepare('SELECT count(*) n FROM owner_passkeys').get().n,0);
  assert.equal(f.sql.prepare('SELECT enrolled_at FROM installer_auth_attempts').get().enrolled_at,null,'attempt update rolled back');
});

function enableAudit(f) {
  Object.assign(f.env,{AUDIT_ENABLED:'1',AUDIT_SIGNING_KEY:randomBytes(32).toString('hex'),
    AUDIT_LOG_ID:crypto.randomUUID(),AUDIT_KEY_ID:crypto.randomUUID(),AUDIT_CLOCK:()=>fixedNow});
}
test('installer invitation and its current audit receipt commit together',async t=>{
  const f=await fixture(t);enableAudit(f);
  await f.begin();
  assert.ok(f.calls.some(sql=>/INSERT INTO installer_auth_attempts/.test(sql)),'invitation decision reached');
  const events=f.sql.prepare('SELECT * FROM security_audit_events ORDER BY sequence').all();
  assert.equal(events.length,1,'the new installer invitation follows the existing enrollment audit contract');
  assert.equal(JSON.parse(events[0].event_json).action,'enrollment_issue');
  const {verifyAuditChain,auditCheckpoint}=await import(new URL('worker/src/lib/security-audit.js',root));
  assert.equal((await verifyAuditChain(f.env,events,await auditCheckpoint(f.env))).ok,true);
});
test('an unavailable audit receipt cannot leave an installer invitation behind',async t=>{
  const f=await fixture(t);enableAudit(f);delete f.env.AUDIT_SIGNING_KEY;
  const before=f.calls.length;
  await assert.rejects(f.begin(),{code:'INSTALLER_PASSKEY_UNAVAILABLE'});
  assert.ok(f.calls.slice(before).some(sql=>/security_audit/.test(sql)),'durable audit decision reached');
  assert.equal(f.sql.prepare('SELECT count(*) n FROM installer_auth_attempts').get().n,0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM enrollment_codes').get().n,0);
});

test('installer passkey spacing leaves the address and primary action room in short windows', async () => {
  const html = await installerPasskeyPage().text();
  const main = html.match(/<main>([\s\S]*?)<\/main>/)[1];
  assert.match(main, /<h1>Create your passkey to open your Brain<\/h1>\s*<p>Brain address <strong id="address"><\/strong><\/p>\s*<p>Your device[^<]+<\/p>\s*<button[^>]+>Create my passkey<\/button>/);
  const css = html.match(/<style[^>]*>([\s\S]+?)<\/style>/)[1];
  assert.match(css, /#address\s*\{[^}]*overflow-wrap: anywhere/);
  assert.match(css, /button\s*\{[^}]*min-height: 48px/);
  // Conservative line budget, not a substitute for a rendered viewport check.
  // Allow two heading lines, eight wrapped address lines and four for device help.
  const rule = selector => css.split(selector+' {')[1]?.split('}')[0] || '';
  const rem = (selector,property,fallback) => {
    const value = rule(selector).split(property+': ')[1]?.split(';')[0];
    return value === undefined ? fallback : parseFloat(value)*16;
  };
  const heading = rem('h1','font-size',36);
  const gap = rem('p','margin',18);
  const top = rem('body','padding',32) + rem('h1','margin',heading*0.67);
  const buttonBottom = top + heading*1.15*2 + 3*gap + 12*18*1.5 + 54;
  for (const height of [700,560]) assert.ok(buttonBottom <= height, 'estimated button bottom '+buttonBottom+' at '+height);
});
