import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { calibrationVerdict, decide, screenTitle, oauthVerdict, resumeVerdict, screenStalled, summarize, finalize } from './policy.mjs';

const element = (type, name, extra = {}) => ({ type, name, enabled: true, offscreen: false, ...extra });
const snap = (title, elements = []) => ({ elements: [element('Text', title, { id: 'screen-title' }), ...elements] });
const button = name => element('Button', name);
const state = { brainName: 'Visual rehearsal', slug: 'visual-rehearsal-123', folderName: 'VisualE2ESynthetic', folderPicked: false };

test('real catalogue titles drive approvals; no generic Continue across unknown screens', () => {
  const flow = JSON.parse(readFileSync(new URL('../ui/flow.json', import.meta.url)));
  for (const key of ['setup.welcome', 'choices.review']) {
    const view = flow.solo[key];
    const name = view.actions.approve;
    const action = decide(snap(view.title, [button(name)]), state);
    // A non-empty approved action proves the decision point was reached.
    assert.equal(action.kind, 'click');
    assert.equal(action.name, name);
  }
  assert.equal(decide(snap('Unexpected approval', [button('Continue')]), state).kind, 'wait');
  assert.equal(decide(snap('Create your Brain here?', [button('Create my Brain')]), state).kind, 'blocked');
});

test('choices use real accessible controls and cannot skip the synthetic folder', () => {
  const base = [element('Edit', 'Brain name', { id: 'displayName', value: state.brainName }),
    element('Edit', 'Short name', { id: 'slug', value: state.slug }),
    element('RadioButton', 'Use a folder', { selected: true }),
    element('RadioButton', 'No', { selected: true }),
    element('RadioButton', 'Claude by Anthropic (recommended)', { selected: true }),
    button('Choose folder'), button('Review choices')];
  assert.equal(decide(snap('Choose your options', base), state).name, 'Choose folder');
  const picked = { ...state, folderPicked: true };
  const missing = decide(snap('Choose your options', base), picked);
  assert.equal(missing.kind, 'wait', 'native folder confirmation must be acknowledged in the page before continuing');
  assert.equal(missing.reason, 'SYNTHETIC_FOLDER_NOT_VISIBLE');
  const ready = decide(snap('Choose your options', [...base, element('Text', state.folderName)]), picked);
  assert.equal(ready.name, 'Review choices');
  const notSelected = base.map(e => e.name === 'No' ? { ...e, selected: false } : e);
  assert.equal(decide(snap('Choose your options', notSelected), state).kind, 'select');
});

test('Cloudflare stop requires enabled real button; Claude tool and passkey can defer without sign-in', () => {
  const ready = decide(snap('Sign in to Cloudflare', [button('Sign in to Cloudflare')]), state);
  assert.equal(ready.kind, 'stop');
  assert.equal(ready.index, 1);
  assert.equal(decide(snap('Sign in to Cloudflare', [element('Button', 'Sign in to Cloudflare', { enabled: false })]), state).kind, 'wait');
  assert.equal(decide(snap('Claude not connected yet', [button('Connect Claude'), button('Continue without it')]), state).name, 'Continue without it');
  assert.equal(decide(snap('Choose how to sign in', [button('Create passkey'), button('Set up later')]), state).name, 'Set up later');
  assert.equal(decide(snap('Set up Claude by Anthropic', [button('Open secure key setup')]), state).kind, 'blocked');
});

test('title extraction handles native panels and missing HTML AutomationId', () => {
  assert.equal(screenTitle({ elements: [element('Text', 'Set up your Brain')] }), 'Set up your Brain');
  assert.equal(screenTitle({ elements: [element('Text', 'Choose one folder'), element('Tree', 'Folders')] }), 'Choose one folder');
  assert.equal(screenTitle({ elements: [element('Text', 'Setup needs attention')] }), 'Setup needs attention');
  assert.equal(screenTitle({ elements: [] }), 'Waiting for accessible Setup screen');
  assert.equal(screenTitle({ elements: [element('Text', 'Choose your options', { id: 'screen-title', offscreen: true })] }), 'Choose your options');
});

test('off-screen controls are revealed by native scrolling, without losing the screen timer', () => {
  const action = decide(snap('Set up your Brain', [element('Button', 'Start setup', { offscreen: true })]), state);
  assert.equal(action.kind, 'click');
  assert.equal(action.index, 1);
  const windows = readFileSync(new URL('./windows.ps1', import.meta.url), 'utf8');
  assert.match(windows, /Reveal-SetupElement \$element/);
  assert.match(windows, /ScrollItemPattern/);
});

test('OAuth proof rejects unrelated browsers, WebView, old process evidence and wrong hosts', () => {
  const browser = { pid: 40, created: '2026-01-01T00:00:01Z', name: 'msedge.exe', oauthUrl: 'https://dash.cloudflare.com/oauth2/auth' };
  const sample = processes => ({ elapsedMs: 30000, processes, listeners: [{ pid: 90, address: '127.0.0.1', port: 8976 }] });
  assert.equal(oauthVerdict({ clickAttempted: true, baseline: [], samples: [sample([browser])] }).status, 'PASS');
  for (const bad of [
    { ...browser, name: 'msedgewebview2.exe' }, { ...browser, oauthUrl: null },
    { ...browser, oauthUrl: 'https://dash.cloudflare.com.evil.invalid/oauth' },
    { ...browser, oauthUrl: 'https://evil.invalid/?next=https://dash.cloudflare.com/oauth' },
    { ...browser, oauthUrl: 'https://dash.cloudflare.com/' },
  ]) {
    const result = oauthVerdict({ clickAttempted: true, baseline: [], samples: [sample([bad])] });
    assert.equal(result.processesExamined, 1, 'negative must reach URL/process predicate');
    assert.equal(result.status, 'FAIL');
  }
  assert.equal(oauthVerdict({ clickAttempted: true, baseline: [browser], samples: [sample([browser])] }).status, 'FAIL');
  assert.equal(oauthVerdict({ clickAttempted: true, baseline: [{ ...browser, created: 'older' }], samples: [sample([browser])] }).status, 'PASS', 'PID reuse must compare creation time too');
  assert.equal(oauthVerdict({ clickAttempted: false, baseline: [], samples: [sample([browser])] }).status, 'FAIL');
  assert.equal(oauthVerdict({ clickAttempted: true, baseline: [], samples: [{ ...sample([browser]), elapsedMs: 1000 }] }).status, 'FAIL', 'full 30 second observation required');
});

test('120 seconds is measured per title, not reset by progress text or repeated clicks', () => {
  assert.equal(screenStalled({ enteredMs: 5000 }, 125000), false);
  assert.equal(screenStalled({ enteredMs: 5000 }, 125001), true);
  assert.equal(screenStalled({ enteredMs: 5000, actionMs: 124900 }, 125001), true);
});

test('resume cannot pass by replaying onboarding, remaining in old process or accepting a different screen', () => {
  const good = { closed: true, oldPid: 10, newPid: 20, expectedTitle: 'Sign in to Cloudflare', actualTitle: 'Sign in to Cloudflare', actionable: true, observed: true };
  assert.equal(resumeVerdict(good).status, 'PASS');
  for (const delta of [{ closed: false }, { newPid: 10 }, { actualTitle: 'Set up your Brain' }, { actualTitle: 'Setup needs attention' }, { actionable: false }, { observed: false }]) {
    const result = resumeVerdict({ ...good, ...delta });
    assert.equal(result.checked, true);
    assert.equal(result.status, 'FAIL');
  }
});

test('partial run and missing calibration can never become an overall PASS', () => {
  const events = [{ type: 'screen', atMs: 100, title: 'Set up your Brain', window: 'screenshots/001-window.png', page: 'screenshots/001-page.png' },
    { type: 'screen', atMs: 1100, title: 'Choose your options' },
    { type: 'end', atMs: 1600 }];
  const report = summarize(events);
  assert.equal(report.status, 'FAIL');
  assert.equal(report.screens[0].seconds, 1);
  assert.equal(report.screens[1].seconds, 0.5);
  assert.equal(report.cloudflare.status, 'NOT_REACHED');
  assert.equal(summarize([...events, { type: 'oauth', result: { status: 'PASS' } }, { type: 'resume', result: { status: 'FAIL' } }, { type: 'complete' }]).status, 'FAIL');
});

test('the production policy CLI enforces screen timeout and exact resume verdict', () => {
  const root = mkdtempSync(join(tmpdir(), 'visual-e2e-policy-'));
  try {
    const snapshot = join(root, 'snapshot.json'), saved = join(root, 'state.json');
    writeFileSync(snapshot, JSON.stringify(snap('Preparing this PC')));
    writeFileSync(saved, JSON.stringify({ ...state, lastTitle: 'Preparing this PC', enteredMs: 100, nowMs: 120101 }));
    const cli = (command, ...args) => {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./policy.mjs', import.meta.url)), command, ...args],
        { encoding: 'utf8', env: { ...Object.fromEntries(['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT']
          .filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]])),
          HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, BRAIN_NO_WRANGLER_LOGIN: '1' } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const stalled = cli('decide', snapshot, saved);
    assert.equal(stalled.title, 'Preparing this PC');
    assert.equal(stalled.stalled, true);
    assert.equal(stalled.action.kind, 'wait');
    writeFileSync(saved, JSON.stringify({ closed: true, oldPid: 1, newPid: 2, expectedTitle: 'Sign in to Cloudflare', actualTitle: 'Set up your Brain', observed: true, actionable: false }));
    assert.equal(cli('resume', saved).status, 'FAIL');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('finalization preserves partial evidence and fails if required artifacts are missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'visual-e2e-artifacts-'));
  try {
    const events = [{ type: 'screen', atMs: 0, title: 'Sign in to Cloudflare', window: 'screenshots/001-window.png', page: 'screenshots/001-page.png' },
      { type: 'oauth', atMs: 30000, result: { status: 'PASS' } }, { type: 'resume', atMs: 31000, result: { status: 'PASS' } },
      { type: 'complete', atMs: 31000 }, { type: 'end', atMs: 31500 }];
    writeFileSync(join(root, 'events.ndjson'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const report = finalize(root);
    assert.equal(report.screens.length, 1);
    assert.equal(report.status, 'FAIL');
    assert.ok(report.failures.includes('E2E_MISSING_ARTIFACT:video.mp4'));
    assert.ok(existsSync(join(root, 'SUMMARY.md')));
    assert.ok(existsSync(join(root, 'timings.json')));
    writeFileSync(join(root, 'events.ndjson'), JSON.stringify(events[0]) + '\n{"type":');
    const partial = finalize(root);
    assert.equal(partial.screens.length, 1);
    assert.ok(partial.failures.includes('E2E_PARTIAL_OR_INVALID_EVENT_RECORD'));
    assert.equal(partial.status, 'FAIL');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('green finalization requires calibrated standard identity, all captures and a sign-in-screen stop', () => {
  const root = mkdtempSync(join(tmpdir(), 'visual-e2e-green-'));
  try {
    mkdirSync(join(root, 'screenshots')); mkdirSync(join(root, 'logs'));
    // Only file-contract validation is exercised here. Native screenshot and
    // video validity are separately checked in the Windows capture process.
    const png = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    png.writeUInt32BE(100, 16); png.writeUInt32BE(100, 20);
    for (const name of ['contact-sheet.png', 'screenshots/001-window.png', 'screenshots/001-page.png']) writeFileSync(join(root, name), png);
    for (const name of ['video.mp4', 'video-probe.json', 'build.json', 'logs/inventory.json', 'oauth-evidence.json', 'resume-evidence.json', 'stop-evidence.json']) writeFileSync(join(root, name), '{}');
    const after = Buffer.concat([png, Buffer.from([1])]);
    writeFileSync(join(root, 'screenshots/calibration-before-button.png'), png);
    writeFileSync(join(root, 'screenshots/calibration-after-button.png'), after);
    const calibration = {
      expectedSid: 'S-1-5-21-100-200-300-1001', sid: 'S-1-5-21-100-200-300-1001',
      integrityRid: 8192, administrator: false, session: 1, expectedSession: 1,
      station: 'WinSta0', desktop: 'Default', inputDesktop: 'Default',
      nonce: 'synthetic', beforeName: 'Before synthetic', afterName: 'After synthetic', invokeCount: 1, readbackCount: 2,
      beforeMs: 100, invokedMs: 200, afterMs: 300, beforeColor: true, afterColor: true,
      beforeHash: createHash('sha256').update(png).digest('hex'), afterHash: createHash('sha256').update(after).digest('hex'),
      driverPid: 10, windowPid: 12,
    };
    writeFileSync(join(root, 'calibration.json'), JSON.stringify(calibration));
    writeFileSync(join(root, 'desktop-token.json'), JSON.stringify(calibration));
    const setup = { sid: calibration.sid, integrityRid: 8192, session: 1, pid: 20 };
    writeFileSync(join(root, 'setup-token.json'), JSON.stringify(setup));
    const events = [{ type: 'calibration', atMs: 0, result: calibrationVerdict(calibration) }, { type: 'launch', atMs: 0, pid: 20 }, { type: 'screen', atMs: 0, title: 'Sign in to Cloudflare', window: 'screenshots/001-window.png', page: 'screenshots/001-page.png' },
      { type: 'stop', atMs: 30000, result: { status: 'PASS', title: 'Sign in to Cloudflare', buttonEnabled: true, buttonVisible: true, clickAttempted: false, setupPid: 20 } },
      { type: 'complete', atMs: 31000 }, { type: 'end', atMs: 31500 }];
    writeFileSync(join(root, 'events.ndjson'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    writeFileSync(join(root, 'stop-evidence.json'), JSON.stringify(events.find(e => e.type === 'stop').result));
    assert.equal(finalize(root).status, 'PASS');
    // Each negative starts from a proven green decision, not an incomplete fixture.
    writeFileSync(join(root, 'setup-token.json'), JSON.stringify({ ...setup, sid: 'S-1-5-18' }));
    assert.ok(finalize(root).failures.includes('E2E_TOKEN_EVIDENCE_MISMATCH'));
    writeFileSync(join(root, 'setup-token.json'), JSON.stringify(setup));
    writeFileSync(join(root, 'screenshots/calibration-after-button.png'), png);
    assert.ok(finalize(root).failures.includes('E2E_CALIBRATION_CAPTURE_HASH_MISMATCH'));
    writeFileSync(join(root, 'screenshots/calibration-after-button.png'), after);
    assert.equal(finalize(root).status, 'PASS');
    writeFileSync(join(root, 'screenshots/001-page.png'), 'not an image');
    const broken = finalize(root);
    assert.equal(broken.status, 'FAIL');
    assert.ok(broken.failures.includes('E2E_INVALID_PNG:screenshots/001-page.png'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('premise checks match the shipped launcher, native folder picker and log paths', () => {
  const launcher = readFileSync(new URL('../source/setup-exe/VisualLauncher.cs', import.meta.url), 'utf8');
  const main = launcher.slice(launcher.indexOf('private static int Main'));
  assert.match(main, /ClearBridgeEnvironment\(\)/);
  const clear = launcher.slice(launcher.indexOf('private static void ClearBridgeEnvironment'), launcher.indexOf('[STAThread]'));
  assert.match(clear, /"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"/);
  assert.match(clear, /Environment.SetEnvironmentVariable\(name, null\)/);
  assert.match(main, /args\[0\] == "--skip-update"/);
  assert.match(main, /WindowsBuiltInRole.Administrator/);
  const host = readFileSync(new URL('../source/setup-exe/VisualHost.cs', import.meta.url), 'utf8');
  assert.match(host, /tree.AccessibleName = "Folders"/);
  assert.match(host, /"Choose one folder"/);
  const help = readFileSync(new URL('../source/setup-exe/SetupHelp.cs', import.meta.url), 'utf8');
  assert.match(help, /"FinancialBrain" : "FinancialBrainSetup"/);
  assert.match(help, /"test-logs"/);
  assert.match(help, /"interrupted-setup-v1.txt"/);
});
