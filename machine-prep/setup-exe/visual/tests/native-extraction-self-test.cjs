'use strict';
// Source-only checks. No PowerShell, compiler, CLI, browser or endpoint is started.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
const source = name => read('source/setup-exe/' + name);
const fixture = name => read('tests/fixtures/' + name);
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Mirror the PowerShell helper's deliberately narrow, indentation-based grammar.
// Balanced braces are an additional static check, not a claim of C# compilation.
function block(text, marker) {
  assert.ok(marker.length, 'nonempty declaration marker');
  const starts = [...text.matchAll(new RegExp('^' + escape(marker), 'gm'))];
  assert.equal(starts.length, 1, 'unique production declaration: ' + marker.trim());
  const indent = marker.match(/^ */)[0];
  const found = text.match(new RegExp('^' + escape(marker) + '[^\r\n]*\r?\n' + indent + '\\{.*?^' + indent + '\\}\\r?$', 'ms'));
  assert.ok(found, 'complete production declaration: ' + marker.trim());
  return found[0] + '\n';
}
function balanced(text, expectedRoots = 1) {
  const code = text.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|@"(?:[^"]|"")*"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, '');
  let depth = 0, roots = 0;
  for (const char of code) {
    if (char === '{') { if (depth === 0) roots++; depth++; }
    if (char === '}') { depth--; assert.ok(depth >= 0, 'no unmatched closing brace'); }
  }
  assert.equal(depth, 0, 'balanced C# braces after strings and comments');
  assert.equal(roots, expectedRoots, 'exactly the expected declaration bodies, with no neighbouring member');
  assert.match(code.trim(), /}$/, 'ends at its own closing brace');
}
function between(text, from, to) {
  const a = text.indexOf(from), b = text.indexOf(to, a + 1);
  assert.ok(a >= 0 && b > a, 'range decision reached');
  return text.slice(a, b);
}
const scripts = [
  'finishcrash1202-native', 'finishpolish1202', 'browseropen2-copy-native',
  'finish-refresh', 'finish-claude', 'open-brain', 'dailyfolder2-native',
];
const input = { broker: 'SetupBroker.cs', hostSource: 'VisualHost.cs', source: 'VisualHost.cs',
  native: 'NativeRecovery.cs', recovery: 'NativeRecovery.cs', launcher: 'VisualLauncher.cs' };

test('native extractor fails on missing, duplicated and truncated declaration markers', () => {
  const helper = fixture('native-source-block.ps1');
  assert.ok(helper.includes("$pattern='(?ms)^'+[regex]::Escape($Marker)+'[^\\r\\n]*\\r?\\n'+$indent+'\\{.*?^'+$indent+'\\}\\r?$'"), 'PowerShell and Node use the same selection pattern');
  const sample = '    private void Probe()\n    {\n        var text="}"; // {\n        if (true) { }\n    }\n';
  balanced(block(sample, '    private void Probe('));
  balanced(block(sample.replace(/\n/g, '\r\n'), '    private void Probe('));
  assert.throws(() => block(sample, 'missing'), /unique production declaration/);
  assert.throws(() => block(sample + sample, '    private void Probe('), /unique production declaration/);
  assert.throws(() => block(sample.slice(0, sample.lastIndexOf('    }')), '    private void Probe('), /complete production declaration/);
  assert.throws(() => balanced('void Probe() {'), /balanced C# braces/);
});

for (const name of scripts) {
  test(name + ' extracts complete, balanced production declarations', () => {
    const script = read('tests/' + name + '-self-test.ps1');
    assert.match(script, /\. \(Join-Path \$PSScriptRoot 'fixtures\/native-source-block\.ps1'\)/);
    const calls = [...script.matchAll(/Get-NativeSourceBlock \$(\w+) '([^']+)'/g)];
    assert.ok(calls.length >= 2, 'actual extraction calls reached');
    for (const [, variable, marker] of calls) {
      assert.ok(input[variable], 'known production input');
      balanced(block(source(input[variable]), marker));
    }
  });
}

test('finish-crash selects its rerun class without startup process cleanup', () => {
  const script = read('tests/finishcrash1202-native-self-test.ps1');
  assert.match(script, /\$rerun=Get-NativeSourceBlock \$launcher 'internal static class FinishedSetupRerun'/);
  const actual = block(source('VisualLauncher.cs'), 'internal static class FinishedSetupRerun');
  assert.match(actual, /internal static bool Offer\(/, 'rerun decision reached');
  assert.doesNotMatch(actual, /SetupInstanceControl|StopEarlier/);
});

test('finishpolish and clipboard probes compile only their intended host methods', () => {
  for (const name of ['finishpolish1202', 'browseropen2-copy-native']) {
    const script = read('tests/' + name + '-self-test.ps1');
    const calls = [...script.matchAll(/Get-NativeSourceBlock \$source '([^']+)'/g)];
    const actual = calls.map(([, marker]) => block(source('VisualHost.cs'), marker)).join('\n');
    assert.match(actual, /private bool CanReconnect\(/, 'finish capability decision reached');
    assert.doesNotMatch(actual, /CopyFinishedText|SaveBankKeys|BeginRuntimePreparation/);
  }
  const host = source('VisualHost.cs');
  // The remaining dispatch field + helper range is intentional and independent.
  const helpers = between(host, '    private readonly Dictionary<string, BrowserDispatch> directBrowsers', '    private void CopyBrowserLink(');
  assert.match(helpers, /private Task<bool> OpenDirectBrowser\(/);
  assert.match(helpers, /private async void QueueFinishedBrowser\(/);
  balanced(helpers, 2);
  balanced(block(host, '    private Task<bool> OpenDirectBrowser('));
  balanced(block(host, '    private async void QueueFinishedBrowser('));
  balanced(block(source('ProviderSurface.cs'), 'internal sealed class BrowserDispatch'));
});

test('finish-refresh stop probe cannot acquire bank or runtime dependencies', () => {
  const script = read('tests/finish-refresh-self-test.ps1');
  assert.match(script, /Get-NativeSourceBlock \$hostSource '    private bool RequestFinishCheckStop\('/);
  const stop = block(source('VisualHost.cs'), '    private bool RequestFinishCheckStop(');
  assert.match(stop, /finishChecksActive/, 'stop decision reached');
  assert.doesNotMatch(stop, /ShowBankKeys|SaveBankKeys|RuntimePreparation/);
});

for (const name of ['finish-refresh-native.cs', 'dailyfolder2-native.cs']) {
  test(name + ' provides all finish broker fixture dependencies', () => {
    const method = block(source('SetupBroker.cs'), '    private void ProjectJourney(');
    const harness = fixture(name);
    assert.match(method, /SetupCatalogue.Revision\(payload\["revision"\]\)/, 'creation branch is compiled');
    assert.match(harness, /static bool Revision\(object value\) \{ return ControlJson.Integer\(value, 1, Int32.MaxValue\); \}/);
    assert.match(method, /operation == null/);
    assert.match(harness, /\bobject operation = null;/);
    assert.match(harness, /probe.Receive\(frame\)/, 'real finish projection remains exercised');
    assert.match(harness, /leaseChecks == reached \+ 1/, 'negative decision counter retained');
  });
}

test('shared Claude and passkey fixture adapts the awaited runtime and browser boundaries', () => {
  const method = block(source('VisualHost.cs'), '    private async Task StartEngine(');
  const harness = fixture('finish-claude-host.cs');
  assert.match(method, /await runtimePreparation.Started/);
  assert.match(harness, /FakePreparation runtimePreparation = null;/);
  assert.match(method, /await OpenFinishedAddressAsync\(\)/);
  const browser = block(harness, '    Task<bool> OpenFinishedAddressAsync(');
  assert.match(browser, /opens\+\+;/, 'navigation decision counter retained');
  assert.match(browser, /mode=="browser-failed"/);
  assert.match(browser, /return Task.FromResult\(true\);/);
  assert.doesNotMatch(browser, /Process.Start|OpenDirectBrowser|QueueFinishedBrowser/);
  assert.match(harness, /host.childCalls!=1/);
  assert.match(harness, /host.opens!=\(triedOpen\?1:0\)/);
});

test('optional recovery prefixes close cleanly at the intentional inert recovery boundary', () => {
  const host = source('VisualHost.cs');
  const prefix = between(host, '    private void Recover(', '        if (fixtureOnly)');
  assert.match(prefix, /if \(finishedClaudeActive\)/, 'real optional recovery decision retained');
  balanced(prefix + '        generalRecoveries++;\n    }\n');
  for (const name of ['finish-claude', 'open-brain']) {
    const script = read('tests/' + name + '-self-test.ps1');
    assert.match(script, /\$recover=\$hostSource.IndexOf\('    private void Recover\('/);
    assert.match(script, /\$recoverEnd=\$hostSource.IndexOf\('        if \(fixtureOnly\)',\$recover\)/);
    assert.match(script, /\$hostSource.Substring\(\$recover,\$recoverEnd-\$recover\)\+"        generalRecoveries\+\+;`n    }`n"/);
  }
});

test('kitpath standalone fixture includes every anchor consumed by the actual launcher', () => {
  const script = read('tests/kitpath1204-native-self-test.ps1');
  const names = script.match(/foreach \(\$name in @\(([^\n]+)\)\)/)[1].match(/'([^']+)'/g).map(name => name.slice(1, -1));
  assert.ok(names.includes('Write-FolderShortcut'), 'shortcut definition retained in the inert entry');
  const original = fixture('engine/start.ps1');
  const inert = names.map(name => {
    const start = original.indexOf('function ' + name);
    const end = original.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start, 'fixture function exists: ' + name);
    return original.slice(start, end + 2);
  }).join('\n');
  const encoded = source('engine/setup.ps1').match(/\$changes=ConvertFrom-Json[^\n]+FromBase64String\('([^']+)'/)[1];
  const changes = JSON.parse(Buffer.from(encoded, 'base64'));
  assert.ok(changes.length > 0, 'real standalone overlay reached');
  for (const change of changes) assert.equal(inert.split(change.anchor).length - 1, 1, 'exact standalone overlay anchor');
  assert.match(script, /STANDALONE_FUNCTION_MISSING_/);
  assert.match(script, /standalone-original-bytes-untouched/);
});
