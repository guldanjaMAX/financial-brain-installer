'use strict';
// Offline source contracts for PowerShell/C#; the page receiver runs unchanged.
// The Windows companion executes the actual overlaid validator and marker reader.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const flow = JSON.parse(read('ui/flow.json'));
const app = require(path.join(root, 'ui/app.js'));
const forms = require(path.join(root, 'ui/setup-forms.js'));

function overlaidStart() {
  const spec = JSON.parse(read('source/setup-exe/engine-hooks.json')).files['start.ps1'];
  const bytes = fs.readFileSync(path.join(root, 'tests/fixtures/engine/start.ps1'));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), spec.sha256);
  let text = bytes.toString('utf8').replace(/\r\n/g, '\n');
  let reached = 0;
  for (const hook of spec.hooks) {
    assert.equal(text.split(hook.anchor).length - 1, hook.count, hook.id);
    const replacement = hook.kind === 'before' ? hook.code + '\n' + hook.anchor :
      hook.kind === 'after' ? hook.anchor + '\n' + hook.code : hook.code;
    text = text.split(hook.anchor).join(replacement);
    reached++;
  }
  assert.ok(reached >= 5, 'reached all pinned start-script hooks');
  return text.slice(text.indexOf('function Get-RunResume('), text.indexOf('function Test-ExpandedPackage('));
}

test('visual passkey resume depends on validated creation while standalone still requires smoke', () => {
  const validator = overlaidStart();
  const proof = validator.indexOf("foreach ($name in @('CREATE-DONE.txt','SMOKE-DONE.txt'))");
  const choice = validator.indexOf('$passkeyState = Get-PasskeyState $Folder');
  assert.ok(proof >= 0 && choice > proof, 'reached real creation/smoke validation before the passkey decision');
  assert.match(validator.slice(proof, choice), /Get-Content -LiteralPath \$path -Raw\) -cne 'This stage returned exit zero; live acceptance is separate\.'/);
  const gate = validator.slice(choice, validator.indexOf('$last = $passkeyState'));
  assert.match(gate, /if \(\$env:BRAIN_SETUP_SESSION\) \{\s*\$last=Test-Path -LiteralPath \(Join-Path \$Folder 'CREATE-DONE.txt'\) -PathType Leaf\s*\}/,
    'the live flow must accept its validated creation marker before deferred smoke');
  assert.match(gate, /if \(\$passkeyState -cne 'pending' -and -not \$last\) \{ throw 'RUN_FOLDER_EXISTS' \}/);
  assert.match(validator, /if \(-not \$last -or -not \(Test-Path -LiteralPath \$answerChoice -PathType Leaf\)/);
});

const run = '1'.repeat(32);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: '2'.repeat(64),
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed usage costs'] } };
function page() {
  const nodes = new Map(), sent = [];
  let receive, deliveries = 0;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} }, forms,
    webview: { addEventListener(_, callback) { receive = callback; }, postMessage(message) { sent.push(message); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  const deliver = data => { deliveries++; receive({ data }); };
  deliver({ ...boot, flow });
  assert.match(get('screen').innerHTML, /Opening Setup/, 'reached the real boot receiver');
  assert.equal(sent[0].type, 'ui-ready');
  sent.length = 0;
  return { get, deliver, sent, decisions: () => deliveries };
}
const saved = completed => ({ type: 'saved-progress', run, completed });
function event(step, seq, completed) {
  const screen = flow.screens[step];
  return { type: 'event', event: { protocol: 1, seq, id: 'fixture-' + seq, phase: screen.phase,
    step, minutes: screen.minutes, state: screen.state, message: screen.message, completed, actions: screen.actions } };
}

test('Try again shows checked preparation and does not grant an approval or finish pending steps', () => {
  const p = page();
  p.deliver(saved(['tools', 'kit']));
  assert.equal(p.decisions(), 2, 'saved-state display decision was reached');
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done');
  assert.match(p.get('screen').innerHTML, /Opening Setup/);
  assert.deepEqual(p.sent, [], 'saved progress cannot authorize a step');
  p.deliver(event('resume-review', 1, []));
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done', 'fresh engine sequence cannot reset checked preparation');
  p.deliver(event('google', 2, ['tools', 'kit', 'create']));
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done', 'missing Google/Claude still pending');
});

test('saved connection markers never stand in for a checked first answer', () => {
  const p = page();
  p.deliver(saved(flow.steps.map(step => step.id)));
  assert.equal(p.decisions(), 2);
  assert.equal(p.get('journey-count').textContent, '2 of 3 steps done');
  assert.deepEqual(p.sent, []);
});

test('saved display does not relax event sequence or completion validation', () => {
  const p = page();
  p.deliver(saved(['tools', 'kit']));
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done', 'reached accepted saved progress before adversarial events');
  p.deliver(event('resume-review', 2, [])); // Must start at one.
  p.deliver(event('google', 1, ['tools', 'kit', 'create', 'google']));
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done');
  p.deliver(event('connect-claude', 2, flow.steps.map(step => step.id)));
  assert.equal(p.get('journey-count').textContent, '2 of 3 steps done');
  p.deliver(event('resume-review', 3, [])); // Completion regression is rejected.
  assert.equal(p.decisions(), 6, 'reached both invalid-event decisions and green controls');
  assert.equal(p.get('journey-count').textContent, '2 of 3 steps done');
});

test('an approved in-page retry starts a fresh engine sequence while keeping checked display progress', () => {
  const p = page();
  p.deliver(saved(['tools', 'kit']));
  p.deliver(event('check', 1, ['tools', 'kit', 'create']));
  assert.ok(p.get('screen').innerHTML.includes(app.escape(flow.workScreens.check.title)), 'reached the first engine attempt');
  p.deliver(saved(['tools', 'kit'])); // Host has cleared the drained engine before restarting it.
  p.deliver(event('resume-review', 1, []));
  assert.equal(p.decisions(), 5, 'reached both attempt boundaries and fresh sequence one');
  assert.ok(p.get('screen').innerHTML.includes(app.escape(flow.workScreens['resume-review'].title)), 'real resume work title is shown');
  assert.equal(p.get('journey-count').textContent, '1 of 3 steps done');
  assert.deepEqual(p.sent, []);
});

for (const bad of [ { ...saved(['tools', 'kit']), run: '9'.repeat(32) },
  saved(['tools', 'kit', 'unknown']), saved(['tools', 'kit', 'kit']),
  { ...saved(['tools', 'kit']), approval: true }, saved('tools') ]) {
  test('malformed saved progress cannot count or authorize completion: ' + JSON.stringify(bad), () => {
    const p = page();
    p.deliver(bad);
    assert.equal(p.decisions(), 2, 'reached malformed-message receiver');
    assert.equal(p.get('journey-count').textContent, '0 of 3 steps done');
    assert.match(p.get('screen').innerHTML, /Setup paused/);
    assert.deepEqual(p.sent, []);
  });
}

test('host supplies display-only checked markers at opening and at an approved in-page retry', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  assert.match(host, /onboarding\.Boot\(flow, catalogue, contract\)/, 'reached live boot producer');
  assert.match(host, /if \(!fixtureOnly\) SendSavedProgress\(\);/);
  assert.match(host, /type = "saved-progress", run = onboarding\.Run,\s*completed = NativeSetupProgress\.CompletedSteps/);
  const retry = host.slice(host.indexOf('private async void RetrySetup()'), host.indexOf('private void Dispatch('));
  assert.match(retry, /web\.Show\(\);\s*SendSavedProgress\(\);\s*ownership\.Ready\(\)/);
  const reader = read('source/setup-exe/NativeRecovery.cs');
  assert.match(reader, /internal static string\[\] CompletedSteps\(string local\)/);
  assert.match(reader, /Marker\(run, "SMOKE-DONE.txt", Completed\)/, 'a creation marker alone cannot claim the public note check');
});
