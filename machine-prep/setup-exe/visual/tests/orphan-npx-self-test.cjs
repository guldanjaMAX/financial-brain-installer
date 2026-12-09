'use strict';
// Offline: run the actual waiter/status decision bodies with native-call doubles.
// The Windows companion exercises real suspended launches, jobs and the PS bridge.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'source/setup-exe', name), 'utf8');
function method(source, name) {
  const match = new RegExp('(?:private|internal|public) (?:static )?(?:void|string|bool) ' + name + '\\(').exec(source);
  assert.ok(match, 'actual production method reached: ' + name);
  const start = source.indexOf('{', match.index);
  let depth = 1, end = start + 1;
  while (depth && end < source.length) { if (source[end] === '{') depth++; if (source[end] === '}') depth--; end++; }
  assert.equal(depth, 0);
  return source.slice(start + 1, end - 1);
}
test('verified engine exit notifies its broker before a blocked terminal drain', () => {
  const body = method(read('ConPtyEngine.cs'), 'WaitAndClose');
  const log = [];
  const state = {processHandle: 1, exitVerified: false, exitCode: null, exited: false,
    processExited: code => {assert.equal(code,125);log.push('lease-released');},
    WaitForSingleObject: () => {log.push('wait-reached'); return 0;},
    GetExitCodeProcess: () => true, UInt32: {MaxValue: 0xffffffff},
    CloseNative: () => {log.push('drain-reached'); throw Error('held-drain');}};
  const js = body.replace(/\bint code(?: = 125)?;/, 'let code = 125;')
    .replace(/\buint wait =/, 'let wait =').replace(/out code/g, 'code');
  assert.throws(() => new Function('s', 'with(s) {' + js + '}')(state), /held-drain/);
  assert.equal(state.exited, true, 'exit decision reached before the blocked drain');
  assert.deepEqual(log, ['wait-reached', 'lease-released', 'drain-reached']);
  log.length = 0; state.WaitForSingleObject = () => {log.push('wait-reached');return 0xffffffff;};
  assert.throws(() => new Function('s', 'with(s) {' + js + '}')(state), /held-drain/);
  assert.deepEqual(log, ['wait-reached','drain-reached'], 'unverified exit cannot release a lease');
  log.length = 0; state.WaitForSingleObject = () => {log.push('wait-reached');return 0;};
  state.GetExitCodeProcess = () => false;
  assert.throws(() => new Function('s', 'with(s) {' + js + '}')(state), /held-drain/);
  assert.deepEqual(log, ['wait-reached','drain-reached'], 'an unreadable OS code cannot become a reported exit');
  state.GetExitCodeProcess = () => true;
  log.length = 0; state.WaitForSingleObject = () => {log.push('wait-reached');return 0;};
  state.processExited = () => {log.push('callback-failed');throw Error('callback-failed');};
  assert.throws(() => new Function('s', 'with(s) {' + js + '}')(state), /held-drain/);
  assert.deepEqual(log,['wait-reached','callback-failed','drain-reached'],'callback failure still closes native resources');
});
test('only the fixed Wrangler warmup opts into kill on job close', () => {
  const source = read('ConPtyEngine.cs'), launch = method(source, 'Launch');
  assert.ok(launch.indexOf('AssignProcessToJobObject') < launch.indexOf('ResumeThread'), 'existing ownership decision reached');
  assert.match(launch, /if \(killOwnedProcessesOnClose\)/);
  assert.match(launch, /SetInformationJobObject/);
  assert.match(source, /JobObjectLimitKillOnJobClose = 0x2000/);
  assert.match(method(source,'CloseNative'), /if \(killOwnedProcessesOnClose && !retainOwnedProcessExitProof && processJob != null\) processJob.Dispose\(\);/);
  const stopOwned = method(source, 'StopOwnedProcesses');
  assert.match(stopOwned, /TerminateJobObject\(processJob, 125\)/);
  assert.match(stopOwned, /!processJob.IsInvalid && !processJob.IsClosed/);
  const helper = method(read('SetupClaudeProcess.cs'), 'WarmWranglerCache');
  assert.doesNotMatch(helper, /TerminateJobObject|taskkill|GetProcessesByName/);
  assert.match(helper, /RetainOwnedProcessExitProof = true/);
  assert.match(helper, /while \(!engine.HasOwnedProcessesExited\)/);
  assert.match(helper, /engine.StopOwnedProcesses\(\)/);
  assert.match(helper, /KillOwnedProcessesOnClose = true/);
  assert.match(helper, /EngineSession.SystemPowerShell/);
  assert.match(helper, /wrangler@4\.131\.1 --version/);
  assert.ok(helper.indexOf('return !timedOut') > helper.indexOf('engine.DisposeAfterDrain()'), 'verified return follows full owned-tree exit and terminal drain');
  const host = read('VisualHost.cs');
  assert.doesNotMatch(host, /KillOwnedProcessesOnClose = true/);
  assert.match(host, /ProcessExited = code => \{ stopJournal\.EngineExit\(code\); if \(code != 0 && !currentBroker.Completed\) currentBroker.Pause\("engine-exited"\); \}/);
  const callback = host.match(/ProcessExited = code => \{([^}]+)\}/)[1];
  const paused = [];
  const observed = [];
  const notify = (code, broker) => new Function('code','currentBroker','stopJournal',callback)(code, broker, {EngineExit: exit => observed.push(exit)});
  notify(125,{Completed:true,Pause:reason=>paused.push(reason)});
  assert.deepEqual(paused,[],'completed setup reached the exit callback without being paused');
  notify(0,{Completed:false,Pause:reason=>paused.push(reason)});
  assert.deepEqual(paused,[],'clean exit leaves the buffered final success frame for the broker');
  notify(125,{Completed:false,Pause:reason=>paused.push(reason)});
  assert.deepEqual(paused,['engine-exited'],'incomplete engine releases its grant');
  assert.deepEqual(observed,[125,0,125],'all three actual callbacks record their exact code');
  assert.doesNotMatch(source + helper, /taskkill|GetProcessesByName|Process\.GetProcesses/);
});
test('the actual close path kills only an opted-in warmup before terminal drain', () => {
  const body = method(read('ConPtyEngine.cs'), 'CloseNative');
  // Execute through the first close/drain boundary. The remaining native handle
  // disposal belongs to Windows; the companion checks the resulting process exits.
  const close = body.slice(0, body.indexOf('try {'));
  assert.ok(close.length > 0 && body.includes('ClosePseudoConsole'), 'real close decision and drain boundary reached');
  for (const optIn of [false,true]) {
    const calls = [];
    new Function('killOwnedProcessesOnClose','retainOwnedProcessExitProof','processJob',close)(optIn,false,{Dispose:()=>calls.push('warmup-job-closed')});
    assert.deepEqual(calls,optIn?['warmup-job-closed']:[], 'default creation job stays observation only');
  }
});
test('the actual prefetch bridge calls the owned helper and retains its pin and allowance', () => {
  const body = read('visual-bridge.ps1').split('function Initialize-VisualWranglerCache {')[1]?.split('function Invoke-InstallerDoctor(')[0];
  assert.ok(body?.includes("Write-VisualWorkEvent 'warm-runtime'"), 'real warmup decision reached');
  assert.match(body, /\[SetupClaudeProcess\]::WarmWranglerCache\(\$npx.Source,540000\)/);
  assert.doesNotMatch(body, /Start-Process|GetTempFileName|\.Kill\(/);
});
test('stopping has a concrete next action at 15 seconds without enabling a live-owner retry', () => {
  const source = read('NativeRecovery.cs');
  const body = source.includes('internal static string RetryStatus(') ? method(source,'RetryStatus') :
    'return ' + method(source,'SetRetryState').match(/Status.Text = ([\s\S]*?);/)[1] + ';';
  const status = new Function('processesExited','retryEnabled','retryInFlight','elapsedMilliseconds',body);
  assert.match(status(false,false,false,14999), /still stopping/);
  for (const elapsed of [15000,150000,900000]) assert.match(status(false,false,false,elapsed), /Choose Get help.*Keep this window open/);
  assert.equal(status(true,true,false,150000),'');
  assert.match(status(true,false,true,150000), /Checking your saved setup steps/);
  const enabled = new Function('processesExited','elapsedMilliseconds','ownedProcessFound',method(source,'RetryEnabled'));
  assert.equal(enabled(false,150000,true),false,'actual known-owner retry guard reached');
  assert.equal(enabled(true,0,false),true,'exit proof immediately enables retry');
  assert.match(method(source,'UpdateRetry'), /elapsedMilliseconds\)/);
  assert.match(method(source,'SetRetryState'), /RetryStatus\(processesExited, retryEnabled, retryInFlight, elapsedMilliseconds\)/);
  assert.match(method(source,'SetRetryState'), /!processesExited && elapsedMilliseconds >= 15000 && RetryAvailable/);
});
test('Windows companion uses a real lease, the real bridge, owned generations and an unrelated child', () => {
  const fixture = fs.readFileSync(path.join(__dirname,'fixtures/orphan-npx-host.cs'),'utf8');
  assert.match(fixture,/Assert-SetupControlLive/);
  assert.match(fixture,/Initialize-VisualWranglerCache/);
  assert.match(fixture,/broker.HandoffStarted && broker.PauseReason == null/);
  assert.match(fixture,/owned.Count == 3 && owned.TrueForAll/);
  assert.match(fixture,/!independent.HasExited/);
  assert.match(fixture,/"kill","normal","timeout","success"/);
  assert.match(fixture,/clean-exit-before-buffered-success-is-read/);
  assert.match(fs.readFileSync(path.join(root,'tests/engine-visual-self-test.ps1'),'utf8'),/ORPHAN_NPX_SUITE_FAILED/);
});
