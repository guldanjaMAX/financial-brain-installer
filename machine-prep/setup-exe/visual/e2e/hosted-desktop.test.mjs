// Offline probes for the actual calibration and terminal-stop policy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as policy from './policy.mjs';
import { readFileSync } from 'node:fs';

const good = {
  expectedSid: 'S-1-5-21-100-200-300-1001', sid: 'S-1-5-21-100-200-300-1001',
  integrityRid: 8192, administrator: false, session: 1, expectedSession: 1,
  station: 'WinSta0', desktop: 'Default', inputDesktop: 'Default',
  nonce: 'synthetic-calibration-42', beforeName: 'Before synthetic-calibration-42',
  afterName: 'After synthetic-calibration-42', invokeCount: 1, readbackCount: 2,
  beforeMs: 100, invokedMs: 200, afterMs: 300,
  beforeHash: 'a'.repeat(64), afterHash: 'b'.repeat(64), beforeColor: true, afterColor: true,
  windowPid: 12, driverPid: 10,
};
test('real calibration policy requires standard identity, exact medium token, UIA change and fresh visible pixels', () => {
  assert.equal(typeof policy.calibrationVerdict, 'function', 'calibration decision must exist');
  assert.equal(policy.calibrationVerdict(good).status, 'PASS');
  for (const delta of [{ sid: 'S-1-5-18' }, { integrityRid: 12288 }, { integrityRid: 4096 },
    { administrator: true }, { session: 0 }, { session: 2 }, { desktop: 'hidden' },
    { inputDesktop: 'Winlogon' }, { station: 'Service-0' }, { afterName: good.beforeName },
    { invokeCount: 0 }, { readbackCount: 0 }, { beforeHash: good.afterHash }, { afterHash: '' },
    { afterMs: 150 }, { beforeColor: false }, { afterColor: false }, { windowPid: 10 }]) {
    const result = policy.calibrationVerdict({ ...good, ...delta });
    assert.equal(result.checked, true, 'negative must reach calibration predicate');
    assert.equal(result.status, 'FAIL', JSON.stringify(delta));
  }
});
test('installer stop is enabled exact Cloudflare UI; never invoke the sign-in button', () => {
  const result = policy.decide({ elements: [
    { id: 'screen-title', type: 'Text', name: 'Sign in to Cloudflare', offscreen: false },
    { type: 'Button', name: 'Sign in to Cloudflare', enabled: true, offscreen: false },
  ] }, {});
  assert.equal(result.index, 1, 'decision reached the actual enabled control');
  assert.equal(result.kind, 'stop');
  const hidden = policy.decide({ elements: [
    { id: 'screen-title', type: 'Text', name: 'Sign in to Cloudflare', offscreen: false },
    { type: 'Button', name: 'Sign in to Cloudflare', enabled: true, offscreen: true },
  ] }, {});
  assert.equal(hidden.index, 1);
  assert.equal(hidden.kind, 'reveal', 'hidden sign-in must be revealed without invoking it');
  const worker = readFileSync(new URL('./desktop.ps1', import.meta.url), 'utf8');
  assert.doesNotMatch(worker, /Watch-Cloudflare|oauth-click/);
});
test('a claimed complete run without calibration cannot pass; calibration alone cannot pass', () => {
  const events = [{ type: 'launch', atMs: 5, pid: 20 }, { type: 'screen', atMs: 10, title: 'Sign in to Cloudflare' },
    { type: 'stop', result: { status: 'PASS', title: 'Sign in to Cloudflare', buttonEnabled: true, buttonVisible: true, clickAttempted: false } },
    { type: 'complete' }, { type: 'end', atMs: 20 }];
  const noCalibration = policy.summarize(events);
  assert.equal(noCalibration.screens.length, 1);
  assert.equal(noCalibration.status, 'FAIL');
  assert.equal(policy.summarize([{ type: 'calibration', result: policy.calibrationVerdict(good) }]).status, 'FAIL');
  const calibrated = { type: 'calibration', atMs: 1, result: policy.calibrationVerdict(good) };
  assert.equal(policy.summarize([calibrated, ...events]).status, 'PASS');
  assert.equal(policy.summarize([...events, calibrated]).status, 'FAIL', 'late calibration cannot qualify a previous installer launch');
  for (const delta of [{ clickAttempted: true }, { buttonEnabled: false }, { buttonVisible: false }, { title: 'Unexpected approval' }]) {
    const altered = events.map(e => e.type === 'stop' ? { ...e, result: { ...e.result, ...delta } } : e);
    const result = policy.summarize([calibrated, ...altered]);
    assert.equal(result.screens.length, 1);
    assert.equal(result.status, 'FAIL');
  }
});

test('calibration command uses the real policy CLI and invalid proof cannot finalize green', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'hosted-desktop-proof-'));
  try {
    const path = join(root, 'evidence.json');
    const cli = (command, input) => spawnSync(process.execPath, [fileURLToPath(new URL('./policy.mjs', import.meta.url)), command, input], {
      encoding: 'utf8', env: { ...Object.fromEntries(['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT']
        .filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]])), HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
        BRAIN_NO_WRANGLER_LOGIN: '1' },
    });
    writeFileSync(path, JSON.stringify(good));
    const valid = cli('calibration', path);
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(valid.stdout).status, 'PASS');
    writeFileSync(path, JSON.stringify({ ...good, integrityRid: 12288 }));
    const invalid = cli('calibration', path);
    assert.equal(invalid.status, 0, invalid.stderr);
    const rejected = JSON.parse(invalid.stdout);
    assert.equal(rejected.checked, true);
    assert.equal(rejected.status, 'FAIL');
    writeFileSync(join(root, 'events.ndjson'), [
      { type: 'calibration', atMs: 0, result: rejected },
      { type: 'launch', atMs: 1, pid: 20 },
      { type: 'screen', atMs: 2, title: 'Sign in to Cloudflare' },
      { type: 'complete', atMs: 3 }, { type: 'end', atMs: 4 },
    ].map(e => JSON.stringify(e)).join('\n'));
    const final = cli('finalize', root);
    assert.equal(final.status, 1, final.stderr);
    assert.equal(final.stdout.trim(), 'FAIL');
    const report = JSON.parse(readFileSync(join(root, 'timings.json'), 'utf8'));
    assert.equal(report.screens.length, 1, 'finalizer consumed real event input');
    assert.equal(report.calibration.checked, true);
    assert.equal(report.calibration.status, 'FAIL');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('desktop ACL opener includes mandatory read/write rights for standard access', () => {
  // Microsoft OpenDesktopW requires READOBJECTS|WRITEOBJECTS whenever the
  // caller requests READ_CONTROL, WRITE_DAC or WRITE_OWNER (API contract).
  const script = readFileSync(new URL('./standard-user.ps1', import.meta.url), 'utf8');
  const calls = [...script.matchAll(/OpenDesktopW\('Default',\s*0,\s*\$false,\s*(0x[0-9a-f]+)\)/gi)];
  assert.equal(calls.length, 1, 'inspect the actual broker desktop-open call');
  const mask = Number(calls[0][1]);
  assert.ok(mask & 0xe0000, 'the DACL path really requests standard access');
  assert.equal(mask & 0x81, 0x81, 'desktop read/write rights must accompany DACL access');
});
