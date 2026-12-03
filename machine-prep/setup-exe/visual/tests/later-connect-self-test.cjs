'use strict';
// Offline production reducer/receiver; engine/native companion runs on Windows 5.1.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(read('ui/flow.json'));
const run = '1'.repeat(32), operation = '2'.repeat(32);
const boot = { type: 'boot', run, build: 'offline-fixture', catalog: '3'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome', 'google.choice'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', google: 'pending', answerReceipt: null };
const finished = () => {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), finish);
  assert.equal(forms.viewKey(state), 'finish', 'accepted production finish receipt reached');
  return state;
};
for (const provider of ['google', 'claude']) {
  const frame = type => ({ type, operation, provider });
  const start = () => {
    const clicked = forms.reduce(finished(), forms.actionMessage(finished(), 'finish-connect-' + provider));
    assert.equal(clicked.outbox.type, 'finish-reconnect', 'production finish action reached');
    return forms.reduce(clicked, frame('finish-reconnect-started'));
  };
  test(provider + ': finish action enters only the selected connection and retains Finish', () => {
    const state = start();
    assert.equal(forms.viewKey(state), provider === 'google' ? 'google-open' : 'connect-claude');
    assert.deepEqual(state.finishedConnection.proof, { ...finish, kind: 'finish' });
    assert.doesNotMatch(forms.render(state, flow.solo), /Checking your saved setup steps/);
    assert.equal(state.proof, null);
  });
  for (const fault of [false, true]) test(provider + ': connection failure restores retryable Finish, fault=' + fault, () => {
    let state = start();
    if (fault) state = forms.reduce(state, { type: 'host-lost' });
    const stale = forms.reduce(state, { ...frame('finish-reconnect-unavailable'), operation: '9'.repeat(32) });
    assert.equal(stale, state, 'failure correlation reached after a real start');
    state = forms.reduce(state, frame('finish-reconnect-unavailable'));
    assert.equal(forms.viewKey(state), 'finish');
    assert.equal(state.fault, null);
    assert.deepEqual(state.proof, { ...finish, kind: 'finish' });
    assert.equal(state.verifiedAnswer, null);
    assert.ok(forms.actionMessage(state, 'finish-connect-' + provider));
    assert.match(forms.render(state, flow.solo), new RegExp(provider === 'google' ? 'Google did not finish connecting' : 'Claude did not finish connecting'));
  });
  test(provider + ': actual page receiver accepts a fresh child event sequence', () => {
    const nodes = new Map(); let receive, click; const sent = [];
    const get = id => {
      if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, focus() {},
        addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
      return nodes.get(id);
    };
    app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'click') click = fn; } }, forms,
      webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
      crypto: { getRandomValues: b => b.fill(1) }, clock: () => 1000, interval() {} });
    const event = (step, completed) => {
      const spec = flow.screens[step];
      return { protocol: 1, seq: 1, id: 'fixture-' + step, phase: spec.phase, step,
        minutes: null, state: spec.state, message: spec.message, completed, actions: spec.actions };
    };
    receive({ data: { ...boot, flow } });
    receive({ data: { type: 'event', event: event('check', ['tools', 'kit', 'create']) } });
    assert.equal(get('journey-count').textContent, '1 of 3 steps done');
    receive({ data: finish });
    click({ target: { closest() { return { type: 'button', dataset: { action: 'finish-connect-' + provider } }; } } });
    assert.equal(sent.at(-1).provider, provider, 'real page click emitted the selected provider');
    receive({ data: frame('finish-reconnect-started') });
    receive({ data: { type: 'event', event: event(provider === 'google' ? 'google' : 'connect-claude', []) } });
    assert.equal(get('journey-count').textContent, '1 of 3 steps done', 'new child sequence accepted without erasing completed preparation');
    assert.doesNotMatch(get('screen').innerHTML, /Checking your saved setup steps/);
    receive({ data: frame('finish-reconnect-unavailable') });
    assert.match(get('screen').innerHTML, /See your Brain in the browser/);
  });
}
test('both finish providers enter the dedicated finished engine before any numbered flow', () => {
  const source = read('source/setup-exe/setup.ps1');
  assert.ok(source.includes('Invoke-FinishedSetupFlow'), 'real shipped finished dispatch reached');
  assert.match(source, /Invoke-FinishedSetupFlow[^\n]*-ConnectGoogle:/);
  assert.doesNotMatch(source, /elseif \(\$env:BRAIN_SETUP_RECONNECT -ceq 'google'\)/);
  assert.match(source, /@\('claude','google','passkey','daily'\)/, 'failure never writes a setup stop note');
});
test('native deliberate pause reaches calm recovery instead of unexpected failure', () => {
  const source = read('source/setup-exe/NativeRecovery.cs');
  assert.ok(source.includes('internal static RecoveryPage For('), 'real native decision reached');
  assert.match(source, /reason == "owner-paused"[\s\S]*?page\.Headline = "Setup is paused"/);
});
test('OneDrive rechecks signed-in roots at picker time and falls back with Documents selected', () => {
  const host = read('source/setup-exe/VisualHost.cs'), detector = read('source/setup-exe/SyncFolders.cs');
  const method = host.slice(host.indexOf('private void PickFolder('), host.indexOf('private bool RecoveryProcessesExited('));
  assert.ok(method.includes('new NativeFolderPanel'), 'real picker creation reached');
  assert.match(method, /SyncFolders\.PickerRoots/);
  assert.match(detector, /setting\(key, "UserEmail"\)/);
  assert.match(host, /OneDrive is not signed in here\. Choose a folder on this computer\./);
  assert.match(host, /SpecialFolder\.MyDocuments/);
  assert.match(host, /tree.SelectedNode = documents/);
});
