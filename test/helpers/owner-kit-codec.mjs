// Independent test verifier; never import the OWNER ZIP reader/writer here.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {crc32,deflateRawSync,inflateRawSync} from 'node:zlib';
import {readFixtureBytes} from './bounded-fixture-read.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const MAX=16*1024*1024;
export function nodeCodecReadback(file,deflated){
 const bytes=readFixtureBytes(file);assert.ok(bytes.length>=22&&bytes.length<=2*MAX);
 const end=bytes.length-22;assert.equal(bytes.readUInt32LE(end),0x06054b50);
 const count=bytes.readUInt16LE(end+10);assert.ok(count>0&&count<=64);
 let at=bytes.readUInt32LE(end+16),offset=0,total=0;
 assert.equal(at+bytes.readUInt32LE(end+12),end);
 const locals=[],centrals=[],hashes={};
 for(let i=0;i<count;i++){
  assert.ok(at+46<=end);assert.equal(bytes.readUInt32LE(at),0x02014b50);
  const size=bytes.readUInt32LE(at+24),packed=bytes.readUInt32LE(at+20),nl=bytes.readUInt16LE(at+28),local=bytes.readUInt32LE(at+42);
  assert.ok(size<=MAX&&packed<=MAX&&(total+=size)<=2*MAX&&nl>0&&at+46+nl<=end&&local+30<=at);
  const name=bytes.subarray(at+46,at+46+nl),key=name.toString();
  assert.ok(!Object.hasOwn(hashes,key));assert.equal(bytes.readUInt32LE(local),0x04034b50);
  assert.equal(bytes.readUInt16LE(local+6)&9,0,'codec fixtures have no encryption/data descriptors');
  const start=local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28);
  assert.ok(start+packed<=at);
  const method=bytes.readUInt16LE(at+10);assert.ok(method===0||method===8);
  const body=bytes.subarray(start,start+packed),data=method===8?inflateRawSync(body,{maxOutputLength:MAX}):body;
  assert.equal(data.length,size);assert.equal(crc32(data),bytes.readUInt32LE(at+16));
  hashes[key]=sha(data);
  // A separate deflate writer exercises the production reader's method-8 path.
  const compressed=deflateRawSync(data),header=Buffer.from(bytes.subarray(local,local+30)),central=Buffer.from(bytes.subarray(at,at+46));
  header.writeUInt16LE(8,8);header.writeUInt32LE(compressed.length,18);header.writeUInt16LE(0,28);
  central.writeUInt16LE(8,10);central.writeUInt32LE(compressed.length,20);central.writeUInt16LE(0,30);central.writeUInt16LE(0,32);central.writeUInt32LE(offset,42);
  locals.push(header,name,compressed);centrals.push(central,name);offset+=30+name.length+compressed.length;
  at+=46+nl+bytes.readUInt16LE(at+30)+bytes.readUInt16LE(at+32);
 }
 assert.equal(at,end);
 const table=Buffer.concat(centrals),tail=Buffer.from(bytes.subarray(end));
 tail.writeUInt32LE(table.length,12);tail.writeUInt32LE(offset,16);
 writeFileSync(deflated,Buffer.concat([...locals,table,tail]));
 return {implementation:'Node',hashes};
}
export function codecReadback(file,deflated,{runPython=spawnSync}={}){
 const command=process.platform==='win32'?'python':'python3',options={encoding:'utf8',timeout:30000,maxBuffer:64*1024};
 const available=runPython(command,['--version'],options);
 // Windows Store's non-interpreter alias exits 9009 on the native test PC.
 if(available.error?.code==='ENOENT'||available.status===9009)return nodeCodecReadback(file,deflated);
 assert.equal(available.status,0,available.stderr||available.error?.message);
 const result=runPython(command,['-c',
  'import sys,zipfile,hashlib,json\nz=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None\nwith zipfile.ZipFile(sys.argv[2],"w",compression=zipfile.ZIP_DEFLATED) as out:\n for name in z.namelist():out.writestr(name,z.read(name))\nprint(json.dumps({name:hashlib.sha256(z.read(name)).hexdigest() for name in z.namelist()}))',file,deflated],options);
 assert.equal(result.status,0,result.stderr||result.error?.message);
 return {implementation:'Python',hashes:JSON.parse(result.stdout)};
}
