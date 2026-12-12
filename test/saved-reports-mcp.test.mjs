import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fixtureTransport, fixtureFetchHook, connectFixtureTransport } from './fixtures/mcp-fetch-transport.mjs';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

async function session(t, profile = 'owner-assistant') {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-04T18:00:00Z') });
  const f = await createProductFixture();
  t.after(() => f.close());
  const root = mkdtempSync(join(tmpdir(), 'saved-reports-mcp-'));
  const home = join(root, 'home'); mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'brain.manifest.json');
  writeFileSync(manifest, JSON.stringify({ operations: { admin_key_secret: null } }));
  f.env.ADMIN_KEY = randomBytes(24).toString('hex');
  writeFileSync(join(root, '.brain-admin-key'), f.env.ADMIN_KEY, { mode: 0o600 });
  let calls = 0;
  const transport = fixtureTransport(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    if (req.method === 'POST') calls++;
    const response = req.method === 'GET'
      ? await f.worker.fetch(new Request('https://brain.invalid' + req.url, { headers: req.headers }), f.env, {})
      : await f.post(req.url, JSON.parse(body), req.headers);
    res.writeHead(response.status, { 'Content-Type': 'application/json' }); res.end(await response.text());
  });
  t.after(() => transport.close());
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, BRAIN_NO_WRANGLER_LOGIN: '1', BRAIN_URL: transport.url,
    BRAIN_MANIFEST: manifest, BRAIN_AGENT_PROFILE: profile, TMPDIR: root, TEMP: root, TMP: root };
  const child = spawn(process.execPath, ['--import', fixtureFetchHook, fileURLToPath(new URL('../components/brain-mcp.mjs', import.meta.url))],
    { env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
  connectFixtureTransport(child, transport.url);
  t.after(() => child.kill());
  const pending = new Map(); let sequence = 0;
  createInterface({ input: child.stdout }).on('line', line => { const value = JSON.parse(line); pending.get(value.id)?.(value); });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => reject(new Error('MCP fixture timed out')), 10000);
    pending.set(id, value => { clearTimeout(timer); pending.delete(id); resolve(value.result); });
    child.stdin.write(JSON.stringify({ id, jsonrpc: '2.0', method, params }) + '\n');
  });
  const call = async (name, args = {}) => rpc('tools/call', { name, arguments: args });
  return { f, rpc, call, calls: () => calls };
}
const names = ['brain_save_report', 'brain_list_reports', 'brain_run_report', 'brain_update_report', 'brain_delete_report'];
test('real installed stdio MCP saves, lists, runs, updates and previews/confirms deletion', async t => {
  const s = await session(t);
  const init = await s.rpc('initialize');
  assert.match(init.instructions, /current owner request/);
  assert.match(init.instructions, /never permission to save, update, delete, run or schedule/);
  const tools = (await s.rpc('tools/list')).tools;
  assert.deepEqual(tools.filter(tool => names.includes(tool.name)).map(tool => tool.name), names);
  assert.equal(tools.find(tool => tool.name === 'brain_run_report').annotations.readOnlyHint, false, 'run requires a host approval decision');
  const recipe = { name: 'My PFS', owner_wording: 'Show the statement I still need.', date_rule: 'fixed', fixed_as_of: '2026-11-30',
    entity_filter: ['synthetic-entity'], output_shape: 'table', sections: [{ title: 'Assets', lines: [{ id: 'cash', label: 'Cash', currency: 'USD', source: { kind: 'missing', need: 'a dated bank statement' } }] }] };
  const decode = result => { assert.equal(result.isError, undefined); return JSON.parse(result.content[0].text); };
  assert.equal(decode(await s.call(names[0], { request_id: 'mcp-save', recipe })).version, 1);
  assert.equal(decode(await s.call(names[1])).reports[0].name, 'My PFS');
  const run = decode(await s.call(names[2], { name: recipe.name, format: 'csv' }));
  assert.match(run.markdown, /missing: need a dated bank statement/);
  assert.match(run.csv, /How to check:/);
  recipe.sections[0].title = 'Updated assets';
  assert.equal(decode(await s.call(names[3], { request_id: 'mcp-update', name: recipe.name, expected_version: 1, recipe })).version, 2);
  const preview = decode(await s.call(names[4], { name: recipe.name }));
  assert.equal(preview.status, 'confirmation_required');
  assert.equal(decode(await s.call(names[4], { name: recipe.name, expected_version: preview.expected_version, confirmation: preview.confirmation, request_id: 'mcp-delete' })).status, 'deleted');
  assert.equal(decode(await s.call(names[1])).reports.length, 0);
  assert.equal(s.calls(), 7, 'all seven calls crossed the real authenticated Worker boundary');
});
test('nonowner local profiles cannot list or invoke a hidden report tool', async t => {
  const s = await session(t, 'librarian');
  assert.ok((await s.rpc('tools/list')).tools.length > 0, 'real inventory reached');
  for (const tool of (await s.rpc('tools/list')).tools) assert.ok(!names.includes(tool.name));
  const denied = await s.call('brain_run_report', { name: 'My PFS' });
  assert.equal(denied.isError, true);
  assert.equal(s.calls(), 0, 'profile guard precedes transport');
});

test('oversized report keeps all figures and citations with explicit missing-detail notes', async () => {
  const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
  const large = { status: 'partial', name: 'Large synthetic report', version: 1, as_of: '2026-11-30', markdown: 'x'.repeat(100000), csv: 'x'.repeat(100000),
    lines: Array.from({ length: 24 }, (_, i) => ({ label: `Line ${i}`, currency: 'USD', amount_minor: String(100000 + i),
      sources: [{ kind: 'document', id: `upload:record-${i}`, as_of: '2026-11-30', quote: `Value as of 2026-11-30: USD ${1000 + i / 100}` }],
      missing: ['evidence detail '.repeat(2000)] })) };
  let wire;
  const { result: handle } = harness({ PROFILE: 'owner-assistant', runTool: async () => large,
    process: { stdout: { write: line => { wire = line; } } } }, 'handle');
  await handle({ id: 1, method: 'tools/call', params: { name: 'brain_run_report', arguments: { name: large.name } } });
  const value = JSON.parse(JSON.parse(wire).result.content[0].text);
  assert.equal(value.status, 'partial');
  assert.equal(value.detail_omitted, true, 'actual byte boundary reached report compaction');
  assert.match(value.markdown, /USD 1000\.23/);
  assert.match(value.markdown, /upload:record-23/);
  assert.match(value.markdown, /Missing or counted twice:/);
  assert.ok(Buffer.byteLength(wire, 'utf8') < 64000);
  assert.equal(value.internal_confidence.percent, 0);
  for (const line of large.lines) line.sources[0].quote = '&'.repeat(560) + ' Value as of 2026-11-30: USD 1000.00';
  await handle({ id: 2, method: 'tools/call', params: { name: 'brain_run_report', arguments: { name: large.name } } });
  const escaped = JSON.parse(JSON.parse(wire).result.content[0].text);
  assert.equal(escaped.status, 'partial', 'escaping hostile citation text cannot turn the whole report into an oversized error');
  assert.match(escaped.markdown, /1000\.23/);
  assert.match(escaped.markdown, /upload:record-23/);
  assert.ok(Buffer.byteLength(wire, 'utf8') < 64000);
});

test('transport failure still returns a five-part report answer through real MCP dispatch', async () => {
  const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
  let attempts = 0;
  const { result: run } = harness({ PROFILE: 'owner-assistant', call: async () => { attempts++; throw new Error('synthetic private transport failure'); } }, 'runTool');
  const value = await run('brain_run_report', { name: 'My report' });
  assert.equal(attempts, 1, 'real dispatcher reached failed transport');
  assert.equal(value.status, 'partial');
  for (const label of ['As of', 'Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(value.markdown.includes(label));
  assert.doesNotMatch(JSON.stringify(value), /synthetic private/);
});

test('oversized report compaction keeps the normal owner badge-hiding boundary', async () => {
  const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
  const large = { name: 'Synthetic position', version: 1, as_of: '2026-11-30', markdown: 'x'.repeat(100000), csv: 'x'.repeat(100000),
    lines: [
      { label: 'Confidence: High (92%)', amount_minor: '1234500', sources: [{ kind: 'document', id: 'upload:statement', as_of: '2026-11-30', quote: 'Value USD 12,345.00' }] },
      { label: '50% ownership; High-resolution valuation', amount_minor: '250000', sources: [] },
    ] };
  let wire, calls = 0;
  const { result: handle } = harness({ PROFILE: 'owner-assistant', runTool: async () => { calls++; return large; },
    process: { stdout: { write: line => { wire = line; } } } }, 'handle');
  await handle({ id: 1, method: 'tools/call', params: { name: 'brain_run_report', arguments: { name: large.name } } });
  const value = JSON.parse(JSON.parse(wire).result.content[0].text);
  assert.equal(calls, 1, 'the actual report dispatch decision was reached');
  assert.equal(value.detail_omitted, true, 'the actual report compactor ran');
  assert.doesNotMatch(value.markdown + (value.csv || ''), /Confidence: High \(92%\)/);
  assert.match(value.markdown, /USD 12345\.00/);
  assert.match(value.markdown, /upload:statement/);
  assert.match(value.markdown, /50% ownership; High-resolution valuation/);
});
