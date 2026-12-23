/** The same calendar answer on the phone and on claude.ai (the `ask` tool), and
 * who does not get it: every connection that is not the owner with everything. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { calendarThink } from '../src/lib/calendar-answer.js';
import { CONNECTOR_READ_SCOPE } from '../src/lib/connector-read-boundary.js';
import { calendarBrain, guest, NOW, timed } from './helpers/calendar-brain.mjs';

const mine = { organizer: { email: 'owner@fixture.invalid', self: true } };
const events = [
  timed('teamsync', 'Team sync', '2026-06-01T09:00:00-07:00', '2026-06-01T09:30:00-07:00', { event: { ...mine, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] } }),
  timed('dentist', 'Dentist', '2026-12-07T15:00:00-07:00', '2026-12-07T16:00:00-07:00', { event: mine }),
  timed('offer', 'Kickoff! Want to join us?', '2026-12-08T10:00:00-07:00', '2026-12-08T11:00:00-07:00', { event: { ...mine, attendees: [guest('Dana Reyes')] } }),
];
function phone(brain, profile = 'librarian') {
  const token = 'made-up-phone-connection-' + profile;
  brain.raw(`INSERT INTO oauth_tokens (token_hash,client_id,scope,session_generation,created_at,expires_at) VALUES (?,'legacy-client',?,1,?,?)`,
    createHash('sha256').update(token).digest('hex'), profile, NOW, NOW + 3_600_000);
  return async (method, params) => (await brain.post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer ' + token })).json();
}

test('ask gives the finished calendar answer word for word, with the events as data and without a model', async t => {
  const brain = await calendarBrain(t);
  await brain.google(events);
  const rpc = phone(brain);
  for (const question of ['whats on my calendar today', 'when is my next meeting with dana', 'am i free tomorrow at 10', 'What is on tomorrow?']) {
    const { result } = await rpc('tools/call', { name: 'ask', arguments: { question } });
    assert.notEqual(result.isError, true, question);
    assert.equal(result.content[0].text, (await brain.think(question)).answer, question);
    assert.equal(result.structuredContent.answer, result.content[0].text);
    assert.equal(result.structuredContent.answer_kind, 'calendar');
    assert.ok(result.structuredContent.calendar.events.length, question);
    assert.equal(result.structuredContent.confidence, undefined, 'the internal score stays inside');
  }
  const today = (await rpc('tools/call', { name: 'ask', arguments: { question: 'whats on my calendar today' } })).result.content[0].text;
  assert.match(today, /- 9:00 AM to 9:30 AM: Team sync \(repeats\)\n- 3:00 PM to 4:00 PM: Dentist\n/);
  assert.match(today, /It is 12:45 PM now, so the next one is "Dentist" at 3:00 PM\./);
  const tomorrow = (await rpc('tools/call', { name: 'ask', arguments: { question: 'What is on tomorrow?' } })).result.content[0].text;
  assert.match(tomorrow, /10:00 AM to 11:00 AM: Kickoff! - Want to join us\?/, 'a title that looks like an offer is still an event');
  assert.equal(brain.calls.models + brain.calls.embeddings + brain.calls.network, 0);
});

test('the phone is told to use ask for the calendar, before anything long', async t => {
  const brain = await calendarBrain(t), rpc = phone(brain);
  const { result: { instructions } } = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  const at = instructions.indexOf("For the owner's own calendar");
  assert.ok(at >= 0 && at < 1800, 'said at ' + at);
  const { result: { tools } } = await rpc('tools/list', {});
  assert.match(tools.find(tool => tool.name === 'ask').description, /For the owner's own calendar \(.+\) use ask, once/);
  assert.match(tools.find(tool => tool.name === 'search').description, /calendar/);
  assert.equal(tools.some(tool => /calendar/.test(tool.name)), false, 'no new tool: approved phone connections name their tools one by one');
});

test('a narrowed reading never gets the owner calendar this way', async t => {
  const brain = await calendarBrain(t);
  await brain.google(events);
  const owner = { access: null, grantScope: undefined, scopePrincipalKind: 'owner', filters: {} };
  const read = (over = {}, env = brain.env) => calendarThink(env, 'whats on my calendar today', { ...owner, ...over });
  assert.match((await read()).answer, /Team sync/);
  assert.equal(await read({}, { ...brain.env, [CONNECTOR_READ_SCOPE]: {} }), null, 'a connection with its own limits');
  assert.equal(await read({ access: { kind: 'grant', grantId: 1 } }), null, 'a shared login');
  assert.equal(await read({ scopePrincipalKind: 'delegated' }), null, 'somebody else');
  assert.equal(await read({ grantScope: { sources: ['calendar'] } }), null, 'a part of the Brain');
  for (const filters of [{ category: 'money' }, { source: 'gmail' }, { from: '2026-12-01' }, { source: 'calendar', to: '2026-12-31' }]) assert.equal(await read({ filters }), null, JSON.stringify(filters));
  for (const source of ['calendar', 'google-calendar', 'outlook-calendar']) assert.ok(await read({ filters: { source } }), source);
  assert.equal(await read({}, { ...brain.env, DB: { prepare() { throw new Error('made-up outage'); }, batch() { throw new Error('made-up outage'); } } }), null, 'an unreadable calendar leaves the ordinary answer');
});
