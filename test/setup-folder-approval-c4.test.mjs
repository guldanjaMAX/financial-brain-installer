import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {installerDigest} from '../operations/installer-session.mjs';
import {runProductionInstallerJourney} from '../operations/installer-production-journey.mjs';

test('exact folder approval is durable before an interrupted first load and is reused',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'c4-folder-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const manifest=join(dir,'brain.manifest.json'),selectedFolder=join(dir,'documents');writeFileSync(manifest,'{}');
 const identity={manifestIdentity:'a'.repeat(64),brainIdentity:'b'.repeat(64)},revision=1,folderIdentity='c'.repeat(64);
 const choices={revision,folderSelection:{mode:'selected'}},build='synthetic';
 writeFileSync(join(dir,'CREATE-STARTED.json'),JSON.stringify({schema:2,identity:{...identity,accountId:'0'.repeat(32)},
  arguments:[null,null,null,null,null,null,selectedFolder],choices,folderIdentity,build,
  choicesDigest:installerDigest({schema:2,build,revision,choices,folderIdentity})}));
 let prompts=0,loads=0,identities=0;const approved=join(dir,'SETUP-FOLDER-PROOF.json');
 const options={manifest,identity,hostname:'fixture.invalid',input:{revision,selectedFolder,identity:{accountId:'0'.repeat(32)},scopeDigest:'d'.repeat(64),costRevision:'e'.repeat(64)},
  session:{run:'f'.repeat(32),sendPresentation(){},askSetup:async kind=>{assert.equal(kind,'source.review');prompts++;return {action:'approve',value:true};}},
  health:async()=>({reachable:true}),connection:async()=>({ready:false}),google:async()=>({status:'pending'}),daily:async()=>({state:'absent'}),
  assertSameBrain:()=>{identities++;},ingest:async()=>{loads++;assert.equal(existsSync(approved),true,'approval exists at real ingest boundary');throw Error('synthetic interruption');}};
 await runProductionInstallerJourney(options);
 assert.equal(loads,1);assert.ok(identities>0);assert.equal(prompts,1);
 const proof=JSON.parse(readFileSync(approved));assert.equal(proof.manifestIdentity,identity.manifestIdentity);assert.match(proof.proof.scopeDigest,/^[a-f0-9]{64}$/);
 await runProductionInstallerJourney(options);assert.equal(loads,2);assert.equal(prompts,1,'same bound approval survives retry');
 await runProductionInstallerJourney({...options,input:{...options.input,costRevision:'1'.repeat(64)}});
 assert.equal(prompts,2,'changed reviewed scope requires fresh approval');assert.equal(loads,3);
});
