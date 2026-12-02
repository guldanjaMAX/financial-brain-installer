'use strict';
// Offline source probes; native render/interaction checks live in recovery-pages-native-self-test.ps1.
const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
const native=read('source/setup-exe/NativeRecovery.cs'),engine=read('source/setup-exe/ConPtyEngine.cs');
test('reached native recovery path uses the approved surface, not a bare flow panel',()=>{
 const attach=native.slice(native.indexOf('internal static Control AttachPanel('),native.indexOf('internal static void EngineStopped('));
 assert.match(attach,/window.Controls.Add\((?:pageSurface|surface)\)/,'actual attach decision reached');
 assert.match(attach,/new RecoveryPagePanel/);
 for(const text of ['WELCOME BACK','TAKING A LITTLE LONGER','ONE QUICK THING','YOUR TURN','WAITING FOR YOUR CONNECTION','PAUSED'])assert.ok(native.includes(text),text);
});
test('ConPTY launch explicitly hides its window and preserves pseudo console output',()=>{
 const launch=engine.slice(engine.indexOf('private void Launch('),engine.indexOf('internal static string QuoteArgument('));
 assert.match(launch,/CreateProcessW\(executable/,'real process creation reached');
 assert.match(launch,/StartfUseShowWindow/);assert.match(launch,/ShowWindow = 0/);
 assert.match(launch,/UpdateProcThreadAttribute\(list, 0, PseudoConsoleAttribute/);
 assert.doesNotMatch(launch,/CreateNoWindow|0x08000000/,'ConPTY must retain its console');
});
test('direct noninteractive child launch policies hide consoles without dropping streams',()=>{
 for(const file of ['SetupClaudeProcess.cs','VisualLauncher.cs']){
  const text=read('source/setup-exe/'+file);assert.match(text,/Process.Start\(/);
  assert.match(text,/CreateNoWindow = true/);assert.match(text,/WindowStyle = ProcessWindowStyle.Hidden/);
 }
 const control=read('source/setup-exe/setup-control.ps1');assert.match(control,/\$startup.CreateNoWindow=\$true/);
 assert.match(control,/\$startup.WindowStyle=\[Diagnostics.ProcessWindowStyle\]::Hidden/);
 assert.match(control,/RedirectStandardOutput=\$true/);assert.match(control,/RedirectStandardError=\$true/);
});
test('browser failure reaches the shared native page while keeping trusted controls',()=>{
 const host=read('source/setup-exe/VisualHost.cs');
 assert.match(host,/if \(OpenBrowser\(\)\)/);assert.match(host,/RecoveryPage\.For\("browser-dispatch-failed"/);
 assert.match(host,/Control\("reopen"\)/);assert.match(host,/Control\("copy-link"\)/);
});
test('real web renderer shows the connection pause without an unsupported retry button',()=>{
 const forms=require(path.join(root,'ui/setup-forms.js')),flow=JSON.parse(read('ui/flow.json'));
 const state={...forms.initial(),view:'network',boot:{run:'1'.repeat(32)}};
 const html=forms.render(state,flow.solo);
 assert.match(html,/You&#39;re offline for a moment/);assert.match(html,/recovery-saved/);
 assert.match(html,/role="status"/);assert.doesNotMatch(html,/<button[^>]*class="primary/);
 assert.doesNotMatch(html,/continue on its own|nothing was lost|progress is saved/i);
});
test('real web renderer keeps existing help action and styles the unexpected pause',()=>{
 const forms=require(path.join(root,'ui/setup-forms.js')),flow=JSON.parse(read('ui/flow.json'));
 const state={...forms.initial(),view:'paused',boot:{run:'1'.repeat(32)}};
 const html=forms.render(state,flow.solo);
 assert.match(html,/Something didn&#39;t go as planned|Something didn't go as planned/);
 assert.match(html,/recovery-saved/);assert.match(html,/data-action="help-panel"/);
 assert.equal((html.match(/class="primary"/g)||[]).length,1);
});
