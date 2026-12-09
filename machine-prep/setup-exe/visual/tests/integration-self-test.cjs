'use strict';
// Repository-layout contracts only. No engine, browser, CLI or subprocess starts.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),source=path.join(root,'source/setup-exe');
const read=rel=>fs.readFileSync(path.join(source,rel),'utf8');
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
let passed=0,failed=0;
function test(name,fn){try{fn();passed++;console.log('PASS '+name);}catch(error){failed++;console.log('FAIL '+name+': '+error.message.split('\n')[0].replaceAll(root,'<visual-root>'));}}
test('live Setup, embedded resource source and observer pin agree',()=>{
 const live=fs.readFileSync(path.resolve(root,'../setup.ps1')),embedded=fs.readFileSync(path.join(source,'engine/setup.ps1'));
 require('./engine-identity-contract.cjs').assertEngineIdentity(live,embedded,root);
 assert.equal(JSON.parse(read('engine-hooks.json')).files['setup.ps1'].sha256,hash(embedded));
 assert.match(live.toString(),/BundleIsFixture = \$false/);
 assert.match(live.toString(),/financial-brain-0\.4\.36-e2596377645ff17d\.zip/);
 assert.match(live.toString(),/BundleBytes = 8641295/);
 assert.match(fs.readFileSync(path.resolve(root,'../.gitattributes'),'utf8'),/^setup\.ps1 -text /m);
});
test('build stages the checked live source and readback independently requires it',()=>{
 const build=read('build.ps1'),verify=read('verify-ui-bundle.ps1'),guard=read('engine-source.ps1');
 assert.match(build,/\$liveEngine=Assert-VisualEngineSource \$PSScriptRoot/);
 assert.ok(build.indexOf('Assert-VisualEngineSource')<build.indexOf('Assert-SetupPins'));
 assert.match(build,/Copy-Item -LiteralPath \$liveEngine -Destination \$stagedEngine/);
 assert.match(build,/\/resource:'\+\$stagedEngine\+',setup\.ps1/);
 assert.match(build,/Copy-Item -LiteralPath \$stagedEngine -Destination .*engine\\setup\.ps1/);
 assert.match(verify,/\$liveEngine=Assert-VisualEngineSource \$PSScriptRoot/);
 assert.match(verify,/Get-FileHash -LiteralPath \$liveEngine/);
 for(const code of ['VISUAL_ENGINE_SOURCE_MISSING','VISUAL_ENGINE_DRIFT','VISUAL_ENGINE_PIN'])assert.ok(guard.includes(code));
 assert.match(guard,/\.\.\\\.\.\\\.\.\\setup\.ps1/);
});
test('resource readback accepts exactly the twenty-four unique built resources',()=>{
 const line=read('verify-ui-bundle.ps1').match(/^\$expected=@\((.*)\)$/m);assert.ok(line);
 const actual=[...line[1].matchAll(/'([^']+)'/g)].map(match=>match[1]);
 const expected=['anthropic-key-runner.mjs','bank-key-runner.mjs','bank-daily.mjs','ui/index.html','ui/app.css','ui/app.js','ui/setup-forms.js','ui/flow.json','setup-control.ps1','contracts/setup-control-v2.json','contracts/setup-catalog-v2.json','contracts/reference.cjs','contracts/vectors.json','setup.ps1','visual-bridge.ps1','update.ps1','engine-observer.ps1','engine-hooks.json','visual-numbered.ps1','engine/setup.ps1','VisualHost.dll','Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll'];
 assert.deepEqual(actual.sort(),expected.sort());assert.equal(new Set(actual).size,24);
});
test('product smoke checks the live engine identity rather than the visual entrypoint',()=>{
 const smoke=read('setup-exe-smoke.ps1');
 assert.match(smoke,/\$SmokeSource = Join-Path \$PSScriptRoot 'engine\\setup\.ps1'/);
 const reviewed=smoke.match(/\$reviewHash -ceq '([0-9a-f]{64})'/);assert.ok(reviewed);
 const live=read('engine/setup.ps1').replace(/\r\n/g,'\n');
 assert.equal(reviewed[1],hash(live));
 assert.match(smoke,/\[IO.File\]::ReadAllBytes\(\$SmokeSource\)/);
 assert.match(smoke,/SMOKE_EMBEDDED_BYTES/);
});
test('no sibling workspace can supply the source provenance',()=>{
 const real=fs.readFileSync(path.join(root,'tests/real-path-self-test.cjs'),'utf8');
 assert.doesNotMatch(real,/\.\.\/engine/);
 assert.match(real,/path\.join\(root,'source\/setup-exe\/engine\/setup\.ps1'\)/);
 assert.match(real,/tests\/fixtures\/engine\//);
});
test('native CI reaches the drift probe before its engine orchestration suite',()=>{
 const engine=fs.readFileSync(path.join(root,'tests/engine-visual-self-test.ps1'),'utf8');
 assert.match(engine,/engine-source-self-test\.ps1/);
 const native=fs.readFileSync(path.join(root,'tests/engine-source-self-test.ps1'),'utf8');
 for(const word of ['Assert-VisualEngineSource','VISUAL_ENGINE_DRIFT','VISUAL_ENGINE_PIN','HashReads','green-after'])assert.ok(native.includes(word));
});
console.log(`SUMMARY ${passed}/${passed+failed} passed; ${failed} failed`);process.exitCode=failed?1:0;
