'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const root=process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
const {assertKitPackageIdentity,contract}=require('./kit-package-contract.cjs');
test('final kit bytes match the reviewed CRLF sources and package contract',()=>{
  const kit=process.env.RESUME_SOURCES_KIT;
  assert.ok(kit,'explicit reviewed kit required');
  assert.equal(contract.originalStartSha256, '248b1cce7a3c511e92207834da99306d28bcbad3b6c95820a7256b56dbf64569',
    'package contract is frozen from the supplied reviewed 18l kit');
  const plan=JSON.parse(read('source/setup-exe/engine-hooks.json')); let reached=0, anchors=0;
  for(const name of ['start.ps1','steps.ps1']) {
    const bytes=fs.readFileSync(path.join(kit,name)); reached++;
    assert.ok(bytes.length>1000,'real kit source reached');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),plan.files[name].sha256);
    assert.deepEqual(bytes,fs.readFileSync(path.join(root,'tests/fixtures/engine',name)));
    assert.ok(bytes.includes(Buffer.from('\r\n')));
    assert.equal(bytes.toString().replace(/\r\n/g,'').includes('\n'),false);
    let source=bytes.toString().replace(/\r\n/g,'\n');
    for(const hook of plan.files[name].hooks) {
      anchors++;assert.equal(source.split(hook.anchor).length-1,hook.count||1,hook.id);
      source=source.split(hook.anchor).join(hook.kind==='before'?hook.code+'\n'+hook.anchor:hook.kind==='after'?hook.anchor+'\n'+hook.code:hook.code);
    }
  }
  assert.equal(reached,2);assert.ok(anchors>20,'actual staged observer decisions reached');
  const start=fs.readFileSync(path.join(kit,'start.ps1'),'utf8');
  assertKitPackageIdentity(start);
  assert.match(start, /\$identity\.package_file_count -ne 1014\b/, 'runtime identity enforces the reviewed package file count');
  assert.match(start, /\$members\.Count -ne 1014\b/, 'archive member check enforces the reviewed package file count');
  assert.match(start, /\$details\.Count -ne 1014\b/, 'archive detail check enforces the reviewed package file count');
});
test('both merged fixes and integration regression survive bundle staging and the mandatory gate',()=>{
  const rows=JSON.parse(read('ci/copy-map.json')).files;
  assert.ok(rows.length>200,'real staging inventory reached');
  assert.equal(new Set(rows.map(row=>row.source)).size,rows.length);
  assert.equal(new Set(rows.map(row=>row.destination)).size,rows.length);
  for(const name of ['passkey-back-self-test.cjs','passkey-back-self-test.ps1','uxpolish1201-self-test.cjs','uxpolish1201-native-self-test.ps1','integ18l-self-test.cjs']) {
    const file='machine-prep/setup-exe/visual/tests/'+name;
    assert.equal(rows.filter(row=>row.source===file && row.destination===file).length,1,name);
  }
  const gate=read('tests/engine-visual-self-test.ps1');
  for(const name of ['passkey-back-self-test.ps1','uxpolish1201-native-self-test.ps1']) assert.ok(gate.includes("'tests/"+name+"'"));
  const wrapper=read('tests/passkey-back-self-test.ps1');
  assert.ok(wrapper.includes('integ18l-self-test.cjs'),'integration suite runs in the existing isolated Windows wrapper');
});
