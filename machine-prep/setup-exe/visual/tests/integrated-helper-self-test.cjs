'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(root,'source/setup-exe',name),'utf8');
test('early Claude retains job accounting until descendant exit proof; disposable prefetch closes before drain',()=>{
 const source=read('ConPtyEngine.cs'),worker=read('SetupClaudeProcess.cs').split('public static class SetupClaudeProcess')[0];
 const start=source.indexOf('private void CloseNative()');assert.ok(start>0,'real native close decision reached');
 const close=source.slice(start).split('try {')[0].split('{').slice(1).join('{');
 assert.match(worker,/RetainOwnedProcessExitProof = true/,'early helper must keep a queryable job until it proves all children exited');
 for(const retain of [false,true])for(const kill of [false,true]){
  let closes=0;
  new Function('killOwnedProcessesOnClose','retainOwnedProcessExitProof','processJob',close)(kill,retain,{Dispose(){closes++;}});
  assert.equal(closes,kill&&!retain?1:0);
 }
 assert.match(source,/retainOwnedProcessExitProof = launch\.RetainOwnedProcessExitProof/);
 assert.equal((source.match(/internal bool KillOwnedProcessesOnClose;/g)||[]).length,1);
});
