'use strict';
// Production renderers/reducers and page adapter, without a browser or host tools.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const run = '1'.repeat(32), lease = '2'.repeat(32), request = '3'.repeat(32), digest = '4'.repeat(64);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: digest,
  catalogue: { promptKeys: Object.keys(flow.solo).filter(key => key.includes('.')),
    disclosures: [{ digest, text: 'Reviewed scope and costs' }], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const wire = { v: 2, run, lease };
function initial() {
  let state = forms.reduce(forms.initial(), { type: 'clock', now: 0 });
  state = forms.reduce(state, boot);
  state = forms.reduce(state, { ...wire, type: 'hello-ack', build: boot.build, catalog: digest, nextSeq: 1 });
  assert.equal(state.fault, null);
  assert.equal(state.lease, lease, 'reached the real lease decision');
  return state;
}
function prompt(key, context) {
  const state = forms.reduce(initial(), { ...wire, type: 'prompt', seq: 1, request, key,
    revision: 1, binding: digest, context });
  assert.equal(state.pending?.key, key, 'reached the actual prompt');
  return state;
}
function page() {
  const nodes = new Map(), sent = [];
  let receive, timer, now = 0;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, querySelectorAll() { return []; }, addEventListener() {} },
    forms, crypto: {}, clock: () => now, interval(fn) { timer = fn; }, FormData: Map,
    webview: { postMessage(data) { sent.push(data); }, addEventListener(type, fn) { receive = fn; } } });
  const deliver = data => receive({ data });
  deliver({ ...boot, flow });
  assert.equal(sent[0].type, 'ui-ready', 'reached the live page handshake');
  timer();
  deliver({ ...wire, type: 'hello-ack', build: boot.build, catalog: digest, nextSeq: 1 });
  return { get, deliver, sent, tick(value) { now = value; timer(); } };
}

test('6: desired actions are blue; skips are quiet and keep the exact existing replies', () => {
  let reached = 0;
  for (const [key, context, title] of [
    ['passkey.choice', { hostname: 'brain.example.invalid' }, 'Create my passkey'],
    ['google.choice', { manifestIdentity: digest }, 'Connect Google'],
    ['claude.checkup', { reason: 'unverified' }, 'Try again']
  ]) {
    const state = prompt(key, context);
    // Emphasis must follow the desired action even when a catalogue lists skip first.
    const screen = flow.solo[key];
    const catalogue = { ...flow.solo, [key]: { ...screen,
      actions: Object.fromEntries(Object.entries(screen.actions).reverse()) } };
    const html = forms.render(state, catalogue);
    reached++;
    assert.match(html, new RegExp('class="primary" data-action="open"[^>]*>' + title + '</button>'));
    assert.match(html, /class="quiet" data-action="later"/);
    for (const action of ['open', 'later']) {
      const message = forms.actionMessage(state, action, new Map());
      assert.deepEqual(message, { ...wire, type: 'submit', seq: 1, request, key, revision: 1,
        binding: digest, action, value: null });
      assert.deepEqual(forms.reduce(state, message).outbox, { ...message, type: 'reply' });
    }
  }
  assert.equal(reached, 3);
  const operation = { operation: request, request, binding: digest, view: 'claude', provider: 'claude', mode: 'browser' };
  const state = { ...initial(), operation, claudeAttempt: { step: 'failed', actionId: lease } };
  const html = forms.render(state, flow.solo);
  assert.match(html, /class="primary" data-action="claude-retry"[^>]*>Try again</);
  assert.match(html, /class="quiet" data-action="claude-defer"[^>]*>Continue without it</);
  const retry = forms.actionMessage(state, 'claude-retry');
  assert.deepEqual(retry, { type: 'claude-action', operation: request, actionId: lease, action: 'retry' });
  assert.deepEqual(forms.reduce(state, retry).outbox, retry);
  const defer = forms.actionMessage(state, 'claude-defer');
  assert.deepEqual(defer, { type: 'provider-control', operation: request, request, binding: digest, action: 'cancel' });
  assert.deepEqual(forms.reduce(state, defer).outbox, defer);
});

test('10: unknown records name the chosen folder and subfolders, with no unavailable text', () => {
  const base = { sourceId: 'folder', count: null, from: null, through: null, scopeDigest: digest,
    previewRevision: 1, costRevision: digest };
  const state = { ...prompt('source.review', base), selectedFolder: { selectionId: lease, label: 'Example <Books>' } };
  const unknown = forms.render(state, flow.solo);
  assert.match(unknown, /Your chosen folder Example &lt;Books&gt; and its subfolders/);
  assert.doesNotMatch(unknown, /unavailable|Example <Books>/i);
  const known = { ...state, pending: { ...state.pending, context: { ...base, count: 0,
    from: '2026-01-01', through: '2026-01-31' } } };
  // QA 12-02: labelled rows and plain dates that never break mid-date.
  assert.match(forms.render(known, flow.solo), /<dt>Items to read<\/dt><dd>0 items<\/dd>[\s\S]*<dt>Dates<\/dt><dd>1\u00a0Jan\u00a02026 to 31\u00a0Jan\u00a02026<\/dd>/);
  for (const sourceId of ['folder', 'gmail', 'drive', 'calendar']) {
    const other = prompt('source.review', { ...base, sourceId });
    const html = forms.render(other, flow.solo);
    assert.match(html, /Reviewed scope and costs/);
    assert.doesNotMatch(html, /unavailable|undefined|null/i);
  }
});

test('11: final approvals tick at the records boundary; phase, count and meter share that value', () => {
  const progress = { completed: ['tools', 'kit', 'create', 'google'] }; // Claude may have been deferred.
  const active = app.journey(flow, progress, 'connection.preview', initial());
  assert.deepEqual([active.label, active.done, active.checked[1]], ['Step 2 of 3', 1, false]);
  const records = app.journey(flow, progress, 'source.review', prompt('source.review', {
    sourceId: 'folder', count: null, from: null, through: null, scopeDigest: digest, previewRevision: 1, costRevision: digest }));
  assert.deepEqual([records.label, records.done, records.checked[1]], ['Step 3 of 3', 2, true]);
  const p = page();
  p.deliver({ type: 'saved-progress', run, completed: progress.completed });
  p.deliver({ ...wire, type: 'prompt', seq: 1, request, key: 'source.review', revision: 1, binding: digest,
    context: { sourceId: 'folder', count: null, from: null, through: null, scopeDigest: digest,
      previewRevision: 1, costRevision: digest } });
  assert.match(p.get('screen').innerHTML, /Review files and email to read/);
  assert.equal(p.get('journey-label').textContent, 'Step 3 of 3');
  assert.equal(p.get('journey-count').textContent, '2 of 3 steps done');
  assert.equal(p.get('journey-meter').value, 2);
  assert.match(p.get('phases').innerHTML, /class="phase complete"[^]*?Your approvals/);
  for (const key of ['prepare', 'cloudflare-open', 'source.review', 'await-answer', 'finish']) {
    const status = app.journey(flow, progress, key, initial());
    assert.equal(status.label, `Step ${Math.min(status.done + 1, 3)} of 3`);
  }
  assert.equal(p.sent.length, 1, 'presentation never grants an approval');
});

test('12: YOUR TURN screens omit the waiting message and working screens retain elapsed and step time', () => {
  const p = page();
  p.deliver({ type: 'view', run, key: 'prepare', workTick: 1 });
  p.tick(9000);
  assert.match(p.get('screen').innerHTML, /class="step-time"/);
  assert.equal(p.get('live-work-status').hidden, false);
  assert.equal(p.get('live-work-status').textContent, 'Elapsed 0 min 9 sec · Keep Setup open. Your next step will appear here.');
  p.deliver({ ...wire, type: 'prompt', seq: 1, request, key: 'passkey.choice', revision: 1,
    binding: digest, context: { hostname: 'brain.example.invalid' } });
  assert.match(p.get('screen').innerHTML, />Your turn</);
  assert.match(p.get('live-work-status').textContent, /^Elapsed /);
  assert.doesNotMatch(p.get('live-work-status').textContent, /Waiting for Setup|Still working/);
  assert.equal(p.get('liveness').textContent, '');
  assert.equal(p.get('timing').hidden, false);
  const state = { ...initial(), now: 9000, stageTick: 0 };
  let reached = 0;
  for (const screen of Object.values(flow.solo)) {
    const times = forms.timing(state, screen);
    reached++;
    assert.match(times.elapsed, /^Elapsed /);
    assert.equal(times.liveness, screen.actor === 'setup' ? 'Still working. This is normal.' : '');
  }
  assert.equal(reached, Object.keys(flow.solo).length);
  const verifiedModel = { ...state, view: 'model-wait', modelState: 'verified' };
  assert.match(forms.render(verifiedModel, flow.solo), />Working</);
  assert.equal(forms.timing(verifiedModel, flow.solo['model-wait']).liveness, 'Still working. This is normal.');
  const operation = { view: 'google', mode: 'browser' };
  assert.doesNotMatch(forms.providerStatus({ ...state, operation }), /Waiting for Setup to respond/);
});

test('screen sharing: the same private-password guidance appears in assisted and regular sign-ins', () => {
  const copy = 'If you are sharing your screen, type passwords privately. Everything else is fine to share.';
  const state = prompt('google.choice', { manifestIdentity: digest });
  assert.match(forms.render(state, flow.solo), /If you are sharing your screen, type passwords privately/);
  assert.equal(forms.instructionFor({ ...state, assisted: true }, flow.solo['google.choice']), copy);
  let reached = 0;
  for (const [key, screen] of Object.entries(flow.solo)) {
    if (screen.next === copy) reached++;
    assert.doesNotMatch(screen.next, /Pause sharing and remote control/);
  }
  assert.ok(reached > 5, 'reached the actual sign-in guidance in multiple screens');
});
