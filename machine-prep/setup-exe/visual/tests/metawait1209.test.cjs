'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const root=path.resolve(__dirname,'../source/setup-exe');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
const grammar=(source,name)=>{
  const raw=source.match(new RegExp(name+' = new Regex\\(\\s*@"([^"\\n]+)"'));
  assert.ok(raw,'actual '+name+' validator reached');
  return new RegExp(raw[1].replace(/^\\A/,'^').replace(/\\z$/,'(?![\\s\\S])'));
};
test('TEST diagnostic validator retains only a bounded sanitized Setup stop-code',()=>{
  const setup=read('SetupTest.cs'), accept=grammar(setup,'ProductStopCode');
  assert.equal(accept.test('Setup stop-code SETUP_METADATA_INDEX_WAIT'),true);
  for(const bad of ['Setup stop-code private text','Setup stop-code X','Setup stop-code '+ 'A'.repeat(49),
    'Setup stop-code SETUP_METADATA_INDEX_WAIT private','Setup stop-code SETUP_METADATA_INDEX_WAIT\n']) assert.equal(accept.test(bad),false);
  const redact=setup.slice(setup.indexOf('private string Redact('),setup.indexOf('private void EndLine()',setup.indexOf('private string Redact(')));
  assert.match(redact,/containsSecret\(text\)/,'secret check still guards each diagnostic');
  assert.match(redact,/ProductStopCode\.IsMatch\(text\)\)return text;/);
  assert.match(setup,/reason=="engine-exited"\|\|reason=="metadata-index-wait"/);
});
test('PowerShell relays the code and maps the exact metadata timeout to a typed resumable stop',()=>{
  const ps=read('setup-control.ps1');
  const branch=ps.slice(ps.indexOf("} elseif ($Line.Length -le 64"),ps.indexOf('# One bounded, content-free line'));
  assert.match(branch,/Write-Host \$Line/);
  assert.match(branch,/\$script:SetupChildStopCode -ceq 'SETUP_METADATA_INDEX_WAIT'/);
  assert.match(branch,/Write-Host 'Engine stop create metadata-index-wait -'/);
});
test('real native recovery decision keeps metadata waits out of engine-exited and control-lost',()=>{
  const help=read('SetupHelp.cs');
  const match=help.match(/internal static string RecoveryReason\(string reason, SetupStop stop\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(match,'native reason decision reached');
  const js=match[1].replace(/stop\.Check/g,'stop.Check');
  const decide=new Function('reason','stop',js);
  assert.equal(decide('engine-exited',{Check:'metadata-index-wait'}),'metadata-index-wait');
  assert.equal(decide('control-lost',{Check:'metadata-index-wait'}),'metadata-index-wait');
  assert.equal(decide('engine-exited',{Check:'creation-readback'}),'engine-exited');
  assert.equal(decide('active-close',{Check:'metadata-index-wait'}),'active-close');
  const host=read('VisualHost.cs'), recover=host.slice(host.indexOf('private void Recover(string reason'),host.indexOf('private void ShowRecovery()'));
  assert.ok(recover.indexOf('SetupStop.RecoveryReason(')>=0);
  assert.ok(recover.indexOf('SetupStop.RecoveryReason(')<recover.indexOf('CompleteRecovery(reason)'),'label chosen before TEST result freezes');
  assert.match(read('NativeRecovery.cs'),/check == "metadata-index-wait"/);
});
