import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { reportAnticipatedCliFailure } from '../brain.mjs';
import { acquireBrainLifecycleLock } from '../operations/brain-lifecycle-lock.mjs';

for (const fault of ['held-lock', 'install-state', 'corpus-inventory']) test(`Mac ${fault} stop gives one action without Terminal after the real decision`, async t => {
  const f = updateFixture(t, { installedVersion: '0.4.46', throughSchema: 101, acceptanceOptions: { healthyRetrieval: true } });
  f.options.platformName = 'darwin';
  const beforeManifest = readFileSync(f.manifestPath, 'utf8'), beforeSchedule = JSON.stringify(f.state());
  let decision = 0, lease;
  if (fault === 'held-lock') {
    lease = acquireBrainLifecycleLock({ ...f.options.lifecycleLockOptions, manifestPath: f.manifestPath, operation: 'load' });
    f.options.lifecycleLockWaitMs = 0;
  } else {
    const query = f.options.upgradeOptions.d1Query;
    f.options.upgradeOptions.d1Query = async (account, database, sql, ...rest) => {
      if (fault === 'install-state' ? sql.includes("name = 'install_state'") : sql.includes('SELECT has_documents')) {
        decision++;
        throw Object.assign(new Error('Synthetic connection lost.'), { code: 'ECONNRESET' });
      }
      return query(account, database, sql, ...rest);
    };
  }
  let error;
  try { await f.run(); } catch (caught) { error = caught; } finally { lease?.release(); }
  assert.ok(error, 'the fault reaches an update stop');
  if (fault === 'held-lock') { assert.equal(error.supportCode, 'UPDATE_BRAIN_BUSY'); decision++; }
  assert.equal(decision, 1, 'the real decision was reached once');
  assert.equal(f.events.some(event => event.startsWith('deploy:')), false, 'no remote upload was dispatched');
  assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
  assert.equal(JSON.stringify(f.state()), beforeSchedule, 'the prior daily schedule was restored exactly');
  const output = [];
  assert.equal(reportAnticipatedCliFailure(error, { write: line => output.push(line) }), true);
  const expected = fault === 'held-lock'
    ? 'Another import is still running; wait for it to finish, then ask me to update your Brain again.'
    : 'The connection needed for this update could not be checked; say "Help with my Brain" so I can check it and retry the update.';
  assert.deepEqual(output, [expected]);
});

test('Mac unknown and post-dispatch failures keep their technical recovery evidence', async t => {
  const f = updateFixture(t, { installedVersion: '0.4.46', throughSchema: 101, acceptanceOptions: { healthyRetrieval: true } });
  f.options.platformName = 'darwin';
  f.fault('migration');
  let error; try { await f.run(); } catch (caught) { error = caught; }
  assert.ok(f.events.includes('deploy:paused') && f.events.includes('migration'), 'the update reached the mutation boundary');
  assert.ok(error);
  assert.equal(error.ownerChecklist, undefined);
  assert.match(error.message, /paused|migration|recovery/iu);
  assert.equal(f.state().enabled, false);
});
