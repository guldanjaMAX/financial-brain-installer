import test from 'node:test';
import assert from 'node:assert/strict';
import * as scheduler from '../operations/daily-refresh-scheduler.mjs';

const plan = { identity: { id: 'v1-' + 'a'.repeat(24), principal: 'sid:S-1-5-21-1-2-3-1001' }, enabled: true, ready: true, cron: '20 9 * * *',
  timezone: 'America/New_York', max_runtime_minutes: 120, manifest_path: 'C:\\Users\\test\\Financial Brain\\brain.manifest.json',
  manifest_path_hash: 'b'.repeat(64), manifest_content_hash: 'c'.repeat(64), source_plan_hash: 'd'.repeat(64) };
const files = { platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe', runnerPath: 'C:\\fb\\operations\\daily-refresh-run.mjs', brainPath: 'C:\\fb\\brain.mjs' };
const commandWith = off => scheduler.buildDailyRefreshDefinition(plan, { ...files, windowsScriptHostDisabled: () => off }).native_contract.command;
const registry = answers => ({ platform: 'win32', spawn: (_reg, args) => answers[args[1].slice(0, 4)] ?? { status: 1, stdout: '' } });
const value = text => ({ status: 0, stdout: `\r\nHKEY\\Settings\r\n    Enabled    ${text}\r\n\r\n` });

test('the daily task uses PowerShell where Windows Script Host is switched off', () => {
  assert.match(commandWith(true), /powershell\.exe$/);
  assert.match(commandWith(false), /wscript\.exe$/);
});
test('the switch is read from both places, and unreadable counts as on', () => {
  const off = scheduler.windowsScriptHostDisabled;
  assert.equal(off(registry({ HKLM: value('REG_DWORD    0x0') })), true);
  assert.equal(off(registry({ HKCU: value('REG_SZ    0') })), true);
  assert.equal(off(registry({ HKLM: value('REG_DWORD    0x1') })), false);
  assert.equal(off(registry({})), false);
  assert.equal(off({ platform: 'darwin', spawn: () => assert.fail('no registry here') }), false);
});

import { spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

test('policy lookup uses the system tool without a shell and a user override still disables the host', () => {
  const seen = [];
  const disabled = scheduler.windowsScriptHostDisabled({platform:'win32',spawn:(command,args,options) => {
    assert.match(command,/\\System32\\reg\.exe$/i);
    assert.equal(options.windowsHide,true);
    assert.ok(!options.shell);
    assert.deepEqual(args.slice(2),['/v','Enabled']);
    seen.push(args[1]);
    return value(seen.length === 1 ? 'REG_DWORD 0x1' : 'REG_DWORD 0x00000000');
  }});
  assert.deepEqual(seen,['HKLM','HKCU'].map(hive=>hive+'\\SOFTWARE\\Microsoft\\Windows Script Host\\Settings'));
  assert.equal(disabled,true);
});

function fallback() {
  const options = {...files, nodePath:"C:\\Owner's Tools\\node.exe"};
  let reads = 0;
  const action = scheduler.buildDailyRefreshDefinition(plan,{...options,windowsScriptHostDisabled:()=>{ reads++; return true; }}).native_contract;
  assert.equal(reads,1);
  const legacy = scheduler.buildDailyRefreshDefinition(plan,{...options,windowsLegacyPowerShell:true}).native_contract;
  assert.deepEqual(action,legacy);
  assert.match(action.command,/WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.match(action.arguments,/-Command "\$ErrorActionPreference=/);
  assert.match(action.arguments,/Owner''s Tools/);
  return action;
}
test('the fallback is the existing Windows PowerShell task byte for byte', fallback);

test('the Windows PowerShell 5.1 parser accepts the fallback without running it', {skip:process.platform !== 'win32'}, () => {
  const action = fallback();
  const script = action.arguments.split('-Command "')[1].slice(0,-1).replaceAll('\\"','"');
  assert.match(script,/\$s\.Arguments=/);
  const check = [
    'if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 2 }',
    '$source=[Console]::In.ReadToEnd()',
    '$tokens=$errors=$null',
    '$null=[System.Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)',
    'if ($errors.Count -ne 0 -or $tokens.Count -lt 10) { exit 3 }',
    'Write-Output parsed',
  ].join(';');
  const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const parsed = spawnSync(win32.normalize(action.command),['-NoProfile','-NonInteractive','-Command',check],
    {env,windowsHide:true,encoding:'utf8',input:script,timeout:15000});
  assert.equal(parsed.status,0);
  assert.equal(parsed.stdout.trim(),'parsed');
});

test('a thrown registry read still checks the other policy and preserves the unreadable default', () => {
  for (const userDisabled of [true, false]) {
    const seen = [];
    const disabled = scheduler.windowsScriptHostDisabled({platform:'win32', spawn:(_file,args) => {
      seen.push(args[1].slice(0,4));
      if (userDisabled && seen.length === 2) return value('REG_DWORD 0x0');
      throw new Error('registry command unavailable');
    }});
    assert.deepEqual(seen,['HKLM','HKCU']);
    assert.equal(disabled,userDisabled);
  }
});
