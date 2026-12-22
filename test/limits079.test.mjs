import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, renameSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { runCliCommandWithCredentialBoundary, reportAnticipatedCliFailure, verifyMcpRuntime } from '../brain.mjs';
import { checkClaudeCode, checkCodex, checkInstallPrivilege, run } from '../doctor.mjs';
import { ensureWindowsBrainDirectoryAccess as ensure, restrictWindowsDirectoryToCurrentUser as restrict,
  WINDOWS_BRAIN_FOLDER_ACCESS, WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE } from '../operations/current-user-file.mjs';
import { resolveBrainAccountLockRoot } from '../operations/brain-lock-root.mjs';
import { processStartIdentity } from '../operations/brain-lifecycle-lock.mjs';
import { secureMacUpgradeBookmarkPath, upgradeSelfcheckCheckpoint } from '../operations/upgrade-bookmark.mjs';
import { createNativeDailyRefreshAdapter } from '../operations/daily-refresh-scheduler.mjs';
import { nativeCloudMetadata } from '../ingest/cloud-availability.mjs';
import { listQuickBooksProcesses } from '../operations/quickbooks-schedule.mjs';
import { readCurrentUserProcessList } from '../operations/answer-route-proof.mjs';
import { runQuietOwnerUpdate } from '../operations/owner-commands.mjs';
import * as progress from '../operations/update-progress.mjs';

const environment = { SystemRoot: 'C:\\Windows', USERNAME: 'fixture', NOT_FOR_CHILD: 'omit' };
const sid = 'S-1-5-21-101';
const ok = (stdout = '') => ({ status: 0, signal: null, stdout, stderr: '' });
const probe = (inheritable = true, user = sid) => ok(Buffer.from(JSON.stringify({ sid: user, protected: true, inheritable })));
const expired = () => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('private diagnostic'), {code: 'ETIMEDOUT'}),
  stdout: Buffer.from('partial'), stderr: Buffer.from('private diagnostic') });
const scratch = () => mkdtempSync(join(realpathSync(tmpdir()), 'limits079-'));
function fixture() {
  const home = scratch(), root = join(home, '.brain');
  mkdirSync(root, {mode: 0o700});
  return {home, root, platform: 'win32', environment, runAcl() { throw new Error('unexpected grant'); }};
}
function capture(fn) { try { fn(); } catch (error) { return error; } assert.fail('expected a stop'); }
function checkTimeout(error) {
  assert.match(error.message, /timed out/i);
  assert.doesNotMatch(error.message, /permission|access|restrict|private diagnostic|WINDOWS_BRAIN_FOLDER_ACCESS/i);
}
function slow(result) {
  const calls = [], first = expired();
  return {run(command, args, options) {
    calls.push({command, args, options});
    return calls.length === 1 ? first : result;
  }, verify() {
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.options.timeout > 30_000 && Number.isFinite(call.options.timeout)));
    assert.equal(calls[0].command, calls[1].command);
    assert.deepEqual(calls[0].args, calls[1].args);
    assert.ok(first.stdout.every(x => x === 0) && first.stderr.every(x => x === 0));
  }};
}
test('healthy Windows folder tolerates a slow first inspection with no write', () => {
  const f = fixture(), delayed = slow(probe());
  let grants = 0;
  assert.equal(ensure({...f, runProbe: delayed.run, runAcl: () => { grants++; }}), false);
  delayed.verify();
  assert.equal(grants, 0);
});
test('grant and independent readback each get one timeout retry', () => {
  const f = fixture(), grant = slow(ok()), readback = slow(probe());
  let inspections = 0;
  assert.equal(ensure({...f, runAcl: grant.run, runProbe: (...args) => ++inspections === 1 ? probe(false) : readback.run(...args)}), true);
  grant.verify(); readback.verify();
});
for (const stage of ['probe', 'grant', 'readback']) test('daily boundary reports exhaustion safely at ' + stage, () => {
  const f = fixture();
  let reads = 0, writes = 0, ran = 0;
  const error = capture(() => runCliCommandWithCredentialBoundary('daily', () => { ran++; }, {
    ensureBrainDirectoryAccess: () => ensure({...f, runProbe: () => {
      reads++;
      if (stage === 'probe') throw expired().error;
      return reads === 1 ? probe(false) : expired();
    }, runAcl: () => { writes++; return stage === 'grant' ? expired() : ok(); }}),
  }));
  assert.deepEqual([reads, writes, ran], {probe:[2,0,0], grant:[1,2,0], readback:[3,1,0]}[stage]);
  const lines = [];
  assert.equal(reportAnticipatedCliFailure(error, {write: line => lines.push(line), support: {command: 'support'}}), true);
  checkTimeout({message: lines.join(' ')});
});
for (const problem of ['denied', 'wrong SID', 'missing inheritance', 'invalid']) test('stop on ' + problem, () => {
  const f = fixture();
  let reads = 0, grants = 0;
  const error = capture(() => ensure({...f, runProbe: () => {
    reads++;
    if (problem === 'invalid') return ok('{}');
    return reads === 1 ? probe(false) : probe(problem !== 'missing inheritance', problem === 'wrong SID' ? sid + '0' : sid);
  }, runAcl: () => { grants++; return {status: problem === 'denied' ? 5 : 0}; }}));
  assert.deepEqual([reads, grants], problem === 'invalid' ? [1,0] : problem === 'denied' ? [1,1] : [2,1]);
  assert.equal(error.code, WINDOWS_BRAIN_FOLDER_ACCESS);
  assert.equal(error.message, WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE);
});
test('replaced directory blocks grant replay', () => {
  const f = fixture();
  let calls = 0;
  const error = capture(() => ensure({...f, runProbe: () => probe(false), runAcl: () => {
    calls++; renameSync(f.root, f.root + '.old'); mkdirSync(f.root); return expired();
  }}));
  assert.equal(calls, 1);
  assert.equal(error.code, WINDOWS_BRAIN_FOLDER_ACCESS);
});
test('private directory restriction retries once without forwarding unrelated environment', () => {
  const f = fixture(), delayed = slow(ok());
  assert.equal(restrict(f.root, {...f, runAcl(...args) {
    assert.equal(args[2].env.NOT_FOR_CHILD, undefined);
    assert.equal(args[2].shell, false);
    return delayed.run(...args);
  }}), true);
  delayed.verify();
});
test('account lock preserves restriction timeout', () => {
  const f = fixture();
  let calls = 0;
  const error = capture(() => resolveBrainAccountLockRoot({...f, restrictWindowsDirectory: path =>
    restrict(path, {...f, runAcl: () => { calls++; return expired(); }})}));
  assert.equal(calls, 2);
  checkTimeout(error);
});
test('Mac ACL timeout remains distinct from a real ACL rejection', () => {
  let calls = 0;
  const error = capture(() => secureMacUpgradeBookmarkPath(scratch(), {ancestor:true, run:() => { calls++; return expired(); }}));
  assert.equal(calls, 2); checkTimeout(error);
});
test('Mac unsafe ACL still stops', () => {
  let calls = 0;
  assert.throws(() => secureMacUpgradeBookmarkPath(scratch(), {ancestor:true, run:() => {
    calls++; return ok('drwx------+ 1 user\n 0: user allow write\n');
  }}), /macOS ACL/);
  assert.equal(calls, 1);
});
test('one leaf check in ancestor walk before canonical identity and private mode checks', t => {
  const directory = scratch(), checks = [];
  // NTFS lacks POSIX ownership and mode. Keep real paths and file identities.
  let io = fs;
  if (process.platform === 'win32') {
    process.getuid = () => 501;
    t.after(() => { delete process.getuid; });
    io = { ...fs, lstatSync(path, ...args) {
      const stat = fs.lstatSync(path, ...args);
      if (stat?.isDirectory()) Object.assign(stat, {uid:501, mode:0o40700});
      return stat;
    }};
  }
  const store = upgradeSelfcheckCheckpoint('a'.repeat(64), {directory, io, platform:'darwin',
    macAcl(path, options) { if (path === directory) checks.push(options); }});
  assert.equal(store.read(), null);
  assert.deepEqual(checks, [{ancestor:true},{ancestor:true},{verifyOnly:true}]);
});
test('Windows write and readback still independently verify file and directory', () => {
  const directory = scratch(), checks = [];
  const store = upgradeSelfcheckCheckpoint('a'.repeat(64), {directory, platform:'win32',
    windowsAcl(path, options) { checks.push([path === directory, Boolean(options.verifyOnly)]); }});
  store.claim({record:1});
  assert.deepEqual(checks, [[true,false],[false,false],[false,true],[true,true]]);
  assert.deepEqual(store.read(), {record:1});
  assert.deepEqual(checks.slice(4), [[true,true],[false,true]]);
});
for (const platform of ['win32','darwin']) {
  test('cloud metadata on ' + platform, () => {
    const delayed = slow(ok(platform === 'win32' ? '[{"attributes":0}]' : '0\n'));
    assert.equal(nativeCloudMetadata(['fixture'], {platform, spawn:delayed.run}).length, 1);
    delayed.verify();
  });
  test('lock process identity on ' + platform, () => {
    const delayed = slow(ok(platform === 'win32' ? '12345678901234567' : '2026-02-12T00:00:00Z'));
    assert.ok(processStartIdentity(42, {platform, run:delayed.run, environment}));
    delayed.verify();
  });
}
test('Task Scheduler runtime', () => {
  const delayed = slow(ok('{"known":true,"running":false,"exit_code":267011}'));
  const adapter = createNativeDailyRefreshAdapter({platform:'win32', environment, spawn:delayed.run});
  assert.equal(adapter.runtime({id:'v1-abc123'}).known, true);
  delayed.verify();
});
const absentTask = () => ({status:1, stdout:'', stderr:'ERROR: The system cannot find the file specified.'});
for (const flag of ['/TN','/FO']) test('a slow scheduler read still requires both absence checks at ' + flag, () => {
  const calls = [];
  const adapter = createNativeDailyRefreshAdapter({platform:'win32', environment, spawn(command, args) {
    calls.push(args[1]);
    if (args[1] === flag && calls.filter(value => value === flag).length === 1) return expired();
    return args[1] === '/TN' ? absentTask() : ok('"Other task","N/A","Ready"');
  }});
  assert.equal(adapter.read({id:'v1-abc123'}), null);
  assert.deepEqual(calls, ['/TN',flag,'/FO']);
});
test('exhausted inventory cannot confirm a missing Windows task', () => {
  let attempts = 0;
  const adapter = createNativeDailyRefreshAdapter({platform:'win32', environment, spawn(command, args) {
    if (args[1] === '/TN') return absentTask();
    attempts++;
    return expired();
  }});
  assert.throws(() => adapter.read({id:'v1-abc123'}), {code:'DAILY_REFRESH_INSPECTION_UNKNOWN'});
  assert.equal(attempts, 2);
});
test('an interrupted Windows task creation is never repeated', () => {
  let writes = 0;
  const adapter = createNativeDailyRefreshAdapter({home:scratch(), platform:'win32', environment, spawn(command, args) {
    if (args[0] === '/Query') return args[1] === '/TN' ? absentTask() : ok('"Other task","N/A","Ready"');
    assert.equal(args[0], '/Create');
    writes++;
    return expired();
  }});
  assert.throws(() => adapter.install({identity:{id:'v1-abc123'},serialized:'<Task/>'}), {code:'DAILY_REFRESH_INSPECTION_UNKNOWN'});
  assert.equal(writes, 1);
});
test('QuickBooks process list', () => {
  const delayed = slow(ok('"fixture.exe","1","session"'));
  assert.deepEqual(listQuickBooksProcesses({spawn:delayed.run, environment}), ['fixture.exe']);
  delayed.verify();
});
test('Mac assistant process check', () => {
  const delayed = slow(ok('fixture'));
  assert.deepEqual(readCurrentUserProcessList({platform:'darwin', uid:1, run:delayed.run}), []);
  delayed.verify();
});
test('MCP retries a timeout but still rejects invalid output', () => {
  const delayed = slow(ok('{}'));
  assert.equal(verifyMcpRuntime({type:'stdio',command:process.execPath,args:['fixture'],env:{}}, {spawn:delayed.run}), false);
  delayed.verify();
});
for (const check of [checkClaudeCode, checkCodex, checkInstallPrivilege]) test(check.name + ' uses longer limits for local probes', () => {
  const calls = [];
  check({platformName:'win32', environment, existsImpl:() => false, runCommand: (cmd, args, opts) => {
    calls.push(opts.timeout); return {ok:true,out:'BRAIN_STANDARD_USER'};
  }});
  assert.equal(calls.length, check === checkInstallPrivilege ? 1 : 2);
  assert.ok(calls.every(ms => ms > 30000));
});
test('CLI runner retries inspection', () => {
  const delayed = slow(ok('v1'));
  assert.equal(run('fixture', ['--version'], {inheritEnv:false, processRunner:delayed.run}).ok, true);
  delayed.verify();
});
test('CLI runner does not replay a mutation', () => {
  let calls = 0;
  const result = run('fixture', ['mcp','add'], {inheritEnv:false, processRunner:() => {calls++;return expired();}});
  assert.equal(calls,1);
  assert.equal(result.ok,false);
});
test('self-check progress starts immediately, ticks once per minute and stops', () => {
  const lines = [];
  let tick, delay, cleared = 0;
  const stop = progress.startFinalChecks({write: line => lines.push(line), schedule(fn, ms) {
    tick = fn; delay = ms; return () => {cleared++;};
  }});
  assert.equal(lines.length, 1);
  assert.equal(delay, 60000);
  tick(); tick();
  assert.equal(lines.length, 3);
  stop(); stop(); tick();
  assert.equal(cleared, 1);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => /check/i.test(line) && !/[\r\n]/.test(line)));
});
test('quiet owner IPC keeps the completion receipt separate from progress', async t => {
  const child = new EventEmitter();
  t.mock.method(cp, 'fork', () => child);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let starts = 0, stops = 0;
  const pending = runQuietOwnerUpdate('unused', 'unused', {}, {
    start: () => { starts++; return () => { stops++; }; },
  });
  child.emit('message', {finalChecks:true});
  child.emit('message', {finalChecks:true});
  child.emit('message', {finalChecks:false});
  child.emit('message', {completion:{status:'verified'}});
  child.emit('close', 0);
  assert.deepEqual(await pending, {status:'verified'});
  assert.deepEqual([starts, stops],[1,1]);
});
test('doctor does not mistake an exhausted version check for missing software', () => {
  let calls = 0;
  const result = checkClaudeCode({platformName:'darwin', environment:{}, runCommand:(cmd,args,options) =>
    run(cmd, args, {...options, platformName:'darwin', processRunner:() => {calls++; return expired();}})});
  assert.equal(calls,2);
  assert.match(result.detail, /timed out/i);
});
test('a timeout with partial stdout cannot pass a local check', () => {
  let calls = 0;
  const result = run('fixture',['--version'], {inheritEnv:false, processRunner:() => {
    calls++; return {...expired(), status:0};
  }});
  assert.equal(calls,2);
  assert.equal(result.ok,false);
  assert.doesNotMatch(result.out,/partial|private/);
});
test('a real nonzero status does not trigger a retry', () => {
  let calls = 0;
  const result = run('fixture',['--version'], {inheritEnv:false, processRunner:() => {
    calls++; return {status:5,stderr:'denied'};
  }});
  assert.equal(calls,1);
  assert.equal(result.ok,false);
});
test('success on a path never hides a later denial on that path', () => {
  const f = fixture();
  let reads = 0;
  const check = () => ensure({...f, runProbe:() => ++reads === 1 ? probe() : {status:5}});
  assert.equal(check(), false);
  const error = capture(check);
  assert.equal(reads, 2);
  assert.equal(error.message, WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE);
});
test('CLI keeps the existing denial guidance after a timeout followed by a real denial', () => {
  const f = fixture();
  let calls = 0, ran = 0;
  const error = capture(() => runCliCommandWithCredentialBoundary('daily', () => {ran++;}, {
    ensureBrainDirectoryAccess: () => ensure({...f, runProbe:() => ++calls === 1 ? expired() : {status:5}}),
  }));
  assert.deepEqual([calls,ran],[2,0]);
  const lines = [];
  assert.equal(reportAnticipatedCliFailure(error,{write:line => lines.push(line),support:{command:'support'}}),true);
  assert.ok(lines.join(' ').includes(WINDOWS_BRAIN_FOLDER_ACCESS_MESSAGE));
});
test('a signal without timeout evidence never replays ACL work', () => {
  const f = fixture();
  let grants = 0;
  const error = capture(() => ensure({...f,runProbe:() => probe(false),runAcl:() => {
    grants++; return {status:null,signal:'SIGKILL'};
  }}));
  assert.equal(grants,1);
  assert.equal(error.code, WINDOWS_BRAIN_FOLDER_ACCESS);
});
test('owner progress stops if the private child exits without a receipt', async t => {
  const child = new EventEmitter();
  t.mock.method(cp, 'fork', () => child);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let starts = 0, stops = 0;
  const pending = runQuietOwnerUpdate('unused','unused',{},{
    start:() => {starts++;return () => {stops++;};},
  });
  child.emit('message',{finalChecks:true});
  child.emit('close',1);
  await assert.rejects(pending,/No verified update completion/);
  assert.deepEqual([starts,stops],[1,1]);
});
