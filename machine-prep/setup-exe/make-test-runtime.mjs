#!/usr/bin/env node
// TEST only: preserve the reviewed archive's file set/order/modes/times while
// replacing its files with the checked TEST diff. Never import archive code.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { sha256, verifyArchiveIdentity } from './bundle-identity.mjs';
import { inspectNpmArchiveBytes } from '../../operations/package-bundle-verifier.mjs';
import { deriveUpdateRuntimePayloadSha256 } from '../../operations/update-preview.mjs';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../../scripts/runtime-identity-receipt.mjs';
const fail=code=>{throw new Error(code);};
function rewriteTar(tar, packageRoot) {
  const blocks = []; const seen = new Set(); let at = 0; let changed = 0;
  while (at + 512 <= tar.length) {
    const header = Buffer.from(tar.subarray(at, at + 512));
    if (header.every(byte => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    if (field(257, 6) !== 'ustar' || field(156, 1) !== '0') fail('TAR_ENTRY_TYPE');
    const name = (field(345, 155) ? field(345, 155) + '/' : '') + field(0, 100);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    if (!name.startsWith('package/') || seen.has(name)) fail('TAR_PATH'); seen.add(name);
    let data = tar.subarray(at + 512, at + 512 + size);
    const replacement = readFileSync(join(packageRoot, name.slice('package/'.length)));
    if (!replacement.equals(data)) {
      changed++; data = replacement;
      header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      header.fill(0x20, 148, 156);
      let sum = 0; for (const byte of header) sum += byte;
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    }
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
    at += 512 + size + ((512 - (size % 512)) % 512);
  }
  const files = []; (function walk(directory) {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      if (lstatSync(path).isSymbolicLink()) fail('TEST_PACKAGE_LINK');
      if (lstatSync(path).isDirectory()) walk(path); else files.push('package/' + relative(packageRoot, path).split('\\').join('/'));
    }
  })(packageRoot);
  if (files.length !== seen.size || files.some(name => !seen.has(name))) fail('TEST_PACKAGE_FILE_SET');
  blocks.push(Buffer.alloc(1024));
  return { tar: Buffer.concat(blocks), changed, count: seen.size };
}


try {
 const args={};for(let i=2;i<process.argv.length;i+=2){const k=process.argv[i],v=process.argv[i+1];if(!k?.startsWith('--')||!v||v.startsWith('--')||Object.hasOwn(args,k))fail('ARGUMENT_INVALID');args[k]=v;}
 for(const name of ['owner-archive','owner-identity','test-package','source-sha','out'])if(!args['--'+name])fail('ARGUMENT_'+name);
 const owner=verifyArchiveIdentity(readFileSync(resolve(args['--owner-archive'])),readFileSync(resolve(args['--owner-identity'])));
 const packageRoot=resolve(args['--test-package']),out=resolve(args['--out']);if(existsSync(out))fail('OUT_EXISTS');
 // Reject links before reading any replacement, including linked ancestors.
 if(lstatSync(packageRoot).isSymbolicLink())fail('TEST_PACKAGE_LINK');
 const walk=dir=>{for(const ent of readdirSync(dir,{withFileTypes:true})){const p=join(dir,ent.name);if(ent.isSymbolicLink()||(!ent.isDirectory()&&!ent.isFile()))fail('TEST_PACKAGE_LINK');if(ent.isDirectory())walk(p);}};walk(packageRoot);
 const rewritten=rewriteTar(gunzipSync(owner.archive),packageRoot);if(rewritten.changed<1)fail('TEST_PACKAGE_UNCHANGED');
 const archive=gzipSync(rewritten.tar,{level:9}),{rows,packageJson}=inspectNpmArchiveBytes(archive);
 if(packageJson.version!==owner.receipt.package_version||packageJson.name!=='brain-installer')fail('TEST_PACKAGE_VERSION_CHANGED');
 const receipt=createRuntimeIdentityReceipt({sourceSha:args['--source-sha'],packageFilename:owner.packageName,packageVersion:packageJson.version,packageBytes:archive.length,packageFileCount:rows.length,packageSha256:sha256(archive),identityScheme:'brain.runtime-payload.sha256.v1',runtimePayloadSha256:deriveUpdateRuntimePayloadSha256(rows.map(({path,bytes,sha256})=>({path,bytes,sha256})))});
 const identity=runtimeIdentityReceiptBytes(receipt);verifyArchiveIdentity(archive,identity);
 mkdirSync(out,{recursive:true});writeFileSync(join(out,owner.packageName),archive,{flag:'wx'});writeFileSync(join(out,owner.identityName),identity,{flag:'wx'});
 console.log(JSON.stringify({packageFilename:owner.packageName,identityFilename:owner.identityName,sourceSha:receipt.source_sha,changed:rewritten.changed}));
}catch(e){console.error('FAIL '+(e.code||e.message));process.exitCode=2;}
