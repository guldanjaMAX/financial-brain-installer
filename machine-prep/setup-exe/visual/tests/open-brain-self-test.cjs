'use strict';
// Offline production reducer/page receiver. Native execution has a separate PS5.1 probe.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
const run = '1'.repeat(32), operation = '2'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '3'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', google: 'pending', answerReceipt: null };
const event = type => ({ type, operation, provider: 'passkey' });
function finished(deferred = true) {
  const state = forms.reduce({ ...forms.reduce(forms.initial(), boot), passkeyDeferred: deferred }, finish);
  assert.equal(forms.viewKey(state), 'finish', 'reached accepted product Finish');
  return state;
}
function clicked(deferred = true) {
  const state = finished(deferred);
  const message = forms.actionMessage(state, 'provider', new Map([['operation', operation]]));
  const result = forms.reduce(state, message);
  assert.equal(result.outbox.type, 'provider-open', 'reached real Open my Brain decision');
  return result;
}
function started(deferred = true) {
  const state = forms.reduce(clicked(deferred), event('finish-reconnect-started'));
  assert.equal(forms.viewKey(state), 'resume-review', 'entered the checked finished helper');
  assert.equal(state.finishedConnection.provider, 'passkey');
  assert.equal(state.proof, null, 'old Finish cannot open anything during enrollment');
  return state;
}

test('Open remains correlated after a cold resume loses the deferred display flag', () => {
  for (const deferred of [true, false]) assert.equal(clicked(deferred).reconnect, 'passkey');
});
test('Finish explains direct opening in the default browser', () => {
  const html = forms.render(finished(), flow.solo);
  assert.match(html, /See your Brain in the browser/);
  assert.match(html, /default browser/);
  assert.doesNotMatch(html, /Set up your passkey to open/);
});
test('enrollment keeps the original finish and cannot retry Open during work', () => {
  const state = started();
  assert.deepEqual(state.finishedConnection.proof, { ...finish, kind: 'finish' });
  assert.equal(forms.reduce(state, { type: 'provider-open', operation }).outbox, null);
});
for (const fault of [false, true]) test('cancelled or failed enrollment restores Finish, fault=' + fault, () => {
  let state = started();
  if (fault) state = forms.reduce(state, { type: 'host-lost' });
  state = forms.reduce(state, event('finish-reconnect-unavailable'));
  assert.equal(forms.viewKey(state), 'finish');
  assert.equal(state.fault, null);
  assert.equal(state.passkeyDeferred, true);
  assert.deepEqual(state.proof, { ...finish, kind: 'finish' });
  assert.match(forms.render(state, flow.solo), /Setup could not open the passkey page for your Brain/);
  assert.equal(forms.reduce(state, { type: 'provider-open', operation }).outbox.type, 'provider-open');
});
test('verified completion restores Finish without inventing a first answer', () => {
  const state = forms.reduce(started(), event('finish-reconnect-complete'));
  assert.equal(forms.viewKey(state), 'finish');
  assert.equal(state.error, null);
  assert.equal(state.passkeyDeferred, false);
  assert.equal(state.proof.answerReceipt, null);
  assert.equal(state.verifiedAnswer, null);
  assert.equal(state.openRequested, null);
});
test('stale operations and a different helper cannot complete or restore passkey work', () => {
  const state = started();
  for (const type of ['finish-reconnect-complete', 'finish-reconnect-unavailable']) {
    assert.equal(forms.reduce(state, { ...event(type), operation: '9'.repeat(32) }), state);
    assert.equal(forms.reduce(state, { ...event(type), provider: 'claude' }), state);
  }
  const idle = finished();
  assert.equal(forms.reduce(idle, event('finish-reconnect-complete')), idle);
});
test('the production page receives completion and permits another checked Open', () => {
  const nodes = new Map(), sent = []; let receive, submit;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'submit') submit = fn; } }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    FormData: class { get(key) { return key === 'operation' ? operation : null; } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } }); receive({ data: finish });
  const button = { disabled: false, dataset: { action: 'provider' } };
  const form = { dataset: { form: 'provider' }, closest() { return this; },
    querySelector() { return button; }, querySelectorAll() { return []; } };
  const click = () => submit({ preventDefault() {}, target: form, submitter: button });
  click(); assert.equal(sent.at(-1).type, 'provider-open');
  receive({ data: event('finish-reconnect-started') });
  receive({ data: event('finish-reconnect-complete') });
  assert.match(get('screen').innerHTML, /See your Brain in the browser/);
  const count = sent.filter(m => m.type === 'provider-open').length;
  click(); assert.equal(sent.filter(m => m.type === 'provider-open').length, count + 1);
});
test('native Open uses the checked Finish address directly and reports a retryable result', () => {
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const open = host.slice(host.indexOf('case "provider-open":'), host.indexOf('case "finish-reconnect":'));
  assert.ok(open.includes('finishOperation'), 'reached native Finish operation correlation');
  assert.match(open, /OpenFinishedBrain/);
  assert.doesNotMatch(open, /ReopenConnection/);
  const method = host.slice(host.indexOf('private void OpenFinishedBrain('), host.indexOf('private async Task ReopenConnection('));
  assert.match(method, /CanReconnect/);
  assert.match(method, /OpenFinishedAddress/);
  assert.match(method, /brain-open-result/);
  assert.doesNotMatch(method, /StartEngine|Recover\(/);
});
test('the legacy enrollment helper still opens only after its verified exit', () => {
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const engine = host.slice(host.indexOf('private async Task StartEngine('), host.indexOf('private async Task<string> RunEngineAttempt'));
  assert.match(engine, /reconnect == "passkey" && failure == null && !recovering/);
  assert.ok(engine.indexOf('failure = await RunEngineAttempt') < engine.indexOf('OpenFinishedAddressAsync()'), 'checked child completes before legacy navigation');
  assert.match(engine, /finish-reconnect-complete/);
});
test('finished entry reuses receipt-bound enrollment and never reruns creation or answers for Open', () => {
  const kit = fs.readFileSync(path.join(root, 'tests/fixtures/engine/steps.ps1'), 'utf8');
  const from = kit.indexOf('    if ($OpenBrain) {');
  assert.ok(from > kit.indexOf('function Invoke-FinishedSetupFlow'), 'reached dedicated finished Open branch');
  const branch = kit.slice(from, kit.indexOf('    if ($ConnectClaude) {', from));
  assert.match(branch, /'stage-status' @\{stage='passkey'/);
  assert.match(branch, /'passkey-start'/);
  assert.match(branch, /Complete-SetupPasskey/);
  assert.match(branch, /return/);
  assert.doesNotMatch(branch, /Invoke-Numbered|creation-status|Invoke-VisualConnection|Start-RemainingFirstFiles|'journey'/);
  const entry = fs.readFileSync(path.join(root, 'source/setup-exe/setup.ps1'), 'utf8');
  assert.match(entry, /-OpenBrain:\(\$env:BRAIN_SETUP_RECONNECT -ceq 'passkey'\)/);
});
test('changed Finish copy retains the authored 16px floor and wrapping at phone widths', () => {
  const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
  assert.match(css, /p, li, dt, dd, label, button, a\s*\{\s*overflow-wrap:\s*anywhere;/);
  assert.match(css, /main, \.screen-content\s*\{\s*min-inline-size:\s*0/);
  assert.match(css, /@media \(max-width: 36rem\)/);
  assert.deepEqual(require(path.join(root, 'tests/check-font-sizes.cjs')).check(root).findings, []);
  assert.doesNotMatch(forms.render(finished(), flow.solo), /style=|<table|<pre|nowrap/);
});

// Execute the package's real enrollment page script in a VM. fetch
// and authenticator calls are local adapters; no browser or endpoint is used.
async function ceremony({ cancel = false, invalid = false } = {}) {
  const product = process.env.FINISH_PRODUCT_ROOT || path.resolve(root, '../../../product');
  const { installerPasskeyPage } = await import(require('node:url').pathToFileURL(
    path.join(product, 'worker/src/lib/installer-passkey-page.js')));
  const response = installerPasskeyPage();
  assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  const html = await response.text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script, 'reached the shipped ceremony script');
  const nodes = new Map(['address', 'status', 'continue', 'page-title'].map(key => [key, {
    disabled: true, hidden: false, textContent: '', dataset: {}, addEventListener(_, handler) { this.click = handler; }
  }]));
  const calls = []; let creates = 0, gets = 0, replaced = 0;
  const bytes = Uint8Array.from([1, 2, 3]).buffer;
  const scope = { Uint8Array, URLSearchParams, atob, btoa, setTimeout, clearTimeout, AbortController, AbortSignal,
    document: { getElementById: key => nodes.get(key) },
    window: { isSecureContext: true, PublicKeyCredential: function () {} },
    location: { hash: invalid ? '' : '#attempt=' + 'a'.repeat(24) + '&enroll=installer_' + 'b'.repeat(32),
      pathname: '/installer/passkey', hostname: 'brain.example.invalid' },
    history: { replaceState() { replaced++; } }, addEventListener() {},
    navigator: { credentials: {
      async create(options) {
        creates++; assert.equal(options.publicKey.authenticatorSelection.userVerification, 'required');
        if (cancel) throw Object.assign(Error('cancelled'), { name: 'NotAllowedError' });
        return { response: { clientDataJSON: bytes, attestationObject: bytes } };
      },
      async get(options) {
        gets++; assert.equal(options.publicKey.userVerification, 'required');
        return { id: 'AQID', response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } };
      }
    } },
    async fetch(route, init) {
      calls.push(route);
      assert.equal(init.headers['X-Brain-App'], '1');
      assert.equal(init.headers['X-Brain-Installer'], '1');
      assert.equal(init.credentials, 'same-origin');
      assert.equal(init.redirect, 'error');
      const data = route === '/api/app/signout' ? { signed_out: true } :
        route === '/auth/register/options' ? { challenge: 'AQID', rp: { id: 'brain.example.invalid' } } :
        route === '/auth/register/verify' ? { enrolled: true, credential_id: 'AQID' } :
        route === '/auth/login/options' ? { challenge: 'AQID', rp_id: 'brain.example.invalid' } :
        route === '/auth/login/verify' ? { signed_in: true } : null;
      assert.ok(data, 'only existing fixed ceremony routes');
      return { ok: true, json: async () => data };
    }
  };
  require('node:vm').runInNewContext(script, scope);
  return { nodes, calls, counts: () => ({ creates, gets, replaced }) };
}
test('the existing enrollment page requires create, sign-out, and a separate verified test sign-in', async () => {
  const page = await ceremony(); const button = page.nodes.get('continue');
  await button.click();
  assert.equal(button.textContent, 'Test sign-in');
  assert.equal(button.hidden, false);
  assert.deepEqual(page.counts(), { creates: 1, gets: 0, replaced: 1 });
  await button.click();
  assert.equal(button.hidden, true);
  assert.equal(page.nodes.get('status').dataset.success,'true');
  assert.deepEqual(page.counts(), { creates: 1, gets: 1, replaced: 1 });
  assert.deepEqual(page.calls, ['/api/app/signout', '/auth/register/options', '/auth/register/verify',
    '/api/app/signout', '/auth/login/options', '/auth/login/verify', '/api/app/signout']);
});
test('cancelling the actual device ceremony reaches approval and never claims success', async () => {
  const page = await ceremony({ cancel: true }); await page.nodes.get('continue').click();
  assert.equal(page.counts().creates, 1, 'device decision reached');
  assert.deepEqual(page.calls, ['/api/app/signout', '/auth/register/options']);
  assert.equal(page.nodes.get('continue').disabled, false);
  assert.match(page.nodes.get('status').textContent, /did not finish/);
  assert.notEqual(page.nodes.get('status').dataset.success,'true');
});
test('an enrollment page without its private invitation offers no bypass', async () => {
  const page = await ceremony({ invalid: true });
  assert.equal(page.counts().replaced, 1, 'fragment validation reached');
  assert.deepEqual(page.calls, []);
  assert.equal(page.nodes.get('continue').disabled, true);
  assert.match(page.nodes.get('status').textContent, /Return to Setup/);
});
