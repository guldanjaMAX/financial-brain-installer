'use strict';
// Execute the production renderers; no browser, process, credentials or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json')));
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'ui/popup-loops.js'), 'utf8'), context);
global.SetupForms = forms;
global.SetupPopupLoops = context.window.SetupPopupLoops;
const mappings = [
  ['cloudflare-open', ['cloudflare-signin', 'cloudflare-consent']],
  ['cloudflare.account', []],
  ['model-open', ['anthropic-billing', 'anthropic-api-keys']],
  ['model-wait', ['anthropic-billing', 'anthropic-api-keys']]
];
test('joined screens render the exact supplied picture sequences through the production renderer', () => {
  let reached = 0;
  for (const [key, pictures] of mappings) {
    assert.ok(flow.solo[key].title, 'reached the real screen');
    const state = { ...forms.initial(), view: key };
    if (key === 'cloudflare.account') state.pending = { key, context: { choices: [{ id: '1'.repeat(32), label: 'Example account', accountId: '3'.repeat(32) }, { id: '2'.repeat(32), label: 'Other account', accountId: '4'.repeat(32) }], page: 1, totalPages: 1 } };
    const html = forms.render(state, flow.solo);
    assert.match(html, /id="screen-title"/);
    reached++;
    assert.deepEqual(flow.solo[key].previewPictures ?? [], pictures, key);
    const sources = [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(sources, pictures.map(id => `media/${id}-poster.png`), key);
    assert.doesNotMatch(html, /data-preview-motion=/, 'the supplied captures are static');
    // QA 12-02: the account step shows no picture (its capture showed the old installer).
    if (pictures.length) assert.match(html, /What you’ll see/); else assert.doesNotMatch(html, /What you’ll see|cloudflare-account/);
    // 18q item 10: galleries change on their own with small dots, never Previous / Next picture buttons.
    if (pictures.length > 1) { assert.match(html, /class="preview-dots"/); assert.doesNotMatch(html, /Next picture|preview-hint/); }
    if (key.startsWith('model-')) {
      assert.match(html, /Open API keys/);
      assert.match(html, /Create key/);
      assert.match(html, /Copy/);
      assert.doesNotMatch(html, /Settings → Variables and Secrets → Add/);
    }
  }
  assert.equal(reached, 4);
});
test('progress renderer agrees with joined Cloudflare sign-in and account mappings', () => {
  let reached = 0;
  for (const [step, joined] of [['cloudflare', 'cloudflare-open'], ['account', 'cloudflare.account']]) {
    const screen = flow.screens[step];
    assert.ok(screen.phase && screen.message, 'reached actual progress screen');
    const html = app.render(flow, { protocol: 1, seq: 1, id: 'fixture-event', phase: screen.phase,
      step, minutes: screen.minutes, state: screen.state, message: screen.message,
      completed: screen.previewCompleted, actions: screen.actions });
    reached++;
    assert.deepEqual(screen.previewPictures, flow.solo[joined].previewPictures);
    if (step === 'cloudflare') assert.match(html, /media\/cloudflare-signin-poster.png/);
    else assert.doesNotMatch(html, /media\/cloudflare-account-poster.png/, 'QA 12-02: no old-installer picture on the account step');
  }
  assert.equal(reached, 2);
});
test('all four new captures are metadata-free PNG poster pairs within the preview size limits', () => {
  let reached = 0;
  for (const id of ['cloudflare-signin', 'cloudflare-account', 'anthropic-billing', 'anthropic-api-keys']) {
    const image = fs.readFileSync(path.join(root, 'ui/media', id + '.png'));
    const poster = fs.readFileSync(path.join(root, 'ui/media', id + '-poster.png'));
    assert.ok(image.length > 100, 'reached a nonempty capture'); reached++;
    assert.deepEqual(image, poster);
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(image.readUInt32BE(16) <= 1000 && image.readUInt32BE(16) > 0);
    assert.ok(image.readUInt32BE(20) > 0);
    assert.ok(image.length <= 400000);
    const chunks = [];
    for (let at = 8; at < image.length;) {
      const size = image.readUInt32BE(at); chunks.push(image.toString('ascii', at + 4, at + 8)); at += size + 12;
      assert.ok(at <= image.length);
    }
    assert.deepEqual([...new Set(chunks)].sort(), ['IDAT', 'IEND', 'IHDR']);
  }
  assert.equal(reached, 4);
});
test('combined host opening order restores choices and progress without granting review approval', () => {
  const nodes = new Map(), sent = [], clicks = [];
  let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  const doc = { getElementById: get, querySelectorAll() { return []; },
    addEventListener(type, handler) { if (type === 'click') clicks.push(handler); } };
  app.bindPage({ document: doc, forms, crypto: {}, clock: () => 1000, interval() {}, FormData: Map,
    webview: { postMessage(data) { sent.push(data); }, addEventListener(type, handler) { receive = handler; } } });
  const run = '1'.repeat(32), lease = '2'.repeat(32), request = '3'.repeat(32), digest = '4'.repeat(64);
  const selectionId = '5'.repeat(32);
  const choices = { schema: 2, revision: 1, displayName: 'Example Books', slug: 'example-books',
    ocr: false, answerModel: 'built-in', folderSelection: { mode: 'selected', selectionId } };
  const deliver = data => receive({ data });
  deliver({ type: 'boot', run, flow, build: 'fixture-build', catalog: digest,
    catalogue: { promptKeys: ['setup.welcome', 'choices.review'], disclosures: [{ digest, text: 'Example scope' }], doctorStates: [], reasons: [] },
    allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
      technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Example costs'] } });
  assert.equal(sent[0].type, 'ui-ready', 'real page boot reached');
  deliver({ type: 'saved-progress', run, completed: ['tools', 'kit'] });
  deliver({ type: 'retry-draft', run, choices, selectedFolder: { selectionId, label: 'Example files' } });
  assert.equal(get('journey-count').textContent, '1 of 3 steps done');
  assert.equal(sent.length, 1, 'neither restoration message approves anything');
  deliver({ v: 2, type: 'hello-ack', run, lease, build: 'fixture-build', catalog: digest, nextSeq: 1 });
  deliver({ v: 2, type: 'prompt', run, lease, seq: 1, request, key: 'setup.welcome', revision: 1,
    binding: digest, context: { scopeDigest: digest } });
  const button = { type: 'button', dataset: { action: 'approve' } };
  const event = { target: { closest(selector) { return selector === 'button[data-action]' ? button : null; } } };
  for (const handler of clicks) handler(event);
  assert.equal(sent.at(-1).action, 'approve', 'explicit welcome approval reached');
  deliver({ v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
  const html = get('screen').innerHTML;
  assert.match(html, /Example files/);
  assert.match(html, /name="folderMode" value="selected"[^>]* checked/);
  assert.match(html, /name="answerModel" value="built-in"[^>]* checked/);
  assert.equal(get('journey-count').textContent, '1 of 3 steps done');
  assert.equal(sent.length, 2, 'restored choices still wait for explicit collection and review');
});
