import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(new URL('../src/lib/ledger-answer.js', import.meta.url), 'utf8');
function generated(module) {
  const env = { BRAIN_NO_WRANGLER_LOGIN: '1', SIMPLEFIN_DAY_ONE_STRICT: '1' };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR'])
    if (process.env[key]) env[key] = process.env[key];
  if (module) env.SIMPLEFIN_DAY_ONE_ANSWER_MODULE = module;
  return spawnSync(process.execPath, ['--test', 'worker/test/simplefin-day-one-generated.test.mjs'],
    { cwd: root, env, encoding: 'utf8', timeout: 120000 });
}
function generatedReceipt(result) {
  const line = result.stdout.split('\n').find(value => value.includes('{"cases":648'));
  assert.ok(line, 'the real 648-question decision loop reached its diagnostic');
  const receipt = JSON.parse(line.slice(line.indexOf('{')));
  assert.equal(receipt.cases, 648);
  return receipt;
}
test('unmodified day-one generator is a green control for every mutant', () => {
  const result = generated();
  assert.equal(result.status, 0, 'the unchanged generator must pass before a mutant failure is credited');
  assert.equal(generatedReceipt(result).wrong_figures, 0);
});
const mutations = [
  ['errored account dropped', 'institution-disclosure', text => text.replace('accounts = inventory;',
    "accounts = inventory.filter(a => !a.members.some(m => m.institution_status === 'error')); ")],
  ['backfill not disclosed', 'account-history-notice', text => text.replace(/      lines\.push\(`\$\{name\}: history is still loading[^\n]+\n/, '')],
  ['card purchase excluded from spending', 'liability-expense-membership', text => text.replace('const ordinary = membership.ordinary.filter(row =>',
    "const ordinary = membership.ordinary.filter(row => bySlug.get(row.effective_account_slug)?.account_kind !== 'card' &&")],
];

for (const [name, group, mutate] of mutations) test(`day-one mutant killed: ${name}`, () => {
  // Preserve relative imports in an isolated system-temp copy. The reviewed
  // source is never mutated, including when an assertion or child fails.
  const directory = mkdtempSync(join(tmpdir(), 'day-one-mutant-'));
  const target = pathToFileURL(join(directory, 'src', 'lib', 'ledger-answer.js'));
  const changed = mutate(source);
  assert.notEqual(changed, source, 'mutation reached its decision site');
  try {
    cpSync(new URL('../src/', import.meta.url), join(directory, 'src'), { recursive: true });
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    writeFileSync(target, changed);
    const result = generated(target.href);
    assert.equal(result.status, 1, 'mutant must fail assertions, without a crash or timeout');
    assert.match(result.stdout + result.stderr, /AssertionError/);
    const receipt = generatedReceipt(result);
    if (group === 'account-history-notice') {
      // A generic "partial" note still satisfies the finder. The exact
      // account notice is guarded by the separate reached positive control.
      assert.match(result.stdout, /✔ 648 seeded first-day questions/,
        'the generated amount and reached-ledger controls stay green');
      assert.match(result.stdout, /✖ loading history and unknown kind notices name the account even on a refused total/,
        'the mutant fails its exact account-history notice assertion');
    } else {
      assert.ok(receipt.groups.some(value => value.group === group && value.count > 0),
        'the mutant must reach and fail its intended property group');
      assert.match(result.stdout + result.stderr, /ungrouped or new numerical failure/,
        'the ledger-answer and nonempty passing controls precede the property failure');
    }
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()), 'cleanup stays in system temp');
    rmSync(directory, { recursive: true, force: true });
  }
});
