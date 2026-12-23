// Found with a real Claude (REALCLAUDE82A-1224, REALCLAUDE82C-1224). It listed every payee, picked three subscriptions
// and added $78.00, $19.99 and $17.99 up to $115.97 a month. The rule against that stood far down in the guide, while
// the first line told it to put a number first. In nine of eleven tries it made that number by hand. With the rule in
// that first line it asked the ledger for the three rows in twelve of twelve.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { moneyGuideFor, moneyInstructionsFor } from '../src/lib/money-query-contract.js';

// Claude Code keeps this much of the instructions of a server and cuts the rest.
const READ_BY_CLAUDE = 4096;
const RULE = 'Every total must come from a tool. For a total of rows you picked, ask once more with SUM for exactly those rows before you answer.';

test('where Claude is told to put a number first, it is told to get a total from the ledger', async () => {
  const url = new URL('https://fixture.invalid/mcp'), message = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const reply = await handleMcp({ BRAIN_TIMEZONE: 'America/Phoenix' }, new Request(url, { method: 'POST', body: JSON.stringify(message) }), url, { grant: { profile: 'librarian' } });
  const read = (await reply.json()).result.instructions.slice(0, READ_BY_CLAUDE);
  const first = read.split('\n').find(line => line.startsWith('1. Put the number first')) ?? '';
  assert.ok(first.includes(RULE), first);
  // All five parts still stand in the part that is read.
  for (const part of ['2. Include bank_tie_out', '3. Say what may be missing', '4. Say what is an estimate', '5. Say how to check', 'never refuse', 'Never invent facts']) assert.ok(read.includes(part), part);
});

test('the guide says the same, and a connection without the money tools is not sent to them', () => {
  assert.ok(moneyGuideFor({}).includes(RULE));
  assert.ok(!moneyInstructionsFor(false).includes('Every total must come from a tool'));
});
