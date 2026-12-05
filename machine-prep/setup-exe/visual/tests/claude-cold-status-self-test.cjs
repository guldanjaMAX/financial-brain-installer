'use strict';
// 18t (fbwin5 12-02): a cold first launch of a fresh claude.exe, scanned by Defender, can outlast the
// 10-second sign-in check. A timeout must never read as "not connected": the bridge says Setup is
// checking Claude and retries once with a longer deadline. Only a real result or a second timeout
// may reach the connect choice. No key, status JSON or helper output is read here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const run = '1'.repeat(32), lease = '2'.repeat(32), operation = '3'.repeat(32);
const request = '4'.repeat(32), actionId = '5'.repeat(32), binding = 'a'.repeat(64);
const wire = { v: 2, run, lease };
const render = state => forms.render(state, { ...flow.solo, workScreens: flow.workScreens });
const status = (op, state, workTick, reason = 'none') => ({ ...wire, type: 'status', operation: op, state, reason, workTick });
const start = () => ({ ...forms.initial(), boot: { run }, lease, nextSeq: 1, view: 'working' });

function bridgeMethod() {
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  return bridge.slice(bridge.indexOf('function Get-VisualClaudeAuthStatus('), bridge.indexOf('function Request-VisualClaudeRecovery('));
}

test('native check reports a deadline as a timeout, never as signed out, and keeps the blocked-tool path', () => {
  const source = read('source/setup-exe/SetupClaudeProcess.cs');
  const region = source.slice(source.indexOf('    public static InstallerToolsResult StatusWithDiagnostic('),
    source.indexOf('    private static async Task<int> ReadStatus('));
  assert.match(region, /public const int StatusSeconds = 10, StatusRetrySeconds = 45;/);
  assert.match(region, /public const string StatusTimeout = "timeout";/);
  assert.match(region, /return StatusWithDiagnostic\(executable, StatusSeconds\);/, 'first check keeps the 10-second deadline');
  const timeout = region.indexOf('catch (OperationCanceledException)'), generic = region.indexOf('catch (Exception failure)');
  assert.ok(timeout > 0 && generic > timeout, 'a deadline is caught before the generic launch failure');
  assert.match(region.slice(timeout, generic), /return new InstallerToolsResult\(StatusTimeout\);/);
  assert.match(region.slice(generic), /SetupStop\.ForBlockedTool\("claude", "claude", executable, failure\)/);
  // The old int API retries once too, and only a parsed exit code leaves it.
  const status = source.slice(source.indexOf('    public static int Status('), source.indexOf('    // Preserve the existing Status API'));
  assert.equal((status.match(/StatusWithDiagnostic\(/g) || []).length, 2);
  assert.match(status, /if \(attempt\.Result == StatusTimeout\) attempt = StatusWithDiagnostic\(executable, StatusRetrySeconds\);/);
  assert.match(status, /\? status : -1;/);
  // The native harness compiles this exact region and proves both cancellation shapes.
  const native = read('tests/blocked-tool-native-self-test.ps1');
  assert.ok(native.includes('claude-status-timeout-is-not-a-sign-in-answer'));
  assert.ok(native.includes('new System.Threading.Tasks.TaskCanceledException()'));
});

test('bridge: a first timeout shows Checking Claude and retries exactly once with the longer deadline', () => {
  const method = bridgeMethod();
  const calls = [...method.matchAll(/\[SetupClaudeProcess\]::StatusWithDiagnostic\(([^)]*)\)/g)].map(match => match[1]);
  assert.deepEqual(calls, ['$Claude', '$Claude,[SetupClaudeProcess]::StatusRetrySeconds'], 'one first check and one retry, no loop');
  const first = method.indexOf('StatusWithDiagnostic($Claude)');
  const guard = method.indexOf('if ($attempt.Result -ceq [SetupClaudeProcess]::StatusTimeout) {');
  const checking = method.indexOf("Write-VisualClaudeStatus 'claude' 'running'");
  const retry = method.indexOf('StatusWithDiagnostic($Claude,[SetupClaudeProcess]::StatusRetrySeconds)');
  const failed = method.indexOf("Write-VisualClaudeStatus 'claude' 'failed' 'failed'");
  assert.ok(first > 0 && first < guard && guard < checking && checking < retry && retry < failed,
    'the calm checking status is written before the retry and before any failed status');
  assert.match(method, /\$status=if \(\$attempt\.Result -ceq \[SetupClaudeProcess\]::StatusTimeout\) \{ -1 \} else \{ \[int\]\$attempt\.Result \}/,
    'only a second timeout becomes -1');
  assert.match(method, /if \(\$status -eq 0\) \{ Write-VisualClaudeStatus 'claude' 'verified' \}/);
  assert.match(method, /elseif \(\$status -ne 1\) \{ Write-VisualClaudeStatus 'claude' 'failed' 'failed' \}/);
  assert.ok(method.indexOf("throw 'VISUAL_TOOL_BLOCKED'") < failed, 'a known launch block still reaches its own recovery first');
  assert.doesNotMatch(method, /Write-Host \$attempt\.Result|auth status/i, 'no helper output or key is written');
});

test('page: timeout then success ends connected and never shows the connect choice', () => {
  let state = forms.reduce(start(), status('claude', 'running', 1));
  let page = render(state);
  assert.match(page, /Now: Checking Claude…/);
  assert.doesNotMatch(page, /not connected|Continue without it|data-action="claude-defer"|data-action="provider"/);
  state = forms.reduce(state, status('claude', 'verified', 2));
  page = render(state);
  assert.equal(state.view, 'claude-signed-in');
  assert.equal(state.claudeSignedIn, true);
  assert.match(page, /Claude is signed in/);
  assert.doesNotMatch(page, /not connected|Continue without it|Checking Claude…/);
});

test('page: a real failure still offers Connect Claude and Continue without it', () => {
  let state = forms.reduce(start(), status('claude', 'failed', 1, 'failed'));
  assert.doesNotMatch(render(state), /Checking Claude…/, 'a real result replaces the checking line');
  state = forms.reduce(state, { type: 'operations', run, allowedOperations: [{ view: 'claude', operation, provider: 'claude', mode: 'browser' }] });
  state = forms.reduce(state, { ...wire, type: 'operation-open', operation, request, binding, seq: 1, provider: 'claude', mode: 'browser' });
  assert.equal(forms.viewKey(state), 'claude-open');
  assert.match(render(state), /data-action="provider"/);
  assert.match(render(state), /data-action="claude-defer"/);
  state = forms.reduce(state, { type: 'provider-open', operation });
  state = forms.reduce(state, { type: 'claude-attempt', run, operation, actionId, step: 'failed' });
  const page = render(state);
  assert.match(page, /Claude not connected yet/);
  assert.match(page, /Connect Claude/);
  assert.match(page, /Continue without it/);
  assert.match(page, /data-action="claude-retry"/);
  assert.match(page, /data-action="claude-defer"/);
  assert.doesNotMatch(page, /Claude is signed in|Checking Claude…/);
});

test('signed-out (exit 1) is a real answer: no retry, no failed status, straight to sign-in', () => {
  const method = bridgeMethod();
  // Exit 1 parses as a number, so the timeout guard is false and the existing sign-in path runs.
  assert.match(method, /elseif \(\$status -ne 1\)/);
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  const readiness = bridge.slice(bridge.indexOf('function Invoke-VisualClaudeReadiness('), bridge.indexOf('function Initialize-VisualWranglerCache'));
  assert.doesNotMatch(readiness, /if \(\$Claude -and \(Invoke-ClaudeAuthStatus \$Claude\) -eq 0\) \{ return \}/);
  assert.match(readiness, /Open-SetupProvider \$env:BRAIN_SETUP_CLAUDE_OPERATION 'claude'/, 'signed-in and signed-out owners reach the same account-review operation');
});
