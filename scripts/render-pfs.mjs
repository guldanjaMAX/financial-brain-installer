#!/usr/bin/env node
// Local presentation only. Input is fresh, reviewed report-tool JSON; no
// manifest, credential, provider, browser or installed Brain is accessed.
import { readFileSync, writeFileSync, existsSync, unlinkSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderPfsEvidence } from '../operations/pfs-workbook.mjs';

try {
  const args = process.argv.slice(2), paths = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--input', '--xlsx', '--markdown'].includes(args[i]) || !args[i + 1] || paths[args[i]]) throw new Error('PFS_ARGUMENTS_INVALID');
    paths[args[i]] = resolve(args[i + 1]);
  }
  if (Object.keys(paths).length !== 3 || new Set(Object.values(paths)).size !== 3) throw new Error('PFS_ARGUMENTS_INVALID');
  if (existsSync(paths['--xlsx']) || existsSync(paths['--markdown'])) throw new Error('PFS_OUTPUT_EXISTS');
  if (statSync(paths['--input']).size > 2_000_000) throw new Error('PFS_INPUT_TOO_LARGE');
  const input = JSON.parse(readFileSync(paths['--input'], 'utf8'));
  // Historical replay is a fixture-only API, never an owner export flag.
  if (input.mode && input.mode !== 'balances_only') throw new Error('PFS_BALANCES_ONLY_REQUIRED');
  const output = renderPfsEvidence(input), created = [];
  try {
    for (const [flag, bytes] of [['--xlsx', output.xlsx], ['--markdown', output.markdown]]) {
      writeFileSync(paths[flag], bytes, { flag: 'wx', mode: 0o600 }); created.push(paths[flag]);
      if (!readFileSync(paths[flag]).equals(Buffer.from(bytes))) throw new Error('PFS_READBACK_FAILED');
    }
  } catch (error) {
    for (const path of created) unlinkSync(path);
    throw error;
  }
  console.log('PFS_EXPORTED: workbook and Markdown saved and read back. Missing evidence is listed in both files.');
} catch (error) {
  const code = /^PFS_[A-Z_]+$/.test(error.message) ? error.message : 'PFS_EXPORT_INCOMPLETE';
  console.error(code + ': keep the available answer in chat; review the local input and output locations.');
  process.exitCode = 1;
}
