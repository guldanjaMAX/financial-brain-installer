'use strict';
// 18u = 18t + F3 (background Cloudflare tools) + F4 (no Git install). Offline source contracts:
// the merged node-ready signal, the Claude user PATH step, honest times, and no git/bash step.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const engine = read('source/setup-exe/engine/setup.ps1');
const invoke = engine.slice(engine.indexOf('function Invoke-Setup {'), engine.indexOf('function Get-HelpNoteFolders'));

test('live and embedded engines are the same pinned bytes', () => {
  const live = fs.readFileSync(path.join(root, '..', 'setup.ps1'));
  const embedded = fs.readFileSync(path.join(root, 'source/setup-exe/engine/setup.ps1'));
  assert.deepEqual(live, embedded);
  const pins = JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  assert.equal(crypto.createHash('sha256').update(embedded).digest('hex'), pins['setup.ps1'].sha256);
});

test('F3 node-ready signal is anchored once, after Node is ready and before Claude', () => {
  const hooks = JSON.parse(read('source/setup-exe/engine-hooks.json')).files['setup.ps1'].hooks;
  const hook = hooks.find(h => h.id === 'runtime-node-ready');
  assert.ok(hook, 'real hook reached');
  assert.equal(hook.kind, 'before');
  assert.equal(hook.code, '    Signal-VisualRuntimeNodeReady');
  assert.equal(engine.split(hook.anchor).length - 1, 1, 'anchor reached exactly once');
  const at = invoke.indexOf(hook.anchor);
  assert.ok(at > invoke.indexOf("throw 'NODE_NOT_READY'"), 'after the Node decision');
  assert.ok(at > invoke.indexOf('Assert-SetupProxyNode'), 'after the proxy Node check');
  assert.ok(at < invoke.indexOf("Write-Step 3 'claude'"), 'before the Claude step');
  assert.doesNotMatch(JSON.stringify(hooks), /Write-Step 2 'git'/);
});

test('Claude folder joins the user PATH after install, only after welcome approval, never fatally', () => {
  assert.match(invoke, /Ensure-ClaudeInstalled\s+Add-ClaudeUserPath\s+Ensure-ClaudeSignedIn \(Find-Claude\)/);
  assert.ok(invoke.indexOf('Add-ClaudeUserPath') > invoke.indexOf("throw 'PREPARATION_NOT_APPROVED'"));
  const early = engine.slice(engine.indexOf('if ($PrepareClaudeOnly) {'));
  assert.doesNotMatch(early.slice(0, early.indexOf('exit 0')), /Add-ClaudeUserPath/, 'no PATH write before approval');
  const fn = engine.slice(engine.indexOf('function Add-ClaudeUserPath {'), engine.indexOf('function Confirm-Private'));
  assert.ok(fn.length > 0, 'real function reached');
  assert.match(fn, /Join-Path \$env:USERPROFILE '\.local\\bin'/);
  assert.match(fn, /Test-Path -LiteralPath \(Join-Path \$bin 'claude\.exe'\) -PathType Leaf\)\) \{ return \}/);
  assert.match(fn, /GetEnvironmentVariable\('Path','User'\)/);
  assert.match(fn, /OrdinalIgnoreCase\) \}\)\.Count -gt 0\) \{ return \}/);
  assert.match(fn, /SetEnvironmentVariable\('Path',\(@\(\$parts\+\$bin\) -join ';'\),'User'\)/);
  assert.match(fn, /\} catch \{ \}\s*\}\s*$/);
  assert.doesNotMatch(fn.replace(/^\s*#.*$/gm, ''), /setx|Machine|throw|Remove|\$env:Path=/i);
});

test('the user PATH decision keeps every entry and adds only the missing Claude folder', () => {
  // Projection of the production list logic (split, trim, drop empty, case-insensitive match, append).
  const bin = 'C:\\Users\\o\\.local\\bin';
  const decide = user => {
    const parts = String(user ?? '').split(';').map(s => s.trim()).filter(Boolean);
    const strip = s => s.replace(/\\+$/, '').toLowerCase();
    return parts.some(p => strip(p) === strip(bin)) ? null : [...parts, bin].join(';');
  };
  assert.equal(decide(null), bin);
  assert.equal(decide('C:\\a;C:\\b'), 'C:\\a;C:\\b;' + bin);
  assert.equal(decide('C:\\a;c:\\users\\o\\.local\\bin\\'), null);
});

test('no Setup step installs Git or runs bash; the only git run is the optional reuse probe', () => {
  const files = ['source/setup-exe/engine/setup.ps1', 'source/setup-exe/setup.ps1', 'source/setup-exe/visual-bridge.ps1',
    'source/setup-exe/engine-observer.ps1', 'source/setup-exe/visual-numbered.ps1', 'source/setup-exe/setup-control.ps1',
    'tests/fixtures/engine/start.ps1', 'tests/fixtures/engine/steps.ps1'];
  for (const name of fs.readdirSync(path.join(root, 'source/setup-exe')).filter(n => /\.(cs|js|mjs)$/.test(n))) {
    files.push('source/setup-exe/' + name);
  }
  for (const file of files) {
    const text = read(file);
    assert.doesNotMatch(text, /\bbash(\.exe)?\b/i, file + ' mentions bash');
    assert.doesNotMatch(text, /function Install-Git|GitUrl|GitSha256|Git-2\.\d|\/CURRENTUSER|git-for-windows/i, file + ' installs Git');
    assert.doesNotMatch(text, /Start-Process[^\n]*git/i, file + ' starts git');
  }
  assert.doesNotMatch(engine, /& \$Path --version/, 'no unbounded synchronous git run');
  const runs = [...engine.matchAll(/ProcessStartInfo\(\$Path,'--version'\)/g)];
  assert.equal(runs.length, 1, 'one git execution site');
  const site = engine.slice(engine.lastIndexOf('function ', runs[0].index), runs[0].index);
  assert.match(site, /^function Invoke-GitVersion\(\[string\]\$Path,\[int\]\$TimeoutMs=10000\)/);
  const reuse = engine.slice(engine.indexOf('function Use-ExistingGit {'), engine.indexOf('function Show-YesNo'));
  assert.match(reuse, /try \{ if \(-not \(Test-Git\)\) \{ return \} \} catch \{ return \}/);
  for (const kit of ['tests/fixtures/engine/start.ps1', 'tests/fixtures/engine/steps.ps1']) {
    assert.doesNotMatch(read(kit), /git\.exe|GitReady|& git\b/i, kit + ' runs git');
  }
});

test('preparation times drop with Git gone and every step and minute line remains', () => {
  const flow = JSON.parse(read('ui/flow.json'));
  for (const step of ['prepare', 'node', 'git', 'tool-claude']) {
    assert.equal(flow.workScreens[step].time, 'Usually 5-20 minutes on a new PC');
    assert.equal(flow.workScreens[step].maxMinutes, 20);
  }
  for (const step of ['node', 'git', 'tool-claude', 'kit']) assert.equal(flow.screens[step].time, 'Usually 5-20 minutes on a new PC');
  assert.equal(flow.screens.welcome.time, 'About 15–30 minutes with your accounts ready');
  assert.ok(flow.workSteps.includes('git') && flow.engineEmits.includes('git'), 'dormant git screen kept');
  assert.doesNotMatch(JSON.stringify(flow), /5-40 minutes|20–40 minutes/);
});

test('the optional Git probe has an absolute deadline: no pipes to drain, then the whole tree is stopped', () => {
  const fn = engine.slice(engine.indexOf('function Invoke-GitVersion('), engine.indexOf('function Test-Git'));
  assert.match(fn, /\$info\.UseShellExecute=\$false; \$info\.CreateNoWindow=\$true/);
  assert.doesNotMatch(fn, /Redirect|ReadToEnd|StandardOutput|StandardError|BeginOutputReadLine/, 'nothing can wait on a held output pipe');
  assert.match(fn, /if \(-not \$process\.WaitForExit\(\$TimeoutMs\)\) \{ Stop-GitProbeTree \$process; throw 'GIT_UNREADABLE' \}/);
  assert.match(fn, /if \(\$process\.ExitCode -ne 0\) \{ throw 'GIT_UNREADABLE' \}/);
  assert.match(fn, /finally \{ \$process\.Dispose\(\) \}/);
  const stop = engine.slice(engine.indexOf('function Stop-GitProbeTree('), engine.indexOf('function Invoke-GitVersion('));
  assert.match(stop, /System32\\taskkill\.exe'\),\('\/T \/F \/PID '\+\$Process\.Id\)/);
  assert.match(stop, /if \(\$killer\.WaitForExit\(\$waitMs\)\)/, 'tree stop is bounded');
  assert.match(stop, /\$stopped=\$killer\.ExitCode -eq 0/);
  assert.match(stop, /Get-CimInstance -ClassName Win32_Process .* -OperationTimeoutSec 1/);
  assert.match(stop, /Stop-Process -InputObject \$target -Force/);
  const test = engine.slice(engine.indexOf('function Test-Git {'), engine.indexOf('function Use-ExistingGit'));
  assert.match(test, /Invoke-GitVersion \$candidate\.Path\n/, 'production call uses the 10 s default');
  const native = read('tests/onewin18u-git-native-self-test.ps1');
  for (const mode of ['stall', 'holdpipe', 'stalltree']) assert.ok(native.includes("'" + mode + "'"), 'native case ' + mode);
  assert.ok(read('tests/engine-visual-self-test.ps1').includes("'tests/onewin18u-git-native-self-test.ps1'"), 'CI chain runs the stalled-git test');
});
