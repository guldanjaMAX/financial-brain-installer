import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliTestEnvironment } from './helpers/cli-test-environment.mjs';
import { runCliCommandWithCredentialBoundary } from '../brain.mjs';

test('the installed command surface emits exactly one JSON value without exposing ingest logs', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chosen-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), chosen = join(root, 'chosen'); mkdirSync(home); mkdirSync(chosen);
  const path = join(root, 'manifest.json'), config = join(root, 'fixture.json');
  writeFileSync(path, JSON.stringify({ corpora: {} }), { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ home }), { mode: 0o600 });
  const child = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('./fixtures/chosen-folders-cli-preload.mjs', import.meta.url)),
    fileURLToPath(new URL('../brain.mjs', import.meta.url)), 'chosen-folders', 'preview', path, '--input', '-', '--json'], {
    env: cliTestEnvironment(home, { CHOSEN_CLI_FIXTURE: config }), encoding: 'utf8', timeout: 15000,
    input: JSON.stringify({ contract: 'chosen-folders-v1', mode: 'pick', operation: 'replace', paths: [chosen] }),
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.contract, 'chosen-folders-v1'); assert.equal(result.ready, true);
  assert.equal(result.roots.length, 1, 'the real CLI parser and root-binding planner were reached');
  assert.equal(result.count.unit, 'original_files');
  assert.doesNotMatch(child.stdout + child.stderr, /private-output-sentinel|TEST_CREDENTIAL_HELPER_ATTEMPT/u);
});

test('the machine command owns its narrow credential boundary', async () => {
  let reached = 0;
  const result = await runCliCommandWithCredentialBoundary('chosen-folders', () => { reached++; return 'local'; }, {
    withWranglerSession() { assert.fail('folder preview must not inspect a Wrangler session'); },
  });
  assert.equal(reached, 1); assert.equal(result, 'local');
});
