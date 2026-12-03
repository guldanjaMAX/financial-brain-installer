'use strict';
// Real renderer and page adapter, with a DOM/WebView fake. No browser or host credentials.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const forms = require('../ui/setup-forms.js'), app = require('../ui/app.js'), flow = require('../ui/flow.json');
const fake = 'sk-ant-TESTONLY-' + 'x'.repeat(40);
const run = '1'.repeat(32), lease = '2'.repeat(32), digest = '3'.repeat(64), request = '4'.repeat(32);
const prompt = { v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'model.choice', revision: 1,
  binding: digest, context: { costRevision: digest } };
function page() {
  const nodes = new Map(), listeners = {}, sent = [], snapshots = [], states = [];
  let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  const doc = { getElementById: get, querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); } };
  const webview = { postMessage(value) {
    assert.equal(get('anthropicKeyText').value, '', 'field is empty before the host boundary');
    sent.push(JSON.parse(JSON.stringify(value)));
    snapshots.push([...nodes.values()].map(n => [n.innerHTML, n.textContent]).flat().join(''));
  }, addEventListener(type, fn) { receive = fn; } };
  const adapter = { ...forms, reduce(state, message) {
    assert.ok(!JSON.stringify(message).includes(fake), 'the reducer never receives the key');
    const next = forms.reduce(state, message); states.push(JSON.stringify(next)); return next;
  } };
  app.bindPage({ document: doc, webview, forms: adapter, crypto: {}, clock: () => 0,
    interval() {}, FormData: Map });
  receive({ data: { type: 'boot', flow, run, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['model.choice'], disclosures: [{ digest, text: 'Reviewed costs' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed cost'] } } });
  receive({ data: { v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 } });
  receive({ data: prompt });
  function submit(value, action = 'submit') {
    get('anthropicKeyText').value = value;
    const form = new Map([['anthropicKeyText', value]]);
    form.closest = () => form;
    const button = { disabled: false, dataset: { action } };
    for (const listener of listeners.submit) listener({ target: form, submitter: button, preventDefault() {} });
  }
  return { get, sent, snapshots, states, submit, receive, listeners };
}

test('masked key screen puts opening before paste and keeps clipboard and deferral', () => {
  const p = page(), html = p.get('screen').innerHTML;
  assert.match(html, /type="password"[^>]*autocomplete="off"[^>]*spellcheck="false"/);
  assert.match(html, /Paste your key here/);
  assert.match(html, /Setup stores your key safely in your own Cloudflare account/);
  assert.match(html, /It is never saved on this computer or sent to Financial Brain/);
  assert.match(html, /class="guide-card key-card/);
  assert.match(html, /data-action="model-open"[^>]*>Open Anthropic to get your key</);
  assert.match(html, /Use the key I copied/);
  assert.equal((html.match(/class="primary"/g) ?? []).length, 1, 'one paste action');
  assert.match(html,/id="anthropic-use-button"[^>]*disabled/,'paste action starts disabled');
  assert.ok(html.indexOf('Open Anthropic')<html.indexOf('Paste your key here'),'two steps in order');
  assert.match(html, /data-action="skip"[^>]*>Use the Private built-in model</);
  // QA 12-02 (items 8/10): no collapsed disclosures and no developer words on this screen.
  assert.doesNotMatch(html, /<details|<summary/);
  for (const label of ['Open Billing', 'Open API keys', 'API credits', 'ANTHROPIC_API_KEY', 'Variables and Secrets', 'Save my key',
    'Prefer to add it in Cloudflare yourself?', 'How is this billed?']) assert.ok(!html.includes(label), label);
  assert.deepEqual(flow.solo['model.choice'].previewPictures, ['anthropic-billing', 'anthropic-api-keys']);
});

test('one successful submission sends the key once, clears the UI and leaves all state/status sinks clean', () => {
  const p = page(); assert.equal(p.sent[0].type, 'ui-ready', 'real page handshake reached');
  p.submit(fake);
  const replies = p.sent.filter(x => x.type === 'reply');
  assert.equal(replies.length, 1); assert.equal(replies[0].value, fake);
  p.submit(fake);
  assert.equal(p.sent.filter(x => x.type === 'reply').length, 1, 'double click cannot send twice');
  assert.equal(p.get('anthropicKeyText').value, '');
  assert.ok(![...p.states, ...p.snapshots].join('').includes(fake));
});

test('local validation is reached, clears invalid input and sends no key or decision', () => {
  for (const value of ['', 'sk-ant-', fake + '\n', fake + ' ', 'wrong-prefix', 'sk-ant-oat-' + 'x'.repeat(30), 'x'.repeat(2049)]) {
    const p = page(); p.submit(value);
    assert.equal(p.sent.filter(x => ['reply','anthropic-copy'].includes(x.type)).length, 0, 'validation reached but no decision was sent');
    assert.match(p.get('form-error').textContent + p.get('screen').innerHTML, /Paste the complete API key/);
    assert.equal(p.get('anthropicKeyText').value, '');
    assert.ok(!p.states.join('').includes(fake));
  }
});

test('skip and dashboard fallback clear any pasted value and never transport it', () => {
  for (const action of ['skip', 'dashboard']) {
    const p = page(); p.submit(fake, action);
    assert.equal(p.get('anthropicKeyText').value, '');
    assert.equal(p.sent.filter(x => x.type === 'reply').length, 1);
    assert.ok(!JSON.stringify(p.sent).includes(fake));
    assert.ok(!p.states.join('').includes(fake));
  }
});

test('native path restricts clipboard to scoped focus/click, uses stdin and clears holders', () => {
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const native = fs.readFileSync(path.join(root, 'source/setup-exe/SetupAnthropicKey.cs'), 'utf8');
  const bridge = fs.readFileSync(path.join(root, 'source/setup-exe/visual-bridge.ps1'), 'utf8');
  assert.match(host, /Activated \+=/);
  assert.match(host, /anthropicClipboard\.Focus/);
  assert.match(native, /StandardInput.Write\(secretText\)/);
  assert.match(native, /secretText = null/);
  assert.match(bridge, /Invoke-VisualModelKeyOperation/);
  assert.match(bridge, /\$reply.value=\$null/);
  assert.doesNotMatch(bridge, /(?:Write-Host|Write-SetupStatus|Save-SetupRecord)[^\n]*\$(?:SecretText|anthropicKeyText)/);
});

test('copied-key feedback is only a boolean; retry restores the button without storing a key', () => {
  const p = page();
  p.receive({data:{type:'anthropic-clipboard',request,found:true}});
  assert.equal(p.get('anthropic-copy-button').textContent, 'Use the key I copied');
  assert.equal(p.get('anthropic-copy-status').textContent, 'We found your key. It stays hidden.');
  p.submit('', 'copied');
  const sent = p.sent.find(x => x.type === 'anthropic-copy');
  assert.ok(sent); assert.equal(sent.value, 'detected');
  p.receive({data:{type:'anthropic-key-missing',request}});
  assert.match(p.get('anthropic-copy-status').textContent, /We didn’t find a copied key/);
  assert.ok(!p.states.join('').includes(fake));
});

test('supplied product/kit protocol mismatch is explicit (fixture never claims a working install)', () => {
  const product = path.resolve(root, '../../../repo/brain.mjs');
  if (!fs.existsSync(product)) return; // Standalone installer review has no product snapshot.
  const source = fs.readFileSync(product, 'utf8');
  // This is a premise receipt, not an assertion that missing exports are acceptable.
  assert.ok(!source.includes('export async function runNumberedKitOperation'));
});

test('Enter in the masked field saves that field instead of choosing clipboard entry', () => {
  const p = page(); p.get('anthropicKeyText').value = fake;
  let prevented = 0;
  for (const handler of p.listeners.keydown) handler({key:'Enter', target:{id:'anthropicKeyText'}, preventDefault(){prevented++;}});
  assert.equal(prevented,1);
  assert.equal(p.sent.filter(x => x.type === 'reply').length,1);
  assert.equal(p.sent.find(x => x.type === 'reply').value,fake);
  assert.equal(p.get('anthropicKeyText').value,'');
  assert.ok(!p.states.join('').includes(fake));
});

test('a stored-but-pending key gets one primary check-saved-key action and ignores clipboard feedback', () => {
  const p = page();
  p.receive({data:{v:2,type:'status',run,lease,operation:'model',state:'failed',reason:'awaiting-provider',workTick:1}});
  assert.match(p.get('screen').innerHTML,/data-action="dashboard">Check saved key/);
  assert.match(p.get('screen').innerHTML,/Your key is saved safely/);
  p.receive({data:{type:'anthropic-clipboard',request,found:true}});
  p.submit(fake,'dashboard');
  assert.equal(p.sent.filter(x => x.type === 'reply').length,1);
  assert.ok(!JSON.stringify(p.sent).includes(fake));
});
