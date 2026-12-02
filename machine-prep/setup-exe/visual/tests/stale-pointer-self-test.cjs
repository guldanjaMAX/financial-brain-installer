'use strict';
// Runs the actual Node program embedded in the shipped PowerShell bridge.
// C#/PowerShell wiring assertions are source contracts; the native companion
// exercises the wrapper and recovery instruction on Windows without a browser.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const product = process.env.STALEPTR_PRODUCT_ROOT;
const scratch = process.env.STALEPTR_TEST_SCRATCH;
assert.ok(product && scratch, 'explicit product and private scratch roots required');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const helper = path.join(product, 'operations/installed-manifest.mjs');
const bridge = read('source/setup-exe/visual-bridge.ps1');
const embedded = bridge.match(/\$installedBrainProbe=@'\r?\n([\s\S]*?)\r?\n'@/);
const envFor = home => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home,
  LOCALAPPDATA: path.join(home, 'local'), BRAIN_NO_WRANGLER_LOGIN: '1',
  TEMP: home, TMP: home, TMPDIR: home, NO_COLOR: '1' });
function fixture(targetKind = 'missing') {
  const home = fs.mkdtempSync(path.join(scratch, 'stale-pointer-'));
  const state = process.platform === 'win32'
    ? path.join(home, 'local/FinancialBrain/state') : path.join(home, '.financial-brain/state');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const target = path.join(home, 'previous/brain.manifest.json');
  fs.mkdirSync(path.dirname(target), { mode: 0o700 });
  if (targetKind !== 'missing') fs.writeFileSync(target, '{}\n', { mode: 0o600 });
  if (targetKind === 'unreadable') fs.chmodSync(target, 0);
  if (targetKind === 'denied-parent') fs.chmodSync(path.dirname(target), 0);
  const pointer = path.join(state, 'installed-manifest.json');
  const bytes = JSON.stringify({ schema_version: 1, manifest_path: target }) + '\n';
  fs.writeFileSync(pointer, bytes, { mode: 0o600 });
  const locator = () => spawnSync(process.execPath, [helper, '--preflight-locator'],
    { env: envFor(home), encoding: 'utf8', timeout: 5000 });
  const run = intent => {
    // Baseline executes the real failing locator, so red receipts reproduce
    // the defect instead of failing merely because a new function is absent.
    if (!embedded) return locator();
    return spawnSync(process.execPath, ['--input-type=module', '-e', embedded[1], helper, intent],
      { env: envFor(home), encoding: 'utf8', timeout: 5000 });
  };
  const cleanup = () => {
    if (fs.existsSync(path.dirname(target))) fs.chmodSync(path.dirname(target), 0o700);
    try { fs.chmodSync(target, 0o600); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  };
  return { home, state, target, pointer, bytes, run, locator, cleanup };
}
function stopped(f, intent, code) {
  assert.equal(f.locator().status, 3, 'reached the product locator stop before the guard');
  const r = f.run(intent);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, code, 'reached a specific checked stop');
  assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
  assert.deepEqual(fs.readdirSync(f.state), ['installed-manifest.json']);
}
test('stale pointer on first_brain proceeds, preserves exact bytes, and logs once', () => {
  const f = fixture();
  try {
    assert.equal(f.locator().status, 3, 'reached the failing real locator');
    const r = f.run('first_brain');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'stale-pointer-set-aside\n');
    assert.equal(fs.existsSync(f.pointer), false);
    const saved = fs.readdirSync(f.state);
    assert.equal(saved.length, 1);
    assert.match(saved[0], /^installed-manifest\.json\.stale-\d{8}T\d{9}Z-[0-9a-f-]+$/);
    assert.equal(fs.readFileSync(path.join(f.state, saved[0]), 'utf8'), f.bytes);
    assert.equal(f.locator().status, 2, 'real product preflight can now continue without a pointer');
    assert.equal(f.run('first_brain').stdout, 'none\n', 'retry does not archive or log again');
    assert.deepEqual(fs.readdirSync(f.state), saved);
  } finally { f.cleanup(); }
});
for (const intent of ['update', 'existing_this_computer', 'resume_interrupted', '']) {
  test('stale pointer still stops without mutation for intent ' + (intent || '(missing)'), () => {
    const f = fixture();
    try { stopped(f, intent, /INSTALLED_MANIFEST_TARGET_MISSING/); } finally { f.cleanup(); }
  });
}
test('a readable previous Brain is left intact', () => {
  const f = fixture('readable');
  try {
    assert.equal(f.locator().status, 0, 'reached the real selected-target branch');
    const r = f.run('first_brain');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'selected\n');
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
    assert.deepEqual(fs.readdirSync(f.state), ['installed-manifest.json']);
  } finally { f.cleanup(); }
});
test('absent pointer remains a read-only first-install result', () => {
  const f = fixture();
  try {
    fs.unlinkSync(f.pointer);
    assert.equal(f.locator().status, 2, 'reached the real no-pointer branch');
    const r = f.run('first_brain');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'none\n');
    assert.deepEqual(fs.readdirSync(f.state), []);
  } finally { f.cleanup(); }
});
test('existing symlink target still stops', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  try {
    fs.symlinkSync(path.join(f.home, 'missing'), f.target);
    stopped(f, 'first_brain', /INSTALLED_MANIFEST_TARGET_UNSAFE/);
  } finally { f.cleanup(); }
});
test('unreadable existing target stops rather than claiming it is missing', { skip: process.platform === 'win32' }, () => {
  const f = fixture('unreadable');
  try {
    assert.equal(f.locator().status, 0, 'baseline locator reaches and selects the unreadable regular file');
    const r = f.run('first_brain');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INSTALLED_MANIFEST_TARGET_UNREADABLE/);
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
    assert.deepEqual(fs.readdirSync(f.state), ['installed-manifest.json']);
  } finally { f.cleanup(); }
});
test('inspection denied by a parent is never treated as a missing file', { skip: process.platform === 'win32' }, () => {
  const f = fixture('denied-parent');
  try {
    assert.equal(f.locator().status, 3, 'reached the original inspection error branch');
    const r = f.run('first_brain');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INSTALLED_MANIFEST_TARGET_UNREADABLE/);
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
    assert.deepEqual(fs.readdirSync(f.state), ['installed-manifest.json']);
  } finally { f.cleanup(); }
});
test('malformed pointer still stops without being renamed', () => {
  const f = fixture();
  try {
    f.bytes = 'invalid pointer\n'; fs.writeFileSync(f.pointer, f.bytes, { mode: 0o600 });
    stopped(f, 'first_brain', /INSTALLED_MANIFEST_POINTER_INVALID/);
  } finally { f.cleanup(); }
});
test('an earlier archived pointer is never overwritten', () => {
  const f = fixture();
  try {
    const old = path.join(f.state, 'installed-manifest.json.stale-20000101T000000000Z-fixture');
    fs.writeFileSync(old, 'earlier evidence\n', { mode: 0o600 });
    assert.equal(f.locator().status, 3, 'reached stale-target decision');
    const r = f.run('first_brain');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(old, 'utf8'), 'earlier evidence\n');
    const archives = fs.readdirSync(f.state);
    assert.equal(archives.length, 2);
    const fresh = archives.find(name => name !== path.basename(old));
    assert.equal(fs.readFileSync(path.join(f.state, fresh), 'utf8'), f.bytes);
  } finally { f.cleanup(); }
});
for (const kind of ['symlink', 'hardlink', 'public-mode']) {
  test('unsafe pointer ' + kind + ' cannot enter stale recovery', { skip: process.platform === 'win32' }, () => {
    const f = fixture();
    try {
      if (kind === 'public-mode') fs.chmodSync(f.pointer, 0o644);
      else {
        const other = path.join(f.home, 'other-pointer.json');
        fs.renameSync(f.pointer, other);
        if (kind === 'symlink') fs.symlinkSync(other, f.pointer);
        else fs.linkSync(other, f.pointer);
      }
      stopped(f, 'first_brain', /INSTALLED_MANIFEST_POINTER_UNSAFE/);
    } finally { f.cleanup(); }
  });
}
test('a linked state directory cannot authorize stale recovery', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  const moved = path.join(f.home, 'moved-state');
  try {
    fs.renameSync(f.state, moved);
    fs.symlinkSync(moved, f.state);
    assert.equal(f.locator().status, 3, 'reached a real stale pointer through linked state');
    const r = f.run('first_brain');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INSTALLED_MANIFEST_STATE_UNSAFE/);
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
    assert.deepEqual(fs.readdirSync(moved), ['installed-manifest.json']);
  } finally { f.cleanup(); }
});
test('a failed archive reservation stops and preserves the pointer', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  try {
    fs.chmodSync(f.state, 0o500);
    assert.equal(f.locator().status, 3, 'reached missing-target decision in a read-only state folder');
    const r = f.run('first_brain');
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INSTALLED_MANIFEST_POINTER_UNREADABLE/);
    assert.equal(fs.readFileSync(f.pointer, 'utf8'), f.bytes);
    assert.deepEqual(fs.readdirSync(f.state), ['installed-manifest.json']);
  } finally { fs.chmodSync(f.state, 0o700); f.cleanup(); }
});
test('a broken parent link is unsafe rather than an absent previous Brain', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  try {
    fs.rmdirSync(path.dirname(f.target));
    fs.symlinkSync(path.join(f.home, 'missing-parent'), path.dirname(f.target));
    stopped(f, 'first_brain', /INSTALLED_MANIFEST_TARGET_UNSAFE/);
  } finally { f.cleanup(); }
});
test('all pinned engine sources and all hook anchors still match', () => {
  const plan = JSON.parse(read('source/setup-exe/engine-hooks.json'));
  const locations = { 'setup.ps1': 'source/setup-exe/engine/setup.ps1',
    'start.ps1': 'tests/fixtures/engine/start.ps1', 'steps.ps1': 'tests/fixtures/engine/steps.ps1' };
  let reached = 0;
  for (const [name, spec] of Object.entries(plan.files)) {
    const raw = fs.readFileSync(path.join(root, locations[name]));
    assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), spec.sha256);
    let text = raw.toString('utf8').replace(/\r\n/g, '\n');
    for (const hook of spec.hooks) {
      assert.equal(text.split(hook.anchor).length - 1, hook.count, name + ' ' + hook.id);
      const replacement = hook.kind === 'before' ? hook.code + '\n' + hook.anchor
        : hook.kind === 'after' ? hook.anchor + '\n' + hook.code : hook.code;
      text = text.split(hook.anchor).join(replacement);
      reached++;
    }
    if (name === 'start.ps1') {
      const call = text.indexOf('    Invoke-VisualInstalledBrainPreflight $node');
      assert.ok(call >= 0, 'reached the new guard in the real patched engine');
      assert.ok(call < text.indexOf('    $preflight = @('), 'guard runs before original preflight');
      assert.match(text, /if \(\$Reopen\) \{ 'existing_this_computer' \} elseif \(\$resume\) \{ 'resume_interrupted' \} else \{ 'first_brain' \}/);
    }
  }
  assert.ok(reached >= 30, 'all existing hooks were applied');
});
test('a typed installed-Brain stop reaches the native owner instruction', () => {
  const observer = read('source/setup-exe/engine-observer.ps1');
  const help = read('source/setup-exe/SetupHelp.cs');
  const native = read('source/setup-exe/NativeRecovery.cs');
  assert.match(bridge, /throw 'INSTALLED_BRAIN_UNREADABLE'/);
  assert.match(bridge, /Write-Host 'Setup set aside a saved location for a previous Brain that is no longer here\.'/);
  assert.match(observer, /'INSTALLED_BRAIN_UNREADABLE' \{ 'installed-brain' \}/);
  assert.match(help, /\{ "installed-brain", "failed review-install-record" \}/);
  assert.match(native, /var page = RecoveryPage\.For\(detail \?\? reason, stop, checkpoint, noteStorageFailed\)/);
  const model = native.slice(native.indexOf('internal static RecoveryPage For('), native.indexOf('internal sealed class RecoveryPagePanel'));
  assert.match(model, /check == "installed-brain"/);
  assert.match(model, /page.Body = NativeRecovery.Instruction\("installed-brain"\)/);
  assert.match(model, /page.Primary = "Try again"; page.Link = "Get help"/);
  assert.match(native, /case "installed-brain": return "Setup found a previous Brain on this computer that it can't open";/);
});
