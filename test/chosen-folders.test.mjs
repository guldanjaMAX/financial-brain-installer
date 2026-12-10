import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { captureChosenRootBinding, assertChosenRootBinding, chosenSourceForBinding } from '../ingest/chosen-root.mjs';
import { applyChosenFolders, previewChosenFolders, recoverChosenFolders, manifestWithChosenFolders,
  chosenFolderEntries, chosenFoldersTransactionPath, runChosenFoldersCommand } from '../operations/chosen-folders.mjs';

globalThis.fetch = () => assert.fail('chosen folder fixtures must never contact an endpoint');
const request = paths => ({ contract: 'chosen-folders-v1', mode: 'pick', operation: 'replace', paths });
const bytes = value => `${JSON.stringify(value, null, 2)}\n`;
function fixture(t, explicit = true) {
  const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'chosen-settings-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home'); fs.mkdirSync(home);
  const roots = ['Desktop', 'Documents', 'Other'].map(name => { const path = join(home, name); fs.mkdirSync(path); return path; });
  const path = join(scratch, 'manifest.json');
  const manifest = { client: { slug: 'synthetic', timezone: 'UTC' }, brain: { domain: 'synthetic.invalid' },
    corpora: { calendar: { enabled: true }, gmail: { enabled: true } },
    safety: { private_path_prefixes: ['_private'], credential_scanner: { enabled: true } },
    operations: { daily_refresh: { enabled: true, cron: '7 9 * * *', timezone: 'UTC',
      ...(explicit ? { sources: { calendar: { state: 'selected' }, gmail: { state: 'held', reason: 'Owner choice' } } } : {}) } } };
  fs.writeFileSync(path, bytes(manifest), { mode: 0o600 });
  let installed = true, enabled = true;
  const calls = [], waits = [];
  const ingest = { walk(root, options) {
    calls.push('count'); assertChosenRootBinding(options.chosenRootBinding);
    return { files: [], skipped: [], complete: true, bounded: false, scannedEntries: 0 };
  } };
  const status = () => ({ plan: { identity: { id: 'synthetic' }, enabled: JSON.parse(fs.readFileSync(path)).operations.daily_refresh.enabled,
    sources: [{ key: 'calendar', class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    schedule: { installed, enabled, plan_matches_registered_definition: true, registered_node_usable: true,
      registered_runner_usable: true, state: { owned: true, definition: { definition_hash: 'synthetic' } } } });
  const options = { platform: 'darwin', home, ingest, now: () => 1000,
    withLifecycle: (_input, action) => action({ assertOwned() { calls.push('lease'); } }),
    wait: async milliseconds => { assert.ok(milliseconds >= 1000); waits.push(milliseconds); calls.push('wait'); },
    async daily(action, _path, extra) {
      calls.push(action); extra?.assertOwned?.();
      if (action === 'run') return { status: 'complete', sources: [{ source: 'synthetic', status: 'complete' }] };
      if (action === 'off' || action === 'on') {
        const current = JSON.parse(fs.readFileSync(path));
        current.operations.daily_refresh.enabled = action === 'on';
        fs.writeFileSync(path, bytes(current), { mode: 0o600 });
        installed = enabled = action === 'on';
      }
      return status();
    },
  };
  return { scratch, home, roots, path, manifest, calls, waits, options, status,
    setDaily(value) { installed = enabled = value; manifest.operations.daily_refresh.enabled = value; fs.writeFileSync(path, bytes(manifest)); } };
}

test('All resolves only Desktop and Documents physical roots, including a Documents alias', async t => {
  const f = fixture(t);
  const physical = join(f.scratch, 'Library', 'CloudStorage', 'OneDrive-synthetic', 'ChosenDocuments');
  fs.mkdirSync(physical, { recursive: true }); fs.renameSync(f.roots[1], `${f.roots[1]}-old`); fs.symlinkSync(physical, f.roots[1]);
  const result = await previewChosenFolders(f.path, { contract: 'chosen-folders-v1', mode: 'all', operation: 'replace' }, f.options);
  assert.deepEqual(result.roots.map(root => root.path).sort(), [f.roots[0], physical].sort());
  assert.equal(result.count.unit, 'original_files'); assert.equal(result.count.exact, true);
  assert.equal(f.calls.filter(call => call === 'count').length, 2);
  assert.equal(result.roots.some(root => root.path === dirname(physical)), false);
});

for (const target of ['Library/CloudStorage/OneDrive-synthetic', 'Library/CloudStorage/OtherProvider-synthetic',
  'Dropbox', 'Library/CloudStorage/OneDrive-synthetic/SharePoint/Library', '.']) {
  test(`All never adopts a broad special-folder alias: ${target}`, async t => {
    const f = fixture(t), physical = join(f.home, target);
    fs.mkdirSync(physical, { recursive: true });
    fs.renameSync(f.roots[1], `${f.roots[1]}-old`); fs.symlinkSync(physical, f.roots[1]);
    const explicit = await previewChosenFolders(f.path, request([physical]), f.options);
    assert.equal(explicit.roots.length, 1, 'an explicit nonempty Pick plan reaches the physical root decision');
    assert.equal(explicit.roots[0].path, physical);
    f.calls.length = 0; const before = fs.readFileSync(f.path);
    await assert.rejects(previewChosenFolders(f.path, { contract: 'chosen-folders-v1', mode: 'all', operation: 'replace' }, f.options),
      { code: 'CHOSEN_ALL_ROOT_UNSAFE' });
    assert.equal(f.calls.includes('count'), false); assert.equal(f.calls.includes('off'), false);
    assert.ok(fs.readFileSync(f.path).equals(before));
  });
}

test('nested ticked folders become one distinct reader and preserve the unticked sibling', async t => {
  const f = fixture(t); const child = join(f.roots[0], 'Chosen'); fs.mkdirSync(child);
  const result = await previewChosenFolders(f.path, request([child, f.roots[0], child]), f.options);
  assert.equal(result.roots.length, 1); assert.equal(result.roots[0].path, f.roots[0]);
  assert.equal(f.calls.filter(call => call === 'count').length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest, 'preview never edits the manifest');
  assert.equal(f.calls.includes('off'), false);
});

test('save uses off/edit/wait/on/run/status, a private backup, and unchanged timing/holds/safety', async t => {
  const f = fixture(t), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  const result = await applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  assert.equal(result.status, 'saved'); assert.equal(result.changed, true);
  assert.deepEqual(f.calls.filter(call => ['off', 'wait', 'on', 'run', 'status'].includes(call)), ['status', 'off', 'wait', 'on', 'run', 'status']);
  const saved = JSON.parse(fs.readFileSync(f.path));
  assert.deepEqual(saved.safety, f.manifest.safety);
  assert.deepEqual(saved.corpora.calendar, f.manifest.corpora.calendar);
  assert.deepEqual(saved.operations.daily_refresh.sources.gmail, f.manifest.operations.daily_refresh.sources.gmail);
  assert.equal(saved.operations.daily_refresh.cron, '7 9 * * *');
  assert.equal(saved.operations.daily_refresh.timezone, 'UTC');
  const backups = fs.readdirSync(f.scratch).filter(name => name.startsWith('manifest.json.before-chosen-folders-'));
  assert.ok(backups.length >= 1, 'the backup decision was reached');
  assert.equal(fs.statSync(join(f.scratch, backups[0])).mode & 0o077, 0);
  assert.equal(fs.existsSync(chosenFoldersTransactionPath(f.path)), false);
});

test('re-saving the same selection is idempotent, with no duplicate roots or pause/edit', async t => {
  const f = fixture(t); let plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  await applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  const before = fs.readFileSync(f.path); f.calls.length = 0;
  plan = await previewChosenFolders(f.path, request([f.roots[0], f.roots[0]]), f.options);
  const saved = await applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  assert.equal(saved.changed, false); assert.ok(fs.readFileSync(f.path).equals(before));
  assert.equal(chosenFolderEntries(JSON.parse(before)).length, 1);
  assert.ok(f.calls.includes('run')); assert.equal(f.calls.includes('off'), false);
});

for (const explicit of [false, true]) test(`settings add/remove/replace preserve existing ${explicit ? 'explicit' : 'automatic'} daily choices`, async t => {
  const f = fixture(t, explicit);
  async function apply(input) {
    const plan = await previewChosenFolders(f.path, input, f.options);
    return applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  }
  await apply(request([f.roots[0]]));
  await apply({ ...request([f.roots[1]]), operation: 'add' });
  let saved = JSON.parse(fs.readFileSync(f.path)), roots = chosenFolderEntries(saved);
  assert.equal(roots.length, 2);
  const removed = roots.find(root => root.path === f.roots[0]).source;
  const result = await apply({ ...request([]), operation: 'remove', sources: [removed] });
  assert.deepEqual(result.removed_sources, [removed]); assert.match(result.retained, /already brought.*kept/u);
  saved = JSON.parse(fs.readFileSync(f.path)); roots = chosenFolderEntries(saved);
  assert.equal(roots.length, 1); assert.equal(roots[0].path, f.roots[1]);
  await apply(request([f.roots[2]]));
  saved = JSON.parse(fs.readFileSync(f.path));
  assert.deepEqual(chosenFolderEntries(saved).map(root => root.path), [f.roots[2]]);
  if (explicit) assert.deepEqual(saved.operations.daily_refresh.sources.gmail, { state: 'held', reason: 'Owner choice' });
  else assert.equal(saved.operations.daily_refresh.sources, undefined);
  assert.deepEqual(saved.safety, f.manifest.safety);
});

for (const stage of ['off', 'write', 'on', 'run', 'status']) test(`failure at ${stage} restores the previous selection and daily setting`, async t => {
  const f = fixture(t), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  const daily = f.options.daily;
  let reached = 0;
  f.options.daily = async (action, ...args) => {
    if (action === stage && (stage !== 'status' || f.calls.includes('run')) && reached++ === 0) throw new Error('synthetic step failure');
    return daily(action, ...args);
  };
  if (stage === 'write') f.options.writeManifest = (path, value, options) => {
    if (reached++ === 0) throw new Error('synthetic atomic write failure');
    fs.writeFileSync(path, bytes(value), { mode: 0o600 });
  };
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_APPLY_ROLLED_BACK' });
  assert.ok(reached > 0, 'the requested failing decision point was reached');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest);
  assert.equal(f.status().schedule.enabled, true);
  assert.equal(fs.existsSync(chosenFoldersTransactionPath(f.path)), false);
});

test('a changed preview reaches counting but cannot pause, write, enable, or load', async t => {
  const f = fixture(t), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  const changed = structuredClone(f.manifest); changed.safety.private_path_prefixes.push('_more');
  fs.writeFileSync(f.path, bytes(changed));
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_PREVIEW_CHANGED' });
  assert.ok(f.calls.filter(call => call === 'count').length >= 2);
  assert.equal(f.calls.includes('off'), false); assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), changed);
});

test('a failed run receipt triggers rollback rather than claiming the setup finished', async t => {
  const f = fixture(t), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  const daily = f.options.daily; let runs = 0;
  f.options.daily = async (action, ...args) => action === 'run' ? (runs++, { status: 'failed', sources: [] }) : daily(action, ...args);
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_APPLY_ROLLED_BACK' });
  assert.equal(runs, 1); assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest);
});

test('rollback preserves an originally off daily task', async t => {
  const f = fixture(t); f.setDaily(false);
  const plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options), daily = f.options.daily;
  let runs = 0;
  f.options.daily = async (action, ...args) => action === 'run' ? (runs++, Promise.reject(new Error('synthetic first-run failure'))) : daily(action, ...args);
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_APPLY_ROLLED_BACK' });
  assert.equal(runs, 1); assert.equal(f.status().schedule.installed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest);
});

test('removing a missing last folder stops its reader without touching its saved files', async t => {
  const f = fixture(t), binding = captureChosenRootBinding(f.roots[0]);
  const source = chosenSourceForBinding(binding);
  f.manifest.corpora.chosen_folders = { version: 1, enabled: true, roots: [{ path: f.roots[0], source, binding }] };
  fs.writeFileSync(f.path, bytes(f.manifest));
  const moved = `${f.roots[0]}-saved`; fs.renameSync(f.roots[0], moved);
  const daily = f.options.daily;
  f.options.daily = async (action, ...args) => {
    const result = await daily(action, ...args);
    return { ...result, plan: { ...result.plan, sources: [] } };
  };
  const plan = await previewChosenFolders(f.path, { ...request([]), operation: 'remove', sources: [source] }, f.options);
  assert.equal(plan.roots.length, 0); assert.deepEqual(plan.removed_sources, [source]);
  f.calls.length = 0;
  const result = await applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  assert.equal(result.daily.schedule.installed, false); assert.equal(f.calls.includes('on'), false); assert.equal(f.calls.includes('run'), false);
  assert.ok(fs.existsSync(moved)); assert.equal(JSON.parse(fs.readFileSync(f.path)).corpora.chosen_folders.enabled, false);
  assert.equal(f.calls.includes('count'), false, 'removing an unavailable root never enumerates it');
});

test('fully counted cloud-only work can be scheduled without inventing accepted files', async t => {
  const f = fixture(t);
  f.options.ingest.walk = () => ({ files: [], skipped: [{ path: 'synthetic.txt', scope: 'file', waiting: true, reason_code: 'cloud_file_waiting' }],
    complete: true, bounded: false, scannedEntries: 1 });
  const plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  assert.equal(plan.count.files_now, 0); assert.equal(plan.count.waiting_files, 1);
  const daily = f.options.daily; let runs = 0;
  f.options.daily = async (action, ...args) => action === 'run' ? (runs++, { status: 'failed', original_files: [
    { candidates: 0, accepted: 0, not_accepted: 0, count: plan.counts[0] }], sources: [] }) : daily(action, ...args);
  const result = await applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options);
  assert.equal(runs, 1); assert.equal(result.status, 'saved');
  assert.equal(result.run.status, 'failed', 'the native runner evidence remains unchanged');
  assert.equal(result.run.original_files[0].accepted, 0);
});

test('an unrelated edit during the pause is preserved and leaves an explicit recovery record', async t => {
  const f = fixture(t), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  let reached = 0;
  f.options.wait = async () => {
    reached++; const manifest = JSON.parse(fs.readFileSync(f.path));
    manifest.safety.private_path_prefixes.push('_added'); fs.writeFileSync(f.path, bytes(manifest));
  };
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_RECOVERY_REQUIRED' });
  assert.equal(reached, 1); assert.ok(JSON.parse(fs.readFileSync(f.path)).safety.private_path_prefixes.includes('_added'));
  assert.ok(fs.existsSync(chosenFoldersTransactionPath(f.path)));
  await assert.rejects(recoverChosenFolders(f.path, f.options), { code: 'CHOSEN_RECOVERY_REQUIRED' });
  assert.ok(JSON.parse(fs.readFileSync(f.path)).safety.private_path_prefixes.includes('_added'));
});

test('a broad active upload cannot survive a narrower picker promise', async t => {
  const f = fixture(t); const manifest = structuredClone(f.manifest);
  manifest.corpora.upload = { enabled: true, folders: [{ path: f.home, source: 'existing-local' }] };
  fs.writeFileSync(f.path, bytes(manifest));
  await assert.rejects(previewChosenFolders(f.path, request([f.roots[0]]), f.options), { code: 'CHOSEN_READER_OVERLAP' });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), manifest); assert.equal(f.calls.includes('off'), false);
});

test('settings add validates the combined selection before counting or pausing its task', async t => {
  const f = fixture(t), paths = [];
  for (let index = 0; index < 129; index++) {
    const path = join(f.home, `selected-${index}`); fs.mkdirSync(path); paths.push(path);
  }
  const existing = await previewChosenFolders(f.path, request(paths.slice(0, 128)), f.options);
  assert.equal(existing.roots.length, 128, 'the nonempty maximum-sized plan reached the actual planner');
  const manifest = manifestWithChosenFolders(f.manifest, existing.roots);
  fs.writeFileSync(f.path, bytes(manifest)); const before = fs.readFileSync(f.path); f.calls.length = 0;
  await assert.rejects(previewChosenFolders(f.path, { ...request([paths[128]]), operation: 'add' }, f.options),
    { code: 'CHOSEN_REQUEST_INVALID' });
  assert.equal(f.calls.includes('count'), false); assert.equal(f.calls.includes('off'), false);
  assert.ok(fs.readFileSync(f.path).equals(before));
});

test('a shared count deadline stops opening metadata readers for later chosen roots', async t => {
  const f = fixture(t); let clock = 0, walks = 0;
  f.options.now = () => clock;
  f.options.ingest.walk = () => { walks++; clock = 100;
    return { files: [], skipped: [], complete: true, bounded: false, scannedEntries: 1 }; };
  const plan = await previewChosenFolders(f.path, { ...request(f.roots.slice(0, 2)), count_budget_ms: 10 }, f.options);
  assert.equal(plan.roots.length, 2, 'both physical choices reached preparation');
  assert.equal(walks, 1, 'the first real decision reached the deadline; a second metadata reader must not start');
  assert.equal(plan.count.time_cap_hit, true); assert.equal(plan.count.exact, false); assert.equal(plan.ready, false);
  assert.match(plan.count.display, /^at least /u); assert.equal(f.calls.includes('off'), false);
});

test('request parsing rejects unsupported platform and unexpected flags without edits', async t => {
  const f = fixture(t);
  await assert.rejects(previewChosenFolders(f.path, request([f.roots[0]]), { ...f.options, platform: 'win32' }), { code: 'CHOSEN_PLATFORM_UNSUPPORTED' });
  await assert.rejects(runChosenFoldersCommand(['preview', f.path, '--json', '--unknown'], f.options), { code: 'CHOSEN_REQUEST_INVALID' });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest);
});

test('an unavailable metadata count keeps Go off and cannot pause the current task', async t => {
  const f = fixture(t); let decisions = 0;
  f.options.ingest.walk = () => { decisions++; return { files: [], skipped: [{ path: 'unavailable.txt', scope: 'file',
    waiting: true, reason_code: 'cloud_metadata_waiting' }], complete: true, bounded: false, scannedEntries: 1 }; };
  const before = fs.readFileSync(f.path), plan = await previewChosenFolders(f.path, request([f.roots[0]]), f.options);
  assert.equal(plan.roots.length, 1); assert.equal(decisions, 1, 'a nonempty physical plan reached metadata classification');
  assert.equal(plan.count.metadata_waiting_files, 1); assert.equal(plan.count.waiting_files, 0);
  assert.equal(plan.count.exact, false); assert.equal(plan.ready, false);
  await assert.rejects(applyChosenFolders(f.path, { plan, approve: plan.approval }, f.options), { code: 'CHOSEN_PREVIEW_CHANGED' });
  assert.equal(decisions, 2); assert.equal(f.calls.includes('off'), false); assert.ok(fs.readFileSync(f.path).equals(before));
});

test('physical identity is versioned, complete, and never trims identifiers on one side', t => {
  const f = fixture(t), binding = captureChosenRootBinding(f.roots[0]);
  assert.equal(binding.version, 1); assert.equal(binding.ancestors[0].path, '/');
  assert.equal(binding.ancestors.at(-1).path, binding.realpath);
  assert.match(chosenSourceForBinding(binding), /^chosen-[a-f0-9]{24}$/u);
  const bad = structuredClone(binding); bad.ancestors.at(-1).ino += ' ';
  assert.throws(() => assertChosenRootBinding(bad), { code: 'CHOSEN_ROOT_IDENTITY_CHANGED' });
  bad.ancestors.pop(); assert.throws(() => assertChosenRootBinding(bad));
});

test('a process-loss recovery restores the approved previous selection and keeps its backup', async t => {
  const f = fixture(t), original = fs.readFileSync(f.path);
  const binding = captureChosenRootBinding(f.roots[0]);
  const roots = [{ path: binding.realpath, source: chosenSourceForBinding(binding), binding }];
  const backup = `${f.path}.before-chosen-folders-${'a'.repeat(24)}.json`;
  fs.writeFileSync(backup, original, { mode: 0o600 });
  fs.writeFileSync(f.path, bytes(manifestWithChosenFolders(f.manifest, roots)));
  fs.writeFileSync(chosenFoldersTransactionPath(f.path), bytes({ contract: 'chosen-folders-v1', backup,
    before_sha256: createHash('sha256').update(original).digest('hex'), roots, stage: 'enabled',
    prior_installed: true, prior_enabled: true }), { mode: 0o600 });
  const recovered = await recoverChosenFolders(f.path, f.options);
  assert.equal(recovered.recovered, true); assert.deepEqual(JSON.parse(fs.readFileSync(f.path)), f.manifest);
  assert.ok(fs.existsSync(backup)); assert.ok(f.calls.includes('off') && f.calls.includes('on'));
});
