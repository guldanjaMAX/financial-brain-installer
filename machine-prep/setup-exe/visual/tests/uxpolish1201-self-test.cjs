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

test('welcome prompt and rehearsal show one calm line and no Windows picture', () => {
  const state = forms.reduce(start(), wire('prompt', { seq: 1, request: '4'.repeat(32),
    key: 'setup.welcome', revision: 1, binding: digest, context: { scopeDigest: digest } }));
  assert.equal(state.pending?.key, 'setup.welcome', 'real welcome consent reached');
  const screen = flow.screens.welcome;
  const event = { protocol: 1, seq: 1, id: 'offline-welcome', step: 'welcome', phase: screen.phase,
    minutes: screen.minutes, state: screen.state, message: screen.message,
    completed: screen.previewCompleted, actions: screen.actions };
  assert.equal(app.validate(flow, event), true, 'actual rehearsal boundary reached');
  for (const html of [forms.render(state, catalogue), app.render(flow, event)]) {
    assert.doesNotMatch(html, /data-preview-gallery/, 'the Windows picture waits for the step before the real prompt');
    assert.doesNotMatch(html, /media\/windows-poster\.png|See the Windows prompt/);
    assert.doesNotMatch(html, /download-warning|media\/ready|may be dangerous|3–17 minutes/);
    assert.match(html, /About 40 minutes total/);
    assert.doesNotMatch(html, /first 8 minutes|welcome-instruction/);
  }
  assert.equal(flow.solo['setup.welcome'].expect, undefined, 'no second welcome paragraph');
  assert.match(forms.render(state, catalogue), /<details[^>]*><summary>Before you start<\/summary>[\s\S]*Plan for 1–2 hours[\s\S]*<\/details>/,
    'planning details remain inside the collapsed disclosure');
  assert.equal(forms.actionMessage(state, 'approve', new Map()).action, 'approve', 'consent stays available');
  assert.equal(state.outbox, null, 'pictures cannot approve setup');
});

test('the Windows picture and one calm line appear on the step right before the real Windows prompt', () => {
  // 18q (founder item 7): the headline says Windows will ask; the one line names the tool and says Click Yes.
  const line = /Click Yes on the Windows box to install Node\.js, the free tool your Brain runs on\./;
  const checked = forms.reduce({ ...start(), boot: { ...boot, catalogue: { ...boot.catalogue, promptKeys: ['setup.welcome', 'windows.ready'] } } },
    wire('prompt', { seq: 1, request: '5'.repeat(32), key: 'windows.ready', revision: 1, binding: digest, context: { tool: 'node', publisherVerified: true } }));
  assert.equal(checked.pending?.key, 'windows.ready', 'real Windows-ready prompt reached');
  const html = forms.render(checked, catalogue);
  assert.match(html, /data-preview-gallery/);
  assert.match(html, /<img alt="[^"]+" src="media\/windows-poster\.png"/);
  assert.match(html, line);
  assert.equal((html.match(/data-preview-gallery/g) || []).length, 1, 'one still picture, no second gallery beside it');
  const unchecked = forms.reduce({ ...start(), boot: { ...boot, catalogue: { ...boot.catalogue, promptKeys: ['setup.welcome', 'windows.ready'] } } },
    wire('prompt', { seq: 1, request: '6'.repeat(32), key: 'windows.ready', revision: 1, binding: digest, context: { tool: 'git', publisherVerified: false } }));
  assert.equal(unchecked.pending?.key, 'windows.ready');
  assert.doesNotMatch(forms.render(unchecked, catalogue), line, 'never says Click Yes before the publisher is checked');
  const screen = flow.screens.ready;
  const event = { protocol: 1, seq: 1, id: 'offline-ready', step: 'ready', phase: screen.phase, minutes: screen.minutes,
    state: screen.state, message: screen.message, completed: screen.previewCompleted, actions: screen.actions };
  assert.equal(app.validate(flow, event), true, 'rehearsal Windows-ready boundary reached');
  const rehearsal = app.render(flow, event);
  assert.match(rehearsal, /media\/windows-poster\.png/);
  assert.match(rehearsal, line);
});

test('fresh-PC preparation names the measured range through every tool progress boundary', () => {
  let reached = 0;
  for (const step of ['prepare', 'node', 'git', 'tool-claude']) {
    const state = forms.reduce(start(), { type: 'engine-progress', step, completed: [] });
    assert.equal(state.engineWork?.step, step, 'production progress decision reached');
    assert.match(forms.render(state, catalogue), /Usually 5-20 minutes on a new PC/);
    assert.equal(flow.workScreens[step].maxMinutes, 20);
    reached++;
  }
  assert.equal(reached, 4);
  const fallback = forms.reduce(start(), { type: 'view', run, key: 'prepare', workTick: 1 });
  assert.equal(forms.viewKey(fallback), 'prepare');
  assert.match(forms.render(fallback, catalogue), /Usually 5-20 minutes on a new PC/);
  const setup = forms.reduce(start(), wire('status', { operation: 'setup', state: 'running', reason: 'none', workTick: 1 }));
  assert.equal(setup.work.operation, 'setup', 'real preparation status accepted');
  assert.match(forms.render(setup, catalogue), /Usually 5-20 minutes on a new PC/);
});

test('fresh-PC warning waits strictly past twenty minutes and cannot change work completion', () => {
  for (const step of ['git', 'prepare', 'node', 'tool-claude']) {
    let state = forms.reduce(start(), { type: 'engine-progress', step, completed: [] });
    assert.equal(forms.workScreen(state, catalogue).step, step, 'actual timed screen reached');
    for (const minutes of [8, 15, 19, 20]) {
      state = forms.reduce(state, { type: 'clock', now: 1000 + minutes * 60000 });
      const timing = forms.timing(state, catalogue);
      assert.equal(timing.overdue, false, step + ' at ' + minutes);
      assert.doesNotMatch(timing.liveness, /longer than usual|Get help/);
    }
    state = forms.reduce(state, { type: 'clock', now: 1000 + 20 * 60000 + 1 });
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

test('one slim progress bar replaces the named stages and reads 100% only on a checked finish', () => {
  const html = fs.readFileSync(path.join(root, 'ui/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'ui/app.css'), 'utf8');
  assert.match(html, /id="setup-bar" role="progressbar" aria-label="Setup progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"/);
  assert.match(css, /\.setup-progress > \.phases, \.setup-progress > \.journey \{ display: none; \}/, 'stage names and step counter are not shown');
  const percent = (key, completed, mode = 'preview') => app.progressPercent(flow, { completed }, key, null, mode);
  const welcome = percent('welcome', []);
  assert.ok(welcome > 0 && welcome <= 5, 'welcome starts near zero');
  const mid = percent('google-wait', ['tools', 'kit', 'create']);
  assert.ok(mid > 40 && mid < 95, 'mid-install shows real movement');
  const all = flow.steps.map(step => step.id);
  assert.ok(percent('walk-away', all) < 100, 'loading records is not finished');
  assert.equal(percent('done', flow.screens.done.previewCompleted), 100, 'checked finish reads 100%');
  assert.ok(app.progressPercent(flow, { completed: all }, 'finish', {}, 'joined') < 100, 'an unchecked live finish never reads 100%');
});
