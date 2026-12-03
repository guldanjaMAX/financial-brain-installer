'use strict';
// Real page receiver/reducer. Native browser and service boundaries remain inert.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json')));
const run = '1'.repeat(32), operation = '2'.repeat(32), lease = '4'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '3'.repeat(64),
  catalogue: { promptKeys: ['passkey.start'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', google: 'pending', answerReceipt: null };
const question = { v: 2, type: 'prompt', run, lease, seq: 1, request: '5'.repeat(32),
  key: 'passkey.start', revision: 1, binding: '6'.repeat(64),
  context: { hostname: finish.hostname, attempt: '7'.repeat(32) } };
const hello = { v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: boot.catalog, nextSeq: 1 };
const event = type => ({ type, operation, provider: 'passkey',
  ...(type === 'finish-reconnect-started' ? { openApproved: true } : {}) });
function page() {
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
  const send = data => receive({ data });
  send({ ...boot, flow }); send(finish);
  const button = { disabled: false, dataset: { action: 'provider' } };
  const form = { dataset: { form: 'provider' }, closest() { return this; },
    querySelector() { return button; }, querySelectorAll() { return []; } };
  return { send, sent, get, click() { submit({ preventDefault() {}, target: form, submitter: button }); } };
}
function start(p) {
  p.click(); assert.equal(p.sent.at(-1).type, 'provider-open', 'reached real Ready action');
  p.send(event('finish-reconnect-started')); p.send(hello);
}
test('one Ready click authorizes only the exact-host enrollment through the real page receiver', () => {
  const p = page(); start(p); p.send(question);
  const reply = p.sent.at(-1);
  assert.equal(reply.type, 'reply');
  assert.equal(reply.key, 'passkey.start');
  for (const key of ['run', 'lease', 'seq', 'request', 'binding', 'revision']) assert.equal(reply[key], question[key]);
  assert.equal(reply.action, 'open'); assert.equal(reply.value, null);
  assert.doesNotMatch(p.get('screen').innerHTML, /data-action="open"/, 'no second Setup approval button');
  const count = p.sent.filter(m => m.type === 'reply').length;
  p.send({ v: 2, type: 'consumed', run, lease, seq: 1, request: question.request, outcome: 'accepted' });
  p.send({ v: 2, type: 'lease-ready', run, lease, nextSeq: 2 });
  p.send({ ...question, seq: 2, request: '8'.repeat(32) });
  assert.equal(p.sent.filter(m => m.type === 'reply').length, count, 'same Ready click cannot authorize a second invitation');
});
for (const change of [{ context: { ...question.context, hostname: 'other.example.invalid' } },
  { run: '9'.repeat(32) }, { lease: '9'.repeat(32) }, { seq: 2 }]) {
  test('a reached finished helper cannot approve a mismatched invitation: ' + Object.keys(change)[0], () => {
    const p = page(); start(p); const count = p.sent.filter(m => m.type === 'reply').length;
    p.send({ ...question, ...change });
    assert.equal(p.sent.filter(m => m.type === 'reply').length, count);
    assert.match(p.get('screen').innerHTML, /Setup paused|could not verify/, 'invalid decision reached');
  });
}
test('native approval without a Ready click cannot auto-open an invitation', () => {
  const p = page(); p.send(event('finish-reconnect-started')); p.send(hello); p.send(question);
  assert.equal(p.sent.filter(m => m.type === 'reply').length, 0);
  assert.match(p.get('screen').innerHTML, /Create your passkey/, 'ordinary explicit approval remains visible');
});
for (const openApproved of [false, 'true', 1]) test('malformed native approval never reaches enrollment: ' + openApproved, () => {
  const p = page(); p.click();
  assert.equal(p.sent.at(-1).type, 'provider-open', 'Ready click reached');
  p.send({ ...event('finish-reconnect-started'), openApproved }); p.send(hello); p.send(question);
  assert.equal(p.sent.filter(m => m.type === 'reply').length, 0);
});
test('ordinary installation still asks for explicit passkey approval', () => {
  let state = forms.reduce(forms.initial(), boot);
  state = forms.reduce(state, hello); state = forms.reduce(state, question);
  assert.equal(state.pending.key, 'passkey.start', 'reached ordinary enrollment prompt');
  assert.equal(state.sent, false); assert.equal(state.outbox, null);
});
test('failed enrollment preserves Ready and a fresh click can authorize a fresh attempt', () => {
  const p = page(); start(p); p.send(question);
  assert.equal(p.sent.at(-1).action, 'open', 'first invitation reached');
  p.send(event('finish-reconnect-unavailable'));
  assert.match(p.get('screen').innerHTML, /See your Brain in the browser/);
  start(p); p.send(question);
  assert.equal(p.sent.filter(m => m.type === 'reply' && m.action === 'open').length, 2);
});
test('18p: native Ready opens the checked Brain directly; the passkey helper never runs from Open', () => {
  // 18o routed Open through the finished passkey helper and Open stopped working on a real PC (partner PC 12-02).
  // Do not invert without a real Windows click-through of Ready -> Open my Brain -> browser.
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const dispatch = host.slice(host.indexOf('case "provider-open":'), host.indexOf('case "finish-reconnect":'));
  assert.match(dispatch, /finishOperation/, 'reached native Ready correlation');
  assert.doesNotMatch(dispatch, /ReopenConnection|await OpenFinishedBrain/);
  const start = host.indexOf('private void OpenFinishedBrain(');
  assert.ok(start > 0, 'native direct route exists');
  const method = host.slice(start, host.indexOf('private async Task ReopenConnection(', start));
  assert.match(method, /OpenFinishedAddress\(\)/);
  assert.doesNotMatch(method, /ReopenConnection|StartEngine|RequestFinishCheckStop|passkey-start/);
  assert.match(host, /if \(finishedAction\) broker.BindFinishedBrain\(finishAddress\)/);
});
test('a fresh finished broker is bound to the already checked Brain host before registration', () => {
  const source = fs.readFileSync(path.join(root, 'source/setup-exe/SetupBroker.cs'), 'utf8');
  assert.match(source, /internal void BindFinishedBrain\(Uri address\)/);
  const start = source.indexOf('internal void BindFinishedBrain(');
  const bind = source.slice(start, source.indexOf('private TaskCompletionSource<VerifiedOperationResult> RegisterProductBrowser', start));
  assert.match(bind, /ProviderSurface.ValidHttps\(address\)/);
  assert.match(bind, /approvedHostname = address.IdnHost/);
  assert.match(bind, /active == null/);
  assert.match(source, /hostname == approvedHostname/);
});
test('the Ready intent is explicit and the native regression is staged in the mandatory gate', () => {
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  assert.match(host, /provider = reconnect, openApproved = true/);
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'ci/copy-map.json'))).files;
  for (const name of ['nopasskey1202-self-test.cjs', 'nopasskey1202-native-self-test.ps1', 'fixtures/nopasskey1202-native.cs']) {
    const source = 'machine-prep/setup-exe/visual/tests/' + name;
    assert.equal(inventory.filter(row => row.source === source && row.destination === source).length, 1);
  }
  const wrapper = fs.readFileSync(path.join(root, 'tests/finishpolish1202-self-test.ps1'), 'utf8');
  assert.match(wrapper, /tests\/nopasskey1202-self-test.cjs/);
  assert.match(wrapper, /tests\/nopasskey1202-native-self-test.ps1/);
});
