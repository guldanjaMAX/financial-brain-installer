'use strict';
// Exercise Node's real package resolver beneath an ESM repository, offline.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');

test('page APIs remain CommonJS beneath an ESM repository', () => {
  const scratch = fs.mkdtempSync(path.join(os.homedir(), 'setup-module-'));
  try {
    fs.mkdirSync(path.join(scratch, 'visual/ui'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'package.json'), '{"type":"module"}\n');
    for (const file of ['app.js', 'setup-forms.js', 'popup-loops.js'])
      fs.copyFileSync(path.join(root, 'ui', file), path.join(scratch, 'visual/ui', file));
    const boundary = path.join(root, 'package.json');
    if (fs.existsSync(boundary)) fs.copyFileSync(boundary, path.join(scratch, 'visual/package.json'));
    fs.writeFileSync(path.join(scratch, 'probe.cjs'), `
      const assert = require('node:assert/strict');
      const forms = require('./visual/ui/setup-forms.js');
      const app = require('./visual/ui/app.js');
      assert.equal(typeof forms.initial, 'function', 'real reducer import reached');
      assert.equal(typeof app.bindPage, 'function', 'real page import reached');
      const state = forms.initial();
      assert.equal(forms.reduce(state, { type: 'unknown' }).fault, 'protocol');
      console.log('PAGE_APIS_REACHED');
    `);
    const child = spawnSync(process.execPath, [path.join(scratch, 'probe.cjs')], {
      cwd: scratch, encoding: 'utf8', timeout: 10000,
      env: { HOME: scratch, USERPROFILE: scratch, LOCALAPPDATA: scratch, APPDATA: scratch,
        TMPDIR: scratch, TEMP: scratch, TMP: scratch, BRAIN_NO_WRANGLER_LOGIN: '1' }
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /PAGE_APIS_REACHED/);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('CI stages the module boundary and runs its regression before the page suites', () => {
  const rows = JSON.parse(fs.readFileSync(path.join(root, 'ci/copy-map.json'), 'utf8')).files;
  for (const relative of ['package.json', 'tests/commonjs-self-test.cjs']) {
    const name = 'machine-prep/setup-exe/visual/' + relative;
    assert.equal(rows.filter(row => row.source === name && row.destination === name).length, 1);
  }
  const gate = fs.readFileSync(path.join(root, 'tests/finishpolish1202-self-test.ps1'), 'utf8');
  assert.match(gate, /& \$node --test[^\n]*tests\/commonjs-self-test\.cjs[^\n]*tests\/finishpolish1202-self-test\.cjs/);
});
