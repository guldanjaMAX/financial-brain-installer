// Offline OWNER-kit preparation. Real frozen wrapper sources, synthetic ZIPs,
// and (when supplied) the exact pinned runtime; no packaged code is executed.
import { createHash } from 'node:crypto';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../scripts/runtime-identity-receipt.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {codecReadback} from './helpers/owner-kit-codec.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const source=join(root,'machine-prep/setup-exe');
const pins=JSON.parse(readFileSync(join(source,'visual/candidate-pins.json')));
const kitPins=JSON.parse(readFileSync(join(source,'visual/owner-kit-pins.json')));
const load=()=>import('../machine-prep/setup-exe/make-owner-kit.mjs');
const fixture=name=>readFileSync(join(source,'visual/tests/fixtures/engine',name));
const plan=()=>JSON.parse(readFileSync(join(source,'visual/source/setup-exe/engine-hooks.json')));
const archivePath=process.env.OWNER_KIT_ARCHIVE,identityPath=process.env.OWNER_KIT_IDENTITY;
const derived=async()=>{
 const {verifyArchiveIdentity}=await import('../machine-prep/setup-exe/bundle-identity.mjs');
 return verifyArchiveIdentity(readFileSync(archivePath),readFileSync(identityPath));
};
test('new OWNER builder exists as an offline command',()=>{
 assert.ok(existsSync(join(source,'make-owner-kit.mjs')));
});
test('real CLI verifies the pinned archive then identifies the missing enclosing kit without writing',
 {skip:!archivePath||!identityPath?'set OWNER_KIT_ARCHIVE and OWNER_KIT_IDENTITY':false},()=>{
 const dir=mkdtempSync(join(tmpdir(),'owner-kit-probe-')),out=join(dir,'kit');
 try {
  const child=spawnSync(process.execPath,[join(source,'make-owner-kit.mjs'),'--archive',archivePath,'--identity',identityPath,'--out',out],{encoding:'utf8'});
  assert.equal(child.status,2);const result=JSON.parse(child.stderr);
  assert.equal(result.code,'OWNER_KIT_SOURCE_ZIP_REQUIRED');
  assert.equal(result.archiveVerified,true,'real archive/identity decision reached');
  assert.equal(result.packageFileCount,1548);assert.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('all embedded hook sources and the reviewed Route A anchors are validated with reversible overlays',async()=>{
 const {verifyHooks,renderOwnerStart}=await load();
 const payload=JSON.parse(readFileSync(new URL('./fixtures/embedded-owner-runtime-identity.json',import.meta.url)));
 const receipt=createRuntimeIdentityReceipt({
  sourceSha:pins.source_sha, packageFilename:pins.package_filename, packageVersion:pins.package_version,
  packageBytes:pins.package_bytes, packageFileCount:kitPins.package_file_count, packageSha256:pins.package_sha256,
  identityScheme:payload.identity_scheme, runtimePayloadSha256:payload.runtime_payload_sha256,
 });
 const identityBytes=runtimeIdentityReceiptBytes(receipt);
 assert.equal(identityBytes.length,pins.identity_bytes);
 assert.equal(createHash('sha256').update(identityBytes).digest('hex'),pins.identity_sha256);
 const start=renderOwnerStart(fixture('start.ps1'),{
  packageName:receipt.package_filename,identityName:pins.identity_filename,identityBytes,receipt,
 }).bytes;
 const files={'setup.ps1':readFileSync(join(source,'visual/source/setup-exe/engine/setup.ps1')),'start.ps1':start,'steps.ps1':fixture('steps.ps1')};
 const hooks=plan();
 assert.deepEqual(hooks.files['steps.ps1'].hooks.filter(hook=>hook.id.startsWith('route-a-')).map(hook=>hook.id),
  ['route-a-source-and-proof','route-a-initial','route-a-reopen']);
 assert.equal(verifyHooks(files,hooks),60);
 for(const name of Object.keys(files)){
  assert.throws(()=>verifyHooks({...files,[name]:Buffer.concat([files[name],Buffer.from('drift')])},plan()),{message:'OWNER_KIT_HOOK_SOURCE_HASH'});
  assert.equal(verifyHooks(files,plan()),60,'green after each reached source check');
 }
});
test('real CLI reaches the frozen source ZIP pin after runtime validation and rejects a nonempty synthetic ZIP without output',
 {skip:!archivePath||!identityPath?'set OWNER_KIT_ARCHIVE and OWNER_KIT_IDENTITY':false},async()=>{
 const {writeOwnerZip}=await load(),dir=mkdtempSync(join(tmpdir(),'owner-kit-source-')),out=join(dir,'kit');
 try{
  const file=join(dir,'source.zip');writeFileSync(file,writeOwnerZip([{name:'start.ps1',data:fixture('start.ps1')}]));
  const child=spawnSync(process.execPath,[join(source,'make-owner-kit.mjs'),'--archive',archivePath,'--identity',identityPath,'--owner-zip',file,'--out',out],{encoding:'utf8'});
  assert.equal(child.status,2);const result=JSON.parse(child.stderr);assert.equal(result.code,'OWNER_KIT_SOURCE_ZIP_PIN');
  assert.equal(result.archiveVerified,true,'archive and source-pin decisions were reached');assert.equal(result.packageFileCount,1548);assert.equal(existsSync(out),false);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('OWNER start derives runtime pins, file counts, source, payload and the executable version check from the frozen release',
 {skip:!archivePath||!identityPath?'set OWNER_KIT_ARCHIVE and OWNER_KIT_IDENTITY':false},async()=>{
 const {renderOwnerStart,reverseOwnerStart}=await load();const original=readFileSync(join(source,'owner-kit-source/start.ps1')),value=await derived();
 const rendered=renderOwnerStart(original,value),text=rendered.bytes.toString();
 for(const token of [value.packageName,value.identityName,value.receipt.source_sha,value.receipt.runtime_payload_sha256,
  '$members.Count -ne 1548','$details.Count -ne 1548',`.Trim() -cne '${pins.package_version}'`,`pinned to version ${pins.package_version}.`])assert.ok(text.includes(token),token);
 assert.ok(!text.includes(".Trim() -cne '0.4.36'"));
 assert.deepEqual(reverseOwnerStart(rendered),original,'every unrelated byte, including CRLF, survives');
 const files={'setup.ps1':readFileSync(join(source,'visual/source/setup-exe/engine/setup.ps1')),'start.ps1':rendered.bytes,'steps.ps1':fixture('steps.ps1')};
 const next=plan();next.files['start.ps1'].sha256=(await import('../machine-prep/setup-exe/bundle-identity.mjs')).sha256(rendered.bytes);
 assert.equal((await load()).verifyHooks(files,next),60);
});
test('OWNER version rendering rejects missing and duplicate decision anchors after a valid control',
 {skip:!archivePath||!identityPath?'set OWNER_KIT_ARCHIVE and OWNER_KIT_IDENTITY':false},async()=>{
 const {renderOwnerStart}=await load(),value=await derived(),bytes=readFileSync(join(source,'owner-kit-source/start.ps1'));
 assert.ok(renderOwnerStart(bytes,value).bytes.length>0);
 const line=bytes.toString().split('\r\n').find(s=>s.includes(".Trim() -cne '0.4.36'"));assert.ok(line);
 for(const changed of [bytes.toString().replace(line,''),bytes.toString()+'\r\n'+line]){
  assert.throws(()=>renderOwnerStart(Buffer.from(changed),value),{message:'OWNER_KIT_VERSION_ANCHOR'});
  assert.ok(renderOwnerStart(bytes,value).bytes.length>0);
 }
});
test('strict ZIP codec round-trips data and rejects CRC, path, duplicates and appended data after green control',async()=>{
 const {readOwnerZip,writeOwnerZip}=await load();const entries=[{name:'start.ps1',data:Buffer.from('synthetic\r\n')},{name:'steps.ps1',data:Buffer.from('fixture')}];
 const zip=writeOwnerZip(entries);assert.deepEqual(readOwnerZip(zip),entries);
 const damaged=Buffer.from(zip);damaged[14]^=1;
 for(const bytes of [damaged,Buffer.concat([zip,Buffer.from('trailing')])]){
  assert.throws(()=>readOwnerZip(bytes));assert.deepEqual(readOwnerZip(zip),entries);
 }
 for(const names of [['../outside'],['START.ps1','start.ps1'],['CON.txt'],['folder/file'],['a.']]){
  assert.throws(()=>writeOwnerZip(names.map(name=>({name,data:Buffer.from('x')}))));
  assert.deepEqual(readOwnerZip(zip),entries);
 }
});
test('checksum inventory verifies every member and rejects missing, duplicate and tampered rows after green controls',async()=>{
 const {verifyChecksums,checksums}=await load();const entries=[{name:'start.ps1',data:fixture('start.ps1')},{name:'steps.ps1',data:fixture('steps.ps1')}];
 const sums=checksums(entries),complete=[...entries,{name:'SHA256SUMS',data:sums}];
 assert.equal(verifyChecksums(complete),2);
 for(const data of [Buffer.from(''),Buffer.concat([sums,sums]),Buffer.from(sums.toString().replace(/^[a-f0-9]/,'z'))]){
  assert.throws(()=>verifyChecksums([...entries,{name:'SHA256SUMS',data}]));assert.equal(verifyChecksums(complete),2);
 }
 assert.throws(()=>verifyChecksums([{...entries[0],data:Buffer.from('drift')},entries[1],complete[2]]));
 assert.equal(verifyChecksums(complete),2);
});
test('other wrapper executables and instructions cannot silently retain an old runtime dependency',async()=>{
 const {verifyWrapperCompatibility}=await load();const entries=['one.cmd','two.cmd','three.cmd','four.cmd','one.mjs','two.mjs','one.txt','two.txt'].map(name=>({name,data:Buffer.from('synthetic wrapper')}));
 assert.equal(verifyWrapperCompatibility(entries,'0.4.36','brain-installer-0.4.36.tgz','brain-installer-0.4.36-runtime-identity.json'),8);
 for(const token of ['0.4.36','brain-installer-0.4.36.tgz','brain-installer-0.4.36-runtime-identity.json']){
  const changed=entries.map((e,i)=>i===0?{...e,data:Buffer.from(token)}:e);
  assert.throws(()=>verifyWrapperCompatibility(changed,'0.4.36','brain-installer-0.4.36.tgz','brain-installer-0.4.36-runtime-identity.json'),{message:'OWNER_KIT_WRAPPER_REVIEW_REQUIRED'});
  assert.equal(verifyWrapperCompatibility(entries,'0.4.36','brain-installer-0.4.36.tgz','brain-installer-0.4.36-runtime-identity.json'),8);
 }
});
test('Python or the Node fallback independently reads the deterministic ZIP and supplies a deflated ZIP that the real reader accepts',async t=>{
 const {readOwnerZip,writeOwnerZip}=await load(),dir=mkdtempSync(join(tmpdir(),'owner-kit-codec-'));
 try{
  const file=join(dir,'codec.zip'),deflated=join(dir,'deflated.zip'),entries=[{name:'start.ps1',data:fixture('start.ps1')},{name:'steps.ps1',data:fixture('steps.ps1')}];
  const bytes=writeOwnerZip(entries);writeFileSync(file,bytes);assert.deepEqual(writeOwnerZip(entries),bytes,'deterministic metadata');
  const verifier=codecReadback(file,deflated);t.diagnostic('codec verifier: '+verifier.implementation);
  const {sha256}=await import('../machine-prep/setup-exe/bundle-identity.mjs');
  assert.deepEqual(verifier.hashes,Object.fromEntries(entries.map(e=>[e.name,sha256(e.data)])));
  assert.deepEqual(readOwnerZip(readFileSync(deflated)),entries);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
for(const missing of ['ENOENT','store-alias'])test(`Node codec fallback reaches CRC and deflate checks when Python is ${missing}`,async()=>{
 const {readOwnerZip,writeOwnerZip}=await load(),dir=mkdtempSync(join(tmpdir(),'owner-kit-node-codec-'));
 try{
  const file=join(dir,'codec.zip'),deflated=join(dir,'deflated.zip'),entries=[{name:'synthetic.txt',data:Buffer.from('synthetic\r\nfixture')}];
  const bytes=writeOwnerZip(entries);writeFileSync(file,bytes);let calls=0;
  const runPython=(_command,args)=>{calls++;assert.deepEqual(args,['--version']);return missing==='ENOENT'?{error:{code:'ENOENT'},status:null}:{status:9009};};
  const good=codecReadback(file,deflated,{runPython});assert.equal(calls,1,'interpreter discovery reached');assert.equal(good.implementation,'Node');
  const {sha256}=await import('../machine-prep/setup-exe/bundle-identity.mjs');
  assert.deepEqual(good.hashes,{'synthetic.txt':sha256(entries[0].data)});
  assert.deepEqual(readOwnerZip(readFileSync(deflated)),entries,'independent deflate bytes reach the real method-8 reader');
  const corrupt=Buffer.from(bytes);corrupt[30+Buffer.byteLength(entries[0].name)]^=1;writeFileSync(file,corrupt);
  assert.throws(()=>codecReadback(file,deflated,{runPython}));assert.equal(calls,2,'missing-interpreter decision reached before corrupt ZIP rejection');
  writeFileSync(file,bytes);assert.deepEqual(codecReadback(file,deflated,{runPython}).hashes,good.hashes);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('an available Python verifier failure or launch error cannot silently switch to Node',()=>{
 let calls=0;
 const runPython=(_command,args)=>{calls++;return args[0]==='--version'?{status:0}:{status:1,stderr:'synthetic verifier failure'};};
 assert.throws(()=>codecReadback('unused','unused',{runPython}),/synthetic verifier failure/);assert.equal(calls,2,'available Python verification reached');
 assert.throws(()=>codecReadback('unused','unused',{runPython:()=>({status:null,error:{code:'EACCES',message:'synthetic launch denied'}})}),/synthetic launch denied/);
});
