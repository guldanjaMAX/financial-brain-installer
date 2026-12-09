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
 assert.deepEqual(Buffer.from(restored),Buffer.from(live),'only the eight reviewed identity assignments may differ');
}
module.exports={assertEngineIdentity};
