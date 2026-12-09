'use strict';
// Offline source contracts; the companion PS 5.1 test executes Get-ClientBundle.
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const root=path.resolve(__dirname,'../..'), visual=path.join(root,'visual/source/setup-exe');
const read=file=>fs.readFileSync(path.join(visual,file),'utf8');
const codes=['REPARSE_PATH','LOCAL_PATH_REQUIRED','EXISTING_KIT_CHANGED','ZIP_COUNT','ZIP_PATH'];
test('all kit producers and finished readers use local app data, never Documents',()=>{
  for(const file of [path.join(root,'setup.ps1'),path.join(root,'engine/setup.ps1'),path.join(visual,'engine/setup.ps1')]) {
    const text=fs.readFileSync(file,'utf8');
    const writer=text.slice(text.indexOf('function Get-ClientBundle {'),text.indexOf('function Open-NumberOne'));
    assert.ok(writer.startsWith('function Get-ClientBundle {'),'production writer reached');
    assert.match(writer,/\$root=Join-Path \$env:LOCALAPPDATA 'FinancialBrain'/);
    assert.doesNotMatch(writer,/MyDocuments/);
    for(const guard of ['Get-VerifiedDownload','ZIP_COUNT','ZIP_PATH','Assert-SetupRuntimeArchive $fresh','Assert-ClientTree $fresh $kit','Unblock-File']) assert.ok(writer.includes(guard),guard);
  }
  const reader=read('setup.ps1');
  assert.match(reader,/\$kitRoot=Join-Path \$env:LOCALAPPDATA 'FinancialBrain'/);
  assert.match(reader,/Get-VisualEngineScript \(Join-Path \$kit 'steps.ps1'\)/);
  assert.match(read('VisualLauncher.cs'),/Path.Combine\(local, "FinancialBrain", "kit-" \+ digest\)/);
  assert.match(read('VisualLauncher.cs'),/return KitMissing\(local, pins\[0\]/);
});
test('only a changed owned kit is set aside before a verified replacement',()=>{
  const engine=read('engine/setup.ps1');
  const writer=engine.slice(engine.indexOf('function Get-ClientBundle {'),engine.indexOf('function Open-NumberOne'));
  assert.match(writer,/catch \{\s*if \(\$_\.Exception.Message -cne 'EXISTING_KIT_CHANGED'\) \{ throw \}/);
  assert.match(writer,/Assert-PlainPath \$kit[\s\S]*Move-Item -LiteralPath \$kit -Destination \(Join-Path \$work 'previous-kit'\)/);
  const move=writer.indexOf('Move-Item -LiteralPath $kit');
  assert.ok(move>writer.indexOf('Assert-SetupRuntimeArchive $fresh'),'fresh runtime verified before replacement');
  assert.ok(writer.indexOf('Copy-Item -LiteralPath $fresh',move)>move,'fresh copy follows the reached replacement decision');
  assert.doesNotMatch(writer,/Remove-Item/,'old kit contents are never recursively followed or deleted');
});
test('standalone and visual apply exactly the same owner policy without shortcut relaxation',()=>{
  const plan=JSON.parse(read('engine-hooks.json'));
  const hooks=plan.files['start.ps1'].hooks.filter(h=>h.id==='visible-owner-folder'||h.id.startsWith('owner-copy-'));
  assert.equal(hooks.length,6,'nonempty complete owner policy');
  const engine=read('engine/setup.ps1');
  const command=engine.slice(engine.indexOf('function Get-LocalKitLauncherCommand'),engine.indexOf('function Invoke-Setup'));
  const encoded=command.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
  assert.ok(encoded,'actual standalone substitution data reached');
  assert.deepEqual(JSON.parse(Buffer.from(encoded[1],'base64').toString('utf8')),hooks.map(h=>({anchor:h.anchor,code:h.code})));
  assert.match(command,/Parser\]::ParseInput\(\$text,\$launcher,/,'original script path survives');
  assert.doesNotMatch(command,/WriteAllText|Set-Content/,'verified source remains intact');
  assert.match(read('engine/setup.ps1'),/Get-LocalKitLauncherCommand \$launcher/);
  assert.equal(plan.files['start.ps1'].hooks.some(h=>h.id==='local-owner-kit-shortcut'),false);
});
test('kit failures reach a typed check, safe engine-code tail and plain guidance',()=>{
  const observer=read('engine-observer.ps1'), help=read('SetupHelp.cs');
  const mapping=observer.match(/\{ \$_ -cin @\(([^\n]+)\) \} \{ 'kit-folder' \}/);
  assert.ok(mapping,'production observer kit decision reached');
  const allowed=observer.slice(observer.indexOf("if ($message -cin @("),observer.indexOf("$code=$message"));
  const diagnostic=help.match(/@"(\\AEngine error [^\n]+)"/)[1];
  const safe=new RegExp(diagnostic.replace('\\A','^').replace('\\z','$'));
  for(const code of codes) {
    assert.ok(mapping[1].includes("'"+code+"'"),code+' maps to kit-folder');
    assert.ok(allowed.includes("'"+code+"'"),code+' survives observer');
    assert.ok(safe.test('Engine error engine/setup.ps1:600 '+code),code+' survives actual help-tail whitelist');
  }
  assert.equal(safe.test('Engine error engine/setup.ps1:600 PRIVATE_TEXT'),false,'reached tail filter remains closed');
  assert.match(help,/\{ "kit-folder", "failed check-local-kit-folder" \}/);
  assert.match(help,/Setup could not prepare its local setup files/);
  assert.match(read('NativeRecovery.cs'),/check == "kit-folder"/);
});
test('live engine bytes and overlay pin agree; Windows gate carries the actual regression',()=>{
  const live=fs.readFileSync(path.join(root,'setup.ps1'));
  const candidate=fs.readFileSync(path.join(visual,'engine/setup.ps1'));
  require('./engine-identity-contract.cjs').assertEngineIdentity(live,candidate,path.join(root,'visual'));
  const plan=JSON.parse(read('engine-hooks.json'));
  assert.equal(plan.files['setup.ps1'].sha256,crypto.createHash('sha256').update(candidate).digest('hex'));
  for(const [folder,engine] of [[root,live],[visual,candidate]]) {
    const smoke=fs.readFileSync(path.join(folder,'setup-exe-smoke.ps1'),'utf8');
    const pin=smoke.match(/\$reviewHash -ceq '([a-f0-9]{64})'/);
    assert.ok(pin,'actual smoke source identity decision reached');
    assert.equal(pin[1],crypto.createHash('sha256').update(engine).digest('hex'));
  }
  const gate=fs.readFileSync(path.join(root,'visual/tests/engine-visual-self-test.ps1'),'utf8');
  for(const name of ['kitpath1204-self-test.cjs','kitpath1204-native-self-test.ps1']) {
    assert.ok(gate.includes('tests/'+name));
    const map=JSON.parse(fs.readFileSync(path.join(root,'visual/ci/copy-map.json')));
    assert.ok(map.files.some(row=>row.source.endsWith('/'+name)));
  }
});
