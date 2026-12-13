'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function assertEngineIdentity(live,embedded,root=path.resolve(__dirname,'..')){
 const pins=JSON.parse(fs.readFileSync(path.join(root,'owner-kit-pins.json')));
 const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
 assert.equal(hash(live),pins.legacy_setup_sha256,'working text engine remains frozen');
 assert.equal(hash(embedded),pins.setup_sha256,'candidate engine matches reviewed kit');
 let restored=embedded.toString();
 for(const name of ['BundleUrl','BundleSha256','BundleBytes','RuntimePackageFilename','RuntimePackageSha256','RuntimePackageBytes','RuntimeBuildTag','BundleFiles']){
  const pattern=new RegExp('^\\$script:'+name+' = [^\\r\\n]+$','gm');
  const before=[...live.toString().matchAll(pattern)],after=[...restored.matchAll(pattern)];
  assert.equal(before.length,1,name+' old decision reached');assert.equal(after.length,1,name+' candidate decision reached');
  restored=restored.replace(pattern,()=>before[0][0]);
 }
 const download="    Get-VerifiedDownload $script:BundleUrl $zip $script:BundleSha256 $script:BundleBytes @('financialbrain.ai')\n";
 const start=restored.indexOf("    $embedded=Join-Path (Split-Path $PSScriptRoot -Parent) 'owner-client.zip'\n");
 const end=restored.indexOf('    Add-Type -AssemblyName System.IO.Compression.FileSystem',start);
 assert.ok(start>=0 && end>start,'embedded owner kit decision reached');
 assert.equal(hash(restored.slice(start,end)),'3e0299beb895a6476e3a10b216fa653299e113501ee31b0d9d918a9c65c3b4d0','reviewed embedded transport and guarded fallback');
 restored=restored.slice(0,start)+download+restored.slice(end);
 assert.equal(hash(restored),hash(live),'all bytes outside the reviewed identity and transport changes match');
}
module.exports={assertEngineIdentity};
