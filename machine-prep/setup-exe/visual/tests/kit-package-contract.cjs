'use strict';
// Freeze all five package identity/check sections from the independently read C9 kit.
// The original reviewed-source digest remains provenance; all mutation checks remain.
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const contract=require('./fixtures/kit-package-contract.json');
function packageSections(bytes) {
 const source=bytes.toString().replace(/\r\n/g,'\n'),sections={};
 for(const [name,pattern] of [['payload',/\$script:Payload = @\([\s\S]*?\n\)/],['pins',/\$script:Pins = @\{[\s\S]*?\n\}/]]) {
  const match=source.match(pattern);assert.ok(match,'reached package '+name);sections[name]=match[0];
 }
 for(const name of ['Test-ClientFiles','Test-PackageArchive','Test-ExpandedPackage']) {
  const start=source.indexOf('function '+name+'('),end=source.indexOf('\nfunction ',start+1);
  assert.ok(start>0&&end>start,'reached package decision '+name);sections[name]=source.slice(start,end);
 }
 return sections;
}
function assertKitPackageIdentity(bytes) {
 const sections=packageSections(bytes);let reached=0;
 for(const [name,text] of Object.entries(sections)) {
  reached++;assert.equal(crypto.createHash('sha256').update(text).digest('hex'),contract.sections[name],name+' retains all reviewed package pins and checks');
 }
 assert.equal(reached,5,'nonempty complete product identity contract');return reached;
}
module.exports={assertKitPackageIdentity,packageSections,contract};
