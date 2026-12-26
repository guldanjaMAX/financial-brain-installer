// One made-up owner in Phoenix whose assistant is connected the way the Claude app is:
// every call goes through the real /mcp route with a real connection token.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProductFixture } from '../product-contract-fixture.mjs';

const HOUR = 3_600_000;

export async function ownerApp(t, { now, env = {}, scope = 'structured-contributor', web = () => null } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  t.mock.method(globalThis, 'fetch', async url => web(String(url)) ?? assert.fail('this test is offline: ' + url));
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/Phoenix',
    AI: { async run(model) { return String(model).includes('bge-') ? { data: [[0.1, 0.2, 0.3]] } : { response: '' }; } }, ...env } });
  t.after(() => f.close());
  const token = 'fixture-owner-app-token-0000000000000000001';
  f.raw(`INSERT INTO oauth_tokens (token_hash,client_id,scope,session_generation,created_at,expires_at) VALUES (?,'fixture-app',?,1,?,?)`,
    createHash('sha256').update(token).digest('hex'), scope, now, now + 30 * 24 * HOUR);
  const rpc = async (method, params) => {
    const response = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${token}` });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  return { ...f, rpc,
    /** A later moment in the same chat. */
    now: at => t.mock.timers.setTime(at),
    source: (name, kind, { hours = 1, ...more } = {}) => {
      const at = new Date(now - hours * HOUR).toISOString();
      const row = { name, kind, status: 'ready', created_at: '2026-01-01T00:00:00.000Z', last_ingest_at: at, last_complete_sweep_at: at, expected_refresh_seconds: 86400, ...more };
      f.raw(`INSERT INTO sources(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));
    },
    save: async docs => {
      const saved = await f.post('/api/admin/brain/ingest/batch', { docs: docs.map(doc => ({ date_reliable: true, text_source: 'native', text_reliable: true, ...doc,
        metadata: { evidence_lineage: { version: 1, kind: 'source_record' }, ...doc.metadata } })) }, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.deepEqual((await saved.json()).results.map(row => row.status), docs.map(() => 'created'));
    },
    tools: async () => (await rpc('tools/list')).tools,
    tool: async (name, args = {}) => {
      const result = await rpc('tools/call', { name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 600));
      return result.content.map(part => part.text).join('\n');
    } };
}
