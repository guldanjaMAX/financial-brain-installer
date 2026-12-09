'use strict';
// Offline source contracts and the real reducer/renderer. No browser or CLI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const catalogue = { ...flow.solo, workScreens: flow.workScreens };
const run = '1'.repeat(32), digest = '2'.repeat(64);
const boot = { type: 'boot', run, build: 'fixture-build', catalog: digest,
  catalogue: { promptKeys: Object.keys(flow.solo).filter(key => key.includes('.')),
    disclosures: [{ digest, text: 'Reviewed scope and costs' }], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
function initial() {
  const state = forms.reduce(forms.initial(), boot);
  assert.equal(state.boot.run, run, 'real boot reached');
  return state;
}

test('real host starts one owned helper before welcome, including before slow view initialization', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  const shown = host.slice(host.indexOf('host.Shown += async delegate'), host.indexOf('Application.Run(host)'));
  assert.ok(shown.includes('BeginClaudePreparation()'), 'reached the production Shown handler');
  assert.ok(shown.indexOf('BeginClaudePreparation()') < shown.indexOf('await host.Open()'));
  const begin = host.slice(host.indexOf('private void BeginClaudePreparation()'), host.indexOf('private async Task Open()'));
  assert.match(begin, /fixtureOnly \|\| claudePreparation != null/);
  assert.match(begin, /ClaudePreparation\.Start\(root, closed\.Token/);
  assert.match(host, /await claudePreparation\.Started/);
  assert.match(host, /environment\["BRAIN_SETUP_CLAUDE_PREPARE"\] = claudePreparation\.ResultPath/);
  assert.match(host, /environment\["BRAIN_SETUP_CLAUDE_JOIN"\] = claudePreparation\.JoinName/);
  const start = host.slice(host.indexOf('private async Task StartEngine('), host.indexOf('private async Task<string> RunEngineAttempt('));
  const awaited = start.indexOf('await claudePreparation.Started');
  const guard = start.indexOf('if (IsDisposed || closed.IsCancellationRequested || recovering) return;', awaited);
  assert.ok(guard > awaited && guard < start.indexOf('ownership.TryStart('),
    'closing Setup while helper launch is awaited cannot start the main engine');
});

test('join, recheck and serial fallback precede sign-in; text and embedded engines agree', () => {
  const engine = read('source/setup-exe/engine/setup.ps1');
  const invoke = engine.slice(engine.indexOf('function Invoke-Setup {'), engine.indexOf('function Get-HelpNoteFolders'));
  assert.ok(invoke.indexOf("Write-Step 3 'claude'") >= 0, 'reached real Claude step');
  assert.match(invoke, /Ensure-ClaudeInstalled\s+Add-ClaudeUserPath\s+Ensure-ClaudeSignedIn \(Find-Claude\)/);
  const ensure = engine.slice(engine.indexOf('function Ensure-ClaudeInstalled'), engine.indexOf('function Assert-ClientTree'));
  assert.match(ensure, /WaitOne\(\)/);
  assert.match(ensure, /AbandonedMutexException/);
  assert.match(ensure, /\$force -or -not \(Find-Claude\)/);
  assert.match(ensure, /Install-Claude; if \(-not \(Find-Claude\)\) \{ throw 'CLAUDE_NOT_READY' \}/);
  assert.match(ensure, /ReleaseMutex\(\)/);
  assert.match(ensure, /EventWaitHandle\]::OpenExisting\(\$env:BRAIN_SETUP_CLAUDE_JOIN\)/);
  assert.match(ensure, /\$joined\.WaitOne\(250\)/);
  assert.match(ensure, /if \(\$env:BRAIN_SETUP_SESSION\) \{ Assert-SetupControlLive \}/);
  assert.match(ensure, /\$verified\.WaitOne\(0\)/);
  assert.match(ensure, /\$verified\.Set\(\)/);
  assert.match(ensure, /\$verified\.Reset\(\)/);
  assert.ok(ensure.indexOf('$joined.WaitOne(250)') < ensure.indexOf('$mutex.WaitOne()'),
    'whole helper tree must exit before the mutex can be acquired, including an abandoned lock');
  assert.match(engine, /if \(\$PrepareClaudeOnly\) \{[\s\S]*?Ensure-ClaudeInstalled -Early/);
  const tail = engine.slice(engine.indexOf('if ($FunctionsOnly) { return }'));
  assert.ok(/if \(\$PrepareClaudeOnly\) \{\s+exit 1\s+\}/.test(tail.slice(0, tail.indexOf('Write-StopNote'))),
    'background failure cannot open help UI or read console input');
  require('./engine-identity-contract.cjs').assertEngineIdentity(fs.readFileSync(path.resolve(root, '../setup.ps1')), engine, root);
});

test('early worker uses existing engine and waits for every child before publishing completion', () => {
  const source = read('source/setup-exe/SetupClaudeProcess.cs');
  const worker = source.slice(source.indexOf('internal sealed class ClaudePreparation'), source.indexOf('public static class SetupClaudeProcess'));
  assert.ok(worker.includes('class ClaudePreparation'), 'real worker decision reached');
  assert.match(worker, /EngineSession\.StartAttached/);
  assert.match(worker, /"-PrepareClaudeOnly"/);
  assert.match(worker, /KillOwnedProcessesOnClose = true/);
  assert.match(worker, /while \(!session\.HasOwnedProcessesExited\)/);
  assert.match(worker, /session\.StopOwnedProcesses\(\)/);
  assert.match(worker, /await session\.DisposeAfterDrain\(\)/);
  assert.match(worker, /session\.HasExited && session\.ExitCode != 0/);
  assert.ok(worker.indexOf('joined.Set()') > worker.indexOf('while (!session.HasOwnedProcessesExited)'),
    'the engine release is bound to confirmed process-tree exit');
  assert.doesNotMatch(worker, /auth login|auth status|Invoke-RestMethod|Process\.Start/);
  const process = read('source/setup-exe/ConPtyEngine.cs');
  assert.match(process, /if \(launch\.KillOwnedProcessesOnClose\)/);
  assert.match(process, /JobObjectLimitKillOnJobClose = 0x2000/); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  assert.match(process, /TerminateJobObject\(processJob, 125\)/);
});

test('preparation progress is visible in the real checklist without changing prompts or completion', () => {
  let state = initial();
  state = forms.reduce(state, { type: 'view', run, key: 'prepare', workTick: 1 });
  for (const [status, label] of [ ['running', 'Get Claude ready (in the background)'],
    ['ready', 'Get Claude ready<span class="sr-only"> — completed'], ['serial', 'Get Claude ready (at its own step)'] ]) {
    const next = forms.reduce(state, { type: 'claude-preparation', run, state: status });
    assert.equal(next.claudePreparation, status, 'production reducer accepted status ' + status);
    assert.equal(next.fault, null);
    assert.deepEqual(next.workDone, state.workDone, 'status grants no completion');
    assert.equal(next.outbox, null, 'status sends no approval');
    const html = forms.render(next, catalogue);
    assert.match(html, /class="work-tasks"/);
    assert.ok(html.includes(label), label);
    assert.doesNotMatch(html, /font-size|white-space|width=/);
  }
  const waiting = forms.reduce(state, { type: 'claude-preparation', run, state: 'running' });
  const completed = forms.reduce(waiting, { type: 'engine-progress', step: 'kit', completed: ['tools'] });
  assert.match(forms.render(completed, catalogue), /Get Claude ready<span class="sr-only"> — completed/);
  const prompt = forms.reduce(initial(), { v: 2, type: 'hello-ack', run, lease: '3'.repeat(32),
    build: boot.build, catalog: digest, nextSeq: 1 });
  const welcome = forms.reduce(prompt, { v: 2, type: 'prompt', run, lease: '3'.repeat(32), seq: 1,
    request: '4'.repeat(32), key: 'setup.welcome', revision: 1, binding: digest, context: { scopeDigest: digest } });
  assert.equal(welcome.pending.key, 'setup.welcome', 'welcome decision reached');
  const progress = forms.reduce(welcome, { type: 'claude-preparation', run, state: 'ready' });
  assert.deepEqual(progress.pending, welcome.pending);
  assert.deepEqual(progress.workDone, []);
  assert.match(forms.render(progress, flow.solo), /Let’s set up your Brain\./);
  assert.equal(forms.reduce(state, { type: 'claude-preparation', run: 'f'.repeat(32), state: 'ready' }), state);
});

test('checklist text keeps 16px inheritance and can shrink/wrap at 390px without fixed widths', () => {
  const css = read('ui/app.css');
  const row = css.match(/\.work-task \{([^}]+)\}/)?.[1];
  const text = css.match(/\.work-task > span:last-child \{([^}]+)\}/)?.[1];
  assert.ok(row && text, 'reached real checklist row and text styles');
  assert.match(row, /font-size: 16px/);
  assert.match(text, /min-inline-size: 0/);
  assert.match(text, /overflow-wrap: anywhere/);
  assert.doesNotMatch(text, /white-space:\s*nowrap|(?:^|;)\s*(?:width|inline-size):\s*\d/);
});

test('the real page adapter accepts the helper status instead of treating it as host loss', () => {
  const app = require(path.join(root, 'ui/app.js'));
  const nodes = new Map(), sent = [];
  let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: true, focus() {},
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener() {} }, forms,
    crypto: {}, clock: () => 1000, interval() {}, FormData: Map,
    webview: { postMessage(value) { sent.push(value); }, addEventListener(type, fn) { receive = fn; } } });
  receive({ data: { ...boot, flow } });
  assert.equal(sent[0].type, 'ui-ready', 'real page handshake reached');
  receive({ data: { type: 'view', run, key: 'prepare', workTick: 1 } });
  receive({ data: { type: 'claude-preparation', run, state: 'running' } });
  assert.match(get('screen').innerHTML, /Get Claude ready \(in the background\)/);
  receive({ data: { type: 'claude-preparation', run, state: 'ready' } });
  assert.match(get('screen').innerHTML, /Get Claude ready<span class="sr-only"> — completed/);
  assert.equal(sent.length, 1, 'progress emitted no approval or control message');
});
