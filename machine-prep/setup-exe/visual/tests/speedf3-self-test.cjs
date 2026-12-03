'use strict';
// Offline contracts on the actual welcome, worker and serial decision sites.
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,'source/setup-exe',f),'utf8');
test('accepted welcome starts one owned runtime preparation before choices; stale/declined replies cannot',()=>{
 const host=read('VisualHost.cs'), onboarding=read('SetupOnboarding.cs');
 assert.ok(host.includes('onboarding.Submit(reply, Send)'), 'real approval decision reached');
 assert.match(onboarding,/internal bool Welcomed/);
 assert.match(host,/onboarding\.Submit\(reply, Send\);\s+if \(onboarding\.Welcomed\) BeginRuntimePreparation\(\)/);
 assert.match(host,/fixtureOnly \|\| runtimePreparation != null/);
 assert.match(host,/RuntimePreparation\.Start\(root, closed\.Token\)/);
 assert.match(host,/environment\["BRAIN_SETUP_RUNTIME_JOIN"\] = runtimePreparation\.JoinName/);
});
test('unfinished fetch is stopped and its entire owned tree drains before serial fallback or doctor',()=>{
 const source=read('SetupClaudeProcess.cs'), bridge=read('visual-bridge.ps1');
 assert.ok(source.includes('WarmWranglerCache'), 'existing fetch path reached');
 const worker=source.slice(source.indexOf('internal sealed class RuntimePreparation'),source.indexOf('public static class SetupClaudeProcess'));
 assert.ok(worker.includes('EngineSession.StartAttached'), 'real worker dispatch reached');
 for(const text of ['KillOwnedProcessesOnClose = true','RetainOwnedProcessExitProof = true','BelowNormalPriority = true','stop.WaitOne(0)','session.StopOwnedProcesses()','session.HasOwnedProcessesExited','joined.Set()']) assert.ok(worker.includes(text),text);
 assert.ok(worker.indexOf('joined.Set()')>worker.indexOf('while (!session.HasOwnedProcessesExited)'));
 const join=bridge.slice(bridge.indexOf('function Join-VisualRuntimePreparation'),bridge.indexOf('function Initialize-VisualWranglerCache'));
 assert.match(join,/if \(-not \$joined\.WaitOne\(0\)\) \{ \$null=\$stop\.Set\(\) \}/);
 assert.match(join,/while \(-not \$joined\.WaitOne\(250\)\)/);
 assert.match(join,/Assert-SetupControlLive/);
 assert.match(join,/return \$ready\.WaitOne\(0\)/);
 const warm=bridge.slice(bridge.indexOf('function Initialize-VisualWranglerCache'),bridge.indexOf('function Invoke-InstallerDoctor'));
 assert.match(warm,/if \(Join-VisualRuntimePreparation\) \{ return \}/);
 assert.ok(warm.includes('WarmWranglerCache($npx.Source,540000)'), 'original serial fallback remains');
 const doctor=bridge.slice(bridge.indexOf('function Invoke-InstallerDoctor'),bridge.indexOf('function Test-VisualWranglerKeyring'));
 assert.ok(doctor.indexOf('Initialize-VisualWranglerCache')<doctor.indexOf('RunInstallerToolsWithDiagnostic'));
});
test('worker waits for Node, uses the reviewed proxy, Wrangler pin and identical keyring installer',()=>{
 const entry=read('setup.ps1'), bridge=read('visual-bridge.ps1'), process=read('SetupClaudeProcess.cs');
 assert.ok(bridge.includes("'@napi-rs/keyring@1.3.0'"), 'existing pinned keyring installer reached');
 assert.match(entry,/if \(\$PrepareRuntimeOnly\)/);
 assert.match(bridge,/function Invoke-VisualRuntimePreparation/);
 const worker=bridge.slice(bridge.indexOf('function Invoke-VisualRuntimePreparation'));
 for(const text of ['Get-NodeState','WaitOne(250)','Refresh-Path','Initialize-SetupProxy','Assert-SetupProxyNode','WarmWranglerCache','Initialize-VisualWranglerKeyring']) assert.ok(worker.includes(text),text);
 assert.match(process,/wrangler@4\.131\.1 --version/);
 assert.match(process,/public static bool WarmWranglerCache/);
 assert.match(bridge,/Signal-VisualRuntimeNodeReady/);
 const hooks=JSON.parse(read('engine-hooks.json'));
 assert.ok(hooks.files['setup.ps1'].hooks.some(h=>h.code.includes('Signal-VisualRuntimeNodeReady')));
 assert.doesNotMatch(worker,/auth login|auth status|RunAs|Install-Node|Install-Git|Invoke-InstallerDoctor/);
});

// Syntax-only projection, as in the shipped orphan/retry suites. Execute the
// actual production worker body with native handles and process launch doubled.
function method(source,name) {
 const declaration=new RegExp('(?:private|internal|public) (?:async )?(?:static )?(?:Task|void|bool) '+name+'\\(').exec(source);
 const at=declaration?declaration.index:-1; assert.ok(at>=0,'production method reached '+name);
 const start=source.indexOf('{',at); let depth=1,end=start+1;
 for(;depth&&end<source.length;end++){if(source[end]==='{')depth++;if(source[end]==='}')depth--;}
 assert.equal(depth,0); return source.slice(start+1,end-1);
}
test('real one-attempt host gate also holds when launching the helper fails',()=>{
 const body=method(read('VisualHost.cs'),'BeginRuntimePreparation');
 const state={fixtureOnly:false,runtimePreparation:null,runtimePreparationAttempted:false,root:'fixture',closed:{Token:{}},
  RuntimePreparation:{Start(){state.launches++;return null;}},launches:0};
 const begin=new Function('s','with(s){'+body+'}');
 begin(state);begin(state);
 assert.equal(state.launches,1,'failed speculative launch cannot retry on a stale owner reply');
 state.fixtureOnly=true;state.runtimePreparationAttempted=false;begin(state);
 assert.equal(state.launches,1,'fixture decision reached without dispatch');
});
for(const mode of ['success','timeout','nonzero']) test('actual pinned warmup return/descendant decision: '+mode,()=>{
 let body=method(read('SetupClaudeProcess.cs'),'WarmWranglerCache');
 body=body.replace(/new Dictionary<string, string> \{ \{ "BRAIN_SETUP_WARM_NPX", npx \} \}/,'{ "BRAIN_SETUP_WARM_NPX": npx }')
  // The command now contains a retry block; braces inside C# strings are not array delimiters.
  .replace(/new\[\] \{((?:[^"}]|"(?:\\.|[^"\\])*")*)\}/g,'[$1]')
  .replace(/new EngineLaunch /g,'')
  .replace(/\b(WorkingDirectory|Environment|KillOwnedProcessesOnClose|RetainOwnedProcessExitProof) = /g,'$1: ')
  .replace(/bool timedOut =/,'let timedOut =')
  .replace(/throw new InvalidOperationException\(/g,'throw new Error(');
 let ticks=0,active=true;const log=[];
 const fake={get HasOwnedProcessesExited(){return !active;},get HasExited(){return mode==='nonzero'||!active;},ExitCode:mode==='nonzero'?1:0,
  StopOwnedProcesses(){log.push('stop');},DisposeAfterDrain(){assert.equal(active,false);log.push('drain');return {GetAwaiter:()=>({GetResult(){}})};}};
 const state={Path:{IsPathRooted:()=>true},File:{Exists:()=>true},Environment:{CurrentDirectory:'fixture'},
  EngineSession:{SystemPowerShell:'fixture',StartAttached(exe,args,launch){log.push('dispatch');assert.ok(args.at(-1).includes('wrangler@4.131.1 --version'));assert.equal(launch.RetainOwnedProcessExitProof,true);return fake;}},
  Stopwatch:{StartNew:()=>({get ElapsedMilliseconds(){return mode==='timeout'&&ticks>0?540000:0;}})},
  Thread:{Sleep(){ticks++;if(ticks>=3)active=false;}}};
 const result=new Function('s','npx','timeoutMilliseconds','with(s){'+body+'}')(state,'fixture-npx',540000);
 assert.equal(result,mode==='success');assert.equal(ticks,3,'return cannot race lingering children');
 assert.equal(log.at(-1),'drain');assert.equal(log.includes('stop'),mode!=='success');assert.equal(log[0],'dispatch');
});
for(const mode of ['success','failed-child','unfinished','cancelled','launch-failed']) test('production owned worker lifecycle: '+mode,async()=>{
 const source=read('SetupClaudeProcess.cs');
 const cls=source.slice(source.indexOf('internal sealed class RuntimePreparation'),source.indexOf('public static class SetupClaudeProcess'));
 let body=method(cls,'Run');
 body=body.replace(/EngineSession session =/,'let session =').replace(/bool verified =/,'let verified =').replace(/string script =/,'let script =')
  .replace(/new Dictionary<string, string> \{\s*\{ "BRAIN_SETUP_RUNTIME_JOIN", JoinName \}, \{ "BRAIN_SETUP_RUNTIME_ROOT", root \}\s*\}/,
    '{ "BRAIN_SETUP_RUNTIME_JOIN": JoinName, "BRAIN_SETUP_RUNTIME_ROOT": root }')
  .replace(/new\[\] \{([^}]+)\}/g,'[$1]').replace(/new EngineLaunch \{([^}]+)\}/g,(_,fields)=>'{'+fields.replace(/(\w+) = /g,'$1: ')+'}')
  .replace(/using \(cancellation.Register\(\(\) => session.StopOwnedProcesses\(\)\)\)/,'if (cancellation.Register(() => session.StopOwnedProcesses()))')
  .replace(/\.ConfigureAwait\(false\)/g,'');
 const log=[];let ticks=0,active=true,exited=mode==='failed-child',code=mode==='failed-child'?1:0;
 const fake={get HasOwnedProcessesExited(){log.push('owned-check');return !active;},get HasExited(){return exited;},get ExitCode(){assert.ok(exited);return code;},
  StopOwnedProcesses(){log.push('stop-owned');exited=true;code=125;},
  async DisposeAfterDrain(){assert.equal(active,false,'drain cannot release a live descendant');log.push('drain');}};
 const state={JoinName:'fixture',started:{TrySetResult(v){log.push('started-'+v);}},
  stop:{WaitOne(){return mode==='unfinished';}}, ready:{Set(){assert.equal(active,false);log.push('ready');}},
  joined:{Set(){assert.equal(active,false,'no fallback while a child lives');log.push('joined');}},
  Path:{Combine:(...args)=>args.join('/')},
  Task:{async Delay(){ticks++;log.push('tick');if(ticks>=2){active=false;exited=true;}}},
  EngineSession:{SystemPowerShell:'fixture-powershell',StartAttached(exe,args,launch){
   log.push('dispatch');assert.equal(args.at(-1),'-PrepareRuntimeOnly');assert.equal(launch.KillOwnedProcessesOnClose,true);
   assert.equal(launch.RetainOwnedProcessExitProof,true);assert.equal(launch.BelowNormalPriority,true);
   if(mode==='launch-failed'){active=false;throw Error('fixture-launch-failed');}return fake;}}};
 const cancellation={IsCancellationRequested:mode==='cancelled',ThrowIfCancellationRequested(){if(this.IsCancellationRequested){active=false;throw Error('cancelled');}},Register(){log.push('cancel-hook');return {};}};
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 await new AsyncFunction('s','root','cancellation','with(s){'+body+'}')(state,'fixture-root',cancellation);
 assert.equal(log.at(-1),'joined');
 assert.equal(log.includes('ready'),mode==='success');
 assert.equal(log.includes('dispatch'),mode!=='cancelled');
 if(['failed-child','unfinished'].includes(mode)) {assert.ok(log.includes('stop-owned'));assert.ok(log.indexOf('joined')>log.indexOf('drain'));assert.ok(ticks>=2);}
});
