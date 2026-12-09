#!/usr/bin/env node
// NEW offline OWNER builder. The frozen live ZIP supplies the enclosing files;
// an npm archive alone does not contain them. Never execute either input.
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inflateRawSync,crc32} from 'node:zlib';
import {sha256,verifyArchiveIdentity,renderClientStart,reverseReplacements} from './bundle-identity.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const fail=code=>{throw new Error(code);};
const MAX=128*1024*1024;
const frozen=Object.freeze({sha256:'e2596377645ff17d14d7159b2954371ea1a297f93396504c2b306131fb86a2a5',bytes:8641295});
function names(entries){
 const seen=new Set();
 for(const {name,data} of entries){
  if(!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)||/[. ]$/.test(name)||/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name))fail('OWNER_KIT_ZIP_PATH');
  if(seen.has(name.toLowerCase()))fail('OWNER_KIT_ZIP_DUPLICATE');seen.add(name.toLowerCase());
  if(!Buffer.isBuffer(data)||data.length>MAX)fail('OWNER_KIT_ZIP_LIMIT');
 }
 if(!entries.length||entries.length>64||entries.reduce((n,e)=>n+e.data.length,0)>2*MAX)fail('OWNER_KIT_ZIP_LIMIT');
}
// Bounded single-disk ZIP32 reader. Compare local and central records; reject
// links, aliases, overlap, encryption, ZIP64 and unaccounted prefix/trailer data.
export function readOwnerZip(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length<22||bytes.length>2*MAX)fail('OWNER_KIT_ZIP_LIMIT');
 const end=bytes.length-22;
 if(bytes.readUInt32LE(end)!==0x06054b50||bytes.readUInt16LE(end+20)!==0||bytes.readUInt16LE(end+4)||bytes.readUInt16LE(end+6))fail('OWNER_KIT_ZIP_END');
 const count=bytes.readUInt16LE(end+10),size=bytes.readUInt32LE(end+12),central=bytes.readUInt32LE(end+16);
 if(!count||count>64||bytes.readUInt16LE(end+8)!==count||central+size!==end)fail('OWNER_KIT_ZIP_CENTRAL');
 let at=central;const entries=[],ranges=[];
 for(let i=0;i<count;i++){
  if(at+46>end||bytes.readUInt32LE(at)!==0x02014b50)fail('OWNER_KIT_ZIP_CENTRAL');
  const flags=bytes.readUInt16LE(at+8),method=bytes.readUInt16LE(at+10),crc=bytes.readUInt32LE(at+16),packed=bytes.readUInt32LE(at+20),length=bytes.readUInt32LE(at+24);
  const nl=bytes.readUInt16LE(at+28),extra=bytes.readUInt16LE(at+30),comment=bytes.readUInt16LE(at+32),local=bytes.readUInt32LE(at+42);
  const type=(bytes.readUInt32LE(at+38)>>>16)&0xf000;
  if((flags&~0x080e)||(flags&1)||![0,8].includes(method)||length>MAX||packed>MAX||![0,0x8000].includes(type)||bytes.readUInt16LE(at+34))fail('OWNER_KIT_ZIP_TYPE');
  if(!nl||nl>255||at+46+nl+extra+comment>end||local+30>central||bytes.readUInt32LE(local)!==0x04034b50)fail('OWNER_KIT_ZIP_LOCAL');
  const nameBytes=bytes.subarray(at+46,at+46+nl),name=nameBytes.toString('utf8');
  const localNl=bytes.readUInt16LE(local+26),start=local+30+localNl+bytes.readUInt16LE(local+28),finish=start+packed;
  if(bytes.readUInt16LE(local+6)!==flags||bytes.readUInt16LE(local+8)!==method||localNl!==nl||!bytes.subarray(local+30,local+30+nl).equals(nameBytes)||finish>central)fail('OWNER_KIT_ZIP_LOCAL');
  let rangeEnd=finish;
  if(flags&8){
   const descriptor=finish+(finish+4<=central&&bytes.readUInt32LE(finish)===0x08074b50?4:0);
   if(descriptor+12>central||bytes.readUInt32LE(descriptor)!==crc||bytes.readUInt32LE(descriptor+4)!==packed||bytes.readUInt32LE(descriptor+8)!==length)fail('OWNER_KIT_ZIP_DESCRIPTOR');
   rangeEnd=descriptor+12;
  }else if(bytes.readUInt32LE(local+14)!==crc||bytes.readUInt32LE(local+18)!==packed||bytes.readUInt32LE(local+22)!==length)fail('OWNER_KIT_ZIP_LOCAL');
  const compressed=bytes.subarray(start,finish),data=method===0?Buffer.from(compressed):inflateRawSync(compressed,{maxOutputLength:MAX});
  if(data.length!==length||crc32(data)!==crc)fail('OWNER_KIT_ZIP_CRC');
  entries.push({name,data});ranges.push([local,rangeEnd]);at+=46+nl+extra+comment;
 }
 ranges.sort((a,b)=>a[0]-b[0]);let cursor=0;
 for(const [start,end] of ranges){if(start!==cursor)fail('OWNER_KIT_ZIP_OVERLAP');cursor=end;}
 if(cursor!==central||at!==end)fail('OWNER_KIT_ZIP_CENTRAL');
 names(entries);return entries;
}
// Stored entries with a fixed 1980-01-01 DOS timestamp. Identical input bytes
// produce identical output bytes, independent of locale, time and host zlib.
export function writeOwnerZip(entries){
 names(entries);const locals=[],centrals=[];let offset=0;
 for(const {name,data} of entries){
  const nameBytes=Buffer.from(name),crc=crc32(data),local=Buffer.alloc(30),central=Buffer.alloc(46);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(0x800,6);local.writeUInt16LE(33,12);
  local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(nameBytes.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(0x800,8);central.writeUInt16LE(33,14);
  central.writeUInt32LE(crc,16);central.writeUInt32LE(data.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(nameBytes.length,28);central.writeUInt32LE(offset,42);
  locals.push(local,nameBytes,data);centrals.push(central,nameBytes);offset+=30+nameBytes.length+data.length;
 }
 const table=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(table.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,table,end]);
}
export function checksums(entries){
 return Buffer.from([...entries].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0).map(e=>sha256(e.data)+'  '+e.name).join('\n')+'\n');
}
export function verifyChecksums(entries){
 names(entries);const member=entries.find(e=>e.name==='SHA256SUMS');if(!member)fail('OWNER_KIT_CHECKSUM_MISSING');
 const rows=member.data.toString('utf8').replace(/\r\n/g,'\n').split('\n');if(rows.at(-1)==='')rows.pop();
 const seen=new Set();
 for(const row of rows){
  const match=/^([a-f0-9]{64})  (.+)$/.exec(row);if(!match||match[2]==='SHA256SUMS'||seen.has(match[2]))fail('OWNER_KIT_CHECKSUM_FORMAT');
  seen.add(match[2]);const file=entries.find(e=>e.name===match[2]);if(!file||sha256(file.data)!==match[1])fail('OWNER_KIT_CHECKSUM_HASH');
 }
 if(seen.size!==entries.length-1)fail('OWNER_KIT_CHECKSUM_COUNT');return seen.size;
}
export function verifyHooks(files,plan){
 if(plan?.schema!==1||Object.keys(plan.files||{}).sort().join(',')!=='setup.ps1,start.ps1,steps.ps1')fail('OWNER_KIT_HOOK_PLAN');
 let count=0;
 for(const [name,spec] of Object.entries(plan.files)){
  if(!files[name]||sha256(files[name])!==spec.sha256)fail('OWNER_KIT_HOOK_SOURCE_HASH');
  let text=files[name].toString('utf8').replace(/\r\n/g,'\n');const original=text,undo=[];
  if(!Array.isArray(spec.hooks)||!spec.hooks.length)fail('OWNER_KIT_HOOK_PLAN');
  for(const hook of spec.hooks){
   if(!hook.anchor||!Number.isSafeInteger(hook.count)||hook.count<1||!['before','after','forward'].includes(hook.kind)||typeof hook.code!=='string')fail('OWNER_KIT_HOOK_PLAN');
   const hits=[];let at=0;
   while((at=text.indexOf(hook.anchor,at))>=0){hits.push(at);at+=hook.anchor.length;}
   if(hits.length!==hook.count)fail('OWNER_KIT_HOOK_ANCHOR');
   const replacement=hook.kind==='before'?hook.code+'\n'+hook.anchor:hook.kind==='after'?hook.anchor+'\n'+hook.code:hook.code;
   for(const offset of hits.reverse()){text=text.slice(0,offset)+replacement+text.slice(offset+hook.anchor.length);undo.push({offset,before:hook.anchor,after:replacement});}
   count++;
  }
  for(const {offset,before,after} of undo.reverse()){
   if(text.slice(offset,offset+after.length)!==after)fail('OWNER_KIT_HOOK_REVERSE');text=text.slice(0,offset)+before+text.slice(offset+after.length);
  }
  if(text!==original)fail('OWNER_KIT_HOOK_REVERSE');
 }
 return count;
}
export function renderOwnerStart(original,derived){
 const rendered=renderClientStart(original,derived);let bytes=rendered.bytes;const replacements=[];
 const old=original.toString().match(/\$identity\.package_version -cne '([0-9.]+)'/)?.[1];if(!old)fail('OWNER_KIT_VERSION_ANCHOR');
 // TEST's renderer only needs same-version runtime changes. OWNER recuts also
 // change the real --version decision and the two fallback guidance lines.
 for(const [before,after,expected] of [[".Trim() -cne '"+old+"'",".Trim() -cne '"+derived.receipt.package_version+"'",1],
  ['pinned to version '+old+'.','pinned to version '+derived.receipt.package_version+'.',2]]){
  const text=bytes.toString(),hits=[];let at=0;while((at=text.indexOf(before,at))>=0){hits.push(at);at+=before.length;}
  if(hits.length!==expected)fail('OWNER_KIT_VERSION_ANCHOR');
  for(const pos of hits.reverse()){
   const offset=Buffer.byteLength(text.slice(0,pos));replacements.push({offset,before,after});bytes=Buffer.concat([bytes.subarray(0,offset),Buffer.from(after),bytes.subarray(offset+Buffer.byteLength(before))]);
  }
 }
 const result={bytes,identityReplacements:rendered.replacements,versionReplacements:replacements};
 if(!reverseOwnerStart(result).equals(original))fail('OWNER_KIT_START_REVERSE');return result;
}
export function reverseOwnerStart(rendered){return reverseReplacements(reverseReplacements(rendered.bytes,rendered.versionReplacements),rendered.identityReplacements);}
function readInput(path){
 if(!existsSync(path)||!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())fail('OWNER_KIT_INPUT_FILE');
 const bytes=readFileSync(path);if(bytes.length>MAX)fail('OWNER_KIT_INPUT_LIMIT');return bytes;
}
function assignment(engine,name,value){
 const pattern=new RegExp('^\\$script:'+name+' = [^\\r\\n]+$','gm'),hits=[...engine.matchAll(pattern)];if(hits.length!==1)fail('OWNER_KIT_ENGINE_ANCHOR');
 return engine.replace(pattern,()=>'$script:'+name+' = '+value);
}
export function verifyWrapperCompatibility(entries,oldVersion,oldPackage,oldIdentity){
 let checked=0;
 for(const {name,data} of entries){
  if(name==='start.ps1'||name==='steps.ps1'||!(/\.(?:cmd|mjs|txt)$/i.test(name)))continue;
  checked++;const text=data.toString('utf8');
  // These sources are unavailable in the handoff. A source-kit pin proves
  // provenance, not compatibility with a different runtime version. Stop for
  // a source review if its other launchers/checkers/instructions name the old
  // runtime; do not silently version-replace arbitrary executable content.
  if([oldVersion,oldPackage,oldIdentity].some(token=>text.includes(token)))fail('OWNER_KIT_WRAPPER_REVIEW_REQUIRED');
 }
 if(checked!==8)fail('OWNER_KIT_WRAPPER_COUNT');return checked;
}
export function prepareOwnerKit({ownerZip,derived,engine,plan}){
 if(ownerZip.length!==frozen.bytes||sha256(ownerZip)!==frozen.sha256)fail('OWNER_KIT_SOURCE_ZIP_PIN');
 const entries=readOwnerZip(ownerZip),member=name=>entries.find(e=>e.name===name)?.data??fail('OWNER_KIT_SOURCE_MEMBER');
 const inventory=[...(engine.toString().match(/^\$script:BundleFiles = @\(([^\r\n]+)\)$/m)?.[1]||'').matchAll(/'([^']+)'/g)].map(m=>m[1]);
 if(inventory.length!==14||JSON.stringify(inventory.sort())!==JSON.stringify(entries.map(e=>e.name).sort()))fail('OWNER_KIT_SOURCE_INVENTORY');
 verifyChecksums(entries);
 const files={'setup.ps1':engine,'start.ps1':member('start.ps1'),'steps.ps1':member('steps.ps1')};verifyHooks(files,plan);
 const oldPackage=inventory.filter(name=>/^brain-installer-[0-9.]+\.tgz$/.test(name));
 const oldIdentity=inventory.filter(name=>/^brain-installer-[0-9.]+-runtime-identity\.json$/.test(name));
 if(oldPackage.length!==1||oldIdentity.length!==1)fail('OWNER_KIT_SOURCE_RUNTIME_COUNT');
 const previous=verifyArchiveIdentity(member(oldPackage[0]),member(oldIdentity[0]));
 verifyWrapperCompatibility(entries,previous.receipt.package_version,oldPackage[0],oldIdentity[0]);
 const rendered=renderOwnerStart(files['start.ps1'],derived);
 const next=entries.filter(e=>![oldPackage[0],oldIdentity[0],'SHA256SUMS'].includes(e.name)).map(e=>({...e,data:e.name==='start.ps1'?rendered.bytes:e.data}));
 next.push({name:derived.packageName,data:derived.archive},{name:derived.identityName,data:derived.identityBytes});
 next.push({name:'SHA256SUMS',data:checksums(next)});next.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
 const zip=writeOwnerZip(next),readback=readOwnerZip(zip);verifyChecksums(readback);
 for(const entry of next)if(!readback.find(e=>e.name===entry.name)?.data.equals(entry.data))fail('OWNER_KIT_READBACK_BYTES');
 verifyArchiveIdentity(readback.find(e=>e.name===derived.packageName).data,readback.find(e=>e.name===derived.identityName).data);
 const filename='financial-brain-'+derived.receipt.package_version+'-'+sha256(zip).slice(0,16)+'.zip';
 const pins={BundleUrl:"'https://financialbrain.ai/download/"+filename+"'",BundleSha256:"'"+sha256(zip)+"'",BundleBytes:zip.length,
  RuntimePackageFilename:"'"+derived.packageName+"'",RuntimePackageSha256:"'"+derived.receipt.package_sha256+"'",RuntimePackageBytes:derived.archive.length,
  RuntimeBuildTag:"'"+derived.receipt.source_sha+"'",BundleFiles:'@('+next.map(e=>"'"+e.name+"'").join(',')+')'};
 let candidateEngine=engine.toString();for(const [name,value] of Object.entries(pins))candidateEngine=assignment(candidateEngine,name,value);
 const candidateFiles={...files,'setup.ps1':Buffer.from(candidateEngine),'start.ps1':rendered.bytes};
 const candidatePlan=structuredClone(plan);for(const name of Object.keys(candidateFiles))candidatePlan.files[name].sha256=sha256(candidateFiles[name]);
 const verifiedHooks=verifyHooks(candidateFiles,candidatePlan);
 return {zip,filename,candidateEngine:Buffer.from(candidateEngine),candidatePlan,
  receipt:{schema:1,kind:'financial_brain_owner_kit_build',builder:'NEW',sourceZipSha256:frozen.sha256,sourceZipBytes:frozen.bytes,
   package:derived.receipt,identitySha256:sha256(derived.identityBytes),identityBytes:derived.identityBytes.length,
   zipFilename:filename,zipSha256:sha256(zip),zipBytes:zip.length,zipFileCount:next.length,
   startSha256:sha256(rendered.bytes),stepsSha256:sha256(files['steps.ps1']),setupSha256:sha256(candidateFiles['setup.ps1']),
   checksumsSha256:sha256(readback.find(e=>e.name==='SHA256SUMS').data),verifiedHooks,
   builderReadbackVerified:true,independentReadbackRequired:true,nativeGateRequired:true,published:false}};
}
export async function makeOwnerKit(argv){
 const options={};
 for(let i=0;i<argv.length;i+=2){const key=argv[i],value=argv[i+1];if(!['--archive','--identity','--owner-zip','--out'].includes(key)||!value||value.startsWith('--')||options[key])fail('OWNER_KIT_ARGUMENTS');options[key]=value;}
 for(const key of ['--archive','--identity','--out'])if(!options[key])fail('OWNER_KIT_ARGUMENTS');
 const output=resolve(options['--out']);if(existsSync(output))fail('OWNER_KIT_OUTPUT_EXISTS');
 const derived=verifyArchiveIdentity(readInput(resolve(options['--archive'])),readInput(resolve(options['--identity'])));
 const pins=JSON.parse(readFileSync(join(here,'visual/candidate-pins.json')));
 if(derived.receipt.package_sha256!==pins.package_sha256||derived.archive.length!==pins.package_bytes||sha256(derived.identityBytes)!==pins.identity_sha256||derived.identityBytes.length!==pins.identity_bytes||derived.receipt.source_sha!==pins.source_sha||derived.packageName!==pins.package_filename||derived.identityName!==pins.identity_filename||derived.receipt.package_version!==pins.package_version)fail('OWNER_KIT_CANDIDATE_PIN');
 if(!options['--owner-zip'])throw Object.assign(new Error('OWNER_KIT_SOURCE_ZIP_REQUIRED'),{archiveVerified:true,packageFileCount:derived.rows.length});
 let prepared;
 try{
  prepared=prepareOwnerKit({ownerZip:readInput(resolve(options['--owner-zip'])),derived,
   engine:readInput(join(here,'visual/source/setup-exe/engine/setup.ps1')),plan:JSON.parse(readFileSync(join(here,'visual/source/setup-exe/engine-hooks.json')))});
 }catch(error){throw Object.assign(error,{archiveVerified:true,packageFileCount:derived.rows.length});}
 mkdirSync(output,{recursive:true,mode:0o700});
 for(const [name,bytes] of [[prepared.filename,prepared.zip],['KIT-RECEIPT.json',JSON.stringify(prepared.receipt,null,2)+'\n'],
  ['candidate-engine.ps1',prepared.candidateEngine],['candidate-hooks.json',JSON.stringify(prepared.candidatePlan,null,2)+'\n']])writeFileSync(join(output,name),bytes,{flag:'wx',mode:0o600});
 process.stdout.write(JSON.stringify(prepared.receipt)+'\n');return prepared.receipt;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))makeOwnerKit(process.argv.slice(2)).catch(error=>{
 process.stderr.write(JSON.stringify({code:error.message?.startsWith('OWNER_KIT_')?error.message:'OWNER_KIT_INPUT_INVALID',
  archiveVerified:error.archiveVerified===true,...(error.packageFileCount?{packageFileCount:error.packageFileCount}:{})})+'\n');process.exitCode=2;
});
