import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildConfiguredDailyPlan } from '../brain.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { buildDailyRefreshDefinition } from '../operations/daily-refresh-scheduler.mjs';

function pair(t, key) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-pair-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const inventory = {}, calls = [], seen = [];
  let time = Date.parse('2027-01-14T16:08:00Z');
  async function computer(id) {
    const root = mkdtempSync(join(base, 'desk-'));
    const folder = { source: 'documents', path: root };
    const corpus = key === 'upload' ? { folders: [folder] } : folder;
    const m = { brain: { domain: 'shared.invalid' }, client: { timezone: 'America/Phoenix' },
      corpora: { [key]: { ...corpus, enabled: true } } };
    const platform = 'win32', principal = 'sid:S-1-5-21-100-200-300-' + id;
    const plan = await buildConfiguredDailyPlan(m, join(root, 'brain.json'), {
      platform, principal, localTimezone: m.client.timezone, existingSchedulerOwners: [] });
    assert.equal(plan.ready, true);
    assert.deepEqual(plan.sources[0].source_names, ['documents']);
    const definition = buildDailyRefreshDefinition(plan, { platform, nodePath: 'C:/Fixture/node.exe',
      runnerPath: 'C:/Fixture/run.mjs', includeOwnerLogon: true });
    let attempt, progress;
    return () => runDailyRefresh({ plan, platform, now: () => new Date(time), lockNow: () => 0,
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      scheduledCatchup: { definitionHash: definition.definition_hash,
        attemptStore: { read: () => attempt, write: value => { attempt = value; } } },
      progressStore: { read: () => progress, write: value => { progress = structuredClone(value); } },
      readFreshness() { seen.push([id, inventory.documents?.latest_run.run_id]); return structuredClone(inventory); },
      runSource(source) {
        calls.push([id, source.run_key]);
        const at = new Date(++time).toISOString();
        inventory.documents = { kind: 'upload', status: 'ready', state: 'ok', last_successful_run_at: at,
          latest_run: { run_id: 'check-' + id, started_at: at, finished_at: at, outcome: 'completed',
            walk_complete: true, docs_added: 1, docs_failed: 0, docs_refused: 0 } };
        return { status: 'complete' };
      },
    });
  }
  return { computer, calls, seen, inventory, advance: days => { time += days * 86400000; } };
}

for (const key of ['upload', 'local_folder']) {
  test('two Windows PCs check distinct ' + key + ' roots with the same Brain and source name', async t => {
    const f = pair(t, key);
    const home = await f.computer(1001), away = await f.computer(1002);
    assert.equal((await home()).status, 'complete');
    const second = await away();
    assert.deepEqual(f.seen[2], [1002, 'check-1001'], 'second PC saw only the first PC receipt');
    assert.deepEqual(f.calls, [[1001, key], [1002, key]], 'both physical roots reached their loaders');
    assert.equal(second.status, 'complete');
    assert.equal((await away()).reason_code, 'daily_slot_already_checked');
    assert.equal((await home()).reason_code, 'daily_slot_already_checked');
    assert.equal(f.seen.length, 6);
    assert.equal(f.calls.length, 2);
    f.advance(4);
    assert.equal((await away()).status, 'complete');
    assert.equal((await home()).status, 'complete');
    assert.equal(f.calls.length, 4);
  });
}

test('a local check cannot hide a broken shared receipt', async t => {
  const f = pair(t, 'upload');
  const run = await f.computer(1001);
  assert.equal((await run()).status, 'complete');
  f.inventory.documents.state = 'broken';
  assert.equal((await run()).status, 'complete');
  assert.equal(f.seen.length, 4);
  assert.equal(f.calls.length, 2);
});

test('a future local check cannot cover the corrected clock', async t => {
  const f = pair(t, 'upload');
  const run = await f.computer(1001);
  assert.equal((await run()).status, 'complete');
  f.advance(-1 / 1440);
  const at = '2027-01-14T16:03:00.000Z';
  f.inventory.documents.last_successful_run_at = at;
  Object.assign(f.inventory.documents.latest_run, { started_at: at, finished_at: at });
  assert.equal((await run()).status, 'complete');
  assert.equal(f.seen.length, 4);
  assert.equal(f.calls.length, 2);
});
