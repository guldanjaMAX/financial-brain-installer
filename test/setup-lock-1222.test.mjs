import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireBrainLifecycleLock as acquire } from '../operations/brain-lifecycle-lock.mjs';
import { isolatedLifecycleOptions } from './fixtures/isolated-update-schedulers.mjs';

function lock(t, operation) {
  const home = mkdtempSync(join(tmpdir(), 'setup-lock-'));
  t.after(() => rmSync(home, { recursive:true, force:true, maxRetries:3 }));
  const manifestPath = join(home, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ infrastructure:{ cloudflare:{
    account_id:'synthetic-account', d1_database_id:'synthetic-database',
  } } }));
  const options = { ...isolatedLifecycleOptions(home, { lockRootOptions:{ windowsAccountHome:home } }), manifestPath };
  const holder = acquire({ ...options, operation });
  return { holder, next:(step, extra = {}) => acquire({ ...options, operation:step, isOwnerAlive:() => false, ...extra }) };
}

for (const [from,to] of [['setup-bank','daily-schedule'], ['daily-schedule','setup-bank'], ['setup-bank','setup-daily-refresh'], ['setup-daily-refresh','setup-bank'], ['setup-google-sources','setup-bank'], ['setup-bank','setup-google-sources']]) {
  test(from + ' to ' + to + ' recovers a dead process without waiting for expiry', t => {
    const { next } = lock(t, from);
    let checks = 0;
    const lease = next(to, { isOwnerAlive() { checks++; return false; } });
    try {
      assert.ok(checks >= 2);
      assert.equal(lease.assertOwned(), true);
    } finally { lease.release(); }
  });

  test(from + ' cannot lose its lock if alive, uncertain, or live on the second observation', t => {
    const { holder, next } = lock(t, from);
    let calls = 0;
    try {
      for (const isOwnerAlive of [() => true, () => null, () => ++calls > 1]) {
        assert.throws(() => next(to, { isOwnerAlive }), { code:'brain_lifecycle_busy' });
        assert.equal(holder.assertOwned(), true);
      }
      assert.ok(calls >= 2);
    } finally { holder.release(); }
  });
}

test('ordinary operations cannot opt into either side of Setup recovery', t => {
  for (const [from,to] of [['setup-bank','load'], ['load','daily-schedule'], ['daily-refresh','setup-bank'], ['daily-schedule','rollback']]) {
    const { holder, next } = lock(t, from);
    try {
      assert.throws(() => next(to, { recoverDeadHolder:true }), { code:'brain_lifecycle_busy' });
      assert.equal(holder.assertOwned(), true);
    } finally { holder.release(); }
  }
});
