// Offline wiring probes. Native companion runs these decisions without browsers or endpoints.
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const root=path.resolve(__dirname,'../..');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
function overlay(file){
 let text=read('visual/tests/fixtures/engine/'+file).replace(/\r\n/g,'\n');
 for(const h of JSON.parse(read('engine-hooks.json')).files[file].hooks){
  assert.equal(text.split(h.anchor).length-1,h.count||1,'real engine decision anchor: '+h.id);
  text=text.split(h.anchor).join(h.kind==='before'?h.code+'\n'+h.anchor:h.kind==='after'?h.anchor+'\n'+h.code:h.code);
 }
 return text;
}
for(const prefix of ['', 'visual/source/setup-exe/']) {
 test(prefix+'startup replaces earlier same-user product before giving up the mutex',()=>{
  const s=read(prefix+'VisualLauncher.cs');
  assert.ok(s.includes('instance = SetupLaunchLock.TryAcquire('),'real startup lease decision reached');
  assert.match(s,/SetupInstanceControl.StopEarlier/);
  assert.match(s,/internal static bool ShouldStop/);
  assert.match(s,/pid != currentPid/); assert.match(s,/sid == currentSid/);
  assert.match(s,/started < currentStarted/); assert.match(s,/OpenProcessToken/);
  assert.match(s,/Earlier Financial Brain Setup closed\./);
 });
 test(prefix+'all native selections and revalidations guard cloud roots',()=>{
  const s=read(prefix+'ProviderSurface.cs');
  const identity=s.slice(s.indexOf('private string ReadIdentity()'));
  assert.ok(identity.includes('var directory = new DirectoryInfo(Path)'),'real source identity decision reached');
  assert.match(identity,/CloudSourcePolicy.RequireSubfolder\(Path\)/);
  assert.match(s,/0x00400000/); assert.match(s,/0x00001000/); assert.match(s,/0x00040000/);
  for(const service of ['Dropbox','OneDrive','Google Drive','iCloud Drive','Box']) assert.ok(s.includes('"'+service+'"'));
 });
 test(prefix+'picker leaves cloud Documents unselected and warns before continuing',()=>{
  const s=read(prefix+'VisualHost.cs');
  const panel=s.slice(s.indexOf('internal sealed class NativeFolderPanel'));
  assert.ok(panel.includes('tree.SelectedNode = documents'),'default source decision reached');
  assert.match(panel,/CloudSourcePolicy.CanSuggestDocuments\(path\)/);
  assert.match(panel,/CloudSourcePolicy.RootMessage/);
  assert.match(panel,/CloudSourcePolicy.MostlyOnlineOnly\(folder.Path\)/);
  assert.match(panel,/Most files checked.*online-only/);
  assert.match(panel,/Finish\(folder\)/);
 });
}
test('real shortcut overlay preserves stale links and reuses same-folder links',()=>{
 const s=overlay('start.ps1'), body=s.slice(s.indexOf('function Write-FolderShortcut {'));
 assert.ok(body.includes('$existing=@('),'real shortcut decision reached');
 assert.doesNotMatch(body,/throw 'FOLDER_SHORTCUT_EXISTS'/);
 assert.match(body,/Move-Item -LiteralPath \$path -Destination \$backup/);
 assert.match(body,/Reusing the Financial Brain files shortcut\./);
 assert.match(body,/Saved the previous Financial Brain files shortcut/);
});
test('effective engine validates the chosen source again before ingestion',()=>{
 const s=overlay('steps.ps1');
 assert.ok(s.includes('function Assert-FirstFilesFolder('),'engine decision reached');
 assert.match(s,/\[CloudSourcePolicy\]::RequireSubfolder\(\$full\)/);
});
test('native regression reaches real identity, metadata, process adapter and engine decisions',()=>{
 const s=read('visual/tests/setupstart1204-native-self-test.ps1');
 for(const decision of ['FolderSelection.Select(folder,1)','FolderSelection.Select(child,1).Revalidate()',
  'real-relocated-dropbox-metadata','real-relocated-onedrive-environment',
  "Reached.Contains('first-files-folder-guard')",'SetupInstanceControl.StopEarlier(new[]{',
  'Process.GetProcessById(Int32.Parse(args[0]))','EARLIER_FIXTURE_NOT_STOPPED','EARLIER_FIXTURE_LOG_MISSING'])
  assert.ok(s.includes(decision),decision);
 const map=JSON.parse(read('visual/ci/copy-map.json')).files;
 for(const name of ['setupstart1204-self-test.cjs','setupstart1204-native-self-test.ps1'])
  assert.equal(map.filter(row=>row.source==='machine-prep/setup-exe/visual/tests/'+name).length,1);
 assert.ok(read('visual/tests/engine-visual-self-test.ps1').includes("'tests/setupstart1204-native-self-test.ps1'"));
});
test('main and visual copies ship the identical cloud and process policies',()=>{
 for(const [file,start,end] of [['ProviderSurface.cs','public static class CloudSourcePolicy',null],
  ['VisualLauncher.cs','internal static class SetupInstanceControl','internal sealed class SetupLaunchLock']]){
  const body=prefix=>{const s=read(prefix+file);const a=s.indexOf(start);assert.ok(a>0);return s.slice(a,end?s.indexOf(end,a):undefined);};
  assert.equal(body(''),body('visual/source/setup-exe/'));
 }
 const main=read('setup.ps1');
 assert.equal(main,read('engine/setup.ps1'));
 assert.equal(main,read('visual/source/setup-exe/engine/setup.ps1'));
});
