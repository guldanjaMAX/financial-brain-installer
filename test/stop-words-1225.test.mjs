// Every stop an owner can meet during an update: the exact words, the code once, the technical lines in the saved file.
import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import cp, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { cliTestEnvironment } from './helpers/cli-test-environment.mjs';
import { readUpdateBacklog, reportAnticipatedCliFailure } from '../brain.mjs';
import { queueStopDetails, runOwnerCommand, runQuietOwnerUpdate, supportCodeLine } from '../operations/owner-commands.mjs';
import { updateRecoveryIdentity } from '../operations/pending-update-recovery.mjs';
import { acquireBrainLifecycleLock } from '../operations/brain-lifecycle-lock.mjs';
import { windowsUpdateStopMessage } from '../operations/windows-update-signin.mjs';
import { clearSupportJournal, previewSupportJournal, saveTechnicalStop } from '../support-journal.mjs';

const STARTED = 'Your Brain was busy or unreachable. This computer will retry the update. Leave it on and check again in about 40 minutes.';
const WAIT = 'This computer may retry the update. Leave it on. If the update is still unfinished in an hour, say "Help with my Brain".';
const SAVED = 'Your update did not finish. ' + WAIT;
const OFFLINE = 'This computer could not reach your Brain. ' + WAIT;
const UNCONFIRMED = 'Your update is not confirmed yet. Please do not start it again. Say "Help with my Brain".';
const CHAT = ' Say "Help with my Brain" in this chat.';
const BUSY = 'Your Brain is busy with another task, so this has to wait. Try again in about 15 minutes. ' +
  'If it is still busy after an hour, say "Help with my Brain" in Claude.';
const NO_ANSWER = 'Your Brain did not answer when we checked if it was ready to update. The update did not start and your saved records are safe. ' +
  'Wait a few minutes, then say "Update my Brain" again.';
const NO_KEY = 'This computer could not open the key or address of your Brain. The update did not start. Say "Help with my Brain" in Claude.';
const NOT_STARTED = 'The update did not start. Nothing you saved was deleted. Say "Help with my Brain" in Claude.';
async function quietStop(failure) {
  const lines = [];
  let reached = 0;
  const exit = await runOwnerCommand('owner-update', [], {
    discover: () => ({ path: '/made-up/brain.manifest.json' }), checkRuntime: () => true,
    runUpdate: async () => { reached++; throw failure; }, write: line => lines.push(line),
  });
  assert.equal(reached, 1);
  assert.equal(exit, 1);
  assert.equal(lines.filter(line => line.startsWith('SHOW THE OWNER:')).length, 1);
  return lines.at(-1);
}

const plain = text => text.replace(/\x1b\[[0-9;]*m/gu, '');
const TECHNICAL = /bookmark|VECTOR_DRAIN|brain (?:update|health|support)|For your installer|manifest|backlog|lifecycle|installer/iu;

function screen(error) {
  const lines = [], saved = [];
  assert.equal(reportAnticipatedCliFailure(error, { write: line => lines.push(plain(line)), support: {
    command: 'update', record: () => ({ event_id: 'evt_fixture' }), saveTechnical: stop => saved.push(stop),
  } }), true);
  return { lines, saved };
}
async function stopped(f) {
  let failure;
  try { await f.run(); } catch (error) { failure = error; }
  assert.ok(failure, 'the fault reached an update stop');
  return failure;
}
const quietly = t => {
  const printed = [];
  for (const name of ['log', 'warn', 'error']) t.mock.method(console, name, (...args) => printed.push(plain(args.join(' '))));
  return printed;
};

for (const platform of ['darwin', 'win32']) {
  test(platform + ': only a manual stop asks for a retry when there is no recovery start', async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { startsRecovery:false, platformName:platform, platform });
    let starts = 0, reached = 0;
    f.options.dailyRefreshOptions.recoverySchedulerOptions.adapter.start = () => { starts++; };
    f.options.upgradeOptions.cmdMigrate = async () => { reached++; throw new Error('made-up failure'); };
    quietly(t);
    const failure = await stopped(f);
    assert.equal(reached, 1);
    assert.ok(f.events.includes('deploy:paused'));
    assert.equal(starts, 0);
    const { lines } = screen(failure);
    assert.equal(lines[0], 'fail  Your update did not finish. ' + (platform === 'win32'
      ? 'Say "Help with my Brain" in this chat.'
      : 'New files may have to wait. Say "Update my Brain" again. If it stops again, say "Help with my Brain".'));
    assert.equal(lines[1], 'Code for support: UPGRADE_FAILED.');
  });

  test(platform + ': a dispatched recovery gives one action and no competing manual retry', async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform });
    let starts = 0, reached = 0;
    f.options.dailyRefreshOptions.recoverySchedulerOptions.adapter.start = () => { starts++; };
    f.options.upgradeOptions.cmdMigrate = async () => {
      reached++;
      throw Object.assign(new Error('made-up network stop'), { supportCode:'NETWORK_UNREACHABLE' });
    };
    const printed = quietly(t);
    const failure = await stopped(f);
    assert.equal(reached, 1);
    assert.ok(f.events.includes('deploy:paused'));
    assert.equal(starts, 1, 'the saved job was started');
    const { lines, saved } = screen(failure);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].code, 'NETWORK_UNREACHABLE');
    assert.deepEqual(lines, ['fail  ' + STARTED, 'Code for support: NETWORK_UNREACHABLE.']);
    const shown = [...printed,...lines].join('\n');
    assert.equal(shown.split(STARTED).length, 2);
    assert.doesNotMatch(shown, /Run the verified update again|Update my Brain|one more time|once more/u);
  });

  test(platform + ': a repeated update gets a working helper, and the words promise one only while it is there', async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform });
    const recovery = f.options.dailyRefreshOptions.recoverySchedulerOptions, { adapter } = recovery;
    let starts = 0, gone = false;
    adapter.start = () => { starts++; };
    const install = adapter.install;
    adapter.install = definition => { if (gone) throw new Error('made-up scheduler refusal'); install(definition); };
    f.options.upgradeOptions.cmdMigrate = async () => { throw new Error('made-up failure'); };
    quietly(t);
    const first = await stopped(f);
    assert.equal(first.updateRecovery, 'pending');
    const { entry } = f.transaction().recovery, rest = join(entry, '../stopped.txt');
    const id = updateRecoveryIdentity({ id: 'v1-0123456789abcdef', principal: 'sid:S-1-5-21-fixture' });

    writeFileSync(rest, 'made-up rest\n' + Date.now() + ' 10800000 6\n');
    let restWhileRunning;
    f.options.upgradeOptions.cmdMigrate = async () => {
      restWhileRunning = existsSync(rest);
      writeFileSync(rest, 'made-up rest\n' + Date.now() + ' 10800000 7\n');
      throw new Error('made-up failure');
    };
    const second = await stopped(f);
    assert.equal(restWhileRunning, false, 'the new try ends the rest, also if this window is closed now');
    assert.equal(existsSync(rest), false, 'a rest written during this try ends too');
    assert.equal(f.transaction().recovery.entry, entry, 'a helper that is there stays');
    assert.equal(screen(second).lines[0], 'fail  ' + SAVED);

    for (const lose of [() => { adapter.read(id).enabled = false; }, saved => writeFileSync(join(saved, '../done'), ''),
      saved => writeFileSync(saved, '// a helper from an earlier release\n')]) {
      const before = f.transaction().recovery.entry;
      lose(before);
      const failure = await stopped(f);
      const fresh = f.transaction().recovery.entry;
      assert.notEqual(fresh, before, 'a new helper is registered');
      assert.ok(adapter.read(id).enabled && adapter.read(id).definition.serialized.includes(basename(join(fresh, '..'))));
      assert.equal(screen(failure).lines[0], 'fail  ' + SAVED);
    }

    gone = true;
    Object.assign(adapter.read(id), { exists: false, owned: false, enabled: false });
    const alone = await stopped(f);
    assert.equal(alone.updateRecovery, undefined);
    assert.doesNotMatch(screen(alone).lines[0], /may retry|will retry|Leave it on/u);
    assert.match(screen(alone).lines[0], /Say "(?:Help with|Update) my Brain"/u);
  });

  test(platform + ': a helper that runs the update itself keeps its own job and note', async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform });
    f.options.upgradeOptions.cmdMigrate = async () => { throw new Error('made-up failure'); };
    quietly(t);
    await stopped(f);
    const { entry } = f.transaction().recovery;
    writeFileSync(entry, '// a helper from an earlier release\n');
    let installs = 0;
    f.options.dailyRefreshOptions.recoverySchedulerOptions.adapter.install = () => { installs++; };
    f.options.pendingUpdateRecovery = true;
    await stopped(f);
    assert.equal(installs, 0);
    assert.equal(f.transaction().recovery.entry, entry);
  });

  for (const [name, properties, code, mac, windows] of [
    ['the change is not confirmed', { supportCode: 'MIGRATION_STILL_APPLYING' }, 'MIGRATION_STILL_APPLYING', UNCONFIRMED,
      UNCONFIRMED],
    ['the connection is lost', { supportCode: 'NETWORK_UNREACHABLE' }, 'NETWORK_UNREACHABLE', OFFLINE, OFFLINE],
    ['a file on this computer is locked', { supportCode: 'LOCAL_FILE_LOCKED' }, 'LOCAL_FILE_LOCKED', SAVED, SAVED],
    ['any other part fails', {}, 'UPGRADE_FAILED', SAVED, SAVED],
  ]) test(`${platform}: the update stops partway because ${name}`, async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform });
    let reached = 0;
    f.options.upgradeOptions.cmdMigrate = async () => {
      reached++;
      throw Object.assign(new Error('made-up migration detail'), properties);
    };
    const printed = quietly(t);
    const failure = await stopped(f);
    assert.equal(reached, 1, 'the real migration step was reached');
    assert.ok(f.events.includes('deploy:paused'));
    const { lines, saved } = screen(failure);
    if (code !== 'MIGRATION_STILL_APPLYING') {
      assert.ok(f.transaction()?.recovery?.entry, 'the saved task exists');
      assert.equal(failure.updateRecovery, 'pending');
      assert.doesNotMatch([...printed, ...lines].join('\n'), /Run the verified update again|Update my Brain|one more time|once more/u);
    }
    assert.deepEqual(lines, [`fail  ${platform === 'win32' ? windows : mac}`, `Code for support: ${code}.`]);
    assert.doesNotMatch(lines.join('\n'), TECHNICAL);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].code, code);
    for (const line of ['made-up migration detail', 'D1 recovery bookmark: fixture-before-update', 'For your installer:',
      'THIS BRAIN CANNOT ACCEPT DOCUMENTS RIGHT NOW.', 'Do not clear VECTOR_DRAIN_MODE by hand.']) assert.ok(saved[0].text.includes(line), line);
    if (code === 'MIGRATION_STILL_APPLYING') {
      assert.doesNotMatch([...printed, ...lines].join('\n'),
        /update again|Update my Brain|one more time|once more/u, 'nothing on screen asks for a new start');
    }
  });

  test(`${platform}: another task holds the Brain`, async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform, lifecycleLockWaitMs: 0 });
    const lease = acquireBrainLifecycleLock({ ...f.options.lifecycleLockOptions, manifestPath: f.manifestPath, operation: 'folder' });
    let failure;
    try { failure = await stopped(f); } finally { lease.release(); }
    assert.equal(failure.supportCode, 'UPDATE_BRAIN_BUSY');
    assert.equal(await quietStop(failure), 'SHOW THE OWNER: ' + BUSY + ' Code for support: UPDATE_BRAIN_BUSY.');
    assert.match(failure.message, /held by folder since \d{4}-/u, 'the technical line is unchanged');
    const { lines, saved } = screen(failure);
    assert.deepEqual(lines, [(platform === 'win32' ? 'fail  ' : '') + BUSY, 'Code for support: UPDATE_BRAIN_BUSY.']);
    assert.match(saved[0].text, /held by folder since \d{4}-/u);
    assert.deepEqual(f.events.filter(event => /^(?:deploy|migration)/u.test(event)), []);
  });

  for (const gate of ['initial', 'pre-pause']) for (const [name, properties, code, words] of [
    ['does not answer', { attempts: 3, retryable: true }, 'UPDATE_BRAIN_BUSY', NO_ANSWER],
    ['answers but refuses the key', { attempts: 1, retryable: false }, 'UPDATE_BRAIN_BUSY', NOT_STARTED],
    ['has no key on this computer', { attempts: 0 }, 'UPDATE_BRAIN_BUSY', NO_KEY],
    ['runs another version', { attempts: 1, generation: { workerVersion: '0.9.9', workerMode: 'active', recordedVersion: '0.4.80' } }, 'UPDATE_BRAIN_BUSY', NOT_STARTED],
    ['is still paused by an older update', { attempts: 1, preInventoryWorker: true }, 'UPGRADE_FAILED', NOT_STARTED],
  ]) test(`${platform}: the ${gate} ready check finds a Brain that ${name}`, async t => {
    const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
    Object.assign(f.options, { platformName: platform, platform });
    let reads = 0;
    (gate === 'initial' ? f.options : f.options.upgradeOptions).readUpdateBacklog = async () => {
      reads++;
      throw Object.assign(new Error('authenticated documents backlog read failed'), properties);
    };
    quietly(t);
    const failure = await stopped(f);
    assert.ok(reads > 0, 'the real ready check ran');
    assert.equal(failure.supportCode, code);
    const { lines, saved } = screen(failure);
    assert.deepEqual(lines.map(line => line.replace(/^fail {2}/u, '')), [words, `Code for support: ${code}.`]);
    assert.doesNotMatch(lines.join('\n'), TECHNICAL);
    assert.equal(saved.length, 1);
    assert.match(saved[0].text, /This Brain's Worker reports|backlog read|earlier update/u);
    assert.equal(await quietStop(failure), 'SHOW THE OWNER: ' + words + ' Code for support: ' + code + '.');
    assert.deepEqual(f.events.filter(event => /^(?:deploy|migration)/u.test(event)), []);
  });
}

test('the real ready check tells a refusal from no answer', async t => {
  const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
  const read = http => readUpdateBacklog(f.manifestPath, { http, resolveAdminKey: () => 'made-up-key', retryDelaysMs: [] })
    .then(() => assert.fail('the read must stop'), error => queueStopDetails(error).ownerMessage);
  const answer = status => async () => new Response('{"error":"made-up"}', { status, headers: { 'content-type': 'application/json' } });
  assert.equal(await read(answer(401)), NOT_STARTED);
  assert.equal(await read(answer(403)), NOT_STARTED);
  assert.equal(await read(answer(503)), NO_ANSWER);
  assert.equal(await read(async () => { throw new Error('made-up timeout'); }), NO_ANSWER);
});

test('a saved stop holds no secret, and a checklist is never saved', async t => {
  const f = updateFixture(t, { installedVersion: '0.4.80', acceptanceOptions: { healthyRetrieval: true } });
  const secret = ['sk-ant', 'api03', 'madeup'.repeat(8)].join('-');
  f.options.upgradeOptions.cmdMigrate = async () => { throw new Error(`made-up detail ${secret} end`); };
  quietly(t);
  const failure = await stopped(f);
  assert.ok(failure.message.includes(secret), 'the fault carries the secret');
  const { saved } = screen(failure);
  assert.equal(saved.length, 1);
  assert.match(saved[0].text, /made-up detail .* end/u);
  assert.ok(!saved[0].text.includes(secret));
  assert.deepEqual(screen(Object.assign(failure, { ownerChecklist: true })).saved, []);
});

test('each Windows cause has its own first line', () => {
  for (const field of ['code', 'supportCode']) {
    assert.equal(windowsUpdateStopMessage({ [field]: 'MIGRATION_STILL_APPLYING' }), UNCONFIRMED);
  }
  for (const [codes, first] of [
    [['AUTH_EXPIRED', 'AUTH_REQUIRED', 'CLOUDFLARE_OAUTH_REAUTH_REQUIRED', 'CLOUDFLARE_KEYRING_UNAVAILABLE'], 'Cloudflare sign-in did not finish.'],
    [['NETWORK_UNREACHABLE'], 'This computer could not reach your Brain.'],
    [['UPDATE_BRAIN_BUSY'], 'Your Brain is busy with other work.'],
    [['UPGRADE_FAILED', 'REMOTE_PERMISSION_DENIED', 'CONFIG_INVALID', 'SAFETY_REVIEW_REQUIRED', undefined], 'Your update did not finish.'],
  ]) for (const code of codes) for (const field of ['code', 'supportCode']) {
    assert.equal(windowsUpdateStopMessage({ [field]: code, message: 'made-up private detail' }), first + CHAT);
  }
});

test('the quiet update keeps a safety stop even with a reported start', async () => {
  for (const recovery of ['started', 'pending', undefined]) {
    assert.equal(await quietStop({ code: 'SAFETY_REVIEW_REQUIRED', recovery }),
      'SHOW THE OWNER: Your Brain update needs attention. Say "Help with my Brain". Code for support: SAFETY_REVIEW_REQUIRED.');
  }
});

test('the quiet update passes only a known ready-check reason across the private channel', async t => {
  const child = new EventEmitter();
  let forks = 0;
  t.mock.method(cp, 'fork', () => { forks++; return child; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const pending = runQuietOwnerUpdate('unused', 'unused', {});
  child.emit('message', { code: 'UPDATE_BRAIN_BUSY', readyStop: 'noKey', ownerMessage: 'private detail' });
  child.emit('close', 1);
  const failure = await pending.catch(error => error);
  assert.equal(forks, 1);
  assert.equal(failure.code, 'UPDATE_BRAIN_BUSY');
  assert.equal(failure.ownerMessage, undefined);
  assert.equal(await quietStop(failure), 'SHOW THE OWNER: ' + NO_KEY + ' Code for support: UPDATE_BRAIN_BUSY.');
  assert.equal(await quietStop({ code: 'UPDATE_BRAIN_BUSY', readyStop: 'constructor' }),
    'SHOW THE OWNER: Your Brain is busy. Wait a few minutes, then say "Update my Brain" again.');
});

test('the quiet update never asks for a new start while a change is not confirmed', async () => {
  const run = async (code, recovery) => {
    const lines = [];
    const exit = await runOwnerCommand('owner-update', [], { discover: () => ({ path: '/made-up/brain.manifest.json' }), checkRuntime: () => true,
      runUpdate: async () => { throw Object.assign(new Error('made-up'), { code, recovery }); }, write: line => lines.push(line) });
    return [exit, lines.at(-1)];
  };
  assert.deepEqual(await run('UPGRADE_FAILED', 'pending'), [1, 'SHOW THE OWNER: ' + SAVED]);
  assert.deepEqual(await run('NETWORK_UNREACHABLE', 'started'), [1, 'SHOW THE OWNER: ' + STARTED]);
  assert.deepEqual(await run('NETWORK_UNREACHABLE', 'pending'), [1, 'SHOW THE OWNER: ' + OFFLINE]);
  assert.deepEqual(await run('MIGRATION_STILL_APPLYING', 'started'), await run('MIGRATION_STILL_APPLYING'));
  assert.deepEqual(await run('MIGRATION_STILL_APPLYING'), [1, 'SHOW THE OWNER: ' + UNCONFIRMED + ' Code for support: MIGRATION_STILL_APPLYING.']);
  assert.deepEqual(await run('NETWORK_UNREACHABLE'), [1, 'SHOW THE OWNER: Your Brain update did not finish. Say "Update my Brain" again to continue.']);
});

test('the code is added once, and never next to a code the words already show', () => {
  assert.equal(supportCodeLine('Kind words.', 'UPGRADE_FAILED'), 'Code for support: UPGRADE_FAILED.');
  assert.equal(supportCodeLine('Kind words. UPGRADE_FAILED', 'UPGRADE_FAILED'), null);
  assert.equal(supportCodeLine('https://financialbrain.ai/help/BRAIN_LOCK_FOLDER_UNUSABLE', 'UPGRADE_FAILED'), null);
  assert.equal(supportCodeLine('Kind words.', undefined), null);
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));
for (const platform of ['darwin', 'win32']) test(`${platform}: the two catch-all codes and a busy Brain in the real command`, t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-words-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = (args, extra = '') => {
    const result = spawnSync(process.execPath, [
      '--import', new URL('./fixtures/cli-side-effect-tripwire.mjs', import.meta.url).href,
      '--import', new URL('./fixtures/isolate-support-root.mjs', import.meta.url).href,
      '--import', new URL('./fixtures/support-journal-acl-preload.mjs', import.meta.url).href,
      '--import', 'data:text/javascript,' + encodeURIComponent(`${extra}Object.defineProperty(process, "platform", { value: "${platform}" });`),
      join(ROOT, 'brain.mjs'), ...args,
    ], { cwd: home, env: cliTestEnvironment(home), encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /TEST_SIDE_EFFECT_BLOCKED/u);
    return plain(result.stdout).trimEnd().split(/\r?\n/u);
  };
  for (const [args, red, code] of [
    [['status', join(home, 'missing.json')], /could not read the install manifest/u, 'CONFIG_INVALID'],
    [['whatsnew', '--made-up'], /made-up/u, 'COMMAND_FAILED'],
  ]) {
    const lines = cli(args);
    assert.match(lines.join('\n'), red, 'the red line that names the cause stays');
    assert.equal(lines.join('\n').split(code).length - 1, 1, `${code} is on screen once: ${lines.join(' | ')}`);
    assert.equal(lines.at(-1), `  Need help? Say "Help with my Brain" in Claude. Code: ${code}.`);
  }
  if (platform !== process.platform) return; // A held lock needs this computer's own process and folder rules.
  const manifestPath = join(home, 'brain.manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ client: { slug: 'fixture', timezone: 'UTC' },
    brain: { version: '0.4.80', domain: 'brain.example.invalid', worker_name: 'fixture-brain' },
    infrastructure: { cloudflare: { account_id: '1'.repeat(32), storage: 'd1', d1_database_id: '11111111-2222-4333-8444-555555555555' } } }));
  writeFileSync(join(home, '.brain-admin-key'), 'a'.repeat(64), { mode: 0o600 });
  mkdirSync(join(home, 'records'));
  writeFileSync(join(home, 'records', 'note.txt'), 'A made-up note about paper.');
  const previous = process.env.BRAIN_LIFECYCLE_LOCK_ROOT;
  process.env.BRAIN_LIFECYCLE_LOCK_ROOT = join(home, 'machine-locks');
  let lease;
  try {
    lease = acquireBrainLifecycleLock({ manifestPath, operation: 'folder', home });
    const lines = cli(['ingest', manifestPath, '--path', join(home, 'records'), '--source', 'upload']);
    assert.deepEqual(lines.slice(-2), [`fail  ${BUSY}`, 'Code for support: INGEST_BUSY_RETRY.']);
    assert.doesNotMatch(lines.join('\n'), /lifecycle|held by/u);
    assert.match(readFileSync(join(home, '.brain', 'support', 'stop-ingest-INGEST_BUSY_RETRY.txt'), 'utf8'), /held by folder since/u);
  } finally {
    lease?.release();
    if (previous === undefined) delete process.env.BRAIN_LIFECYCLE_LOCK_ROOT; else process.env.BRAIN_LIFECYCLE_LOCK_ROOT = previous;
  }
});

test('the technical lines are private, stay out of every shared note, and are cleared with the notes', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'stop-file-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = text => saveTechnicalStop({ command: 'update', code: 'UPGRADE_FAILED', text }, { root });
  const path = save('first made-up detail');
  assert.equal(save('second made-up detail\nand its last line'), path);
  const saved = readFileSync(path, 'utf8');
  assert.match(saved, /^\d{4}-\d\d-\d\dT[\d:.]+Z update UPGRADE_FAILED\nsecond made-up detail\nand its last line\n$/u);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(saveTechnicalStop({ command: '../x', code: 'UPGRADE_FAILED', text: '' }, { root }), null);
  assert.equal(saveTechnicalStop({ command: 'update', code: 'MADE_UP', text: '' }, { root }), null);
  assert.equal(previewSupportJournal({ root }), '');
  assert.deepEqual(readdirSync(join(root, '.brain', 'support')).filter(name => name.startsWith('stop-')), ['stop-update-UPGRADE_FAILED.txt']);
  assert.equal(clearSupportJournal({ root }), true);
  assert.throws(() => statSync(path), { code: 'ENOENT' });
});
