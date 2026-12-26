/**
 * The browser consent page must hand the browser a WORKING query string.
 *
 * WHY THIS EXISTS. /oauth/authorize is the only approval surface a connector
 * has: the CLI mints no connector token, so Claude and ChatGPT land here or
 * nowhere. The page renders a tiny inline script that holds the authorize
 * query in a JS string and uses it twice — Approve re-POSTs it to
 * /oauth/authorize/decision, Cancel parses redirect_uri and state out of it.
 *
 * The query used to be HTML-escaped on its way into that script. HTML escaping
 * is right for text a person reads and wrong for a value a script parses: it
 * turned every "&" into "&amp;", so URLSearchParams saw one parameter named
 * "amp;redirect_uri" and no redirect_uri at all. Approve 400'd on "unknown
 * client or redirect_uri" and Cancel navigated to the string "null". Both
 * buttons, every time, for every client.
 *
 * The escaping still has to be there — the page is raw-text HTML and an
 * unescaped value could close the <script> — so this suite pins BOTH halves:
 * the query survives as a parseable query string, AND nothing reflected into
 * the page can end the script element or inject markup.
 *
 * Driven through the real worker fetch handler on the real migrations via the
 * product-contract fixture. Nothing about the flow is reimplemented here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import { createProductFixture } from "./product-contract-fixture.mjs";

const ORIGIN = "https://brain.invalid";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const b64u = (buffer) => buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ctx = { waitUntil() {}, passThroughOnException() {} };

test('MJ3 every remote profile discloses its actual bank capability before owner approval', async () => {
  const fixture = await createProductFixture();
  try {
    for (const scope of ['librarian','structured-contributor','technician','break-glass']) {
      const {html} = await consentPage(fixture, {clientName:'Owner connector',scope});
      if (['librarian','structured-contributor'].includes(scope)) {
        assert.match(html,/See bank and card transactions and balances/);
        assert.match(html,/balances, account names with last 4 digits, and money records/);
        assert.match(html,/read-only money tools/);
      } else {
        assert.match(html,/cannot read bank or card transactions/);
        assert.doesNotMatch(html,/See bank and card transactions|It can also read your bank/);
      }
    }
  } finally { fixture.close(); }
});

async function consentPage(fixture, { clientName = "Claude", state = "xyz", scope = null, rawQuery = null } = {}) {
  const registered = await (await fixture.post("/oauth/register", {
    client_name: clientName, redirect_uris: [REDIRECT],
  })).json();
  assert.ok(registered.client_id, "dynamic registration must succeed before consent can be tested");
  assert.deepEqual(registered.grant_types,
    fixture.env.BRAIN_CONNECTOR_CONSENT_PILOT === '1' || fixture.env.CONNECTOR_RENEWAL_PILOT === '1'
      ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
    'renewal is advertised only under the common pilot opt-in');

  const verifier = b64u(randomBytes(48));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const query = rawQuery
    ? rawQuery(registered.client_id, challenge)
    : new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: REDIRECT,
      response_type: "code",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(scope ? { scope } : {}),
      ...(fixture.env.BRAIN_CONNECTOR_CONSENT_PILOT === '1' ? { resource: ORIGIN + '/mcp' } : {}),
    }).toString();

  const response = await fixture.worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${query}`), fixture.env, ctx);
  assert.equal(response.status, 200, "a validly registered client must reach the consent screen");
  return { registered, verifier, challenge, headers: response.headers, html: await response.text() };
}

/**
 * Lift the literal the page actually emitted and evaluate it as JavaScript,
 * exactly as the browser would, so the assertions below are about the real
 * runtime value rather than a guess at what the template produced.
 */
function consentQuery(html) {
  const script = html.match(/<script nonce="[\w-]{24}">([\s\S]*?)<\/script>/);
  assert.ok(script, "the consent page must still carry its inline ceremony script");
  assert.match(script[1], /const q = /, "the ceremony script must still bind the authorize query to q");
  const literal = script[1].match(/const q = ((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^'\\]|\\.)*'));/);
  assert.ok(literal,
    "q is not a well-formed, terminated string literal — reflected input broke out of it:\n" +
    script[1].slice(script[1].indexOf("const q = "), script[1].indexOf("const q = ") + 400));
  // The two real consumers, quoted from the shipped script so this test stays
  // anchored to them: if either stops reading q this way, fix the test with
  // the code rather than letting it drift green.
  assert.match(script[1], /fetch\("\/oauth\/authorize\/decision\?" \+ q/,
    "Approve must still re-POST q to the decision endpoint");
  assert.match(script[1], /new URLSearchParams\(q\)/,
    "Cancel must still parse redirect_uri and state out of q");
  try {
    // eslint-disable-next-line no-new-func -- evaluating the page's own literal is the point
    return new Function(`return ${literal[1]};`)();
  } catch (error) {
    assert.fail(`the emitted q literal is not valid JavaScript, so the whole page is dead: ${error.message}`);
  }
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

async function runConsentApproval(html, responses, { click = 'approve', credentialResult } = {}) {
  const script = html.match(/<script nonce="[\w-]{24}">([\s\S]*?)<\/script>/);
  assert.ok(script, "the real consent page must provide the script under test");
  const elements = new Map([
    ["approve", { disabled: false, onclick: null }],
    ["deny", { onclick: null }],
    ["err", { hidden: true, textContent: "" }],
  ]);
  const calls = [];
  const requests = [];
  let credentialCalls = 0;
  const fetch = async (path, options) => {
    calls.push(path);
    requests.push(options?.body ? JSON.parse(options.body) : null);
    assert.ok(responses.length > 0, `unexpected consent-page request: ${path}`);
    return responses.shift();
  };
  const location = { origin: ORIGIN, href: "" };
  const navigator = { credentials: { get: async () => {
    credentialCalls++;
    return credentialResult !== undefined ? credentialResult : ({
    id: "fixture-passkey",
    response: {
      authenticatorData: new Uint8Array([1]),
      clientDataJSON: new Uint8Array([2]),
      signature: new Uint8Array([3]),
    },
    });
  } } };
  const execute = new Function(
    "document", "fetch", "navigator", "location", "URLSearchParams",
    "Uint8Array", "atob", "btoa", "encodeURIComponent",
    script[1],
  );
  execute(
    { getElementById: (id) => elements.get(id) },
    fetch,
    navigator,
    location,
    URLSearchParams,
    Uint8Array,
    atob,
    btoa,
    encodeURIComponent,
  );
  const approve = elements.get("approve");
  assert.equal(typeof approve.onclick, "function", "the approval decision point must be wired");
  await elements.get(click).onclick();
  return { calls, requests, credentialCalls, location, error: elements.get("err") };
}

test('pilot page always requests fresh consent with a warm session', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
  const fixture = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } });
  try {
    const { html } = await consentPage(fixture, { clientName: 'Assistant' });
    const run = await runConsentApproval(html, [
      jsonResponse(200, { challenge: 'AQ', rp_id: 'brain.invalid' }),
      jsonResponse(200, { redirect: 'https://assistant.invalid/callback' }),
    ]);
    assert.equal(run.calls.length, 2);
    assert.ok(run.calls.every(path => path.startsWith('/oauth/authorize/decision?')));
    assert.deepEqual(run.requests[0], { action: 'options' });
    assert.ok(run.requests[1].assertion.signature);
    assert.equal(run.credentialCalls, 1);
    assert.equal(run.location.href, 'https://assistant.invalid/callback');
    assert.equal(run.error.hidden, true);
  } finally { fixture.close(); }
});

test('pilot page signs in when needed and then runs a separate fresh consent ceremony', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
  const fixture = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } });
  try {
    const { html } = await consentPage(fixture, { clientName: 'Assistant' });
    const run = await runConsentApproval(html, [
      jsonResponse(401, { code: 'session_required' }),
      jsonResponse(200, { challenge: 'AQ', rp_id: 'brain.invalid' }),
      jsonResponse(200, {}),
      jsonResponse(200, { challenge: 'Ag', rp_id: 'brain.invalid' }),
      jsonResponse(200, { redirect: 'https://assistant.invalid/callback' }),
    ]);
    assert.equal(run.calls[1], '/auth/login/options');
    assert.equal(run.calls[2], '/auth/login/verify');
    assert.equal(run.credentialCalls, 2);
    assert.deepEqual(run.requests[3], { action: 'options' });
    assert.ok(run.requests[4].assertion);
    assert.equal(run.location.href, 'https://assistant.invalid/callback');
  } finally { fixture.close(); }
});

test('pilot cancellation persists abandonment before redirecting and never asks for a passkey', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
  const fixture = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } });
  try {
    const { html } = await consentPage(fixture, { clientName: 'Assistant' });
    const run = await runConsentApproval(html, [jsonResponse(200, { cancelled: true })], { click: 'deny' });
    assert.equal(run.calls.length, 1);
    assert.deepEqual(run.requests[0], { action: 'cancel' });
    assert.equal(run.credentialCalls, 0);
    assert.equal(new URL(run.location.href).searchParams.get('error'), 'access_denied');
    assert.equal(new URL(run.location.href).searchParams.get('iss'), ORIGIN);
    const failed = await runConsentApproval(html, [jsonResponse(503, { code: 'connector_consent_unavailable' })], { click: 'deny' });
    assert.equal(failed.calls.length, 1, 'cancellation persistence was attempted');
    assert.equal(failed.location.href, '');
    assert.equal(failed.error.hidden, false);
  } finally { fixture.close(); }
});

test('closing the pilot passkey window reaches the prompt and sends no approval', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
  const fixture = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1' } });
  try {
    const { html } = await consentPage(fixture, { clientName: 'Assistant' });
    const run = await runConsentApproval(html, [jsonResponse(200, { challenge: 'AQ', rp_id: 'brain.invalid' })], { credentialResult: null });
    assert.equal(run.credentialCalls, 1);
    assert.equal(run.calls.length, 1);
    assert.deepEqual(run.requests[0], { action: 'options' });
    assert.equal(run.location.href, '');
    assert.match(run.error.textContent, /Nothing was connected/);
  } finally { fixture.close(); }
});

test("the consent page hands its script a parseable query, not HTML-escaped text", async () => {
  const fixture = await createProductFixture();
  try {
    const { registered, html } = await consentPage(fixture, { state: "st&ate=1" });
    const q = consentQuery(html);

    assert.match(html, /<button id="approve"[^>]*>\s*Approve with passkey\s*<\/button>/,
      "the approval control must use platform-neutral language");
    assert.match(html, /If you need to sign in, approving will open your device's normal passkey\s+window/i,
      "the owner must be told what may open before choosing approval");
    assert.match(html, /Answer that system prompt yourself/i);
    assert.match(html, /biometric data and device\s+PIN stay on your device/i);
    assert.doesNotMatch(html, /Approve with Face ID/i);
    assert.match(html, /Disconnect any time in Settings › Sign-in &amp; Claude\./,
      "revocation guidance must point to the owner page that contains the connection");
    assert.match(html, /The passkey window was closed\. Nothing was connected\. Choose Approve with passkey to try again\./);
    assert.match(html, /This device doesn't have a passkey for this Brain\./);
    assert.match(html, /That took longer than 5 minutes, so the sign-in expired\./);
    assert.match(html, /This browser is signed in with shared-document access, not as the owner\./);
    assert.match(html, /Your Brain couldn't finish this right now\. Nothing was connected\. Try again in a minute\./);
    assert.match(html, /if \(!assertion\)/,
      "a closed or empty credential window must stop before assertion fields are read");
    assert.match(html, /approve\.disabled = true/);
    assert.match(html, /approve\.disabled = false/);

    assert.ok(!/&(?:amp|lt|gt|quot|#39);/.test(q),
      `the script's query must not carry HTML entities: ${q}`);

    // Approve: the value the button posts must round-trip every parameter the
    // decision endpoint re-validates.
    const params = new URLSearchParams(q);
    assert.equal(params.get("client_id"), registered.client_id);
    assert.equal(params.get("redirect_uri"), REDIRECT,
      "redirect_uri must survive; &amp; separators made this null and 400'd every approval");
    assert.equal(params.get("state"), "st&ate=1", "opaque client state must round-trip byte-for-byte");
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.match(params.get("code_challenge") || "", /^[A-Za-z0-9_-]{43}$/);

    // Cancel: the deny handler builds its URL from these two reads.
    const denyTarget = params.get("redirect_uri");
    assert.ok(denyTarget, "Cancel navigated to the literal string 'null' when this was missing");
    const denyUrl = new URL(denyTarget + (denyTarget.includes("?") ? "&" : "?") +
      "error=access_denied&state=" + encodeURIComponent(params.get("state")));
    assert.equal(denyUrl.origin + denyUrl.pathname, REDIRECT);
    assert.equal(denyUrl.searchParams.get("error"), "access_denied");
    assert.equal(denyUrl.searchParams.get("state"), "st&ate=1");
  } finally {
    fixture.close();
  }
});

test("the consent page preserves security 403s and distinguishes owner-only access", async () => {
  const fixture = await createProductFixture();
  try {
    const { html } = await consentPage(fixture);
    const cloned = "this passkey looks cloned (its counter went backwards); sign in from another device and revoke it";
    const securityFailure = await runConsentApproval(html, [
      jsonResponse(401, { error: "unauthorized", code: "session_required" }),
      jsonResponse(200, { challenge: "AQ", rp_id: "brain.invalid" }),
      jsonResponse(403, { error: cloned }),
    ]);
    assert.deepEqual(securityFailure.calls, [
      `/oauth/authorize/decision?${consentQuery(html)}`,
      "/auth/login/options",
      "/auth/login/verify",
    ], "the security message assertion must be reached through passkey verification");
    assert.equal(securityFailure.error.hidden, false);
    assert.equal(securityFailure.error.textContent, cloned);

    const ownerOnly = await runConsentApproval(html, [
      jsonResponse(403, { error: "forbidden", code: "owner_required" }),
    ]);
    assert.equal(ownerOnly.calls.length, 1, "the owner-only refusal must reach the approval decision endpoint");
    assert.equal(ownerOnly.error.textContent,
      "This browser is signed in with shared-document access, not as the owner.");

    const invalidRequest = await runConsentApproval(html, [
      jsonResponse(400, { error: "unknown client or redirect_uri" }),
    ]);
    assert.equal(invalidRequest.calls.length, 1, "the invalid request must reach the approval decision endpoint");
    assert.match(invalidRequest.error.textContent, /start the connection again from Claude/i);
  } finally {
    fixture.close();
  }
});

test("Approve completes end to end using only what the page gave the browser", async () => {
  const fixture = await createProductFixture();
  try {
    // Two profiles at once collapse to the read-only default. The page has to
    // forward what it SHOWED, so the rebuilt query carries the normalized
    // profile and the issued token cannot outrank the consent screen.
    const { registered, verifier, html } = await consentPage(fixture, {
      state: "st&ate=1", scope: "technician break-glass",
    });
    assert.match(html, /<dt>Profile<\/dt><dd>Librarian with saving off/,
      "the consent screen must name the profile it will actually grant");
    const q = consentQuery(html);
    assert.equal(new URLSearchParams(q).get("scope"), "librarian");

    // Unauthenticated, exactly as the button's first attempt: a 401 is the
    // passkey prompt, not a corrupt request.
    const anonymous = await fixture.worker.fetch(
      new Request(`${ORIGIN}/oauth/authorize/decision?${q}`, { method: "POST", headers: { "X-Brain-App": "1" } }),
      fixture.env, ctx);
    assert.equal(anonymous.status, 401, "the only refusal before a passkey must be session_required");

    const headers = await fixture.ownerHeaders();
    const decision = await fixture.worker.fetch(
      new Request(`${ORIGIN}/oauth/authorize/decision?${q}`, { method: "POST", headers }),
      fixture.env, ctx);
    assert.equal(decision.status, 200, "the owner's approval must not 400 on its own query string");
    const { redirect } = await decision.json();
    const back = new URL(redirect);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get("iss"), ORIGIN);
    assert.equal(back.searchParams.get("state"), "st&ate=1");
    const code = back.searchParams.get("code");
    assert.ok(code, "approval must return an authorization code");

    // And the code the page produced actually exchanges, so this proves a
    // working connection rather than a well-formed dead end.
    const token = await (await fixture.post("/oauth/token", {
      grant_type: "authorization_code", code, client_id: registered.client_id,
      redirect_uri: REDIRECT, code_verifier: verifier,
    })).json();
    assert.equal(token.token_type, "Bearer");
    assert.match(String(token.access_token || ""), /^[A-Za-z0-9_-]{20,}$/);
    assert.equal(token.scope, "librarian", "the granted profile must be the one the owner was shown");
  } finally {
    fixture.close();
  }
});

test("a remote connector cannot request the local Owner assistant profile", async () => {
  const fixture = await createProductFixture();
  try {
    const { html } = await consentPage(fixture, { scope: "owner-assistant" });
    assert.match(html, /<dt>Profile<\/dt><dd>Librarian with saving off/,
      "a local machine profile must fail closed before the remote consent page renders");
    assert.doesNotMatch(html, /Owner assistant/i);
    assert.equal(new URLSearchParams(consentQuery(html)).get("scope"), "librarian");
  } finally {
    fixture.close();
  }
});

test("nothing reflected into the consent page can escape its markup or its script", async () => {
  const fixture = await createProductFixture();
  try {
    const hostileName = `</script><img src=x onerror=alert(1)>"'&`;
    const { html } = await consentPage(fixture, {
      clientName: hostileName,
      // Raw, unencoded metacharacters straight in the inbound URL — the shape a
      // malicious consent link would take.
      rawQuery: (clientId, challenge) =>
        `client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code` +
        `&code_challenge=${challenge}&code_challenge_method=S256` +
        // A backslash is the one metacharacter the URL parser leaves raw, so it
        // is the one that can still break out of a naively quoted JS literal.
        `&state=</script><img src=x onerror=alert(1)>\\"&evil=</script><script>alert(2)</script>\\`,
    });

    assert.equal(html.split("</script").length, 2,
      "the page must contain exactly one script terminator: its own");
    assert.ok(!html.includes("<img src=x"), "reflected markup must never reach the document");
    assert.ok(!html.includes("<script>alert("), "reflected script tags must never reach the document");
    assert.ok(html.includes("&lt;/script&gt;&lt;img src=x"),
      "a hostile client name must be shown as escaped text, not dropped or executed");

    // The hostile state still has to arrive intact at the two consumers.
    const params = new URLSearchParams(consentQuery(html));
    assert.equal(params.get("redirect_uri"), REDIRECT);
    assert.equal(params.get("state"), `</script><img src=x onerror=alert(1)>\\"`);
    assert.equal(params.get("evil"), null,
      "the script carries only parameters this handler validated, not the whole inbound URL");
  } finally {
    fixture.close();
  }
});

test("jsLiteral emits a JS string that is inert to the HTML tokenizer", async () => {
  // Imported here, not at the top: a regression that removes the helper
  // entirely must fail on the page assertions above rather than dying as a
  // module-resolution error before any of them run.
  const { jsLiteral } = await import("../src/lib/oauth.js");
  for (const value of [
    "</script>", "</SCRIPT >", "<!--", '"', "'", "\\", "a&b=c", "\u2028", "\u2029", "", null, undefined,
  ]) {
    const literal = jsLiteral(value);
    // eslint-disable-next-line no-new-func -- the literal is the unit under test
    assert.equal(new Function(`return ${literal};`)(), value ?? "",
      `jsLiteral must round-trip ${JSON.stringify(String(value))} byte-for-byte`);
    assert.ok(!/[<>&\u2028\u2029]/.test(literal),
      `jsLiteral must leave no raw < > & or line separator in the emitted source: ${literal}`);
  }
  assert.equal(jsLiteral("a&b"), '"a\\u0026b"',
    "an ampersand must survive as an ampersand at runtime, never as &amp;");
});

test('the consent page authorizes only its own script and style for that response', async () => {
  const f = await createProductFixture();
  try {
    const nonces = new Set();
    for (const pilot of ['0', '1']) {
      f.env.BRAIN_CONNECTOR_CONSENT_PILOT = pilot;
      const { headers, html } = await consentPage(f);
      const csp = headers.get('Content-Security-Policy');
      const nonce = csp.match(/script-src 'nonce-([\w-]{24})';/)?.[1];
      assert.ok(nonce);
      assert.ok(csp.includes("style-src 'nonce-" + nonce + "'"));
      assert.doesNotMatch(csp, /unsafe-inline/);
      assert.deepEqual(html.match(/<script\b[^>]*>/g), [`<script nonce="${nonce}">`]);
      assert.ok(html.includes(`<style nonce="${nonce}">`));
      assert.equal(headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=(), payment=()');
      assert.equal(headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
      nonces.add(nonce);
    }
    assert.equal(nonces.size, 2);
  } finally { f.close(); }
});

test('Worker responses include nosniff across public, redirect and failure routes', async () => {
  const f = await createProductFixture();
  try {
    for (const [path, status] of [['/health', 200], ['/', 302], ['/absent', 401], ['/oauth/authorize', 400]]) {
      const response = await f.worker.fetch(new Request(ORIGIN + path, { headers: { Accept: 'text/html' } }), f.env, ctx);
      assert.equal(response.status, status);
      if (status === 302) assert.equal(response.headers.get('Location'), '/app');
      assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    }
  } finally { f.close(); }
});

test('approval never reuses a restored save choice', async t => {
  t.mock.method(Date,'now',() => Date.parse('2026-11-29T12:00:00Z'));
  const fixture = await createProductFixture({env:{BRAIN_CONNECTOR_CONSENT_PILOT:'1'}});
  t.after(() => fixture.close());
  const {html} = await consentPage(fixture,{scope:'librarian'});
  assert.match(html,/id="save-notes"/);
  const {runInNewContext} = await import('node:vm');
  for (const optIn of [false,true]) {
    const nodes = {approve:{},deny:{},err:{},'save-notes':{checked:true}};
    const requests = [];
    runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1],{
      document:{getElementById:id => nodes[id]},
      fetch:async (_,request) => {
        requests.push(JSON.parse(request.body));
        return Response.json({error:'consent_expired'},{status:410});
      },
    });
    assert.equal(typeof nodes.approve.onclick,'function');
    if (optIn) nodes['save-notes'].checked = true;
    await nodes.approve.onclick();
    assert.equal(requests.length,1);
    assert.equal(requests[0].action,'options');
    for (const key of ['save_notes','automatic_chat_summaries']) {
      assert.equal(requests[0][key],optIn ? true : undefined);
    }
  }
});
