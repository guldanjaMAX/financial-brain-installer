'use strict';
// Source probes only. Native execution is covered by consolehelp-native-self-test.ps1.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const visual=process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname,'..');
const kit=process.env.RESUME_SOURCES_KIT || path.join(visual,'tests/fixtures/engine');
const resolve=(file)=>file.startsWith('kit/') ? path.join(kit,file.slice(4)) : path.join(path.dirname(visual),file.slice('onewin18k-src/'.length));
const source=(file)=>fs.readFileSync(resolve(file),'utf8');
const body=(text,name)=>{const start=text.indexOf('function '+name);assert.ok(start>=0,'reached '+name);const end=text.indexOf('\nfunction ',start+1);return text.slice(start,end<0?undefined:end);};
test('health polling explicitly hides its Node launch and retains its result',()=>{
 const steps=source('kit/steps.ps1'); const fn=body(steps,'Invoke-HealthCommand');
 assert.match(fn,/New-SetupReadOnlyStartInfo \$arguments/);
 const start=body(steps,'New-SetupReadOnlyStartInfo');
 assert.match(start,/CreateNoWindow=\$true/);assert.match(start,/UseShellExecute=\$false/);
 assert.match(start,/FileName=\$script:Node/);assert.match(start,/StandardOutputEncoding=\[Console\]::OutputEncoding/);assert.match(start,/ConvertTo-FirstFilesNativeArgument/);
 assert.match(fn,/HealthExit=\$child.ExitCode/);assert.match(fn,/HealthExit -eq 0/);
 assert.match(fn,/CopyToAsync/);assert.match(fn,/WaitForExit/);
});
test('help notes use one local app-data root and six bounded names',()=>{
 for(const file of ['onewin18k-src/setup.ps1','kit/start.ps1']){
  const text=source(file), folders=body(text,'Get-HelpNoteFolders');
  assert.match(folders,/LOCALAPPDATA 'FinancialBrain\\help'/);
  assert.doesNotMatch(folders,/Desktop|MyDocuments/);
  assert.doesNotMatch(text,/Installer note: SEND-TO-INSTALLER.txt could not be saved/);
  const save=body(text,'Save-VisibleHelpNote');
  assert.match(save,/Financial Brain help note.txt/);assert.match(save,/\$slot=5/);
  assert.match(save,/Assert-(Plain|Local)Path \$backup/);
  assert.doesNotMatch(save,/Guid|Remove-Item|File\]::Delete/);
 }
});
test('launcher help work stays in local app-data',()=>{
 for(const file of ['onewin18k-src/FinancialBrainSetup.cs','onewin18k-src/visual/source/setup-exe/FinancialBrainSetup.cs']){
  const text=source(file);assert.match(text,/SpecialFolder.LocalApplicationData\), "FinancialBrain", "help"/);
  assert.doesNotMatch(text,/SpecialFolder.Desktop/);
 }
});
test('kit shortcuts only use Start menu, and files folder uses Documents',()=>{
 const start=source('kit/start.ps1');assert.doesNotMatch(start,/GetFolderPath\('DesktopDirectory'\)/);
 assert.match(body(start,'Write-SetupShortcut'),/Get-StartMenuFolder/);
 assert.match(body(start,'Write-FolderShortcut'),/Get-StartMenuFolder/);
 assert.match(body(start,'Write-FolderShortcut'),/Get-OwnerFilesFolder/);
 assert.match(body(start,'Get-OwnerFilesFolder'),/MyDocuments/);
 assert.match(body(start,'Get-OwnerFilesFolder'),/'Financial Brain'/);
});
test('Open folder has a fixed local host destination and a visible button',()=>{
 const ui=source('onewin18k-src/visual/ui/index.html');assert.doesNotMatch(ui,/data-action="setup-open-folder"/,'18q item 11: not in the header');
 assert.match(source('onewin18k-src/visual/ui/setup-forms.js'),/data-action="setup-open-folder">Open Setup folder<\/button>/,'18q item 11: inside Get help');
 const host=source('onewin18k-src/visual/source/setup-exe/VisualHost.cs');
 assert.match(host,/case "setup-open-folder":/);assert.match(host,/SpecialFolder.MyDocuments\), "Financial Brain"/);
 assert.match(source('onewin18k-src/visual/ui/app.js'),/postMessage\(\{ type: 'setup-open-folder' \}\)/);
});
test('ConPTY keeps the pseudo-console attribute and original startup flags',()=>{
 const conpty=source('onewin18k-src/visual/source/setup-exe/ConPtyEngine.cs');
 assert.match(conpty,/CreatePseudoConsole/);
 assert.match(conpty,/ExtendedStartupInfoPresent \| CreateUnicodeEnvironment \| CreateSuspended/);
 assert.match(conpty,/PseudoConsoleAttribute, pseudoConsole/);
});
test('launcher uses the same bounded note names, without duplicate help copies',()=>{
 const text=source('onewin18k-src/FinancialBrainSetup.cs');
 assert.match(text,/private static string SaveHelpNote\(/);
 assert.match(text,/Financial Brain help note.txt/);
 assert.match(text,/slot = 5/);
 assert.doesNotMatch(text,/Path.Combine\(work, "SEND-TO-INSTALLER.txt"\)/);
});
test('Open folder click executes the real page handler with one fixed message',()=>{
 const app=require(path.join(visual,'ui/app.js'));
 function exercise(boot,disabled=false){
  const sent=[],nodes=new Map(),listeners=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,{addEventListener(){},querySelectorAll(){return [];}});return nodes.get(id);};
  const document={getElementById:get,addEventListener(type,fn){listeners.set(type,fn);}};
  const webview={addEventListener(){},postMessage(message){sent.push(message);}};
  app.bindPage({document,webview,forms:{initial:()=>({boot})},crypto:{},clock:()=>0,interval(){}});
  const click=listeners.get('click');assert.equal(typeof click,'function','real click decision reached');
  click({target:{closest:()=>({type:'button',disabled,dataset:{action:'setup-open-folder'}})}});
  return sent;
 }
 assert.deepEqual(exercise({run:'fixture'}),[{type:'setup-open-folder'}]);
 assert.deepEqual(exercise(null),[]);
 assert.deepEqual(exercise({run:'fixture'},true),[]);
});
test('the plan query reached by visual Finish uses a hidden captured launch',()=>{
 const steps=source('kit/steps.ps1'),plan=body(steps,'Get-ProductPlan');
 assert.match(plan,/Invoke-SetupCapturedNode @\(\$script:Brain,'technician',\$script:Manifest,'--intent',\$Intent,'--json'\)/);
 const capture=body(steps,'Invoke-SetupCapturedNode');
 assert.match(capture,/New-SetupReadOnlyStartInfo \$Arguments/);
 assert.match(capture,/StandardOutput.ReadToEndAsync/);
 assert.match(capture,/StandardError.BaseStream.CopyToAsync/);
 assert.match(capture,/LASTEXITCODE=\$child.ExitCode/);
 assert.match(plan,/NativeExit = \$global:LASTEXITCODE/);
 assert.match(plan,/if \(\$global:LASTEXITCODE -ne 0\) \{ throw 'PLAN_FAILED' \}/);
});
test('visual compatibility launcher preserves its conditional LegacyProgram entry point',()=>{
 const text=source('onewin18k-src/visual/source/setup-exe/FinancialBrainSetup.cs');
 assert.match(text,/#if TEXT_ONLY[\s\S]*internal static class LegacyProgram/);
 assert.match(text,/internal static int Run\(\)/);assert.match(text,/#endif/);
 assert.doesNotMatch(text,/AssemblyVersion|static class Program\b/);
});
test('a standalone kit exposes verified setup sources in Documents, without runtime data',()=>{
 const start=source('kit/start.ps1'),copy=body(start,'Save-OwnerSetupFiles');
 assert.match(copy,/Test-ClientFiles \$source/);
 assert.match(copy,/Get-OwnerFilesFolder/);
 assert.match(copy,/foreach \(\$name in \(@\(\$script:Payload\) \+ @\('SHA256SUMS'\)\)\)/);
 assert.match(copy,/Test-ClientFiles \$destination/);
 assert.doesNotMatch(copy,/Copy-Item[^\n]+-Recurse/);
 assert.match(body(start,'Write-FolderShortcut'),/Save-OwnerSetupFiles/);
});
