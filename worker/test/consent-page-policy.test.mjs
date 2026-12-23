// The approval page lets the browser run only its own script and styles. Each
// test loads the page from the real Worker, runs only what the page's policy
// allows, and presses its real buttons against that Worker with a synthetic
// passkey. Nothing here opens a browser or leaves this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { b64u, makeCredential, signAssertion } from './webauthn-fixtures.mjs';

const ORIGIN = 'https://brain.invalid';
const CALLBACK = 'https://assistant.invalid/callback';
const MINUTE = 60_000;
const NOT_THIS_PASSKEY = "That passkey didn't work, so nothing was connected. Choose Approve with passkey to try again. " +
  "If it still doesn't work, use the device where you first set up your passkey.";
const bytes = value => Uint8Array.from(Buffer.from(value, 'base64url')).buffer;

const policyOf = response => Object.fromEntries(response.headers.get('Content-Security-Policy').split(';')
  .map(rule => rule.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? null;
/** Every inline block of one kind, with the nonce its opening tag carries. */
const blocks = (html, kind) => [...html.matchAll(new RegExp(`<${kind}(\\s[^>]*)?>([\\s\\S]*?)</${kind}>`, 'gi'))]
  .map(([, tag = '', content]) => ({ nonce: attribute(tag, 'nonce'), src: attribute(tag, 'src'), content }));
const allowed = (block, sources) => block.nonce !== null && sources.includes(`'nonce-${block.nonce}'`);

async function setup(t, { pilot, signedIn = false }) {
  const clock = { now: Date.UTC(2026, 11, 15, 12) };
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('the page must stay on its own Brain'); });
  const f = await createProductFixture({ env: pilot ? { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } : {} });
  t.after(() => f.close());
  const passkey = await makeCredential({ rpId: 'brain.invalid' });
  f.raw(`INSERT INTO owner_passkeys (credential_id, public_key_jwk, alg, sign_count, nickname, created_at)
    VALUES (?, ?, -7, 0, 'Owner device', ?)`, passkey.credentialId,
  JSON.stringify(await crypto.subtle.exportKey('jwk', passkey.pair.publicKey)), clock.now);
  const registered = await (await f.post('/oauth/register', {
    client_name: 'Assistant', redirect_uris: [CALLBACK] })).json();
  const query = new URLSearchParams({ client_id: registered.client_id, redirect_uri: CALLBACK, response_type: 'code',
    scope: 'librarian', resource: `${ORIGIN}/mcp`, state: 'fixture-state', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update('v'.repeat(64)).digest('base64url') });
  const load = () => f.worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${query}`, { headers: { Accept: 'text/html' } }),
    f.env, { waitUntil() {} });
  const jar = { cookie: signedIn ? (await f.ownerHeaders({ credentialId: passkey.credentialId })).Cookie : null };
  return { ...f, clock, passkey, jar, load, codes: () => f.first('SELECT COUNT(*) AS n FROM oauth_codes').n };
}

/** Load the page as a browser would: a script the policy refuses never runs. */
async function open(f) {
  const response = await f.load();
  const html = await response.text(), policy = policyOf(response);
  const elements = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) =>
    [id, { hidden: true, disabled: false, checked: false, textContent: '' }]));
  const location = { href: '', origin: ORIGIN }, calls = [];
  const page = { html, policy, response, elements, location, calls, prompts: 0,
    // Which passkey answers the device's window, and what happens meanwhile.
    device: { key: f.passkey, id: f.passkey.credentialId, wait: 0 } };
  const fetch = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Origin', ORIGIN);
    if (f.jar.cookie) headers.set('Cookie', f.jar.cookie);
    const answer = await f.worker.fetch(new Request(ORIGIN + path, { ...init, headers }), f.env, { waitUntil() {} });
    const cookie = answer.headers.get('Set-Cookie');
    if (cookie) f.jar.cookie = cookie.split(';')[0];
    calls.push(`${path.split('?')[0]} ${answer.status}`);
    return answer;
  };
  const get = async ({ publicKey }) => {
    page.prompts++;
    f.clock.now += page.device.wait;
    const signed = await signAssertion({ pair: page.device.key.pair, rpId: publicKey.rpId,
      challenge: b64u(publicKey.challenge), origin: ORIGIN, counter: page.prompts });
    return { id: page.device.id, response: { authenticatorData: bytes(signed.authenticatorData),
      clientDataJSON: bytes(signed.clientDataJSON), signature: bytes(signed.signature) } };
  };
  for (const script of blocks(html, 'script').filter(block => allowed(block, policy['script-src'])))
    new Function('document', 'fetch', 'navigator', 'location', script.content)(
      { getElementById: id => elements.get(id) ?? null }, fetch, { credentials: { get } }, location);
  page.press = async id => {
    assert.equal(typeof elements.get(id).onclick, 'function', 'the policy must let the page wire its buttons');
    await elements.get(id).onclick();
    return elements.get('err');
  };
  return page;
}

function connected(page, f) {
  const target = new URL(page.location.href);
  assert.equal(target.origin + target.pathname, CALLBACK);
  assert.ok(target.searchParams.get('code'));
  assert.equal(target.searchParams.get('state'), 'fixture-state');
  assert.equal(page.elements.get('err').hidden, true);
  assert.equal(f.codes(), 1);
}

for (const pilot of [false, true]) {
  const mode = pilot ? 'renewable sign-in' : 'one-time sign-in';

  test(`${mode}: every script and style on the approval page carries this answer's nonce`, async t => {
    const f = await setup(t, { pilot });
    const page = await open(f), { html, policy, response } = page;
    const [nonce] = policy['script-src'];
    assert.match(nonce, /^'nonce-[A-Za-z0-9_-]{22,}'$/);
    assert.deepEqual(policy, { 'default-src': ["'none'"], 'script-src': [nonce], 'style-src': [nonce],
      'img-src': ["'self'", 'data:'], 'connect-src': ["'self'"], 'base-uri': ["'none'"],
      'form-action': ["'none'"], 'frame-ancestors': ["'none'"] });
    for (const [kind, count] of [['script', 1], ['style', 1]]) {
      const found = blocks(html, kind);
      assert.equal(found.length, count);
      assert.equal([...html.matchAll(new RegExp(`<${kind}\\b`, 'gi'))].length, count, `an unread <${kind}> tag`);
      for (const block of found) {
        assert.ok(allowed(block, [nonce]), `a ${kind} without the nonce would be refused`);
        assert.equal(block.src, null);
      }
    }
    // Nothing else on the page may depend on a permission the policy withholds.
    const markup = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
    assert.doesNotMatch(markup, /\s(?:on[a-z]+|style)\s*=|javascript:|<(?:iframe|object|embed|form|base)\b/i);
    for (const [, url] of markup.matchAll(/<(?:link|img|script)\b[^>]*\s(?:href|src)="([^"]*)"/gi)) assert.match(url, /^data:/);
    assert.equal(response.headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=(), payment=()',
      'the list must never take away the passkey window');
    assert.equal(response.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.notEqual(policyOf(await f.load())['script-src'][0], nonce, 'each answer gets a new nonce');
  });

  test(`${mode}: approve signs in with the passkey and returns a code to the assistant`, async t => {
    const f = await setup(t, { pilot });
    const page = await open(f);
    await page.press('approve');
    connected(page, f);
    assert.equal(page.prompts, pilot ? 2 : 1);
    assert.ok(page.calls.includes('/auth/login/verify 200'));
  });

  test(`${mode}: cancel returns a refusal and connects nothing`, async t => {
    const f = await setup(t, { pilot });
    const page = await open(f);
    await page.press('deny');
    const target = new URL(page.location.href);
    assert.equal(target.origin + target.pathname, CALLBACK);
    assert.deepEqual(Object.fromEntries(target.searchParams), { error: 'access_denied', iss: ORIGIN, state: 'fixture-state' });
    assert.equal(page.prompts, 0);
    assert.equal(f.codes(), 0);
    if (pilot) assert.equal(f.first('SELECT state FROM connector_consent_intents').state, 'cancelled');
  });

  for (const [cause, change] of [
    ['a wrong proof', async (f, device) => { device.key = await makeCredential({ rpId: 'brain.invalid' }); }],
    ['an unknown passkey', async (f, device) => {
      device.key = await makeCredential({ rpId: 'brain.invalid' }); device.id = device.key.credentialId; }],
    ['a sign-in that took too long', async (f, device) => { device.wait = 6 * MINUTE; }],
  ]) test(`${mode}: ${cause} gets one plain sentence, connects nothing and can be tried again`, async t => {
    const f = await setup(t, { pilot });
    const page = await open(f), mine = { ...page.device };
    await change(f, page.device);
    const message = await page.press('approve');
    assert.equal(page.calls.at(-1), '/auth/login/verify 403');
    assert.equal(message.textContent, NOT_THIS_PASSKEY);
    assert.equal(message.hidden, false);
    assert.equal(page.location.href, '');
    assert.equal(f.jar.cookie, null);
    assert.equal(f.codes(), 0);
    assert.equal(page.elements.get('approve').disabled, false);
    // The renewable request itself lasts two minutes, so start it again then.
    const next = pilot && cause === 'a sign-in that took too long' ? await open(f) : page;
    Object.assign(next.device, mine);
    await next.press('approve');
    connected(next, f);
  });
}

test('renewable sign-in: a refused approval of a signed-in owner gets the same sentence', async t => {
  const f = await setup(t, { pilot: true, signedIn: true });
  const page = await open(f), mine = { ...page.device };
  page.device.key = await makeCredential({ rpId: 'brain.invalid' });
  const message = await page.press('approve');
  assert.deepEqual(page.calls, ['/oauth/authorize/decision 200', '/oauth/authorize/decision 403']);
  assert.equal(message.textContent, NOT_THIS_PASSKEY);
  assert.equal(f.codes(), 0);
  Object.assign(page.device, mine);
  await page.press('approve');
  connected(page, f);
});

test('renewable sign-in: an approval that waited too long says to start again', async t => {
  const f = await setup(t, { pilot: true, signedIn: true });
  const page = await open(f);
  page.device.wait = 3 * MINUTE;
  const message = await page.press('approve');
  assert.equal(page.calls.at(-1), '/oauth/authorize/decision 410');
  assert.equal(message.textContent,
    'This approval has expired or was already used. Start the connection again from your assistant.');
  assert.equal(page.location.href, '');
  assert.equal(f.codes(), 0);
});
