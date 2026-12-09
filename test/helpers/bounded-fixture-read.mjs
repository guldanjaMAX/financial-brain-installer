import assert from 'node:assert/strict';
import {openSync,closeSync,fstatSync,readSync} from 'node:fs';

// Fixture sources are small regular files. Never let a bad size or a growing
// file turn this Git round-trip check into an unbounded read/allocation.
export const MAX_FIXTURE_BYTES=4*1024*1024;
export function readFixtureBytes(path){
 const fd=openSync(path,'r');
 try{
  const stat=fstatSync(fd);
  assert.ok(stat.isFile()&&Number.isSafeInteger(stat.size)&&stat.size>=0&&stat.size<=MAX_FIXTURE_BYTES,'FIXTURE_READ_LIMIT');
  const bytes=Buffer.alloc(stat.size);let at=0;
  while(at<bytes.length){
   const count=readSync(fd,bytes,at,Math.min(64*1024,bytes.length-at),at);
   assert.ok(count>0,'FIXTURE_READ_TRUNCATED');at+=count;
  }
  assert.equal(readSync(fd,Buffer.alloc(1),0,1,at),0,'FIXTURE_READ_GREW');
  assert.equal(fstatSync(fd).size,stat.size,'FIXTURE_READ_CHANGED');
  return bytes;
 }finally{closeSync(fd);}
}
