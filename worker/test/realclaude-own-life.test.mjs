// "when do the shops close on christmas eve" got the usual hours of big stores, and no look in the Brain
// at all. The owner has three shops, and their holiday hours were saved. The tool text now says that a
// question that sounds general is still about the owner. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const OWN = /^[^]{0,1500}The owner asks about their own life and work, also when a question sounds general \("what time do we close", "who fixes the roof"\): look here before you use general knowledge\. /;
const ask = async (t, more) => (await (await ownerApp(t, { now: NOW, ...more })).tools()).find(tool => tool.name === 'ask').description;

// Long tool texts are cut off, so it has to stand near the front, on every kind of connection.
test('ask says near its start that a general-sounding question is about the owner', async t => {
  for (const more of [{}, { scope: 'technician' }, { env: { ANSWER_MODEL: 'claude-opus-5-5', GATE_MODEL: 'claude-sonnet-5-5' } }])
    await t.test(JSON.stringify(more), async t2 => assert.match(await ask(t2, more), OWN));
});

test('ask answers such a question from the saved files', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('files', 'drive');
  await f.save([{ source_type: 'drive', source_id: 'hours', title: 'Holiday hours 2026.txt', occurred_at: '2026-12-01T17:00:00.000Z', date_source: 'drive_created',
    content: 'HOLIDAY HOURS 2026, ALL SHOPS\nDecember 24: we close at 4 PM.\nDecember 25: closed.' }]);
  assert.match(await f.tool('ask', { question: 'what time do we close on december 24' }), /we close at 4 PM/);
});
