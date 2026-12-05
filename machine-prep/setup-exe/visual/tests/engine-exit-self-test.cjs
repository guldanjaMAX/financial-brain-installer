'use strict';
// Offline source contracts only. The PS5.1 companion executes the production
// compiler, bridge function and extracted Recover method without external tools.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('all eleven exits, including both early-helper exits, are in the real pinned engine sources', () => {
  const pins = JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  const cases = [
    ['start.ps1', 'tests/fixtures/engine/start.ps1', [995, 1004, 1022, 1141, 1147]],
    ['steps.ps1', 'tests/fixtures/engine/steps.ps1', [1573, 1577]],
    ['setup.ps1', 'source/setup-exe/engine/setup.ps1', [920, 924, 927, 931]],
  ];
  let sites = 0;
  for (const [name, rel, lines] of cases) {
    const bytes = fs.readFileSync(path.join(root, rel));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), pins[name].sha256);
    const exits = [...bytes.toString('utf8').matchAll(/^[ \t]*exit ([01])\r?$/gm)];
    assert.deepEqual(exits.map(m => bytes.toString('utf8').slice(0, m.index).split('\n').length), lines);
    sites += exits.length;
  }
  assert.equal(sites, 11, 'nonempty exact inventory, including early success and failure');
});

test('the production compiler rewrites only script-scope AST exits before compilation', () => {
  const source = read('source/setup-exe/engine-observer.ps1');
  const start = source.indexOf('function Get-VisualEngineScript(');
  const end = source.indexOf('function Write-VisualToolStage(', start);
  assert.ok(start >= 0 && end > start, 'reached real compiler');
  const compiler = source.slice(start, end);
  assert.match(compiler, /ExitStatementAst/);
  assert.match(compiler, /ScriptBlockAst/);
  assert.match(compiler, /ExpandableStringExpressionAst/);
  assert.match(compiler, /\$global:LASTEXITCODE=/);
  assert.match(compiler, /; return/);
  assert.ok(compiler.indexOf('$text.Remove(') < compiler.lastIndexOf('::ParseInput('));
  assert.ok(compiler.lastIndexOf('::ParseInput(') < compiler.indexOf('return $ast.GetScriptBlock()'));
  assert.match(compiler, /Sort-Object[^\n]*StartOffset[^\n]*-Descending/);
});

test('choosing later clears the latched Claude failure before returning', () => {
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  const start = bridge.indexOf('function Request-VisualClaudeRecovery(');
  const end = bridge.indexOf('function Invoke-VisualClaudeReadiness(', start);
  assert.ok(start >= 0 && end > start, 'reached owner recovery choice');
  const recovery = bridge.slice(start, end);
  assert.match(recovery, /Write-VisualClaudeStatus \$Operation 'failed' \$Reason/);
  assert.match(recovery, /if \(\$reply.action -ceq 'later'\) \{[^}]*Write-VisualClaudeStatus 'claude' 'paused' 'setup-paused'[^}]*\}/);
  assert.ok(recovery.indexOf("'paused' 'setup-paused'") < recovery.indexOf('return $reply.action'));
});

test('generic engine stops require the Claude engine stage before an auth relabel', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  const start = host.indexOf('private void Recover(');
  const end = host.indexOf('private void ShowRecovery(', start);
  assert.ok(start >= 0 && end > start, 'reached actual recovery decision');
  const recover = host.slice(start, end);
  assert.match(recover, /reason == "control-lost" \|\| reason == "engine-exited"/);
  assert.match(recover, /else if \(claudeStatusFailed && engineOutput != null && engineOutput.Stage == "claude"\) reason = "claude-sign-in-failed";/);
});

test('auth recovery never borrows the engine exit code', () => {
  const source = read('source/setup-exe/SetupHelp.cs');
  const start = source.indexOf('internal static SetupStop ForRecovery(');
  assert.ok(start >= 0, 'reached real stop factory');
  const factory = source.slice(start, source.indexOf('internal sealed class SetupStopJournal', start));
  assert.match(factory, /case "claude-sign-in-failed": return Create\(stage \?\? "claude", "claude-auth"\);/);
  assert.match(factory, /case "engine-exited": return Create\(stage \?\? "launcher", "engine-exit", exit\);/);
});

test('the Windows engine stage requires the exit regression to pass', () => {
  const engine = read('tests/engine-visual-self-test.ps1');
  const call = engine.indexOf("'tests/engine-exit-self-test.ps1'");
  const check = engine.indexOf("Assert-GateResult ($LASTEXITCODE -eq 0) 'ENGINE_EXIT_SUITE_FAILED'");
  assert.ok(call >= 0 && check > call, 'reached required native regression call and exit check');
  assert.ok(check < engine.indexOf("'tests/engine-source-self-test.ps1'"));
});
