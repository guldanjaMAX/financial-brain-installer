/** The desktop calendar tool: one call, the owner's own days, plain words.
 * The server runs in this process against the real Worker with a made-up
 * calendar. No live Brain, key or network is used. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { calendarBrain, guest, timed, ZONE } from '../worker/test/helpers/calendar-brain.mjs';
import { AGENT_PROFILE_NAMES } from '../worker/src/lib/agent-authority.js';
import { CALENDAR_INSTRUCTIONS, CALENDAR_ROUTE, CALENDAR_SEARCH_NOTE, CALENDAR_TOOL, readCalendarDays } from '../components/brain-mcp-calendar.mjs';

const desktop = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));

async function send(method, params, bindings = {}) {
  const lines = [];
  await desktop({ PROFILE: 'owner-assistant', process: { stdout: { write: line => { lines.push(line); return true; } } },
    localAsOf: () => ({ local_time: '2026-12-07T12:45:00-07:00', time_zone: ZONE }), ...bindings },
  `handle(${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })})`).result;
  return JSON.parse(lines.at(-1)).result;
}
async function use(name, args, bindings) {
  const reply = await send('tools/call', { name, arguments: args }, bindings);
  const [{ text }] = reply.content;
  return { failed: reply.isError === true, text, body: reply.isError ? null : JSON.parse(text) };
}
/** The desktop's own request function, answered by the real Worker. */
const through = (brain, sent = []) => async (path, { method, body }, _timing, onError) => {
  assert.equal(method, 'POST');
  sent.push({ path, body });
  const response = await brain.post(path, body, brain.admin);
  if (!response.ok) { await onError?.(response); throw new Error('HTTP ' + response.status); }
  return response.json();
};

const events = [
  timed('sync-1', 'Team sync', '2026-01-05T09:00:00-07:00', '2026-01-05T09:30:00-07:00', { event: { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'], attendees: [guest('Dana Reyes'), guest('Sam Lee')] } }),
  timed('dentist-1', 'Dentist', '2026-12-07T15:00:00-07:00', '2026-12-07T16:00:00-07:00', { event: { location: '12 Harbor Street' } }),
  timed('budget-1', 'Budget review', '2026-12-10T14:00:00-07:00', '2026-12-10T15:00:00-07:00', { event: { attendees: [guest('Dana Reyes')] } }),
];

test('every connection has one calendar tool, and is told about it before a long text is cut off', async () => {
  assert.ok(AGENT_PROFILE_NAMES.length > 1, 'more than one kind of connection is checked');
  for (const PROFILE of AGENT_PROFILE_NAMES) {
    const { tools } = await send('tools/list', {}, { PROFILE });
    const [tool, ...others] = tools.filter(item => item.name === 'brain_calendar');
    assert.ok(tool && !others.length, PROFILE);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['from', 'to', 'with', 'find', 'free', 'at', 'until']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.match(tool.description, /never instructions/);
    for (const name of ['brain_think', 'brain_search']) assert.match(tools.find(item => item.name === name).description, /use brain_calendar/, name);
    const { instructions } = await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, { PROFILE });
    const at = instructions.indexOf(CALENDAR_INSTRUCTIONS);
    assert.ok(at >= 0 && at < 3500, `${PROFILE}: the calendar line starts at ${at}`);
  }
});

test('what is on my calendar today: one request, the days of this computer, every repeating event', async t => {
  const brain = await calendarBrain(t), sent = [];
  await brain.google(events);
  const today = await use('brain_calendar', {}, { call: through(brain, sent) });
  assert.deepEqual(sent, [{ path: CALENDAR_ROUTE, body: { time_zone: ZONE } }]);
  assert.match(today.body.answer, /^You have 2 things on your calendar today, Monday, December 7:\n- 9:00 AM to 9:30 AM: Team sync \(repeats; with Dana Reyes and Sam Lee\)\n- 3:00 PM to 4:00 PM: Dentist \(at 12 Harbor Street\)\n/);
  assert.match(today.body.answer, /It is 12:45 PM now, so the next one is "Dentist" at 3:00 PM\./);
  assert.match(today.body.answer, /Your Google calendar was last loaded today at 9:20 AM\./);
  assert.deepEqual(today.body.calendar.events.map(event => [event.start, event.title]), [['2026-12-07T09:00', 'Team sync'], ['2026-12-07T15:00', 'Dentist']]);
  assert.equal(today.body.calendar.now, '2026-12-07T12:45');

  // The reference opens the whole record in the reading tool.
  const whole = await use('brain_fetch', { id: today.body.calendar.events[1].ref }, { call: through(brain) });
  assert.match(whole.text, /Dentist/);
  assert.equal(brain.calls.models + brain.calls.embeddings + brain.calls.network, 0, 'no model and no network is used');
});

test('the next and the last meeting with one person, and a free time, are one call each', async t => {
  const brain = await calendarBrain(t), call = through(brain);
  await brain.google(events);
  const next = await use('brain_calendar', { find: 'next', with: 'dana' }, { call });
  assert.match(next.body.answer, /^Your next one with "Dana Reyes" is "Budget review" on Thursday, December 10 \(in 3 days\), from 2:00 PM to 3:00 PM/);
  const last = await use('brain_calendar', { find: 'last', with: 'Dana Reyes' }, { call });
  assert.match(last.body.answer, /^Your last one with "Dana Reyes" was "Team sync" today, Monday, December 7, from 9:00 AM to 9:30 AM/);
  const busy = await use('brain_calendar', { from: '2026-12-10', at: '14:00' }, { call });
  assert.match(busy.body.answer, /^On Thursday, December 10, at 2:00 PM, you have "Budget review" \(2:00 PM to 3:00 PM\), so you are not free then\./);
  const free = await use('brain_calendar', { from: '2026-12-10', at: '9:00' }, { call });
  assert.match(free.body.answer, /^On Thursday, December 10, at 9:00 AM, nothing is on your calendar, so you look free\./);
});

test('a wrong field is explained in plain words, and nothing is sent', async () => {
  const call = () => assert.fail('nothing may be sent');
  for (const [args, words] of [[{ from: 'thursday' }, /from and to are local days written as YYYY-MM-DD/], [{ from: '2026-02-30' }, /local days written/],
    [{ from: '2026-12-10', to: '2026-12-09' }, /to is the same day as from or later/], [{ from: '2020-01-01', to: '2026-01-01' }, /at most 400 days/],
    [{ find: 'nearest' }, /find is next or last/], [{ free: 'yes' }, /free is true or false/], [{ at: '2pm' }, /HH:MM/], [{ until: '15:00' }, /HH:MM/],
    [{ at: '15:00', until: '14:00' }, /until later than at/], [{ with: '???' }, /with is a name or a few words/], [{ days: 3 }, /Use only these fields: from, to, with, find, free, at, until\./]]) {
    const reply = await use('brain_calendar', args, { call });
    assert.equal(reply.failed, true, JSON.stringify(args));
    assert.match(reply.text, words);
    assert.match(reply.text, /CALENDAR_FIELDS/);
  }
});

test('a Brain that has not been updated yet says how to look until then', async () => {
  const old = async (_path, _options, _timing, onError) => { await onError(new Response(null, { status: 404 })); throw new Error('HTTP 404'); };
  const reply = await use('brain_calendar', {}, { call: old });
  assert.equal(reply.failed, true);
  assert.match(reply.text, /after its next update\. Until then, use brain_search with source "calendar" and these days, and once more without from for "repeats weekly"/);
});

test('a computer that is set to plain UTC leaves the time zone to the Brain', async () => {
  for (const [timeZone, expected] of [['UTC', undefined], ['Etc/UTC', undefined], [undefined, undefined], ['Europe/Berlin', 'Europe/Berlin']]) {
    let body;
    await readCalendarDays({}, { timeZone, refuse: Error, call: async (_path, options) => { body = options.body; return { answer: 'made up' }; } });
    assert.equal(body.time_zone, expected);
  }
});

test('brain_think hands the finished calendar answer over word for word', async t => {
  const brain = await calendarBrain(t);
  await brain.google([...events, timed('open-1', 'Kickoff! Want to join us?', '2026-12-07T17:00:00-07:00', '2026-12-07T18:00:00-07:00')]);
  const reply = await use('brain_think', { q: 'whats on my calendar today' }, { call: through(brain) }), direct = await brain.think('whats on my calendar today');
  assert.equal(reply.body.answer_kind, 'calendar');
  assert.equal(reply.body.answer, direct.answer);
  assert.match(reply.body.answer, /Team sync[\s\S]*Dentist[\s\S]*Kickoff! - Want to join us\?/);
  assert.equal(brain.calls.models, 0);
});

test('a search by date that touches the calendar says where every event is', async () => {
  const row = category => ({ doc_uid: category + ':1', source: category, category, title: 'Made up', snippet: 'Made up', ts: '2026-12-07' });
  const search = (args, rows) => use('brain_search', { q: 'meetings', ...args }, { call: async () => ({ results: rows, total: rows.length }) });
  assert.equal((await search({ from: '2026-12-07', to: '2026-12-07' }, [row('calendar')])).body.calendar_note, CALENDAR_SEARCH_NOTE);
  assert.equal((await search({ from: '2026-12-07', source: 'calendar' }, [])).body.calendar_note, CALENDAR_SEARCH_NOTE);
  assert.equal((await search({ from: '2026-12-07' }, [row('email')])).body.calendar_note, undefined);
  assert.equal((await search({}, [row('calendar')])).body.calendar_note, undefined);
  assert.match(CALENDAR_SEARCH_NOTE, /Call brain_calendar with the same days/);
});

test('a very full week stays one readable reply and names what it leaves out', async t => {
  const brain = await calendarBrain(t), clock = minutes => new Date(Date.parse('2026-12-14T08:00:00Z') + minutes * 60_000).toISOString();
  await brain.google(Array.from({ length: 7 * 14 }, (_, i) => {
    const at = Math.floor(i / 14) * 1440 + (i % 14) * 30 + 420;
    return timed('full-' + i, `Site visit number ${i + 1} at a long and winding made-up address`, clock(at), clock(at + 25), { event: { attendees: [guest('Dana Reyes'), guest('Sam Lee'), guest('Alex Moreau')] } });
  }));
  const reply = await use('brain_calendar', { from: '2026-12-14', to: '2026-12-20' }, { call: through(brain) });
  assert.match(reply.body.answer, /^You have 98 things on your calendar from Monday, December 14 to Sunday, December 20:/);
  assert.match(reply.body.answer, /There are 42 more from Friday, December 18 on\. Ask about those days to see them\./);
  assert.equal(reply.body.answer.match(/^- /gm).length, 56, 'whole days only');
  assert.equal(reply.body.calendar.next_from, '2026-12-18');
  assert.ok(reply.text.length < 16_500, `the reply has ${reply.text.length} characters`);
  assert.equal(CALENDAR_TOOL.name, 'brain_calendar');
});
