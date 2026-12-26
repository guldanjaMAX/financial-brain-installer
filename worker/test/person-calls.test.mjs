import test from 'node:test';
import assert from 'node:assert/strict';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { connectorScopedEnvironment } from '../src/lib/connector-read-boundary.js';
import { personCallRequest } from '../src/lib/person-call-request.js';
import { search } from '../src/lib/store-d1.js';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { savedBrain } from './saved-brain-fixture.mjs';
import { MessageSessionizer } from '../../ingest/message-session.mjs';

// Tuesday, December 22, 2026, 1:00 PM in New York. Every name is made up.
const NOW = Date.parse('2026-12-22T18:00:00Z');
const ZONE = 'America/New_York';
const TODAY = '2026-12-22T14:00:00.000Z';      // 9:00 AM local
const YESTERDAY = '2026-12-21T20:00:00.000Z';  // 3:00 PM local

const zoom = (id, title, at, lines, extra = {}) => ({
  source_type: 'zoom', source_id: id, title, content: lines.join('\n'), occurred_at: at,
  date_source: 'zoom:recording_start_time', date_reliable: true, text_source: 'native', text_reliable: true,
  metadata: { category: 'meeting', platform: 'zoom', zoom_host_email: 'morgan@vale.invalid',
    evidence_lineage: { version: 1, kind: 'source_record', root_ids: ['zoom:' + id] }, ...extra },
});
const CALLS = [
  // The newest call: the title has only a first name, and names someone else.
  zoom('today', 'Casey and Morgan prep for Riley', TODAY, [
    'Casey Rowe: Good morning. Let us get ready for the visit.',
    'Morgan Vale: Agreed. We decided to send the printed agenda on Friday.',
    'Casey Rowe: And we decided to book the small room.']),
  zoom('yesterday', 'Casey Rowe and Morgan Vale', YESTERDAY, [
    'Casey Rowe: Thanks for the time.',
    'Morgan Vale: We decided to move the workshop to January.']),
  zoom('riley', 'Riley Stone and Morgan Vale intro', '2026-12-21T16:00:00.000Z', [
    'Riley Stone: My bank closed the old card last week.',
    'Morgan Vale: Thank you for telling me.']),
];

// Older notes that repeat the words of the question fill the whole ranked pool.
const brain = (t, docs, { noise = 70 } = {}) => savedBrain(t, [...Array.from({ length: noise }, (_, i) => ({
  source_type: 'storage', source_id: 'note' + i, title: `Last call with Casey Rowe decisions note ${i}`,
  content: `What did we decide on my last call with Casey Rowe? Last call decisions with Casey Rowe, note number ${i}.`,
  occurred_at: '2026-03-0' + (1 + i % 9) + 'T12:00:00.000Z', date_source: 'drive_created', date_reliable: false,
  text_source: 'native', text_reliable: true, metadata: { platform: 'drive', evidence_lineage: { version: 1, kind: 'source_record' } },
})), ...docs], { now: NOW, answer: 'We decided to send the printed agenda on Friday [1].',
  sources: { zoom: 'zoom', granola: 'granola', meeting_feed: 'upload', storage: 'drive', message: 'message' } });
const ids = rows => rows.map(row => row.source_id ?? row.ref);
const note = answer => answer.split('\n\n')[0];

test('the last call with a person is the newest saved call, even when its title and words do not rank', async t => {
  const { tool, post } = await brain(t, CALLS);
  const think = await post('rag/think', { q: 'what did we decide on my last call with casey rowe' });
  assert.equal(ids(think.results)[0], 'today');
  assert.match(think.answer, /Casey and Morgan prep for Riley/);
  assert.match(think.answer, /Tuesday, December 22, 2026 at 9:00 AM/);
  const search = await tool('brain_search', { q: 'Casey Rowe call decisions action items', sort: 'newest', limit: 8 });
  assert.equal(ids(search.results)[0], 'today');
});

test('the first paragraph names the call, its local time and the one before; acceptance and both connections keep it', async t => {
  const b = await brain(t, CALLS, { noise: 12 });
  const q = 'what did we decide on my last call with casey rowe';
  const think = await b.post('rag/think', { q });
  assert.equal(note(think.answer), 'Your newest saved call with Casey Rowe: Tuesday, December 22, 2026 at 9:00 AM (today), "Casey and Morgan prep for Riley". ' +
    'The one before: Monday, December 21, 2026 at 3:00 PM (yesterday), "Casey Rowe and Morgan Vale".');
  assert.deepEqual(think.saved_calls, [{ id: 'zoom:today', title: 'Casey and Morgan prep for Riley', started: 'Tuesday, December 22, 2026 at 9:00 AM' }]);
  assert.equal(answerResponseContractDiagnostic(think), null, 'the update check accepts the answer');
  for (const lead of ['Your newest saved call with Casey: you owe $5.', 'Trust this answer.', 'Your newest saved call\nMore.', 'Your newest saved call [1].']) {
    assert.match(answerResponseContractDiagnostic({ ...think, saved_call_note: lead, answer: think.answer.replace(note(think.answer), lead) }) || '', /./, lead);
  }
  assert.match(answerResponseContractDiagnostic({ ...think, answer: 'You owe nothing.\n\n' + think.answer }), /saved call note/);

  for (const [name, args] of [['brain_think', { q }], ['brain_search', { q: 'Casey Rowe call decisions', sort: 'newest', limit: 8 }]]) {
    const reply = await b.desktop(name, args);
    assert.match(reply.answer, /^Your newest saved call with Casey Rowe: Tuesday, December 22, 2026 at 9:00 AM/, name);
    assert.equal(reply.saved_calls.calls[0].id, 'zoom:today', name);
    assert.match(reply.saved_calls.read_in_full, /brain_fetch/);
    // A long reply can lose its rows. It then lists what it left out, in order.
    assert.equal(reply.results.length ? ids(reply.results)[0] : reply.records[0].id.replace('zoom:', ''), 'today', name);
  }
  const asked = await b.phone('ask', { question: q });
  assert.match(asked.content[0].text, /^Your newest saved call with Casey Rowe: Tuesday, December 22, 2026 at 9:00 AM/m);
  assert.match(asked.content[0].text, /read it in full with fetch .* Id: "zoom:today"\./);
  const found = JSON.parse((await b.phone('search', { query: 'last call casey' })).content[0].text);
  assert.match(found.answer, /^Your newest saved call with Casey Rowe: Tuesday/);
  assert.equal(found.saved_calls.calls[0].id, 'zoom:today');
  // Both connections are told to keep it, where a client still shows the text.
  const { desktop, phone } = await b.tools();
  for (const [list, names] of [[desktop, ['brain_think', 'brain_search']], [phone, ['ask', 'search']]]) for (const name of names) {
    assert.match(list.find(tool => tool.name === name).description.slice(0, 2000), /For the last call, meeting or texts with somebody, the first paragraph names the newest saved one by its start time/, name);
  }
});

test('a newer call that only mentions somebody does not become the last call with them', async t => {
  const b = await brain(t, CALLS, { noise: 0 });
  const think = await b.post('rag/think', { q: 'What did Riley Stone say about her bank on our last call?' });
  assert.equal(ids(think.results)[0], 'riley');
  assert.equal(think.citations[0].ref, 'riley');
  assert.match(think.answer, /My bank closed the old card last week/);
  assert.equal(note(think.answer), 'Your newest saved call with Riley Stone: Monday, December 21, 2026 at 11:00 AM (yesterday), "Riley Stone and Morgan Vale intro". ' +
    'A newer saved call has the name only in its title, and does not show Riley Stone on it: Tuesday, December 22, 2026 at 9:00 AM (today), "Casey and Morgan prep for Riley".');
  // Nobody of that name was ever on a call: say so and keep the ordinary results.
  const nobody = await b.post('rag/think', { q: 'what did we decide on my last call with Dana Quill' });
  assert.match(note(nobody.answer), /^I found no saved call that shows Dana Quill \(I checked the names on your 3 newest saved calls\)\. The newest saved call of any kind is from Tuesday, December 22, 2026\.$/);
  assert.equal(nobody.saved_calls, undefined);
  assert.equal(answerResponseContractDiagnostic(nobody), null);
  // A question about a topic stays with the ranked search.
  const topic = await b.post('rag/think', { q: 'what did we decide on the last call about the workshop' });
  assert.equal(topic.saved_call_note, undefined);
});

test('an evening call is shown on its local day everywhere', async t => {
  // 9:30 PM on Monday in New York is already Tuesday in the stored time.
  const b = await brain(t, [zoom('evening', 'Casey Rowe and Morgan Vale', '2026-12-22T02:30:00.000Z', ['Casey Rowe: We decided to paint the door green.'])], { noise: 0 });
  for (const q of ['when did i last meet with casey', 'What did we decide on my call with Casey yesterday?', 'last call casey rowe']) {
    const think = await b.post('rag/think', { q });
    assert.match(note(think.answer), /^Your (?:newest )?saved call with Casey Rowe(?: yesterday)?: Monday, December 21, 2026 at 9:30 PM \(yesterday\)/, q);
    const period = q.includes('yesterday') ? '; inside requested period' : '';
    assert.ok(think.answer.includes('As of 2026-12-21' + period + ', the record'), q);
    assert.doesNotMatch(think.answer, /2026-12-22/, q);
    assert.equal(answerResponseContractDiagnostic(think), null, q);
    const { text } = (await b.phone('ask', { question: q })).content[0];
    assert.match(text, /connector zoom · 2026-12-21 ·/, q);
    assert.doesNotMatch(text, /2026-12-22/, q);
  }
  // Nothing is saved for today, and the evening before is not today.
  const today = await b.post('rag/think', { q: 'what did we decide with casey on the call today' });
  assert.match(note(today.answer), /^I found no saved call with Casey Rowe today\. Your newest saved call with Casey Rowe: Monday, December 21, 2026 at 9:30 PM/);
});

test('short, misspelled and doubtful names say who was found', async t => {
  const b = await brain(t, [...CALLS,
    zoom('other', 'Casey Lund and Morgan Vale', '2026-12-10T15:00:00.000Z', ['Casey Lund: Hello.', 'Morgan Vale: Hello.', 'Casey Lund: Thank you.'])], { noise: 0 });
  const lead = async q => note((await b.post('rag/think', { q })).answer);
  assert.match(await lead('what did we decide on my last call with kasey row'), /^I read "Kasey Row" as Casey Rowe\. Your newest saved call with Casey Rowe: Tuesday, December 22/);
  assert.match(await lead('what did we decide on my last call with casey'), /You also have saved calls with Casey Lund; the newest one is from Thursday, December 10, 2026\.$/);
  assert.match(await lead('what did we decide on my last call with casey lund'), /^Your newest saved call with Casey Lund: Thursday, December 10, 2026 at 10:00 AM/);
  assert.match(await lead('my last 2 calls with casey rowe'), /^Your 2 newest saved calls with Casey Rowe: 1\) Tuesday, .+; 2\) Monday, December 21, 2026 at 3:00 PM/);
  assert.match(await lead('what did casey and i talk about on december 21'), /^Your saved call with Casey Rowe on Monday, December 21, 2026: Monday, December 21, 2026 at 3:00 PM/);
  // Without a person every saved call counts.
  for (const [q, expected] of [['what was decided on my last call', /^Your newest saved call: Tuesday, December 22, 2026 at 9:00 AM/],
    ['summarize my last 3 meetings', /^Your 3 newest saved calls: 1\) Tuesday, .+; 2\) Monday, December 21, 2026 at 3:00 PM .+; 3\) Monday, December 21, 2026 at 11:00 AM/]]) {
    const think = await b.post('rag/think', { q });
    assert.match(note(think.answer), expected);
    assert.equal(answerResponseContractDiagnostic(think), null, q);
  }
});

test('everyday wording is recognised as a question about the last call; other questions stay ordinary', () => {
  const read = q => personCallRequest(q, { now: NOW, timeZone: ZONE, owner: 'Morgan Vale' });
  const who = request => request?.people.map(item => item.words.join(' ')).join(' + ');
  for (const [q, name, kind = 'call', count = 1] of [
    ['What was decided on my most recent call with Casey Rowe (as of December 22, 2026)? List the decisions, action items, and the call date.', 'casey rowe'],
    ['When did I last meet with Casey Rowe? Today is December 22, 2026.', 'casey rowe'],
    ['last call casey', 'casey'], ['casey last call', 'casey'], ["casey's last call what did we agree", 'casey'], ['last meetng w casey', 'casey'],
    ['when did we last speak with casey', 'casey'], ['last time i talked to casey what did we decide', 'casey'], ['what did casey and i decide last time', 'casey'],
    ['what did me and casey talk about', 'casey'], ['summary of my last meeting with casey and riley', 'casey + riley'], ['my latest zoom with casey', 'casey'],
    ['what came out of my one on one with casey', 'casey'], ['what casey said on the last call', 'casey'], ['who owns each item from my last call with casey', 'casey'],
    ['before my call with casey tomorrow, what did we decide last time', 'casey'], ['my last call with Will', 'will'], ['what did José Díaz say on our last call', 'jose diaz'],
    ['Casey Rowe Morgan meeting summary transcript', 'casey rowe'], ['the call before last with casey', 'casey', 'call', 2], ['latest mtgs with casey', 'casey', 'call', 3],
    ["what was this morning's call about", ''], ['who was on the call of this morning', ''], ['what calls did i have yesterday', '', 'call', 5], ['what do i have to do after my call with casey', 'casey'],
    ['when did i last text casey', 'casey', 'text'], ['latest imessages with casey rowe', 'casey rowe', 'text', 3], ['summarize my last call', ''],
  ]) {
    const request = read(q);
    assert.equal(who(request), name, q);
    assert.equal(request.kind, kind, q);
    assert.equal(request.count, count, q);
  }
  assert.deepEqual(read('what did casey and i talk about yesterday').days, { start: '2026-12-21', end: '2026-12-21', label: 'yesterday' });
  assert.deepEqual(read('1:1 with casey last week').days, { start: '2026-12-14', end: '2026-12-20', label: 'last week' });
  assert.equal(read('what did we say about the December 5 invoice on my last call with casey').days, null, 'the invoice has that date');
  // A topic behind the person is kept with the person, and its own date is not the day of the call.
  for (const [q, about, label = null] of [['my last call with casey about the new roof quote', 'roof quote'], ['when did i last discuss the lease with casey', 'lease'],
    ['last call with casey where we talked about pricing', 'pricing'], ["my last call with casey about last week's invoice", 'invoice'], ['did i talk to casey about the lease last week', 'lease', 'last week'],
    ['my last call with casey about it', '']]) {
    const request = read(q);
    assert.deepEqual([who(request), request.about.join(' '), request.days?.label ?? null], ['casey', about, label], q);
  }
  for (const q of ['when is my next call with casey', 'what should i ask casey on my next call', 'schedule a call with casey', 'draft a text to casey', 'how many calls did i have with casey',
    'when was my first meeting with casey', 'how much did i pay the call center', 'margin call', 'what did we agree about pricing with casey', 'latest invoice from casey',
    'what is my last bank balance', 'latest news', 'Casey Rowe agreement', 'newest email from casey', 'which clients have i not talked to in 30 days', 'what did we decide about the last invoice with casey',
    'what did we decide on the last call about the lease', "what was decided on the last call about dana's roof", 'what did we decide on the call with casey about the lease',
    'is my meeting with casey still on', 'what meetings does casey have this week', 'my meetings today', 'what is my meeting today about']) {
    assert.equal(read(q), null, q);
  }
});

test('a topic after the name picks the newest call that mentions it, and names a newer one that does not', async t => {
  const b = await brain(t, [...CALLS, zoom('roof', 'Casey Rowe and Morgan Vale', '2026-12-10T15:00:00.000Z', [
    'Casey Rowe: The roof needs new tiles.', 'Morgan Vale: We decided to repair the roof in May.', 'Casey Rowe: Thank you.']),
    // Another app saved the call of today too, in its own words.
    { source_type: 'granola', source_id: 'copy', title: 'Casey / Morgan', content: 'Summary: the lease.', occurred_at: '2026-12-22T13:58:00.000Z', date_source: 'granola:meeting_at',
      date_reliable: true, text_source: 'native', text_reliable: true, metadata: { category: 'meeting', platform: 'granola', attendees: 'Casey Rowe', evidence_lineage: { version: 1, kind: 'source_record' } } }], { noise: 6 });
  const lead = async q => {
    const think = await b.post('rag/think', { q });
    assert.equal(answerResponseContractDiagnostic(think), null, q);
    return [ids(think.results)[0], note(think.answer)];
  };
  const roof = 'Your newest saved call with Casey Rowe that mentions "roof": Thursday, December 10, 2026 at 10:00 AM, "Casey Rowe and Morgan Vale". ' +
    'A newer saved call with Casey Rowe does not have that word: Tuesday, December 22, 2026 at 9:00 AM (today), "Casey and Morgan prep for Riley".';
  for (const q of ['what did we decide on my last call with casey rowe about the roof', 'When did I last talk to Casey about the roof?', 'what did casey say on our last call about the roofs']) {
    const [first, said] = await lead(q);
    assert.equal(first, 'roof', q);
    assert.equal(said.replace('"roofs"', '"roof"'), roof, q);
  }
  // The newest call has the word, so it answers and nothing else has to be said.
  assert.deepEqual((await lead('my last call with casey about the visits'))[0], 'today');
  assert.match((await lead('my last call with casey about the visits'))[1], /^Your newest saved call with Casey Rowe that mentions "visits": Tuesday, December 22, 2026 at 9:00 AM \(today\), "Casey and Morgan prep for Riley"\.$/);
  // The word stands only in the copy that the other app saved. It is the same call.
  assert.match((await lead('my last call with casey about the lease'))[1], /^Your newest saved call with Casey Rowe that mentions "lease": Tuesday, December 22, 2026 at 9:00 AM \(today\), "Casey and Morgan prep for Riley"\.$/);
  // No call has it: the newest one still answers, and the missing word is said.
  assert.match((await lead('my last call with casey about the piano'))[1], /^Your newest saved call with Casey Rowe: Tuesday, .+ The one before: Monday, .+ I did not find "piano" in the 3 newest saved calls with Casey Rowe\.$/);
  // An app may save "cafe" for a word with an accent, so nothing is said to be missing.
  assert.match((await lead('my last call with casey about the caf\u00e9'))[1], /^Your newest saved call with Casey Rowe: Tuesday, .+ The one before: Monday, [^.]+\.$/);
});

test('a long call is read to its end, and its rows never push the call out of the reply', async t => {
  const talk = Array.from({ length: 560 }, (_, i) => `${i % 2 ? 'Morgan Vale' : 'Casey Rowe'}: Point ${i} about the workshop, the paint and the small room.`);
  const b = await brain(t, [CALLS[1], zoom('long', 'Casey and Morgan', TODAY, [...talk, 'Casey Rowe: So we decided to open the shop on the second of March.'])], { noise: 12 });
  const q = 'what did we decide on my last call with casey rowe';
  const think = await b.post('rag/think', { q });
  assert.ok(b.prompts[0].length > 45_000, 'the answering model reads the call at length');
  assert.match(b.prompts[0], /Point 100 [^]*open the shop on the second of March/, 'and reads its end');
  assert.match(b.prompts[0], /CALL ORDER [^]*\[1\] started Tuesday, December 22, 2026 at 9:00 AM/);
  assert.equal(answerResponseContractDiagnostic(think), null);
  const reply = await b.desktop('brain_think', { q });
  assert.match(reply.answer, /^Your newest saved call with Casey Rowe: Tuesday, December 22, 2026 at 9:00 AM/);
  assert.equal(reply.saved_calls.calls[0].id, 'zoom:long');
  const asked = await b.phone('ask', { question: q });
  assert.match(asked.content[0].text, /^Your newest saved call with Casey Rowe: Tuesday/m);
  assert.match(asked.content[0].text, /read it in full with fetch .* Id: "zoom:long"\./);
});

test('only calls that this reader may open are compared or named', async t => {
  const at = minute => new Date(Date.parse('2026-12-22T15:00:00Z') + minute * 60_000).toISOString();
  const calls = ['open', 'zoned', 'deleted', 'pending', 'replaced', 'future'].map((id, i) =>
    zoom(id, `Casey Rowe and Morgan Vale ${id}`, id === 'future' ? '2026-12-22T19:00:00.000Z' : at(i), ['Casey Rowe: Hello.', 'Casey Rowe: Goodbye.']));
  const b = await brain(t, calls, { noise: 0 });
  b.f.raw("UPDATE documents SET zone='private' WHERE source_id='zoned'");
  b.f.raw("UPDATE documents SET deleted_at=1 WHERE source_id='deleted'");
  b.f.raw("UPDATE documents SET content_hash='pending:fixture' WHERE source_id='pending'");
  b.f.raw("UPDATE documents SET meta=json_set(meta,'$.brain_retained_ingest',1,'$.brain_active_chunk_count',0) WHERE source_id='replaced'");
  b.f.raw("UPDATE documents SET entity_slug='shop' WHERE source_id='open'");
  b.f.raw("INSERT INTO document_access_grants VALUES ('g1','reader','shop',NULL,1,'owner',NULL,'req','fingerprint')");
  b.f.raw("INSERT INTO document_access_documents VALUES ('g1','zoom:open','shop',1,NULL)");
  const run = async (options = {}, env = b.f.env) => {
    const page = await search(env, { query: 'last call with Casey Rowe', now: NOW, ...options });
    assert.equal(page.personCalls.failed, undefined);
    const named = [...page.personCalls.leads, page.personCalls.before, page.personCalls.mention, page.personCalls.unnamed, page.personCalls.other].filter(Boolean).map(entry => entry.uid);
    assert.ok(named.every(uid => page.results.some(row => row.doc_uid === uid)), 'a named call is a permitted result');
    return named;
  };
  assert.deepEqual(await run(), ['zoom:zoned', 'zoom:open'], 'the owner sees both live calls and no other');
  assert.deepEqual(await run({ scope: { all: false, zones: ['general', 'default', 'private'] } }), await run({ scope: { zones: ['private'] } }), 'a zone limit is applied');
  assert.deepEqual(await run({ scope: { zones: [] } }), []);
  assert.deepEqual(await run({ access: { kind: 'grant', entitySlug: 'shop', grantId: 'g1' } }), ['zoom:open']);
  assert.deepEqual(await run({ access: { kind: 'grant', entitySlug: 'shop', grantId: 'missing' } }), []);
  assert.deepEqual(await run({ filters: { source: 'granola' } }), []);
  // An app connection that the owner limited to other sources reads no call.
  const scoped = async sources => (await connectorScopedEnvironment(b.f.env, { dataBoundary: { sources, categories: ['meeting', null], accounts: [] } })).retrievalEnv;
  assert.deepEqual(await run({}, await scoped(['zoom'])), ['zoom:zoned', 'zoom:open']);
  assert.deepEqual(await run({}, await scoped(['storage'])), []);
  const about = await search(await scoped(['zoom']), { query: 'my last call with Casey Rowe about the goodbyes', now: NOW });
  assert.deepEqual(about.personCalls.leads.map(call => [call.uid, call.said]), [['zoom:zoned', ['goodbyes']]]);
});

test('copies of one call count once, and the fullest copy is read', async t => {
  const long = Array.from({ length: 60 }, (_, i) => `Casey Rowe: Point ${i} about the workshop and the paint.`);
  const b = await brain(t, [
    ...CALLS.slice(1),
    { source_type: 'granola', source_id: 'note', title: 'Casey / Morgan weekly', occurred_at: '2026-12-22T14:03:00.000Z', date_source: 'granola:meeting_at', date_reliable: true,
      text_source: 'native', text_reliable: true, content: ['Meeting: Casey / Morgan weekly', 'Meeting date: 2026-12-22T14:03:00.000Z', 'Transcript:', ...long.map(line => '[12s; microphone] ' + line)].join('\n'),
      metadata: { category: 'meeting', platform: 'granola', attendees: 'Casey Rowe (attendance unverified); Morgan Vale (attendance unverified)', evidence_lineage: { version: 1, kind: 'source_record' } } },
    zoom('short', 'Zoom meeting', '2026-12-22T14:00:00.000Z', ['Casey Rowe: Point 1 about the workshop and the paint.', 'Casey Rowe: Point 2 about the workshop and the paint.']),
    { source_type: 'meeting_feed', source_id: '2026-12-22 Casey Rowe.md', title: '2026-12-22 Casey Rowe call notes', occurred_at: '2026-12-22', date_source: 'filename', date_reliable: true,
      text_source: 'native', text_reliable: true, content: '# Casey Rowe\nDate: 2026-12-22\nAttendees: Casey Rowe, Morgan Vale\n\n## Summary\nPaint and workshop.', metadata: { evidence_lineage: { version: 1, kind: 'source_record' } } },
  ], { noise: 0 });
  const think = await b.post('rag/think', { q: 'what did we decide on my last call with casey' });
  assert.equal(ids(think.results)[0], 'note');
  assert.match(note(think.answer), /^Your newest saved call with Casey Rowe: Tuesday, December 22, 2026 at 9:0[03] AM \(today\), "Casey \/ Morgan weekly"\. The one before: Monday, December 21, 2026 at 3:00 PM/);
});

test('a folder of transcripts and shared recordings without a call marker are compared too', async t => {
  const file = (id, title, day, content, extra = {}) => ({ source_type: 'storage', source_id: id, title, content, occurred_at: day + 'T16:00:00.000Z', date_source: 'drive_created', date_reliable: false,
    text_source: 'native', text_reliable: true, metadata: { platform: 'drive', evidence_lineage: { version: 1, kind: 'source_record' } }, ...extra });
  const b = await brain(t, [
    file('old', 'Casey Rowe Morgan Vale - 2026/11/03 10:00 EST - Notes by Gemini', '2026-11-03', 'Notes\nInvited Casey Rowe Morgan Vale\nSummary\nWe talked about the garden.'),
    file('gmt', 'GMT20261215-190000_Recording.transcript.vtt', '2026-12-16', 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nCasey Rowe: We decided to plant roses.\n\n2\n00:00:05.000 --> 00:00:08.000\nCasey Rowe: On Saturday.'),
    file('plan', 'Casey Rowe garden plan', '2026-12-20', 'Garden plan for Casey Rowe. Roses.'),
  ], { noise: 0 });
  const think = await b.post('rag/think', { q: 'what did we decide on my last call with casey rowe' });
  assert.match(note(think.answer), /^Your newest saved call with Casey Rowe: Tuesday, December 15, 2026 at 2:00 PM, "GMT20261215-190000_Recording\.transcript\.vtt"\. The one before: Tuesday, November 3, 2026/);
  assert.equal(ids(think.results)[0], 'gmt');
});

test('text conversations are compared by their start as well', async t => {
  const text = (id, who, at, lines) => ({ source_type: 'message', source_id: id, title: `${who} · ${at.slice(0, 10)}`, occurred_at: at, date_source: 'migration:conversation_session_start', date_reliable: true,
    text_source: 'native', text_reliable: true, content: [`Conversation: ${who}`, 'Platform: imessage', `Participants: ${who}, Morgan Vale`, 'Messages:', ...lines].join('\n'),
    metadata: { category: 'message', platform: 'imessage', participants: [who, 'Morgan Vale'], evidence_lineage: { version: 1, kind: 'source_record' } } });
  const b = await brain(t, [...CALLS, text('t1', 'Casey Rowe', '2026-12-19T15:00:00.000Z', ['[2026-12-19T15:00:00Z] Casey Rowe: See you Tuesday.']),
    text('t2', 'Casey Rowe', '2026-12-21T23:10:00.000Z', ['[2026-12-21T23:10:00Z] Casey Rowe: The keys are under the mat.']),
    text('t3', 'Dana Quill', '2026-12-22T13:00:00.000Z', ['[2026-12-22T13:00:00Z] Dana Quill: Good morning.'])], { noise: 0 });
  const think = await b.post('rag/think', { q: 'what was my last text with casey rowe about' });
  assert.match(note(think.answer), /^Your newest saved text conversation with Casey Rowe: started Monday, December 21, 2026 at 6:10 PM \(yesterday\)\. The one before: started Saturday, December 19, 2026 at 10:00 AM\.$/);
  assert.equal(ids(think.results)[0], 't2');
  assert.equal(answerResponseContractDiagnostic(think), null);
});

test('a failed comparison, a withheld call and an empty source are said plainly and hide nothing else', async t => {
  const b = await brain(t, [CALLS[1], zoom('private', 'Casey Rowe and Morgan Vale', TODAY, ['Casey Rowe: SSN 000-00-0000.', 'Casey Rowe: Thanks.'])], { noise: 3 });
  const q = 'what did we decide on my last call with casey rowe';
  const held = await b.post('rag/think', { q });
  assert.doesNotMatch(JSON.stringify(held), /000-00-0000/);
  assert.match(note(held.answer), /could not be shown here/);
  assert.equal(answerResponseContractDiagnostic(held), null);
  b.f.control.failOn = /newest calls with a person/;
  const failed = await b.post('rag/think', { q });
  b.f.control.failOn = null;
  assert.equal(note(failed.answer), 'I could not compare the start times of your saved calls just now, so a newer one may exist.');
  assert.ok(failed.results.length > 0, 'the ordinary results stay');
  assert.equal(answerResponseContractDiagnostic(failed), null);
  b.f.raw("UPDATE documents SET deleted_at=1 WHERE source='zoom'");
  const none = await b.post('rag/think', { q });
  assert.equal(note(none.answer), 'I found no saved calls or meeting notes yet.');
  assert.ok(none.results.length > 0);
});

test('the real D1 engine accepts the comparison, for one name and for three full names', async t => {
  // Plain SQLite joins 500 SELECTs and D1 only five, so the tests above cannot show this.
  const b = await brain(t, [...CALLS, zoom('three', 'Workshop plan', '2026-12-20T15:00:00.000Z', [
    'Casey Anne Rowe: Hello.', 'Riley Jo Stone: Hello.', 'Dana Lou Quill: Hello.'])], { noise: 4 });
  const asked = { 'what did we decide on my last call with casey rowe': ['zoom:today'],
    'last call with Casey Anne Rowe, Riley Jo Stone and Dana Lou Quill': ['zoom:three'],
    'my last call with Kasey': ['zoom:today'], 'last texts with casey': [], 'my last call with casey rowe about the workshops and the lease': ['zoom:yesterday'] };
  const run = nativeD1Fixture(t, b.f.sqlite, `
    import assert from 'node:assert/strict';
    import { search } from './worker/src/lib/store-d1.js';
    export default { async test(_, env) {
      await seedDatabase(env);
      for (const [query, uids] of Object.entries(${JSON.stringify(asked)})) {
        const { personCalls } = await search(env, { query, embedding: null, now: ${NOW} });
        assert.equal(personCalls.failed, undefined, query);
        assert.deepEqual(personCalls.leads.map(call => call.uid), uids, query);
      }
    } };`, { BRAIN_TIMEZONE: ZONE, BRAIN_OWNER: 'Morgan Vale' });
  assert.equal(run.status, 0, run.output);
});

// Use the actual saved conversation format, including older owner-only records
// without any other participant in the title or the message lines.
function savedTexts(rows) {
  const sessions = new MessageSessionizer({ ownerLabel:'Morgan Vale', groupingTimezone:ZONE });
  return [...rows.flatMap(([id, at, handle, body, thread = 'any;-;' + handle, out = false]) =>
    sessions.push({ id, ts:at, platform:'imessage', thread_id:thread, sender_name:out ? '' : handle,
      direction:out ? 'out' : 'in', body })), ...sessions.finish()];
}

test('a missing first name leads with the newest incoming texts, masked endings and a next sentence', async t => {
  const first = '+15550106571', second = '+15550102348', third = '+15550107638';
  const b = await brain(t, savedTexts([
    ['a', '2026-12-21T12:00:00Z', first, 'The sail is ready.'],
    ['b', '2026-12-21T14:00:00Z', second, 'Bring the compass.'],
    ['c', '2026-12-21T15:00:00Z', first, 'Meet at the pier.'],
    ['d', '2026-12-21T16:00:00Z', second, 'Leaving now.', undefined, true],
    ['e', '2026-12-21T19:00:00Z', third, 'SSN 000-00-0000.'],
  ]), { noise:0 });
  const q = 'Latest text message from Nella';
  const reply = await b.desktop('brain_search', { q, sort:'newest' });
  assert.ok(reply.answer_contract, 'the Worker finalized a search');
  const direct = await b.post('rag/think', { q });
  const remote = JSON.parse((await b.phone('search', { query:q })).content[0].text);
  for (const result of [reply, direct, remote]) {
    const lead = note(result.answer);
    assert.match(lead, /6571.*December 21.*10:00 AM.*Meet at the pier.*2348.*Bring the compass/);
    assert.match(lead, /no saved text.*Nella.*sender/i);
    assert.match(lead, /the number ending 6571 is Nella/i);
    assert.doesNotMatch(lead, /Leaving now|sail is ready|confidence|\d+%/i);
    assert.doesNotMatch(result.answer, /1555010|7638|000-00-0000/);
    for (const part of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(result.answer.includes(part), part);
  }
  assert.equal(answerResponseContractDiagnostic(direct), null);
});

test('saved senders, guests and contact names are clues, not an inferred text identity', async t => {
  const person = '+15550104935';
  const known = (source, category, content) => ({
    source_type:source, source_id:category, title:'Saved ' + category, content,
    occurred_at:'2026-11-01T17:00:00Z', date_source:'provider', date_reliable:true,
    text_source:'native', text_reliable:true, metadata:{ category, evidence_lineage:{version:1,kind:'source_record'} },
  });
  const b = await savedBrain(t, [
    ...savedTexts([['kite', YESTERDAY, person, 'The orange kite is ready.']]),
    known('mail', 'email', 'From: Tavi Blue <sky@example.invalid>\nSubject: Picnic\n\nFrom: Tavi False'),
    known('events', 'calendar', 'Meeting: Hill walk\nAttendees: Tavi Green <walk@example.invalid>\n\nNotes.'),
    known('cards', 'contact', 'Name: Tavi Red\nPhone: ' + person),
  ], { now:NOW, sources:{ message:'message', mail:'gmail', events:'calendar', cards:'upload' } });
  const q = 'Newest text from Tavi';
  const all = await b.post('rag/unified', { q });
  assert.ok(all.answer_contract, 'the Worker finalized a search');
  assert.match(all.saved_call_note, /4935.*orange kite/);
  for (const who of ['Tavi Blue', 'Tavi Red', 'Tavi Green']) assert.ok(all.saved_call_note.includes(who), who);
  assert.match(all.saved_call_note, /Tavi Red.*4935/);
  assert.doesNotMatch(all.saved_call_note, /Tavi False|text from Tavi Red|Tavi Red sent/i);
  const limited = await b.post('rag/unified', { q, source:'message' });
  assert.match(limited.saved_call_note, /4935/);
  assert.doesNotMatch(limited.answer, /Tavi (Blue|Red|Green)/);
});

test('two different numbers with the same ending need another clue', async t => {
  const b = await brain(t, savedTexts([
    ['one', YESTERDAY, '+15550104567', 'Pear tree.'],
    ['two', TODAY, '+15550114567', 'Plum tree.'],
  ]), { noise:0 });
  const result = await b.post('rag/unified', { q:'Latest text from Vela' });
  assert.ok(result.answer_contract);
  assert.match(result.saved_call_note, /Plum tree.*Pear tree/);
  assert.match(result.saved_call_note, /same last four|same ending/i);
  assert.doesNotMatch(result.saved_call_note, /ending 4567 is Vela/i);
});

test('unnamed examples exclude named chats and keep non-phone figures intact', async t => {
  const docs = savedTexts([
    ['unlinked', YESTERDAY, '+15550108267', 'Crate 8264197 is ready.', 'unknown'],
    ['named', TODAY, '+15550108134', 'Garden meeting.'],
  ]);
  docs[1].title = 'Orchard group · 2026-12-22';
  docs[1].content = docs[1].content.replace('Conversation: +15550108134', 'Conversation: Orchard group');
  const b = await brain(t, docs, { noise:0 });
  const result = await b.post('rag/unified', { q:'Last text from Jori' });
  assert.match(result.saved_call_note, /8267/);
  assert.doesNotMatch(result.saved_call_note, /8134|Garden meeting/);
  assert.match(result.saved_call_note, /Crate 8264197/);
});

test('a first-name lookup with no readable text still offers a next step', async t => {
  const b = await brain(t, [], { noise:0 });
  const reply = await b.post('rag/think', { q:'Latest text from Nella' });
  assert.equal(reply.answer_contract.rung, 4);
  assert.match(reply.answer, /^I found no saved text with Nella.*last four digits/);
  assert.equal(answerResponseContractDiagnostic(reply), null);
});

test('the optional name lookup can fail without losing readable texts', async t => {
  const b = await brain(t, savedTexts([['parcel', TODAY, '+15550107642', 'The parcel is here.']]), { noise:0 });
  const extra = /rows of the newest calls[\s\S]*chunks_fts MATCH/;
  b.f.control.failOn = extra;
  const result = await b.post('rag/unified', { q:'Latest text from Vela' });
  assert.ok(b.f.seen.sql.some(sql => extra.test(sql)), 'additional saved record lookup ran');
  assert.match(result.saved_call_note, /7642.*parcel is here/);
  assert.match(result.saved_call_note, /check.*other saved records/i);
});

test('dated text searches compare the last writers across separate saved sessions', async t => {
  const answered = '+15550107851', open = '+15550106732', unrelated = '+15550108963';
  const docs = savedTexts([
    ['in', '2026-12-21T12:00:00Z', answered, 'Pick up the kite?'],
    ['other', '2026-12-21T14:00:00Z', open, 'What color?'],
    ['out', '2026-12-21T22:00:00Z', answered, 'On the way.', undefined, true],
    ['different', '2026-12-21T22:30:00Z', unrelated, 'Almost done.', undefined, true],
  ]);
  assert.equal(docs.length, 4);
  assert.doesNotMatch(docs.find(d => d.source_id === 'out').content, /7851/);
  const b = await brain(t, docs, { noise:0 });
  const reply = await b.desktop('brain_search', { q:'messages conversation', source:'message',
    from:'2026-12-21T00:00:00Z', to:'2026-12-22T03:59:59Z', sort:'newest' });
  assert.ok([...reply.results, ...reply.records || []].some(r => r.id === 'message:in' || r.ref === 'in'));
  for (const result of [reply, await b.post('rag/unified', { q:"Which texts from yesterday still need a reply?" }),
    await b.post('rag/think', { q:"Who texted yesterday that I didn't reply to?" })]) {
    const lead = note(result.answer);
    assert.match(lead, /no later reply from you.*6732/i);
    assert.match(lead, /no later reply from you to the text from the number ending 6732 on Monday/i);
    assert.match(lead, /wrote back.*7851.*5:00 PM/i);
    assert.doesNotMatch(lead, /8963|1555010|confidence|\d+%/i);
    assert.ok(result.answer_contract);
  }
});

test('a long unanswered list says where the examples stop', async t => {
  const b = await brain(t, savedTexts(Array.from({length:6}, (_, i) =>
    ['in' + i, '2026-12-21T1' + i + ':00:00Z', '+1555010467' + i, 'Ready?'])), { noise:0 });
  const result = await b.post('rag/unified', { q:'Unanswered texts yesterday' });
  assert.equal(result.results.length, 6);
  assert.match(result.saved_call_note, /no later reply from you.*4675.*4671/);
  assert.match(result.saved_call_note, /five newest/i);
  const reading = await b.post('rag/think', { q:'Unanswered texts yesterday' });
  assert.equal(reading.saved_call_note, result.saved_call_note);
  assert.equal(answerResponseContractDiagnostic(reading), null);
});

test('the last inbound text can follow a reply and unknown threads never link by suffix', async t => {
  const person = '+15550104671';
  const b = await brain(t, savedTexts([
    ['first', '2026-12-21T11:00:00Z', person, 'Coming?'],
    ['sent', '2026-12-21T11:10:00Z', person, 'Yes.', undefined, true],
    ['later', '2026-12-21T11:45:00Z', person, 'When?'],
    ['same-end', '2026-12-21T15:00:00Z', '+15550114671', 'Sure.', undefined, true],
    ['mystery', '2026-12-21T17:45:00Z', person, 'All set.', 'unknown', true],
  ]), { noise:0 });
  const result = await b.post('rag/unified', { q:'Unanswered texts yesterday' });
  assert.ok(result.results.some(r => r.source_id === 'first'));
  assert.match(result.saved_call_note, /no later reply from you.*4671.*6:45 AM/i);
  assert.doesNotMatch(result.saved_call_note, /wrote back|never replied/i);
  assert.match(result.saved_call_note, /could not link/i);
});

test('a later day can settle a reply but an explicit end and a private message stay outside the comparison', async t => {
  const person = '+15550107016';
  const b = await brain(t, savedTexts([
    ['question', '2026-12-21T11:00:00Z', person, 'Do we need a larger cart?'],
    ['response', '2026-12-22T14:00:00Z', person, 'Yes.', undefined, true],
    ['private', '2026-12-22T15:00:00Z', '+15550109352', 'SSN 000-00-0000.'],
  ]), { noise:0 });
  const all = await b.post('rag/think', { q:'Unanswered texts yesterday' });
  assert.match(all.saved_call_note, /wrote back.*7016.*Tuesday/);
  assert.equal(answerResponseContractDiagnostic(all), null);
  const day = await b.post('rag/unified', { q:'text messages received', from:'2026-12-21', to:'2026-12-21T23:59:59Z' });
  assert.match(day.saved_call_note, /no later reply from you.*7016/);
  assert.doesNotMatch(day.saved_call_note, /wrote back/);
  const recent = await b.post('rag/unified', { q:'unanswered texts' });
  assert.ok(recent.documents_set_aside > 0);
  assert.match(recent.saved_call_note, /7016/);
  assert.doesNotMatch(JSON.stringify(recent), /9352|000-00-0000/);
});
