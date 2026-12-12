import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildImessageSchedulerPlan, IMESSAGE_SCHEDULER_SPEC } from '../operations/imessage-scheduler.mjs';
import { buildDriveSchedulerPlan, installScheduler, runScheduledIngest } from '../operations/drive-scheduler.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'messages-runtime-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify({ client: { slug: 'synthetic', timezone: 'UTC' },
    brain: { domain: 'brain.example.invalid' }, corpora: { imessage: { enabled: true }, google_drive: { enabled: true } },
    operations: { ingest_cron: '0 * * * *' } }));
  const calls = [];
  const options = { platform: 'darwin', home, uid: 501, localTimeZone: 'UTC',
    spec: IMESSAGE_SCHEDULER_SPEC, enabled: false,
    launchctl: args => { calls.push(args[0]); return { status: args[0] === 'print' ? 113 : 0 }; } };
  return { home, path, options, calls, expected: join(home, '.brain', 'imessage-runtime', 'Financial Brain Messages') };
}

test('default Messages scheduler pins one executable outside versioned releases', t => {
  const f = fixture(t);
  const plan = buildImessageSchedulerPlan(f.path, f.options);
  assert.ok(plan.programArguments.length > 0, 'real scheduler plan was reached');
  assert.equal(plan.nodePath, f.expected);
  assert.equal(buildDriveSchedulerPlan(f.path, { ...f.options, spec: undefined }).nodePath, process.execPath);
});

test('shared update installation retains runtime bytes and inode after package and Node path changes', t => {
  const f = fixture(t);
  const first = installScheduler(f.path, f.options);
  assert.ok(f.calls.includes('disable'), 'real paused installation and readback were reached');
  assert.equal(first.nodePath, f.expected);
  const before = lstatSync(first.nodePath);
  const hash = createHash('sha256').update(readFileSync(first.nodePath)).digest('hex');
  const second = installScheduler(f.path, { ...f.options, brainPath: join(f.home, 'releases', 'next', 'brain.mjs'),
    imessageRuntimeSourcePath: join(f.home, 'removed-node-version', 'node') });
  assert.equal(second.nodePath, first.nodePath);
  assert.equal(lstatSync(second.nodePath).ino, before.ino);
  assert.equal(createHash('sha256').update(readFileSync(second.nodePath)).digest('hex'), hash);
  assert.equal(spawnSync(second.nodePath, ['-p', 'process.versions.node'], { encoding: 'utf8' }).stdout.trim(), process.versions.node);
  let spawned = 0;
  runScheduledIngest(f.path, { ...f.options, spawn: (_cmd, args) => {
    spawned++; assert.equal(args[5], first.nodePath); return { status: 0 };
  } });
  assert.equal(spawned, 1, 'the capture child uses the same stable executable');
});

test('an occupied runtime link is rejected before scheduler mutation', t => {
  const f = fixture(t);
  mkdirSync(dirname(f.expected), { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, f.expected);
  assert.ok(existsSync(f.expected), 'occupied runtime decision is reachable');
  assert.throws(() => installScheduler(f.path, f.options), /runtime/i);
  assert.equal(f.calls.length, 0);
});
