'use strict';
// Offline: production reducer/page receiver, source-bound host and kit decisions.
// Native Windows companions execute the C#/PowerShell paths without providers.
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
const id = n => n.toString(16).padStart(32, '0');
const digest = n => n.toString(16).padStart(64, '0');
const run = id(1), lease = id(2), accountId = id(3);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: digest(1),
  catalogue: { promptKeys: ['host.approve', 'passkey.choice', 'google.choice'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed usage costs'] } };
const hello = { v: 2, type: 'hello-ack', run, lease, build: boot.build, catalog: boot.catalog, nextSeq: 1 };
const prompt = (key = 'host.approve', context = { accountId, hostname: 'fixture.invalid', planDigest: digest(2) }, seq = 1) =>
  ({ v: 2, type: 'prompt', run, lease, seq, request: id(seq + 10), key, revision: 1, binding: digest(3), context });
const ready = () => forms.reduce(forms.reduce(forms.initial(), boot), hello);

test('fresh resume re-asks the checked host question without inventing a Paid approval', () => {
  let state = ready();
  assert.equal(state.lease, lease, 'reached a new authenticated control lease');
  assert.equal(state.paid, null);
  state = forms.reduce(state, prompt());
  assert.equal(state.fault, null, 'resumed host question must remain answerable');
  assert.equal(state.pending.key, 'host.approve');
  assert.equal(state.outbox, null, 'displaying the question grants no approval');
  assert.match(forms.render(state, flow.solo), /fixture.invalid/);
  const answer = forms.actionMessage(state, 'approve');
  state = forms.reduce(state, { ...answer, type: 'submit' });
  assert.equal(state.outbox.action, 'approve', 'explicit owner answer reached the real reply path');
  state = forms.reduce(state, { v: 2, type: 'consumed', run, lease, seq: 1,
    request: answer.request, outcome: 'accepted' });
  assert.equal(state.fault, null);
  state = forms.reduce(state, { v: 2, type: 'lease-ready', run, lease, nextSeq: 2 });
  state = forms.reduce(state, prompt('passkey.choice', { hostname: 'fixture.invalid' }, 2));
  assert.equal(state.pending?.key, 'passkey.choice', 'resume reaches the next unfinished question');
  assert.equal(state.paid, null, 'host review did not fabricate a billing confirmation');
});

test('host review retains known-account and protocol checks', () => {
  for (const context of [
    { accountId: id(4), hostname: 'fixture.invalid', planDigest: digest(2) },
    { accountId, hostname: 'https://fixture.invalid', planDigest: digest(2) },
    { accountId, hostname: 'fixture.invalid', planDigest: 'invalid' }
  ]) {
    const base = { ...ready(), paid: { accountId } };
    assert.equal(base.lease, lease, 'authenticated prompt decision reached');
    const state = forms.reduce(base, prompt('host.approve', context));
    assert.equal(state.fault, 'protocol');
    assert.equal(state.outbox, null, 'rejected question cannot approve an operation');
  }
});

test('a cold resumed page can ask Google next without replaying creation or granting access', () => {
  const state = forms.reduce(ready(), prompt('google.choice', { manifestIdentity: digest(4) }));
  assert.equal(state.fault, null);
  assert.equal(state.pending?.key, 'google.choice', 'real resumed question decision reached');
  assert.equal(state.paid, null);
  assert.equal(state.outbox, null);
  assert.match(forms.render(state, flow.solo), /data-action="open"/);
  assert.match(forms.render(state, flow.solo), /data-action="later"/);
});

test('an unverifiable question reaches native recoverable pause once, without echoing its contents', () => {
  const nodes = new Map(), sent = [];
  let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} }, forms,
    webview: { addEventListener(_, callback) { receive = callback; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  receive({ data: hello });
  assert.equal(sent[0].type, 'ui-ready', 'real page boot and transport reached');
  sent.length = 0;
  receive({ data: prompt('host.approve', { accountId, hostname: 'fixture.invalid', planDigest: 'invalid' }) });
  assert.match(get('screen').innerHTML, /Setup paused/, 'reached the real question rejection');
  receive({ data: prompt('host.approve', { accountId, hostname: 'fixture.invalid', planDigest: 'invalid' }) });
  assert.deepEqual(sent, [{ type: 'question-unverified', run }]);
  const host = read('source/setup-exe/VisualHost.cs');
  const action = host.slice(host.indexOf('case "question-unverified":'), host.indexOf('case "collect":'));
  assert.match(action, /ControlJson.Fields\(message, "type", "run"\)/);
  assert.match(action, /Object.Equals\(message\["run"\], onboarding.Run\)/);
  assert.match(action, /Recover\("control-lost"\)/);
  assert.doesNotMatch(action, /Submit\(|SendAsync\(|Process.Start/);
});

test('one Close permits a paused host with exit proof, while every live-work case still pauses', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  const body = host.match(/private bool CanClosePausedSetup\(\)\s*\{([^{}]+)\}/)?.[1];
  assert.ok(body, 'reached production close decision');
  const canClose = new Function('recovering', 'finishedClaudeActive', 'RecoveryProcessesExited', body);
  let calls = 0;
  const exited = () => { calls++; return true; };
  assert.equal(canClose(true, false, exited), true);
  assert.equal(calls, 1, 'real process-exit decision reached');
  assert.equal(canClose(false, false, exited), false);
  assert.equal(canClose(true, true, exited), false);
  assert.equal(canClose(true, false, () => false), false);
  const closing = host.slice(host.indexOf('FormClosing += async'), host.indexOf('public static int Run('));
  assert.ok(closing.indexOf('if (CanClosePausedSetup()) return;') >= 0);
  assert.ok(closing.indexOf('if (CanClosePausedSetup()) return;') < closing.indexOf('ownership.AllowClose()'));
  assert.match(closing, /Recover\("active-close"\)/, 'running work retains safe pausing');
});

test('saved passkey deferral skips only that question; verified enrollment still uses its receipt', () => {
  const file = read('tests/fixtures/engine/steps.ps1');
  const finish = file.slice(file.indexOf('function Finish-VisualCreation {'), file.indexOf('function Invoke-VisualConnectionStep'));
  assert.match(finish, /stage-status' @\{stage='passkey';identity=\$identity;hostname=\$hostname\}/, 'authoritative status decision reached');
  assert.match(finish, /Complete-SetupPasskey \$knownAttempt .* -RecordedSuccess/);
  assert.match(finish, /elseif \(\(Get-PasskeyState \$script:Run\) -cne 'later'\)/);
  assert.match(finish, /Confirm-SetupAction 'host.approve'/);
  assert.match(finish, /Complete-SetupModel \$preference/);
});

test('production flow keeps saved connection and journey checks before reopen or the remaining work', () => {
  const file = read('tests/fixtures/engine/steps.ps1');
  const continuation = file.slice(file.indexOf('function Invoke-NumberedFlow('));
  assert.match(continuation, /stage-status'[\s\S]*stage=\$\(if \(\$number -eq 3\) \{ 'google' \} else \{ 'connection' \}\)/);
  assert.match(continuation, /stage-status' @\{stage='journey';identity=\$script:SetupSavedState.identity\}/);
  assert.match(continuation, /if \(\(Get-SetupField \$known 'status'\) -ceq 'verified'\) \{\s*\$receipt=Invoke-InstallerKitOperation 'reopen'/);
  assert.match(continuation, /else \{\s*\$receipt=Invoke-InstallerKitOperation 'journey'/);
  assert.match(continuation, /Invoke-SetupFinishChecks \$receipt \$script:SetupSavedState.identity/);
});

test('installer hooks accept the exact supplied kit without changing its package pins', () => {
  const hooks = JSON.parse(read('source/setup-exe/engine-hooks.json'));
  const kit = process.env.RESUME_SOURCES_KIT;
  assert.ok(kit, 'explicit packet kit root is required');
  for (const name of ['start.ps1', 'steps.ps1']) {
    const bytes = fs.readFileSync(path.join(kit, name));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), hooks.files[name].sha256, name);
    assert.deepEqual(fs.readFileSync(path.join(root, 'tests/fixtures/engine', name)), bytes);
    let source = bytes.toString('utf8').replace(/\r\n/g, '\n'), reached = 0;
    for (const hook of hooks.files[name].hooks) {
      assert.equal(source.split(hook.anchor).length - 1, hook.count, hook.id);
      source = source.split(hook.anchor).join(hook.kind === 'before' ? hook.code + '\n' + hook.anchor :
        hook.kind === 'after' ? hook.anchor + '\n' + hook.code : hook.code);
      reached++;
    }
    assert.equal(reached, hooks.files[name].hooks.length, 'all ordered overlay decisions reached');
  }
});
