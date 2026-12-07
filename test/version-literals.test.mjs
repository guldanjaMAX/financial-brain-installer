import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkTestVersionLiterals, findVersionLiterals } from '../scripts/check-test-version-literals.mjs';
import { CURRENT_VERSION, PREVIOUS_VERSION } from './helpers/package-version.mjs';

test('current and previous package versions never appear as text anywhere under test', () => {
  assert.deepEqual(checkTestVersionLiterals(fileURLToPath(new URL('../', import.meta.url))), []);
});

test('planted plain, filename and escaped regex versions are detected, including nested helpers', () => {
  const root = mkdtempSync(join(tmpdir(), 'version-ban-'));
  try {
    mkdirSync(join(root, 'test/helpers'), { recursive: true });
    for (const [i, text] of [CURRENT_VERSION, `archive-${PREVIOUS_VERSION}.tgz`,
      CURRENT_VERSION.replaceAll('.', '\\.')].entries()) writeFileSync(join(root, `test/helpers/${i}.mjs`), text);
    assert.equal(findVersionLiterals(root, [CURRENT_VERSION, PREVIOUS_VERSION]).length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
