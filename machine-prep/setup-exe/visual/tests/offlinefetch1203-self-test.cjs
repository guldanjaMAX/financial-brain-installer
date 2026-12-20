'use strict';
// Offline production-command projection, matching speedf3/orphan-npx tests.
// Never launches PowerShell, npm, a browser or a credential helper.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'source/setup-exe', name), 'utf8');
const source = read('SetupClaudeProcess.cs');
const warm = source.slice(source.indexOf('public static bool WarmWranglerCache('), source.indexOf('private static readonly object authGate'));
assert.ok(warm.includes('EngineSession.StartAttached'), 'actual fetch dispatch reached');
const command = warm.replace(/"\s*\+\s*"/g, '').match(/"-Command",\s*"([^"\r\n]+)"/)[1];

// Translate only syntax in the actual command; do not reconstruct retry policy.
function run(codes) {
  // Native companion runs the real filesystem helper. Project its call at each retry.
  let body = command.replace(/^function Move-IncompleteWrangler .*?; (?=for \()/, '')
    .replace(/Move-IncompleteWrangler;/g, 'repair();')
    .replace(/& \$env:BRAIN_SETUP_WARM_NPX --yes wrangler@4\.131\.1 --version/g,
    'lastExitCode = npx("--yes", "wrangler@4.131.1", "--version")')
    .replace(/Start-Sleep -Seconds \(([^)]+)\)/g, 'sleep($1)')
    .replace(/\$LASTEXITCODE/g, 'lastExitCode').replace(/\$attempt/g, 'attempt')
    .replace(/ -lt /g, ' < ').replace(/ -gt /g, ' > ').replace(/ -eq /g, ' === ')
    .replace(/for \(attempt=/g, 'for (let attempt=')
    .replace(/exit lastExitCode/g, 'return lastExitCode');
  assert.doesNotMatch(body, /\$|Start-Sleep|\bexit\b/, 'projection must cover the whole production command');
  const calls = [], waits = [], order = [];
  let repairs = 0;
  const result = new Function('repair', 'npx', 'sleep', 'let lastExitCode; ' + body)(
    () => repairs++,
    (...args) => { calls.push(args); assert.equal(repairs, calls.length); order.push('fetch'); return codes[Math.min(calls.length - 1, codes.length - 1)]; },
    seconds => { waits.push(seconds); order.push('wait-' + seconds); });
  assert.ok(calls.length > 0, 'real command reached npx even in negative cases');
  for (const args of calls) assert.deepEqual(args, ['--yes', 'wrangler@4.131.1', '--version']);
  return {result, calls: calls.length, waits, order};
}
test('repair targets the npm exec key for the exact warmup pin', () => {
  const pin = command.match(/--yes (wrangler@[\d.]+) --version/)[1];
  const key = require('node:crypto').createHash('sha512').update(pin).digest('hex').slice(0, 16);
  assert.ok(command.includes("'_npx','" + key + "'"));
});
test('first success does not delay or refetch', () => {
  assert.deepEqual(run([0]), {result:0, calls:1, waits:[], order:['fetch']});
});
test('transient fetch failure retries after backoff without owner intervention', () => {
  assert.deepEqual(run([1, 0]), {result:0, calls:2, waits:[5], order:['fetch', 'wait-5', 'fetch']});
});
test('two fetch failures recover on the last bounded attempt', () => {
  assert.deepEqual(run([1, 1, 0]), {result:0, calls:3, waits:[5, 10], order:['fetch', 'wait-5', 'fetch', 'wait-10', 'fetch']});
});
test('persistent fetch failure stays failed after three reached attempts', () => {
  assert.deepEqual(run([7]), {result:7, calls:3, waits:[5, 10], order:['fetch', 'wait-5', 'fetch', 'wait-10', 'fetch']});
});
test('prepare and serial fallback use the same owned retry command and overall deadline', () => {
  const bridge = read('visual-bridge.ps1');
  const serial = bridge.slice(bridge.indexOf('function Initialize-VisualWranglerCache'), bridge.indexOf('function Invoke-InstallerDoctor'));
  const prepare = bridge.slice(bridge.indexOf('function Invoke-VisualRuntimePreparation'), bridge.indexOf('function Get-VisualFlow'));
  for (const caller of [serial, prepare]) assert.match(caller, /WarmWranglerCache\(\$npx.Source,540000\)/);
  assert.match(serial, /if \(Join-VisualRuntimePreparation\) \{ return \}/);
  assert.match(prepare, /if \(-not \[SetupClaudeProcess\]::WarmWranglerCache[^\n]+throw 'RUNTIME_WARM_FAILED'/);
  assert.equal((warm.match(/EngineSession.StartAttached/g) || []).length, 1, 'all retries remain in one owned job');
  assert.equal((warm.match(/Stopwatch.StartNew/g) || []).length, 1, 'deadline is not reset for retries');
  assert.match(warm, /deadline.ElapsedMilliseconds >= timeoutMilliseconds/);
  assert.match(warm, /KillOwnedProcessesOnClose = true, RetainOwnedProcessExitProof = true/);
  assert.ok(warm.indexOf('return !timedOut') > warm.indexOf('engine.DisposeAfterDrain()'));
  // A failed Wrangler check must still reach the existing terminal decision.
  assert.match(source, /if \(Equals\(Field\(checks, "wrangler"\), "fail"\)\) return Stop\(result, "tools", "wrangler", exit\)/);
});
