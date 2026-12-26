// "what hours does the airport contract want from us" ended with "[Amendment 1](drive:fa06)", a link that opens
// nothing. A reply of ask named its sources by reference and had no web address, so Claude made a link of the
// reference. Now each source carries its own address, and the guide says that a reference is not a link. It also says
// that a text or a call has none: "[his text on December 22]" opened the calendar entry that stood beside it.
// All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const URI = 'https://drive.google.com/file/d/hours/view';
const HOURS = { source_type: 'drive', source_id: 'hours', title: 'Holiday hours 2026.txt', occurred_at: '2026-12-01T17:00:00.000Z', date_source: 'drive_created',
  uri: URI, content: 'HOLIDAY HOURS 2026, ALL SHOPS\nDecember 24: we close at 4 PM.\nDecember 25: closed.' };
const ask = (f, question) => f.rpc('tools/call', { name: 'ask', arguments: { question } });

test('each source in a reply of ask carries its own web address', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('files', 'drive');
  await f.save([HOURS]);
  const reply = await ask(f, 'what time do we close on december 24');
  assert.equal(reply.structuredContent.citations.find(source => source.ref === 'hours').url, URI);
  assert.match(reply.content[0].text, /^\[1\] Holiday hours 2026\.txt .*reference drive:hours.* · https:\/\/drive\.google\.com\/file\/d\/hours\/view$/m);
});

test('a text, an unsafe address and a page that is not https say that they have no link', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('files', 'drive'); f.source('texts', 'imessage');
  await f.save([
    { source_type: 'imessage', source_id: 'chat', title: 'Text with Rosa', occurred_at: '2026-12-22T17:00:00.000Z', date_source: 'message_sent', uri: 'message-thread:rosa#session:chat', content: 'Rosa: the boiler man comes on Monday.' },
    { ...HOURS, source_id: 'plain', title: 'Boiler plan.txt', uri: 'http://files.example.invalid/boiler', content: 'Boiler plan: the boiler man brings a new pump.' },
    { ...HOURS, source_id: 'login', title: 'Boiler offer.txt', uri: 'https://rosa:word@files.example.invalid/boiler', content: 'Boiler offer: the boiler man asks $300.00.' },
  ]);
  const reply = await ask(f, 'when does the boiler man come'), { citations } = reply.structuredContent;
  assert.deepEqual(citations.map(source => source.ref).sort(), ['chat', 'login', 'plain']);
  assert.deepEqual(citations.map(source => source.url), [null, null, null]);
  assert.equal(reply.content[0].text.match(/^\[\d+\] .* · no link$/gm).length, 3);
  assert.doesNotMatch(reply.content[0].text, /https?:\/\/|message-thread:/);
});

// A long reply is cut to 20,000 bytes. The addresses must not push a part of the reading out.
test('the addresses never make a long reading shorter, and the reply keeps its limit', async t => {
  const bytes = reply => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply }));
  const kilns = async (t2, address) => {
    const f = await ownerApp(t2, { now: NOW });
    f.source('files', 'drive');
    await f.save(Array.from({ length: 12 }, (_, i) => ({ ...HOURS, source_id: 'kiln' + i, title: `Kiln report ${i}`, uri: address(i),
      content: `Kiln report ${i}. ${`The kiln number ${i} was checked on December ${i + 1} and the seal was dry. `.repeat(14)}` })));
    return ask(f, 'what do the kiln reports say about the seal');
  };
  const replies = {};
  for (const [name, address] of Object.entries({ none: () => null, short: i => `https://drive.google.com/file/d/kiln${i}/view`,
    long: i => `https://drive.google.com/file/d/kiln${i}${'x'.repeat(900)}/view` })) await t.test(name, async t2 => { replies[name] = await kilns(t2, address); });
  const reading = reply => reply.structuredContent.answer.replace(/ · (?:https:\S+|no link)$/gm, '');
  const linked = reply => reply.structuredContent.citations.map(source => 'url' in source);
  for (const [name, reply] of Object.entries(replies)) {
    assert.equal(reading(reply), reading(replies.none), name);
    assert.ok(bytes(reply) <= 20_000, `${name}: ${bytes(reply)} bytes`);
  }
  assert.equal(linked(replies.short).every(Boolean), true);
  // Where not all of them fit, the first sources have theirs.
  assert.deepEqual([linked(replies.long)[0], linked(replies.long).at(-1)], [true, false]);
});

test('its guide says that a reference is not a link, and that no record lends its link to another', async t => {
  const f = await ownerApp(t, { now: NOW });
  const guide = (await f.tools()).find(tool => tool.name === 'ask').description;
  assert.match(guide, /Link a record only with the url that a reply gives for that same record\. Texts and calls have none, and a reference such as drive:abc is no url and opens nothing: name those without a link, never with the link of another record or page\./);
});

test('a connection without money, and one with the written answers of Claude, hear it too', async t => {
  for (const more of [{ scope: 'technician' }, { env: { ANSWER_MODEL: 'claude-opus-5-5', GATE_MODEL: 'claude-sonnet-5-5' } }]) await t.test(JSON.stringify(more), async t2 => {
    const f = await ownerApp(t2, { now: NOW, ...more });
    assert.match((await f.tools()).find(tool => tool.name === 'ask').description, /Link a record only with the url that a reply gives for that same record\./);
  });
});

// The same address as in search and fetch.
test('search and fetch give the web address of the same file', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('files', 'drive');
  await f.save([HOURS]);
  assert.equal(JSON.parse(await f.tool('search', { query: 'holiday hours' })).results[0].url, URI);
  assert.equal(JSON.parse(await f.tool('fetch', { id: 'drive:hours' })).url, URI);
});
