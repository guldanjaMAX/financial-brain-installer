#!/usr/bin/env node
// Offline only. Never use a developer's npm config or fetch missing archives.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { materializeVerifiedBundleCache, readStableRegularFile } from '../operations/package-bundle-verifier.mjs';

function selectorMatches(values, actual) {
  if (values === undefined) return true;
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) throw new Error('invalid locked platform selector');
  return !values.includes(`!${actual}`) && (!values.some(value => !value.startsWith('!')) || values.includes(actual));
}

export function prepareGateCache({ root, source, destination, materialize = materializeVerifiedBundleCache }) {
  if (existsSync(destination)) throw new Error('gate cache destination must be new');
  const target = join(destination, '_cacache/content-v2/sha512');
  const sourceContent = join(source, '_cacache/content-v2/sha512');
  // The repository verifier proves every archive listed in the reviewed manifest first.
  const bundles = materialize({ root, sourceCacheContentRoot: sourceContent, destinationCacheContentRoot: target });
  const manifest = JSON.parse(readFileSync(join(root, 'privacy/reviewed-package-bundles.json'), 'utf8'));
  if (bundles?.bundle_count !== manifest.bundles.length ||
      bundles.inventory_sha256 !== manifest.inventory_sha256) {
    throw new Error('reviewed bundle manifest identity mismatch');
  }
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  let copied = 0, missing = 0, missingRequired = 0;
  const entries = Object.values(lock.packages).filter(entry => entry.integrity?.startsWith('sha512-'));
  const libc = process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl') : 'none';
  // Copy every available lock object, including foreign optional archives.
  // Only archives that can belong to this host may block its offline gate.
  const required = new Set(entries.filter(entry => entry.optional !== true || (
    selectorMatches(entry.os, process.platform) && selectorMatches(entry.cpu, process.arch) &&
    (process.platform !== 'linux' || selectorMatches(entry.libc, libc))))
    .map(entry => Buffer.from(entry.integrity.slice(7), 'base64').toString('hex')));
  const seen = new Set();
  for (const entry of entries) {
    const hex = Buffer.from(entry.integrity.slice(7), 'base64').toString('hex');
    if (!/^[a-f0-9]{128}$/.test(hex)) throw new Error('invalid locked cache integrity');
    if (seen.has(hex)) continue;
    seen.add(hex);
    const relative = join(hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    const path = join(sourceContent, relative);
    if (!existsSync(path)) { missing++; if (required.has(hex)) missingRequired++; continue; }
    const bytes = readStableRegularFile(path, { root: sourceContent });
    if (createHash('sha512').update(bytes).digest('hex') !== hex) throw new Error('locked cache object integrity mismatch');
    const output = join(target, relative);
    if (!existsSync(output)) {
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 }); copied++;
    }
  }
  const inventory = [];
  const walk = (path, prefix = '') => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child, prefix + entry.name);
      else {
        const bytes = readStableRegularFile(child, { root: target });
        const digest = createHash('sha512').update(bytes).digest('hex');
        if (prefix + entry.name !== digest) throw new Error('cache inventory digest mismatch');
        inventory.push(`${digest} ${bytes.length}`);
      }
    }
  };
  walk(target);
  const inventoryText = inventory.join('\n') + '\n';
  const report = { schema: 'test-gate-cache-v1', ready: missingRequired === 0, cache: resolve(destination),
    reviewedBundles: bundles.bundle_count, lockedObjects: seen.size, copied, missing, missingRequired,
    inventorySha256: createHash('sha256').update(inventoryText).digest('hex') };
  writeFileSync(join(destination, 'inventory.txt'), inventoryText, { mode: 0o600 });
  writeFileSync(join(destination, 'receipt.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--source-cache' || args[2] !== '--dest') throw new Error('invalid options');
    const report = prepareGateCache({ root: fileURLToPath(new URL('../', import.meta.url)), source: resolve(args[1]), destination: resolve(args[3]) });
    console.log(JSON.stringify(report, null, 2)); process.exitCode = report.ready ? 0 : 1;
  } catch (error) {
    console.error(`gate cache: FAIL (${error.code || error.message})`); process.exitCode = 1;
  }
}
