import assert from 'node:assert/strict';
import './runtime-bundle-version-c6.test.mjs';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, openSync, closeSync, ftruncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, crc32, inflateRawSync } from 'node:zlib';
import { inspectNpmArchiveBytes } from '../operations/package-bundle-verifier.mjs';
import { deriveUpdateRuntimePayloadSha256 } from '../operations/update-preview.mjs';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../scripts/runtime-identity-receipt.mjs';
import {readFixtureBytes,MAX_FIXTURE_BYTES} from './helpers/bounded-fixture-read.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const sha = b => createHash('sha256').update(b).digest('hex');
function archive(files) {
  const blocks=[];
  for (const [name, value] of Object.entries(files)) {
    const data=Buffer.from(value), h=Buffer.alloc(512);
    h.write('package/'+name);h.write('0000644\0',100);h.write('0000000\0',108);h.write('0000000\0',116);
    h.write(data.length.toString(8).padStart(11,'0')+'\0',124);h.write('00000000000\0',136);
    h.fill(32,148,156);h[156]=48;h.write('ustar\0',257);h.write('00',263);
    h.write([...h].reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ',148);
    blocks.push(h,data,Buffer.alloc((512-data.length%512)%512));
  }
  return gzipSync(Buffer.concat([...blocks,Buffer.alloc(1024)]),{level:9});
}
function zip(files) {
 const parts=[],centers=[];let offset=0;
 for(const [name,data] of Object.entries(files)) {
  const b=Buffer.from(data),n=Buffer.from(name),l=Buffer.alloc(30),c=Buffer.alloc(46);
  l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(33,12);l.writeUInt32LE(crc32(b),14);l.writeUInt32LE(b.length,18);l.writeUInt32LE(b.length,22);l.writeUInt16LE(n.length,26);
  c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(33,14);c.writeUInt16LE(20,6);c.writeUInt32LE(crc32(b),16);c.writeUInt32LE(b.length,20);c.writeUInt32LE(b.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
  parts.push(l,n,b);centers.push(c,n);offset+=l.length+n.length+b.length;
 }
 const central=Buffer.concat(centers),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...parts,central,end]);
}
function unzip(b) {
 const files={};let i=0;
 while(b.readUInt32LE(i)===0x04034b50) {
  const size=b.readUInt32LE(i+18),length=b.readUInt16LE(i+26),extra=b.readUInt16LE(i+28),name=b.subarray(i+30,i+30+length).toString(),start=i+30+length+extra;
  const body=b.subarray(start,start+size);files[name]=b.readUInt16LE(i+8)===8?inflateRawSync(body):body;i=start+size;
 }
 return files;
}
function fixture(base,index) {
 const version=`9.7.${index}`,source=String(index).repeat(40),packageName=`brain-installer-${version}.tgz`,identityName=`brain-installer-${version}-runtime-identity.json`;
 const files={'package.json':JSON.stringify({name:'brain-installer',version}), 'brain.mjs':`// synthetic runtime ${index}\n`};
 if(index===2)files['operations/extra.mjs']='export const synthetic = true;\n';
 const tgz=archive(files), {rows}=inspectNpmArchiveBytes(tgz);
 const receipt=createRuntimeIdentityReceipt({sourceSha:source,packageFilename:packageName,packageVersion:version,packageBytes:tgz.length,packageFileCount:rows.length,packageSha256:sha(tgz),identityScheme:'brain.runtime-payload.sha256.v1',runtimePayloadSha256:deriveUpdateRuntimePayloadSha256(rows.map(({path,bytes,sha256})=>({path,bytes,sha256})))});
 const identity=runtimeIdentityReceiptBytes(receipt);
 const setup=join(base,'setup');mkdirSync(join(setup,'visual/source/setup-exe/engine'),{recursive:true});
 let start=readFileSync(join(root,'machine-prep/setup-exe/visual/tests/fixtures/engine/start.ps1'));
 const steps=readFileSync(join(root,'machine-prep/setup-exe/visual/tests/fixtures/engine/steps.ps1'));
 const client={'start.ps1':start,'steps.ps1':steps,[packageName]:tgz,[identityName]:identity};
 for(const name of ['1-Start-here.cmd','2-Create-my-Brain.cmd','3-Connect-Google.cmd','4-Connect-Claude.cmd','What each file does.txt','START-HERE.txt','company-google.mjs','pre-session-check.mjs','google-desktop-client.json'])client[name]=Buffer.from(name.endsWith('.json')?'{}\n':'# synthetic fixture only\n');
 for(const name of ['START-HERE.txt','company-google.mjs','pre-session-check.mjs','google-desktop-client.json']) {
   const escaped=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
   start=Buffer.from(start.toString().replace(new RegExp("('"+escaped+"' = ')[a-f0-9]{64}"),(_,prefix)=>prefix+sha(client[name])));
 }
 client['start.ps1']=start;
 client.SHA256SUMS=Buffer.from(Object.entries(client).map(([n,b])=>sha(b)+'  '+n).sort().join('\n')+'\n');
 const ownerZip=zip(client);
 const engine=Buffer.from(readFileSync(join(root,'machine-prep/setup-exe/visual/source/setup-exe/engine/setup.ps1'),'utf8')
   .replace(/(\$script:RuntimePackageFilename = ')[^']+'/,`$1${packageName}'`)
   .replace(/(\$script:BundleSha256 = ')[^']+'/,`$1${sha(ownerZip)}'`)
   .replace(/(\$script:BundleBytes = )\d+/,`$1${ownerZip.length}`)
   .replace(/\$script:BundleFiles = @\([^\r\n]+\)/,"$script:BundleFiles = @("+Object.keys(client).sort().map(n=>"'"+n+"'").join(',')+")"));
 writeFileSync(join(setup,'visual/source/setup-exe/engine/setup.ps1'),engine);
 writeFileSync(join(setup,'visual/source/setup-exe/engine-hooks.json'),JSON.stringify({schema:1,files:Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(root,'machine-prep/setup-exe/visual/source/setup-exe/engine-hooks.json'))).files).map(([name,spec])=>[name,{...spec,sha256:sha({'setup.ps1':engine,'start.ps1':start,'steps.ps1':steps}[name])}]))}));
 writeFileSync(join(base,'owner.zip'),ownerZip);writeFileSync(join(base,packageName),tgz);writeFileSync(join(base,identityName),identity);
 return {setup,receipt,tgz,identity,packageName,identityName,start};
}
for(const index of [1,2])test(`archive-derived TEST identity fixture ${index}`,async t=>{
 const base=mkdtempSync(join(tmpdir(),'setup-identity-'));t.after(()=>rmSync(base,{recursive:true,force:true}));const f=fixture(base,index);
 const run=(helper,dest,identity=f.identity)=>{
  const receipt=join(base,'input-identity.json');writeFileSync(receipt,identity);
  return spawnSync(process.execPath,[join(root,helper),'--setup-source',f.setup,'--owner-zip',join(base,'owner.zip'),'--test-package',base,'--test-archive',join(base,f.packageName),'--test-identity',receipt,'--out',join(base,dest)],{encoding:'utf8'});
 };
 const first=run('machine-prep/setup-exe/make-test-bundle.mjs','first');
 assert.equal(first.status,0,first.stderr||first.stdout);
 const pinnedOwner=readFileSync(join(base,'owner.zip'));
 writeFileSync(join(base,'owner.zip'),Buffer.concat([pinnedOwner,Buffer.from('x')]));
 const wrongOwner=run('machine-prep/setup-exe/make-test-bundle.mjs','wrong-owner');
 assert.notEqual(wrongOwner.status,0);assert.match(wrongOwner.stderr,/OWNER_ZIP_PIN_MISMATCH/,'validated archive reached exact owner ZIP pin');
 writeFileSync(join(base,'owner.zip'),pinnedOwner);
 const second=run('machine-prep/setup-exe/visual/source/setup-exe/make-test-bundle.mjs','second');
 assert.equal(second.status,0,second.stderr||second.stdout);
 for(const name of ['test-client.zip','engine-hooks.test-overlay.json','test-bundle.json'])assert.deepEqual(readFileSync(join(base,'first',name)),readFileSync(join(base,'second',name)),name+' deterministic across entry points');
 const members=unzip(readFileSync(join(base,'first/test-client.zip'))),start=members['start.ps1'].toString();
 assert.deepEqual(members[f.packageName],f.tgz);assert.deepEqual(members[f.identityName],f.identity);
 for(const expected of [f.packageName,f.identityName,f.receipt.source_sha,f.receipt.runtime_payload_sha256,sha(f.tgz),sha(f.identity),`else { ${f.tgz.length} }`,`$identity.package_file_count -ne ${f.receipt.package_file_count}`])assert.ok(start.includes(expected),expected);
 const renderer=await import('../machine-prep/setup-exe/bundle-identity.mjs');
 const derived=renderer.verifyArchiveIdentity(f.tgz,f.identity);
 const rendered=renderer.renderClientStart(f.start,derived);
 assert.deepEqual(renderer.reverseReplacements(rendered.bytes,rendered.replacements),f.start,'all unrelated and legacy bytes preserved');
 assert.deepEqual(start.match(/^\s*\$legacy\[.*$/gm),f.start.toString().match(/^\s*\$legacy\[.*$/gm),'legacy archive overrides retain exact names and values');
 assert.deepEqual(renderer.renderClientStart(rendered.bytes,derived).bytes,rendered.bytes,'rendering already-derived pins is idempotent');
 const sums=members.SHA256SUMS.toString().trim().split('\n');
 assert.deepEqual(sums.map(s=>s.split('  ')[1]),sums.map(s=>s.split('  ')[1]).sort());
 const plan=JSON.parse(readFileSync(join(f.setup,'visual/source/setup-exe/engine-hooks.json')));let hookCount=0;
 for(const [name,spec] of Object.entries(plan.files))for(const h of spec.hooks){const text=(name==='setup.ps1'?readFileSync(join(f.setup,'visual/source/setup-exe/engine/setup.ps1')):members[name]).toString().replaceAll('\r\n','\n');assert.equal(text.split(h.anchor).length-1,h.count,h.id);hookCount++;}
 assert.ok(hookCount>50,'real complete nonempty hook plan exercised');
 for(const property of ['sourceTag','runtimeHash','archiveBytes'])assert.equal(start.match(new RegExp('\\$'+property+'=if \\(\\$legacy\\) \\{ ([^}]+) \\}'))?.[1],f.start.toString().match(new RegExp('\\$'+property+'=if \\(\\$legacy\\) \\{ ([^}]+) \\}'))?.[1]);
 for(const row of sums){const [hash,name]=row.split('  ');assert.equal(sha(members[name]),hash);}
 const overlay=JSON.parse(readFileSync(join(base,'first/engine-hooks.test-overlay.json')));
 assert.equal(overlay.generatedSha256['start.ps1'],sha(members['start.ps1']));
 let effectiveEngine=readFileSync(join(f.setup,'visual/source/setup-exe/engine/setup.ps1'),'utf8').replaceAll('\r\n','\n');
 for(const h of overlay.files['setup.ps1'])effectiveEngine=effectiveEngine.replace(h.anchor,h.code);
 assert.equal(effectiveEngine.match(/^\$script:RuntimeBuildTag = '([^']+)'$/m)?.[1],f.receipt.source_sha,'TEST engine build tag comes from the actual archive receipt');
 for(const hook of overlay.files['setup.ps1'])assert.equal(readFileSync(join(f.setup,'visual/source/setup-exe/engine/setup.ps1'),'utf8').replaceAll('\r\n','\n').split(hook.anchor).length-1,hook.count);
 assert.equal(overlay.files['setup.ps1'].filter(h=>h.id==='test-bundle-source').length,1,'local-copy TEST hook mandatory');
 assert.match(overlay.files['setup.ps1'].find(h=>h.id==='test-bundle-source').code,/TEST_BUNDLE_MISSING/);
 const ownerGuard="    if ($env:BRAIN_SETUP_REQUIRE_EMBEDDED_OWNER -ceq '1') {";
 const endGuard="    } else {";
 const embeddedBranch=text=>text.slice(text.indexOf(ownerGuard),text.indexOf(endGuard,text.indexOf(ownerGuard)));
 const originalEngine=readFileSync(join(f.setup,'visual/source/setup-exe/engine/setup.ps1'),'utf8').replaceAll('\r\n','\n');
 assert.match(embeddedBranch(originalEngine),/OWNER_BUNDLE_MISSING[\s\S]*DOWNLOAD_SIZE[\s\S]*DOWNLOAD_HASH[\s\S]*\$zip=\$embedded/);
 assert.equal(embeddedBranch(effectiveEngine),embeddedBranch(originalEngine),'owner branch and all its verification bytes survive the TEST overlay');
 assert.ok(effectiveEngine.includes(endGuard+"\n        if (-not $env:BRAIN_SETUP_TEST_BUNDLE)"),'only the fallback consumes the local TEST bundle');
 const bad=Buffer.from(f.identity);bad[bad.indexOf(f.receipt.source_sha)] = 120;
 const failed=run('machine-prep/setup-exe/make-test-bundle.mjs','bad',bad);
 assert.notEqual(failed.status,0);assert.match(failed.stderr,/RUNTIME_IDENTITY_SOURCE_SHA_INVALID/,'reached receipt validation');
 const mutated=Buffer.from(f.tgz);mutated[mutated.length-1]^=1;
 assert.throws(()=>renderer.verifyArchiveIdentity(mutated,f.identity),/PACKAGE_BUNDLE_ARCHIVE_INVALID|RUNTIME_IDENTITY_EXPECTATION_MISMATCH/,'archive mutation reaches exact archive verification');
});
for(const index of [1,2])test(`TEST archive producer fixture ${index}`,t=>{
 const base=mkdtempSync(join(tmpdir(),'setup-runtime-'));t.after(()=>rmSync(base,{recursive:true,force:true}));const f=fixture(base,index);
 const pkg=join(base,'package');mkdirSync(pkg);
 writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'brain-installer',version:f.receipt.package_version}));
 writeFileSync(join(pkg,'brain.mjs'),`// synthetic runtime ${index}\n`);
 if(index===2){mkdirSync(join(pkg,'operations'));writeFileSync(join(pkg,'operations/extra.mjs'),'export const synthetic = true;\n');}
 const run=dest=>spawnSync(process.execPath,[join(root,'machine-prep/setup-exe/make-test-runtime.mjs'),'--owner-archive',join(base,f.packageName),'--owner-identity',join(base,f.identityName),'--test-package',pkg,'--source-sha','a'.repeat(40),'--out',join(base,dest)],{encoding:'utf8'});
 const unchanged=run('unchanged');assert.notEqual(unchanged.status,0);assert.match(unchanged.stderr,/TEST_PACKAGE_UNCHANGED/,'verified original archive and reached replacement decision');
 writeFileSync(join(pkg,'brain.mjs'),`// synthetic TEST-only replacement ${index}\n`);
 for(const dest of ['a','b']){const result=run(dest);assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).changed,1);}
 for(const name of [f.packageName,f.identityName])assert.deepEqual(readFileSync(join(base,'a',name)),readFileSync(join(base,'b',name)),'repeated runtime producer is byte-identical');
 const module=inspectNpmArchiveBytes(readFileSync(join(base,'a',f.packageName)));
 const receipt=JSON.parse(readFileSync(join(base,'a',f.identityName)));
 assert.equal(receipt.source_sha,'a'.repeat(40));assert.equal(receipt.package_file_count,f.receipt.package_file_count);
 assert.equal(receipt.runtime_payload_sha256,deriveUpdateRuntimePayloadSha256(module.rows.map(({path,bytes,sha256})=>({path,bytes,sha256}))));
 writeFileSync(join(pkg,'extra.mjs'),'// unexpected extra member');const extra=run('extra');assert.notEqual(extra.status,0);assert.match(extra.stderr,/TEST_PACKAGE_FILE_SET/,'nonempty replacement set reached membership check');
 rmSync(join(pkg,'extra.mjs'));writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'brain-installer',version:'9.8.0'}));
 const version=run('version');assert.notEqual(version.status,0);assert.match(version.stderr,/TEST_PACKAGE_VERSION_CHANGED/,'repacked archive reached product-version check');
});

export { fixture };
test('Git fixture reader rejects oversized files after reaching a byte-exact control',t=>{
 const base=mkdtempSync(join(tmpdir(),'setup-read-limit-'));t.after(()=>rmSync(base,{recursive:true,force:true}));
 const file=join(base,'fixture'),bytes=Buffer.from('synthetic\r\nfixture\0');writeFileSync(file,bytes);
 assert.deepEqual(readFixtureBytes(file),bytes,'regular-file decision reached');
 const fd=openSync(file,'r+');try{ftruncateSync(fd,MAX_FIXTURE_BYTES+1);}finally{closeSync(fd);}
 assert.throws(()=>readFixtureBytes(file),/FIXTURE_READ_LIMIT/);
 writeFileSync(file,bytes);assert.deepEqual(readFixtureBytes(file),bytes);
});
test('checked-in TEST-only product diff applies and reverses without dropping owner bytes',t=>{
 const base=mkdtempSync(join(tmpdir(),'setup-test-diff-'));t.after(()=>rmSync(base,{recursive:true,force:true}));
 const markers=new Map([
  ['brain.mjs','const account = session ? installerTestAccount(session) : null;'],
  ['doctor.mjs','export function claudeToolEnvironment('],
  ['operations/installer-session.mjs','export function installerTestAccount('],
 ]);
 const originals=new Map();
 for(const [name,marker] of markers){
  const bytes=readFixtureBytes(join(root,name));
  assert.ok(!bytes.includes(marker),name+' owner source excludes the TEST path');
  originals.set(name,bytes);
  mkdirSync(resolve(base,name,'..'),{recursive:true});writeFileSync(join(base,name),bytes);
 }
 const patch=join(root,'machine-prep/setup-exe/visual/source/setup-exe/testmode-product.diff');
 function apply(...flags){
  const result=spawnSync('git',['-c','core.autocrlf=false','apply',...flags,patch],{cwd:base,encoding:'utf8',maxBuffer:64*1024,timeout:30000});
  assert.equal(result.status,0,result.stderr||result.error?.message);
 }
 apply('--check');
 apply();
 for(const [name,marker] of markers)assert.ok(readFixtureBytes(join(base,name)).includes(marker),name+' forward apply adds the TEST path');
 apply('--reverse','--check');
 apply('--reverse');
 // A failed multi-megabyte Buffer assertion can itself exhaust the reporter.
 // Compare all bytes, but keep any failure diagnostic fixed in size.
 for(const [name,bytes] of originals)assert.ok(readFixtureBytes(join(base,name)).equals(bytes),name+' exact owner bytes restored');
});
