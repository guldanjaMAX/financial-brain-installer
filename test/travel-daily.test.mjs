import assert from 'node:assert/strict';
import { cmdScheduleAllConfigured } from '../brain.mjs';
import { readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition, installDailyRefreshSchedule } from '../operations/daily-refresh-scheduler.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';

const zone = 'America/Phoenix';
const instant = '2027-01-15T00:00:00.000Z'; // 09:00 Tokyo, still the 14th at home.
async function fixture(t, platform, localTimezone = 'Asia/Tokyo') {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'travel-daily-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.json');
  const principal = platform === 'win32' ? 'sid:S-1-5-21-100-200-300-1001' : 'uid:501';
  const m = { brain: { domain: 'travel.invalid' }, client: { timezone: zone },
    corpora: { upload: { enabled: true, source: 'records' } },
    operations: { health_causes: { enabled: false }, daily_refresh: { enabled: true } } };
  const save = () => writeFileSync(path, JSON.stringify(m));
  save();
  const calls = { inspections: 0, locks: 0, loads: [], slots: [] };
  const buildPlan = (manifest = m, file = path, { localTimezone: local = localTimezone } = {}) =>
    planDailyRefresh({ m: manifest, manifestPath: file, principal, platform, localTimezone: local,
      planLoadFn: async () => [{ key: 'upload', status: 'ready' }] });
  const definitionOptions = { platform, includeOwnerLogon: true,
    nodePath: platform === 'win32' ? 'C:/Fixture/node.exe' : process.execPath,
    runnerPath: join(home, 'runner.mjs'), brainPath: join(home, 'brain.mjs'),
    nodePathExists: () => true, nodeRealpath: path => path, nodePathStat: () => ({ isFile: () => true }),
    nodePathAccess() {}, runnerPathUsable: () => true, home, now: () => new Date(instant) };
  const definition = buildDailyRefreshDefinition(await buildPlan(m, path, { localTimezone: zone }), definitionOptions);
  assert.match(definition.serialized, platform === 'win32'
    ? /<StartBoundary>2000-01-01T09:00:00<\/StartBoundary>.*<LogonTrigger>/
    : /StartCalendarInterval.*Hour<\/key><integer>9<\/integer>.*RunAtLoad/s);
  const schedulerAdapter = { read() {
    calls.inspections++;
    return { exists: true, owned: true, enabled: true, definition };
  } };
  const run = (overrides = {}) => runDailyRefreshCli(path, {
    platform, principal, home, username: 'owner', environment: { SystemRoot: 'C:/Windows' },
    runAcl: () => ({ status: 0 }), silent: true, buildPlan, localTimezone, definitionOptions, schedulerAdapter,
    expectedDefinitionHash: definition.definition_hash, brainModule: {}, readUpdateTransaction: () => null,
    acquireLock() { calls.locks++; return { assertOwned() {}, release() {} }; },
    now: () => new Date(instant), lockNow: () => 0, writeReceipt() {}, writeFailureLog() {},
    catchupAttemptStore: { read: () => null, write: a => calls.slots.push(a.slot) },
    runSource(source) { calls.loads.push(source.run_key); return { status: 'complete' }; },
    readFreshness: () => ({ records: { last_successful_run_at: calls.loads.length ? instant : '2027-01-10T18:00:00Z' } }),
    ...overrides,
  });
  return { run, calls, save, m, buildPlan, definitionOptions, path, principal };
}

for (const platform of ['win32', 'darwin']) {
  for (const local of [zone, 'Asia/Tokyo', 'Pacific/Honolulu']) {
    test(platform + ' runs its approved task after waking in ' + local, async t => {
      const f = await fixture(t, platform, local);
      const result = await f.run();
      assert.equal(f.calls.inspections, 2);
      assert.equal(f.calls.locks, 1);
      assert.deepEqual(f.calls.loads, ['upload']);
      assert.equal(result.status, 'complete');
      if (platform === 'win32') assert.equal(f.calls.slots[0], '2027-01-14T16:00:00.000Z');
    });
  }
  test(platform + ' still rejects a fresh install away and an edited schedule', async t => {
    const f = await fixture(t, platform);
    const away = await f.buildPlan();
    assert.equal(away.timezone_matches_machine, false);
    assert.throws(() => installDailyRefreshSchedule(away, f.definitionOptions), /ready daily plan/);
    f.m.operations.daily_refresh.cron = '15 8 * * *';
    f.save();
    await assert.rejects(f.run(), { code: 'daily_schedule_definition_obsolete' });
    assert.equal(f.calls.inspections, 1);
    assert.deepEqual(f.calls.loads, []);
  });
}

for (const platform of ['darwin', 'win32']) {
  test(platform + ' rejects a source hold added while waiting for the lease', async t => {
    const f = await fixture(t, platform);
    await assert.rejects(f.run({ acquireLock() {
      f.calls.locks++;
      f.m.operations.daily_refresh.sources = { upload: { state: 'held', reason: 'Review' } };
      f.save();
      return { assertOwned() {}, release() {} };
    } }), { code: 'daily_schedule_definition_obsolete' });
    assert.equal(f.calls.inspections, 2);
    assert.equal(f.calls.locks, 1);
    assert.deepEqual(f.calls.loads, []);
  });
  test(platform + ' leaves other planning failures in force', async t => {
    const f = await fixture(t, platform);
    f.m.operations.daily_refresh.max_runtime_minutes = 800;
    const bad = await f.buildPlan();
    assert.equal(bad.sources[0].status, 'ready');
    assert.equal(bad.ready, false);
    assert.match(bad.configuration_error, /1 through 720/);
    assert.ok(!bad.timezone_only_mismatch);
  });
}

async function registration(t, platform, { configured = false, fail = false } = {}) {
  const f = await fixture(t, platform);
  if (!configured) delete f.m.client.timezone;
  f.save();
  const writes = [];
  let installed, installs = 0;
  const schedulerAdapter = {
    read: () => installed,
    install(definition) {
      installs++;
      if (fail) throw Error('synthetic task registration failure');
      installed = { exists:true, owned:true, enabled:true, definition };
    },
  };
  const invoke = (action, localTimezone) => cmdScheduleAllConfigured(f.path, action, {
    platform, principal:f.principal, localTimezone, existingSchedulerOwners:[], quiet:true,
    lifecycleLockHeld:true, planLoad:async () => [{ key:'upload', status:'ready' }],
    syncSourceExpectations:false, readSourceInventory:async () => ({ sources:[] }),
    schedulerAdapter, schedulerOptions:f.definitionOptions, localOnly:action === 'status',
    writeManifestAtomically(file, settings) {
      writes.push(settings.operations.daily_refresh.timezone);
      writeFileSync(file, JSON.stringify(settings));
    },
  });
  return { f, writes, invoke, schedulerAdapter, installs:() => installs,
    saved:() => JSON.parse(readFileSync(f.path, 'utf8')) };
}

for (const platform of ['darwin','win32']) {
  for (const configured of [true,false]) {
    test(platform+' still lists and runs an installed source after travel, owner zone set = '+configured, async t => {
      const r = await registration(t, platform, { configured });
      const first = await r.invoke('install', zone);
      assert.equal(r.installs(), 1);
      assert.equal(first.schedule.verified, true);
      const away = await r.invoke('status','Asia/Tokyo');
      assert.equal(away.plan.timezone, zone);
      assert.equal(away.schedule.plan_matches_registered_definition, true);
      assert.deepEqual(away.daily_coverage.scheduled_sources, ['upload']);
      assert.deepEqual(r.writes, configured ? [] : [zone]);
      assert.equal(r.saved().client.timezone, configured ? zone : undefined);
      const result = await r.f.run({ schedulerAdapter:r.schedulerAdapter,
        expectedDefinitionHash:first.schedule.definition.definition_hash });
      assert.equal(result.status, 'complete');
      assert.deepEqual(r.f.calls.loads, ['upload']);
      assert.equal(r.installs(), 1);
    });
  }
  test(platform+' restores the original zone-free manifest after a failed installation', async t => {
    const r = await registration(t, platform, { fail:true });
    await assert.rejects(r.invoke('install', zone), /synthetic task registration failure/);
    assert.equal(r.installs(), 1);
    assert.deepEqual(r.writes, [zone,undefined]);
    assert.deepEqual(r.saved(), r.f.m);
  });
}
