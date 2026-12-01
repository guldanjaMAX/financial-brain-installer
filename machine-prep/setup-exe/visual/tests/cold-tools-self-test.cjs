'use strict';
// Offline source contracts plus the real progress reducer. Native behavior is covered
// by cold-tools-native-self-test.ps1; these checks do not execute PowerShell or C#.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const bridge = read('source/setup-exe/visual-bridge.ps1');
const doctor = bridge.slice(bridge.indexOf('function Invoke-InstallerDoctor('), bridge.indexOf('function Test-VisualWranglerKeyring('));

test('cold tools gets ten minutes per attempt', () => {
  assert.match(doctor, /\$TimeoutMilliseconds=600000\)/);
  assert.match(doctor, /RunInstallerToolsWithDiagnostic\([^\n]*\$TimeoutMilliseconds/);
});

test('only a deferred timeout gets one automatic retry, before the blocking decision', () => {
  const retry = doctor.indexOf("if ($deferred -and $result -ceq 'timeout' -and $deferredTimeoutRetries -lt 1)");
  const block = doctor.indexOf("if ($deferred -or $result -cnotin @('timeout','claude-pending'))");
  assert.ok(retry >= 0 && block > retry, 'retry must be reached before the deferred hard stop');
  assert.match(doctor, /\$deferredTimeoutRetries=0/);
  const body = doctor.slice(retry, block);
  assert.match(body, /\$deferredTimeoutRetries\+\+/);
  assert.match(body, /Replace\('Engine stop ','Engine pending '\)/);
  assert.match(body, /continue/);
  assert.match(doctor.slice(block), /Write-Host \$attempt\.DiagnosticLine\s+throw 'TOOLS_FAILED'/);
  assert.match(doctor, /if \(\$result -ceq 'verified'\)/);
});

test('recovery uses the verified tools timeout marker and does not force helper-loss copy', () => {
  const source = read('source/setup-exe/NativeRecovery.cs');
  assert.match(source, /case "tools-timeout": return "[^"]*10 minutes[^"]*";/);
  assert.match(source, /stop != null && stop\.Check == "tools-timeout" \? Instruction\("tools-timeout"\)/);
  assert.doesNotMatch(source, /retry == null \? Instruction\(detail \?\? reason\) : Instruction\("control-lost"\)/);
  assert.match(source, /case "setup-interrupted": return "Setup was interrupted\./);
});

test('unfinished tools preparation already resumes through tools; it cannot be declared ready', () => {
  const start = read('tests/fixtures/engine/start.ps1').replace(/\r\n/g, '\n');
  assert.match(start, /\$owned=\(Get-Content -LiteralPath \$marker -Raw\) -ceq 'Financial Brain Setup 0\.4\.36'/);
  assert.match(start, /return \[pscustomobject\]@\{Prepared=\$prepared;First=\$first;PrepareAt=\$prepareAt\}/);
  assert.match(start, /if \(-not \$resume -or \$resume\.PrepareAt -cne 'shortcut'\) \{\s+Invoke-ProductTools/);
  assert.ok(start.indexOf('Invoke-ProductTools $claude $node $brain') < start.indexOf("[IO.File]::WriteAllText((Join-Path $script:Run 'START-READY.txt')"));
});

test('Elapsed stays available after two and ten minutes on the actual working state', () => {
  const forms = require(path.join(root, 'ui/setup-forms.js'));
  let state = { ...forms.initial(), lease: '1'.repeat(32), view: 'working', stageTick: 1000, now: 1000 };
  for (const now of [122000, 602000, 1202000]) {
    state = forms.reduce(state, { type: 'clock', now });
    assert.match(forms.timing(state).elapsed, /^Elapsed /);
  }
  const app = read('ui/app.js');
  assert.match(app, /status\.hidden = !!paused \|\| !times\.elapsed/);
});
