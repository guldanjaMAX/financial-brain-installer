'use strict';
// Executes the shipped reducer and renderer, without a browser or product CLI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json')));
const run = '1'.repeat(32), lease = '2'.repeat(32), request = '3'.repeat(32), digest = '4'.repeat(64);
const choices = { schema: 2, revision: 1, displayName: 'Sample Books', slug: 'sample-books',
  ocr: false, answerModel: 'built-in', folderSelection: { mode: 'selected', selectionId: '5'.repeat(32) } };
function start() {
  const state = forms.reduce(forms.initial(), { type: 'boot', run, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['setup.welcome', 'choices.review'], disclosures: [{ digest, text: 'Sample scope' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
  assert.equal(state.fault, null, 'reached actual boot decision');
  return state;
}
function welcome(state) {
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 });
  state = forms.reduce(state, { v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'setup.welcome',
    revision: 1, binding: digest, context: { scopeDigest: digest } });
  const action = forms.actionMessage(state, 'approve', new Map());
  assert.ok(action, 'reached welcome approval');
  state = forms.reduce(state, action);
  return forms.reduce(state, { v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
}
const selectedFolder = { selectionId: choices.folderSelection.selectionId, label: 'Sample files' };
test('existing retry wire retains an explicit saved no-folder choice', () => {
  const saved = { ...choices, folderSelection: { mode: 'skip' } };
  const state = welcome(forms.reduce(start(), { type: 'retry-draft', run, choices: saved }));
  assert.equal(state.view, 'choices', 'reached existing retry choices form');
  assert.match(forms.render(state, flow.solo), /name="folderMode" value="skip"[^>]* checked/);
});
test('retry restores the validated folder and latest model without another picker', () => {
  let state = forms.reduce(start(), { type: 'retry-draft', run, choices, selectedFolder });
  assert.equal(state.fault, null, 'actual retry draft accepted');
  state = welcome(state);
  assert.equal(state.view, 'choices');
  const html = forms.render(state, flow.solo);
  assert.match(html, /Sample files/);
  assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
  assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
  assert.doesNotMatch(html, /Choose your folder again|No folder selected/);
  const collect = forms.actionMessage(state, 'collect', new Map([
    ['displayName', choices.displayName], ['slug', choices.slug], ['ocr', 'false'],
    ['folderMode', 'selected'], ['answerModel', 'built-in']
  ]));
  assert.deepEqual(collect.choices.folderSelection, choices.folderSelection);
  const reviewed = forms.reduce(state, collect);
  assert.equal(reviewed.error, null);
  assert.equal(reviewed.outbox.type, 'collect', 'reached real collection without picking again');
  assert.equal(reviewed.approvedChoices, null, 'restoration still requires review');
});
test('explicit Add files later remains selected on retry', () => {
  const saved = { ...choices, folderSelection: { mode: 'skip' }, answerModel: 'paid-requested' };
  const state = welcome(forms.reduce(start(), { type: 'retry-draft', run, choices: saved, selectedFolder: null }));
  assert.equal(state.view, 'choices', 'reached restored choices');
  const html = forms.render(state, flow.solo);
  assert.match(html, /name="folderMode" value="skip"[^>]* checked/);
  assert.match(html, /name="answerModel" value="paid-requested"[^>]* checked/);
});
test('invalid saved folder requires a new selection and cannot silently become skip', () => {
  const state = welcome(forms.reduce(start(), { type: 'retry-draft', run, choices, selectedFolder: null }));
  assert.equal(state.view, 'choices', 'reached invalid-folder collection');
  assert.match(forms.render(state, flow.solo), /Choose your folder again/);
  const collect = forms.actionMessage(state, 'collect', new Map([
    ['displayName', choices.displayName], ['slug', choices.slug], ['ocr', 'false'],
    ['folderMode', 'selected'], ['answerModel', 'built-in']
  ]));
  assert.ok(collect, 'reached collection decision');
  const rejected = forms.reduce(state, collect);
  assert.equal(rejected.error, 'folder');
  assert.equal(rejected.outbox, null);
});
test('mismatched, stale and late restoration never approves choices', () => {
  let reached = 0;
  for (const message of [
    { type: 'retry-draft', run, choices, selectedFolder: { ...selectedFolder, selectionId: '9'.repeat(32) } },
    { type: 'retry-draft', run: '9'.repeat(32), choices, selectedFolder },
    { type: 'retry-draft', run, choices: { ...choices, revision: 2 }, selectedFolder }
  ]) {
    const state = forms.reduce(start(), message); reached++;
    assert.ok(state.fault);
    assert.equal(state.approvedChoices, null);
  }
  const state = forms.reduce(welcome(start()), { type: 'retry-draft', run, choices, selectedFolder }); reached++;
  assert.ok(state.fault);
  assert.equal(state.approvedChoices, null);
  assert.equal(reached, 4);
});
test('host restores durable choices and bound model receipt before sending the draft', () => {
  const source = fs.readFileSync(path.join(root, 'source/setup-exe/SetupOnboarding.cs'), 'utf8');
  const method = source.slice(source.indexOf('internal Dictionary<string, object> RetryDraft()'),
    source.indexOf('internal Dictionary<string, string> EngineEnvironment()'));
  assert.ok(method.includes('CREATE-STARTED.json'), 'reached the actual checkpoint reader');
  assert.match(method, /CLAUDE-ANSWERS-SETUP\.json/);
  assert.match(method, /state\["choicesDigest"\], ControlJson\.Binding/);
  assert.match(method, /"operation", "claude-answers", "identity", owner, "choices", state\["choicesDigest"\]/);
  assert.match(method, /"deferred"\) \? "built-in"/);
  assert.match(method, /restored\.Revalidate\(\), identity/);
  assert.match(method, /FileAttributes\.ReparsePoint/);
  assert.match(method, /stream\.Length <= 16384/);
  // An unreadable creation checkpoint now discloses the problem and preserves a valid early draft.
  assert.match(method, /catch \(InvalidDataException\) \{ RetryWarning = true; \}/);
  assert.match(method, /var early = ReadOnboardingDraft\(local\)/);
  assert.match(method, /if \(choices == null\) return null;/);
  assert.doesNotMatch(method, /Approved\s*=|File\.(Write|Move|Replace|Delete)|Process\.Start/);
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  const restore = host.indexOf('retryDraft = draftSource.RetryDraft()');
  assert.ok(restore > 0 && restore < host.indexOf('type = "retry-draft"'), 'real host restores before projecting');
  assert.match(host, /selected = draftSource\.RetryFolder/);
});
test('actual page receiver shows the restored folder and model after welcome', () => {
  const nodes = new Map(), sent = [];
  let receiver, click;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  const document = { getElementById: get, querySelectorAll() { return []; },
    addEventListener(type, action) { if (type === 'click') click = action; } };
  const window = { document, SetupForms: forms, performance: { now: () => 1000 }, location: { origin: 'https://setup.invalid' },
    setInterval() {}, FormData: Map, crypto: { randomUUID: () => request }, requestAnimationFrame(action) { action(); },
    chrome: { webview: { postMessage(message) { sent.push(message); }, addEventListener(type, action) { receiver = action; } } } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'ui/app.js'), 'utf8'), { window });
  const send = data => receiver({ data });
  send({ type: 'boot', run, flow, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['setup.welcome', 'choices.review'], disclosures: [{ digest, text: 'Sample scope' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
  assert.equal(sent[0].type, 'ui-ready', 'actual app receiver reached boot');
  send({ type: 'retry-draft', run, choices, selectedFolder });
  send({ v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 });
  send({ v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'setup.welcome', revision: 1,
    binding: digest, context: { scopeDigest: digest } });
  click({ target: { closest() { return { type: 'button', dataset: { action: 'approve' } }; } } });
  assert.equal(sent.at(-1).action, 'approve', 'actual page welcome decision reached');
  send({ v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
  const html = get('screen').innerHTML;
  assert.match(html, /Sample files/);
  assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
  assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
  assert.equal(sent.length, 2, 'no picker request or implicit review approval');
});
