'use strict';
// Offline production renderers/reducer. Native runtime/UIA checks have a Windows companion.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'ui/popup-loops.js'), 'utf8'), context);
global.SetupPopupLoops = context.window.SetupPopupLoops;
global.SetupForms = forms;
const run = '1'.repeat(32), lease = '2'.repeat(32), digest = '3'.repeat(64);
const boot = { type: 'boot', run, build: 'offline-ux-polish', catalog: digest,
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [{ digest, text: 'Reviewed scope' }], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const wire = (type, values) => ({ v: 2, type, run, lease, ...values });
function start() {
  let state = forms.reduce(forms.initial(), { type: 'clock', now: 1000 });
  state = forms.reduce(state, boot);
  state = forms.reduce(state, wire('hello-ack', { build: boot.build, catalog: digest, nextSeq: 1 }));
  assert.equal(state.fault, null);
  assert.equal(state.lease, lease, 'real handshake reached');
  return state;
}
const catalogue = { ...flow.solo, workScreens: flow.workScreens };

test('welcome prompt and rehearsal show only the upcoming Windows publisher example and one calm line', () => {
  const state = forms.reduce(start(), wire('prompt', { seq: 1, request: '4'.repeat(32),
    key: 'setup.welcome', revision: 1, binding: digest, context: { scopeDigest: digest } }));
  assert.equal(state.pending?.key, 'setup.welcome', 'real welcome consent reached');
  const screen = flow.screens.welcome;
  const event = { protocol: 1, seq: 1, id: 'offline-welcome', step: 'welcome', phase: screen.phase,
    minutes: screen.minutes, state: screen.state, message: screen.message,
    completed: screen.previewCompleted, actions: screen.actions };
  assert.equal(app.validate(flow, event), true, 'actual rehearsal boundary reached');
  for (const html of [forms.render(state, catalogue), app.render(flow, event)]) {
    assert.match(html, /data-preview-gallery/);
    assert.match(html, /media\/windows-poster\.png/);
    assert.doesNotMatch(html, /download-warning|media\/ready|may be dangerous|3–17 minutes/);
    assert.match(html, /We’ll guide you through setup, one step at a time\./);
  }
  assert.equal(flow.solo['setup.welcome'].expect, undefined, 'no second welcome paragraph');
  assert.match(forms.render(state, catalogue), /<details[^>]*><summary>Before you start<\/summary>[\s\S]*Plan for 1–2 hours[\s\S]*<\/details>/,
    'planning details remain inside the collapsed disclosure');
  assert.equal(forms.actionMessage(state, 'approve', new Map()).action, 'approve', 'consent stays available');
  assert.equal(state.outbox, null, 'pictures cannot approve setup');
});

test('fresh-PC preparation names the measured range through every tool progress boundary', () => {
  let reached = 0;
  for (const step of ['prepare', 'node', 'git', 'tool-claude']) {
    const state = forms.reduce(start(), { type: 'engine-progress', step, completed: [] });
    assert.equal(state.engineWork?.step, step, 'production progress decision reached');
    assert.match(forms.render(state, catalogue), /Usually 5-40 minutes on a new PC/);
    assert.equal(flow.workScreens[step].maxMinutes, 40);
    reached++;
  }
  assert.equal(reached, 4);
  const fallback = forms.reduce(start(), { type: 'view', run, key: 'prepare', workTick: 1 });
  assert.equal(forms.viewKey(fallback), 'prepare');
  assert.match(forms.render(fallback, catalogue), /Usually 5-40 minutes on a new PC/);
  const setup = forms.reduce(start(), wire('status', { operation: 'setup', state: 'running', reason: 'none', workTick: 1 }));
  assert.equal(setup.work.operation, 'setup', 'real preparation status accepted');
  assert.match(forms.render(setup, catalogue), /Usually 5-40 minutes on a new PC/);
});

test('fresh-PC warning waits strictly past forty minutes and cannot change work completion', () => {
  for (const step of ['git', 'prepare', 'node', 'tool-claude']) {
    let state = forms.reduce(start(), { type: 'engine-progress', step, completed: [] });
    assert.equal(forms.workScreen(state, catalogue).step, step, 'actual timed screen reached');
    for (const minutes of [8, 20, 39, 40]) {
      state = forms.reduce(state, { type: 'clock', now: 1000 + minutes * 60000 });
      const timing = forms.timing(state, catalogue);
      assert.equal(timing.overdue, false, step + ' at ' + minutes);
      assert.doesNotMatch(timing.liveness, /longer than usual|Get help/);
    }
    state = forms.reduce(state, { type: 'clock', now: 1000 + 40 * 60000 + 1 });
    assert.equal(forms.timing(state, catalogue).overdue, true);
    assert.match(forms.timing(state, catalogue).liveness, /taking longer than usual.*Get help/);
    assert.deepEqual(state.workDone, []);
    assert.equal(state.fault, null);
    assert.equal(state.outbox, null);
  }
});

test('native recovery attach path explicitly describes real controls and schedules primary focus', () => {
  const native = fs.readFileSync(path.join(root, 'source/setup-exe/NativeRecovery.cs'), 'utf8');
  const attach = native.slice(native.indexOf('internal static Control AttachPanel('), native.indexOf('internal static void EngineStopped('));
  assert.match(attach, /new RecoveryPagePanel/);
  assert.match(attach, /window.Controls.Add\(pageSurface\)/, 'real recovery attach decision reached');
  for (const role of ['PushButton', 'StaticText', 'Link', 'Text', 'Grouping'])
    assert.ok(native.includes('AccessibleRole.' + role), 'explicit ' + role);
  assert.match(native, /control.AccessibleName = control.Text/);
  assert.match(native, /control.TextChanged \+=/);
  assert.match(attach, /pageSurface.QueuePrimaryFocus\(\)/);
  assert.match(native, /Primary.Focus\(\)/);
  const gate = fs.readFileSync(path.join(root, 'tests/engine-visual-self-test.ps1'), 'utf8');
  assert.match(gate, /'tests\/uxpolish1201-native-self-test.ps1'/);
  assert.match(gate, /UXPOLISH1201_NATIVE_SUITE_FAILED/);
});
