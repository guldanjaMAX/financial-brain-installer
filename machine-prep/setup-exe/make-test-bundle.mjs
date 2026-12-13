#!/usr/bin/env node
// TEST only. Consume an already-built immutable archive and its exact receipt.
// No archive code is imported, no registry is contacted, no production pins are written.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, inflateRawSync, crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw new Error(code); };
// ---- ZIP (stored/deflate, no extras, no data descriptors) ----
function readZip(bytes) {
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) fail('ZIP_END');
  const count = bytes.readUInt16LE(end + 10); let at = bytes.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) fail('ZIP_CENTRAL');
    const method = bytes.readUInt16LE(at + 10), time = bytes.readUInt16LE(at + 12), date = bytes.readUInt16LE(at + 14);
    const compressedSize = bytes.readUInt32LE(at + 20), size = bytes.readUInt32LE(at + 24), nameLength = bytes.readUInt16LE(at + 28);
    const extra = bytes.readUInt16LE(at + 30), comment = bytes.readUInt16LE(at + 32), local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const compressed = bytes.subarray(start, start + compressedSize);
    const data = method === 0 ? Buffer.from(compressed) : method === 8 ? inflateRawSync(compressed) : fail('ZIP_METHOD');
    if (data.length !== size || crc32(data) !== bytes.readUInt32LE(at + 16)) fail('ZIP_SIZE_OR_CRC');
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) fail('ZIP_PATH');
    entries.push({ name, time, date, data });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}
function writeZip(entries) {
  const locals = [], centrals = []; let offset = 0;
  for (const { name, time, date, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8'), body = deflateRawSync(data, { level: 9 }), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(date, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body); centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const centralBytes = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}


export async function makeTestBundle(argv) {
 const args={};
 for(let i=0;i<argv.length;i+=2){const key=argv[i],value=argv[i+1];if(!key?.startsWith('--')||!value||value.startsWith('--')||Object.hasOwn(args,key))fail('ARGUMENT_INVALID');args[key]=value;}
 for(const name of ['setup-source','owner-zip','test-archive','test-identity','out'])if(!args['--'+name])fail('ARGUMENT_'+name);
 const setupRoot=resolve(args['--setup-source']),out=resolve(args['--out']);if(existsSync(out))fail('OUT_EXISTS');
 // This module is shared by both copies of this CLI, never taken from the supplied runtime.
 const canonical = resolve(fileURLToPath(new URL('.',import.meta.url)),'bundle-identity.mjs');
 const shared = await import(pathToFileURL(canonical).href);
 const archive=readFileSync(resolve(args['--test-archive'])),receipt=readFileSync(resolve(args['--test-identity']));
 const derived=shared.verifyArchiveIdentity(archive,receipt),identity=derived.receipt;
 // The visual C9 engine has independent kit pins; the working text installer
 // deliberately retains its legacy kit. Never use that legacy engine here.
 const enginePath=join(setupRoot,'visual/source/setup-exe/engine/setup.ps1');
 const engine=readFileSync(enginePath,'utf8').replaceAll('\r\n','\n');
 const plan=JSON.parse(readFileSync(join(setupRoot,'visual/source/setup-exe/engine-hooks.json')));
 const ownerZipBytes=readFileSync(resolve(args['--owner-zip']));
 const ownerSha=engine.match(/^\$script:BundleSha256 = '([a-f0-9]{64})'$/m)?.[1];
 const ownerBytes=Number(engine.match(/^\$script:BundleBytes = (\d+)$/m)?.[1]);
 if(ownerSha!==sha(ownerZipBytes)||ownerBytes!==ownerZipBytes.length)fail('OWNER_ZIP_PIN_MISMATCH');
 const entries=readZip(ownerZipBytes);
 const fileLine=engine.match(/^\$script:BundleFiles = @\(([^\r\n]+)\)$/m)?.[1];
 const fileNames=[...(fileLine||'').matchAll(/'([^']+)'/g)].map(m=>m[1]).sort();
 if(!fileNames.length||JSON.stringify(fileNames)!==JSON.stringify(entries.map(e=>e.name).sort()))fail('OWNER_ZIP_INVENTORY');
 if(new Set(entries.map(e=>e.name)).size!==entries.length)fail('ZIP_DUPLICATE');
 const member=name=>entries.find(e=>e.name===name)?.data??fail('OWNER_ZIP_MEMBER');
 for(const name of ['start.ps1','steps.ps1'])if(sha(member(name))!==plan.files[name].sha256)fail('OWNER_ZIP_NOT_THIS_SETUP');
 if(sha(Buffer.from(engine))!==plan.files['setup.ps1'].sha256 && sha(readFileSync(enginePath))!==plan.files['setup.ps1'].sha256)fail('ENGINE_NOT_THIS_SETUP');
 const archiveEntries=entries.filter(e=>/^brain-installer-[0-9.]+\.tgz$/.test(e.name));
 const identityEntries=entries.filter(e=>/^brain-installer-[0-9.]+-runtime-identity\.json$/.test(e.name));
 if(archiveEntries.length!==1||identityEntries.length!==1)fail('OWNER_ARCHIVE_COUNT');
 const owner=shared.verifyArchiveIdentity(archiveEntries[0].data,identityEntries[0].data);
 if(owner.receipt.package_version!==identity.package_version)fail('TEST_OWNER_VERSION_MISMATCH');
 const rendered=shared.renderClientStart(member('start.ps1'),derived);
 const replaced=entries.filter(e=>e.name!==archiveEntries[0].name&&e.name!==identityEntries[0].name&&e.name!=='SHA256SUMS')
   .map(e=>({...e,data:e.name==='start.ps1'?rendered.bytes:e.data}));
 const time=archiveEntries[0].time,date=archiveEntries[0].date;
 replaced.push({name:derived.packageName,time,date,data:archive},{name:derived.identityName,time,date,data:receipt});
 const sums=[...replaced].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0).map(e=>sha(e.data)+'  '+e.name).join('\n')+'\n';
 replaced.push({name:'SHA256SUMS',time,date,data:Buffer.from(sums)});
 let verifiedHooks=0;
 for(const [name,spec] of Object.entries(plan.files)) {
   const original=name==='setup.ps1'?readFileSync(enginePath):member(name);
   if(sha(original)!==spec.sha256)fail('HOOK_SOURCE_HASH');
   const text=(name==='start.ps1'?rendered.bytes:original).toString().replaceAll('\r\n','\n');
   for(const h of spec.hooks){if(!Number.isSafeInteger(h.count)||h.count<1||!h.anchor||text.split(h.anchor).length-1!==h.count)fail('HOOK_ANCHOR_'+h.id);verifiedHooks++;}
 }
 const testZip=writeZip(replaced);
 const line=(pattern,code)=>{const lines=engine.split('\n').filter(s=>pattern.test(s));if(lines.length!==1||engine.split(lines[0]).length!==2)fail('ANCHOR_'+code);return lines[0];};
 const hook=(id,anchor,code)=>({id:'test-'+id,kind:'forward',anchor,code,count:1});
 const runtimeShaLine=line(/^\$script:RuntimePackageSha256 = '[a-f0-9]{64}'$/,'RUNTIME_SHA');
 const runtimeBytesLine=line(/^\$script:RuntimePackageBytes = \d+$/,'RUNTIME_BYTES');
 const runtimeTagLine=line(/^\$script:RuntimeBuildTag = '[^']+'$/,'RUNTIME_TAG');
 // The product filename must match the separately approved owner archive.
 // A TEST build may change runtime bytes, never silently switch product versions.
 if(!engine.includes(`$script:RuntimePackageFilename = '${derived.packageName}'`))fail('TEST_OWNER_VERSION_MISMATCH');
 const download=line(/^ {8}Get-VerifiedDownload \$script:BundleUrl \$zip \$script:BundleSha256 \$script:BundleBytes @\('financialbrain\.ai'\)$/,'DOWNLOAD');
 const fallback=["        $zip=$embedded","    } else {",download,"    }"].join('\n');
 if(engine.split(fallback).length!==2)fail('ANCHOR_DOWNLOAD');
 const overlay={schema:1,kind:'financial-brain-setup-test-overlay',
 expectedSha256:{'setup.ps1':plan.files['setup.ps1'].sha256,'start.ps1':plan.files['start.ps1'].sha256},
 generatedSha256:{'start.ps1':sha(rendered.bytes)},files:{'setup.ps1':[
 hook('bundle-sha',line(/^\$script:BundleSha256 = '[a-f0-9]{64}'$/,'BUNDLE_SHA'),`$script:BundleSha256 = '${sha(testZip)}'`),
 hook('bundle-bytes',line(/^\$script:BundleBytes = \d+$/,'BUNDLE_BYTES'),`$script:BundleBytes = ${testZip.length}`),
 hook('runtime-sha', runtimeShaLine,`$script:RuntimePackageSha256 = '${identity.package_sha256}'`),
 hook('runtime-bytes', runtimeBytesLine+'\n'+runtimeTagLine,`$script:RuntimePackageBytes = ${archive.length}\n$script:RuntimeBuildTag = '${identity.source_sha}'`),
 hook('bundle-source',fallback, fallback.replace(download, [
   "        if (-not $env:BRAIN_SETUP_TEST_BUNDLE) { throw 'TEST_BUNDLE_MISSING' }",
   "        Copy-Item -LiteralPath $env:BRAIN_SETUP_TEST_BUNDLE -Destination $zip",
   "        if ((Get-Item -LiteralPath $zip).Length -ne $script:BundleBytes -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -cne $script:BundleSha256) { throw 'DOWNLOAD_HASH' }",
 ].join('\n')))], 'start.ps1':[]}};
 const summary={schema:1,verifiedHooks,ownerZipSha256:sha(ownerZipBytes),testZipSha256:sha(testZip),testZipBytes:testZip.length,testPackageSha256:identity.package_sha256,testPackageBytes:archive.length,testPackageFiles:identity.package_file_count,testIdentitySha256:sha(receipt),testRuntimeSha256:identity.runtime_payload_sha256,testSourceSha:identity.source_sha,startSha256:sha(rendered.bytes)};
 mkdirSync(out,{recursive:true});
 for(const [name,bytes] of [['test-client.zip',testZip],['engine-hooks.test-overlay.json',JSON.stringify(overlay,null,2)+'\n'],['test-bundle.json',JSON.stringify(summary,null,2)+'\n']])writeFileSync(join(out,name),bytes,{flag:'wx'});
 console.log('PASS test bundle '+JSON.stringify(summary));
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))makeTestBundle(process.argv.slice(2)).catch(e=>{console.error('FAIL '+(e.code||e.message));process.exitCode=2;});
