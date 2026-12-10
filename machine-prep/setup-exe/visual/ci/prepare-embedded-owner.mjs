// Build the reviewed owner client from a pinned historical wrapper ZIP and
// this candidate's npm pack. Nothing in the input kit is executed or published.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { sha256, verifyArchiveIdentity } from '../../bundle-identity.mjs';
import { checksums, readOwnerZip, renderOwnerStart, verifyChecksums, writeOwnerZip } from '../../make-owner-kit.mjs';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../../../../scripts/runtime-identity-receipt.mjs';

const reviewed = join(dirname(dirname(fileURLToPath(import.meta.url))), 'embedded-owner');
const pins = JSON.parse(readFileSync(join(reviewed, 'candidate-pins.json')));
const kit = JSON.parse(readFileSync(join(reviewed, 'owner-kit-pins.json')));
const [referencePath, packedPath, output] = process.argv.slice(2);

function normalizeWindowsPack(packed) {
  if (sha256(packed) === pins.package_sha256) return packed;
  // npm pack on Windows removes this executable bit. Restore the reviewed
  // tar header and checksum, then require the exact full compressed digest.
  const tar = gunzipSync(packed);
  let restored = 0;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const name = header.toString('utf8', 0, 100).split('\0')[0];
    const size = Number.parseInt(header.toString('ascii', 124, 136).trim(), 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0);
    if (name === 'package/node_modules/@e965/xlsx/bin/xlsx.njs') {
      assert.equal(Number.parseInt(header.toString('ascii', 100, 108), 8), 0o644);
      header.write('0000755\0', 100, 8, 'ascii');
      header.fill(0x20, 148, 156);
      const sum = header.reduce((total, byte) => total + byte, 0);
      header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      restored++;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  assert.equal(restored, 1, 'OWNER_PACK_EXECUTABLE_HEADER');
  return gzipSync(tar, { level: 9 });
}

function replaceExact(text, pattern, replacement, expected) {
  assert.equal([...text.matchAll(pattern)].length, expected, 'OWNER_CLIENT_RENDER_ANCHOR');
  return text.replace(pattern, replacement);
}

const reference = readFileSync(referencePath);
assert.equal(reference.length, 8641295);
assert.equal(sha256(reference), 'e2596377645ff17d14d7159b2954371ea1a297f93396504c2b306131fb86a2a5');
const source = readOwnerZip(reference);
verifyChecksums(source);
const archive = normalizeWindowsPack(readFileSync(packedPath));
assert.equal(archive.length, pins.package_bytes);
assert.equal(sha256(archive), pins.package_sha256);
const identity = runtimeIdentityReceiptBytes(createRuntimeIdentityReceipt({
  sourceSha: pins.source_sha,
  packageFilename: pins.package_filename,
  packageVersion: pins.package_version,
  packageBytes: pins.package_bytes,
  packageFileCount: kit.package_file_count,
  packageSha256: pins.package_sha256,
  identityScheme: 'brain.runtime-payload.sha256.v1',
  runtimePayloadSha256: '51b91345ff82173c0b23791e75b3e58604c8261ff257d595c8984c53cbeae1f6',
}));
assert.equal(identity.length, pins.identity_bytes);
assert.equal(sha256(identity), pins.identity_sha256);
const runtime = verifyArchiveIdentity(archive, identity);

const entries = source.filter(({ name }) => !/^brain-installer-.*\.(?:tgz|json)$/.test(name) && name !== 'SHA256SUMS');
for (const entry of entries) {
  let bytes = entry.data;
  if (entry.name === 'start.ps1') bytes = renderOwnerStart(bytes, runtime).bytes;
  let text = bytes.toString('utf8').replaceAll('\r\n', '\n');
  if (entry.name === 'start.ps1') {
    text = replaceExact(text, /Financial Brain Setup 0\.4\.36/g, 'Financial Brain Setup 0.4.46', 2);
    text = replaceExact(text, /^    \$legacy=\$AllowRunFiles[^\n]*(?:\n[^\n]* -and){3}\n        \(Get-Content -LiteralPath \$ready -Raw\)[^\n]*/gm, () => '    $legacy=$false', 1);
  }
  if (entry.name === 'start.ps1' || entry.name === 'steps.ps1') {
    text = replaceExact(text, /FinancialBrainClient\\0436/g, 'FinancialBrainClient\\0445', entry.name === 'start.ps1' ? 2 : 1);
  }
  if (entry.name.endsWith('.cmd')) text = text.replaceAll('\n', '\r\n');
  entry.data = Buffer.from(text);
}
entries.push({ name: pins.package_filename, data: archive }, { name: pins.identity_filename, data: identity });
entries.push({ name: 'SHA256SUMS', data: checksums(entries) });
entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
const zip = writeOwnerZip(entries);
assert.equal(zip.length, kit.zip_bytes);
assert.equal(sha256(zip), kit.zip_sha256);
verifyChecksums(readOwnerZip(zip));
writeFileSync(output, zip, { flag: 'wx' });
console.log('PASS rebuilt owner client matches the exact ZIP, runtime and source pins');
