'use strict';
// Offline probes of the production reducer and page bridge. No child processes or browser.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');
const { bindPage } = require('../ui/app.js');
const id = n => n.toString(16).padStart(32, '0');
const run = id(1), lease = id(2), scope = id(3), request = id(4), digest = 'a'.repeat(64);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: digest,
  catalogue: { promptKeys: ['setup.welcome', 'passkey.choice'], disclosures: [{ digest, text: 'Reviewed setup scope' }], doctorStates: [], reasons: [] },
  allowedOperations: ['claude', 'cloudflare', 'google'].map((provider, i) => ({ operation: id(20 + i),
    view: provider, provider, mode: 'browser' })), readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Fixture cost'] } };
function stateAt(stage) {
  let state = forms.reduce(forms.initial(), boot);
  assert.ok(state.boot, 'green control: real boot accepted');
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: digest, nextSeq: 1 });
  if (stage === 'passkey.choice' || stage === 'setup.welcome') state = forms.reduce(state, { v: 2, type: 'prompt', run, lease,
    seq: 1, request: id(8), key: stage, revision: 1, binding: digest, context: stage === 'setup.welcome' ? { scopeDigest: digest } : { hostname: 'brain.example.invalid' } });
  else state = forms.reduce(state, { type: 'view', run, key: stage, workTick: 1 });
  assert.equal(state.fault, null, 'green control: stage reached');
  return state;
}
function offer(stage, patch = {}) { return { type: 'prework-offer', run, scope, stage,
  hello: 'unknown', result: 'idle', request: null, ...patch }; }
function click(state, action) { return forms.actionMessage(state, 'prework-' + action, new Map(), request); }

test('PIN readiness has a real check action and a private Windows setup action', () => {
  let state = stateAt('passkey.choice');
  const before = state;
  state = forms.reduce(state, offer('passkey.choice'));
  assert.notEqual(state, before, 'offer decision reached');
  assert.match(forms.render(state, flow.solo), /Check Windows Hello/);
  assert.match(forms.render(state, flow.solo), /Set up Windows PIN/);
  const next = forms.reduce(state, click(state, 'hello-check'));
  assert.deepEqual(next.outbox, { type: 'prework-action', run, scope, request, action: 'hello-check' });
  assert.equal(next.pending, state.pending, 'helper does not answer the passkey question');
});
test('a returned PIN page is not readiness; actual failed, policy and green checks differ', () => {
  const state = forms.reduce(stateAt('passkey.choice'), offer('passkey.choice'));
  const checking = forms.reduce(state, click(state, 'hello-check'));
  for (const hello of ['needs-pin', 'unavailable', 'check-error', 'ready']) {
    const next = forms.reduce(checking, offer('passkey.choice', { hello, result: 'checked', request }));
    assert.equal(next.prework.hello, hello, 'check decision reached for every arm');
    assert.equal(next.preworkBusy, null);
    assert.equal(next.passkeyDeferred, false);
    assert.equal(next.proof, state.proof, 'no passkey proof from readiness');
    assert.equal(/Windows Hello is ready/.test(forms.render(next, flow.solo)), hello === 'ready');
  }
  const opening = forms.reduce(state, click(state, 'pin-settings'));
  const returned = forms.reduce(opening, offer('passkey.choice', { result: 'opened', request }));
  assert.equal(returned.prework.hello, 'unknown');
  assert.match(forms.render(returned, flow.solo), /Check again/);
});
test('Cloudflare account creation is guided at sign-in, with no paid or auth proof', () => {
  const state = forms.reduce(stateAt('cloudflare-open'), offer('cloudflare-open'));
  assert.match(forms.render(state, flow.solo), /Create a Cloudflare account/);
  const next = forms.reduce(state, click(state, 'cloudflare-create'));
  assert.equal(next.outbox.action, 'cloudflare-create');
  assert.equal(next.paid, null);
  assert.equal(next.account, null);
});
test('Claude plans are review only, and Google account creation returns to consent', () => {
  for (const [stage, action, label] of [['claude-open', 'claude-plans', /Review Claude plans/],
    ['google-open', 'google-create', /Create a Google account/]]) {
    const state = forms.reduce(stateAt(stage), offer(stage));
    assert.match(forms.render(state, flow.solo), label);
    const pending = forms.reduce(state, click(state, action));
    assert.equal(pending.outbox.action, action, 'real action mapping reached');
    const returned = forms.reduce(pending, offer(stage, { result: 'opened', request }));
    assert.equal(returned.proof, null);
    assert.equal(returned.view, stage);
    assert.match(forms.render(returned, flow.solo), /return to Setup/i);
  }
});
test('upgrade keeps exact account, plan confirmation and existing question intact', () => {
  const base = stateAt('cloudflare-open');
  // A real account-bound prompt is supplied by the native broker; helper cannot mint it.
  const pending = { key: 'cloudflare.paid', request: id(8), context: { accountId: id(9), label: 'Owner account', costRevision: digest } };
  const state = forms.reduce({ ...base, pending, account: { accountId: id(9) }, planViewed: id(9) }, offer('cloudflare.paid'));
  assert.match(forms.render(state, flow.solo), /Upgrade Workers plan/);
  const next = forms.reduce(state, click(state, 'workers-upgrade'));
  assert.equal(next.outbox.action, 'workers-upgrade');
  const returned = forms.reduce(next, offer('cloudflare.paid', { result: 'opened', request }));
  assert.equal(returned.pending, pending);
  assert.equal(returned.paid, null);
  assert.equal(returned.planViewed, id(9));
  assert.match(forms.render(returned, flow.solo), /cannot verify billing/i);
});
test('wrong stage, duplicate clicks, stale scope and unrequested replies never launch', () => {
  const state = forms.reduce(stateAt('claude-open'), offer('claude-open'));
  assert.equal(click(state, 'workers-upgrade'), null, 'wrong action decision reached');
  const checking = forms.reduce(state, click(state, 'claude-plans'));
  assert.ok(checking.preworkBusy, 'green control: allowed click reached native boundary');
  assert.equal(click(checking, 'claude-plans'), null, 'busy decision reached');
  for (const bad of [{ scope: id(99) }, { request: id(99) }, { run: id(99) }]) {
    const next = forms.reduce(checking, offer('claude-open', { result: 'opened', request, ...bad }));
    assert.equal(next.preworkBusy, request, 'reply correlation decision reached');
    assert.equal(next.outbox, null);
  }
  const moved = forms.reduce(state, { type: 'view', run, key: 'google-open', workTick: 2 });
  assert.equal(click(moved, 'claude-plans'), null);
  assert.doesNotMatch(forms.render(moved, flow.solo), /Review Claude plans/);
});
test('opening failures remain retryable, and helpers render no secret entry or URL', () => {
  const state = forms.reduce(stateAt('google-open'), offer('google-open'));
  const pending = forms.reduce(state, click(state, 'google-create'));
  const failed = forms.reduce(pending, offer('google-open', { request, result: 'open-failed' }));
  assert.match(forms.render(failed, flow.solo), /could not open/i);
  assert.ok(click(failed, 'google-create'));
  assert.doesNotMatch(forms.render(failed, flow.solo), /type="password"|https?:|ms-settings:/);
});
test('production WebView bridge accepts native offers and sends one correlated helper action', () => {
  const nodes = new Map(), sent = [];
  let receiver, handler;
  const node = key => { if (!nodes.has(key)) nodes.set(key, { innerHTML: '', textContent: '', hidden: true,
    focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } }); return nodes.get(key); };
  const document = { getElementById: node, addEventListener(type, callback) { if (type === 'click') handler = callback; } };
  bindPage({ document, forms, webview: { addEventListener(type, callback) { receiver = callback; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues(a) { a.fill(4); return a; } }, clock: () => 0, interval() {}, FormData: Map });
  receiver({ data: { ...boot, flow } });
  receiver({ data: { v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: digest, nextSeq: 1 } });
  receiver({ data: { type: 'view', run, key: 'google-open', workTick: 1 } });
  receiver({ data: offer('google-open') });
  assert.match(node('screen').innerHTML, /Create a Google account/);
  handler({ target: { closest() { return { type: 'button', dataset: { action: 'prework-google-create' } }; } } });
  assert.equal(sent.at(-1).type, 'prework-action');
  assert.equal(sent.at(-1).scope, scope);
  assert.equal(sent.filter(m => m.type === 'prework-action').length, 1);
});
test('native host and signed bundle build include the prework service', () => {
  const source = path.join(__dirname, '../source/setup-exe');
  const host = fs.readFileSync(path.join(source, 'VisualHost.cs'), 'utf8');
  const build = fs.readFileSync(path.join(source, 'build.ps1'), 'utf8');
  assert.match(host, /case "prework-action"/);
  assert.match(host, /prework\.Observe/);
  assert.match(host, /prework\.ActAsync/);
  assert.match(build, /'SetupPrework.cs'/);
});
test('native regression is a required CI stage and copied with its production service', () => {
  const root = path.join(__dirname, '..');
  const policy = fs.readFileSync(path.join(root, 'ci/result-policy.ps1'), 'utf8');
  const runner = fs.readFileSync(path.join(root, 'ci/run-windows-ci.ps1'), 'utf8');
  assert.ok(policy.includes("'zero-prework-native'"), 'CI must require the added native regression');
  assert.ok(runner.includes("Run-Stage 'zero-prework-native'"));
  const map = JSON.parse(fs.readFileSync(path.join(root, 'ci/copy-map.json'), 'utf8'));
  for (const suffix of ['source/setup-exe/SetupPrework.cs', 'tests/zero-prework-native-self-test.ps1', 'tests/zero-prework-self-test.cjs']) {
    assert.ok(map.files.some(row => row.source === 'machine-prep/setup-exe/visual/' + suffix && row.source === row.destination));
  }
});

test('welcome replaces account homework with an honest in-window preparation list', () => {
  const state = stateAt('setup.welcome');
  const html = forms.render(state, flow.solo);
  assert.equal(forms.viewKey(state), 'setup.welcome', 'green control: welcome decision reached');
  assert.match(html, /payment card/);
  assert.match(html, /verification phone/);
  assert.match(html, /Plan for 1–2 hours on a new PC/);
  assert.match(html, /Account sign-ins, company approvals and reading files and email add time/);
  assert.match(html, /create accounts.*during Setup/i);
  assert.match(html, /bank approval.*separate/i);
  assert.match(html, /administrator permission/i);
  assert.doesNotMatch(html, /one hour|all accounts.*verified/i);
  assert.equal(state.paid, null);
});
test('PIN enrollment is one click with the original Settings route available as fallback', () => {
  const state = forms.reduce(stateAt('passkey.choice'), offer('passkey.choice'));
  assert.ok(click(state, 'hello-check'), 'green control: existing readiness action reached');
  const message = click(state, 'pin-enroll');
  assert.equal(message?.action, 'pin-enroll');
  assert.match(forms.render(state, flow.solo), /Set up Windows PIN/);
  assert.match(forms.render(state, flow.solo), /Open sign-in options/);
  assert.ok(click(state, 'pin-settings'), 'original Settings action remains available');
  const returned = forms.reduce(forms.reduce(state, message), offer('passkey.choice', { result: 'opened', request }));
  assert.equal(returned.prework.hello, 'unknown');
  assert.equal(returned.pending, state.pending, 'enrollment navigation never approves the Brain passkey');
});
test('Cloudflare account helper covers email verification and two-step sign-in at the point of use', () => {
  const state = forms.reduce(stateAt('cloudflare-open'), offer('cloudflare-open'));
  assert.ok(click(state, 'cloudflare-create'), 'green control: signup action reached');
  const next = forms.reduce(state, click(state, 'cloudflare-security'));
  assert.equal(next.outbox?.action, 'cloudflare-security');
  const html = forms.render(state, flow.solo);
  assert.match(html, /Verify your email before setting up two-step sign-in/);
  assert.match(html, /Review Cloudflare security/);
  assert.equal(next.account, null);
  assert.equal(next.paid, null);
});
test('Claude existing subscribers can review their account without being sent to buy another plan', () => {
  const state = forms.reduce(stateAt('claude-open'), offer('claude-open'));
  assert.ok(click(state, 'claude-plans'), 'green control: original plan action reached');
  const message = click(state, 'claude-account');
  assert.equal(message?.action, 'claude-account');
  const html = forms.render(state, flow.solo);
  assert.match(html, /Review Claude account/);
  assert.match(html, /Settings.*Billing/);
  assert.match(html, /Console credits.*optional Brain answer model/i);
  assert.match(html, /cannot verify your subscription from a browser visit/);
  const returned = forms.reduce(forms.reduce(state, message), offer('claude-open', { result: 'opened', request }));
  assert.equal(returned.proof, null);
  assert.equal(returned.view, 'claude-open');
});
test('Google security review keeps the existing records account and consent decision intact', () => {
  const state = forms.reduce(stateAt('google-open'), offer('google-open'));
  assert.ok(click(state, 'google-create'), 'green control: original signup action reached');
  const next = forms.reduce(state, click(state, 'google-security'));
  assert.equal(next.outbox?.action, 'google-security');
  const html = forms.render(state, flow.solo);
  assert.match(html, /Review Google security/);
  assert.match(html, /two-step sign-in/);
  assert.match(html, /Workspace.*administrator/);
  assert.match(html, /new account will not contain your existing mail or files/);
  assert.equal(next.proof, null);
});
test('Workers plan review states the recurring minimum while preserving the real payment question', () => {
  const base = stateAt('cloudflare-open');
  const pending = { key: 'cloudflare.paid', request: id(8), context: { accountId: id(9), label: 'Owner account', costRevision: digest } };
  const state = forms.reduce({ ...base, pending, account: { accountId: id(9) }, planViewed: id(9) }, offer('cloudflare.paid'));
  assert.ok(click(state, 'workers-upgrade'), 'green control: account-bound plan action reached');
  assert.match(forms.render(state, flow.solo), /minimum.*\$5.*month.*usage/i);
  assert.match(forms.render(state, flow.solo), /Current plan/);
  const next = forms.reduce(state, click(state, 'cloudflare-security'));
  assert.equal(next.outbox?.action, 'cloudflare-security');
  const returned = forms.reduce(next, offer('cloudflare.paid', { result: 'opened', request }));
  assert.equal(returned.paid, null);
  assert.equal(returned.pending, pending);
});
test('every added action rejects wrong stages and stale replies after reaching the action decision', () => {
  for (const [stage, action] of [['passkey.choice', 'pin-enroll'], ['cloudflare-open', 'cloudflare-security'],
    ['claude-open', 'claude-account'], ['google-open', 'google-security']]) {
    const state = forms.reduce(stateAt(stage), offer(stage));
    const message = click(state, action);
    assert.equal(message?.action, action, 'green control: permitted action reaches the real reducer');
    const waiting = forms.reduce(state, message);
    assert.equal(waiting.preworkBusy, request);
    assert.equal(click(waiting, action), null, 'busy rejection is reached');
    const stale = forms.reduce(waiting, offer(stage, { request, result: 'opened', scope: id(99) }));
    assert.equal(stale.preworkBusy, request, 'stale scope cannot complete a check');
    const elsewhere = stateAt('setup.welcome');
    assert.equal(forms.viewKey(elsewhere), 'setup.welcome', 'negative control reaches another valid screen');
    assert.equal(click(elsewhere, action), null);
    assert.equal(elsewhere.paid, null);
  }
});

test('the production page bridge sends each new button once and keeps the original question open', () => {
  for (const [stage, action, label] of [['passkey.choice', 'pin-enroll', 'Set up Windows PIN'],
    ['cloudflare-open', 'cloudflare-security', 'Review Cloudflare security'],
    ['claude-open', 'claude-account', 'Review Claude account'], ['google-open', 'google-security', 'Review Google security']]) {
    const nodes = new Map(), sent = [];
    let receiver, handler;
    const node = key => { if (!nodes.has(key)) nodes.set(key, { innerHTML: '', textContent: '', hidden: true,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } }); return nodes.get(key); };
    const document = { getElementById: node, addEventListener(type, callback) { if (type === 'click') handler = callback; } };
    bindPage({ document, forms, webview: { addEventListener(type, callback) { receiver = callback; }, postMessage(m) { sent.push(m); } },
      crypto: { getRandomValues(a) { a.fill(4); return a; } }, clock: () => 0, interval() {}, FormData: Map });
    receiver({ data: { ...boot, flow } });
    receiver({ data: { v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: digest, nextSeq: 1 } });
    if (stage === 'passkey.choice') receiver({ data: { v: 2, type: 'prompt', run, lease,
      seq: 1, request: id(8), key: stage, revision: 1, binding: digest, context: { hostname: 'brain.example.invalid' } } });
    else receiver({ data: { type: 'view', run, key: stage, workTick: 1 } });
    receiver({ data: offer(stage) });
    assert.ok(node('screen').innerHTML.includes(label), 'green control: real page displays this action');
    const clickEvent = { target: { closest() { return { type: 'button', dataset: { action: 'prework-' + action } }; } } };
    handler(clickEvent);
    handler(clickEvent);
    const actions = sent.filter(m => m.type === 'prework-action');
    assert.equal(actions.length, 1, 'duplicate click reached the busy guard');
    assert.equal(actions[0].action, action);
    assert.equal(actions[0].scope, scope);
    receiver({ data: offer(stage, { result: 'opened', request: actions[0].request }) });
    assert.match(node('screen').innerHTML, /Opening the page did not complete this step/);
    assert.ok(node('screen').innerHTML.includes(label));
    assert.equal(sent.filter(m => m.type === 'submit').length, 0, 'original approval was never sent');
  }
});
