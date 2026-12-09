'use strict';
// Offline production-renderer and pinned source contract checks. No engine, browser or subprocess.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const ui=require(path.join(root,'ui/app.js')),flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const states=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
let passed=0,failed=0,decisions=0;
function test(name,fn){try{fn();passed++;console.log('PASS '+name);}catch(e){failed++;console.log('FAIL '+name+': '+e.message.split('\n')[0]);}}
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const engineSource=name=>name==='setup.ps1'?path.join(root,'source/setup-exe/engine/setup.ps1'):path.join(root,'tests/fixtures/engine/'+name);
const event=(id,seq=1,completed=flow.screens[id]?.previewCompleted)=>{const s=flow.screens[id];return {protocol:1,seq,id:'fixture-'+seq,step:id,phase:s.phase,minutes:s.minutes,state:s.state,message:s.message,completed,actions:s.actions};};
test('real one-folder choice is routed to the trusted choices form',()=>{
 assert.equal(flow.solo.choices.actor,'ordinary');
 assert.match(read('ui/setup-forms.js'),/Choose one folder, including subfolders/);
 assert.match(read('source/setup-exe/VisualHost.cs'),/new NativeFolderPanel/);
});
test('Cloudflare handoff represents an explicit account decision without inferring sign-in',()=>{
 assert.equal(flow.solo['cloudflare.account'].actor,'client');
 assert.equal(flow.solo['cloudflare.paid'].actor,'client');
 assert.doesNotMatch(flow.solo['cloudflare-open'].now,/signed in successfully|account verified/i);
});
test('the real first-check wait is calm and bounded at fifteen minutes',()=>{
 const screen=flow.solo['first-files'];assert.equal(screen.time,'Up to 15 minutes');
 assert.match(screen.now,/Nothing to do right now/);assert.ok(flow.engineEmits.includes('first-check-wait'));
 assert.match(fs.readFileSync(engineSource('steps.ps1'),'utf8'),/deadline = .* \+ 900/);
});
test('solo stopped presentations expose in-window help',()=>{
 const forms=read('ui/setup-forms.js');
 for(const key of ['paused','plan-stop','first-files-stop','native-recovery','provider-paused']) assert.ok(flow.solo[key]);
 assert.match(forms,/Open help note/);assert.match(forms,/Not sent/);
});
test('native runtime absence, startup timeout and engine exit include a recovery explanation',()=>{
 const recovery=read('source/setup-exe/NativeRecovery.cs');
 for(const key of ['runtime-missing','startup-timeout','engine-exited']) assert.ok(recovery.includes(key));
 assert.match(recovery,/Send help note/);assert.match(recovery,/Reply address/);
});
test('post-host failure stays with the native recovery owner',()=>{
 const s=read('source/setup-exe/VisualLauncher.cs');assert.match(s,/ownsWindow \? 1 : NativeRecovery.ShowInitial/);
 const host=read('source/setup-exe/VisualHost.cs');assert.match(host,/NativeRecovery.AttachTo\(this, reason/);
 assert.doesNotMatch(host,/RunTextFallback|LegacyProgram/);
});
test('complete setup stays distinct from source loading',()=>{const s=flow.screens['launcher-done'];assert.equal(s.requiresAllCompleted,true);assert.match(s.title,/records/i);assert.match(s.message,/still/i);assert.equal(flow.screens.done.support,'pending-product-hook');assert.ok(!flow.engineEmits.includes('done'));});
test('real path uses the production sequence and completion reducer',()=>{let current=null;const arms=[['welcome',[]],['node',[]],['git',[]],['tool-claude',[]],['kit',['tools']],['kit',['tools','kit']],['folder',['tools','kit']],['cloudflare',['tools','kit']],['create',['tools','kit']],['first-check-wait',['tools','kit']],['check',['tools','kit','create']],['google',['tools','kit','create']],['google-wait',['tools','kit','create']],['google',['tools','kit','create','google']],['connect-claude',['tools','kit','create','google']],['connect-claude',['tools','kit','create','google','claude']],['launcher-done',['tools','kit','create','google','claude']]];for(const [i,[id,done]] of arms.entries()){const e=event(id,i+1,done);decisions++;assert.equal(ui.validate(flow,e),true,id);assert.equal(ui.reduce(flow,current,e),e,id);current=e;}assert.equal(current.step,'launcher-done');assert.equal(decisions,arms.length);});
test('premature success reaches validation and stays on the preceding screen',()=>{const good=event('connect-claude',1,['tools','kit','create','google']);assert.equal(ui.reduce(flow,null,good),good);const complete=event('launcher-done',2,['tools','kit','create','google','claude']);assert.equal(ui.reduce(flow,good,complete),complete);let rejected=0;for(const stage of flow.steps){const partial={...complete,completed:complete.completed.filter(x=>x!==stage.id)};rejected++;assert.equal(ui.validate(flow,partial),false);assert.equal(ui.reduce(flow,good,partial),good);}assert.equal(rejected,5);});
test('every new screen has a valid independent render fixture',()=>{assert.equal(states.length,Object.keys(flow.screens).length);for(const id of ['folder','cloudflare','first-check-wait']){const e=states.find(e=>e.step===id);assert.ok(e);assert.equal(ui.validate(flow,e),true);assert.ok(ui.render(flow,e).includes('screen-title'));}});
test('the adapter pins all three joined engine sources',()=>{const plan=JSON.parse(read('source/setup-exe/engine-hooks.json'));assert.deepEqual(Object.keys(plan.files).sort(),['setup.ps1','start.ps1','steps.ps1']);for(const [name,spec] of Object.entries(plan.files)){const rel=name==='setup.ps1'?'setup-exe/setup.ps1':name;const bytes=fs.readFileSync(engineSource(name));assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),spec.sha256);const copy=fs.readFileSync(path.join(root,name==='setup.ps1'?'source/setup-exe/engine/setup.ps1':'tests/fixtures/engine/'+name));assert.equal(crypto.createHash('sha256').update(copy).digest('hex'),spec.sha256);}});
test('Git checkout preserves exact engine bytes and source drift still fails the pin',()=>{const attrs=read('.gitattributes');let reached=0;for(const rel of ['source/setup-exe/engine/setup.ps1','tests/fixtures/engine/start.ps1','tests/fixtures/engine/steps.ps1']){assert.ok(attrs.split('\n').includes(rel+' -text whitespace=blank-at-eol,blank-at-eof,space-before-tab,cr-at-eol'),rel);const bytes=fs.readFileSync(path.join(root,rel));const alternate=Buffer.from(bytes.toString().includes('\r\n')?bytes.toString().replace(/\r\n/g,'\n'):bytes.toString().replace(/\n/g,'\r\n'));reached++;assert.notEqual(crypto.createHash('sha256').update(alternate).digest('hex'),crypto.createHash('sha256').update(bytes).digest('hex'));}assert.equal(reached,3);});
test('all plan anchors occur exactly as reviewed, and additive hooks are reversible',()=>{const plan=JSON.parse(read('source/setup-exe/engine-hooks.json'));let anchors=0;for(const [name,spec] of Object.entries(plan.files)){let source=fs.readFileSync(engineSource(name),'utf8').replace(/\r\n/g,'\n');const original=source;const undo=[];for(const h of spec.hooks){const hits=source.split(h.anchor).length-1;assert.equal(hits,h.count||1,name+': '+h.id);assert.ok(hits>0);const replacement=h.kind==='before'?h.code+'\n'+h.anchor:h.kind==='after'?h.anchor+'\n'+h.code:h.code;source=source.split(h.anchor).join(replacement);undo.unshift([replacement,h.anchor]);anchors++;}for(const [from,to] of undo)source=source.split(from).join(to);assert.equal(source,original,name);}assert.ok(anchors>=14);});
test('adapter preserves original approvals, first-files deadline and command arguments',()=>{
 const plan=JSON.parse(read('source/setup-exe/engine-hooks.json'));
 const consoleGuards={
  tools:{anchor:'    Write-Host $Line',code:'    if ($env:BRAIN_SETUP_SESSION) { Write-VisualToolStage $Stage } else { Write-Host $Line }'},
  'git-location':{anchor:"    Write-Host ('Git found: '+$script:GitLocation+'.')",
   code:"    if (-not $env:BRAIN_SETUP_SESSION) { Write-Host ('Git found: '+$script:GitLocation+'.') }"},
 };
 for(const spec of Object.values(plan.files)) for(const hook of spec.hooks){
  if(hook.kind==='forward'){
   if(Object.hasOwn(consoleGuards,hook.id)) {
    assert.equal(hook.anchor,consoleGuards[hook.id].anchor);
    assert.equal(hook.code,consoleGuards[hook.id].code);
    assert.equal(hook.count,1);
   } else assert.ok(['number-one-forward','numbered-resume-forward','numbered-fresh-forward','start-definitions-forward'].includes(hook.id));
  }else{
   assert.ok(['before','after'].includes(hook.kind));
   assert.doesNotMatch(hook.code,/\$(?:script:)?(?:Manifest|Run|FirstFilesRunner|deadline|arguments)\s*=|--path|--apply|Invoke-BrainCommand|Show-YesNo/);
  }
 }
});
test('visual forwarding keeps checked scripts, in-process lease and numbered arguments',()=>{
 const setup=fs.readFileSync(engineSource('setup.ps1'),'utf8'),start=fs.readFileSync(engineSource('start.ps1'),'utf8');
 assert.match(setup,/& \(Get-VisualEngineScript \$launcher\) -SetupConsent/);
 assert.match(start,/& \(Get-VisualEngineScript \$path\) -Step \$First -ClaudeModel \$ClaudeModel/);
 assert.match(start,/\$global:LASTEXITCODE=\$null/);
 assert.match(fs.readFileSync(engineSource('steps.ps1'),'utf8'),/Get-VisualEngineScript \$startPath/);
});
test('runtime adapter preserves source location and fails closed on drift before compiling',()=>{const s=read('source/setup-exe/engine-observer.ps1');assert.match(s,/Get-FileHash/);assert.match(s,/VISUAL_ENGINE_SOURCE_CHANGED/);assert.match(s,/VISUAL_ENGINE_ANCHOR_CHANGED/);assert.match(s,/Parser\]::ParseInput\(\$text,\$File/);assert.ok(s.indexOf('VISUAL_ENGINE_SOURCE_CHANGED')<s.indexOf('Parser]::ParseInput'));assert.doesNotMatch(s,/Invoke-Expression|Set-Content|WriteAllText/);});
test('live release pins retain the fixture rejection guard and unchanged text fallback',()=>{const engine=read('source/setup-exe/engine/setup.ps1');assert.match(engine,/\$script:BundleIsFixture = \$false/);assert.match(engine,/if \(\$script:BundleIsFixture\) \{ throw 'BUNDLE_FIXTURE_NOT_RELEASE' \}/);assert.match(read('source/setup-exe/build.ps1'),/\/resource:'\+\$stagedEngine\+',setup\.ps1/);assert.match(read('source/setup-exe/setup.ps1'),/FunctionsOnly/);assert.match(read('source/setup-exe/setup.ps1'),/Get-VisualEngineScript/);});
test('native CI includes the real adapter suite and refuses absent native execution',()=>{assert.match(read('tests/engine-visual-self-test.ps1'),/real-engine-self-test\.ps1/);const s=read('tests/real-engine-self-test.ps1');assert.match(s,/Get-VisualEngineScript/);assert.match(s,/Invoke-NumberedStage/);assert.match(s,/Wait-FirstFilesReady/);assert.match(s,/Stop-Launch/);assert.match(s,/FIRST_FILES_NOT_READY/);assert.match(s,/BRAIN_NO_WRANGLER_LOGIN/);});
console.log(`SUMMARY ${passed}/${passed+failed} passed; ${failed} failed`);process.exitCode=failed?1:0;
