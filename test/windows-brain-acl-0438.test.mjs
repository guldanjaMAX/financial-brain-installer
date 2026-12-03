import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as acl from '../operations/current-user-file.mjs';
import {cliTestEnvironment} from './helpers/cli-test-environment.mjs';

const SID = 'S-1-5-21-123-456-789-1001';
const folders = ['daily-update-transactions', 'schedule-mutations', 'schedules', 'daily-receipts', 'locks', 'logs', 'migration-intents', 'bank-wrapping-key-sightings'];
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'brain-acl-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const root = join(home, '.brain');
  mkdirSync(root);
  for (const name of folders) { mkdirSync(join(root, name)); writeFileSync(join(root, name, 'receipt'), 'unchanged'); }
  return {home, root};
}
function semantics(root, {protectedAcl = true, inheritable = false, fail = false, badProbe = false, readbackFails = false} = {}) {
  const calls = [];
  let probes = 0;
  return {calls, options: {
    platform:'win32', environment:{SystemRoot:'C:\\Windows', USERNAME:'fixture-user', CLOUD_TOKEN:'never-pass'},
    runProbe(command, args, options) {
      probes++; calls.push({kind:'probe', command, args});
      assert.equal(options.shell, false);
      assert.equal(options.env.CLOUD_TOKEN, undefined);
      assert.equal(options.env.BRAIN_ACL_DIRECTORY, root);
      return {status:0, stdout:Buffer.from(badProbe ? '{}' : JSON.stringify({sid:SID, protected:protectedAcl, inheritable:readbackFails && probes > 1 ? false : inheritable}))};
    },
    runAcl(command, args, options) {
      calls.push({kind:'grant', command, args});
      assert.equal(options.env.CLOUD_TOKEN, undefined);
      assert.deepEqual(args, [root, '/grant:r', `*${SID}:(OI)(CI)F`]);
      if (!fail) inheritable = true;
      return {status:fail ? 1 : 0, stderr:Buffer.from('PRIVATE-NATIVE-ERROR')};
    },
  }, writable:() => !protectedAcl || inheritable};
}

test('repair reaches protected broken root, preserves contents, enables all existing descendants, and is idempotent', t => {
  const {home, root} = fixture(t); const model = semantics(root);
  assert.equal(typeof acl.ensureWindowsBrainDirectoryAccess, 'function');
  assert.equal(model.writable(), false);
  acl.ensureWindowsBrainDirectoryAccess({home, ...model.options});
  assert.equal(model.writable(), true);
  for (const name of folders) { assert.equal(readFileSync(join(root,name,'receipt'),'utf8'),'unchanged'); writeFileSync(join(root,name,'new'),'ok'); }
  acl.ensureWindowsBrainDirectoryAccess({home, ...model.options});
  assert.equal(model.calls.filter(x=>x.kind==='grant').length,1);
  assert.equal(model.calls.filter(x=>x.kind==='probe').length,3);
});
for (const state of [{protectedAcl:false}, {inheritable:true}]) test(`healthy ACL is inspected without a grant ${JSON.stringify(state)}`, t => {
  const {home,root}=fixture(t); const model=semantics(root,state);
  acl.ensureWindowsBrainDirectoryAccess({home,...model.options});
  assert.equal(model.calls.length,1); assert.equal(model.calls[0].kind,'probe');
});
for (const state of [{fail:true},{badProbe:true},{readbackFails:true}]) test(`failed repair stops with safe support code ${JSON.stringify(state)}`, t => {
  const {home,root}=fixture(t); const model=semantics(root,state);
  assert.throws(()=>acl.ensureWindowsBrainDirectoryAccess({home,...model.options}), error => {
    assert.equal(error.code,'WINDOWS_BRAIN_FOLDER_ACCESS');
    assert.match(error.message,/Windows.*folder.*support code/i);
    assert.doesNotMatch(error.message,/PRIVATE|EPERM|S-1-5|brain-acl-/); return true;
  });
  assert.ok(model.calls.length > 0,'the ACL decision was reached');
});
for (const platform of ['darwin','linux']) test(`${platform} does not inspect or mutate Windows ACLs`, t => {
  const {home,root}=fixture(t); const model=semantics(root);
  acl.ensureWindowsBrainDirectoryAccess({home,...model.options,platform});
  assert.equal(model.calls.length,0);
  assert.equal(readFileSync(join(root,folders[0],'receipt'),'utf8'),'unchanged');
});
test('missing .brain is not created by recovery', t => {
  const {home,root}=fixture(t); rmSync(root,{recursive:true}); const model=semantics(root);
  acl.ensureWindowsBrainDirectoryAccess({home,...model.options}); assert.equal(model.calls.length,0);
});

test('real support directory code grants inheritance; file code keeps F', t => {
  const {home,root}=fixture(t);
  const module = new URL('../support-journal.mjs',import.meta.url).href;
  const help = new URL('../help-evidence.mjs',import.meta.url).href;
  const result = spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    import {lstatSync,mkdirSync,writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    let dirs=0,files=0;
    cp.spawnSync=(command,args)=>{
      if(command.endsWith('powershell.exe')) return {status:0,stdout:Buffer.from(JSON.stringify({sid:${JSON.stringify(SID)},protected:true,inheritable:true}))};
      assert.equal(args[1],'/inheritance:r');
      const directory=lstatSync(args[0]).isDirectory();
      if(directory) dirs++; else files++;
      assert.equal(args[3],directory?'fixture-user:(OI)(CI)F':'fixture-user:F');
      return {status:0};
    }; syncBuiltinESMExports();
    Object.defineProperty(process,'platform',{value:'win32'});
    const journal=await import(${JSON.stringify(module)});
    const root=${JSON.stringify(root)};
    const scratch=join(root,'scratch'); mkdirSync(scratch);
    const existing=join(scratch,'existing'); mkdirSync(existing);
    journal.supportScratchDirectory(scratch);
    const help=await import(${JSON.stringify(help)});
    help.recordHelpRunEvidence({brainHost:'fixture.invalid',run:{kind:'doctor',time:'2026-12-02T15:00:00Z',lines:['CHECK_OK']}},{home:${JSON.stringify(home)},now:()=>Date.parse('2026-12-02T15:00:00Z')});
    journal.recordSupportEvent({command:'doctor',source:'installer',errorCode:'COMMAND_FAILED'},{root:${JSON.stringify(home)}});
    journal.writeSupportScratch(join(scratch,'file'),'test');
    writeFileSync(join(existing,'still-writable'),'ok');
    assert.ok(dirs>=3); assert.ok(files>=2);
    console.log('ACL_DIRECTORY_AND_FILE_REACHED');
  `],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home,USERNAME:'fixture-user',SystemRoot:'C:\\Windows',BRAIN_NO_WRANGLER_LOGIN:'1'}});
  assert.equal(result.status,0,result.stderr); assert.match(result.stdout,/ACL_DIRECTORY_AND_FILE_REACHED/);
});

test('native Windows: help preserves existing children; update and daily entry heal a broken root', {skip:process.platform !== 'win32'}, t => {
  const {home,root}=fixture(t);
  const module = name=>new URL(`../${name}`,import.meta.url).href;
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {spawnSync} from 'node:child_process';
    import {writeFileSync,readFileSync} from 'node:fs';
    import {join} from 'node:path';
    import * as acl from ${JSON.stringify(module('operations/current-user-file.mjs'))};
    import {recordHelpRunEvidence} from ${JSON.stringify(module('help-evidence.mjs'))};
    import {runCliCommandWithCredentialBoundary} from ${JSON.stringify(module('brain.mjs'))};
    import {runDailyRefreshCli} from ${JSON.stringify(module('operations/daily-refresh-run.mjs'))};
    const home=${JSON.stringify(home)},root=${JSON.stringify(root)},folders=${JSON.stringify(folders)};
    // Replay the exact 0.4.37 root DACL: start from the inherited state (drop any
    // explicit grant, including an earlier (OI)(CI)F that /grant:r F would keep),
    // then the old file-only call. Every existing child must start blocked.
    const breakLikeV0437=label=>{
      const reset=spawnSync(join(process.env.SystemRoot,'System32','icacls.exe'),[root,'/reset'],{encoding:'utf8',windowsHide:true});
      assert.equal(reset.status,0,reset.stdout+reset.stderr);
      acl.restrictWindowsFileToCurrentUser(root);
      for(const name of folders) assert.throws(()=>writeFileSync(join(root,name,label),'blocked'),/EPERM|EACCES/,name+' must start blocked');
    };
    // Help runs from the fresh inherited state, as an owner's first 0.4.38 help does.
    recordHelpRunEvidence({brainHost:'fixture.invalid',run:{kind:'doctor',time:'2026-12-02T15:00:00Z',lines:['CHECK_OK']}},{home,now:()=>Date.parse('2026-12-02T15:00:00Z')});
    for(const name of folders) writeFileSync(join(root,name,'after-help'),'ok');
    breakLikeV0437('before-update-repair');
    let updates=0;
    await runCliCommandWithCredentialBoundary('update',()=>{
      updates++; for(const name of folders) writeFileSync(join(root,name,'after-update'),'ok');
    },{ensureBrainDirectoryAccess:()=>acl.ensureWindowsBrainDirectoryAccess({home}),withWranglerSession:run=>run()});
    assert.equal(updates,1);
    breakLikeV0437('before-daily-repair');
    const manifest=join(home,'manifest.json');writeFileSync(manifest,'{}');
    let plans=0;
    await assert.rejects(runDailyRefreshCli(manifest,{home,brainModule:{},buildPlan:()=>{
      plans++; writeFileSync(join(root,'daily-receipts','after-daily'),'ok');throw new Error('PLAN_REACHED');
    }}),/PLAN_REACHED/);
    assert.equal(plans,1);
    for(const name of folders) assert.equal(readFileSync(join(root,name,'receipt'),'utf8'),'unchanged');
    assert.equal(acl.ensureWindowsBrainDirectoryAccess({home}),false);
    console.log('NATIVE_HELP_UPDATE_DAILY_REACHED');
  `],{encoding:'utf8',env:cliTestEnvironment(home,{USERNAME:process.env.USERNAME}),timeout:120000});
  assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/NATIVE_HELP_UPDATE_DAILY_REACHED/);
});
