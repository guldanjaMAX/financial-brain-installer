import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dailyRefreshIdentity } from '../operations/daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter,
  installDailyRefreshSchedule, statusDailyRefreshSchedule, writeDailyRefreshUpdateTransaction } from '../operations/daily-refresh-scheduler.mjs';

test('a daily job owned by the Mac app can enter update recovery and retain its association', t => {
  const home = mkdtempSync(join(tmpdir(), 'daily-app-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const manifest = {brain:{worker_name:'unit-worker'}};
  const identity = dailyRefreshIdentity(manifest, 'uid:501');
  const plan = {identity, manifest_path:join(home, 'unit.json'), enabled:true, ready:true,
    cron:'0 7 * * *', max_runtime_minutes:60, timezone:'UTC'};
  writeFileSync(plan.manifest_path, JSON.stringify(manifest));
  const calls = [];
  const options = {home, uid:501, platform:'darwin', machineLockRoot:join(home,'locks'),
    nodePath:'/Applications/Financial Brain.app/Contents/MacOS/Financial Brain',
    brainPath:join(home,'brain.mjs'), runnerPath:join(home,'run.mjs'),
    now:() => new Date('2026-10-01T00:00:00Z'),
    spawn(_,args) { calls.push(args[0]); return {status:args[0] === 'print' ? 113 : 0,stdout:''}; }};
  const original = buildDailyRefreshDefinition(plan, {...options, macCatchUp:false});
  const field = '<key>AssociatedBundleIdentifiers</key><array><string>ai.financialbrain.runtime</string></array>\n';
  const bare = original.serialized.replace(field,'');
  const associated = bare.replace('<key>ProgramArguments',field+'<key>ProgramArguments');
  const directory = join(home, 'Library', 'LaunchAgents');
  mkdirSync(directory,{recursive:true});
  const adapter = createNativeDailyRefreshAdapter(options);
  const read = xml => {
    writeFileSync(join(directory,original.name+'.plist'),xml);
    const state = adapter.read(identity);
    assert.deepEqual(calls.splice(0),['print','print-disabled']);
    assert.ok(state.owned);
    return state;
  };
  const snapshot = {identity,...read(associated)};
  assert.equal(writeDailyRefreshUpdateTransaction({plan,snapshot,phase:'preparing'},options).phase,'preparing');
  assert.equal(original.serialized,associated);
  assert.equal(read(bare).definition.native_contract_valid,true, "older app jobs have no association");
  const current = buildDailyRefreshDefinition(plan, options);
  assert.ok(current.serialized.includes(field));
  assert.equal(read(current.serialized).definition.native_definition_hash,current.native_definition_hash);
  for (const invalid of [associated.replace('ai.financialbrain.runtime','other.app'),
      associated.replace(field,field+field),associated.replace('Financial Brain.app','Other.app')]) {
    assert.equal(read(invalid).definition.native_contract_valid,false);
  }
  const node = buildDailyRefreshDefinition(plan,{...options,nodePath:'/bin/node'});
  assert.equal(read(node.serialized).definition.native_contract_valid,true);
  assert.ok(!node.serialized.includes('AssociatedBundleIdentifiers'));
});

test('a command-line update preserves an exact usable Mac app job when refreshing its triggers', t => {
  if (process.platform === 'win32') return t.skip('POSIX executable paths');
  const home = mkdtempSync(join(tmpdir(), 'app-trigger-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const manifest = {brain:{worker_name:'unit-worker'}};
  const identity = dailyRefreshIdentity(manifest, 'uid:501');
  const plan = {identity, manifest_path:join(home, 'unit.json'), enabled:true, ready:true,
    cron:'0 7 * * *', max_runtime_minutes:60, timezone:'UTC'};
  writeFileSync(plan.manifest_path, JSON.stringify(manifest));
  const app = join(home,'Financial Brain.app/Contents/MacOS/Financial Brain');
  mkdirSync(join(app,'..'), {recursive:true});
  writeFileSync(app, '', {mode:0o700});
  const options = {home, platform:'darwin', machineLockRoot:join(home,'locks'),
    pathValue:'', argv0:'', brainPath:join(home,'brain.mjs'), runnerPath:join(home,'run.mjs'),
    now:() => new Date('2026-10-01T00:00:00Z')};
  const prior = buildDailyRefreshDefinition(plan, {...options, nodePath:app, macCatchUp:false});
  const writes = [];
  let current;
  const installed = definition => ({exists:true, owned:true, enabled:true, loaded:true,
    loaded_definition_matches:true, definition:{...definition,native_contract_valid:true}});
  const adapter = {
    read:()=>current,
    install(definition) { writes.push(definition); current = installed(definition); },
  };
  function update(definition, extra = {}) {
    current = installed(definition);
    const before = writes.length;
    const result = installDailyRefreshSchedule(plan, {...options,adapter,...extra});
    assert.equal(writes.length,before+1);
    assert.equal(result.verified,true);
    return writes.at(-1);
  }
  const refreshed = update(prior);
  assert.equal(refreshed.node_path,app);
  assert.equal(refreshed.native_contract.catch_up,true);
  assert.match(refreshed.serialized,/AssociatedBundleIdentifiers/);
  const status = statusDailyRefreshSchedule(plan,{...options,adapter});
  assert.equal(status.node_path_changed,false);
  assert.equal(status.verified,true);
  assert.equal(update(prior,{nodePath:process.execPath}).node_path,process.execPath);
  assert.equal(update({...prior,serialized:prior.serialized.replace('ai.financialbrain.runtime','other')}).node_path,process.execPath);
  assert.equal(update(buildDailyRefreshDefinition({...plan,cron:'0 8 * * *'}, {...options,nodePath:app})).node_path,process.execPath);
  rmSync(app);
  assert.equal(update(prior).node_path,process.execPath);
});

test('Mac scheduler inspection has a deadline and rejects partial output on timeout', t => {
  const home = mkdtempSync(join(tmpdir(),'daily-timeout-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const identity = dailyRefreshIdentity({brain:{worker_name:'unit-worker'}},'uid:501');
  const directory = join(home,'Library','LaunchAgents');
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,'com.financialbrain.daily.'+identity.id+'.plist'),'<plist/>');
  const calls = [];
  const adapter = createNativeDailyRefreshAdapter({home,uid:501,platform:'darwin',
    spawn(_,args,options) {
      calls.push([args[0],options.timeout,options.killSignal]);
      return {error:{code:'ETIMEDOUT'},status:0,stdout:'state = running'};
    }});
  assert.throws(() => adapter.read(identity),{code:'ETIMEDOUT'});
  assert.deepEqual(calls,[['print',60000,'SIGKILL']]);
});
