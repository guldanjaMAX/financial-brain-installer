'use strict';
// Real reducer/page contracts, no browser, engine, credentials or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const run = '1'.repeat(32), lease = '2'.repeat(32), request = '3'.repeat(32), digest = '4'.repeat(64);
const choices = { schema: 2, revision: 1, displayName: 'Sample Books', slug: 'sample-books',
  ocr: true, answerModel: 'built-in', folderSelection: { mode: 'selected', selectionId: '5'.repeat(32) } };
function open(message) {
  let state = forms.reduce(forms.initial(), { type: 'boot', run, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['setup.welcome', 'choices.review'], disclosures: [{ digest, text: 'Sample scope' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
  assert.equal(state.fault, null, 'reached boot');
  state = forms.reduce(state, message);
  assert.equal(state.fault, null, 'reached saved-choice receiver');
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 });
  state = forms.reduce(state, { v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'setup.welcome',
    revision: 1, binding: digest, context: { scopeDigest: digest } });
  const action = forms.actionMessage(state, 'approve', new Map());
  assert.ok(action, 'reached welcome decision');
  state = forms.reduce(state, action);
  state = forms.reduce(state, { v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
  assert.equal(state.view, 'choices', 'reached choices after new-process welcome');
  assert.equal(state.approvedChoices, null, 'restoration grants no approval');
  return state;
}
for (const phase of ['kill-during-prepare', 'restart-during-tools']) {
  test(`${phase}: relaunch projection selects every saved choice`, () => {
    const state = open({ type: 'retry-draft', run, choices,
      selectedFolder: { selectionId: choices.folderSelection.selectionId, label: 'Sample files' } });
    const html = forms.render(state, flow.solo);
    assert.match(html, /Your saved choices are selected below/);
    assert.match(html, /value="Sample Books"/);
    assert.match(html, /value="sample-books"/);
    assert.match(html, /name="ocr" value="true"[^>]* checked/);
    assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
    assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
    assert.match(html, /Sample files/);
  });
}
test('unavailable saved folder keeps all other choices and asks only for that folder', () => {
  const state = open({ type: 'retry-draft', run, choices, selectedFolder: null });
  const html = forms.render(state, flow.solo);
  assert.match(html, /Your saved choices are selected below/);
  assert.match(html, /Choose your folder again/);
  assert.match(html, /value="Sample Books"/);
  assert.match(html, /name="ocr" value="true"[^>]* checked/);
  assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
  const collect = forms.actionMessage(state, 'collect', new Map([
    ['displayName', choices.displayName], ['slug', choices.slug], ['ocr', 'true'],
    ['folderMode', 'selected'], ['answerModel', 'built-in']
  ]));
  assert.ok(collect, 'reached folder collection decision');
  const rejected = forms.reduce(state, collect);
  assert.equal(rejected.error, 'folder');
  assert.equal(rejected.outbox, null);
});
for (const [field, label] of [['displayName', 'Brain name'], ['slug', 'Short name'], ['ocr', 'Read scanned PDFs'],
  ['answerModel', 'Answer model'], ['folderSelection', 'Business files']]) {
  test(`invalid saved ${field} leaves the remaining selections intact`, () => {
    const saved = { ...choices, [field]: null };
    const state = open({ type: 'retry-draft', run, choices: saved, selectedFolder: field === 'folderSelection' ? null :
      { selectionId: choices.folderSelection.selectionId, label: 'Sample files' } });
    const html = forms.render(state, flow.solo);
    assert.match(html, new RegExp(`Choose again: ${label}\\.`));
    if (field !== 'displayName') assert.match(html, /value="Sample Books"/);
    if (field !== 'slug') assert.match(html, /value="sample-books"/);
    if (field !== 'ocr') assert.match(html, /name="ocr" value="true"[^>]* checked/);
    if (field !== 'answerModel') assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
    else assert.doesNotMatch(html, /name="answerModel"[^>]* checked/);
    if (field !== 'folderSelection') assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
    const values = new Map([['displayName', saved.displayName], ['slug', saved.slug],
      ['ocr', saved.ocr === null ? null : 'true'], ['folderMode', saved.folderSelection === null ? null : 'selected'],
      ['answerModel', saved.answerModel]]);
    const action = forms.actionMessage(state, 'collect', values);
    assert.ok(action, 'reached collection of the unresolved field');
    const rejected = forms.reduce(state, action);
    assert.equal(rejected.outbox, null);
    assert.equal(rejected.error, { displayName: 'name', slug: 'slug', ocr: 'ocr', answerModel: 'model', folderSelection: 'folder' }[field]);
    // Only that missing value changes; the preserved values can proceed straight to review.
    values.set({ displayName: 'displayName', slug: 'slug', ocr: 'ocr', answerModel: 'answerModel', folderSelection: 'folderMode' }[field],
      { displayName: choices.displayName, slug: choices.slug, ocr: 'true', answerModel: 'built-in', folderSelection: 'skip' }[field]);
    const corrected = forms.reduce(state, forms.actionMessage(state, 'collect', values));
    assert.equal(corrected.outbox?.type, 'collect');
    assert.equal(corrected.approvedChoices, null);
  });
}
test('unreadable saved record is disclosed rather than silently returning a blank form', () => {
  const state = open({ type: 'saved-choices-warning', run });
  assert.match(forms.render(state, flow.solo), /Setup could not read all of your saved choices/);
});
test('actual page receiver accepts saved-choice warnings and preserves partial restoration through welcome', () => {
  const nodes = new Map(), sent = [];
  let receive, click;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, querySelectorAll() { return []; },
      addEventListener(type, action) { if (type === 'click') click = action; } }, forms, FormData: Map,
    crypto: { randomUUID: () => request }, clock: () => 1000, interval() {},
    webview: { postMessage(message) { sent.push(message); }, addEventListener(type, action) { receive = action; } } });
  const deliver = data => receive({ data });
  deliver({ type: 'boot', run, flow, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['setup.welcome', 'choices.review'], disclosures: [{ digest, text: 'Sample scope' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
  assert.equal(sent[0].type, 'ui-ready', 'actual page receiver reached boot');
  deliver({ type: 'retry-draft', run, choices: { ...choices, answerModel: null },
    selectedFolder: { selectionId: choices.folderSelection.selectionId, label: 'Sample files' } });
  deliver({ type: 'saved-choices-warning', run });
  deliver({ v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 });
  deliver({ v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'setup.welcome', revision: 1,
    binding: digest, context: { scopeDigest: digest } });
  click({ target: { closest() { return { type: 'button', dataset: { action: 'approve' } }; } } });
  assert.equal(sent.at(-1).action, 'approve', 'page receiver reached actual welcome approval');
  deliver({ v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
  const html = get('screen').innerHTML;
  assert.match(html, /Setup could not read all of your saved choices/);
  assert.match(html, /Choose again: Answer model\./);
  assert.match(html, /value="Sample Books"/);
  assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
  assert.doesNotMatch(html, /name="answerModel"[^>]* checked/);
  assert.equal(sent.length, 2, 'no implicit approval or picker request');
});
test('a saved warning or partial draft cannot arrive for a stale run or bypass review', () => {
  for (const message of [
    { type: 'saved-choices-warning', run: '9'.repeat(32) },
    { type: 'retry-draft', run, choices: { ...choices, revision: 2, answerModel: null }, selectedFolder: null }
  ]) {
    let state = forms.reduce(forms.initial(), { type: 'boot', run, build: 'fixture-build', catalog: digest,
      catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] }, allowedOperations: [],
      readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null, helpNoteVersion: 1,
        certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } });
    assert.equal(state.fault, null, 'reached boot before stale message');
    state = forms.reduce(state, message);
    assert.equal(state.fault, 'protocol');
    assert.equal(state.approvedChoices, null);
  }
});
test('real native approval saves synchronously before acknowledging or starting an engine', () => {
  const source = fs.readFileSync(path.join(root, 'source/setup-exe/SetupOnboarding.cs'), 'utf8');
  const submit = source.slice(source.indexOf('internal bool Submit('), source.indexOf('// Presentation only'));
  assert.match(submit, /question.Key == "choices.review"/, 'reached real review decision');
  const save = submit.indexOf('SaveConfirmedChoices()');
  assert.ok(save > 0, 'review approval must durably save choices');
  assert.ok(save < submit.indexOf('pending = null') && save < submit.indexOf('Approved = true') &&
    save < submit.indexOf('"consumed"'), 'no success escapes before durable save');
  assert.match(source, /onboarding-choices-v1\.json/);
  assert.match(source, /FileSystemRights\.Write/);
  assert.match(source, /SetAccessRuleProtection\(true, false\)/);
  assert.match(source, /FileOptions\.WriteThrough/);
  assert.match(source, /stream\.Flush\(true\)/);
  assert.match(source, /File\.Replace\(temporary, path, null\)/);
  const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
  assert.ok(host.indexOf('retryDraft = draftSource.RetryDraft()') < host.indexOf('type = "retry-draft"'));
  assert.match(host, /draftSource\.RetryWarning/);
  assert.match(host, /onboarding\.ChoiceSaveFailed/);
});
