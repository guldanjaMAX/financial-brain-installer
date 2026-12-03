'use strict';
// Actual reducer and page adapter, with inert DOM/WebView boundaries. No browser.
const { test, after } = require('node:test');
const contacts = [];
const forbidden = kind => () => { contacts.push(kind); throw Error('OFFLINE_GUARD_' + kind); };
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
  require('node:child_process')[key] = forbidden('child');
require('node:net').Socket.prototype.connect = forbidden('socket');
for (const module of ['node:http', 'node:https']) {
  require(module).request = forbidden('http'); require(module).get = forbidden('http');
}
global.fetch = forbidden('fetch');
require('node:module').syncBuiltinESMExports();
const assert = require('node:assert/strict');
after(() => assert.deepEqual(contacts, [], 'no browser, process, credential helper or endpoint was reached'));
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const run = '1'.repeat(32), operation = '2'.repeat(32), answerReceipt = '3'.repeat(32);
const boot = { type: 'boot', run, build: 'offline-finish-polish', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['answer.check'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'indexed', checks: 'done', fileCount: 2, connection: 'verified', google: 'pending', answerReceipt };
function ready(deferred = true) {
  const state = forms.reduce({ ...forms.reduce(forms.initial(), boot), verifiedAnswer: answerReceipt,
    passkeyDeferred: deferred }, finish);
  assert.equal(forms.viewKey(state), 'finish', 'accepted Ready decision reached');
  assert.equal(state.proof.answerReceipt, answerReceipt, 'owner-checked answer retained');
  return state;
}
const result = (outcome = 'done', op = operation) => ({ type: 'brain-open-result', operation: op, outcome });
function open(state) {
  const next = forms.reduce(state, forms.actionMessage(state, 'provider', new Map([['operation', operation]])));
  assert.equal(next.outbox?.type, 'provider-open', 'real Open decision reached');
  assert.equal(forms.viewKey(next), 'finish');
  return next;
}
for (const deferred of [false, true]) test(`repeated browser opens retain Ready and never start a passkey helper, deferred=${deferred}`, () => {
  let state = ready(deferred);
  for (let count = 0; count < 3; count++) {
    state = open(state);
    state = forms.reduce(state, result());
    assert.equal(forms.viewKey(state), 'finish');
    assert.equal(state.fault, null);
    assert.equal(state.openRequested, null);
    assert.equal(state.reconnect, null);
    assert.equal(state.finishedConnection, null);
    assert.equal(state.passkeyDeferred, deferred, 'opening never invents enrollment');
    assert.equal(state.verifiedAnswer, answerReceipt);
    assert.doesNotMatch(forms.render(state, flow.solo), /Setup paused|Create your passkey/);
  }
});
test('a browser launch failure stays on Ready with an actionable retry', () => {
  const state = forms.reduce(open(ready()), result('failed'));
  assert.equal(forms.viewKey(state), 'finish');
  assert.equal(state.fault, null);
  assert.match(forms.render(state, flow.solo), /default browser/);
  assert.equal(state.openRequested, null);
  open(state);
});
test('stale, unsolicited and malformed browser results cannot release a current opening', () => {
  const idle = ready();
  assert.equal(forms.reduce(idle, result()), idle);
  const state = forms.reduce(open(idle), { type: 'clock', now: 1000 });
  for (const message of [result('done', '9'.repeat(32)), result('unverified'), { ...result(), extra: true }])
    assert.equal(forms.reduce(state, message), state, 'active operation decision reached');
});
test('verified Ready completes all three header steps even without earlier progress events', () => {
  for (const completed of [[], ['tools', 'kit'], flow.steps.map(step => step.id)]) {
    const state = ready();
    const status = app.journey(flow, { completed }, forms.viewKey(state), state);
    assert.deepEqual(status.checked, [true, true, true]);
    assert.equal(status.done, 3);
  }
});
test('a pending answer, a different receipt or a fault cannot complete the header', () => {
  const state = ready();
  for (const changed of [{ ...state, verifiedAnswer: null }, { ...state, verifiedAnswer: '9'.repeat(32) },
    { ...state, fault: 'lost' }, { ...state, proof: { ...state.proof, kind: 'answer' } }])
    assert.ok(app.journey(flow, { completed: [] }, 'finish', changed).done < 3, 'receipt decision reached');
});
function page() {
  const nodes = new Map(), sent = []; let receive, submit;
  const button = { disabled: false, dataset: { action: 'provider' } };
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false,
      focus() {}, addEventListener() {}, querySelector(selector) {
        return selector === '[data-action="provider"]' ? button : null;
      }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'submit') submit = fn; } }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(message) { sent.push(message); } },
    FormData: class { get(key) { return key === 'operation' ? operation : null; } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  const send = data => receive({ data });
  send({ ...boot, flow });
  // Reach owner approval through the real prompt / preview / consumed path.
  const lease = '5'.repeat(32), request = '6'.repeat(32), binding = '7'.repeat(64), sourceReceipt = '8'.repeat(32);
  send({ v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: boot.catalog, nextSeq: 1 });
  send({ v: 2, type: 'prompt', run, lease, seq: 1, request, binding, key: 'answer.check', revision: 1,
    context: { answerReceipt, sourceReceipt } });
  const preview = { type: 'answer-preview', run, binding, answerReceipt, sourceReceipt,
    question: 'What does the first-install smoke proof establish?', figurePeriod: 'Fixture amount and dates',
    coverage: 'Fixture records', gaps: 'Missing records listed here', estimates: 'No estimates', sourceCheck: 'Compare the test note' };
  send(preview);
  const form = { dataset: { form: 'prompt' }, closest() { return this; }, querySelector() { return button; }, querySelectorAll() { return []; } };
  const click = action => { button.dataset.action = action; submit({ preventDefault() {}, target: form, submitter: button }); };
  return { get, send, sent, click, button, preview, approve() {
    click('matched'); assert.equal(sent.at(-1).action, 'matched', 'owner approval decision reached');
    send({ v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' }); send(finish);
    assert.match(get('screen').innerHTML, /You&#39;re ready\. Your Brain is set up and tested\./);
  } };
}
test('the real page shows three done and enables every Open after shell acknowledgement', () => {
  const p = page(); p.approve();
  assert.equal(p.get('journey-count').textContent, '3 of 3 steps done');
  assert.equal(p.get('journey-meter').value, 3);
  for (const outcome of ['done', 'failed', 'done']) {
    const count = p.sent.filter(message => message.type === 'provider-open').length;
    p.click('provider');
    assert.equal(p.sent.filter(message => message.type === 'provider-open').length, count + 1);
    assert.equal(p.button.disabled, true);
    p.send(result(outcome));
    assert.match(p.get('screen').innerHTML,/browser-wait-page/,'shell acknowledgement is not page confirmation');
    p.click('browser-return');
    assert.equal(p.button.disabled, false);
    assert.match(p.get('screen').innerHTML, /You&#39;re ready\. Your Brain is set up and tested\./);
    assert.doesNotMatch(p.get('screen').innerHTML, /Setup paused/);
  }
});
test('first answer uses plain labels while preserving every supplied answer value and button', () => {
  const p = page(), html = p.get('screen').innerHTML;
  assert.match(html, /Here is your Brain’s first answer/);
  assert.doesNotMatch(html, /first-install smoke proof|all five match/);
  for (const label of ['Answer and dates', 'What it read', 'What is missing', 'Any estimates', 'Where to check']) assert.ok(html.includes(label));
  for (const key of ['figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck']) assert.ok(html.includes(p.preview[key]));
  for (const action of ['matched', 'needs-help', 'pause']) assert.ok(html.includes(`data-action="${action}"`));
});
test('native Open dispatches the existing default-browser launcher directly, without a helper', () => {
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const dispatch = host.slice(host.indexOf('case "provider-open":'), host.indexOf('case "finish-reconnect":'));
  assert.match(dispatch, /finishOperation/);
  assert.match(dispatch, /OpenFinishedBrain\(\(string\)message\["operation"\]\)/);
  assert.doesNotMatch(dispatch, /ReopenConnection/);
  const method = host.slice(host.indexOf('private void OpenFinishedBrain('), host.indexOf('private async Task ReopenConnection('));
  assert.match(method, /CanReconnect\(operation, "passkey"\)/);
  assert.match(method, /visiblePrompt == null && visibleOperation == null/);
  assert.match(method, /OpenFinishedAddress\(\)/);
  assert.match(method, /brain-open-result/);
  assert.doesNotMatch(method, /StartEngine|RequestFinishCheckStop|passkey-start|Recover\(/);
  assert.match(host, /QueueFinishedBrowser\("brain", finishOperation, finishAddress, "brain-open-result"\)/);
  assert.match(host,/new BrowserDispatch\(uri =>/);
  assert.match(host,/ProcessStartInfo\(uri.AbsoluteUri\) \{UseShellExecute=true\}/);
});
test('font floor and all UI element IDs remain intact', () => {
  const floor = require(path.join(root, 'tests/check-font-sizes.cjs')).check(root);
  assert.ok(floor.declarations.length >= 15, 'authored font declarations reached');
  assert.deepEqual(floor.findings, []);
});

// 18n integration: FINISHPOLISH must compose with 18m's LATERCONNECT/GOOGLESRC.
for (const outcome of ['done', 'failed']) test(`pending Finish opens and still reconnects only the selected provider, browser=${outcome}`, () => {
  const pending = { ...finish, files: 'loading', checks: 'waiting', fileCount: null,
    connection: 'loading', claudeAction: 'sign-in', answerReceipt: null };
  const initial = forms.reduce(forms.reduce(forms.initial(), boot), pending);
  assert.equal(forms.viewKey(initial), 'finish', 'pending Finish decision reached');
  let opened = forms.reduce(open(initial), result(outcome));
  assert.match(forms.render(opened,flow.solo),/browser-wait-page/);
  opened=forms.reduce(opened,{type:'browser-return'});
  assert.equal(forms.viewKey(opened), 'finish');
  assert.deepEqual(opened.proof, initial.proof);
  assert.equal(opened.verifiedAnswer, null, 'opening cannot invent a checked answer');
  assert.ok(app.journey(flow, { completed: [] }, 'finish', opened).done < 3);
  const html = forms.render(opened, flow.solo);
  for (const provider of ['claude', 'google']) {
    assert.ok(html.includes(`data-action="finish-connect-${provider}"`));
    const clicked = forms.reduce(opened, forms.actionMessage(opened, `finish-connect-${provider}`));
    assert.equal(clicked.outbox.provider, provider, 'selected provider dispatch reached');
    const started = forms.reduce(clicked, { type: 'finish-reconnect-started', operation, provider });
    assert.equal(forms.viewKey(started), provider === 'google' ? 'google-open' : 'connect-claude');
    assert.deepEqual(started.finishedConnection.proof, opened.proof);
    assert.equal(forms.reduce(started, result()), started, 'late browser acknowledgement cannot interrupt connection work');
    const restored = forms.reduce(started, { type: 'finish-reconnect-unavailable', operation, provider });
    assert.equal(forms.viewKey(restored), 'finish');
    assert.deepEqual(restored.proof, opened.proof);
    assert.equal(restored.verifiedAnswer, null);
    assert.ok(forms.actionMessage(restored, `finish-connect-${provider}`), 'failed connection remains retryable');
    open(restored);
  }
});

test('a checked Ready keeps its three ticks and answer receipt after deferred Google reconnect fails', () => {
  const initial = forms.reduce(open(ready()), result());
  const clicked = forms.reduce(initial, forms.actionMessage(initial, 'finish-connect-google'));
  assert.equal(clicked.outbox.provider, 'google', 'real Ready reconnect decision reached');
  const started = forms.reduce(clicked, { type: 'finish-reconnect-started', operation, provider: 'google' });
  assert.equal(forms.viewKey(started), 'google-open');
  assert.equal(app.journey(flow, { completed: [] }, 'google-open', started).checked[2], false);
  const restored = forms.reduce(started, { type: 'finish-reconnect-unavailable', operation, provider: 'google' });
  assert.equal(forms.viewKey(restored), 'finish');
  assert.equal(restored.verifiedAnswer, answerReceipt);
  assert.deepEqual(app.journey(flow, { completed: [] }, 'finish', restored).checked, [true, true, true]);
  open(restored);
});

test('Google loading copy remains conditional through repeated browser opens and Finish refreshes', () => {
  const initial = forms.reduce(forms.initial(), boot);
  const pending = { ...finish, files: 'loading', checks: 'waiting', fileCount: null,
    connection: 'loading', answerReceipt: null };
  let state = forms.reduce(initial, pending);
  for (const google of ['pending', 'verified', 'verified']) {
    state = forms.reduce(state, { ...pending, google });
    assert.equal(forms.viewKey(state), 'finish', 'refreshed Finish accepted');
    state = forms.reduce(open(state), result());
    state = forms.reduce(state,{type:'browser-return'});
    const html = forms.render(state, flow.solo);
    const line = 'Your selected Google email, calendar and files are loading in the background.';
    assert.equal(html.split(line).length - 1, google === 'verified' ? 1 : 0);
    assert.equal(html.includes('data-action="finish-connect-google"'), google === 'pending');
    assert.equal(state.proof.google, google);
    assert.equal(state.verifiedAnswer, null);
  }
});

test('non-smoke first questions and all five answer fields stay verbatim and escaped', () => {
  const p = page();
  const question = 'What is the <sample> amount for this period?';
  const fields = ['figurePeriod', 'coverage', 'gaps', 'estimates', 'sourceCheck'];
  p.send({ ...p.preview, question, ...Object.fromEntries(fields.map((key, i) => [key, `Value ${i}: <sample> & records`])) });
  const html = p.get('screen').innerHTML;
  assert.ok(html.includes('What is the &lt;sample&gt; amount for this period?'), 'real answer preview accepted');
  for (let i = 0; i < fields.length; i++) assert.ok(html.includes(`Value ${i}: &lt;sample&gt; &amp; records`));
  assert.doesNotMatch(html, /<sample>|confidence|\bHigh\b|\bLow\b|\d+%/i);
  for (const action of ['matched', 'needs-help', 'pause']) assert.ok(html.includes(`data-action="${action}"`));
});
