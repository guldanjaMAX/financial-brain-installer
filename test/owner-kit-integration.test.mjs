import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
const visual=new URL('../machine-prep/setup-exe/visual/',import.meta.url);
const read=name=>readFileSync(new URL(name,visual),'utf8');
const kit=process.env.OWNER_KIT_ZIP;
test('CLI file URL conversions preserve drive letters and escaped path bytes',()=>{
 const windows='C:\\synthetic space\\percent % #\\cli.mjs';
 assert.equal(fileURLToPath(pathToFileURL(windows,{windows:true}),{windows:true}),windows);
 const native=join(tmpdir(),'synthetic space % #','cli.mjs');
 assert.equal(fileURLToPath(pathToFileURL(native)),native);
});
test('all seven candidate assembly decisions bind the rebuilt C9 kit',()=>{
 const engine=read('source/setup-exe/engine/setup.ps1'),smoke=read('source/setup-exe/setup-exe-smoke.ps1'),setup=read('source/setup-exe/setup.ps1');
 assert.ok(engine.includes("financial-brain-0.4.46-33335419ea14bb58.zip"));
 assert.ok(engine.includes("$script:RuntimePackageFilename = 'brain-installer-0.4.46.tgz'"));
 assert.ok(engine.includes("$script:RuntimeBuildTag = '5421b6f077d43f66df433eee0bb308aa12d26377'"));
 assert.ok(smoke.includes("$archive = Join-Path $SmokeRun 'brain-installer-0.4.46.tgz'"));
 assert.ok(smoke.includes("$version[0] -ceq '0.4.46'"));
 assert.ok(smoke.includes('archive check=1520 files; extracted required paths; package version=0.4.46'));
 assert.ok(setup.includes('(Join-Path $script:Run $script:RuntimePackageFilename)'));
});
test('real candidate CLI verifies kit bytes and rejects tampering after a reached green readback', {skip:!kit},()=>{
 const cli=fileURLToPath(new URL('ci/candidate-pins.cjs',visual));
 const run=file=>spawnSync(process.execPath,[cli,'--check-engine','--kit-zip',file],{encoding:'utf8'});
 const good=run(kit);assert.equal(good.status,0,good.stderr);
 const plan=JSON.parse(good.stdout);assert.equal(plan.artifactBytesVerified,true);assert.equal(plan.buildReady,true);
 assert.equal(plan.verifiedHooks,60);assert.equal(plan.packageFileCount,1520);
 const dir=mkdtempSync(join(tmpdir(),'owner-kit-integrity-'));
 try{
  const bytes=readFileSync(kit);bytes[100]^=1;const file=join(dir,'damaged.zip');writeFileSync(file,bytes);
  const bad=run(file);assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stderr).code,'CANDIDATE_KIT_PIN');
  assert.equal(run(kit).status,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('native source guard binds the candidate separately from the working text engine',()=>{
 const source=read('source/setup-exe/engine-source.ps1');
 assert.ok(source.includes('owner-kit-pins.json'));
 assert.ok(source.includes('legacy_setup_sha256'));
 assert.ok(source.includes('setup_sha256'));
 assert.ok(source.includes('return $embedded'));
});
test('the existing TEST derivative CLI consumes the C9 OWNER source and pins', {skip:!kit},()=>{
 const dir=mkdtempSync(join(tmpdir(),'owner-kit-test-derivative-'));
 try{
  const cli=fileURLToPath(new URL('../make-test-bundle.mjs',visual));
  const child=spawnSync(process.execPath,[cli,'--setup-source',fileURLToPath(new URL('../',visual)),
   '--owner-zip',kit,'--test-archive',process.env.OWNER_KIT_ARCHIVE,'--test-identity',process.env.OWNER_KIT_IDENTITY,'--out',join(dir,'derivative')],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  const receipt=JSON.parse(readFileSync(join(dir,'derivative/test-bundle.json')));
  assert.equal(receipt.verifiedHooks,60);assert.equal(receipt.testPackageFiles,1520);
  assert.equal(receipt.ownerZipSha256,'33335419ea14bb580e53e1512f80f1fcfc77c22ee51db13c537aba064dedf87e');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
