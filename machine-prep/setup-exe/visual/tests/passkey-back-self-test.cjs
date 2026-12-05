'use strict';
// Offline production reducer and page adapter. No browser, CLI, or endpoint.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
const run = '1'.repeat(32), operation = '2'.repeat(32), lease = '4'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '3'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome', 'passkey.start'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'indexed', fileCount: 2, checks: 'waiting', connection: 'loading', google: 'pending', answerReceipt: null };
const hello = { v: 2, type: 'hello-ack', run, build: boot.build, catalog: boot.catalog, lease, nextSeq: 7 };
const prompt = { v: 2, type: 'prompt', run, lease, seq: 7, request: '5'.repeat(32), key: 'passkey.start',
  revision: 1, binding: '6'.repeat(64), context: { hostname: finish.hostname, attempt: '7'.repeat(32) } };
const consumed = { v: 2, type: 'consumed', run, lease, seq: prompt.seq, request: prompt.request, outcome: 'paused' };
const event = type => ({ type, operation, provider: 'passkey' });
const back = 'finish-passkey-later';
function finished(deferred = true) {
  let state = forms.reduce(forms.initial(), boot);
  state = { ...state, passkeyDeferred: deferred, workDone: ['tools', 'create', 'sources'],
    sourceStates: [{ sourceId: 'folder', phase: 'checked', count: 2 }],
    selectedFolder: { selectionId: '8'.repeat(32), label: 'Selected folder' }, modelState: 'deferred' };
  state = forms.reduce(state, finish);
  assert.equal(forms.viewKey(state), 'finish', 'reached accepted Finish with loaded files');
  return state;
}
function start(state = finished()) {
  const open = forms.actionMessage(state, 'provider', new Map([['operation', operation]]));
  state = forms.reduce(state, open);
  assert.equal(state.outbox.type, 'provider-open', 'real Open decision reached');
  state = forms.reduce(state, event('finish-reconnect-started'));
  state = forms.reduce(forms.reduce(state, hello), prompt);
  assert.equal(state.pending?.key, 'passkey.start', 'actual passkey prompt accepted');
  assert.equal(forms.viewKey(state), 'passkey.start');
  return state;
}
function submit(state, action) {
  const message = forms.actionMessage(state, action, new Map());
  assert.ok(message, 'rendered action maps to a real prompt reply');
  state = forms.reduce(state, message);
  assert.equal(state.outbox?.action, 'pause', 'existing cancellation contract reached');
  assert.equal(state.outbox.request, prompt.request);
  assert.equal(state.outbox.binding, prompt.binding);
  return state;
}
function sameFinish(state, saved) {
  assert.equal(forms.viewKey(state), 'finish', 'returned to Finish, never help-only pause');
  for (const key of ['proof', 'operations', 'sourceStates', 'workDone', 'verifiedAnswer', 'selectedFolder', 'modelState', 'passkeyDeferred'])
    assert.deepEqual(state[key], saved[key], key + ' preserved');
  assert.equal(state.fault, null);
  assert.equal(state.error, null, 'owner deferral is not an opening error');
  assert.equal(state.pending, null);
  assert.equal(state.operation, null);
  assert.equal(state.outbox, null, 'return does not request any setup recheck');
}

test('Finish explains direct browser opening and immediate Claude use in one line', () => {
  const html = forms.render(finished(), flow.solo);
  assert.match(html, /The browser link opens your Brain in your default browser\. You can still ask Claude now\./);
});
test('only the finished Open passkey prompt offers the quiet Not now action', () => {
  const html = forms.render(start(), flow.solo);
  assert.match(html, /<button[^>]*class="quiet"[^>]*data-action="finish-passkey-later"[^>]*>Not now - back to the finish screen<\/button>/);
  const ordinary = forms.reduce(forms.reduce(forms.reduce(forms.initial(), boot), hello), prompt);
  assert.equal(ordinary.pending.key, 'passkey.start', 'ordinary installation prompt also reached');
  assert.doesNotMatch(forms.render(ordinary, flow.solo), /finish-passkey-later/);
  assert.equal(forms.actionMessage(ordinary, back, new Map()), null, 'no forged return during initial installation');
});
for (const action of [back, 'pause']) for (const deferred of [true, false]) {
  test(`${action} restores the exact Finish after a consumed cancellation, deferred=${deferred}`, () => {
    const saved = finished(deferred);
    let state = submit(start(saved), action);
    state = forms.reduce(state, consumed);
    sameFinish(state, saved);
    assert.equal(state.reconnect, 'passkey', 'another helper must wait for native drain');
    assert.equal(forms.reduce(state, { type: 'provider-open', operation }).outbox, null, 'Open decision reached while pausing');
    assert.equal(forms.reduce(state, forms.actionMessage(state, 'finish-connect-claude', new Map())).outbox, null,
      'connection decision reached without overlapping optional helpers');
    const html = forms.render(state, flow.solo);
    assert.match(html, /See your Brain in the browser/);
    assert.match(html, /Passkey setup is pausing safely/);
    assert.match(html, /First files loaded: 2/);
    assert.doesNotMatch(html, /Setup paused|Setup could not open/);
    state = forms.reduce(state, event('finish-reconnect-unavailable'));
    sameFinish(state, saved);
    assert.equal(state.reconnect, null, 'native drained acknowledgement enables retry');
    assert.equal(state.finishedConnection, null);
    assert.equal(forms.reduce(state, { type: 'provider-open', operation }).outbox.type, 'provider-open');
  });
}
test('a different run, lease, request, or unconsumed reply cannot return to Finish', () => {
  const state = submit(start(), 'pause');
  for (const patch of [{ run: '9'.repeat(32) }, { lease: '9'.repeat(32) }, { request: '9'.repeat(32) }, { seq: 8 }, { outcome: 'invalid' }])
    assert.notEqual(forms.viewKey(forms.reduce(state, { ...consumed, ...patch })), 'finish');
  assert.notEqual(forms.viewKey(forms.reduce(start(), consumed)), 'finish', 'consumed without a submitted decision cannot restore');
});
test('late helper traffic cannot replace the saved Finish or approve an abandoned passkey', () => {
  const saved = finished();
  let state = forms.reduce(submit(start(saved), 'pause'), consumed);
  sameFinish(state, saved);
  for (const message of [{ type: 'view', run, key: 'paused', workTick: 1000 }, { type: 'host-lost' },
    { ...hello, lease: '9'.repeat(32), nextSeq: 8 }, { ...prompt, seq: 8 },
    { ...finish, files: 'loading', fileCount: null }, event('finish-reconnect-complete'),
    { ...event('finish-reconnect-unavailable'), operation: '9'.repeat(32) },
    { ...event('finish-reconnect-unavailable'), provider: 'claude' }]) {
    state = forms.reduce(state, message);
    sameFinish(state, saved);
    assert.equal(state.reconnect, 'passkey', 'only matching native drain releases this helper');
  }
});
test('ordinary initial-install Pause retains its existing cancellation semantics', () => {
  let state = forms.reduce(forms.reduce(forms.reduce(forms.initial(), boot), hello), prompt);
  state = forms.reduce(submit(state, 'pause'), consumed);
  assert.equal(forms.viewKey(state), 'paused');
  assert.equal(state.proof, null);
});
test('an engine restart retires the old passkey prompt and announces the restart once', () => {
  const nodes = new Map(), sent = [];
  let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {}, addEventListener() {},
      querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(message) { sent.push(message); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  const send = data => receive({ data });
  send({ ...boot, flow }); send(hello); send(prompt);
  assert.match(get('screen').innerHTML, /data-form="prompt"/);
  send({ type: 'engine-resuming', run });
  assert.equal(get('engine-resume-status').textContent, 'Setup hit a snag and is picking up where it left off.');
  assert.equal(get('engine-resume-status').hidden, false);
  assert.doesNotMatch(get('screen').innerHTML, /data-form="prompt"/);
  const nextLease = 'a'.repeat(32);
  send({ ...hello, lease: nextLease, nextSeq: 8 });
  assert.equal(get('engine-resume-status').hidden, false);
  send({ ...prompt, lease: nextLease, seq: 8, request: 'b'.repeat(32) });
  assert.match(get('screen').innerHTML, /data-form="prompt"/);
  assert.equal(get('engine-resume-status').hidden, true);
  assert.ok(!sent.some(message => message.type === 'reply' || message.type === 'question-unverified'));
});
test('deferral retains an already checked answer receipt and all completed work', () => {
  const receipt = 'a'.repeat(32);
  let saved = { ...finished(), verifiedAnswer: receipt, workDone: ['tools', 'kit', 'create', 'sources', 'answer'] };
  saved = forms.reduce(saved, { ...finish, checks: 'done', connection: 'verified', google: 'verified', answerReceipt: receipt });
  assert.equal(saved.proof.answerReceipt, receipt, 'accepted checked-answer Finish reached');
  for (const action of [back, 'pause']) {
    let state = forms.reduce(submit(start(saved), action), consumed);
    sameFinish(state, saved);
    state = forms.reduce(state, event('finish-reconnect-unavailable'));
    sameFinish(state, saved);
  }
});
test('return and retry can repeat with a fresh lease and sequence without replaying finished steps', () => {
  const saved = finished();
  let state = forms.reduce(forms.reduce(submit(start(saved), 'pause'), consumed), event('finish-reconnect-unavailable'));
  sameFinish(state, saved);
  state = forms.reduce(state, { type: 'provider-open', operation });
  assert.equal(state.outbox.type, 'provider-open', 'second Open decision reached');
  state = forms.reduce(state, event('finish-reconnect-started'));
  const nextLease = 'b'.repeat(32), request = 'c'.repeat(32), seq = 8;
  state = forms.reduce(state, { ...hello, lease: nextLease, nextSeq: seq });
  state = forms.reduce(state, { ...prompt, lease: nextLease, request, seq });
  assert.equal(state.pending?.request, request, 'new helper prompt accepted after consumed cancellation');
  state = forms.reduce(state, forms.actionMessage(state, back, new Map()));
  assert.equal(state.outbox.request, request);
  assert.equal(state.outbox.action, 'pause');
  state = forms.reduce(state, { ...consumed, lease: nextLease, request, seq });
  sameFinish(state, saved);
});
test('the actual page submits both controls and repaints Finish before and after native drain', () => {
  for (const action of [back, 'pause']) {
    const nodes = new Map(), sent = []; let receive, onSubmit;
    const provider = { disabled: false };
    const get = id => {
      if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, focus() {}, addEventListener() {},
        querySelector(selector) { return selector === '[data-action="provider"]' ? provider : null; }, querySelectorAll() { return []; } });
      return nodes.get(id);
    };
    app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'submit') onSubmit = fn; } }, forms,
      webview: { addEventListener(_, fn) { receive = fn; }, postMessage(message) { sent.push(message); } },
      FormData: class { get(key) { return key === 'operation' ? operation : null; } },
      crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
    const send = data => receive({ data });
    send({ ...boot, flow }); send(finish);
    const click = selected => {
      const button = { disabled: false, dataset: { action: selected } };
      const form = { dataset: { form: selected === 'provider' ? 'provider' : 'prompt' }, closest() { return this; },
        querySelector() { return button; }, querySelectorAll() { return []; } };
      onSubmit({ preventDefault() {}, target: form, submitter: button });
    };
    click('provider'); assert.equal(sent.at(-1).type, 'provider-open');
    send(event('finish-reconnect-started')); send(hello); send(prompt);
    assert.match(get('screen').innerHTML, /Create your passkey/, 'page reached passkey screen');
    click(action);
    assert.equal(sent.at(-1).type, 'reply'); assert.equal(sent.at(-1).action, 'pause');
    send(consumed);
    assert.match(get('screen').innerHTML, /See your Brain in the browser/);
    assert.match(get('screen').innerHTML, /First files loaded: 2/);
    assert.equal(provider.disabled, true, 'native helper still draining');
    send(event('finish-reconnect-unavailable'));
    assert.equal(provider.disabled, false, 'drained helper can be retried');
    assert.doesNotMatch(get('screen').innerHTML, /Setup could not open/);
    const before = sent.filter(message => message.type === 'provider-open').length;
    click('provider');
    assert.equal(sent.filter(message => message.type === 'provider-open').length, before + 1);
    assert.equal(sent.filter(message => message.type === 'reply').length, 1, 'no completed-step approval replay');
  }
});
test('passkey and Finish markup retain the shared 16px floor and wrapping rules for 390px', () => {
  const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
  assert.deepEqual(require(path.join(root, 'tests/check-font-sizes.cjs')).check(root).findings, []);
  assert.match(css, /p, li, dt, dd, label, button, a\s*\{\s*overflow-wrap:\s*anywhere;/);
  assert.match(css, /main, \.screen-content\s*\{\s*min-inline-size:\s*0/);
  assert.match(css, /@media \(max-width: 36rem\)/);
  assert.match(css, /\.actions\s*\{\s*align-items:\s*stretch;\s*flex-direction:\s*column;/);
  for (const state of [start(), finished(), forms.reduce(submit(start(), 'pause'), consumed)])
    assert.doesNotMatch(forms.render(state, flow.solo), /style=|<table|<pre|nowrap/);
});
test('the page regression and isolated Windows wrapper are in the copy inventory and mandatory gate', () => {
  const rows = JSON.parse(fs.readFileSync(path.join(root, 'ci/copy-map.json'), 'utf8')).files;
  for (const name of ['passkey-back-self-test.cjs', 'passkey-back-self-test.ps1']) {
    const source = 'machine-prep/setup-exe/visual/tests/' + name;
    assert.equal(rows.filter(row => row.source === source && row.destination === source).length, 1);
  }
  const gate = fs.readFileSync(path.join(root, 'tests/engine-visual-self-test.ps1'), 'utf8');
  const call = gate.indexOf("'tests/passkey-back-self-test.ps1'");
  assert.ok(call > gate.indexOf("$env:BRAIN_NO_WRANGLER_LOGIN='1'"), 'private environment precedes mandatory wrapper');
  assert.ok(call < gate.indexOf("throw 'PASSKEY_BACK_SUITE_FAILED'"), 'failed companion cannot be skipped');
  const wrapper = fs.readFileSync(path.join(root, 'tests/passkey-back-self-test.ps1'), 'utf8');
  assert.ok(wrapper.indexOf('$env:USERPROFILE=$env:HOME') < wrapper.indexOf('& $node --test'));
  assert.match(wrapper, /--test --test-reporter=tap/);
  assert.match(wrapper, /if \(\$LASTEXITCODE -ne 0\) \{ throw 'PASSKEY_BACK_PAGE_SUITE_FAILED' \}/);
});
