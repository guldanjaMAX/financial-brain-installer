// Offline wiring checks; Windows fixtures exercise the real trust/diagnostic decisions.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const source = p => read('source/setup-exe/' + p);
test('release build has a trust gate before manifest hashing and zip creation', () => {
  const build = source('build.ps1');
  assert.match(build, /\[switch\]\$PrepareBundle/);
  assert.match(build, /\[switch\]\$CompleteBundle/);
  const gate = build.indexOf('Assert-BundlePeSignatures $bundle');
  assert.ok(gate > 0 && gate < build.indexOf('$manifest=[ordered]@{}'));
  assert.ok(build.indexOf('if ($PrepareBundle) { return }') < gate);
  assert.match(build, /if \(\$CompleteBundle\)/);
});
test('trust gate enumerates recursively and fails unsigned PEs', () => {
  const gate = source('verify-bundle-signatures.ps1');
  assert.match(gate, /Get-ChildItem[^\n]+-Recurse/);
  assert.match(gate, /Get-AuthenticodeSignature -LiteralPath/);
  assert.match(gate, /BUNDLE_PE_SIGNATURE_REQUIRED/);
  assert.match(gate, /ExpectedPublisher/);
});
test('owner signing workflow signs the inner host before completing the bundle', () => {
  const workflow = fs.readFileSync(path.resolve(root, '../../../.github/workflows/setup-exe-signing.yml'), 'utf8');
  const visual = workflow.slice(workflow.indexOf('  windows-sign-visual:'), workflow.indexOf('  fresh-windows-visual:'));
  const prepare = visual.indexOf('-PrepareBundle');
  const sign = visual.indexOf('\\bundle\\VisualHost.dll');
  const complete = visual.indexOf('-CompleteBundle');
  assert.ok(prepare > 0 && sign > prepare && complete > sign);
  assert.ok(complete < visual.indexOf('files: ${{ github.workspace }}\\dist\\FinancialBrainSetup-Visual'));
  assert.match(visual, /Assert-BundlePeSignatures/);
  assert.match(visual, /ExpectedPublisher/);
  for (const job of [visual, workflow.slice(workflow.indexOf('  windows-sign-visual-test:'))]) {
    const actions = [...job.matchAll(/uses: azure\/artifact-signing-action@([0-9a-f]+)[\s\S]*?(?=      - name:|$)/g)];
    assert.equal(actions.length, 2, 'one inner and one outer signing action');
    for (const action of actions) {
      assert.equal(action[1].length, 40);
      assert.match(action[0], /certificate-profile-name: \$\{\{ vars.ARTIFACT_SIGNING_PROFILE \}\}/);
      assert.doesNotMatch(action[0], /files:[^\n]*Microsoft\.Web|files:[^\n]*WebView2Loader/);
    }
  }
  const testJob = workflow.slice(workflow.indexOf('  windows-sign-visual-test:'));
  assert.ok(testJob.includes('-PrepareBundle') && testJob.includes('-CompleteBundle'));
  assert.ok(testJob.includes('\\bundle\\VisualHost.dll'));
});
test('SDK preparation still verifies original Microsoft signatures and pinned hashes', () => {
  assert.match(source('prepare-webview-sdk.ps1'), /Assert-ReviewedWebViewSdk \$Destination \$lock/);
  assert.match(source('verify-webview-sdk.ps1'), /SDK_MICROSOFT_SIGNATURE_REQUIRED/);
});
test('launcher records caught exception on the path that reaches native recovery', () => {
  const launcher = source('VisualLauncher.cs');
  assert.match(launcher, /log.AddSdkFailure\(failure\)/);
  assert.match(launcher, /NativeRecovery.ShowInitial\(startupFailure, log.Tail\(\)/);
  assert.match(source('VisualHost.cs'), /catch \(Exception failure\) \{\s*log.AddSdkFailure\(failure\)/);
});
test('diagnostic uses bounded known types and HRESULT, never exception messages', () => {
  const help = source('SetupHelp.cs');
  const start = help.indexOf('internal void AddSdkFailure');
  assert.ok(start > 0);
  const diagnostic = help.slice(start, help.indexOf('internal void Add(Event', start));
  assert.match(diagnostic, /TargetInvocationException/);
  assert.match(diagnostic, /TypeInitializationException/);
  assert.match(diagnostic, /HResult.ToString\("X8", CultureInfo.InvariantCulture\)/);
  assert.doesNotMatch(diagnostic, /\.Message|\.ToString\(\)|\.StackTrace|\.FileName|\.FullName/);
  assert.match(help, /SdkFailureLine.IsMatch\(line\)/);
});
test('native regression covers real unsigned fixture and decoded help envelope', () => {
  const fixture = read('tests/sacsign1204-native-self-test.ps1');
  assert.match(fixture, /Get-AuthenticodeSignature/);
  assert.match(fixture, /SignatureCalls -eq 1/);
  assert.match(fixture, /BUNDLE_PE_SIGNATURE_REQUIRED/);
  assert.match(fixture, /envelope.Encode\(\)/);
  assert.match(fixture, /Deserialize<Dictionary<string, object>>/);
  assert.match(fixture, /SetupLaunchLog.Valid/);
  assert.match(fixture, /new PinnedHelpTransport/);
});
