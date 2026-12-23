// Runs one money tool the way an owner's chat app does: through the server on
// the computer, and through the one the phone and claude.ai use. In process,
// with the real Worker handlers. Nothing leaves this test.
import assert from 'node:assert/strict';
import { sourceModuleHarness } from '../../../test/helpers/source-module-harness.mjs';
import { handleMoneyOverview } from '../../src/lib/money-overview.js';
import { handleMoneyQuery } from '../../src/lib/money-query.js';
import { handleMcp } from '../../src/lib/mcp-endpoint.js';

const harness = await sourceModuleHarness(new URL('../../../components/brain-mcp.mjs', import.meta.url));
const message = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
function read(wire) {
  const { result, error } = JSON.parse(wire);
  assert.ok(result, JSON.stringify(error));
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  const text = result.content[0].text;
  return { payload: text.startsWith('{') ? JSON.parse(text) : text, text, wireBytes: Buffer.byteLength(wire), textBytes: Buffer.byteLength(text), structured: result.structuredContent };
}

export async function onComputer(env, name, args = {}, { timeZone = env.BRAIN_TIMEZONE } = {}) {
  let wire;
  const call = async (path, { body } = {}) => {
    const handler = path.endsWith('money-overview') ? handleMoneyOverview : handleMoneyQuery;
    const response = await handler(env, new Request('https://fixture.invalid' + path, { method: 'POST', body: JSON.stringify(body) }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const { result } = harness({ PROFILE: 'owner-assistant', call, callMoneyQuery: body => call('/api/admin/brain/money-query', { body }),
    localAsOf: () => ({ local_time: null, time_zone: timeZone }), process: { stdout: { write: line => { wire = line; } } } }, '({handle})');
  await result.handle(message(name, args));
  return read(wire);
}

export async function onPhone(env, name, args = {}, context = { grant: { profile: 'librarian' } }) {
  const url = new URL('https://fixture.invalid/mcp');
  const response = await handleMcp(env, new Request(url, { method: 'POST', body: JSON.stringify(message(name, args)) }), url, context);
  return read(await response.text());
}
export const SURFACES = [['computer', onComputer], ['phone', onPhone]];
