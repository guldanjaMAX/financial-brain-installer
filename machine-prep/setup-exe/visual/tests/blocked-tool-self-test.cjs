'use strict';
// Executes the production C# page selector after a small syntax-only projection.
// Native Windows companion covers the actual stop parser, classifier and controls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const native = read('source/setup-exe/NativeRecovery.cs');
let reached = 0;
function pageFor(stop) {
  const start = native.indexOf('        string check = stop == null ?');
  const end = native.indexOf('        return page;', start);
  assert.ok(start >= 0 && end > start, 'production selector reached');
  let body = native.slice(start, end + '        return page;'.length);
  body = body.replace('string check =', 'let check =').replace(/new RecoveryPage \{([\s\S]*?)\};/, (_, fields) =>
    '{' + fields.replace(/(\w+) = /g, '$1: ') + '};');
  reached++;
  return new Function('reason', 'stop', 'checkpoint', 'storageFailed', 'SetupFacts', 'NativeRecovery', 'NativeSetupProgress', body)(
    'control-lost', stop, 'fresh', false, { Is: (value, ...values) => values.includes(value) },
    { Instruction: () => 'fixture instruction' }, { Summary: () => 'No setup progress has been saved yet.' });
}
for (const tool of ['Node.js', 'Git', 'Claude Code']) {
  test(tool + ' blocked launch reaches a specific actionable recovery page', () => {
    const before = reached;
    const page = pageFor({ Check: 'tool-blocked', Step: 'prepare', IsToolBlocked: true,
      ToolName: tool, ToolFacts: 'Tool: ' + tool + '. Publisher: fixture publisher. Path: C:\\Tools\\tool.exe.',
      ItRequest: 'Please review and allow ' + tool + ' at "C:\\Tools\\tool.exe" for Financial Brain Setup.' });
    assert.equal(reached, before + 1, 'real selector executed');
    assert.equal(page.Key, 'tool-blocked');
    assert.match(page.Headline, new RegExp(tool.replace('.', '\\.')));
    assert.match(page.Body, /Windows denied Setup permission/);
    assert.match(page.Body, /Copy request for IT/);
    assert.match(page.Body, /after IT restores permission/);
    assert.match(page.Body, /Publisher: fixture publisher/);
    assert.match(page.Body, /Path: C:\\Tools/);
    assert.match(page.ItRequest, /^Please review and allow/);
    assert.equal(page.Primary, 'Try again');
  });
}
test('unknown, missing and unreadable tools retain generic recovery after reaching the selector', () => {
  for (const check of ['check-unavailable', 'node-missing', 'node-runtime', 'git-runtime', 'claude-runtime']) {
    const before = reached;
    assert.equal(pageFor({ Check: check, Step: 'prepare', IsToolBlocked: false }).Key, 'unexpected');
    assert.equal(reached, before + 1);
  }
});
test('reviewed sources keep their byte pins and every added overlay anchor is reached exactly', () => {
  const hooks = JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  let blockedSites = 0;
  for (const [file, rel] of [['setup.ps1', 'source/setup-exe/engine/setup.ps1'],
    ['start.ps1', 'tests/fixtures/engine/start.ps1'], ['steps.ps1', 'tests/fixtures/engine/steps.ps1']]) {
    const bytes = fs.readFileSync(path.join(root, rel));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), hooks[file].sha256);
    let source = bytes.toString('utf8').replace(/\r\n/g, '\n');
    for (const hook of hooks[file].hooks) {
      assert.equal(source.split(hook.anchor).length - 1, hook.count, file + ':' + hook.id);
      source = source.split(hook.anchor).join(hook.kind === 'before' ? hook.code + '\n' + hook.anchor :
        hook.kind === 'after' ? hook.anchor + '\n' + hook.code : hook.code);
      if (hook.id.startsWith('blocked-tool-')) blockedSites++;
    }
  }
  assert.equal(blockedSites, 1, 'required Node launch remains covered; optional Git cannot emit a blocking stop');
});
test('copy control, narrow viewport and 16px floor are wired in the real native panel', () => {
  assert.ok(/Name = "RecoveryItRequest"/.test(native));
  assert.ok(/ReadOnly = true[\s\S]*?WordWrap = true/.test(native));
  assert.ok(/Clipboard.SetText\(Page.ItRequest\)/.test(native));
  assert.ok(/CopyItRequest.SetBounds\(x,.*width,/.test(native));
  assert.ok(/Math.Max\(16, pixels\)/.test(native));
  assert.ok(/AutoScrollMinSize = new Size\(0,/.test(native));
  assert.ok(/Secondary == null \|\| CopyItRequest == null \|\| layingOut/.test(native), 'constructor layout waits for all controls');
});

test('real native-error predicate classifies only known launch denials, including wrapped exceptions', () => {
  const source = read('source/setup-exe/SetupHelp.cs');
  const first = source.indexOf('        bool blocked = false;');
  const last = source.indexOf('    private static SetupStop Blocked(', first);
  assert.ok(first > 0 && last > first, 'production classifier reached');
  let body = source.slice(first, last).replace(/\n    }\s*$/, '');
  body = body.replace('bool blocked =', 'let blocked =').replace(
    'cause as System.ComponentModel.Win32Exception', 'cause.IsWin32 ? cause : null');
  const classify = new Function('step', 'tool', 'path', 'failure', 'Blocked', body);
  for (const code of [5, 1260, 577, 225, 226, 2, 3, 4, 6, 87, 193, 224, 227, 576, 578, 740, 1259, 1261]) {
    let reads = 0, blockedCalls = 0;
    const error = { IsWin32: true, get NativeErrorCode() { reads++; return code; }, InnerException: null };
    const result = classify('prepare', 'node', 'C:\\Tools\\node.exe', { IsWin32: false, InnerException: error },
      () => { blockedCalls++; return 'blocked'; });
    assert.ok(reads > 0, 'native code decision reached for ' + code);
    const expected = [5, 1260, 577, 225, 226].includes(code);
    assert.equal(result, expected ? 'blocked' : null);
    assert.equal(blockedCalls, Number(expected));
  }
});

test('bounded transport state belongs to the real output-tail class and native suite is required', () => {
  const source = read('source/setup-exe/SetupHelp.cs');
  const tail = source.slice(source.indexOf('internal sealed class EngineOutputTail'), source.indexOf('internal sealed class HelpEnvelope'));
  for (const text of ['StringBuilder blockedFrame', 'int blockedPart', 'Regex BlockedPart',
    'blockedFrame.Length + part.Groups[2].Value.Length <= SetupStop.MaxLine', 'blocked != null && blocked.IsToolBlocked'])
    assert.ok(tail.includes(text), text);
  assert.ok(tail.includes('new char[128]'), 'ordinary terminal capture stays bounded at its existing limit');
  const suite = read('tests/engine-visual-self-test.ps1');
  assert.ok(suite.includes("'tests/blocked-tool-native-self-test.ps1'"));
  assert.match(suite, /Assert-GateResult \(\$LASTEXITCODE -eq 0\) 'BLOCKED_TOOL_SUITE_FAILED'/);
  const bridge = read('source/setup-exe/visual-bridge.ps1');
  const method = bridge.slice(bridge.indexOf('function Get-VisualClaudeAuthStatus('), bridge.indexOf('function Request-VisualClaudeRecovery('));
  assert.ok(method.includes('StatusWithDiagnostic($Claude)'));
  assert.ok(method.indexOf("throw 'VISUAL_TOOL_BLOCKED'") < method.indexOf("Write-VisualClaudeStatus 'claude' 'failed'"),
    'known Claude launch block reaches specific recovery before generic auth handling');
});
