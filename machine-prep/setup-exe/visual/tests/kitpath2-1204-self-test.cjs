'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const root=path.resolve(process.env.KITPATH_SOURCE || path.join(__dirname,'../..'));
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
function overlay() {
  let text=read('visual/tests/fixtures/engine/start.ps1').replace(/\r\n/g,'\n');
  for(const h of JSON.parse(read('engine-hooks.json')).files['start.ps1'].hooks) {
    assert.equal(text.split(h.anchor).length-1,h.count||1,'production anchor reached: '+h.id);
    text=text.split(h.anchor).join(h.kind==='before'?h.code+'\n'+h.anchor:h.kind==='after'?h.anchor+'\n'+h.code:h.code);
  }
  return text;
}
test('effective owner folder keeps Documents and falls back visibly only on failure',()=>{
  const text=overlay(), start=text.indexOf('function Get-OwnerFilesFolder {');
  assert.ok(start>0,'effective folder decision reached');
  const f=text.slice(start,text.indexOf('function Write-SetupShortcut',start));
  assert.match(f,/try \{[\s\S]*GetFolderPath\('MyDocuments'\)[\s\S]*Assert-LocalPath \$folder -AllowCloudDirectories[\s\S]*catch \{/);
  assert.match(f,/catch \{[\s\S]*Join-Path \$env:USERPROFILE 'Financial Brain'/);
  assert.doesNotMatch(f,/LOCALAPPDATA/);
});
test('owner copy permits cloud directory ancestors while retaining file and digest guards',()=>{
  const text=overlay(), start=text.indexOf('function Test-ClientFiles(');
  assert.ok(start>0,'actual verifier reached');
  const f=text.slice(start,text.indexOf('\nfunction ',start+1));
  assert.match(f,/\[switch\]\$AllowCloudDirectories/);
  for(const variable of ['Folder','checksumPath','file'])
    assert.ok(f.includes('Assert-LocalPath $'+variable+' -AllowCloudDirectories:$AllowCloudDirectories'));
  for(const guard of ['CLIENT_FILE_TYPE','CHECKSUM_MISMATCH','CHECKSUM_COUNT','CHECKSUM_PATH']) assert.ok(f.includes(guard));
  assert.match(text,/Test-ClientFiles \$destination -AllowCloudDirectories/);
  assert.match(text,/Assert-LocalPath \$destination -AllowCloudDirectories/);
});
test('shortcut reuses its owner destination and preserves a different destination',()=>{
  const text=overlay(), start=text.indexOf('function Write-FolderShortcut {');
  assert.ok(start>0,'effective shortcut decision reached');
  const f=text.slice(start);
  assert.ok(f.includes('$target -ieq $shortcut.TargetPath -and $argument -ieq $owner'));
  assert.ok(f.includes('$target -ieq $owner -and [string]::IsNullOrEmpty($existing[1])'));
  assert.ok(f.includes('Move-Item -LiteralPath $path -Destination $backup'));
  assert.ok(!f.includes("throw 'FOLDER_SHORTCUT_EXISTS'"));
});
test('finished startup and loader retain the old Documents kit lookup',()=>{
  const native=read('VisualLauncher.cs'), loader=read('visual/source/setup-exe/setup.ps1');
  assert.ok(native.includes('internal static bool KitMissing('),'actual startup decision reached');
  assert.match(native,/Path.Combine\(documents, "Financial Brain", "kit-" \+ digest\)/);
  assert.match(native,/KitMissing\(local, Environment.GetFolderPath\(Environment.SpecialFolder.MyDocuments\),/);
  assert.ok(loader.includes("Get-VisualEngineScript (Join-Path $kit 'steps.ps1')"),'finished loader reached');
  assert.match(loader,/if \(-not \(Test-Path -LiteralPath \$kit\)\) \{[\s\S]*GetFolderPath\('MyDocuments'\)/);
});
