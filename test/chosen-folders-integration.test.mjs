import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildConfiguredDailyPlan, cmdChosenFolders, cmdIngestLocal, cmdLoad, loadSourceRegistry, planLoad } from '../brain.mjs';
import { captureChosenRootBinding, chosenSourceForBinding, assertChosenRootBinding } from '../ingest/chosen-root.mjs';
import { evaluateFinishedBrain } from '../operations/finished-brain.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

globalThis.fetch = () => assert.fail('chosen folder integration uses no external endpoints');
const fixed = '2026-12-09T21:00:00.000Z';
function fixture(t) {
  const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'chosen-integration-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const roots = ['one', 'two'].map(name => {
    const path = join(scratch, name); fs.mkdirSync(path);
    fs.writeFileSync(join(path, 'record.txt'), 'A synthetic selected original.');
    const binding = captureChosenRootBinding(path);
    return { path, binding, source: chosenSourceForBinding(binding) };
  });
  const path = join(scratch, 'manifest.json');
  const manifest = { client: { slug: 'synthetic', timezone: 'UTC' }, brain: { domain: 'synthetic.invalid' },
    corpora: { chosen_folders: { version: 1, enabled: true, roots }, bank_feed: { enabled: false, not_wanted: true } },
    operations: { health_causes: { enabled: false }, daily_refresh: { enabled: true, timezone: 'UTC' } } };
  const save = () => fs.writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 }); save();
  return { scratch, roots, path, manifest, save };
}

test('the real registry forwards bindings, flags, and approved inventories one leg per physical root', async t => {
  const f = fixture(t), calls = [];
  const entry = (await planLoad({ m: f.manifest, manifestPath: f.path, flags: { only: 'chosen_folders', 'dry-run': true },
    options: { chosenFolderPreviews: { [f.roots[0].source]: 'synthetic-fingerprint' } },
    commands: { ingestLocal: (...args) => calls.push(args) } })).find(entry => entry.key === 'chosen_folders');
  assert.equal(entry.status, 'ready'); assert.equal(entry.legs.length, 2);
  for (const leg of entry.legs) await leg.run();
  assert.equal(calls.length, 2);
  calls.forEach((args, index) => {
    assert.equal(args[2]['dry-run'], true); assert.equal(args[2].source, f.roots[index].source);
    assert.deepEqual(args[3].chosenRoot, f.roots[index]);
    assert.equal(args[3].chosenFolderPreviews[f.roots[0].source], 'synthetic-fingerprint');
  });
  assert.equal(loadSourceRegistry().chosen_folders.dailyOwner, 'daily-task');
});

test('a held physical root reaches the source lease and posts an upload error without importing the walker', async t => {
  const f = fixture(t), root = f.roots[0], receipts = [];
  fs.renameSync(root.path, `${root.path}-saved`); fs.mkdirSync(root.path);
  let leases = 0, imports = 0;
  const result = await cmdIngestLocal(f.manifest, f.path, { path: root.path, source: root.source }, {
    chosenRoot: root,
    withSourceIngestLock: (_input, action) => { leases++; return action({ assertOwned() {} }); },
    ingestLib: () => { imports++; assert.fail('a held root must not import content readers'); },
    resolveBaseUrl: async () => 'https://synthetic.invalid', resolveAdminKey: () => 'synthetic-unused',
    ingestNowMs: () => Date.parse(fixed), postSourceReceipt: async (_base, _key, receipt) => receipts.push(receipt),
  });
  assert.equal(leases, 1); assert.equal(imports, 0); assert.equal(result.held, true);
  assert.equal(receipts.length, 1); assert.equal(receipts[0].kind, 'upload');
  assert.equal(receipts[0].walk_complete, false); assert.equal(receipts[0].complete_sweep, false);
  assert.equal(receipts[0].docs_failed, 0, 'an unknown root holds coverage without inventing a failed original');
  assert.equal(receipts[0].docs_added, 0); assert.equal(receipts[0].status, 'error');
  assert.equal(receipts[0].issue_code, 'INPUT_REFUSED');
});

test('a selection removed under the source lease never falls back to an unbound ordinary upload', async t => {
  const f = fixture(t), selected = f.roots[0]; let leased = 0, imported = 0;
  const result = await cmdIngestLocal(f.manifest, f.path, { path: selected.path, source: selected.source }, {
    chosenRoot: selected,
    withSourceIngestLock: (_input, action) => {
      leased++; const current = structuredClone(f.manifest); current.corpora.chosen_folders.roots.shift();
      fs.writeFileSync(f.path, JSON.stringify(current)); return action({ assertOwned() {} });
    },
    ingestLib: () => { imported++; assert.fail('a removed selection cannot reach content readers'); },
    resolveBaseUrl: async () => 'https://synthetic.invalid', resolveAdminKey: () => 'synthetic-unused', postSourceReceipt: async () => {},
  });
  assert.equal(leased, 1); assert.equal(imported, 0); assert.equal(result.held, true);
  await assert.rejects(cmdIngestLocal(JSON.parse(fs.readFileSync(f.path)), f.path, { path: selected.path, source: selected.source }),
    { code: 'CHOSEN_ROOT_IDENTITY_CHANGED' });
});

test('an alternate explicit source cannot downgrade a saved chosen path to an unbound read', async t => {
  const f = fixture(t), root = f.roots[0]; let imported = 0;
  assert.ok(fs.statSync(join(root.path, 'record.txt')).size > 0, 'the chosen path contains a real original');
  await assert.rejects(cmdIngestLocal(f.manifest, f.path, { path: root.path, source: 'alternate', 'dry-run': true }, {
    withSourceIngestLock: (_input, action) => action({ assertOwned() {} }),
    ingestLib: async () => { imported++; throw Object.assign(new Error('unbound path reached'), { code: 'UNBOUND_READER_REACHED' }); },
  }), { code: 'CHOSEN_ROOT_IDENTITY_CHANGED' });
  assert.equal(imported, 0);
});

test('the real load sweep keeps other chosen roots running after an identity hold', async t => {
  const f = fixture(t), reached = [];
  const result = await cmdLoad(f.path, { lifecycleLockHeld: true, allowPartialRefresh: true, flags: { only: 'chosen_folders' }, log: () => {},
    commands: { ingestLocal: async (_m, _path, flags, options) => {
      reached.push(flags.source); assert.deepEqual(options.chosenRoot.binding, f.roots.find(root => root.source === flags.source).binding);
      return flags.source === f.roots[0].source
        ? { complete: false, held: true, created: 0, docs_failed: 1 }
        : { complete: true, created: 1, updated: 0, unchanged: 0, original_files: { candidates: 1, accepted: 1, not_accepted: 0 } };
    } } });
  assert.equal(reached.length, 2, 'both distinct real registry legs were reached');
  assert.equal(result.entries.find(entry => entry.key === 'chosen_folders').status, 'partial');
  assert.equal(result.entries.find(entry => entry.key === 'chosen_folders').refreshSucceeded, false);
});

test('an older registry reports the new corpus as unsupported rather than running an ordinary upload', async t => {
  const f = fixture(t); let reads = 0;
  const registry = loadSourceRegistry({ ingestLocal() { reads++; } }); delete registry.chosen_folders;
  const result = await planLoad({ m: f.manifest, manifestPath: f.path, registry });
  const entry = result.find(entry => entry.key === 'chosen_folders');
  assert.equal(entry.enabled, true); assert.equal(entry.status, 'unavailable'); assert.equal(entry.legs.length, 0);
  assert.match(entry.reason, /no loader/u); assert.equal(reads, 0);
});

test('repeated root holds never put healthy sibling roots behind a checkpoint cooldown', async t => {
  const f = fixture(t);
  const plan = await buildConfiguredDailyPlan(f.manifest, f.path, { platform: 'darwin', principal: 'synthetic', localTimezone: 'UTC', existingSchedulerOwners: [] });
  let ledger = null, runs = 0, current = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    current = Date.parse(fixed) + attempt * 60_000;
    await runDailyRefresh({ plan, platform: 'darwin', home: f.scratch,
      now: () => new Date(current), acquireLock: () => ({ assertOwned() {}, release() {} }),
      readCheckpoint: () => ({ checkpoint_revision: null, phase: 'unknown', queued_work: null }),
      progressStore: { read: () => ledger, write: value => { ledger = structuredClone(value); } },
      runSource: async source => {
        assert.equal(source.run_key, 'chosen_folders'); runs++;
        return { entries: [{ key: 'chosen_folders', status: 'partial', chosen_holds: 1 }], loaded: 1, partial: 1 };
      },
      readFreshness: async () => Object.fromEntries(f.roots.map((root, index) => [root.source, { kind: 'upload',
        last_successful_run_at: index === 0 ? '2026-12-09T20:00:00.000Z' : new Date(current).toISOString(),
        latest_run: { metrics_version: 1, outcome: index === 0 ? 'failed' : 'completed',
          started_at: new Date(current).toISOString(), finished_at: new Date(current).toISOString(),
          docs_added: index === 0 ? 0 : 1, docs_updated: 0, docs_unchanged: 0, docs_failed: 0, docs_refused: 0, docs_withheld: 0 } }])),
    });
  }
  assert.equal(runs, 4, 'every reached run must still dispatch the healthy sibling despite the other root hold');
  assert.ok(Object.values(ledger.sources).every(row => row.next_retry_at === null));
});

test('Finished uses each saved chosen source with the existing upload receipt kind', t => {
  const f = fixture(t);
  const evidence = { daily: { plan: { enabled: true, ready: true }, schedule: { installed: true, enabled: true,
    plan_matches_registered_definition: true, registered_node_usable: true, registered_runner_usable: true } },
    sources: { complete: true, sources: f.roots.map(root => ({ name: root.source, kind: 'upload', registered: true,
      receipt: { first_stored_ingest_at: fixed } })) }, bank: [], claude: { reachable: true } };
  assert.equal(evaluateFinishedBrain(f.manifest, evidence).finished, true);
  evidence.sources.sources.pop();
  assert.equal(evaluateFinishedBrain(f.manifest, evidence).missing.filter(gap => gap.code === 'source_not_loaded').length, 1);
  f.manifest.corpora.chosen_folders.roots = [null];
  assert.equal(evaluateFinishedBrain(f.manifest, evidence).missing[0].code, 'manifest_unavailable');
});

test('the production helper adapter uses real daily mutations, default definition hashes, and the normal runner', async t => {
  const f = fixture(t), calls = [], receipts = [];
  let nativeState = null, sourceRan = false, leases = 0;
  f.manifest.operations.daily_refresh.enabled = false;
  delete f.manifest.corpora.chosen_folders; f.save();
  const home = join(f.scratch, 'home'); fs.mkdirSync(home);
  const schedulerAdapter = {
    read() { calls.push('native-read'); return nativeState; },
    install(definition) { calls.push('native-install'); nativeState = { exists: true, owned: true, enabled: true, definition }; },
    setEnabled(_identity, enabled) { nativeState.enabled = enabled; },
    remove() { calls.push('native-remove'); nativeState = null; },
  };
  const definitionOptions = { platform: 'darwin', home, nodePath: process.execPath,
    brainPath: fileURLToPath(new URL('../brain.mjs', import.meta.url)),
    runnerPath: fileURLToPath(new URL('../operations/daily-refresh-run.mjs', import.meta.url)) };
  const options = { platform: 'darwin', home,
    ingest: { walk(_root, walkOptions) { assertChosenRootBinding(walkOptions.chosenRootBinding);
      return { files: [], skipped: [], complete: true, bounded: false, scannedEntries: 0 }; } },
    now: () => 1000, wait: async milliseconds => { assert.ok(milliseconds >= 1000); calls.push('wait'); },
    withLifecycle: (_input, action) => { leases++; return action({ assertOwned() {} }); },
    readInput: async () => JSON.stringify({ contract: 'chosen-folders-v1', mode: 'pick', operation: 'replace', paths: [f.roots[0].path] }),
    dailyOptions: { platform: 'darwin', home, principal: 'synthetic-principal', localTimezone: 'UTC', existingSchedulerOwners: [],
      schedulerAdapter, schedulerOptions: definitionOptions, definitionOptions, syncSourceExpectations: false,
      readSourceInventory: async () => ({ sources: [] }), readUpdateTransaction: () => null,
      runSource: async source => { calls.push('normal-runner'); assert.equal(source.run_key, 'chosen_folders');
        assert.equal(source.source_names.length, 1); sourceRan = true; return { status: 'complete', loaded: 1 }; },
      readFreshness: async () => Object.fromEntries([f.roots[0]].map(root => [root.source, { kind: 'upload',
        last_successful_run_at: sourceRan ? fixed : null,
        latest_run: { metrics_version: 1, outcome: 'completed', started_at: fixed, finished_at: fixed,
          docs_added: sourceRan ? 1 : 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, docs_withheld: 0 } }])),
      now: () => new Date(fixed), writeReceipt: receipt => receipts.push(receipt),
    } };
  const plan = await cmdChosenFolders(['preview', f.path, '--input', '-', '--json'], options);
  options.readInput = async () => JSON.stringify({ plan, approve: plan.approval });
  const result = await cmdChosenFolders(['apply', f.path, '--input', '-', '--json'], options);
  assert.equal(result.status, 'saved'); assert.equal(leases, 1);
  assert.ok(calls.includes('native-install') && calls.includes('normal-runner'));
  assert.equal(result.daily.schedule.plan_matches_registered_definition, true);
  assert.equal(result.daily.schedule.registered_runner_usable, true);
  assert.ok(receipts.some(receipt => receipt.kind === 'daily_refresh_source'));
  assert.equal(nativeState.definition.native_contract.arguments[1], definitionOptions.runnerPath);
});
