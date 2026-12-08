'use strict';
// Real reducer and page adapter, inert clipboard/WebView, no browser or CLI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const run = '1'.repeat(32), operation = '2'.repeat(32), answerReceipt = '3'.repeat(32);
const boot = { type: 'boot', run, build: 'offline-finish-ui', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['answer.check'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'indexed', fileCount: 7, checks: 'done', connection: 'verified', google: 'verified', answerReceipt };
function ready(overrides = {}) {
  const initial = forms.reduce(forms.initial(), boot);
  const state = forms.reduce({ ...initial, verifiedAnswer: answerReceipt }, { ...finish, ...overrides });
  assert.equal(forms.viewKey(state), 'finish', 'real accepted finish decision reached');
  assert.equal(state.proof.operation, operation);
  return state;
}
const html = state => forms.render(state, flow.solo);
const row = (page, key) => {
  const match = page.match(new RegExp('<li[^>]*data-finish-item="' + key + '"[\\s\\S]*?</li>'));
  assert.ok(match, key + ' row reached');
  return match[0];
};

test('all available checks done: approved sections, green checks and Claude primary', () => {
  const page = html(ready());
  for (const text of ["You're ready. Your Brain is set up and tested.", 'Set up and tested',
    'How to use it in Claude', 'What to expect', 'Start using your Brain in Claude']) assert.ok(page.includes(app.escape(text)), text);
  for (const key of ['brain', 'google', 'files', 'claude', 'answer']) {
    assert.match(row(page, key), /finish-item complete/);
    assert.match(row(page, key), /class="finish-check" aria-hidden="true"><svg/);
    assert.match(row(page, key), /class="sr-only">Verified: /);
  }
  assert.match(page, /First files loaded: 7/);
  assert.equal((page.match(/class="primary"/g) || []).length, 1);
  assert.doesNotMatch(page, />Open my Brain</);
  assert.match(page, /class="quiet" data-action="provider"[^>]*>See your Brain in the browser</);
});

test('an unconfirmed public note is visible while checking and after timeout', () => {
  for (const checks of ['checking', 'timeout']) {
    const page = html(ready({ checks, answerReceipt: null, noteUnconfirmed: true }));
    const answer = row(page, 'answer');
    assert.match(answer, /finish-item pending/);
    assert.match(answer, /Setup could not confirm that the public test note was saved/);
    assert.match(answer, /data-action="help-panel"/);
    assert.doesNotMatch(answer, /Verified:|First answer checked/);
    if (checks === 'timeout') assert.doesNotMatch(page, /Reopen Setup to check again/);
  }
});

test('bank pending: opening a bank page never fabricates a green check', () => {
  const state = ready();
  const click = forms.actionMessage(state, 'finish-open-bank');
  const opening = forms.reduce(state, click);
  assert.equal(opening.outbox.type, 'finish-open-bank', 'real bank action reached');
  const returned = forms.reduce(opening, { type: 'bank-open-result', operation, outcome: 'done' });
  assert.equal(returned.bank.stage, 'loading', 'shell receipt cannot bypass keys');
  assert.doesNotMatch(html(returned), /Bank connected/);
  const back = forms.reduce(returned, {type:'bank-keys-later',operation});
  const bank = row(html(back), 'bank');
  assert.match(bank, /finish-item pending/);
  assert.match(bank, /data-action="finish-open-bank"/);
  assert.doesNotMatch(bank, /<svg|Verified:|Bank connected/);
});

test('missing passkey, watch and refresh evidence stays visibly pending', () => {
  const state = ready(), page = html(state);
  for (const key of ['passkey', 'watch', 'refresh']) {
    assert.match(row(page, key), /finish-item pending/);
    assert.doesNotMatch(row(page, key), /<svg|Verified:/);
  }
  assert.doesNotMatch(page, /Daily refresh on|Next run tomorrow|folder is watched/);
  assert.match(page, /not confirmed by Setup/);
});

test('connector pending: link stays visible after copy, with current Plugins directions', () => {
  let state = ready();
  assert.match(row(html(state), 'remote'), /finish-item pending/);
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  assert.equal(state.outbox.type, 'finish-copy-connector', 'real connector decision reached');
  for (const outcome of ['done', 'failed']) {
    const next = forms.reduce(state, { type: 'connector-copy-result', operation, outcome });
    const page = html(next);
    assert.match(page, /readonly[^>]*value="https:\/\/brain.example.invalid\/mcp"/);
    assert.match(page, /claude.ai &gt; Plugins &gt; Add &gt; custom connector/);
    assert.match(page, /Financial Brain/);
    assert.doesNotMatch(page, /Customize|Open Claude connectors/);
    assert.match(page, /data-action="finish-remote-done"/);
    assert.equal((page.match(/class="primary"/g) || []).length, 1);
  }
});

test('owner connector confirmation is acknowledged without claiming Setup verified it', () => {
  let state = ready();
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote-done'));
  assert.equal(state.remoteDone, true, 'owner confirmation decision reached');
  const remote = row(html(state), 'remote');
  assert.match(remote, /Added to Claude/);
  assert.match(remote, /confirmed by you/);
  assert.doesNotMatch(remote, /finish-item complete|Verified:|<svg/);
  assert.equal(state.verifiedAnswer, answerReceipt);
});

test('owner connector confirmation cannot carry over to a different finish operation', () => {
  let state = ready();
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote-done'));
  assert.equal(state.remoteDoneOperation, operation, 'owner confirmation reached for the current Brain');
  const changed = { ...state, proof: { ...state.proof, operation: '9'.repeat(32) } };
  assert.doesNotMatch(row(html(changed), 'remote'), /Added to Claude|confirmed by you/);
  assert.match(row(html(changed), 'remote'), /Connect now/);
});

test('each selected source keeps its honest loading or checked status', () => {
  const state = ready();
  const page = html({ ...state, sourceStates: [
    { sourceId: 'calendar', selected: true, phase: 'checked', queryVisible: 0 },
    { sourceId: 'drive', selected: true, phase: 'partial', queryVisible: 4 }
  ] });
  assert.match(row(page, 'source-calendar'), /finish-item complete/);
  assert.match(row(page, 'source-calendar'), /Google Calendar/);
  assert.match(row(page, 'source-calendar'), /0 available to ask about/);
  assert.match(row(page, 'source-drive'), /finish-item pending/);
  assert.match(row(page, 'source-drive'), /Partially loaded/);
  assert.doesNotMatch(row(page, 'source-drive'), /<svg|Verified:/);
});

test('pending files, Google and Claude never acquire completion icons', () => {
  const state = ready({ files: 'loading', fileCount: null, checks: 'waiting', connection: 'loading',
    google: 'pending', claudeAction: 'sign-in', answerReceipt: null });
  const page = html(state);
  for (const key of ['google', 'files', 'claude', 'answer']) {
    assert.match(row(page, key), /finish-item pending/);
    assert.doesNotMatch(row(page, key), /<svg|Verified:/);
  }
  assert.match(page, /data-action="finish-connect-google"/);
  assert.match(page, /data-action="finish-connect-claude"/);
  assert.doesNotMatch(page, /You're ready\.|First answer checked, with sources/);
});

test('source counts use checked available counts only and preserve zero', () => {
  const state = ready();
  const page = html({ ...state, sourceStates: [
    { sourceId: 'gmail', selected: true, phase: 'checked', queryVisible: 12 },
    { sourceId: 'calendar', selected: true, phase: 'checked', queryVisible: 0 },
    { sourceId: 'drive', selected: true, phase: 'loading', queryVisible: 999 }
  ] });
  assert.match(row(page, 'google'), /12 emails/);
  assert.match(row(page, 'google'), /0 events/);
  assert.doesNotMatch(row(page, 'google'), /999|12 emails, 0 events and/);
});

test('three examples are copyable and expectations keep daily refresh conditional', () => {
  const page = html(ready());
  assert.equal((page.match(/data-action="finish-copy-question-/g) || []).length, 3);
  assert.match(page, /What did I spend on software last month\?/);
  assert.match(page, /Which clients owe us money\?/);
  assert.match(page, /Summarize this week&#39;s emails about &lt;client&gt;/);
  assert.match(page, /1–2 weeks/);
  assert.match(page, /When daily refresh is on/);
  assert.match(page, /Help with my Brain/);
  const onboarding = forms.reduce(ready(), forms.actionMessage(ready(), 'finish-onboarding'));
  assert.equal(onboarding.finishOnboarding, true, 'real onboarding guide decision reached');
  assert.match(html(onboarding), /https:\/\/financialbrain.ai\/onboarding/);
});

test('Start opens the practical first-question guide without opening the web app', () => {
  const state = ready();
  const starting = forms.reduce(state, forms.actionMessage(state, 'finish-start'));
  assert.equal(starting.finishUse, true, 'real start guide decision reached');
  assert.equal(starting.outbox, null);
  assert.match(html(starting), /id="finish-use-title"/);
  assert.match(html(starting), /Code tab/);
  assert.match(html(starting), /Financial Brain folder/);
  assert.match(html(starting), /data-action="setup-open-folder"/);
  assert.equal(forms.actionMessage(forms.initial(), 'finish-start'), null);
});

function page(clipboard) {
  const nodes = new Map(), sent = [], focused = []; let receive, click;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, focus() { focused.push(id); },
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'click') click = fn; } },
    forms, clipboard, webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  receive({ data: { ...finish, checks: 'waiting', answerReceipt: null } });
  assert.match(get('screen').innerHTML, /Set up and tested/, 'real finish receiver reached');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'ui-ready', 'boot handshake is the only initial outbound');
  return { get, sent, focused, click: action => click({ target: { closest() { return { type: 'button',
    disabled: false, dataset: { action } }; } } }) };
}
test('real page copies a fixed example and announces success only after clipboard success', async () => {
  const copied = []; let resolve;
  const p = page({ writeText(value) { copied.push(value); return new Promise(done => { resolve = done; }); } });
  p.click('finish-copy-question-0');
  assert.deepEqual(copied, ['What did I spend on software last month?']);
  assert.doesNotMatch(p.get('finish-copy-status').textContent, /Copied/);
  resolve(); await Promise.resolve(); await Promise.resolve();
  assert.match(p.get('finish-copy-status').textContent, /Copied/);
  assert.equal(p.sent.length, 1, 'copy never sends a new host operation after boot');
});
test('clipboard failure and absent clipboard offer manual copy without a false success', async () => {
  for (const clipboard of [undefined, { writeText() { return Promise.reject(Error('denied')); } }]) {
    const p = page(clipboard);
    p.click('finish-copy-question-1');
    await Promise.resolve(); await Promise.resolve();
    assert.match(p.get('finish-copy-status').textContent, /Select the question/);
    assert.doesNotMatch(p.get('finish-copy-status').textContent, /Copied/);
  }
});
test('page receiver redraws and focuses the start guide after the primary action', () => {
  const p = page();
  p.click('finish-start');
  assert.match(p.get('screen').innerHTML, /id="finish-use-title"/);
  assert.equal(p.focused.at(-1), 'finish-use-title', 'keyboard focus reaches the actual start guide');
  assert.equal(p.sent.length, 1, 'guide never sends a new host operation after boot');
});

module.exports = { ready, finish, boot };
