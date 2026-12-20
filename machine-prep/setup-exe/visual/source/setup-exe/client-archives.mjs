import {readFileSync, readdirSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {deflateRawSync, inflateRawSync, crc32} from 'node:zlib';

const fail = code => { throw new Error(code); };
// ---- ZIP (stored/deflate, no extras, no data descriptors) ----
export function readZip(bytes) {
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
    if (data.length !== size) fail('ZIP_SIZE');
    entries.push({ name, time, date, data });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}
export function writeZip(entries) {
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

// ---- tar: rewrite the owner ustar stream in place, keeping order, modes and times ----
export function rewriteTar(tar, packageRoot) {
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
      if (statSync(path).isDirectory()) walk(path); else files.push('package/' + relative(packageRoot, path).split('\\').join('/'));
    }
  })(packageRoot);
  if (files.length !== seen.size || files.some(name => !seen.has(name))) fail('TEST_PACKAGE_FILE_SET'); // same 1013 files
  blocks.push(Buffer.alloc(1024));
  return { tar: Buffer.concat(blocks), changed, count: seen.size };
}
