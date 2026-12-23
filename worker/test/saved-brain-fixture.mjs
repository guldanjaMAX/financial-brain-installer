/**
 * A made-up Brain that a test can ask in every way an owner can: the Worker
 * itself, the tools in the desktop app and the phone connection. The records
 * go in through the real ingest route. No model and no network is used.
 */
import assert from 'node:assert/strict';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { createProductFixture } from './product-contract-fixture.mjs';

/** What both connections may send as one answer. */
const REPLY_BYTES = 20_000;

export async function savedBrain(t, docs, { now, answer, sources, env = {} }) {
  t.mock.method(Date, 'now', () => now);
  let network = 0;
  t.mock.method(globalThis, 'fetch', async () => { network++; throw Error('offline'); });
  // What the answering model was given, question by question.
  const prompts = [];
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/New_York', BRAIN_OWNER: 'Morgan Vale', AI: {
    async run(model, input) {
      if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
      const text = input.messages?.map(message => message.content).join('\n') || '';
      if (/verify a proposed answer/.test(text)) return { response: { supported: true, complete: true, evidence: [1], reason: 'synthetic' } };
      prompts.push(text);
      return { response: answer };
    } }, ...env } });
  t.after(() => { f.close(); assert.equal(network, 0); });
  for (const [name, kind] of Object.entries(sources)) {
    f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES (?,?,'ready','2026-01-01')", name, kind);
  }
  const post = async (path, body) => {
    const response = await f.post('/api/' + path, body, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  for (let i = 0; i < docs.length; i += 10) {
    const batch = await post('admin/brain/ingest/batch', { docs: docs.slice(i, i + 10) });
    assert.ok(batch.results.every(row => row.status === 'created'), JSON.stringify(batch.results));
  }
  const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  let sent;
  const local = { PROFILE: 'owner-assistant', send: message => { sent = message; }, call: async (path, { body }) => post(path.slice(5), body) };
  const { result: tool } = harness(local, 'runTool'), { result: handle } = harness(local, 'handle');
  // The reply as the desktop app receives it, after the size limit.
  const desktop = async (name, args) => {
    await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } });
    const { text } = sent.result.content[0];
    assert.ok(Buffer.byteLength(text) <= REPLY_BYTES, 'reply size');
    return JSON.parse(text);
  };
  // The same questions from the phone or claude.ai. Raw rows and pages may be longer there.
  const phone = async (name, args) => {
    const request = new Request('https://brain.invalid/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const reply = await handleMcp(f.env, request, new URL(request.url), { grant: { profile: 'librarian' },
      think: body => post('rag/think', body), search: body => post('rag/unified', body) });
    const raw = await reply.text();
    assert.ok(name !== 'ask' || Buffer.byteLength(raw) <= REPLY_BYTES, 'reply size');
    return JSON.parse(raw).result;
  };
  const tools = async () => {
    await handle({ id: 1, method: 'tools/list' });
    const request = new Request('https://brain.invalid/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const remote = await (await handleMcp(f.env, request, new URL(request.url), { grant: { profile: 'librarian' } })).json();
    return { desktop: sent.result.tools, phone: remote.result.tools };
  };
  return { f, post, tool, desktop, phone, prompts, tools };
}
