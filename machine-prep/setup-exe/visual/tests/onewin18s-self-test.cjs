'use strict';
// 18s (founder 12-02): optional finish steps "Connect Claude on your phone and the web" and "Connect QuickBooks".
// Actual reducer, page renderer and host source text. No browser, process or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const host = fs.readFileSync(path.join(root, 'source/setup-exe/VisualHost.cs'), 'utf8');
const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
const appSource = fs.readFileSync(path.join(root, 'ui/app.js'), 'utf8');

const run = '1'.repeat(32), operation = '2'.repeat(32), answerReceipt = '3'.repeat(32), other = '9'.repeat(32);
const boot = { type: 'boot', run, build: 'offline-18s', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['answer.check'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = (google = 'pending') => ({ type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'indexed', checks: 'done', fileCount: 2, connection: 'verified', google, answerReceipt });
const ready = google => forms.reduce({ ...forms.reduce(forms.initial(), boot), verifiedAnswer: answerReceipt }, finish(google));
const act = (state, action) => {
  const message = forms.actionMessage(state, action, new Map());
  return { message, state: message ? forms.reduce(state, message) : state };
};
const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1');
const actions = html => (html.match(/data-action="([^"]+)"/g) || []).map(item => item.slice(13, -1));

test('finish makes Claude primary and keeps the bank and optional connection steps', () => {
  const html = forms.render(ready(), flow.solo);
  assert.match(html, /You&#39;re ready\. Your Brain is set up and tested\./);
  for (const action of ['provider', 'finish-review-bank', 'finish-remote', 'finish-quickbooks'])
    assert.ok(actions(html).includes(action), action);
  assert.ok(html.indexOf('finish-review-bank') < html.indexOf('finish-remote'), 'Claude sits after the bank');
  assert.ok(html.indexOf('finish-remote') < html.indexOf('finish-quickbooks'), 'QuickBooks sits after Claude');
  assert.match(html, /Claude on your phone and the web/);
  assert.match(html, /class="primary"[^>]*data-action="finish-start"/, 'using Claude is the one primary');
  assert.match(html, /class="quiet"[^>]*data-action="provider"/, 'browser remains secondary');
});

test('Connect Claude: Setup copies the link, opens Claude, and the owner confirms', () => {
  let { message, state } = act(ready(), 'finish-remote');
  assert.deepEqual(message, { type: 'finish-copy-connector', operation });
  assert.deepEqual(state.outbox, message, 'the copy request reaches the host');
  assert.equal(forms.viewKey(state), 'finish', 'the finish view and its proof are kept');
  let html = forms.render(state, flow.solo);
  assert.match(html, /<h1 id="screen-title"[^>]*>Connect Claude on your phone and the web</);
  assert.match(html, /readonly[^>]*value="https:\/\/brain.example.invalid\/mcp"/, 'connector link remains visible while copying');
  state = forms.reduce(state, { type: 'connector-copy-result', operation, outcome: 'done' });
  html = plain(forms.render(state, flow.solo));
  for (const line of ['Connector link copied.',
    'claude.ai > Plugins > Add > custom connector', 'Name it Financial Brain and paste this connector link.',
    'approve with your passkey on your Brain’s page.', forms.remoteLine]) assert.ok(html.includes(line), line);
  assert.equal(forms.remoteLine, 'Read-only to start. Works on the Claude app, claude.ai and your phone.');
  assert.match(forms.render(state, flow.solo), /readonly[^>]*value="https:\/\/brain.example.invalid\/mcp"/, 'link stays visible after copying');
  ({ message, state } = act(state, 'finish-remote-open'));
  assert.deepEqual(message, { type: 'finish-open-claude-connectors', operation });
  assert.equal(state.remote.opening, true);
  assert.equal(act(state, 'finish-remote-open').state.outbox, null, 'one open at a time');
  state = forms.reduce(state, { type: 'claude-connectors-open-result', operation, outcome: 'done' });
  assert.match(forms.render(state,flow.solo),/browser-wait-page/,'launch acknowledgement is not connection proof');
  state=forms.reduce(state,{type:'browser-return'});
  html = forms.render(state, flow.solo);
  assert.match(html, /class="primary" data-action="finish-remote-done">I’ve connected it</);
  ({ message, state } = act(state, 'finish-remote-done'));
  assert.deepEqual(message, { type: 'finish-remote-close', outcome: 'connected' });
  assert.equal(state.outbox, null, 'confirming is page-only');
  assert.equal(state.remote, null);
  html = forms.render(state, flow.solo);
  assert.match(html, /You&#39;re ready\. Your Brain is set up and tested\./);
  assert.match(html, /Added to Claude on phone\/web, confirmed by you/);
});

test('Connect Claude failures stay on the step with a plain way forward', () => {
  let { state } = act(ready(), 'finish-remote');
  state = forms.reduce(state, { type: 'connector-copy-result', operation, outcome: 'failed' });
  let html = plain(forms.render(state, flow.solo));
  assert.match(forms.render(state, flow.solo), /readonly[^>]*value="https:\/\/brain.example.invalid\/mcp"/, 'the link is shown to copy by hand');
  assert.match(forms.render(state, flow.solo), /data-action="finish-remote-copy"[^>]*>Copy</);
  const again = act(state, 'finish-remote-copy');
  assert.equal(again.message.type, 'finish-copy-connector');
  state = act(state, 'finish-remote-open').state;
  state = forms.reduce(state, { type: 'claude-connectors-open-result', operation, outcome: 'failed' });
  assert.equal(state.error, 'claudeConnectorsOpen');
  assert.match(forms.render(state, flow.solo), /Setup could not open Claude\./);
  state = act(state, 'finish-remote-later').state;
  assert.equal(state.remote, null);
  assert.ok(!state.remoteDone, 'Not now never claims a connection');
  assert.doesNotMatch(forms.render(state, flow.solo), /Added to Claude/);
});

test('stale, unsolicited and malformed connector results are ignored', () => {
  const idle = ready();
  for (const message of [{ type: 'connector-copy-result', operation, outcome: 'done' },
    { type: 'claude-connectors-open-result', operation, outcome: 'done' }]) assert.equal(forms.reduce(idle, message), idle);
  const copying = act(idle, 'finish-remote').state;
  for (const message of [{ type: 'connector-copy-result', operation: other, outcome: 'done' },
    { type: 'connector-copy-result', operation, outcome: 'maybe' }])
    assert.equal(forms.reduce(copying, message).remote.copying, true);
  assert.equal(forms.reduce(copying, { type: 'connector-copy-result', operation, outcome: 'done', extra: 1 }).remote.copying, true);
  const wrong = forms.reduce(idle, { type: 'finish-copy-connector', operation: other });
  assert.equal(wrong.remote, undefined);
  assert.ok(appSource.includes("'connector-copy-result', 'claude-connectors-open-result'"), 'host results are accepted page types');
});

test('Connect QuickBooks: choose Desktop or Online; Online is Coming soon; nothing reaches the host', () => {
  let { message, state } = act(ready(), 'finish-quickbooks');
  assert.deepEqual(message, { type: 'finish-quickbooks', step: 'open' });
  assert.equal(state.outbox, null);
  let html = forms.render(state, flow.solo);
  assert.match(plain(html), /Which QuickBooks do you use\?/);
  assert.deepEqual(actions(html).filter(name => name.startsWith('finish-quickbooks')),
    ['finish-quickbooks-desktop', 'finish-quickbooks-online', 'finish-quickbooks-close']);
  state = act(state, 'finish-quickbooks-desktop').state;
  html = plain(forms.render(state, flow.solo));
  for (const line of ['In QuickBooks Desktop, open the company.', 'Reports', 'Profit & Loss', 'Save as PDF',
    'Acme Co - Profit & Loss - Nov 2026', 'Do this for each company. Your Brain reads them on its next daily refresh.',
    'Direct QuickBooks Desktop connection is coming; reports work today.',
    'Save it in the computer folder you loaded, or connect Google to use Drive. Put the company and month in the name'])
    assert.ok(html.includes(line), line);
  assert.doesNotMatch(html, /Gmail/, 'Gmail does not read attachments in this release');
  const google = forms.reduce(forms.reduce(ready('verified'), { type: 'finish-quickbooks', step: 'open' }), { type: 'finish-quickbooks', step: 'desktop' });
  const googleText = plain(forms.render(google, flow.solo));
  assert.ok(googleText.includes('Save it in that company’s folder in a Google Drive folder your Brain reads, or in the computer folder you loaded. Put the company and month in the name'));
  assert.doesNotMatch(googleText, /Google Drive you connected|Connect Google first|connect Google to use Drive/);
  state = act(state, 'finish-quickbooks-online').state;
  html = forms.render(state, flow.solo);
  assert.match(html, /QuickBooks Online is coming soon/);
  assert.deepEqual(actions(html), ['finish-quickbooks-close', 'finish-quickbooks-desktop'], 'no connect button for Online');
  state = act(state, 'finish-quickbooks-close').state;
  assert.equal(state.quickbooks, null);
  assert.equal(forms.viewKey(state), 'finish');
  assert.equal(state.fault, null);
});

test('the rehearsal finish shows the same buttons as presentation only', () => {
  globalThis.SetupForms = forms;
  const html = app.render(flow, { protocol: 1, seq: 1, id: '9'.repeat(32), phase: flow.screens.done.phase, step: 'done',
    minutes: null, state: flow.screens.done.state, message: flow.screens.done.message,
    completed: flow.screens.done.previewCompleted, actions: flow.screens.done.actions });
  for (const action of ['provider', 'finish-review-bank', 'finish-remote', 'finish-quickbooks'])
    assert.match(html, new RegExp(`data-action="${action}" data-preview="finish"`), action);
});

test('the host copies exactly the checked finish address plus /mcp and opens a fixed Claude page', () => {
  for (const pattern of [/case "finish-copy-connector":[\s\S]{0,260}CopyFinishedConnector\(\(string\)message\["operation"\]\);/,
    /case "finish-open-claude-connectors":[\s\S]{0,260}OpenClaudeConnectors\(\(string\)message\["operation"\]\);/,
    /private const string ClaudeConnectorsPage = "https:\/\/claude\.ai\/new#settings\/plugins\/yours";/,
    /new Uri\(finishAddress, "\/mcp"\)/, /Clipboard\.SetText\(connector\.AbsoluteUri\)/,
    /operation == finishOperation && finishAddress != null && !reconnectOpening &&\s*CanReconnect\(operation, "passkey"\) && visiblePrompt == null && visibleOperation == null/,
    /type = "connector-copy-result", operation, outcome = copied \? "done" : "failed"/,
    /QueueFinishedBrowser\("remote", operation, new Uri\(ClaudeConnectorsPage\), "claude-connectors-open-result"\)/])
    assert.match(host, pattern);
  assert.doesNotMatch(host, /message\["(?:link|url|address)"\]/, 'the page never supplies the link or the page to open');
  assert.match(host, /case "finish-open-bank":/, 'the bank action is kept');
});

test('the new steps keep text at 16px or more', () => {
  for (const rule of css.match(/\.(?:remote|quickbooks)[^{]*\{[^}]*\}/g) || [])
    for (const size of rule.match(/font-size: (\d+)px/g) || []) assert.ok(Number(size.match(/\d+/)[0]) >= 16, rule);
});

// The real page adapter (bindPage) must repaint the sub-pages: reducer state alone is not enough.
function page() {
  const nodes = new Map(), sent = [], handlers = {}; let receive;
  const button = { disabled: false, type: 'submit', dataset: { action: 'matched' }, form: null, closest() { return this; } };
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, focus() {}, addEventListener() {},
      querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { handlers[type] = fn; } }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(message) { sent.push(message); } },
    FormData: class { get() { return null; } }, crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  const send = data => receive({ data });
  send({ ...boot, flow });
  const lease = '5'.repeat(32), request = '6'.repeat(32), binding = '7'.repeat(64), sourceReceipt = '8'.repeat(32);
  send({ v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: boot.catalog, nextSeq: 1 });
  send({ v: 2, type: 'prompt', run, lease, seq: 1, request, binding, key: 'answer.check', revision: 1, context: { answerReceipt, sourceReceipt } });
  send({ type: 'answer-preview', run, binding, answerReceipt, sourceReceipt, question: 'What does the first-install smoke proof establish?',
    figurePeriod: 'Fixture', coverage: 'Fixture', gaps: 'None', estimates: 'None', sourceCheck: 'Fixture' });
  const form = { dataset: { form: 'prompt' }, closest() { return this; }, querySelector() { return button; }, querySelectorAll() { return []; } };
  handlers.submit({ preventDefault() {}, target: form, submitter: button });
  send({ v: 2, type: 'consumed', run, lease, seq: 1, request, outcome: 'accepted' });
  send(finish());
  const click = action => handlers.click({ target: { closest: () => ({ type: 'button', disabled: false, dataset: { action }, form: null }) } });
  return { screen: () => get('screen').innerHTML, status: () => get('submission-status').textContent, send, sent, click };
}

test('the real page repaints the Claude and QuickBooks steps and returns to the finish', () => {
  const p = page();
  assert.match(p.screen(), /You&#39;re ready\. Your Brain is set up and tested\./);
  p.click('finish-remote');
  assert.equal(p.sent.at(-1).type, 'finish-copy-connector');
  assert.match(p.screen(), /Connect Claude on your phone and the web</);
  p.send({ type: 'connector-copy-result', operation, outcome: 'done' });
  assert.match(p.screen(), /Connector link copied\./);
  p.click('finish-remote-open');
  assert.equal(p.sent.at(-1).type, 'finish-open-claude-connectors');
  assert.equal(p.status(), 'Opening Claude in your browser…');
  p.send({ type: 'claude-connectors-open-result', operation, outcome: 'done' });
  assert.match(p.status(), /click I’ve connected it/);
  p.click('finish-remote-done');
  assert.match(p.screen(), /You&#39;re ready\. Your Brain is set up and tested\./);
  assert.match(p.screen(), /Added to Claude on phone\/web, confirmed by you/);
  p.click('finish-quickbooks');
  assert.match(p.screen(), /Which QuickBooks do you use\?/);
  p.click('finish-quickbooks-desktop');
  assert.match(p.screen(), /Add your QuickBooks Desktop reports/);
  p.click('finish-quickbooks-online');
  assert.match(p.screen(), /QuickBooks Online is coming soon/);
  p.click('finish-quickbooks-close');
  assert.match(p.screen(), /You&#39;re ready\. Your Brain is set up and tested\./);
  assert.ok(!p.sent.some(message => /quickbooks/.test(message.type)), 'QuickBooks never reaches the host');
});
