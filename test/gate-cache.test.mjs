import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { materializeVerifiedBundleCache, resolveNpmCacheContentRoot } from '../operations/package-bundle-verifier.mjs';
import { prepareGateCache } from '../scripts/prepare-test-gate-cache.mjs';

for (const mode of ['present', 'missing', 'corrupt', 'foreign-optional']) test(`private gate cache verifies locked objects: ${mode}`, () => {
  const root = mkdtempSync(join(tmpdir(), 'gate-cache-'));
  let materialized = 0;
  try {
    const source = join(root, 'source'), destination = join(root, 'destination');
    const bytes = Buffer.from('independent synthetic archive');
    const digest = createHash('sha512').update(bytes).digest('hex');
    const content = join(source, '_cacache/content-v2/sha512');
    const path = join(content, digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (mode !== 'missing') writeFileSync(path, mode === 'corrupt' ? 'changed' : bytes);
    const packages = { 'node_modules/synthetic': { integrity: 'sha512-' + Buffer.from(digest, 'hex').toString('base64') } };
    if (mode === 'foreign-optional') packages['node_modules/other-platform'] = {
      integrity: 'sha512-' + Buffer.alloc(64, 42).toString('base64'), optional: true, os: ['other-platform'],
    };
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages }));
    const manifest = { bundles: Array.from({ length: 10 }, (_, i) => ({ name: `synthetic-${i}` })), inventory_sha256: 'a'.repeat(64) };
    mkdirSync(join(root, 'privacy'));
    writeFileSync(join(root, 'privacy/reviewed-package-bundles.json'), JSON.stringify(manifest));
    const run = () => prepareGateCache({ root, source, destination, materialize({ destinationCacheContentRoot }) {
      materialized++; mkdirSync(destinationCacheContentRoot, { recursive: true, mode: 0o700 }); return { bundle_count: manifest.bundles.length, inventory_sha256: manifest.inventory_sha256 };
    } });
    if (mode === 'corrupt') assert.throws(run, /integrity mismatch/);
    else {
      const report = run();
      assert.equal(report.ready, ['present', 'foreign-optional'].includes(mode));
      assert.equal(report.missing, ['missing', 'foreign-optional'].includes(mode) ? 1 : 0);
      assert.equal(report.missingRequired, mode === 'missing' ? 1 : 0);
      assert.match(report.inventorySha256, /^[a-f0-9]{64}$/);
      assert.throws(run, /must be new/);
    }
    assert.equal(materialized, 1, 'bundle verification boundary was reached exactly once');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const repository = fileURLToPath(new URL('../', import.meta.url));
for (const mode of ['complete', 'missing', 'extra', 'altered']) test(`current reviewed archives reach the real gate verifier: ${mode}`, () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'reviewed-gate-cache-')));
  const source = join(fixture, 'source');
  const destination = join(fixture, 'destination');
  const manifest = JSON.parse(readFileSync(join(repository, 'privacy/reviewed-package-bundles.json')));
  let dispatched = 0, writes = 0;
  try {
    const seeded = materializeVerifiedBundleCache({ root: repository,
      sourceCacheContentRoot: resolveNpmCacheContentRoot(),
      destinationCacheContentRoot: join(source, '_cacache/content-v2/sha512') });
    assert.equal(seeded.bundle_count, 11, 'all eleven archives exist before the fault');
    const digest = Buffer.from(manifest.bundles[0].integrity.slice(7), 'base64').toString('hex');
    const archive = join(seeded.cache_content_root, digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
    if (mode === 'missing') rmSync(archive);
    if (mode === 'altered') writeFileSync(archive, Buffer.from('altered archive'));
    const run = () => prepareGateCache({ root: repository, source, destination, materialize(options) {
      dispatched++;
      return materializeVerifiedBundleCache({ ...options, writeArchive(path, bytes, flags) {
        writes++;
        writeFileSync(path, bytes, flags);
        if (mode === 'extra' && writes === 1) writeFileSync(join(dirname(path), 'unexpected-archive'), 'extra', { mode: 0o600 });
      } });
    } });
    if (mode === 'complete') {
      const report = run();
      assert.equal(report.reviewedBundles, 11);
      assert.match(report.inventorySha256, /^[a-f0-9]{64}$/);
      assert.equal(writes, 11, 'every reviewed archive was copied through the real verifier');
    } else {
      const code = mode === 'missing' ? 'PACKAGE_BUNDLE_CACHE_ARCHIVE_INVALID'
        : mode === 'altered' ? 'PACKAGE_BUNDLE_CACHE_INTEGRITY_MISMATCH' : 'PACKAGE_BUNDLE_CACHE_DESTINATION_INVALID';
      assert.throws(run, error => error.code === code);
      if (mode === 'extra') assert.equal(writes, 11, 'extra object reached the complete destination inventory decision');
    }
    assert.equal(dispatched, 1, 'the real archive verification decision was reached');
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
