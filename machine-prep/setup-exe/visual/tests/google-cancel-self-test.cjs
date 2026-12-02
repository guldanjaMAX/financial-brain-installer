'use strict';
// Offline: execute the shipped page reducer; native/PowerShell assertions are
// wiring contracts. google-cancel-native-self-test.ps1 runs the real broker,
// process handles and PowerShell wrapper on Windows, without a browser.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const broker = read('source/setup-exe/SetupBroker.cs');
const control = read('source/setup-exe/setup-control.ps1');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = JSON.parse(read('ui/flow.json'));
const id = c => c.repeat(32), digest = c => c.repeat(64);
const run = id('1'), lease = id('2'), operation = id('3'), request = id('4');

function waiting() {
  let state = forms.reduce(forms.initial(), { type: 'boot', run, build: 'fixture-build', catalog: digest('5'),
    catalogue: { promptKeys: ['google.choice'], disclosures: [], doctorStates: [], reasons: [] },
    allowedOperations: [{ operation, provider: 'google', view: 'google', mode: 'browser' }],
    readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
      helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Fixture cost'] } });
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, build: 'fixture-build', catalog: digest('5'), lease, nextSeq: 1 });
  state = forms.reduce(state, { type: 'view', run, key: 'google-open', workTick: 100 });
  state = forms.reduce(state, { v: 2, type: 'operation-open', run, lease, seq: 1, request, operation,
    provider: 'google', binding: digest('6'), mode: 'browser' });
  assert.equal(state.fault, null);
  assert.equal(state.operation.operation, operation, 'the real Google wait decision was reached');
  return state;
}
const cancelled = { v: 2, type: 'operation-result', run, lease, request, operation,
  binding: digest('6'), result: 'cancelled', reason: 'cancelled' };

test('Google cancel bypasses the unresponsive producer consumed wait only after stopping the owned child', () => {
  const method = broker.slice(broker.indexOf('private async Task<Task<Dictionary<string, object>>> RunOperation('),
    broker.indexOf('private string passkeyBinding'));
  assert.ok(method.includes('resultTask = provider.OpenAsync(request)'), 'real operation path reached');
  const cancel = method.indexOf('await CancelGoogleChild(owner, request, result)');
  assert.ok(cancel >= 0, 'Google cancellation must stop and return the producer instead of waiting 15 minutes');
  assert.ok(cancel < method.indexOf('await ReadConsumed('));
  assert.match(method.slice(0, cancel), /request.Provider == "google" && result.Result == "cancelled" && productProof != null/);
  const stop = broker.slice(broker.indexOf('private async Task CancelGoogleChild('), broker.indexOf('private async Task<Task<Dictionary<string, object>>> RunOperation('));
  assert.match(stop, /owner.Producer.Role == "cli"/);
  assert.match(stop, /parent.Role == "kit"/);
  assert.match(stop, /child.ParentPid == parent.Identity.Pid/);
  assert.ok(stop.indexOf('child.StopOwned()') < stop.indexOf('next = parent'));
  assert.ok(stop.indexOf('Project(result.Frame)') < stop.indexOf('next = parent'), 'cancel is projected before any new lease');
  assert.match(stop, /operation = wranglerCallback = null/);
  assert.match(stop, /active = null/);
  assert.match(stop, /\+\+sequence/);
});

test('termination verifies the saved creation identity on the same handle used to stop and await', () => {
  const identity = broker.slice(0, broker.indexOf('internal static class ControlJson'));
  const stop = identity.slice(identity.indexOf('internal void StopOwned()'));
  assert.match(stop, /Matches\(Read\(Pid, process.DangerousGetHandle\(\)\)\)/);
  assert.match(stop, /TerminateProcess\(process, 1223\)/);
  assert.match(stop, /WaitForSingleObject\(process, 3000\)/);
  assert.ok(stop.indexOf('Matches(Read(') < stop.indexOf('TerminateProcess(process'));
  assert.doesNotMatch(stop, /GetProcessesByName|taskkill|Stop-Process/);
});

test('only an authenticated, matching cancellation receipt retries the child; exit code is not consent', () => {
  assert.ok(control.includes('function Invoke-SetupControlChild('), 'the real child wrapper exists');
  assert.match(control, /\$hello.type -ceq 'producer-cancelled'/);
  assert.match(control, /\$hello.pid -ne \$CancelledChild/);
  assert.match(control, /\$hello.provider -cne 'google'/);
  assert.match(control, /\$wire=Get-SetupWire \$child.Id/);
  assert.match(control, /if \(\$wire.cancelledChild\) \{ continue \}/);
  assert.ok(control.indexOf("$hello.type -ceq 'producer-cancelled'") < control.indexOf("$script:SetupWire=@{"));
});

test('cancelled Google returns to enabled Try again / Connect Google later without success proof', () => {
  let state = waiting();
  state = forms.reduce(state, { type: 'provider-control', operation, request, binding: digest('6'), action: 'cancel' });
  assert.equal(state.outbox.action, 'cancel', 'cancel decision was sent');
  state = forms.reduce(state, cancelled);
  assert.equal(state.operation, null);
  assert.equal(state.proof, null);
  state = forms.reduce(state, { v: 2, type: 'hello-ack', run, build: 'fixture-build', catalog: digest('5'), lease: id('7'), nextSeq: 2 });
  state = forms.reduce(state, { v: 2, type: 'prompt', run, lease: id('7'), seq: 2, request: id('8'),
    key: 'google.choice', revision: 1, binding: digest('9'), context: { manifestIdentity: digest('a') } });
  assert.equal(state.fault, null);
  assert.equal(state.pending.key, 'google.choice', 'the retry choice was reached');
  const html = forms.render(state, flow.solo);
  assert.match(html, /Google sign-in was cancelled/);
  assert.match(html, /data-action="open"[^>]*>Try again<\/button>/);
  assert.match(html, /data-action="later"[^>]*>Connect Google later<\/button>/);
  assert.doesNotMatch(html, /data-action="(?:open|later)"[^>]* disabled|Google is connected|lost track|stop safely/);
  for (const action of ['open', 'later']) {
    const { context, ...pending } = state.pending;
    const reply = forms.reduce(state, { ...pending, type: 'submit', action, value: null });
    assert.equal(reply.outbox.type, 'reply');
    assert.equal(reply.outbox.action, action);
    assert.equal(reply.proof, null);
  }
});

test('late success for a cancelled operation cannot create a connection proof', () => {
  let state = forms.reduce(waiting(), cancelled);
  state = forms.reduce(state, { ...cancelled, result: 'verified', reason: 'none' });
  assert.equal(state.operation, null);
  assert.equal(state.proof, null);
  assert.notEqual(state.view, 'foreground-return');
});
