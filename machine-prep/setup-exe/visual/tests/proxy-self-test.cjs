'use strict';
// Offline contracts for the production proxy wiring. No process, socket, OS proxy lookup or browser.
const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
const helperHeader='// Process-only settings. Never persist or print a proxy address or use Windows credentials.\nusing System;\nusing System.Collections.Generic;\nusing System.Net;\nusing System.Runtime.InteropServices;\n\n';
test('PowerShell copies contain the exact shared native helper',()=>{
 const helper=helperHeader+read('source/setup-exe/SetupHelp.cs').split('// BEGIN shared Windows proxy support.\n')[1];
 let reached=0;
 for(const file of ['source/setup-exe/engine/setup.ps1','tests/fixtures/engine/start.ps1']){
  const text=read(file).replace(/\r\n/g,'\n');const code=text.split("        Add-Type -TypeDefinition @'\n")[1]?.split("'@\n")[0];
  reached++;assert.equal(code,helper,file);
 }
 assert.equal(reached,2);
});
test('every controlled HTTP path applies the prepared proxy and preserves redirect rules',()=>{
 for(const file of ['source/setup-exe/engine/setup.ps1','source/setup-exe/update.ps1']){
  const source=read(file);assert.match(source,/\$request.GetResponse\(\)/);
  assert.match(source,/\[BrainWindowsProxy\]::Apply\(\$request\)/);assert.match(source,/AllowAutoRedirect=\$false/);
 }
 const native=read('source/setup-exe/SetupHelp.cs');assert.match(native,/BrainWindowsProxy.Apply\(request\)/);
 assert.match(native,/request.UseDefaultCredentials = false/);
});
test('native launch boundary includes prepared proxy names and excludes NODE_OPTIONS',()=>{
 const source=read('source/setup-exe/ConPtyEngine.cs');assert.match(source,/NarrowEnvironment\(\)/);
 for(const name of ['BRAIN_SETUP_PROXY','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','NODE_USE_ENV_PROXY','npm_config_proxy','npm_config_https_proxy','npm_config_noproxy'])assert.ok(source.includes('"'+name+'"'));
 assert.ok(!source.includes('"NODE_OPTIONS"'));
});
test('automatic routing and authentication have typed IT recovery pages',()=>{
 const native=read('source/setup-exe/NativeRecovery.cs'),observer=read('source/setup-exe/engine-observer.ps1'),help=read('source/setup-exe/SetupHelp.cs');
 assert.match(native,/Your network needs an IT check/);assert.match(native,/NTLM\/Kerberos/);assert.match(native,/PAC or WPAD/);
 for(const check of ['proxy-auto','proxy-auth','proxy-settings']){assert.ok(observer.includes("'"+check+"'"));assert.ok(help.includes('"'+check+'"'));}
 assert.match(help,/GetLastWin32Error\(\) != 2/);assert.match(help,/var tokens = new List<string> \{ "localhost", "127.0.0.1", "\[::1\]" \}/);
});
test('all three changed engine byte pins match and every hook anchor still exists',()=>{
 const plan=JSON.parse(read('source/setup-exe/engine-hooks.json'));
 for(const [name,spec] of Object.entries(plan.files)){
  const file=name==='setup.ps1'?'source/setup-exe/engine/setup.ps1':'tests/fixtures/engine/'+name;
  const bytes=fs.readFileSync(path.join(root,file));assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),spec.sha256);
  let text=bytes.toString().replace(/\r\n/g,'\n');
  for(const hook of spec.hooks){assert.equal(text.split(hook.anchor).length-1,hook.count||1,name+' '+hook.id);const replacement=hook.kind==='before'?hook.code+'\n'+hook.anchor:hook.kind==='after'?hook.anchor+'\n'+hook.code:hook.code;text=text.split(hook.anchor).join(replacement);}
 }
});
test('direct native launches retain the original exclusion of ambient proxy and npm settings',()=>{
 const source=read('source/setup-exe/ConPtyEngine.cs');
 const method=source.slice(source.indexOf('internal static IDictionary<string, string> NarrowEnvironment()'),source.indexOf('internal static EngineSession Start('));
 assert.ok(method.includes('BaseEnvironment'),'real narrowing decision reached');
 assert.match(method,/GetEnvironmentVariable\("BRAIN_SETUP_PROXY"\) != "v1"/);
 assert.match(method,/result.Remove\(name\)/);
});
