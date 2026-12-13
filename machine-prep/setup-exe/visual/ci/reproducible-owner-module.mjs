// Framework csc emits a wall-clock COFF stamp and a random module ID (also
// used in its private implementation type). Stabilize only these fields in
// the two unsigned, single-module owner build outputs, before any readback.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';

const [file, originalId] = process.argv.slice(2);
assert.match(originalId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const bytes = readFileSync(file);
const pe = bytes.readUInt32LE(0x3c);
assert.equal(bytes.toString('ascii', pe, pe + 4), 'PE\0\0');
assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, 'expected PE32+');
const directories = pe + 24 + 112;
assert.equal(bytes.readBigUInt64LE(directories + 4 * 8), 0n, 'expected unsigned input');

function guidBytes(id) {
  const [a,b,c,d,e] = id.split('-').map(part => Buffer.from(part,'hex'));
  return Buffer.concat([a.reverse(), b.reverse(), c.reverse(), d, e]);
}
function uniqueOffset(value) {
  const index = bytes.indexOf(value);
  assert.ok(index >= 0 && index === bytes.lastIndexOf(value), 'expected one compiler metadata field');
  return index;
}
const oldGuid = guidBytes(originalId);
const guidOffset = uniqueOffset(oldGuid);
const prefix = '<PrivateImplementationDetails>{';
const nameOffset = uniqueOffset(prefix + originalId.toUpperCase() + '}') + prefix.length;
bytes.writeUInt32LE(0, pe + 8);
bytes.fill(0, guidOffset, guidOffset + 16);
bytes.fill(0, nameOffset, nameOffset + 36);
// Derive a different stable MVID for every distinct compiled image.
const hash = createHash('sha256').update(bytes).digest('hex');
const stableId = [hash.slice(0,8), hash.slice(8,12), hash.slice(12,16),
  hash.slice(16,20), hash.slice(20,32)].join('-');
guidBytes(stableId).copy(bytes, guidOffset);
bytes.write(stableId.toUpperCase(), nameOffset, 'ascii');
writeFileSync(file, bytes);
