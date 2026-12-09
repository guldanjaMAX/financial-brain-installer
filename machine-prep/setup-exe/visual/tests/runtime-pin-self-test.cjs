'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const visual=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(visual,name),'utf8');
const pin=JSON.parse(fs.readFileSync(path.join(visual,'../runtime-package-pin.json')));
test('Setup pin, build tag and embedded engine identify one combined runtime',()=>{
 const engine=fs.readFileSync(path.join(visual,'../setup.ps1'),'utf8');
 assert.equal(pin.package_version,'0.4.36');assert.equal(pin.build_tag,'integ2-1203');
 assert.equal(pin.kit_filename,'brain-installer-0.4.36.tgz');
 assert.ok(engine.includes("$script:RuntimePackageSha256 = '"+pin.sha256+"'"));
 assert.ok(engine.includes('$script:RuntimePackageBytes = '+pin.bytes));
 require('./engine-identity-contract.cjs').assertEngineIdentity(engine,read('source/setup-exe/engine/setup.ps1'),visual);
 const guard=engine.slice(engine.indexOf('function Assert-SetupRuntimeArchive'),engine.indexOf('function Get-ClientBundle'));
 assert.ok(guard.startsWith('function Assert-SetupRuntimeArchive'),'actual runtime verification decision reached');
 for(const code of ['RUNTIME_PACKAGE_MISSING','RUNTIME_PACKAGE_SIZE','RUNTIME_PACKAGE_HASH'])assert.ok(guard.includes(code));
 assert.ok(engine.includes('Assert-SetupRuntimeArchive $fresh'));
 assert.ok(read('source/setup-exe/setup.ps1').includes('Assert-SetupRuntimeArchive $script:Run'));
});
test('TEST overlay binds generated script bytes and all five exact engine hooks',()=>{
 const maker=read('../make-test-bundle.mjs'),build=read('source/setup-exe/build.ps1');
 assert.match(read('source/setup-exe/make-test-bundle.mjs'), /import.*makeTestBundle.*from/);
 assert.match(build,/BUILD_TEST_SCRIPT_PIN/);
 assert.match(build,/BUILD_TEST_OVERLAY_HOOK_SET/);
 for(const id of ['test-bundle-sha','test-bundle-bytes','test-runtime-sha','test-runtime-bytes','test-bundle-source'])assert.ok(build.includes(id));
 assert.ok(maker.includes("generatedSha256:{'start.ps1':sha(rendered.bytes)}"));
 assert.match(maker,/hook\('runtime-sha', runtimeShaLine/);
 assert.match(maker,/hook\('runtime-bytes', runtimeBytesLine/);
 assert.match(build,/if \(\$added -ne 5\) \{ throw 'BUILD_TEST_OVERLAY_COUNT' \}/);
 const map=JSON.parse(read('ci/copy-map.json')).files;
 for(const file of ['runtime-pin-self-test.cjs','runtime-pin-native-self-test.ps1'])assert.ok(map.some(row=>row.source.endsWith('/'+file)));
 assert.ok(read('tests/engine-visual-self-test.ps1').includes('tests/runtime-pin-native-self-test.ps1'));
});
test('exact supplied runtime candidate matches the enforced package pin',{skip:!process.env.RUNTIME_ARCHIVE&&'set RUNTIME_ARCHIVE'},()=>{
 const candidate=JSON.parse(read('candidate-pins.json'));
 const bytes=fs.readFileSync(process.env.RUNTIME_ARCHIVE);
 assert.equal(bytes.length,candidate.package_bytes);
 assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),candidate.package_sha256);
});
