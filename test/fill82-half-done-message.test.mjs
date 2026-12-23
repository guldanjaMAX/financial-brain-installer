// A load that broke off half way must not claim that nothing changed. Made-up file only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdImportBank } from '../brain.mjs';
const answer = async (status, body) => {
  const folder = mkdtempSync(join(tmpdir(), 'fill82-half-')), path = join(folder, 'made-up.csv'), log = console.log; console.log = () => {};
  writeFileSync(path, 'Date,Description,Debit,Credit\n2026-06-02,ORBIT GROCERY,42.49,\n');
  try { await cmdImportBank({ brain: { domain: 'brain.example.com' } }, 'made-up.json', { file: path, account: 'made-up', entity: 'maple-cafe' },
    { resolveAdminKey: () => 'made-up', resolveBaseUrl: async () => 'https://brain.example.com', fetchImpl: async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }) }); return 'done'; }
  catch (error) { return error.message; } finally { console.log = log; rmSync(folder, { recursive: true, force: true }); }
};
test('after a break the helper is told to load the same file again', async () => {
  const said = await answer(500, { error: 'Internal request failure' });
  assert.match(said, /part of this file may already be in\. Load the same file again/); assert.doesNotMatch(said, /Nothing in the ledger changed/);
});
test('a refusal still says that nothing changed', async () => assert.match(await answer(422, { reason: 'made-up reason' }), /made-up reason[\s\S]*Nothing in the ledger changed/));
