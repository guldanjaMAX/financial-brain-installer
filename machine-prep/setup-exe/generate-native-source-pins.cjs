'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, realpathSync, writeFileSync } = require('node:fs');
const { isAbsolute, join, relative, resolve, sep } = require('node:path');

function ownerProjection(text) {
  const lines = [];
  const stack = [];
  let active = true;
  for (const line of text.split('\n')) {
    if (line.trim() === '#if SETUP_TEST') {
      stack.push(active);
      active = false;
    } else if (/^\s*#if /.test(line)) stack.push(active);
    else if (line.trim() === '#endif') active = stack.pop();
    else if (active) lines.push(line);
  }
  assert.equal(stack.length, 0);
  return lines.join('\n');
}

function ownerSourceHash(visual, rel, ownerRun) {
  const bytes = readFileSync(join(visual, rel));
  let value = rel.endsWith('.cs') ? ownerProjection(bytes.toString()) : bytes;
  if (rel === 'source/setup-exe/VisualLauncher.cs') {
    assert.equal(value.split('SetupClientLayout.RunDirectory').length, 3);
    value = value.replaceAll('SetupClientLayout.RunDirectory', ownerRun);
  }
  return createHash('sha256').update(value).digest('hex');
}

function refresh() {
  const visual = join(__dirname, 'visual');
  const target = join(visual, 'tests/fixtures/keepgo-c4-owner.json');
  const pins = JSON.parse(readFileSync(target));
  const reviewedRouteAInputs = new Set([
    'source/setup-exe/VisualHost.cs', 'source/setup-exe/build.ps1', 'source/setup-exe/verify-test-separation.ps1',
    'ui/app.js', 'ui/setup-forms.js',
  ]);
  for (const [rel, previous] of Object.entries(pins.files)) {
    const actual = ownerSourceHash(visual, rel, '"0436"');
    if (!reviewedRouteAInputs.has(rel)) assert.equal(actual, previous, rel);
    pins.files[rel] = actual;
  }
  pins.base_contract = 'C9 candidate pins with reviewed Route A and Finish live status';
  writeFileSync(target, JSON.stringify(pins, null, 2) + '\n');
  // Same reviewed allowlist as refresh-ui-integrity.py, for native Node hosts.
  const assets = realpathSync(join(visual, 'ui'));
  const index = join(visual, 'ui-manifest.json');
  const integrity = JSON.parse(readFileSync(index));
  for (const name of Object.keys(integrity.files)) {
    const source = realpathSync(resolve(assets, name));
    const within = relative(assets, source);
    assert.ok(within && within !== '..' && !within.startsWith('..' + sep) && !isAbsolute(within),
      'UI_ALLOWLIST_SOURCE_INVALID');
    integrity.files[name] = createHash('sha256').update(readFileSync(source)).digest('hex');
  }
  writeFileSync(index, JSON.stringify(integrity, null, 2) + '\n');
  const native = join(visual, 'source/setup-exe');
  const reviewedEngine = readFileSync(join(__dirname, 'setup.ps1'));
  assert.deepEqual(readFileSync(join(__dirname, 'engine/setup.ps1')), reviewedEngine);
  for (const root of [__dirname, native]) {
    const path = join(root, 'setup-exe-smoke.ps1');
    const plan = JSON.parse(readFileSync(join(root, 'engine-hooks.json')));
    const engine = root === native ? readFileSync(join(native, 'engine/setup.ps1')) : reviewedEngine;
    const engineHash = createHash('sha256').update(engine.toString().replaceAll('\r\n', '\n')).digest('hex');
    assert.equal(engineHash, plan.files['setup.ps1'].sha256);
    const smoke = readFileSync(path, 'utf8');
    const enginePin = /(\$reviewHash -ceq ')[a-f0-9]{64}(?='\) 'SMOKE_REVIEWED_SOURCE_HASH')/gu;
    const startPin = /(\)\.Hash\.ToLowerInvariant\(\) -ceq ')[a-f0-9]{64}(?='\) 'SMOKE_START_REVIEWED_HASH')/gu;
    assert.equal([...smoke.matchAll(enginePin)].length, 1);
    assert.equal([...smoke.matchAll(startPin)].length, 1);
    const next = smoke.replace(enginePin, (_, prefix) => prefix + engineHash)
      .replace(startPin, (_, prefix) => prefix + plan.files['start.ps1'].sha256);
    if (smoke !== next) writeFileSync(path, next);
  }
}

if (require.main === module) refresh();
module.exports = { ownerSourceHash };
