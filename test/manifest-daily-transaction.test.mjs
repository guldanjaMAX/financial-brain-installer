import { retryTask } from "./fixtures/windows-retry-task.mjs";
import { runBankProviderCommand } from '../operations/bank-provider-command.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cmdConnectImap, cmdDisconnectImap, cmdFolder, saveManifest, writeManifestAtomically } from '../brain.mjs';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule, reconcileDailyRefreshSchedule, statusDailyRefreshSchedule } from '../operations/daily-refresh-scheduler.mjs';
import { recoverManifestDailyTransaction, manifestDailyTransactionPath, rebindDailyAfterSourceToggle } from '../operations/manifest-daily-transaction.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';

const at = () => new Date('2026-12-05T16:00:00.000Z');
function fixtureMacNode() {
  if (process.platform !== 'win32') return { nodePath: process.execPath };
  const nodePath = '/fixture/bin/node';
  const actualPath = path => path === nodePath ? process.execPath : path;
  return { nodePath, nodePathExists: path => existsSync(actualPath(path)), nodePathStat: path => statSync(actualPath(path)),
    nodePathAccess: (path, mode) => accessSync(actualPath(path), mode), nodeRealpath: path => path };
}
async function fixture(t, platform = 'darwin', extra = {}) {
  const home = realpathSync(mkdtempSync(join(process.env.HOME, 'settings-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'brain.manifest.json');
  const manifest = { client: { slug: 'fixture', display_name: 'Fixture', timezone: 'UTC' },
    corpora: { gmail: { enabled: true } }, operations: { daily_refresh: { enabled: true, timezone: 'UTC' } }, ...extra };
  writeFileSync(path, JSON.stringify(manifest));
  const calls = { plans: 0, native: [], sources: 0, receipts: [], registrations: [] };
  const principal = platform === 'win32' ? 'sid:S-1-5-21-101-202-303-1001' : 'uid:501';
  const buildPlan = m => planDailyRefresh({ m, manifestPath: path, platform, principal, localTimezone: 'UTC',
    planLoadFn: async () => {
      calls.plans++;
      const entries = [{ key: 'gmail', status: 'ready' }];
      if (m.corpora.imap?.enabled) entries.push({ key: 'imap', status: 'ready' });
      if (m.corpora.upload?.enabled) entries.push({ key: 'upload', status: 'ready', legs: m.corpora.upload.folders });
      if (m.corpora.local_folder?.enabled) entries.push({ key: 'local_folder', status: 'ready' });
      if (m.corpora.bank_feed?.provider === 'plaid' && m.corpora.bank_feed.enabled) {
        entries.push({ key: 'bank_feed', status: 'ready', daily_class: 'server-managed', daily_owner: 'worker-cron' });
      }
      return entries;
    } });
  const first = await buildPlan(manifest);
  const plist = join(home, 'Library', 'LaunchAgents', `com.financialbrain.daily.${first.identity.id}.plist`);
  let loaded = null, disabled = false;
  const reloadNative = () => {
    const strings = [...readFileSync(plist, 'utf8').match(/<key>ProgramArguments<\/key><array>([\s\S]*?)<\/array>/u)[1].matchAll(/<string>(.*?)<\/string>/gu)].map(m => m[1]);
    loaded = `program = ${strings[0]}\narguments = {\n${strings.join('\n')}\n}\n`;
  };
  const macAdapter = createNativeDailyRefreshAdapter({ platform: 'darwin', home, uid: 501, spawn: (_cmd, args) => {
    calls.native.push(args[0]);
    if (args[0] === 'print') return loaded ? { status: 0, stdout: loaded } : { status: 113, stdout: '' };
    if (args[0] === 'print-disabled') return { status: 0, stdout: disabled ? `"com.financialbrain.daily.${first.identity.id}" => true` : '' };
    if (args[0] === 'bootout') loaded = null;
    if (args[0] === 'disable') disabled = true;
    if (args[0] === 'enable') disabled = false;
    if (args[0] === 'bootstrap') {
      const strings = [...readFileSync(plist, 'utf8').match(/<key>ProgramArguments<\/key><array>([\s\S]*?)<\/array>/u)[1].matchAll(/<string>(.*?)<\/string>/gu)].map(m => m[1]);
      loaded = `program = ${strings[0]}\narguments = {\n${strings.join('\n')}\n}\n`;
    }
    return { status: 0, stdout: '' };
  } });
  const retries = retryTask();
  let native = null;
  const windowsAdapter = createNativeDailyRefreshAdapter({ platform: 'win32', home, environment: { SystemRoot: 'C:\\Windows' }, spawn: (_cmd, args) => {
    const other = retries.run(args); if (other) return other;
    calls.native.push(args[0]);
    if (args.includes('/FO')) return { status: 0, stdout: '"\\Other\\Control","N/A","Ready"\r\n' };
    if (args[0] === '/Query') return native ? { status: 0, stdout: Buffer.from(`\ufeff${native}`, 'utf16le') }
      : { status: 1, stderr: 'ERROR: The system cannot find the file specified.' };
    if (args[0] === '/Create') {
      native = readFileSync(args[args.indexOf('/XML') + 1], 'utf16le').replace(/^\ufeff/u, '');
      calls.registrations.push(/<Settings>[\s\S]*?<Enabled>true<\/Enabled>/u.test(native));
    }
    if (args[0] === '/Change') native = native.replace(/<Settings>([\s\S]*?)<\/Settings>/u,
      (_all, settings) => `<Settings>${settings.replace(/<Enabled>.*?<\/Enabled>/u, `<Enabled>${args.includes('/ENABLE')}</Enabled>`)}</Settings>`);
    if (args[0] === '/FO') return { status: 0, stdout: '' };
    if (args.includes('-Command')) return { status: 0, stdout: JSON.stringify({ known: true, running: false, exit_code: 0 }) };
    return { status: 0, stdout: '' };
  } });
  const adapter = platform === 'win32' ? windowsAdapter : macAdapter;
  // The update-recovery check reads the Brain lock folder. Keep it in the fixture:
  // a Mac that plays Windows has no ProgramData, and no test may touch the real one.
  const schedulerOptions = { platform, home, adapter, now: at, machineLockRoot: join(home, 'locks'),
    ...(platform === 'win32' ? { nodePath: 'C:\\Runtime\\node.exe', brainPath: 'C:\\Runtime\\brain.mjs', runnerPath: 'C:\\Runtime\\daily-refresh-run.mjs',
      nodePathExists: () => true, nodePathStat: () => ({ isFile: () => true }), nodeRealpath: p => p, nodePathAccess() {}, runnerPathUsable: () => true } : fixtureMacNode()) };

  installDailyRefreshSchedule(first, schedulerOptions);
  const options = { now: at, dailyRefreshOptions: { platform, principal, home, buildPlan, schedulerOptions } };
  const currentPlan = () => buildPlan(JSON.parse(readFileSync(path, 'utf8')));
  const runRegistered = async (overrides = {}) => {
    const plan = await currentPlan();
    const status = statusDailyRefreshSchedule(plan, schedulerOptions);
    const expectedDefinitionHash = platform === 'win32' ? status.state.definition.definition_hash : status.state.definition.native_contract.arguments[5];
    if (platform === 'win32') assert.ok(status.state.definition.native_contract.arguments.includes(expectedDefinitionHash));
    return runDailyRefreshCli(path, { platform, home, principal, localTimezone: 'UTC',
      buildPlan, schedulerAdapter: adapter, definitionOptions: schedulerOptions, expectedDefinitionHash,
      acquireLock: () => ({ release() {}, assertOwned() {} }), now: at, silent: true,
      brainModule: {}, imessageRepair: {}, appendObservation() {}, readUpdateTransaction: () => null,
      ...(platform === 'win32' ? { username: 'fixture-user', environment: { SystemRoot: 'C:/Windows' },
        runAcl(_command, args) {
          calls.progressAcls = (calls.progressAcls || 0) + 1;
          assert.ok(args[0].startsWith(join(home, '.brain', 'logs')), 'real progress ACL stays in its fixture log directory');
          assert.equal(args[2], '/grant:r');
          return { status: 0 };
        } } : {}),
      turnStore: { read: () => null, write() {} }, catchupAttemptStore: { read: () => null, write() {} },
      readFreshness: async () => ({ gmail: calls.sources ? { last_successful_run_at: at().toISOString() } : {} }),
      runSource: async () => { calls.sources++; return { entries: [{ key: 'gmail', status: 'loaded' }] }; },
      writeReceipt: async receipt => { calls.receipts.push(receipt); }, ...overrides,
    });
  };
  return { home, path, manifest, calls, options, schedulerOptions, currentPlan, runRegistered, adapter, first, buildPlan, reloadNative };
}

for (const platform of ['darwin', 'win32']) test(`${platform}: IMAP connect and disconnect replace only the approved native daily`, async t => {
  const f = await fixture(t, platform);
  if (platform === 'darwin' && process.platform === 'win32') {
    f.schedulerOptions.runnerPathUsable = path => path.endsWith('daily-refresh-run.mjs');
  }
  const options = { ...f.options, platform, withBrainLifecycleLock: (_, run) => run({ assertOwned() {} }),
    imap: { DEFAULT_IMAP_PORT: 993, providerNotes: () => [], normalizeAppPassword: value => value,
      probeMailbox: () => ({ ok: true, uidvalidity: 1, messages: 0, inbox: 'Inbox', folders: [], notes: [], unlisted: [], unclassified: [] }),
      imapCredentialStorageDescription: () => 'fixture', saveImapCredentials() {}, removeImapCredentials: () => true },
    readSecret: () => 'fixture', resolveAdminKey: () => null };
  const operation = platform === 'darwin' ? 'bootstrap' : '/Create';
  for (const connect of [true, false]) {
    if (connect) f.manifest.corpora.imap = { enabled: true };
    else delete f.manifest.corpora.imap;
    writeFileSync(f.path, JSON.stringify(f.manifest));
    const writes = f.calls.native.filter(x => x === operation).length;
    if (connect) await cmdConnectImap(f.path, { host: 'imap.example.invalid', user: 'owner@example.invalid' }, options);
    else await cmdDisconnectImap(f.path, {}, options);
    const status = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
    assert.equal(f.calls.native.filter(x => x === operation).length, writes + 1);
    assert.ok(status.enabled && status.verified && status.definition_matches_plan && status.plan_matches_registered_definition);
  }
  await f.runRegistered();
  assert.equal(f.calls.sources, 1);
});

for (const [form, registered] of [
  ['the earlier implicit Windows script engine', { windowsImplicitEngine: true }],
  ['the visible PowerShell host of an older release', { windowsLegacyPowerShell: true }],
  ['the host file of another release', { windowsHostPath: 'C:\\Other\\operations\\daily-refresh-host.js' }],
]) test(`win32: a source change keeps a daily that uses ${form}`, async t => {
  const f = await fixture(t, 'win32');
  installDailyRefreshSchedule(f.first, { ...f.schedulerOptions, ...registered });
  const before = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
  assert.equal(before.verified, false, 'the form differs from the one this release registers');
  assert.equal(before.plan_matches_registered_definition, true);
  f.manifest.corpora.imap = { enabled: true };
  writeFileSync(f.path, JSON.stringify(f.manifest));
  await cmdConnectImap(f.path, { host: 'imap.example.invalid', user: 'owner@example.invalid' }, { ...f.options, platform: 'win32',
    withBrainLifecycleLock: (_, run) => run({ assertOwned() {} }),
    imap: { DEFAULT_IMAP_PORT: 993, providerNotes: () => [], normalizeAppPassword: value => value,
      probeMailbox: () => ({ ok: true, uidvalidity: 1, messages: 0, inbox: 'Inbox', folders: [], notes: [], unlisted: [], unclassified: [] }),
      imapCredentialStorageDescription: () => 'fixture', saveImapCredentials() {}, removeImapCredentials: () => true },
    readSecret: () => 'fixture', resolveAdminKey: () => null });
  const status = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
  assert.ok(status.enabled && status.verified && status.definition_matches_plan);
  await f.runRegistered();
  assert.equal(f.calls.sources, 2, 'Gmail and the new mailbox both load');
});

test('win32: the PowerShell task of an earlier version still counts as approved when a source is connected', async t => {
  const f = await fixture(t, 'win32');
  const earlier = buildDailyRefreshDefinition(f.first, { ...f.schedulerOptions, includeOwnerLogon: true, windowsLegacyPowerShell: true });
  f.adapter.install(earlier, { replaceOwned: true, expected: f.adapter.read(f.first.identity) });
  assert.match(f.adapter.read(f.first.identity).definition.native_contract.command, /powershell\.exe$/iu);
  const intended = { ...f.manifest, corpora: { ...f.manifest.corpora, imap: { enabled: true } } };
  writeFileSync(f.path, JSON.stringify(intended));
  await rebindDailyAfterSourceToggle(f.path, intended, 'imap', true, { ...f.options, log() {},
    withBrainLifecycleLock: (_, run) => run({ assertOwned() {} }) });
  const status = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
  assert.ok(status.enabled && status.verified && status.definition_matches_plan && status.plan_matches_registered_definition);
});

test('folder commands rebind their exact edit and keep unrelated daily imports', async t => {
  const f = await fixture(t, 'win32', { corpora: { gmail: { enabled: true },
    local_folder: { enabled: true, path: join(process.env.HOME, 'watched') } } });
  const folder = join(f.home, 'feed');
  mkdirSync(folder);
  const options = { ...f.options, platform: process.platform === 'win32' ? 'win32' : 'linux', resolveAdminKey: () => null,
    withBrainLifecycleLock: (_, run) => run({ assertOwned() {} }),
    acquireSourceIngestLock: () => ({ assertOwned() {}, release() {} }), probeSourceIngestLock: () => ({ busy: false }) };
  for (const args of [['add', '--path', folder, '--source', 'fixture_feed'], ['remove', '--source', 'fixture_feed'], ['off']]) {
    const writes = f.calls.registrations.length;
    await cmdFolder(f.path, args, options);
    const status = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
    assert.equal(f.calls.registrations.length, writes + 1);
    assert.ok(status.enabled && status.verified && status.definition_matches_plan && status.plan_matches_registered_definition);
  }
  await f.runRegistered();
  assert.equal(f.calls.sources, 1);
});

test('a supported label writer keeps the registered native invocation runnable', async t => {
  const f = await fixture(t);
  const after = structuredClone(f.manifest);
  after.client.display_name = 'Updated fixture';
  await writeManifestAtomically(f.path, after, f.options);
  assert.ok(f.calls.plans > 0, 'the Gmail planning decision was reached');
  assert.ok(f.calls.native.includes('bootstrap'), 'the native registration decision was reached');
  const result = await f.runRegistered();
  assert.equal(result.status, 'complete');
  assert.equal(f.calls.sources, 1, 'the real runner executed the nonempty Gmail plan');
  assert.equal(f.calls.receipts.filter(r => r.source === 'gmail').length, 1, 'the source run wrote its receipt');
  assert.equal(f.calls.receipts.at(-1).status, 'complete');
});

test('win32: Setup bank save and rollback rebind the approved daily task', async t => {
  const f = await fixture(t, 'win32', { brain: { domain: 'brain.example.invalid' },
    corpora: { gmail: { enabled: true }, bank_feed: { enabled: false, provider: 'plaid' } } });
  const originalBytes = readFileSync(f.path);
  const intended = structuredClone(f.manifest);
  Object.assign(intended.corpora.bank_feed, { enabled: true, environment: 'sandbox',
    registered_redirect_uris: ['https://brain.example.invalid/app/connect/bank'] });
  const wrongRedirect = structuredClone(intended);
  wrongRedirect.corpora.bank_feed.registered_redirect_uris = ['https://other.example.invalid/app/connect/bank'];
  const otherSource = { ...intended, corpora: { ...intended.corpora, gmail: { enabled: true, query: 'in:anywhere' } } };

  const registrations = f.calls.registrations.length;
  const approvalRequired = { code: 'MANIFEST_DAILY_APPROVAL_REQUIRED' };
  await assert.rejects(() => writeManifestAtomically(f.path, intended, f.options), approvalRequired);
  for (const refused of [wrongRedirect, otherSource]) {
    await assert.rejects(() => writeManifestAtomically(f.path, refused, { ...f.options, setupBank: 'save' }), approvalRequired);
  }
  assert.deepEqual(readFileSync(f.path), originalBytes);
  assert.equal(f.calls.registrations.length, registrations);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);

  const saved = await writeManifestAtomically(f.path, intended, {
    ...f.options, expectedOriginalBytes: originalBytes, setupBank: 'save',
  });
  assert.equal(saved.daily.verified, true);
  assert.equal(saved.daily.enabled, true);
  assert.deepEqual(JSON.parse(readFileSync(f.path, 'utf8')), intended);
  assert.equal((await f.currentPlan()).sources.find(row => row.key === 'bank_feed').owner, 'worker-cron');
  assert.equal(f.calls.registrations.length, registrations + 1);

  await assert.rejects(() => writeManifestAtomically(f.path, f.manifest, {
    ...f.options, expectedOriginalBytes: readFileSync(f.path), setupBank: 'rollback',
    onBoundary(stage) { if (stage === 'manifest-saved') throw new Error('synthetic process loss'); },
  }), /synthetic process loss/u);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), true);
  const recovered = await recoverManifestDailyTransaction(f.path, f.options);
  assert.equal(recovered.daily.verified, true);
  assert.equal(recovered.daily.enabled, true);
  assert.deepEqual(JSON.parse(readFileSync(f.path, 'utf8')), f.manifest);
  assert.equal(f.calls.registrations.length, registrations + 2);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
  assert.equal((await f.runRegistered()).status, 'complete');
});

for (const platform of ['darwin', 'win32']) {
  for (const boundary of ['intent-saved', 'manifest-saved', 'task-rebound', 'verified', 'intent-cleared']) {
    test(`${platform}: crash at ${boundary}, recover twice, then run the registered task`, async t => {
      const f = await fixture(t, platform);
      const intended = { ...f.manifest, safety: { daily_llm_spend_cap_usd: 3 } };
      let reached = 0;
      await assert.rejects(async () => writeManifestAtomically(f.path, intended, { ...f.options,
        onBoundary: stage => { if (stage === boundary) { reached++; throw new Error('synthetic process loss'); } },
      }), /synthetic process loss/u);
      assert.equal(reached, 1, 'the exact persistence decision was reached');
      const restart = await recoverManifestDailyTransaction(f.path, f.options);
      assert.equal(restart.recovered, boundary !== 'intent-cleared');
      const registrations = f.calls.native.filter(c => ['bootstrap', '/Create'].includes(c)).length;
      assert.equal((await recoverManifestDailyTransaction(f.path, f.options)).recovered, false);
      assert.equal(f.calls.native.filter(c => ['bootstrap', '/Create'].includes(c)).length, registrations, 'a second restart did not register a duplicate');
      const status = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
      assert.equal(status.verified, true);
      assert.equal(status.enabled, true);
      assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
      const result = await f.runRegistered();
      assert.equal(result.status, 'complete');
      if (platform === 'win32') assert.ok(f.calls.progressAcls > 0, 'the new progress store reached its real ACL decision');
      assert.equal(f.calls.sources, 1);
      assert.equal(f.calls.receipts.filter(r => r.source === 'gmail' && r.status === 'complete').length, 1);
    });
  }
  test(`${platform}: an owner-disabled task stays disabled`, async t => {
    const f = await fixture(t, platform);
    f.adapter.setEnabled(f.first.identity, false);
    const beforeCalls = f.calls.native.length;
    const beforeRegistrations = f.calls.registrations.length;
    await writeManifestAtomically(f.path, { ...f.manifest, safety: { daily_llm_spend_cap_usd: 4 } }, f.options);
    const status = statusDailyRefreshSchedule(await f.currentPlan(), { ...f.schedulerOptions, includeOwnerLogon: false });
    assert.ok(f.calls.native.length > beforeCalls, 'the native inspection was reached');
    assert.equal(status.enabled, false);
    assert.equal(status.verified, true);
    assert.equal(f.calls.native.slice(beforeCalls).includes('enable'), false, 'a paused task is never enabled during replacement');
    assert.ok(f.calls.registrations.slice(beforeRegistrations).every(enabled => !enabled), 'Windows registers the replacement disabled');
  });
  test(`${platform}: a foreign task is rejected before settings change`, async t => {
    const f = await fixture(t, platform);
    const bytes = readFileSync(f.path);
    let decisions = 0;
    const adapter = { ...f.adapter, read(identity) { decisions++; return { ...f.adapter.read(identity), owned: false }; } };
    await assert.rejects(async () => writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, {
      ...f.options, dailyRefreshOptions: { ...f.options.dailyRefreshOptions, schedulerAdapter: adapter },
    }), /foreign/u);
    assert.ok(decisions > 0);
    assert.deepEqual(readFileSync(f.path), bytes);
  });
  for (const edit of ['new-source', 'source-filter', 'bank-setting']) {
    test(`${platform}: ${edit} cannot expand existing approval`, async t => {
      const f = await fixture(t, platform);
      const intended = structuredClone(f.manifest);
      if (edit === 'new-source') intended.corpora.calendar = { enabled: true };
      if (edit === 'source-filter') intended.corpora.gmail.query = 'in:anywhere';
      if (edit === 'bank-setting') intended.corpora.bank_feed = { enabled: true, provider: 'simplefin' };
      const bytes = readFileSync(f.path);
      const plans = f.calls.plans;
      const writes = f.calls.native.filter(c => ['bootstrap', '/Create'].includes(c)).length;
      await assert.rejects(async () => writeManifestAtomically(f.path, intended, f.options), { code: 'MANIFEST_DAILY_APPROVAL_REQUIRED' });
      assert.ok(f.calls.plans >= plans + 2, 'both source-scope decisions were reached');
      assert.equal(f.calls.native.filter(c => ['bootstrap', '/Create'].includes(c)).length, writes);
      assert.deepEqual(readFileSync(f.path), bytes);
      assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
      assert.equal((await f.runRegistered()).status, 'complete', 'the previously approved Gmail task still runs');
    });
  }
}

test('a missing replacement Node stops before saving, and a missing registered Node is repaired', async t => {
  const f = await fixture(t);
  const before = readFileSync(f.path);
  const intended = { ...f.manifest, safety: { daily_llm_spend_cap_usd: 4 } };
  const schedulerOptions = { ...f.schedulerOptions, nodePath: join(f.home, 'missing-node') };
  await assert.rejects(async () => writeManifestAtomically(f.path, intended, { ...f.options,
    dailyRefreshOptions: { ...f.options.dailyRefreshOptions, schedulerOptions },
  }), /working Node/u);
  assert.deepEqual(readFileSync(f.path), before);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
  const missingDefinition = buildDailyRefreshDefinition(f.first, schedulerOptions);
  const state = f.adapter.read(f.first.identity);
  f.adapter.install(missingDefinition, { replaceOwned: true, expected: state });
  assert.equal(statusDailyRefreshSchedule(f.first, f.schedulerOptions).registered_node_present, false);
  await writeManifestAtomically(f.path, intended, f.options);
  assert.equal((await f.runRegistered()).status, 'complete');
  assert.equal(f.calls.sources, 1);
});

test('the scheduled runner completes a durable interrupted rebind using its exact prior invocation', async t => {
  const f = await fixture(t);
  const old = f.adapter.read(f.first.identity).definition.definition_hash;
  await assert.rejects(async () => writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    onBoundary(stage) { if (stage === 'manifest-saved') throw new Error('synthetic process loss'); },
  }), /synthetic process loss/u);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), true);
  const result = await f.runRegistered({ expectedDefinitionHash: old });
  assert.equal(result.status, 'complete');
  assert.equal(f.calls.sources, 1);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
});

test('an unrelated obsolete invocation remains rejected after recovery', async t => {
  const f = await fixture(t);
  await assert.rejects(async () => writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    onBoundary(stage) { if (stage === 'manifest-saved') throw new Error('synthetic process loss'); },
  }), /synthetic process loss/u);
  const reads = f.calls.native.length;
  await assert.rejects(f.runRegistered({ expectedDefinitionHash: `sha256:${'0'.repeat(64)}` }), { code: 'daily_schedule_definition_obsolete' });
  assert.ok(f.calls.native.length > reads, 'the registered-definition guard was reached');
  assert.equal(f.calls.sources, 0);
  assert.equal((await f.runRegistered()).status, 'complete');
});

for (const boundary of ['intent-saved', 'manifest-saved', 'task-rebound', 'verified', 'intent-cleared']) {
  test(`real process loss at ${boundary} leaves recoverable disk state`, async t => {
    const f = await fixture(t);
    const state = f.adapter.read(f.first.identity);
    const child = `
      import { accessSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { createNativeDailyRefreshAdapter } from ${JSON.stringify(new URL('../operations/daily-refresh-scheduler.mjs', import.meta.url).href)};
      import { commitManifestDailyTransaction } from ${JSON.stringify(new URL('../operations/manifest-daily-transaction.mjs', import.meta.url).href)};
      import { planDailyRefresh } from ${JSON.stringify(new URL('../operations/daily-refresh-plan.mjs', import.meta.url).href)};
      const [path, snapshot, boundary, home] = process.argv.slice(1);
      const fixtureMacNode = ${fixtureMacNode.toString()};
      const initial = JSON.parse(snapshot);
      let loaded = true, disabled = false;
      const plist = join(home, 'Library', 'LaunchAgents', initial.definition.native_contract.label + '.plist');
      const adapter = createNativeDailyRefreshAdapter({ platform: 'darwin', home, uid: 501, spawn: (_cmd, args) => {
        if (args[0] === 'print') {
          if (!loaded) return { status: 113, stdout: '' };
          const serialized = readFileSync(plist, 'utf8');
          const argv = [...serialized.match(/<key>ProgramArguments<\\/key><array>([\\s\\S]*?)<\\/array>/u)[1]
            .matchAll(/<string>(.*?)<\\/string>/gu)].map(m => m[1]);
          return { status: 0, stdout: 'program = ' + argv[0] + '\\narguments = {\\n' + argv.join('\\n') + '\\n}\\n' };
        }
        if (args[0] === 'print-disabled') return { status: 0, stdout: disabled ? initial.definition.native_contract.label + ' => true' : '' };
        if (args[0] === 'bootout') loaded = false;
        if (args[0] === 'bootstrap') loaded = true;
        if (args[0] === 'disable') disabled = true;
        if (args[0] === 'enable') disabled = false;
        return { status: 0, stdout: '' };
      } });
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      const buildPlan = m => planDailyRefresh({ m, manifestPath: path, platform: 'darwin', principal: 'uid:501', localTimezone: 'UTC',
        planLoadFn: async () => [{ key: 'gmail', status: 'ready' }] });
      await commitManifestDailyTransaction(path, { ...manifest, safety: { daily_llm_spend_cap_usd: 6 } }, {
        now: () => new Date('2026-12-05T16:00:00.000Z'),
        dailyRefreshOptions: { platform: 'darwin', principal: 'uid:501', home, buildPlan,
          schedulerOptions: { platform: 'darwin', home, adapter, ...fixtureMacNode() } },
        onBoundary(stage) {
          if (stage !== boundary) return;
          writeFileSync(join(home, 'crash-boundary'), stage);
          process.kill(process.pid, 'SIGKILL');
        },
      });
    `;
    const result = spawnSync(process.execPath, ['--require', fileURLToPath(new URL('./helpers/credential-helper-guard.cjs', import.meta.url)),
      '--input-type=module', '--eval', child, f.path, JSON.stringify(state), boundary, f.home], {
      env: { HOME: f.home, BRAIN_NO_WRANGLER_LOGIN: '1' }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(readFileSync(join(f.home, 'crash-boundary'), 'utf8'), boundary, result.stderr);
    if (process.platform === 'win32') assert.ok(Number.isInteger(result.status) && result.status !== 0, result.stderr);
    else assert.equal(result.signal, 'SIGKILL', result.stderr);
    const journal = manifestDailyTransactionPath(f.path);
    if (boundary !== 'intent-cleared') assert.equal(existsSync(journal), true);
    f.reloadNative();
    // The next operation must reclaim a dead process's lock, then use only disk evidence.
    await recoverManifestDailyTransaction(f.path, f.options);
    assert.equal((await recoverManifestDailyTransaction(f.path, f.options)).recovered, false);
    assert.equal((await f.runRegistered()).status, 'complete');
    assert.equal(f.calls.sources, 1);
    assert.equal(readdirSync(join(f.home, 'Library', 'LaunchAgents')).length, 1);
  });
}

test('an owner disable at the manifest boundary wins over recorded enabled intent', async t => {
  const f = await fixture(t);
  let disabled = 0;
  await assert.rejects(async () => writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    onBoundary(stage) { if (stage === 'manifest-saved') { disabled++; f.adapter.setEnabled(f.first.identity, false); } },
  }), { code: 'DAILY_REFRESH_CONCURRENT_EDIT' });
  assert.equal(disabled, 1);
  await recoverManifestDailyTransaction(f.path, f.options);
  const state = statusDailyRefreshSchedule(await f.currentPlan(), f.schedulerOptions);
  assert.equal(state.enabled, false);
  assert.equal(f.calls.sources, 0);
});

test('an outside manifest edit retains recovery intent and is never overwritten', async t => {
  const f = await fixture(t);
  let reached = 0;
  await assert.rejects(async () => writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    onBoundary(stage) { if (stage === 'manifest-saved') { reached++; throw new Error('synthetic process loss'); } },
  }), /synthetic process loss/u);
  assert.equal(reached, 1);
  const outside = Buffer.from(JSON.stringify({ ...f.manifest, safety: { daily_llm_spend_cap_usd: 8 } }));
  writeFileSync(f.path, outside);
  const reads = f.calls.native.length;
  await assert.rejects(recoverManifestDailyTransaction(f.path, f.options), /outside this transaction/u);
  assert.ok(f.calls.native.length > reads, 'the owned-task recovery decision was reached');
  assert.deepEqual(readFileSync(f.path), outside);
  assert.equal(existsSync(manifestDailyTransactionPath(f.path)), true);
  assert.equal(f.calls.sources, 0);
});

test('daily registration cannot race an unregistered settings writer', async t => {
  const f = await fixture(t);
  const old = f.adapter.read(f.first.identity);
  f.adapter.remove(f.first.identity, { expected: old });
  let decisions = 0, rejected = false;
  await writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    beforeRename() {
      decisions++;
      try { installDailyRefreshSchedule(f.first, f.schedulerOptions); } catch { rejected = true; }
    },
  });
  assert.equal(decisions, 1, 'the racing registration decision was reached');
  assert.equal(rejected, true, 'registration must serialize with the settings rename');
  assert.equal(f.adapter.read(f.first.identity), null, 'an unapproved task was not created');
});

test('bank-provider approval checks daily scope before establishing its remote transition', async t => {
  const f = await fixture(t, 'darwin', { manifest_version: 1, brain: { version: '0.4.40' },
    infrastructure: { cloudflare: { account_id: 'REQUIRED_client_account_id', storage: 'd1',
      d1_database_id: '11111111-2222-4333-8444-555555555555' } } });
  let inspections = 0, transitions = 0, lifecycle = 0;
  const options = { now: at, dailyRefreshOptions: f.options.dailyRefreshOptions,
    readRecoveryFence: () => null,
    inspectBankState: async () => { inspections++; return { bank_connections: 0, simplefin_connections: 0,
      non_simplefin_connections: 0, bank_ledger_rows: 0, simplefin_ledger_rows: 0, non_simplefin_ledger_rows: 0,
      deployed_provider: 'plaid', transition_target: null, transition_ref: null }; },
    withLifecycle: async action => { lifecycle++; return action({ assertOwned() {} }); },
    establishTransition: async (_m, intent) => { transitions++; return { transition_target: 'simplefin', transition_ref: intent.transition_ref }; },
  };
  const preview = await runBankProviderCommand({ manifestPath: f.path, flags: { set: 'simplefin', enable: true } }, options);
  const before = readFileSync(f.path);
  await assert.rejects(runBankProviderCommand({ manifestPath: f.path,
    flags: { set: 'simplefin', enable: true, apply: true, approve: preview.plan_id } }, options), /approved daily source/u);
  assert.equal(inspections, 2, 'both real preview/apply bank-state decisions were reached');
  assert.equal(lifecycle, 1);
  assert.equal(transitions, 0, 'an unapproved daily-scope change must stop before the transition fence');
  assert.deepEqual(readFileSync(f.path), before);
});

test('an abandoned ownerless lock cannot strand the existing daily task', async t => {
  const f = await fixture(t);
  const lock = `${manifestDailyTransactionPath(f.path)}.lock`;
  mkdirSync(lock);
  const before = f.calls.native.length;
  await writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, f.options);
  assert.ok(f.calls.native.length > before, 'the owned daily rebind was reached');
  assert.equal((await f.runRegistered()).status, 'complete');
  assert.equal(f.calls.sources, 1);
});

test('successive local settings saves never collide on a same-clock backup', async t => {
  const f = await fixture(t);
  f.adapter.remove(f.first.identity, { expected: f.adapter.read(f.first.identity) });
  const first = { ...f.manifest, safety: { daily_llm_spend_cap_usd: 2 } };
  const second = { ...f.manifest, safety: { daily_llm_spend_cap_usd: 3 } };
  await saveManifest(f.path, first, { now: at });
  await saveManifest(f.path, second, { now: at });
  assert.deepEqual(JSON.parse(readFileSync(f.path, 'utf8')), second);
  assert.equal(readdirSync(f.home).filter(name => name.includes('.before-settings-')).length, 2);
});

test('a native startup waits for the active settings writer before importing', async t => {
  const f = await fixture(t);
  let startup, waits = 0;
  await writeManifestAtomically(f.path, { ...f.manifest, safety: {} }, { ...f.options,
    onBoundary(stage) {
      if (stage === 'task-rebound') {
        startup = f.runRegistered({ sleep: async () => { waits++; } });
        startup.catch(() => {});
      }
    },
  });
  assert.ok(startup, 'native startup was invoked while the rebind intent was still held');
  assert.equal((await startup).status, 'complete');
  assert.ok(waits > 0, 'the live-writer contention decision was reached');
  assert.equal(f.calls.sources, 1);
});

for (const kind of ['folder', 'google']) for (const mode of ['save', 'recover', 'paused']) {
  test(`win32: C4 Setup ${kind} scope transaction ${mode} preserves exact native ownership`, async t => {
    const f = await fixture(t, 'win32', { corpora: { gmail: { enabled: true }, local_folder: { enabled: false }, calendar: { enabled: false } } });
    if (mode === 'paused') f.adapter.setEnabled(f.first.identity, false);
    const folder = join(f.home, 'documents');
    const intended = structuredClone(f.manifest);
    if (kind === 'folder') intended.corpora.local_folder = { enabled: true, path: folder, source: 'documents' };
    else intended.corpora.calendar.enabled = true;
    let plans = 0;
    const buildPlan = m => planDailyRefresh({ m, manifestPath: f.path, platform: 'win32', principal: 'sid:S-1-5-21-101-202-303-1001', localTimezone: 'UTC',
      planLoadFn: async () => { plans++; return ['gmail', 'local_folder', 'calendar'].map(key => ({ key, status: m.corpora[key]?.enabled ? 'ready' : 'disabled' })); } });
    const options = { ...f.options, ...(kind === 'folder' ? { setupFolder: folder } : { setupGoogleScopes: ['calendar'] }),
      dailyRefreshOptions: { ...f.options.dailyRefreshOptions, buildPlan } };
    const unrelated = structuredClone(intended); unrelated.corpora.gmail.query = 'in:anywhere';
    const bytes = readFileSync(f.path), registrations = f.calls.registrations.length;
    await assert.rejects(() => writeManifestAtomically(f.path, unrelated, options), { code: 'MANIFEST_DAILY_APPROVAL_REQUIRED' });
    assert.ok(plans > 0, 'actual source scope guard reached'); assert.deepEqual(readFileSync(f.path), bytes);
    assert.equal(f.calls.registrations.length, registrations);
    if (mode === 'recover') {
      let reached = 0;
      await assert.rejects(() => writeManifestAtomically(f.path, intended, { ...options, onBoundary(stage) {
        if (stage === 'manifest-saved') { reached++; throw Error('synthetic interruption'); }
      } }), /synthetic interruption/);
      assert.equal(reached, 1);
      const result = await recoverManifestDailyTransaction(f.path, { ...f.options, dailyRefreshOptions: options.dailyRefreshOptions });
      assert.equal(result.daily.verified, true);
    } else {
      const result = await writeManifestAtomically(f.path, intended, options);
      assert.equal(result.daily.verified, true); assert.equal(result.daily.enabled, mode !== 'paused');
    }
    const status = statusDailyRefreshSchedule(await buildPlan(JSON.parse(readFileSync(f.path))), { ...f.schedulerOptions, includeOwnerLogon: mode !== 'paused' });
    assert.equal(status.verified, true); assert.equal(status.enabled, mode !== 'paused');
    assert.equal(existsSync(manifestDailyTransactionPath(f.path)), false);
    assert.deepEqual(JSON.parse(readFileSync(f.path)), intended);
  });
}

for(const platform of ['darwin','win32'])test(`${platform}: Microsoft connect saves flags and registration with the existing daily task`,async t=>{
 const {cmdConnect}=await import('../brain.mjs');
 const tenant='11111111-1111-4111-8111-111111111111';
 const f=await fixture(t,platform,{brain:{domain:'fixture.workers.dev',worker_name:'fixture-brain'},
  infrastructure:{cloudflare:{account_id:'fixture-account',storage:'d1'}}});
 const app={id:'33333333-3333-4333-8333-333333333333',appId:'22222222-2222-4222-8222-222222222222',
  signInAudience:'AzureADMyOrg',web:{redirectUris:['https://fixture.workers.dev/api/oauth/microsoft/callback']}};
 let settings={bindings:[]},signIns=0,passwords=0;const names=new Set();
 const assertCurrent=async()=>{const status=statusDailyRefreshSchedule(await f.currentPlan(),f.schedulerOptions);
  assert.equal(status.installed,true);assert.equal(status.enabled,true);assert.equal(status.verified,true);};
 await assertCurrent();const prior=f.adapter.read(f.first.identity).definition.definition_hash;
 const result=await cmdConnect('microsoft',{argv:['node','brain.mjs','connect','microsoft','--cloud',f.path,'--tenant',tenant,'--observability-reviewed'],
  withManifestControl:async(_path,action)=>action(),cloudMicrosoftOptions:{dailyRefreshOptions:f.options.dailyRefreshOptions,
   now:()=>Date.parse('2026-12-04T12:00:00Z'),write(){},
   signIn:async()=>{signIns++;await assertCurrent();const m=JSON.parse(readFileSync(f.path));
    assert.equal(m.operations.cloud_microsoft_enabled,true);assert.equal(m.operations.cloud_microsoft_observability_reviewed,true);
    assert.equal(m.operations.cloud_microsoft_tenant_id,tenant);return 'fixture-bootstrap';},
   listSecrets:async()=>[...names],putSecret:async name=>names.add(name),readSettings:async()=>settings,writeSettings:async value=>{settings=value;},
   transport:async(url,options)=>{
    if(url.endsWith('/addPassword')){passwords++;await assertCurrent();assert.equal(JSON.parse(readFileSync(f.path)).operations.cloud_microsoft_app_id,app.id);
     return Response.json({secretText:'fixture-secret',keyId:'fixture-key',endDateTime:'2028-12-04T12:00:00Z'});}
    if(options.method==='POST'){app.requiredResourceAccess=JSON.parse(options.body).requiredResourceAccess;return Response.json(app);}
    return Response.json({...app,passwordCredentials:[{keyId:'fixture-key',endDateTime:'2028-12-04T12:00:00Z'}]});
   }}});
 assert.equal(result.configured,true);assert.equal(signIns,1);assert.equal(passwords,1,'registration save and password boundary reached');
 await assertCurrent();assert.notEqual(f.adapter.read(f.first.identity).definition.definition_hash,prior);
 assert.deepEqual(JSON.parse(readFileSync(f.path)).corpora,f.manifest.corpora,'approved daily source scope preserved');
 assert.equal(existsSync(manifestDailyTransactionPath(f.path)),false);
});
