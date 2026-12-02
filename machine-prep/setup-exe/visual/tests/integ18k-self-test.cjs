'use strict';
// Offline integration boundaries. Executes the source capacity decision locally.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
test('capacity uses 2 GB TEMP and 6 GB install, with additive same-volume allowance', () => {
  const source = read('source/setup-exe/SetupHelp.cs');
  const budget = source.match(/TempBytes = (\d+)L, InstallBytes = (\d+)L/);
  assert.ok(budget, 'reached production byte budgets');
  const temp = Number(budget[1]), install = Number(budget[2]);
  const start = source.indexOf('        long need = sharedVolume ?');
  const end = source.indexOf('\n    }', start);
  assert.ok(start > 0 && end > start, 'reached production capacity decision');
  const decide = new Function('sharedVolume', 'tempFree', 'installFree', 'tempNeed', 'installNeed',
    source.slice(start, end).replace('long need =', 'let need ='));
  let reached = 0;
  for (const [shared, freeTemp, freeInstall, expected] of [
    [false, 2000000000, 5999999999, 6000000000],
    [false, 1999999999, 6000000000, 2000000000],
    [false, 2000000000, 6000000000, 0],
    [true, 7999999999, 7999999999, 8000000000],
    [true, 8000000000, 8000000000, 0]
  ]) { reached++; assert.equal(decide(shared, freeTemp, freeInstall, temp, install), expected); }
  assert.equal(reached, 5);
  assert.equal(temp, 2000000000); assert.equal(install, 6000000000);
});
test('actual supplied kit bytes, accepted source hashes and fixtures agree before MAIN repins', () => {
  const kit = process.env.RESUME_SOURCES_KIT, original = process.env.INTEG18K_BASE_START;
  assert.ok(kit && original, 'explicit kit and original start paths required');
  const hooks = JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  let reached = 0;
  for (const name of ['start.ps1', 'steps.ps1']) {
    const bytes = fs.readFileSync(path.join(kit, name)); reached++;
    assert.equal(sha(bytes), hooks[name].sha256);
    assert.deepEqual(bytes, fs.readFileSync(path.join(root, 'tests/fixtures/engine', name)));
    assert.ok(bytes.includes(Buffer.from('\r\n')));
    assert.equal(bytes.toString().replace(/\r\n/g, '').includes('\n'), false);
  }
  assert.equal(reached, 2);
  assert.deepEqual(fs.readFileSync(path.join(kit, 'start.ps1')), fs.readFileSync(original),
    'the entire start source, including every package pin and file-count check, is unchanged');
});
test('both storage and deferred passkey companions survive the merged inventories', () => {
  const rows = JSON.parse(read('ci/copy-map.json')).files;
  const gate = read('tests/engine-visual-self-test.ps1');
  let reached = 0;
  for (const name of ['storage-stops-self-test.cjs', 'storage-stops-native-self-test.ps1',
    'open-brain-self-test.cjs', 'open-brain-self-test.ps1', 'integ18k-self-test.cjs']) {
    reached++;
    assert.equal(rows.filter(row => row.source === 'machine-prep/setup-exe/visual/tests/' + name).length, 1, name);
    if (name.endsWith('.ps1')) assert.ok(gate.includes("'tests/" + name + "'"));
  }
  assert.equal(reached, 5);
  const plan = JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  assert.equal(plan['start.ps1'].hooks.filter(hook => hook.id.startsWith('storage-')).length, 2,
    'kit write boundaries remain covered by the visual adapter');
});
