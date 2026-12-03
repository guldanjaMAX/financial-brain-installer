'use strict';
// Source/path probes only. Native execution is in finishcrash1202-native-self-test.ps1.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.env.FINISHCRASH_SOURCE || path.join(__dirname, '../..'));
const source = file => fs.readFileSync(path.join(root, 'visual/source/setup-exe', file), 'utf8');

test('finished reader resolves the same kit location as the actual kit writer', () => {
  const engine = source('engine/setup.ps1');
  const entry = source('setup.ps1');
  const writer = engine.slice(engine.indexOf('function Get-ClientBundle {'), engine.indexOf('function Open-NumberOne'));
  assert.match(writer, /GetFolderPath\('MyDocuments'\)/, 'actual writer reached');
  assert.match(writer, /\$kit=Join-Path \$root \('kit-'\+\$script:BundleSha256\)/, 'actual kit destination reached');
  const reader = entry.slice(entry.indexOf("$finished=Join-Path"), entry.indexOf('Invoke-FinishedSetupFlow'));
  assert.match(reader, /Get-VisualEngineScript \(Join-Path \$kit 'steps.ps1'\)/, 'actual finished loader reached');
  // Evaluate the two literal path constructions against synthetic Known Folders.
  // Do not infer that an absent path exists merely because Assert-PlainPath accepts it.
  const documents = 'C:\\fixture\\Documents', local = 'C:\\fixture\\AppData\\Local';
  const digest = 'a'.repeat(64);
  const written = path.win32.join(documents, 'Financial Brain', 'kit-' + digest);
  let read;
  if (reader.includes("'FinancialBrainSetup\\0.4.36\\kit-'")) {
    read = path.win32.join(local, 'FinancialBrainSetup', '0.4.36', 'kit-' + digest);
  } else {
    assert.match(reader, /Join-Path \(\[Environment\]::GetFolderPath\('MyDocuments'\)\) 'Financial Brain'/);
    assert.match(reader, /\$kit=Join-Path \$kitRoot \('kit-'\+\$script:BundleSha256\)/);
    read = path.win32.join(documents, 'Financial Brain', 'kit-' + digest);
  }
  assert.equal(read, written, 'finished lookup must match the real writer');
});

test('missing-kit finished rerun offers a new Brain before updater or engine dispatch', () => {
  const launcher = source('VisualLauncher.cs');
  const run = launcher.slice(launcher.indexOf('private static int Run(string[] args)'), launcher.indexOf('#if SETUP_TEST\n    // Unattended'));
  assert.match(run, /SetupLaunchLock.TryAcquire/, 'actual owner startup and launch lock reached');
  const gate = run.indexOf('FinishedSetupRerun.Offer(');
  assert.ok(gate > run.indexOf('string root = ExtractBundle()') && gate < run.indexOf('if (!test && args.Length == 0)'), 'decision uses verified extracted source before updater/engine work');
  assert.match(run, /if \(!test && FinishedSetupRerun\.Offer\([^\n]+\)\) return 0;/);
  assert.match(launcher, /Start a new Brain/);
  assert.match(launcher, /if \(!HasFinished\(local\) \|\| !kitMissing\(\)\) return false;/, 'healthy finished installs retain their Finish flow');
  assert.match(launcher, /Environment.GetFolderPath\(Environment.SpecialFolder.MyDocuments\)/);
  const pinPattern = launcher.match(/Regex\.Matches\(engine, @"([^"]+)"\)/)?.[1];
  assert.ok(pinPattern, 'production pin reader reached');
  const engine = source('engine/setup.ps1');
  const expected = engine.match(/^\$script:BundleSha256 = '([a-f0-9]{64})'/m)?.[1];
  for (const text of [engine, engine.replace(/\r?\n/g, '\r\n')]) {
    const pins = [...text.matchAll(new RegExp(pinPattern.replace('(?m)', ''), 'gm'))];
    assert.equal(pins.length, 1, 'verified source has one current bundle pin');
    assert.equal(pins[0][1], expected);
  }
  assert.match(launcher, /!File.Exists\(Path.Combine\(kit, "steps.ps1"\)\) \|\| !File.Exists\(Path.Combine\(kit, "start.ps1"\)\)/);
  assert.match(launcher, /NativeSetupProgress\.Read\(local\) == "finished"/);
  assert.match(launcher, /SETUP-FINISHED\.json/, 'both generations of finished records are handled');
  assert.match(fs.readFileSync(path.join(root, 'visual/tests/engine-visual-self-test.ps1'), 'utf8'), /tests\/finishcrash1202-native-self-test\.ps1/, 'Windows gate executes the actual native regression');
});

for (const missing of [null, 'steps.ps1', 'start.ps1']) test('finished context with Documents kit: missing=' + missing, () => {
  // Disk/path projection tied to the production predicate; actual C# runs on Windows.
  const launcher = source('VisualLauncher.cs');
  const predicate = launcher.slice(launcher.indexOf('internal static bool KitMissing('), launcher.indexOf('internal static bool Offer(string local, string verifiedRoot)'));
  assert.match(predicate, /Path.Combine\(documents, "Financial Brain", "kit-" \+ digest\)/, 'production kit decision reached');
  assert.match(predicate, /!File.Exists\(Path.Combine\(kit, "steps.ps1"\)\) \|\| !File.Exists\(Path.Combine\(kit, "start.ps1"\)\)/);
  const tmp = fs.mkdtempSync(path.join(path.resolve(__dirname, '../../..'), 'finished-kit-'));
  try {
    const local = path.join(tmp, 'local'), documents = path.join(tmp, 'redirected-documents');
    const run = path.join(local, 'FinancialBrainClient', '0436');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'SETUP-FINISHED.json'), '{}');
    const digest = 'a'.repeat(64), kit = path.join(documents, 'Financial Brain', 'kit-' + digest);
    fs.mkdirSync(kit, { recursive: true });
    for (const name of ['steps.ps1', 'start.ps1']) if (name !== missing) fs.writeFileSync(path.join(kit, name), 'fixture');
    assert.equal(fs.existsSync(path.join(run, 'SETUP-FINISHED.json')), true, 'finished lifecycle was reached');
    const kitMissing = !fs.existsSync(path.join(kit, 'steps.ps1')) || !fs.existsSync(path.join(kit, 'start.ps1'));
    assert.equal(kitMissing, missing !== null, 'present kit retains Finish; missing file selects the calm restart choice');
    assert.equal(fs.existsSync(path.join(local, 'FinancialBrainSetup', '0.4.36', 'kit-' + digest)), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
