import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductFixture } from './product-contract-fixture.mjs';
import { cmdAsk } from '../../brain.mjs';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { finalizeDocumentAnswer } from '../src/lib/document-answer.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
const examples = [
  { title: 'Alder invoice', amount: '$1,287.43', proposed: '$9,999.99', extra: ' This is an invoice, not a receipt.' },
  { title: 'Birch invoice', amount: '$432.17', proposed: '$432.17', extra: '' },
];
const five = answer => assert.match(answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);

for (const example of examples) for (const surface of ['cli', 'local', 'remote']) {
  test(`one named invoice leads with its stored amount: ${example.title} / ${surface}`, async t => {
    t.mock.method(Date, 'now', () => NOW);
    t.mock.method(globalThis, 'fetch', () => assert.fail('external network forbidden'));
    const calls = { draft: 0, check: 0, reader: 0 };
    const question = `What amount is printed on the ${example.title}?`;
    const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'UTC', MCP_DUAL_ERA_PILOT: '1', AI: {
      async run(model, input) {
        if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
        if (input.messages.some(m => m.content.includes('verify a proposed answer'))) {
          calls.check++;
          // Deliberately approve the incorrect draft too: deterministic checks
          // must still reject it before quotation presentation is selected.
          return { response: { supported: true, complete: true, evidence: [1], reason: 'synthetic approval' } };
        }
        calls.draft++;
        return { response: `The ${example.title} amount due is ${example.proposed} [1].` };
      },
    } } });
    t.after(() => f.close());
    const stamp = new Date(NOW).toISOString();
    f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('drive','gdrive','ready',?,?,?,86400)", stamp, stamp, stamp);
    const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{
      source_type: 'drive', source_id: 'invoice-proof', title: example.title,
      content: `The ${example.title} amount due is ${example.amount}.${example.extra}`,
      occurred_at: '2026-12-05T12:00:00Z', date_source: 'fixture:recorded_at', date_reliable: true,
      text_source: 'native', text_reliable: true,
      metadata: { evidence_lineage: { version: 1, kind: 'source_record' } },
    }] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).results[0].status, 'created');
    let body;
    const read = async () => {
      calls.reader++;
      const response = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(response.status, 200);
      body = await response.json();
      return body;
    };
    let rendered;
    if (surface === 'cli') {
      const root = mkdtempSync(join(tmpdir(), 'invoice-proof-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const manifest = join(root, 'brain.manifest.json');
      writeFileSync(manifest, JSON.stringify({ client: { slug: 'fixture' }, brain: { domain: 'fixture.invalid' }, operations: { admin_key_secret: null } }));
      const lines = [], log = console.log;
      try {
        console.log = (...parts) => lines.push(parts.join(' '));
        await cmdAsk(manifest, { ask: async () => question, adminKey: f.env.ADMIN_KEY,
          http: async () => Response.json(await read()) });
      } finally { console.log = log; }
      rendered = lines.join('\n');
    } else if (surface === 'local') {
      const { result } = localMcp({ PROFILE: 'owner-assistant', call: read },
        `runTool('brain_think', ${JSON.stringify({ q: question })})`);
      rendered = (await result).answer;
    } else {
      const token = 'synthetic-invoice-connector';
      f.raw("INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at) VALUES (?,'fixture-client','librarian',1,?,?)",
        createHash('sha256').update(token).digest('hex'), NOW, NOW + 60000);
      calls.reader++;
      const response = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'ask', arguments: { question } } }, {
        Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26',
      });
      assert.equal(response.status, 200);
      const rpc = await response.json();
      assert.ok(rpc.result?.structuredContent?.answer, 'authenticated remote reader returned an answer');
      assert.equal(rpc.result.content[0].text, rpc.result.structuredContent.answer);
      rendered = rpc.result.content[0].text;
    }
    assert.deepEqual(calls, { reader: 1, draft: 1, check: 1 }, 'each surface reached the real stored-record reader, draft and verifier');
    five(rendered);
    assert.ok(rendered.includes(example.amount));
    assert.doesNotMatch(rendered, /9,999\.99|Confidence\s*:|\b(?:High|Medium|Low)\s*\(\d+%\)/i);
    if (example.extra) assert.ok(rendered.includes(example.extra.trim()), 'invoice/payment distinction remains visible');
    if (body) {
      assert.equal(body.results.length, 1);
      assert.equal(answerResponseContractDiagnostic(body), null);
      assert.ok(body.confidence.percent < 90, 'quotation selection cannot promote provenance to High');
      if (example.proposed !== example.amount) assert.equal(body.evidence_gate.supported, false, 'wrong draft rejected despite model approval');
    }
    const lead = rendered.split(/\n\s*Coverage:/)[0];
    assert.ok(lead.includes(example.amount) && /\[1\]/.test(lead), 'direct answer quotes the stored figure with its citation before Coverage');
    assert.doesNotMatch(lead, /could not match|cannot|unable|unverified.*applies/i);
  });
}

test('named invoice quotation keeps ambiguity, completeness, units and qualification boundaries', () => {
  const doc = { n: 1, title: 'Birch invoice', source: 'drive', ts: '2026-12-05', date_reliable: true,
    text_source: 'native', text_reliable: true, read_complete: true,
    snippet: 'The Birch invoice amount due is $432.17.' };
  const read = (docs, question = 'What amount is printed on the Birch invoice?') => finalizeDocumentAnswer({
    question, draft: 'The Birch invoice amount due is $9,999.99 [1].', docs, approvedDocs: docs,
    checks: [{ supported: true, complete: true, evidence: [1] }], searchComplete: true, asOf: '2026-12-09',
  });
  for (const extra of [
    { snippet: doc.snippet + ' Another amount is $7.00.' },
    { snippet: doc.snippet + ' The amount is disputed.' },
    { snippet: doc.snippet + ' Values are in thousands.' },
    { snippet: doc.snippet + ' The quoted amount is per month.' },
    { read_complete: false }, { text_reliable: false },
    { selection: { state: 'unresolved' } }, { selection: { state: 'unknown', reason: 'discovery_unavailable' } },
    { retrieval_excerpts: ['An additional amount is $7.00.'] },
    { snippet: 'The other invoice amount due is $432.17.' },
  ]) {
    const result = read([{ ...doc, ...extra }]);
    assert.ok(result.usedDocs.length > 0, 'the attributed reading decision was reached');
    assert.ok(!result.answer.split('\n\nCoverage:')[0].includes('$432.17'), 'unproved selection stays in the full reading');
    assert.doesNotMatch(result.answer, /9,999\.99/);
  }
  const duplicate = read([doc, { ...doc, n: 2 }]);
  assert.equal(duplicate.usedDocs.length, 2, 'both matching documents reached the reading');
  assert.ok(!duplicate.answer.split('\n\nCoverage:')[0].includes('$432.17'));
  const wrongName = read([doc], 'What amount is printed on the Other invoice?');
  assert.equal(wrongName.usedDocs.length, 1);
  assert.ok(!wrongName.answer.split('\n\nCoverage:')[0].includes('$432.17'));
});

test('the additional finalized-answer badge is hidden from both remote owner answer copies', async t => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('external network forbidden'));
  const calls = { reader: 0, draft: 0, check: 0 };
  const question = 'What renewal notice period is stated in the Orchid renewal memo?';
  const f = await createProductFixture({ env: { AI: { async run(model, input) {
    if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    if (input.messages.some(m => m.content.includes('verify a proposed answer'))) {
      calls.check++;
      return { response: { supported: true, complete: true, evidence: [1], reason: 'synthetic approval' } };
    }
    calls.draft++;
    return { response: 'The renewal notice period is 37 days [1].' };
  } } } });
  t.after(() => f.close());
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{ source_type: 'drive',
    source_id: 'badge-proof', title: 'Orchid renewal memo', content: 'The renewal notice period is 37 days.',
    occurred_at: '2026-12-05', date_source: 'fixture:recorded_at', date_reliable: true,
    text_source: 'native', text_reliable: true,
  }] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(saved.status, 200);
  let original;
  const url = new URL('https://fixture.invalid/mcp');
  const rpc = await (await handleMcp({}, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { question } },
  }) }), url, { think: async () => {
    calls.reader++;
    const response = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    original = await response.json();
    return { ...original, answer: original.answer + '\n**Confidence:** Medium (81%)' };
  } })).json();
  assert.deepEqual(calls, { reader: 1, draft: 1, check: 1 });
  for (const rendered of [rpc.result.content[0].text, rpc.result.structuredContent.answer]) {
    five(rendered);
    assert.match(rendered, /37 days.*\[1\]/s);
    assert.doesNotMatch(rendered, /Confidence|81%/i);
  }
  assert.equal(rpc.result.structuredContent.confidence.percent, original.confidence.percent);
});
