import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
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
    const run = () => prepareGateCache({ root, source, destination, materialize({ destinationCacheContentRoot }) {
      materialized++; mkdirSync(destinationCacheContentRoot, { recursive: true, mode: 0o700 }); return { bundle_count: 4 };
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
