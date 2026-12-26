import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mcpRegistrationDescriptor, mcpRegistrationIsExact, mcpRegistrationIsInstallerOwned,
  readFinishedBrain, refreshOwnerAssistantConnectionsAfterUpdate, wireAgents } from '../brain.mjs';
import { windowsPublicUpdateCheckpoint } from '../brain.mjs';
import { activateStableRuntime } from '../operations/stable-runtime.mjs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { targetReadback } from '../scripts/run-approved-release-update.mjs';
import { targetUpdateProgress } from '../brain.mjs';
import { VERSION, KEY } from './fixtures/update-acceptance-1202.mjs';

// Reproduce Setup's captured layout and locator fields, not an npm prefix that
// the updater already understands. All host, credential and HTTP seams are fake.
const SETUP_CASES = [
  { run: '0436', markerVersion: '0.4.36', packageVersion: '0.4.36' },
  { run: '0445', markerVersion: '0.4.45', packageVersion: '0.4.46' },
];

function fixture(t, { setup = true, setupCase = SETUP_CASES[0], platform = 'darwin', change = () => {}, installedVersion } = {}) {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true },
    installedVersion,
    throughSchema: setup ? 73 : 70,
    manifestSubdirectory: setup ? `AppData/Local/FinancialBrainClient/${setupCase.run}` : 'owner' });
  const home = f.root;
  const local = join(home, 'AppData', 'Local');
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: local,
    APPDATA: join(home, 'AppData', 'Roaming'), BRAIN_NO_WRANGLER_LOGIN: '1' };
  const oldRoot = setup ? join(dirname(f.manifestPath), 'package')
    : join(home, '.financial-brain-v0.4.34', 'lib', 'node_modules', 'brain-installer');
  const oldServer = join(oldRoot, 'components', 'brain-mcp.mjs');
  mkdirSync(dirname(oldServer), { recursive: true });
  writeFileSync(oldServer, 'throw new Error("old runtime must never execute");\n');
  writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ name: 'brain-installer', version: setup ? setupCase.packageVersion : '0.4.34' }));
  const marker = join(dirname(f.manifestPath), 'SETUP-OWNED.txt');
  if (setup) writeFileSync(marker, `Financial Brain Setup ${setupCase.markerVersion}`);
  const current = platform === 'win32'
    ? join(local, 'FinancialBrain-v' + VERSION, 'node_modules', 'brain-installer')
    : join(home, '.financial-brain-v' + VERSION, 'lib', 'node_modules', 'brain-installer');
  for (const dir of ['components', 'operations']) mkdirSync(join(current, dir), { recursive: true });
  writeFileSync(join(current, 'package.json'), JSON.stringify({ name: 'brain-installer', version: VERSION }));
  writeFileSync(join(current, 'brain.mjs'), `console.log(${JSON.stringify(VERSION)});\n`);
  writeFileSync(join(current, 'components', 'brain-mcp.mjs'), 'export {};\n');
  writeFileSync(join(current, 'operations', 'daily-refresh-run.mjs'), 'export {};\n');
  activateStableRuntime({ runtimeRoot: current, environment, platform });
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const desired = mcpRegistrationDescriptor(f.manifest(), f.manifestPath, {
    baseUrl: 'https://brain.example.invalid', environment, platform });
  const entry = { type: 'stdio', command: desired.command, args: [oldServer], env: { ...desired.env } };
  change({ entry, marker, oldRoot, oldServer, f });
  const code = join(home, '.claude.json');
  const desktop = platform === 'win32' ? join(environment.APPDATA, 'Claude', 'claude_desktop_config.json')
    : join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  mkdirSync(dirname(desktop), { recursive: true });
  const foreign = { command: 'foreign-runtime', args: [], env: { BRAIN_NAME: 'other-fixture' } };
  const text = '{"number":9007199254740993,"mcpServers":{' +
    '"other-fixture":' + JSON.stringify(foreign) + ',"fixture":' + JSON.stringify(entry) + '}}\n';
  for (const path of [code, desktop]) writeFileSync(path, text);
  const calls = [];
  const agentOptions = { environment, platform, claudeConfigPath: code,
    updateClaudeConfigInPlace: true, targets: ['claude-code-mcp'],
    adminKeyPersistencePlan: () => ({}), readAdminKeyDurably: () => KEY,
    verifyMcpRuntime: descriptor => { calls.push(descriptor); assert.deepEqual(descriptor.args, desired.args); return true; },
    runCommand: () => assert.fail('no host CLI, credential helper, old runtime or browser may execute') };
  Object.assign(f.options, { reconcileExistingOwnerAgents: wireAgents, updateAgentOptions: agentOptions });
  const evidence = { daily: () => ({ plan: { enabled: true, ready: true }, schedule: {
    installed: true, enabled: true, plan_matches_registered_definition: true,
    registered_node_usable: true, registered_runner_usable: true } }),
    sources: () => ({ complete: true, sources: [] }), bank: () => [{ state: 'connected', ok: true }] };
  f.options.finishedBrainReaders = evidence;
  f.options.verifyMcpRuntime = agentOptions.verifyMcpRuntime;
  const read = () => [code, desktop].map(path => readFileSync(path));
  const snap = () => [code, desktop].map(path => ({ bytes: readFileSync(path), mtime: statSync(path).mtimeMs }));
  const refresh = () => refreshOwnerAssistantConnectionsAfterUpdate(f.manifest(), f.manifestPath, {
    baseUrl: 'https://brain.example.invalid', agentOptions, reportOk() {}, reportInfo() {}, reportWarning() {} });
  return { ...f, current, oldRoot, oldServer, marker, desired, code, desktop, calls, read, snap, refresh, foreign };
}

test('finished 0436 owner with carried 0.4.48 commits the target readback receipt', {skip: process.platform !== 'win32'}, async t => {
  const f = fixture(t, {platform: 'win32', installedVersion: '0.4.48',
    setupCase: {run: '0436', markerVersion: '0.4.36', packageVersion: '0.4.48'}});
  f.options.updateProgressOptions = {home: f.root, windowsAcl() {}};
  await f.run();
  assert.equal(f.manifest().brain.version, VERSION);
  assert.deepEqual(await targetReadback(['--target-readback', f.manifestPath, 'completed'], {
    progress: path => targetUpdateProgress(path, f.options.updateProgressOptions),
    finishedBrain: path => readFinishedBrain(path, f.options),
  }), {completion: 'verified', finished: true});
});

test('a refused pre-pause check leaves the finished Setup owner daily imports enabled', async t => {
  const f = fixture(t, {platform: 'win32', installedVersion: '0.4.48',
    setupCase: {run: '0436', markerVersion: '0.4.36', packageVersion: '0.4.48'}});
  const m = f.manifest();
  m.corpora.bank_feed = {enabled: true, provider: 'custom'};
  writeFileSync(f.manifestPath, JSON.stringify(m));
  const before = readFileSync(f.manifestPath), schedule = structuredClone(f.state());
  assert.equal(schedule.enabled, true);
  f.options.updateProgressOptions = {home: f.root, windowsAcl() {}};
  await assert.rejects(f.run(), error => (error.supportCode ?? error.code) === 'UPDATE_BANK_SETTINGS');
  assert.deepEqual(f.events.filter(event => event === 'daily:false' || event.startsWith('deploy:')), []);
  assert.deepEqual(f.state(), schedule);
  assert.deepEqual(readFileSync(f.manifestPath), before);
  assert.equal(f.transaction(), null);
  assert.equal(f.writer.receipts.length, 0);
  assert.equal(f.workerVersion(), '0.4.48');
  assert.deepEqual(targetUpdateProgress(f.manifestPath, f.options.updateProgressOptions).setupCompletion(),
    {completion: 'unverified', attempt: null});
});

test('Setup-owned and older owner entries finish through the updater on the first run and repeat', async t => {
  for (const settings of [...SETUP_CASES.flatMap(setupCase => ['darwin', 'win32'].map(platform => ({ setupCase, platform }))),
    { setup: false, platform: 'darwin' }]) await t.test(JSON.stringify(settings), async t => {
    const f = fixture(t, settings);
    const originalPackage = readFileSync(f.oldServer);
    const output = [];
    t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
    assert.equal(mcpRegistrationIsInstallerOwned(JSON.parse(f.read()[0]).mcpServers.fixture, f.desired), true);
    await f.run();
    assert.ok(f.events.includes('acceptance') && f.events.includes('health:exact'), 'real update decisions reached');
    assert.ok(f.calls.length >= 3, 'Code, Desktop and final finished check all reached the current-runtime probe');
    for (const bytes of f.read()) {
      assert.ok(mcpRegistrationIsExact(JSON.parse(bytes).mcpServers.fixture, f.desired));
      assert.deepEqual(JSON.parse(bytes).mcpServers['other-fixture'], f.foreign);
      assert.match(bytes.toString(), /"number":9007199254740993/u);
    }
    assert.match(f.closing.join('\n'), /Brain finished: yes\./u);
    assert.match(output.join('\n'), /Done\. Your Brain is now on version .+ and passed its checks\./u);
    const after = f.snap();
    await f.run();
    assert.deepEqual(f.snap(), after, 'repeat changes no config bytes or timestamps');
    assert.deepEqual(readFileSync(f.oldServer), originalPackage);
    assert.doesNotMatch(output.join('\n'), /name is already in use/u);
  });
});

for (const setupCase of SETUP_CASES) test(`Windows in-app pre-update checkpoint accepts proven Setup ${setupCase.run} ownership and rejects another Brain`, async t => {
  const f = fixture(t, { setupCase, platform: 'win32' });
  const options = { receiptRoot: f.root, agentOptions: f.options.updateAgentOptions };
  const before = f.snap();
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, options), false,
    'pre-update ownership decision reached; no completed receipt exists yet');
  assert.deepEqual(f.snap(), before, 'the pre-check does not repair');
  const config = JSON.parse(f.read()[0]);
  config.mcpServers.fixture.env.BRAIN_URL = 'https://other.example.invalid';
  writeFileSync(f.code, JSON.stringify(config));
  const foreign = f.snap();
  await assert.rejects(windowsPublicUpdateCheckpoint(f.manifestPath, options), /WINDOWS_PUBLIC_UPDATE_CHECK/u);
  assert.deepEqual(f.snap(), foreign);
});

test('Windows completed-update checkpoint rechecks Desktop before accepting a repeat', async t => {
  const f = fixture(t, { platform: 'win32' });
  const agentOptions = { ...f.options.updateAgentOptions, serverPath: join(f.current, 'components', 'brain-mcp.mjs') };
  const desired = mcpRegistrationDescriptor(f.manifest(), f.manifestPath, {
    ...agentOptions, baseUrl: 'https://brain.example.invalid' });
  const entry = { type: 'stdio', command: desired.command, args: desired.args, env: desired.env };
  const save = path => writeFileSync(path, JSON.stringify({ mcpServers: { fixture: entry } }));
  const manifest = f.manifest(); manifest.brain.version = VERSION;
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  save(f.code); save(f.desktop);
  const options = { receiptRoot: f.root, agentOptions, dailyOptions: {
    planDailyRefresh: () => ({ identity: { id: 'v1-fixture' }, enabled: false, ready: true, sources: [] }),
    schedulerAdapter: { read: () => ({ exists: false }) }, schedulerOptions: { home: f.root } } };
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, { ...options, complete: true }), true);
  const current = f.snap();
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, options), true);
  assert.deepEqual(f.snap(), current);
  const stale = { ...entry, args: [f.oldServer] };
  writeFileSync(f.desktop, JSON.stringify({ mcpServers: { fixture: stale } }));
  const before = f.snap();
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, options), false, 'owned stale Desktop selects the update repair path');
  await assert.rejects(windowsPublicUpdateCheckpoint(f.manifestPath, { ...options, complete: true }), /WINDOWS_PUBLIC_UPDATE_CHECK/u,
    'the final completion contract still refuses a stale link');
  assert.deepEqual(f.snap(), before, 'read-only repeat never repairs or overwrites the stale link');
  writeFileSync(f.desktop, JSON.stringify({ mcpServers: { fixture: { ...stale, env: { ...stale.env, BRAIN_URL: 'https://other.example.invalid' } } } }));
  const foreign = f.snap();
  await assert.rejects(windowsPublicUpdateCheckpoint(f.manifestPath, options), /other app's Claude connection/u);
  assert.deepEqual(f.snap(), foreign, 'foreign Desktop still stops before any repair');
});

test('an absent Desktop entry is not created during update', async t => {
  const f = fixture(t);
  writeFileSync(f.desktop, '{"mcpServers":{"other-fixture":{"command":"foreign"}}}\n');
  const before = readFileSync(f.desktop);
  const result = await f.refresh();
  assert.ok(f.calls.length > 0, 'the real Code reconciliation decision reached');
  assert.deepEqual(result.failures, []);
  assert.deepEqual(readFileSync(f.desktop), before);
});

test('a failed current-runtime handshake preserves both old links and stays unfinished', async t => {
  const f = fixture(t);
  let reached = 0;
  f.options.updateAgentOptions.verifyMcpRuntime = () => { reached++; return false; };
  const before = f.snap();
  const result = await f.refresh();
  assert.ok(reached >= 2, 'Code and Desktop both reached the failing handshake');
  assert.ok(result.failures.includes('MCP runtime') && result.failures.includes('Claude Desktop'));
  assert.deepEqual(f.snap(), before);
});

test('Setup Desktop is reconciled through the real updater refresh, independently of Code', async t => {
  const f = fixture(t);
  writeFileSync(f.code, JSON.stringify({ mcpServers: { fixture: f.desired } }, (key, value) => key === 'name' ? undefined : value));
  const before = f.read();
  const result = await f.refresh();
  assert.ok(f.calls.length >= 2, 'both current-runtime verification boundaries reached');
  assert.deepEqual(result.failures, []);
  assert.ok(result.wired.includes('Claude Desktop'));
  assert.notDeepEqual(f.read()[1], before[1]);
  assert.ok(mcpRegistrationIsExact(JSON.parse(f.read()[1]).mcpServers.fixture, f.desired));
});

for (const mode of ['other_url', 'other_name', 'other_manifest', 'missing_marker', 'bad_marker',
  'extra_env', 'custom_command', 'custom_profile', 'disabled', 'hardlinked_marker', 'linked_package_directory', 'future_package', 'same_package', 'older_package', 'unknown_run', 'other_run_marker']) {
  for (const setupCase of SETUP_CASES) test(`unproven Setup ${setupCase.run} ownership preserves both configs: ${mode}`, async t => {
    const f = fixture(t, { setupCase: mode === 'unknown_run' ? { ...setupCase, run: '9999' } : setupCase, change({ entry, marker, oldRoot, f }) {
      if (mode === 'other_url') entry.env.BRAIN_URL = 'https://other.example.invalid';
      if (mode === 'other_name') entry.env.BRAIN_NAME = 'other-fixture';
      if (mode === 'other_manifest') entry.env.BRAIN_MANIFEST = join(f.root, 'other.manifest.json');
      if (mode === 'missing_marker') renameSync(marker, marker + '.retained');
      if (mode === 'bad_marker') writeFileSync(marker, `Financial Brain Setup ${setupCase.markerVersion}\n`);
      if (mode === 'extra_env') entry.env.OTHER_SETTING = 'synthetic';
      if (mode === 'custom_command') entry.command = 'other-executable';
      if (mode === 'custom_profile') entry.env.BRAIN_AGENT_PROFILE = 'reader';
      if (mode === 'disabled') entry.enabled = false;
      if (mode === 'hardlinked_marker') linkSync(marker, marker + '.linked');
      if (mode === 'linked_package_directory') {
        const components = join(oldRoot, 'components');
        const actual = components + '.retained';
        renameSync(components, actual);
        symlinkSync(actual, components, process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (mode === 'other_run_marker') writeFileSync(marker, `Financial Brain Setup ${setupCase.run === '0436' ? '0.4.45' : '0.4.36'}`);
      if (mode === 'same_package') writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ name: 'brain-installer', version: VERSION }));
      if (mode === 'older_package') writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ name: 'brain-installer', version: '0.4.35' }));
      if (mode === 'future_package') writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ name: 'brain-installer', version: '99.0.0' }));
    } });
    const before = f.snap();
    assert.equal(mcpRegistrationIsInstallerOwned(JSON.parse(f.read()[0]).mcpServers.fixture, f.desired), false,
      'ownership predicate itself was reached');
    const result = await f.refresh();
    assert.deepEqual(f.snap(), before);
    if (!['disabled', 'custom_profile'].includes(mode)) {
      assert.ok(f.calls.length > 0, 'refresh reached the current runtime before refusing ownership');
      assert.ok(result.failures.includes('Claude Code'));
      assert.ok(result.failures.includes('Claude Desktop'), 'Desktop collision is visible, never silently successful');
    }
  });
}

test('a stale Desktop binding cannot pass the final finished check with current Code', async t => {
  const f = fixture(t);
  writeFileSync(f.code, JSON.stringify({ mcpServers: { fixture: { type: 'stdio', command: f.desired.command,
    args: f.desired.args, env: f.desired.env } } }));
  const before = f.snap();
  const result = await readFinishedBrain(f.manifestPath, f.options);
  assert.ok(f.calls.length > 0, 'the exact Code binding reached the runtime decision');
  assert.equal(result.finished, false);
  assert.ok(result.missing.some(row => row.code === 'claude_unreachable'));
  assert.deepEqual(f.snap(), before, 'the finished reader never repairs');
});

for (const mismatch of [false, true]) test(`finished update keeps answer ${mismatch ? 'mismatch' : 'missing evidence'} visible`, async t => {
  const f = fixture(t);
  for (const path of [f.code, f.desktop]) writeFileSync(path, JSON.stringify({ mcpServers: {
    fixture: { type: 'stdio', command: f.desired.command, args: f.desired.args, env: f.desired.env } } }));
  f.options.selfcheckReaders = { bank: async () => [], sources: async () => [],
    secrets: async () => ['ADMIN_KEY'], claude: async () => ({ present: false }) };
  f.options.selfcheckCheckpointOptions = { directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {} };
  let answerReads = 0;
  f.options.answerSelfcheckOptions = { resolveKey: () => KEY, request: async () => {
    answerReads++;
    return Response.json({ money: Array.from({ length: 10 }, (_, i) => ({ question: i + 1,
      pass: false, difference: mismatch ? 'large' : 'unknown', confidence: mismatch ? 'High' : 'unknown',
      coverage: mismatch ? 'verified' : 'incomplete' })), document: false });
  } };
  const completions = [];
  f.options.reportUpdateCompletion = result => completions.push(result);
  await f.run();
  assert.ok(answerReads > 0, 'missing-evidence decision actually reached');
  assert.match(f.closing.join('\n'), /Brain finished: yes\./u);
  assert.equal(completions.at(-1)?.status, 'attention');
  assert.match(completions.at(-1)?.message, /^Done\. Your Brain is now on version/u);
  assert.equal(completions.at(-1)?.updateComplete, true);
  assert.match(completions.at(-1)?.message, mismatch ? /Please ask your installer to review a money check/u : /Your update is in\. The remaining checks will run again after the next daily refresh/u);
  assert.doesNotMatch(completions.at(-1)?.message, /passed its checks/u);
  assert.doesNotMatch(f.closing.join('\n'), /money check|Some answer checks|help note/iu);
});
