'use strict';
// Offline integration contracts only. No engine, host tool, browser or endpoint.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8'),hash=b=>crypto.createHash('sha256').update(b).digest('hex');
test('every UI asset has its actual final byte hash',()=>{
 const manifest=JSON.parse(read('ui-manifest.json')).files;let reached=0;
 for(const [file,sha] of Object.entries(manifest)){reached++;assert.equal(hash(fs.readFileSync(path.join(root,'ui',file))),sha,file);}
 assert.equal(reached,42);
});
test('all new regressions and native fixtures are staged together',()=>{
 const files=JSON.parse(read('ci/copy-map.json')).files,seen=new Set();
 for(const row of files){assert.equal(seen.has(row.source),false,row.source);seen.add(row.source);}
 const required=['early-claude-self-test.cjs','early-claude-native-self-test.ps1','relaunch-choices-self-test.cjs','relaunch-choices-native-self-test.ps1','blocked-tool-self-test.cjs','blocked-tool-native-self-test.ps1','creation-timing-self-test.cjs','creation-timing-native-self-test.ps1','masked-key-self-test.cjs','masked-key-native-self-test.ps1','masked-key-runner.test.mjs','orphan-npx-self-test.cjs','orphan-npx-self-test.ps1','finish-refresh-self-test.cjs','finish-refresh-self-test.ps1','proxy-self-test.cjs','proxy-native-self-test.ps1','integrated-helper-self-test.cjs','integrated-proxy-self-test.cjs','bundle-integration-self-test.cjs','fixtures/finish-refresh-native.cs','fixtures/orphan-npx-host.cs'];
 for(const file of required)assert.ok(seen.has('machine-prep/setup-exe/visual/tests/'+file),file);
});
test('every added native companion is mandatory in the existing Windows gate with scratch credentials disabled',()=>{
 const gate=read('tests/engine-visual-self-test.ps1');
 const required=['early-claude-native-self-test.ps1','relaunch-choices-native-self-test.ps1','blocked-tool-native-self-test.ps1','creation-timing-native-self-test.ps1','masked-key-native-self-test.ps1','orphan-npx-self-test.ps1','finish-refresh-self-test.ps1','proxy-native-self-test.ps1'];
 for(const file of required)assert.ok(gate.includes("'tests/"+file+"'"),file);
 assert.ok(gate.indexOf("$env:BRAIN_NO_WRANGLER_LOGIN='1'")<gate.indexOf("& (Join-Path $PSHOME"));
 assert.ok(gate.indexOf('$env:USERPROFILE=$env:HOME')<gate.indexOf("& (Join-Path $PSHOME"));
});
test('the masked-key runner is in the build and independent readback allowlists',()=>{
 for(const file of ['source/setup-exe/build.ps1','source/setup-exe/verify-ui-bundle.ps1'])assert.ok(read(file).includes("'anthropic-key-runner.mjs'"));
 assert.ok(read('source/setup-exe/build.ps1').includes("'SetupAnthropicKey.cs'"));
});
test('kit fixture bytes remain CRLF and agree with every content pin and anchor',()=>{
 const plan=JSON.parse(read('source/setup-exe/engine-hooks.json'));let anchors=0;
 for(const [name,spec] of Object.entries(plan.files)){
  const file=name==='setup.ps1'?'source/setup-exe/engine/setup.ps1':'tests/fixtures/engine/'+name;
  const bytes=fs.readFileSync(path.join(root,file));assert.equal(hash(bytes),spec.sha256);
  if(name!=='setup.ps1'){const s=bytes.toString();assert.ok(s.includes('\r\n'));assert.equal(s.replace(/\r\n/g,'').includes('\n'),false);}
  let source=bytes.toString().replace(/\r\n/g,'\n');
  for(const hook of spec.hooks){anchors++;assert.equal(source.split(hook.anchor).length-1,hook.count||1,name+': '+hook.id);const replacement=hook.kind==='before'?hook.code+'\n'+hook.anchor:hook.kind==='after'?hook.anchor+'\n'+hook.code:hook.code;source=source.split(hook.anchor).join(replacement);}
 }
 assert.ok(anchors>=38,'reached all reviewed hook decisions');
});
test('both kit Finish entry points share the checker after the remaining-files worker',()=>{
 const source=read('tests/fixtures/engine/steps.ps1');
 const numbered=source.slice(source.indexOf('function Invoke-NumberedFlow'),source.indexOf('function Invoke-NumberedStage'));
 const worker=numbered.indexOf('Start-RemainingFirstFiles'),checker=numbered.indexOf('Invoke-SetupFinishChecks');
 assert.ok(worker>=0&&checker>worker,'reached worker and checker in actual numbered flow');
 const finished=source.slice(source.indexOf('function Invoke-FinishedSetupFlow'),source.indexOf('function Invoke-NumberedFlow'));
 assert.match(finished,/Invoke-SetupFinishChecks \$receipt \$context.identity/);
});

test('the embedded fixture retains its supplied 18i package identity until MAIN repins the rebuilt artifact',()=>{
 const source=read('tests/fixtures/engine/start.ps1');
 for(const value of ['f2045d1939384af8f9667194fbc6592743057c6cc2b7052b65e856665b6c29ac','36c578f1ee84c86ed30c454bf9d3256add05e257c7129a3b9159f877f326c8c0',
  "$archiveBytes=if ($legacy) { 8577048 } else { 8588113 }",'b79acbd740890eec122a8dd82ebaec338e933505','96f2123724f6387fd3b1e302d182d81fc0563dbc331f63e0ab9fd564a9513ab7']) assert.ok(source.includes(value),value);
});
