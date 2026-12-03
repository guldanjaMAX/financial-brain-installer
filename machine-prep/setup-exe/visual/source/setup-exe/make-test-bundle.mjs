#!/usr/bin/env node
// TEST-only build helper. Makes the separate TEST client ZIP and the TEST engine-plan
// overlay that build.ps1 -TestBuild compiles into FinancialBrainSetup-TEST-<v>.exe.
// Offline: no network, no signing, no publishing. The owner ZIP is only read.
//
// node make-test-bundle.mjs --setup-source <installer root> --owner-zip <owner client zip>
//   --test-package <extracted, patched package/ dir> --out <new directory>
//
// Output: test-client.zip (staged by the fleet runner next to the one-shot file, never
// published), engine-hooks.test-overlay.json (input to build.ps1 -TestOverlay) and
// test-bundle.json (hashes for the runner and the report).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync, deflateRawSync, inflateRawSync, crc32 } from 'node:zlib';

const fail = code => { console.error('FAIL ' + code); process.exit(2); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) =>
  index % 2 === 0 ? [...pairs, [value.replace(/^--/, ''), all[index + 1]]] : pairs, []));
for (const name of ['setup-source', 'owner-zip', 'test-package', 'out']) if (!args[name]) fail('ARGUMENT_' + name);
const out = resolve(args.out);
if (existsSync(out)) fail('OUT_EXISTS');

// ---- ZIP (stored/deflate, no extras, no data descriptors) ----
function readZip(bytes) {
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
function writeZip(entries) {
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
      if (statSync(path).isDirectory()) walk(path); else files.push('package/' + relative(packageRoot, path).split('\\').join('/'));
    }
  })(packageRoot);
  if (files.length !== seen.size || files.some(name => !seen.has(name))) fail('TEST_PACKAGE_FILE_SET'); // same 1013 files
  blocks.push(Buffer.alloc(1024));
  return { tar: Buffer.concat(blocks), changed, count: seen.size };
}

const setupRoot = resolve(args['setup-source']);
const engine = readFileSync(join(setupRoot, 'setup.ps1'), 'utf8').replace(/\r\n/g, '\n');
const plan = JSON.parse(readFileSync(join(setupRoot, 'visual/source/setup-exe/engine-hooks.json'), 'utf8'));
const ownerZipBytes = readFileSync(resolve(args['owner-zip']));
const ownerEntries = readZip(ownerZipBytes);
const member = name => ownerEntries.find(entry => entry.name === name)?.data ?? fail('OWNER_ZIP_MEMBER');
if (sha(member('start.ps1')) !== plan.files['start.ps1'].sha256 || sha(member('steps.ps1')) !== plan.files['steps.ps1'].sha256) {
  fail('OWNER_ZIP_NOT_THIS_SETUP'); // the TEST build must change only the package, never the kit scripts
}
const packageName = 'brain-installer-0.4.36.tgz', identityName = 'brain-installer-0.4.36-runtime-identity.json';
const ownerTgz = member(packageName), ownerIdentity = JSON.parse(member(identityName).toString('utf8'));
if (sha(ownerTgz) !== ownerIdentity.package_sha256) fail('OWNER_IDENTITY');
const testPackage = resolve(args['test-package']);
const rewritten = rewriteTar(gunzipSync(ownerTgz), testPackage);
if (rewritten.changed < 1) fail('TEST_PACKAGE_UNCHANGED');
const testTgz = gzipSync(rewritten.tar, { level: 9 });
const { deriveUpdateRuntimePayloadSha256 } = await import(pathToFileURL(join(testPackage, 'operations/update-preview.mjs')).href);
const rows = []; (function walk(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) walk(path);
    else { const bytes = readFileSync(path); rows.push({ path: relative(testPackage, path).split('\\').join('/'), bytes: bytes.length, sha256: sha(bytes) }); }
  }
})(testPackage);
const identity = { ...ownerIdentity, package_bytes: testTgz.length, package_sha256: sha(testTgz),
  runtime_payload_sha256: deriveUpdateRuntimePayloadSha256(rows) };
const identityBytes = Buffer.from(JSON.stringify(identity, null, 2) + '\n', 'utf8');
const replaced = new Map([[packageName, testTgz], [identityName, identityBytes]]);
const sums = ownerEntries.filter(entry => entry.name !== 'SHA256SUMS').map(entry => entry.name).sort()
  .map(name => sha(replaced.get(name) ?? member(name)) + '  ' + name).join('\n') + '\n';
if (sums.split('\n').filter(Boolean).length !== member('SHA256SUMS').toString('utf8').split('\n').filter(Boolean).length) fail('SUMS_COUNT');
replaced.set('SHA256SUMS', Buffer.from(sums, 'utf8'));
const testZip = writeZip(ownerEntries.map(entry => ({ ...entry, data: replaced.get(entry.name) ?? entry.data })));

// ---- engine-plan overlay: forward hooks on exact single lines (count 1, checked here and at run time) ----
const startText = member('start.ps1').toString('utf8').replace(/\r\n/g, '\n');
function line(text, pattern, code) {
  const matches = text.split('\n').filter(value => pattern.test(value));
  if (matches.length !== 1 || text.split(matches[0]).length !== 2) fail('ANCHOR_' + code);
  return matches[0];
}
const hook = (id, anchor, code) => ({ id: 'test-' + id, kind: 'forward', anchor, code, count: 1 });
const bundleLine = line(engine, /^\$script:BundleSha256 = '[0-9a-f]{64}'$/, 'BUNDLE_SHA');
const bytesLine = line(engine, /^\$script:BundleBytes = \d+$/, 'BUNDLE_BYTES');
const runtimeShaLine = line(engine, /^\$script:RuntimePackageSha256 = '[0-9a-f]{64}'$/, 'RUNTIME_SHA');
const runtimeBytesLine = line(engine, /^\$script:RuntimePackageBytes = \d+$/, 'RUNTIME_BYTES');
const downloadLine = line(engine, /^ {4}Get-VerifiedDownload \$script:BundleUrl \$zip \$script:BundleSha256 \$script:BundleBytes @\('financialbrain\.ai'\)$/, 'DOWNLOAD');
const overlay = {
  schema: 1, kind: 'financial-brain-setup-test-overlay',
  expectedSha256: { 'setup.ps1': plan.files['setup.ps1'].sha256, 'start.ps1': plan.files['start.ps1'].sha256 },
  files: {
    'setup.ps1': [
      hook('bundle-sha', bundleLine, `$script:BundleSha256 = '${sha(testZip)}'`),
      hook('bundle-bytes', bytesLine, `$script:BundleBytes = ${testZip.length}`),
      hook('runtime-sha', runtimeShaLine, `$script:RuntimePackageSha256 = '${identity.package_sha256}'`),
      hook('runtime-bytes', runtimeBytesLine, `$script:RuntimePackageBytes = ${testTgz.length}`),
      // TEST only: the runner stages the ZIP; no download, same size and hash checks.
      hook('bundle-source', downloadLine,
        "    if (-not $env:BRAIN_SETUP_TEST_BUNDLE) { throw 'TEST_BUNDLE_MISSING' }\n" +
        "    Copy-Item -LiteralPath $env:BRAIN_SETUP_TEST_BUNDLE -Destination $zip\n" +
        "    if ((Get-Item -LiteralPath $zip).Length -ne $script:BundleBytes -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -cne $script:BundleSha256) { throw 'DOWNLOAD_HASH' }"),
    ],
    'start.ps1': [
      hook('package-pin', line(startText, /^ {4}'brain-installer-0\.4\.36\.tgz' = '[0-9a-f]{64}'$/, 'PACKAGE_PIN'),
        `    'brain-installer-0.4.36.tgz' = '${identity.package_sha256}'`),
      hook('identity-pin', line(startText, /^ {4}'brain-installer-0\.4\.36-runtime-identity\.json' = '[0-9a-f]{64}'$/, 'IDENTITY_PIN'),
        `    'brain-installer-0.4.36-runtime-identity.json' = '${sha(identityBytes)}'`),
      hook('package-bytes', line(startText, /^ {4}\$archiveBytes=if \(\$legacy\) \{ \d+ \} else \{ \d+ \}$/, 'PACKAGE_BYTES'),
        line(startText, /^ {4}\$archiveBytes=if/, 'PACKAGE_BYTES2').replace(/else \{ \d+ \}$/, `else { ${testTgz.length} }`)),
      hook('runtime-pin', line(startText, /^ {4}\$runtimeHash=if \(\$legacy\) \{ '[0-9a-f]{64}' \} else \{ '[0-9a-f]{64}' \}$/, 'RUNTIME_PIN'),
        line(startText, /^ {4}\$runtimeHash=if/, 'RUNTIME_PIN2').replace(/else \{ '[0-9a-f]{64}' \}$/, `else { '${identity.runtime_payload_sha256}' }`)),
    ],
  },
};
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'test-client.zip'), testZip, { flag: 'wx' });
writeFileSync(join(out, 'engine-hooks.test-overlay.json'), JSON.stringify(overlay, null, 2) + '\n', { flag: 'wx' });
const summary = { schema: 1, ownerZipSha256: sha(ownerZipBytes), ownerPackageSha256: ownerIdentity.package_sha256,
  testZipSha256: sha(testZip), testZipBytes: testZip.length, testPackageSha256: identity.package_sha256,
  testPackageBytes: testTgz.length, testPackageFiles: rewritten.count, testPackageFilesChanged: rewritten.changed,
  testIdentitySha256: sha(identityBytes), testRuntimeSha256: identity.runtime_payload_sha256,
  setupOwnerPinMatchesOwnerZip: bundleLine.includes(sha(ownerZipBytes)) };
writeFileSync(join(out, 'test-bundle.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
console.log('PASS test bundle ' + JSON.stringify(summary));
