'use strict';
// Source-pin probe; no PowerShell, browser, credentials or network is started.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
const {spawnSync}=require('node:child_process');
const policy=()=>require('../ci/candidate-pins.cjs');
const flow=()=>JSON.parse(read('ui/flow.json'));
test('the visual flow identifies Setup 0.4.48.12 and runtime package 0.4.48',()=>{
 const flow=JSON.parse(read('ui/flow.json'));
 assert.equal(flow.version,'0.4.48.12');assert.equal(flow.packageVersion,'0.4.48');
});
test('the actual shared builder policy accepts every reviewed 0.4.48 pin',()=>{
 const {reviewed,validateCandidate}=policy();
 const accepted=validateCandidate(flow(),reviewed);
 assert.equal(accepted.package_sha256,'709b306542a5f2156221fc179d297e2f16c57ddf2536701497e3ac18ff04a6cf');
 assert.equal(accepted.package_bytes,10049456);
 assert.equal(accepted.identity_sha256,'054bb3c6764be4be2032cb0ddb13b1a90cd3a6df293e8ffa26088c4d838c2cd0');
 assert.equal(accepted.identity_bytes,531);
 assert.equal(accepted.source_sha,'80c55c1230b2f7b44e4376b28bbc225c1dc83716');
});
for(const [field,value] of [['version','0.4.36.2'],['packageVersion','0.4.36']]){
 test('the real policy rejects the old flow '+field+' after an accepted 0.4.48 control',()=>{
  const {validateCandidate}=policy();let decisions=0;
  const decide=value=>{decisions++;return validateCandidate(value);};
  assert.equal(decide(flow()).package_version,'0.4.48');
  assert.throws(()=>decide({...flow(),[field]:value}),{code:'SIGN_VERSION_INVALID'});
  assert.equal(decisions,2);assert.equal(decide(flow()).setup_version,'0.4.48.12');
 });
}
for(const [field,value] of [
 ['schema',2],['setup_version','0.4.36.2'],['candidate_filename','FinancialBrainSetup-Visual-0.4.36.exe'],
 ['package_version','0.4.36'],['package_filename','brain-installer-0.4.36.tgz'],
 ['package_sha256','47415a02f696bc33f6abf934f539471abdfbe600ccf0ff3b1c74a464b475ca69'],
 ['package_bytes',8603023],['identity_filename','brain-installer-0.4.36-runtime-identity.json'],
 ['identity_sha256','0'.repeat(64)],['identity_bytes',532],['source_sha','0'.repeat(40)],
]){
 test('the real builder policy rejects a changed '+field+' with green controls',()=>{
  const {reviewed,validateCandidate}=policy();let decisions=0;
  const decide=pins=>{decisions++;return validateCandidate(flow(),pins);};
  assert.deepEqual(decide({...reviewed}),reviewed);
  assert.throws(()=>decide({...reviewed,[field]:value}),{code:'CANDIDATE_PIN_'+field.toUpperCase()});
  assert.equal(decisions,2);assert.deepEqual(decide({...reviewed}),reviewed);
 });
}
test('missing and extra pin fields cannot bypass exact reviewed identity',()=>{
 const {reviewed,validateCandidate}=policy();assert.deepEqual(validateCandidate(flow(),reviewed),reviewed);
 const missing={...reviewed};delete missing.source_sha;
 for(const pins of [missing,{...reviewed,extra:true}])assert.throws(()=>validateCandidate(flow(),pins),{code:'CANDIDATE_PIN_FIELDS'});
});
test('the builder plan executes the shared CLI and reports the repinned engine and requires local artifact readback',()=>{
 const cli=spawnSync(process.execPath,[path.join(root,'ci/candidate-pins.cjs'),'--plan'],{encoding:'utf8'});
 assert.equal(cli.status,0);const plan=JSON.parse(cli.stdout);
 assert.equal(plan.mode,'read_only_plan');assert.equal(plan.pinsAccepted,true);
 assert.equal(plan.pins.setup_version,'0.4.48.12');assert.equal(plan.artifactBytesVerified,false);
 assert.equal(plan.buildReady,false);assert.equal(plan.engineRuntimeMatches,true);
 assert.deepEqual(plan.blockers,['CANDIDATE_BUNDLE_AND_IDENTITY_READBACK_REQUIRED']);
 const build=spawnSync(process.execPath,[path.join(root,'ci/candidate-pins.cjs'),'--check-engine'],{encoding:'utf8'});
 assert.equal(build.status,1);assert.equal(JSON.parse(build.stderr).code,'CANDIDATE_BUNDLE_AND_IDENTITY_READBACK_REQUIRED');
});
test('the real CLI refuses the old flow after reaching pin validation',()=>{
 const dir=fs.mkdtempSync(path.join(process.env.TMPDIR||require('node:os').tmpdir(),'routea-pins-'));
 try{
  const file=path.join(dir,'flow.json');fs.writeFileSync(file,JSON.stringify({...flow(),version:'0.4.36.2',packageVersion:'0.4.36'}));
  const cli=spawnSync(process.execPath,[path.join(root,'ci/candidate-pins.cjs'),'--plan','--flow',file],{encoding:'utf8'});
  assert.equal(cli.status,1);assert.equal(JSON.parse(cli.stderr).code,'SIGN_VERSION_INVALID');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('editing only three runtime lines cannot manufacture ZIP and identity readback',()=>{
 const {reviewed,planCandidate,engineRuntimeMatches}=policy();
 const engine=["$script:RuntimePackageFilename = '"+reviewed.package_filename+"'",
  "$script:RuntimePackageSha256 = '"+reviewed.package_sha256+"'",'$script:RuntimePackageBytes = '+reviewed.package_bytes].join('\n');
 assert.equal(engineRuntimeMatches(engine,reviewed),true);
 const plan=planCandidate(flow(),reviewed,engine);assert.equal(plan.engineRuntimeMatches,true);
 assert.equal(plan.buildReady,false);assert.deepEqual(plan.blockers,['CANDIDATE_BUNDLE_AND_IDENTITY_READBACK_REQUIRED']);
 assert.equal(engineRuntimeMatches(engine+'\n'+engine,reviewed),false);
 assert.equal(engineRuntimeMatches('#'+engine.replaceAll('\n','\n#'),reviewed),false);
});
test('all new build entrypoints reach the shared pin gate before preparing an SDK or compiling',()=>{
 for(const file of ['ci/build-signed-candidate.ps1','source/setup-exe/build.ps1']){
  const source=read(file),gate=source.indexOf('--check-engine');
  assert.ok(gate>=0);assert.ok(gate<source.indexOf('prepare-webview-sdk.ps1')||!source.includes('prepare-webview-sdk.ps1'));
  assert.ok(gate<source.indexOf('Assert-VisualEngineSource')||!source.includes('Assert-VisualEngineSource'));
 }
});
test('all seven live legacy build inputs and the complete text signing prefix stay byte-identical',()=>{
 const pinned=require('./fixtures/routea-legacy-pins1209.json'),crypto=require('node:crypto');
 const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');let reached=0;
 for(const [file,expected] of Object.entries(pinned.files)){
  assert.equal(hash(fs.readFileSync(path.join(root,file))),expected,file);reached++;
 }
 assert.equal(reached,7,'seven actual legacy files hashed');
 const workflow=fs.readFileSync(path.resolve(root,'../../../.github/workflows/setup-exe-signing.yml'),'utf8');
 assert.equal(hash(workflow.split('  windows-sign-visual:')[0]),pinned.text_signing_prefix_sha256);
});
test('the candidate builder no longer accepts only the legacy package',()=>{
 const builder=read('ci/build-signed-candidate.ps1');
 assert.ok(builder.includes("$flow=Get-Content"),'actual builder flow decision reached');
 assert.ok(!builder.includes("$flow.packageVersion -cne '0.4.36'"));
 assert.ok(builder.includes('candidate-pins.cjs'),'same policy must power the cross-platform plan');
});
test('the visual native manifest identifies the four-part Setup candidate',()=>{
 const manifest=read('source/setup-exe/app.manifest');
 assert.match(manifest,/<assemblyIdentity version="0\.4\.48\.12"/);
});
test('the new visual bootstrap receipt and native fixture bind the 0.4.48 package',()=>{
 assert.ok(read('source/setup-exe/SetupClaudeProcess.cs').includes('Equals(Field(Object(value, "release"), "version"), SetupClientLayout.RuntimeVersion)'));
 const layout=read('source/setup-exe/SetupHelp.cs').match(/internal static class SetupClientLayout\s*\{([\s\S]*?)\}/)[1];
 assert.deepEqual([...layout.matchAll(/RuntimeVersion = "([^"]+)"/g)].map(match=>match[1]),['0.4.48','0.4.48']);
 assert.ok(read('tests/claude-live-self-test.ps1').includes("release: { version: '0.4.48' }"));
});
test('all visual artifact consumers use the new candidate without renaming the legacy text artifact',()=>{
 for(const file of ['ci/build-signed-candidate.ps1','ci/prepare-signed-smoke.ps1','ci/signed-smoke.ps1','ci/signed-candidate-policy.ps1','source/setup-exe/setup-exe-smoke.ps1']){
  const source=read(file);assert.ok(source.includes('FinancialBrainSetup-Visual-0.4.48.12.exe'),file);
 }
 const workflow=fs.readFileSync(path.resolve(root,'../../../.github/workflows/setup-exe-signing.yml'),'utf8');
 assert.ok(workflow.split('  windows-sign-visual:')[0].includes('FinancialBrainSetup-0.4.36.exe'));
 const visualJob=workflow.split('  windows-sign-visual:')[1].split('  fresh-windows-visual:')[0];
 assert.equal(visualJob.match(/FinancialBrainSetup-Visual-0\.4\.48\.12\.exe/g)?.length,7);
 const verifyKit=visualJob.indexOf('get-owner-kit.ps1');
 const build=visualJob.indexOf('-OwnerKitZip $ownerKit');
 assert.ok(verifyKit>=0 && build>verifyKit,'the signing runner supplies the verified owner kit before Azure login');
});
test('the ordinary Windows CI builds both compatibility variants with the verified owner kit',()=>{
 const workflow=fs.readFileSync(path.resolve(root,'../../../.github/workflows/visual-installer-ci.yml'),'utf8');
 const verifyKit=workflow.indexOf('get-owner-kit.ps1');
 const coordinator=workflow.indexOf('run-windows-ci.ps1');
 assert.ok(verifyKit>=0 && coordinator>verifyKit && workflow.includes('-OwnerKitZip $ownerKit'));
 const script=read('ci/run-windows-ci.ps1');
 const buildLines=script.split('\n').filter(line=>line.includes("'source/setup-exe/build.ps1'"));
 assert.equal(buildLines.length,2);
 assert.ok(buildLines.every(line=>line.includes("'-OwnerKitZip',$OwnerKitZip")));
});
