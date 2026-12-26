// "did we already pay sysco 558213" ended with "[corrected invoice](gmail:ma11)", a link that opens nothing.
// A long search reply dropped the link of every record, so Claude made one up from the id. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const link = n => `https://mail.google.com/mail/u/0/#all/m${n}`;
const mail = (n, words) => ({ source_type: 'gmail', source_id: 'm' + n, title: `Invoice 558213, letter ${n}`, occurred_at: `2026-12-${String(10 + n)}T15:00:00.000Z`, date_source: 'gmail_internal', uri: link(n),
  content: `From: Pat Garner <pat@shop.invalid>\nSubject: Invoice 558213, letter ${n}\n\nInvoice 558213 has a total of $1,226.10. ${words}`, metadata: { extracted_as: 'gmail' } });

test('a long search reply is shortened, but keeps the link of every record', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail');
  await f.save(Array.from({ length: 10 }, (_, i) => mail(i, `Crate number ${i} came with paper goods and milk for the kitchen. `.repeat(24))));
  const reply = await f.rpc('tools/call', { name: 'search', arguments: { query: 'invoice 558213' } }), found = JSON.parse(reply.content[0].text);
  assert.equal(found.snippets_omitted, true, 'the shortened form was reached');
  assert.equal(found.results.length, 10);
  for (const row of found.results) assert.equal(row.url, link(row.id.replace('gmail:m', '')));
  assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply })) <= 20_000);
});

// The words of the records matter more than their links.
test('links that do not fit are left out, and the reading stays as long as it was', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail');
  await f.save(Array.from({ length: 10 }, (_, i) => ({ ...mail(i, `Crate number ${i} came with paper goods and milk for the kitchen. `.repeat(24)), uri: link(i) + '?' + 'x'.repeat(1800) })));
  const found = JSON.parse(await f.tool('search', { query: 'invoice 558213' }));
  assert.equal(found.results.length, 10);
  assert.ok(found.results.every(row => row.title && !row.url));
});

test('when only links overflow, drop them before dropping any search snippets', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail');
  await f.save(Array.from({ length: 8 }, (_, i) => ({ ...mail(i, 'Each delivery includes a receipt.'), uri: link(i) + '?' + 'r'.repeat(1900) })));
  const reply = await f.rpc('tools/call', { name: 'search', arguments: { query: 'invoice 558213' } });
  const found = JSON.parse(reply.content[0].text);
  assert.equal(found.results.length, 8);
  assert.ok(found.results.every(row => row.snippet && !row.url));
  assert.ok(Buffer.byteLength(JSON.stringify({jsonrpc:'2.0', id:1, result:reply})) <= 20_000);
});
