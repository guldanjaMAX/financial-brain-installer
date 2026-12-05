'use strict';
// Offline: exercise the production decision body and inspect its real host wiring.
// The Windows companion executes the native process handles and WinForms controls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, 'source/setup-exe', file), 'utf8');
const method = (source, name) => {
  const declaration = new RegExp('(?:private|internal|protected|public)\\s+(?:static\\s+|async\\s+|override\\s+)*(?:[A-Za-z0-9_<>]+\\s+)?' + name + '\\(');
  const match = declaration.exec(source);
  const start = match ? match.index : -1;
  assert.ok(start >= 0, 'reached production method ' + name);
  const brace = source.indexOf('{', start);
  let depth = 1, end = brace + 1;
  for (; depth && end < source.length; end++) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
  }
  assert.equal(depth, 0);
  return source.slice(brace + 1, end - 1);
};

test('the real provider-stop callback decision offers retry after engine exit', () => {
  const show = method(read('VisualHost.cs'), 'ShowRecovery');
  assert.match(show, /NativeRecovery\.AttachPanel\(/, 'reached the actual recovery panel call');
  const callback = show.match(/(?:recoveryReason == "control-lost" \|\| recoveryReason == "setup-interrupted" \? )?\(Action\)RetrySetup(?: : null)?/g);
  assert.equal(callback?.length, 1, 'exactly one real retry callback decision reached');
  const decide = new Function('recoveryReason', 'return ' + callback[0].replace('(Action)RetrySetup', '"retry"'));
  assert.equal(decide('claude-sign-in-failed'), 'retry', 'auth stop after process exit remains actionable');
  assert.equal(decide('engine-exited'), 'retry', 'generic engine exit remains actionable');
});

test('production retry decision blocks known live owners and bounds only missing ownership', () => {
  const body = method(read('NativeRecovery.cs'), 'RetryEnabled');
  // This intentionally simple production C# boolean body is also valid JS.
  assert.match(body, /return processesExited \|\| \(!ownedProcessFound && elapsedMilliseconds >= 60000\);/);
  const enabled = new Function('processesExited', 'elapsedMilliseconds', 'ownedProcessFound', body);
  assert.equal(enabled(true, 0, false), true, 'exit proof enables without waiting');
  assert.equal(enabled(false, 59999, false), false, 'unknown process still reached decision');
  assert.equal(enabled(false, 60000, false), true, 'bounded fallback without a known live owner');
  assert.equal(enabled(false, 60000, true), false, 'live creation child blocks at the deadline');
  assert.equal(enabled(false, 900000, true), false, 'live creation grandchild blocks after 15 minutes');
});

test('real host watches process exit separately from terminal drain and leases', () => {
  const host = read('VisualHost.cs');
  const gone = method(host, 'RecoveryProcessesExited');
  assert.match(gone, /!engineStarting/);
  assert.match(gone, /engine\.HasOwnedProcessesExited/);
  assert.match(gone, /SetupClaudeProcess\.AuthProcessesExited/);
  assert.doesNotMatch(gone, /HasDrained|ownership\.Active|Completed|PauseReason/);
  const refresh = method(host, 'RefreshRecoveryRetry');
  assert.match(refresh, /RecoveryProcessesExited\(\)/);
  assert.match(refresh, /recoveryReleased\.TrySetResult\(true\)/);
  assert.match(refresh, /NativeRecovery\.UpdateRetry/);
  assert.match(method(host, 'Recover'), /StartRecoveryRetryWatch\(\)/);
  const recovering = method(host, 'Recover').split('recovering = true;')[0];
  assert.match(recovering, /RefreshRecoveryRetry\(\)/);
  assert.match(recovering, /!NativeRecovery\.IsHelpOpen\(this\)\) ShowRecovery\(\)/, 'late cycle completion preserves the open help panel');
});

test('every stopped host reason receives a retry callback and a live child cannot launch another engine', () => {
  const host = read('VisualHost.cs');
  const show = method(host, 'ShowRecovery');
  assert.match(show, /\(Action\)RetrySetup/);
  assert.doesNotMatch(show, /recoveryReason == "control-lost".*\? \(Action\)RetrySetup : null/);
  const retry = method(host, 'RetrySetup');
  const guard = retry.indexOf('!RecoveryProcessesExited()');
  assert.ok(guard >= 0 && guard < retry.indexOf('ClearEngine()'), 'real retry guard precedes cleanup and launch');
  assert.match(retry, /NativeRecovery\.RetryWaiting\(this\);\s*RefreshRecoveryRetry\(\);\s*return;/);
  assert.match(retry, /await Task\.WhenAny\(engineCycle, Task\.Delay\(15000\)\)/);
  assert.match(host, /Task\.WhenAny\(engine\.DisposeAfterDrain\(\), recoveryReleased\.Task\)/);
  assert.match(host, /if \(!engine\.HasDrained\) \{\s*fallbackExit = engine\.ExitCode;\s*Log\(LogEvent\.EngineExited\);\s*return "engine-exited";/);
  assert.equal((host.match(/Task\.WhenAny\(engine\.DisposeAfterDrain\(\), recoveryReleased\.Task\)/g) || []).length, 2,
    'normal and exceptional wait paths both release after verified process exit');
});

test('only unleased work and orphaned preparation can be terminated', () => {
  const source = read('ConPtyEngine.cs');
  const launch = method(source, 'Launch');
  assert.match(launch, /AssignProcessToJobObject/);
  assert.ok(launch.indexOf('AssignProcessToJobObject') < launch.indexOf('ResumeThread'), 'all descendants enter ownership before execution');
  assert.match(source, /internal bool HasOwnedProcessesExited/);
  assert.match(source, /QueryInformationJobObject/);
  assert.match(source, /ActiveProcesses != 0/);
  // Approved engine work still uses the observation-only job. Only the new
  // speculative tool helpers may opt into termination when its host closes.
  assert.match(source, /if \(killOwnedProcessesOnClose\) \{[\s\S]*?LimitFlags = JobObjectLimitKillOnJobClose/);
  const host = read('VisualHost.cs');
  const mainLaunch = host.slice(host.indexOf('private async Task<string> RunEngineAttempt('), host.indexOf('private void StopUnleasedHelper()'));
  assert.ok(mainLaunch.includes('EngineSession.Start('), 'reached the approved engine launch');
  assert.doesNotMatch(mainLaunch, /KillOwnedProcessesOnClose|StopOwnedProcesses/);
  assert.match(method(host, 'StopUnleasedHelper'), /!broker\.HandoffStarted\) engine\.StopOwnedProcesses\(\)/);
  const orphan = method(host, 'StopOrphanedPreparation');
  assert.match(orphan, /!engine\.HasExited/);
  assert.match(orphan, /broker\.PreparationEnded \|\| !SetupFacts\.Is\(engineOutput\.Stage, "prepare", "tools"\)/);
  const adapter = read('SetupClaudeProcess.cs');
  const helper = adapter.slice(adapter.indexOf('internal sealed class ClaudePreparation'), adapter.indexOf('public static class SetupClaudeProcess'));
  assert.match(helper, /KillOwnedProcessesOnClose = true/);
  assert.equal((adapter.match(/KillOwnedProcessesOnClose = true/g) || []).length, 3, 'exactly early Claude, approved speculative runtime and disposable Wrangler opt in');
  assert.match(method(adapter, 'WarmWranglerCache'), /KillOwnedProcessesOnClose = true/);
  assert.match(source, /exitVerified = wait == 0/);
});

test('native auth helpers retain process handles and cannot start after cancellation', () => {
  const source = read('SetupClaudeProcess.cs');
  assert.match(source, /internal static bool AuthProcessesExited/);
  assert.match(source, /foreach \(var process in authProcesses\)/);
  assert.match(source, /if \(!Monitor\.TryEnter\(authGate\)\) return false;/, 'UI never blocks behind a helper launch');
  assert.match(source, /if \(!process\.HasExited\) return false;/);
  const ctor = method(source, 'AuthProcess');
  assert.ok(ctor.indexOf('cancellation.ThrowIfCancellationRequested()') < ctor.indexOf('Process.Start(info)'), 'cancellation gate reached before helper launch');
  assert.match(ctor, /authProcesses\.Add\(Process\)/);
});

test('recovery refresh preserves the help panel and retries only once per click', () => {
  const source = read('NativeRecovery.cs');
  const update = method(source, 'UpdateRetry');
  assert.match(update, /RetryEnabled\(processesExited, elapsedMilliseconds, ownedProcessFound\)/);
  assert.match(update, /panel\.SetRetryState/);
  assert.doesNotMatch(update, /AttachPanel|Dispose|Controls\.Clear/);
  assert.match(source, /retryInFlight/);
  assert.match(source, /page\.Link = "Get help"/);
});

test('native recovery keeps readable text at narrow widths instead of shrinking it', () => {
  const source = read('NativeRecovery.cs');
  const layout = method(source, 'OnLayout');
  assert.doesNotMatch(layout, /ClientSize\.Width \/ 760f/);
  assert.match(source, /Math\.Max\(16, pixels\)/);
  assert.match(layout, /ClientSize\.Width < U\(620\)/);
  assert.match(layout, /AutoScrollMinSize = new Size\(0,/);
  assert.match(source, /Get help/);
});

test('native companion reaches the actual host and owned helpers without opening WebView', () => {
  const harness = fs.readFileSync(path.join(root, 'tests/fixtures/retry-liveness-host.cs'), 'utf8');
  const runner = fs.readFileSync(path.join(root, 'tests/retry-liveness-self-test.ps1'), 'utf8');
  assert.match(harness, /typeof\(VisualHost\)\.GetConstructors/);
  assert.match(harness, /Invoke\(host, "Recover", "claude-sign-in-failed", false\)/);
  assert.match(harness, /engine\.HasExited && drainEntered\.WaitOne\(0\)/);
  assert.match(harness, /panel\.Primary\.PerformClick\(\)/);
  assert.match(harness, /!independent\.HasExited/);
  assert.match(harness, /new\[\] \{ 390, 800, 1366 \}/);
  assert.doesNotMatch(harness, /Invoke\(host, "Open"|VisualHost\.(?:Run|Open|Render)\(/);
  assert.match(runner, /BRAIN_NO_WRANGLER_LOGIN='1'/);
  assert.match(runner, /\$env:HOME=\$scratch/);
});
