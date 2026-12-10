'use strict';
// No CLI, browser or network. Execute the production page selector by syntax projection.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let calls = 0;
function page(stop) {
  const source = read('source/setup-exe/NativeRecovery.cs');
  const start = source.indexOf('        string check = stop == null ?');
  const end = source.indexOf('        return page;', start);
  assert.ok(start > 0 && end > start);
  let body = source.slice(start,end+'        return page;'.length)
    .replace('string check =','let check =').replace(/new RecoveryPage \{([\s\S]*?)\};/,(_,s)=>'{'+s.replace(/(\w+) = /g,'$1: ')+'};');
  calls++;
  return new Function('reason','stop','checkpoint','storageFailed','SetupFacts','NativeRecovery','NativeSetupProgress',body)(
    'control-lost',stop,'fresh',false,{Is:(v,...all)=>all.includes(v)}, {Instruction:()=>''},{Summary:()=>''});
}
for (const kind of ['folder-blocked','disk-space','disk-full']) test(kind+' selects a cause and action through the real selector',()=>{
  const before=calls;
  const result=page({Check:kind,Step:'prepare',IsToolBlocked:false,IsStorageStop:true,IsFolderBlocked:kind==='folder-blocked',
    StorageFolder:'C:\\Example\\Documents',StorageHeadline:kind==='folder-blocked'?'Windows protection blocked Setup from saving to C:\\Example\\Documents':
      'Your PC needs about 6 GB free on C:\\',StorageAdvice:'Free space or allow Setup, then choose Try again.',
    StorageItRequest:kind==='folder-blocked'?'Please allow "C:\\Example\\Setup.exe" to save to "C:\\Example\\Documents".':null});
  assert.equal(calls,before+1,'selector decision reached');
  assert.equal(result.Key,kind);
  assert.match(result.Headline,kind==='folder-blocked'?/Windows protection blocked Setup from saving to/:/needs about 6 GB/);
  assert.match(result.Body,/Try again/);
  assert.equal(result.Primary,'Try again');
  if(kind==='folder-blocked') assert.match(result.ItRequest,/Setup.exe/);
});
test('unknown causes still reach generic recovery',()=>{
  const before=calls;
  assert.equal(page({Check:'local-io',Step:'prepare',IsToolBlocked:false,IsStorageStop:false}).Key,'unexpected');
  assert.equal(calls,before+1);
});
test('space decision uses available bytes on both volumes and combines shared-volume budgets',()=>{
  const source=read('source/setup-exe/SetupHelp.cs');
  const first=source.indexOf('        long need = sharedVolume ?');
  const last=source.indexOf('\n    }',first);
  assert.ok(first>0 && last>first,'real space decision exists');
  const body=source.slice(first,last).replace('long need =','let need =');
  const run=new Function('sharedVolume','tempFree','installFree','tempNeed','installNeed',body);
  let reached=0;
  for(const [shared,t,i,expected] of [[true,59,100,60],[true,60,60,0],[false,19,100,20],[false,20,39,40],[false,20,40,0]]){
    reached++;
    assert.equal(run(shared,t,i,20,40),expected);
  }
  assert.equal(reached,5);
});
test('disk full and write denied predicates use error identity, never localized text',()=>{
  const source=read('source/setup-exe/SetupHelp.cs');
  const start=source.indexOf('        bool denied = false, full = false;');
  const end=source.indexOf('\n    }',start);
  assert.ok(start>0 && end>start,'write-error decision exists');
  let body=source.slice(start,end).replace('bool denied = false, full = false;','let denied = false, full = false;')
    .replace('cause as System.ComponentModel.Win32Exception','cause.IsWin32 ? cause : null')
    .replace('int code =','let code =').replace('cause is UnauthorizedAccessException','cause.IsUnauthorized')
    .replace(/unchecked\(\(int\)(0x[0-9a-f]+)\)/g,'($1 | 0)');
  const run=new Function('failure',body);
  let reached=0;
  for(const [code,wanted] of [[5,'folder-blocked'],[112,'disk-full'],[39,'disk-full'],[2,null],[1260,null]]){
    let reads=0; const error={IsWin32:false,IsUnauthorized:code===5,get HResult(){reads++;return (0x80070000+code)|0;},InnerException:null};
    assert.equal(run({IsWin32:false,HResult:0,InnerException:error}),wanted); assert.ok(reads>0); reached++;
  }
  assert.equal(run({IsWin32:false,HResult:0,InnerException:null,Message:'disk full access denied'}),null); reached++;
  assert.equal(reached,6);
});
test('launcher retries preserve one-time WinForms initialization',()=>{
  const source=read('source/setup-exe/VisualLauncher.cs');
  const start=source.indexOf('    private static int Main(string[] args)');
  const end=source.indexOf('    private static int Run(string[] args)',start);
  assert.ok(start>0 && end>start,'launcher retry entry reached');
  const entry=source.slice(start,end);
  assert.ok(entry.indexOf('SetCompatibleTextRenderingDefault(false)')>=0);
  assert.ok(entry.indexOf('SetCompatibleTextRenderingDefault(false)')<entry.indexOf('for (;;)'));
  assert.equal((source.match(/SetCompatibleTextRenderingDefault\(false\)/g)||[]).length,1);
});
test('real launcher and engine boundaries check space before starting helpers',()=>{
  const launcher=read('source/setup-exe/VisualLauncher.cs');
  const check=launcher.indexOf('var storage = SetupStorage.Check("launcher"');
  assert.ok(check>0 && check<launcher.indexOf('string root = ExtractBundle();'));
  assert.ok(check<launcher.indexOf('Process.Start(update)'));
  const host=read('source/setup-exe/VisualHost.cs');
  const attempt=host.slice(host.indexOf('private async Task<string> RunEngineAttempt('));
  assert.ok(attempt.indexOf('SetupStorage.Check("prepare"')<attempt.indexOf('EngineSession.Start('));
  assert.ok(attempt.includes('environment.Add("BRAIN_SETUP_EXE", Application.ExecutablePath)'));
  const observer=read('source/setup-exe/engine-observer.ps1');
  assert.ok(observer.includes('[SetupStorage]::WriteDiagnostic($script:VisualDiagnosticStage,$Folder,$env:BRAIN_SETUP_EXE,$Failure.Exception)'));
  const hooks=JSON.parse(read('source/setup-exe/engine-hooks.json')).files;
  const storage=Object.values(hooks).flatMap(spec=>spec.hooks).filter(h=>h.id.startsWith('storage-'));
  assert.equal(storage.length,5,'all exact engine write sites present');
  for(const hook of storage) assert.ok(hook.code.includes('catch { Stop-VisualWriteFailure'));
  const publish=observer.slice(observer.indexOf('function Publish-VisualRun('),observer.indexOf('function Assert-VisualPartialPackage('));
  assert.ok(publish.includes('catch { Stop-VisualWriteFailure $Folder $_; throw }'));
  assert.ok(hooks['start.ps1'].hooks.some(hook => hook.code.includes('Publish-VisualRun $script:Run $source $script:Payload')));
  const native=read('tests/engine-visual-self-test.ps1');
  assert.ok(native.includes("'tests/storage-stops-native-self-test.ps1'"));
  assert.match(native, /Assert-GateResult \(\$LASTEXITCODE -eq 0\) 'STORAGE_STOPS_SUITE_FAILED'/);
});
