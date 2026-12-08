const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const {test}=require('node:test'); const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../source/setup-exe');
const read=n=>fs.readFileSync(path.join(root,n),'utf8');
function preprocess(source,defines) {
  let active=true; const stack=[];
  return source.split('\n').filter(line=>{
    let m=line.match(/^\s*#(if|else|endif)\b\s*(.*)$/);
    if(!m)return active;
    if(m[1]==='if') { const expr=m[2].trim(); const yes=expr[0]==='!'?!defines.includes(expr.slice(1)):defines.includes(expr);
      stack.push([active,yes]);active=active&&yes; }
    else if(m[1]==='else') {const [parent,yes]=stack.at(-1);active=parent&&!yes;}
    else {active=stack.pop()[0];} return false;
  }).join('\n');
}
test('owner compilation excludes every new TEST hook and keeps 18p inherited diagnostics',()=>{
  const names=['VisualLauncher.cs','VisualHost.cs','SetupBroker.cs','ConPtyEngine.cs','SetupClaudeProcess.cs'];
  const owner=names.map(n=>preprocess(read(n),[])).join('\n');
  for(const term of ['--test-autopilot','RunAutopilot','RunTest','TestSetup','testSession','setup-test-driver.js','BRAIN_SETUP_TEST_AUTH','BRAIN_SETUP_TEST_BUNDLE'])
    assert.ok(!owner.includes(term), 'owner excludes '+term);
  for(const term of ['--test-native-recovery','--render-screens','public static int Render('])
    assert.ok(owner.includes(term), 'owner parity keeps inherited '+term);
  assert.ok(owner.includes('args.Length != 0'), 'owner argument rejection reached');
  assert.ok(!read('build.ps1').includes('SetupTest.cs\',\''), 'test source must not be in unconditional source list');
});
test('test build defines both compilers and uses separately named executable and bundle',()=>{
  const build=read('build.ps1');
  assert.match(build,/\[switch\]\$TestBuild/);
  assert.match(build,/FinancialBrainSetup-TEST-/);
  assert.ok(build.includes('$compilerArgs+=\'/define:SETUP_TEST\''));
  assert.ok(build.includes('$hostDefines=@(\'/define:SETUP_TEST\')'));
  assert.ok(build.includes("if ($TestBuild) { $hostSources+=Join-Path $PSScriptRoot 'SetupTest.cs' }"));
  const testSource=preprocess(read('VisualLauncher.cs'),['SETUP_TEST']);
  assert.ok(testSource.includes('--test-autopilot') && testSource.includes('RunTest'));
  const autopilot=testSource.slice(testSource.indexOf('private static int RunAutopilot'),testSource.indexOf('private static int WriteRecoveryReceipt'));
  assert.ok(autopilot.length>200 && !autopilot.includes('update.ps1'), 'autopilot never starts the self-updater');
  assert.ok(autopilot.includes('WindowsBuiltInRole.Administrator') && autopilot.includes('SetupLaunchLock.TryAcquire'), 'autopilot keeps standard-user and one-window rules');
  assert.ok(build.includes("BUILD_TEST_OVERLAY_REQUIRED") && build.includes("BUILD_TEST_OVERLAY_COUNT"), 'TEST build requires the five-hook TEST bundle overlay and generated script pin');
  assert.ok(build.includes('$added -ne 5') && build.includes('BUILD_TEST_SCRIPT_PIN') && build.includes('BUILD_TEST_OVERLAY_HOOK_SET'), 'all five engine pins and exact generated script bytes are mandatory');
});
test('one-shot reader checks opened handle, DACL, owner, reparse, links and deletion before parsing',()=>{
  const s=read('SetupTest.cs');
  for(const text of ['CreateFile','GetAccessControl','AreAccessRulesProtected','WindowsIdentity.GetCurrent','FileAttributes.ReparsePoint','NumberOfLinks','GetFinalPathNameByHandle','SetFileInformationByHandle','FileShare.None','65536']) assert.ok(s.includes(text),text);
  assert.ok(s.indexOf('SetFileInformationByHandle(handle')<s.indexOf('Json.Deserialize<Dictionary<string, object>>(raw)'));
});
test('test credential forwarding is defined only in test build; page never receives credentials',()=>{
  assert.ok(preprocess(read('ConPtyEngine.cs'),['SETUP_TEST']).includes('TestSetup.AddEngineEnvironment(values)'));
  assert.ok(preprocess(read('SetupClaudeProcess.cs'),['SETUP_TEST']).includes('TestSetup.AddClaudeEnvironment(info.EnvironmentVariables)'));
  const driver=read('setup-test-driver.js');
  assert.ok(!/ANTHROPIC|API_TOKEN|apiKey|cloudflareApiToken|anthropicApiKey/.test(driver));
  assert.ok(driver.includes('answer.check') && driver.includes('answer-preview'));
  assert.ok(!driver.includes("click('matched')"));
});
module.exports={preprocess};
test('fresh PowerShell-loaded test assembly can forward the owned engine environment',()=>{
  const s=read('SetupTest.cs');
  assert.ok(s.includes('ForwardedCredentials'), 'bridge forwarding decision exists');
  assert.ok(s.includes('Environment.GetEnvironmentVariable("BRAIN_SETUP_TEST_AUTH")'), 'fresh assembly reaches inherited test marker');
  assert.ok(s.includes('Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY")'), 'fresh assembly reads the inherited run key');
  const native=fs.readFileSync(path.resolve(root,'../../tests/fixtures/testmode-native.cs'),'utf8');
  assert.ok(native.includes('fresh-assembly-credential-forwarding') && native.includes('ambient-inputs-without-marker-ignored'));
});
test('final: repeated keys refused, measured deadline, host stops carry the last engine step',()=>{
  const s=read('SetupTest.cs'), host=preprocess(read('VisualHost.cs'),['SETUP_TEST']), owner=preprocess(read('VisualHost.cs'),[]);
  const parse=s.indexOf('Json.Deserialize<Dictionary<string, object>>(raw)');
  assert.ok(s.indexOf("raw.IndexOf('\\\\')<0")>0 && s.indexOf("raw.IndexOf('\\\\')<0")<parse, 'backslash refused before parsing');
  assert.ok(s.indexOf('raw.IndexOf("\\""+name+"\\"",first+1')>0 && s.indexOf('raw.IndexOf("\\""+name+"\\"",first+1')<parse, 'each key once, before parsing');
  assert.ok(s.indexOf('SetFileInformationByHandle(handle')<s.indexOf("raw.IndexOf('\\\\')<0"), 'refused content is still deleted');
  assert.ok(s.includes('reason=pass?null:StopCode(reason)'), 'every stop goes through StopCode');
  assert.ok(host.includes('Interval = 100 * 60 * 1000') && host.includes('"deadline-100-minutes"') && !host.includes('45 * 60 * 1000'));
  assert.ok(host.includes('TestSetup.Active.NoteStep('), 'host notes the engine step it forwards');
  assert.ok(!owner.includes('NoteStep') && !owner.includes('deadline-100-minutes'), 'owner projection has neither');
  const native=fs.readFileSync(path.resolve(root,'../../tests/fixtures/testmode-native.cs'),'utf8');
  for (const name of ['repeated-key-rejected-and-deleted','escaped-repeated-key-rejected-and-deleted','host-stop-carries-last-engine-step','driver-step-not-doubled'])
    assert.ok(native.includes(name), 'native case '+name);
});
