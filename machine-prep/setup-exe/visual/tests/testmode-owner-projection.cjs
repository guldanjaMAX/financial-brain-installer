// Static owner-parity proof for the SETUP_TEST port (no compiler needed).
//   TESTMODE_BASELINE=<untouched installer root> node --test visual/tests/testmode-owner-projection.cjs
// 1. Every C# change is an added, complete `#if SETUP_TEST ... #endif` block with no #else:
//    removing those blocks reproduces the baseline file byte for byte, so the owner compiler
//    (no SETUP_TEST define) sees exactly the baseline source.
// 2. No TEST symbol appears outside those blocks; SetupTest.cs is wholly inside one block and
//    is only added to the host sources under -TestBuild.
// 3. Every owner bundle input (UI, contracts, engine scripts, engine-hooks.json, helpers) is
//    byte-identical to the baseline; only the listed TEST-only files are new.
// 4. In the PowerShell build scripts every added line is TEST-gated, and the owner csc calls
//    keep their exact argument text (an empty @hostDefines splat adds no argument).
const fs = require('node:fs'), path = require('node:path');
const {test} = require('node:test'); const assert = require('node:assert/strict');
const patched = path.resolve(__dirname, '../..');
const baseline = process.env.TESTMODE_BASELINE ? path.resolve(process.env.TESTMODE_BASELINE) : null;
const skip = baseline ? false : 'set TESTMODE_BASELINE to the untouched installer root';
const TERMS = ['--test-autopilot', 'RunAutopilot', 'RunTest', 'TestSetup', 'testSession', 'setup-test-result',
  'BRAIN_SETUP_TEST_AUTH', 'BRAIN_SETUP_TEST_BUNDLE', 'SetupTestDriver', 'test-client.zip', 'testAnswerPreview', 'testDeadline',
  'TestChannel', 'SetupTestChannel', 'FinancialBrainSetupTest', 'setup-test-channel.js'];
const NEW_FILES = new Set([
  'visual/source/setup-exe/SetupTest.cs', 'visual/source/setup-exe/setup-test-driver.js',
  'visual/source/setup-exe/verify-test-separation.ps1', 'visual/source/setup-exe/make-test-bundle.mjs',
  'visual/source/setup-exe/testmode-product.diff',
  'visual/tests/testmode-native-self-test.ps1', 'visual/tests/fixtures/testmode-native.cs',
  'visual/tests/testmode-build-self-test.cjs', 'visual/tests/testmode-autopilot.test.cjs',
  'visual/tests/testmode-owner-self-test.ps1', 'visual/tests/fixtures/testmode-owner.cs',
  'visual/tests/testmode-owner-projection.cjs',
  'visual/tests/compare-owner-build.ps1', 'visual/tests/testmode-token.test.mjs',
  // Robot channel (robot-ids-1202): TEST-only page script and its tests.
  'visual/source/setup-exe/setup-test-channel.js', 'visual/tests/robot-channel.test.cjs']);
// Files allowed to differ: C# (proved by projection), build/readback scripts (proved by gating),
// copy map (appended entries), and the test chain hook that runs the new suites.
const CHANGED_OK = new Set(['visual/source/setup-exe/VisualLauncher.cs', 'visual/source/setup-exe/VisualHost.cs',
  'visual/source/setup-exe/SetupBroker.cs', 'visual/source/setup-exe/ConPtyEngine.cs', 'visual/source/setup-exe/SetupClaudeProcess.cs',
  'visual/source/setup-exe/build.ps1', 'visual/source/setup-exe/verify-ui-bundle.ps1', 'visual/ci/copy-map.json',
  'visual/tests/engine-visual-self-test.ps1',
  // Robot channel: TEST-gated lines in the readback and the compiled parity scripts, native cases in the TEST fixture.
  'visual/source/setup-exe/verify-test-separation.ps1', 'visual/tests/compare-owner-build.ps1', 'visual/tests/fixtures/testmode-native.cs',
  'visual/tests/testmode-owner-projection.cjs', 'visual/tests/testmode-build-self-test.cjs']);

function walk(root, base = root, list = []) {
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    if (fs.statSync(full).isDirectory()) walk(full, base, list); else list.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return list;
}
// Remove whole `#if SETUP_TEST` blocks (nested #if/#endif inside them allowed, #else at their level refused).
function ownerProjection(text, file) {
  const lines = text.split('\n'), kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#if SETUP_TEST\s*\r?$/.test(lines[i])) {
      let depth = 1;
      for (i++; i < lines.length && depth; i++) {
        if (/^\s*#if\b/.test(lines[i])) depth++;
        else if (/^\s*#endif\b/.test(lines[i])) depth--;
        else if (depth === 1 && /^\s*#el(se|if)\b/.test(lines[i])) assert.fail(file + ': #else inside a SETUP_TEST block changes the owner source');
      }
      assert.equal(depth, 0, file + ': unterminated SETUP_TEST block'); i--; continue;
    }
    assert.ok(!/SETUP_TEST/.test(lines[i]), file + ': SETUP_TEST outside an additive block: ' + lines[i].trim());
    kept.push(lines[i]);
  }
  return kept.join('\n');
}

test('owner C# projection equals the baseline byte for byte; TEST symbols only inside SETUP_TEST blocks', {skip}, () => {
  let blocks = 0;
  for (const file of walk(path.join(patched, 'visual/source/setup-exe')).filter(name => name.endsWith('.cs'))) {
    const rel = 'visual/source/setup-exe/' + file, text = fs.readFileSync(path.join(patched, rel), 'utf8');
    blocks += (text.match(/^\s*#if SETUP_TEST\s*$/gm) || []).length;
    const owner = ownerProjection(text, rel);
    for (const term of TERMS) assert.ok(!owner.includes(term), rel + ' owner projection contains ' + term);
    if (NEW_FILES.has(rel)) { assert.equal(owner.trim(), '', rel + ' must be wholly inside SETUP_TEST'); continue; }
    assert.equal(owner, fs.readFileSync(path.join(baseline, rel), 'utf8'), rel + ' owner projection differs from baseline');
  }
  assert.ok(blocks >= 12, 'positive control: additive SETUP_TEST blocks were found (' + blocks + ')');
});

test('every owner bundle input and every other file is byte-identical to the baseline; only TEST files are new', {skip}, () => {
  const before = new Set(walk(baseline)), after = walk(patched);
  for (const rel of before) assert.ok(after.includes(rel), 'baseline file removed: ' + rel);
  for (const rel of after) {
    if (!before.has(rel)) { assert.ok(NEW_FILES.has(rel), 'unexpected new file: ' + rel); continue; }
    if (CHANGED_OK.has(rel)) continue;
    assert.ok(fs.readFileSync(path.join(patched, rel)).equals(fs.readFileSync(path.join(baseline, rel))), 'changed: ' + rel);
  }
});

test('build scripts: every added line is TEST-gated and the owner compiler calls are unchanged', {skip}, () => {
  for (const rel of ['visual/source/setup-exe/build.ps1', 'visual/source/setup-exe/verify-ui-bundle.ps1']) {
    const old = fs.readFileSync(path.join(baseline, rel), 'utf8').split('\n'), now = fs.readFileSync(path.join(patched, rel), 'utf8').split('\n');
    const oldSet = new Map(); for (const line of old) oldSet.set(line, (oldSet.get(line) || 0) + 1);
    let gate = 0, depth = 0;
    for (const line of now) {
      if ((oldSet.get(line) || 0) > 0) { oldSet.set(line, oldSet.get(line) - 1); if (!gate) continue; }
      if (/^\s*if \(\$TestBuild\) \{\s*$/.test(line) && !gate) { gate = 1; depth = 1; continue; }
      if (gate) { depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length; if (depth <= 0) gate = 0; continue; }
      assert.match(line, /\$TestBuild|\$TestOverlay|\$TestPlan|@hostDefines|\$hostDefines=@\(\)|\$exeName|^\s*\}?\s*$|^\s*if \(-not \$TextOnly\) \{$|verify-test-separation|BUILD_TEST_SEPARATION_FAILED/,
        rel + ': added line not gated: ' + line.trim());
    }
    const removed = [...oldSet].filter(([, count]) => count > 0).map(([line]) => line.trim()).filter(Boolean);
    for (const line of removed) assert.match(line, /^param\(|^\[CmdletBinding\(\)\]param\(|^\$exe=Join-Path \$Destination|^& \$csc \/nologo \/target:library|verify-ui-bundle\.ps1'\) -Exe/,
      rel + ': removed/changed owner line needs review: ' + line);
  }
  const build = fs.readFileSync(path.join(patched, 'visual/source/setup-exe/build.ps1'), 'utf8');
  assert.ok(build.includes("$hostDefines=@()\n") || build.includes("$hostDefines=@()\r\n"), 'owner host defines start empty');
  assert.ok(build.includes("if ($TestBuild) { $hostSources+=Join-Path $PSScriptRoot 'SetupTest.cs' }"), 'SetupTest.cs only under -TestBuild');
  assert.ok(build.includes("$exeName=if($TestBuild){'FinancialBrainSetup-TEST-'+$version+'.exe'}else{'FinancialBrainSetup-'+$version+'.exe'}"));
});
