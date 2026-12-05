'use strict';
// Offline: production reducer and page receiver; no browser or external process.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = JSON.parse(read('ui/flow.json'));
const run = '1'.repeat(32), operation = '2'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '3'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'loading', connection: 'loading', google: 'pending', answerReceipt: null };
const message = type => ({ type, operation, provider: 'claude' });
function finished() {
  const state = forms.reduce(forms.reduce(forms.initial(), boot), finish);
  assert.equal(forms.viewKey(state), 'finish', 'reached the real accepted finish receipt');
  return state;
}
function start() {
  const clicked = forms.reduce(finished(), message('finish-reconnect'));
  assert.equal(clicked.outbox.type, 'finish-reconnect', 'reached the actual finish action');
  return forms.reduce(clicked, message('finish-reconnect-started'));
}

test('Connect Claude retains a recoverable finish proof and opens Claude work directly', () => {
  const state = start();
  assert.equal(forms.viewKey(state), 'connect-claude');
  assert.deepEqual(state.finishedConnection.proof, { ...finish, kind: 'finish' });
  assert.equal(state.proof, null, 'the old proof cannot authorize actions during active work');
  assert.equal(forms.actionMessage(state, 'finish-connect-google'), null);
});

for (const fault of [null, 'lost', 'protocol']) {
  test('a failed connection restores the saved finish without fabricating an answer: ' + fault, () => {
    let state = start();
    if (fault) state = forms.reduce(state, { type: 'host-lost' });
    state = forms.reduce(state, message('finish-reconnect-unavailable'));
    assert.equal(forms.viewKey(state), 'finish');
    assert.deepEqual(state.proof, { ...finish, kind: 'finish' });
    assert.equal(state.fault, null);
    assert.equal(state.reconnect, null);
    assert.equal(state.finishedConnection, null);
    assert.equal(state.verifiedAnswer, null);
    const html = forms.render(state, flow.solo);
    assert.match(html, /See your Brain in the browser/);
    assert.match(html, /The first answer check is waiting for Claude/);
    assert.match(html, /Claude did not finish connecting/);
    assert.ok(forms.actionMessage(state, 'finish-connect-claude'), 'retry decision reached');
  });
}

test('a stale connection failure cannot restore another finish operation', () => {
  const state = start();
  const stale = forms.reduce(state, { ...message('finish-reconnect-unavailable'), operation: '9'.repeat(32) });
  assert.equal(stale, state, 'reached operation correlation after connection actually started');
});

test('a new checked product finish replaces the old snapshot; late failures cannot undo it', () => {
  let state = start();
  const next = '4'.repeat(32);
  state = forms.reduce(state, { type: 'operations', run, allowedOperations: [
    { operation: next, view: 'finish', provider: 'brain', mode: 'browser' }] });
  state = forms.reduce(state, { ...finish, operation: next, connection: 'verified' });
  assert.equal(forms.viewKey(state), 'finish');
  assert.equal(state.proof.operation, next);
  assert.equal(state.finishedConnection, null);
  assert.equal(forms.reduce(state, message('finish-reconnect-unavailable')), state);
  assert.equal(state.proof.answerReceipt, null, 'a connection alone is not a checked answer');
});

test('the real page receiver resets event sequencing for direct Claude work', () => {
  const nodes = new Map(), sent = []; let receive, click;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'click') click = fn; } }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  const event = (step, completed) => {
    const spec = flow.screens[step];
    return { protocol: 1, seq: 1, id: 'fixture-' + step, phase: spec.phase, step,
      minutes: null, state: spec.state, message: spec.message, completed, actions: spec.actions };
  };
  receive({ data: { type: 'event', event: event('check', ['tools', 'kit', 'create']) } });
  assert.equal(get('journey-count').textContent, '1 of 3 steps done', 'reached actual checked preparation');
  receive({ data: finish });
  click({ target: { closest() { return { type: 'button', dataset: { action: 'finish-connect-claude' } }; } } });
  assert.equal(sent.at(-1).type, 'finish-reconnect', 'reached production click receiver');
  receive({ data: message('finish-reconnect-started') });
  assert.match(get('screen').innerHTML, /Connecting Claude to your Brain/, 'reached the actual Claude work screen');
  receive({ data: { type: 'event', event: event('connect-claude', []) } });
  assert.equal(get('journey-count').textContent, '1 of 3 steps done', 'a fresh child does not erase finished preparation');
  assert.doesNotMatch(get('screen').innerHTML, /Checking your saved setup steps/);
  receive({ data: message('finish-reconnect-unavailable') });
  assert.match(get('screen').innerHTML, /See your Brain in the browser/);
});

test('the shipped entry point routes finished Claude work before general preparation', () => {
  const script = read('source/setup-exe/setup.ps1');
  assert.match(script, /BRAIN_SETUP_RECONNECT/, 'reached shipped reconnect branch');
  const branch = script.slice(script.indexOf("if ($env:BRAIN_SETUP_RECONNECT -cin @('claude','google','passkey','daily')"),
    script.indexOf('    } else {'));
  assert.ok(branch.length > 0, 'dedicated finished entry is present for both providers');
  assert.match(branch, /Invoke-FinishedSetupFlow/);
  assert.doesNotMatch(branch, /Resume-Preparation|Get-RunResume|& \$steps|Restore-VisualReconnectCreation/);
  assert.match(script, /SETUP-FINISHED\.json/, 'cold resume uses the durable finished record');
});

test('the legacy unavailable marker has a concrete null-revision dependency', () => {
  const observer = read('source/setup-exe/engine-observer.ps1');
  const from = observer.indexOf('function Restore-VisualReconnectCreation');
  const legacy = observer.slice(from, observer.indexOf('function Show-VisualStop', from));
  const call = legacy.indexOf("Invoke-InstallerKitOperation 'creation-status'");
  const restored = legacy.indexOf('$script:SetupSavedChoices=$state.choices');
  assert.ok(from >= 0 && call >= 0 && restored > call, 'reached the actual legacy operation before its choices assignment');
  const kit = read('tests/fixtures/engine/steps.ps1');
  assert.match(kit.slice(0, kit.indexOf('$script:FirstFilesRunner')), /\$script:SetupSavedChoices=\$null/);
  const serializer = kit.slice(kit.indexOf('function Invoke-InstallerKitOperation'), kit.indexOf('function Invoke-VisualSetupFromPlan'));
  assert.match(serializer, /\$settings.input.revision=\$script:SetupSavedChoices.revision/);
  const fixed = kit.slice(kit.indexOf('function Invoke-FinishedSetupFlow'), kit.indexOf('function Invoke-NumberedFlow'));
  assert.ok(fixed.indexOf('$script:SetupSavedChoices=@{revision=$context.revision}') <
    fixed.indexOf("Invoke-InstallerKitOperation 'stage-status'"), 'new lifecycle binds the revision before any product operation');
  assert.doesNotMatch(fixed, /'creation-status'/);
});

test('host connection failure drains its helper and returns to the finish capability', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  assert.match(host, /private async Task StartEngine\(/, 'reached real engine entry');
  assert.match(host, /private bool finishedClaudeActive/);
  assert.match(host, /if \(finishedClaudeActive\) \{[\s\S]*?broker\.Pause\(reason\)/);
  assert.match(host, /if \(\(reconnect == "claude" && failure != null\) \|\| \(reconnect == "google" && failure != null\) \|\| \(reconnect == "passkey" && failure != null\) \|\| \(reconnect == "daily" && failure != null\) \|\| \(reconnect == "refresh" && failure != null\)\)/);
  assert.match(host, /finish-reconnect-unavailable/);
  assert.match(host, /finishedRetrySequence = broker == null \? nextSequence : broker.NextPromptSequence/,
    'an early child-start failure preserves the already-consumed prompt sequence');
});

test('all kit source pins and hook anchors match the candidate bytes', () => {
  const kit = process.env.FINISH_KIT_ROOT || path.join(root, 'tests/fixtures/engine');
  const plan = JSON.parse(read('source/setup-exe/engine-hooks.json'));
  let reached = 0;
  for (const name of ['start.ps1', 'steps.ps1']) {
    const bytes = fs.readFileSync(path.join(kit, name));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), plan.files[name].sha256, name);
    let text = bytes.toString('utf8').replace(/\r\n/g, '\n');
    for (const hook of plan.files[name].hooks) {
      assert.equal(text.split(hook.anchor).length - 1, hook.count, hook.id);
      text = text.split(hook.anchor).join(hook.kind === 'before' ? hook.code + '\n' + hook.anchor :
        hook.kind === 'after' ? hook.anchor + '\n' + hook.code : hook.code);
      reached++;
    }
  }
  assert.ok(reached > 20, 'reached all real kit hook decision points');
});
