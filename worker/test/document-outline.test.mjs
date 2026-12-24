import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '@e965/xlsx';
import '../../ingest/formats.mjs';
import { extract } from '../../ingest/extract.mjs';
import { documentOutline } from '../src/lib/document-outline.js';
import { chunkText } from '../src/lib/store.js';
import { savedBrain } from './saved-brain-fixture.mjs';

// Every name, file and figure is made up.
const NOW = Date.parse('2026-12-22T18:00:00Z');
const lines = (n, mark = '') => Array.from({ length: n }, (_, i) => `${mark}This is ordinary line ${i} about the garden and the paint.`).join('\n');
const record = (source_type, source_id, title, content, metadata = {}) => ({ source_type, source_id, title, content, occurred_at: '2026-12-01T12:00:00.000Z',
  date_source: 'provider', date_reliable: true, text_source: 'native', text_reliable: true, metadata: { evidence_lineage: { version: 1, kind: 'source_record' }, ...metadata } });
const brain = (t, docs) => savedBrain(t, docs, { now: NOW, answer: 'Yes [1].', sources: { storage: 'drive', gmail: 'gmail' } });
async function workbook(file, tabs, rows = 300) {
  const book = XLSX.utils.book_new();
  for (const tab of tabs) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Item', 'Amount'], ...Array.from({ length: rows }, (_, i) => [`${tab} item ${i} for the shop`, i])]), tab);
  return (await extract(Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })), file)).text;
}
/** The text as it is saved: chunks that overlap, each with the title on top. */
function saved(title, text) {
  const chunks = chunkText(text, { header: `[${title}]` }), body = chunks.join('\n\n'), map = documentOutline(chunks);
  // Every offset is the start of the line that names the part.
  for (const entry of map.outline || []) assert.ok(entry.offset === 0 || body[entry.offset - 1] === '\n', JSON.stringify(entry));
  return { body, map, parts: (map.outline || []).map(({ offset, ...part }) => part), at: entry => body.slice(entry.offset).split('\n', 1)[0] };
}

test('the first page of a workbook lists its tabs, and each position opens that tab', async t => {
  const tabs = ['Summary', 'Costs (old)', 'Rooms'];
  const b = await brain(t, [record('storage', 'book', 'Budget (final).xlsx', await workbook('Budget (final).xlsx', tabs), { platform: 'drive' })]);
  for (const [name, read] of [['desktop', args => b.desktop('brain_fetch', args)],
    ['phone', async args => JSON.parse((await b.phone('fetch', args)).content[0].text)]]) {
    const first = await read({ id: 'storage:book' });
    assert.deepEqual(first.outline.map(entry => entry.tab), tabs, name);
    assert.match(first.outline_note, /call this tool again with that offset and the same revision\. Read every page before you say that something is not in this record\./);
    assert.ok(first.page.total_chars > 50_000);
    if (name === 'desktop') {
      assert.equal(first.page.complete, false);
      assert.ok(first.page.returned_chars > 11_000, 'the outline does not push the text out of the page');
      assert.match(first.text, /to read the rest\. Until then, do not say that something is not in this record\.$/);
    }
    for (const entry of first.outline) {
      const page = await read({ id: 'storage:book', offset: entry.offset, revision: first.revision });
      assert.ok(page.text.startsWith(`Sheet: ${entry.tab} (Budget (final).xlsx)\n`), name + entry.tab);
      assert.equal(page.outline, undefined, 'only the first page carries it');
      assert.equal(page.outline_note, undefined);
    }
  }
});

test('a record that fits one page has no outline; a long one without headings says so', async t => {
  const talk = Array.from({ length: 500 }, (_, i) => `${i % 2 ? 'Morgan Vale' : 'Casey Rowe'}: Point ${i} about the workshop and the paint.`).join('\n');
  const b = await brain(t, [record('storage', 'short', 'Rooms.xlsx', await workbook('Rooms.xlsx', ['One', 'Two'], 20)),
    record('storage', 'middle', 'Halls.xlsx', await workbook('Halls.xlsx', ['One', 'Two'], 130)), record('storage', 'talk', 'Casey and Morgan', talk)]);
  const short = await b.desktop('brain_fetch', { id: 'storage:short' });
  assert.equal(short.page.complete, true);
  assert.equal(short.outline, undefined);
  assert.equal(short.outline_note, undefined);
  // A record of a little more than one page still arrives whole when it fits the reply.
  const middle = await b.desktop('brain_fetch', { id: 'storage:middle' });
  assert.ok(middle.page.total_chars > 12_000 && middle.page.total_chars < 16_000, String(middle.page.total_chars));
  assert.equal(middle.page.complete, true);
  const long = await b.desktop('brain_fetch', { id: 'storage:talk' });
  assert.equal(long.outline, undefined);
  assert.equal(long.outline_note, 'This long record has no tabs or headings to jump to. Read every page before you say that something is not in this record.');
});

test('a mail lists its saved files with their ids, and a long one where each earlier message starts', async t => {
  const mail = (id, attachments, body) => record('gmail', id, 'Re: Lease', ['From: Casey Rowe <casey@rowe.invalid>', 'To: morgan@vale.invalid', 'Date: 2026-12-01T10:00:00.000Z', 'Subject: Re: Lease',
    ...(attachments ? [`Attachments: ${attachments}`] : []), '', body].join('\n'), { category: 'gmail' });
  const file = (id, path, filename, status, content) => record('gmail', `${id}#mime${path}`, `attachment ${filename} in email from Casey Rowe on 2026-12-01`, content,
    { category: 'gmail', family_of: `gmail:${id}`, attachment: { parent_message_id: id, mime_part_path: path, status, ...(filename ? { filename } : {}) } });
  const b = await brain(t, [
    mail('m1', 'Lease.pdf, "plan".xlsx, keys.txt', ['See the files.', '', 'On Mon, Nov 30, 2026 at 9:15\u202fAM Morgan Vale <morgan@vale.invalid> wrote:', lines(150, '> '), '> ',
      '> On Sun, Nov 29, 2026 at 8:00\u202fPM Casey Rowe <casey.rowe@long-address.rowe.invalid>', '> wrote:', lines(150, '>> '), '', '-----Original Message-----',
      'From: Dana Quill <dana@quill.invalid>', 'Sent: Friday, November 27, 2026 4:00 PM', 'To: Casey Rowe', 'Subject: Lease', '', lines(60)].join('\n')),
    file('m1', '1.2', 'Lease.pdf', 'extracted', 'The rent is due on the first day.'), file('m1', '1.3', '"plan".xlsx', 'incomplete', 'Rooms: two.'), file('m1', '1.4', '', 'credential_withheld', 'The attachment was withheld.'),
    mail('m2', 'Photo.zip', 'Hello.'), mail('m10', '', 'Hello again.'), file('m10', '1.2', 'Other.pdf', 'extracted', 'Another mail.')]);
  const files = [{ id: 'gmail:m1#mime1.2', name: 'Lease.pdf' }, { id: 'gmail:m1#mime1.3', name: '"plan".xlsx', text: 'read in part' }, { id: 'gmail:m1#mime1.4', name: 'withheld for safety', text: 'not readable' }];
  for (const read of [args => b.desktop('brain_fetch', args), async args => JSON.parse((await b.phone('fetch', args)).content[0].text)]) {
    const page = await read({ id: 'gmail:m1' });
    assert.deepEqual(page.attachments, files);
    assert.deepEqual(page.outline.map(entry => entry.message), ['Mon, Nov 30, 2026 at 9:15 AM Morgan Vale', 'Sun, Nov 29, 2026 at 8:00 PM Casey Rowe', 'Friday, November 27, 2026 4:00 PM, Dana Quill']);
    const jump = await read({ id: 'gmail:m1', offset: page.outline[2].offset, revision: page.revision });
    assert.match(jump.text, /^From: Dana Quill <dana@quill\.invalid>\nSent: Friday/);
    assert.equal(jump.attachments, undefined);
    assert.match((await read({ id: page.attachments[0].id })).text, /The rent is due on the first day/);
    // Named in the mail, not saved: nothing is invented. Another mail's file is not shown.
    assert.equal((await read({ id: 'gmail:m2' })).attachments, undefined);
  }
  b.f.raw("UPDATE documents SET deleted_at=1 WHERE source_id='m1#mime1.2'");
  assert.deepEqual((await b.desktop('brain_fetch', { id: 'gmail:m1' })).attachments, files.slice(1));
  b.f.control.failOn = /#mim|\$\.attachment\.filename/;
  assert.match((await b.desktop('brain_fetch', { id: 'gmail:m1' })).text, /Attachments: Lease\.pdf/, 'the mail is still readable');
  b.f.control.failOn = null;
});

test('headings, pages, slides and older attachment text are found; ordinary lines are not', () => {
  const notes = saved('Casey <> Morgan', `# Casey <> Morgan\n\n## Summary\n${lines(100)}\n\n### Next step: **the shop**\n${lines(100)}\n\n## Transcript\n${lines(300)}\n\n## Summary\n${lines(20)}`);
  assert.deepEqual(notes.parts, [{ heading: 'Casey <> Morgan' }, { heading: 'Summary' }, { heading: 'Next step: the shop' }, { heading: 'Transcript' }, { heading: 'Summary' }]);
  const lease = saved('Lease.pdf', Array.from({ length: 6 }, (_, i) => `[Page ${i + 1}]\n${i % 2 ? 'LEASE OF THE SHOP' : `PART ${i + 1}. RULE ${i + 1}`}\nSection 5 of the lease says that the tenant pays.\nPart of this is old.\nExhibit A is attached,\n${lines(30)}`).join('\n\n'));
  assert.deepEqual(lease.parts, [{ page: '1' }, { heading: 'PART 1. RULE 1' }, { page: '2' }, { page: '3' }, { heading: 'PART 3. RULE 3' }, { page: '4' }, { page: '5' }, { heading: 'PART 5. RULE 5' }, { page: '6' }]);
  assert.equal(lease.at(lease.map.outline[4]), 'PART 3. RULE 3');
  const mixed = saved('Old mail', `Hello\n\n[PDF attachment 1: "Plan \\"A\\".pdf": native text]\n${lines(150)}\n[[page 2 | OCR]]\n${lines(150)}\n\nSlide 3\nThe new shop\n${lines(20)}\n\nTable: rooms.csv\nRoom: one`);
  assert.deepEqual(mixed.parts, [{ attachment: 'Plan \\"A\\".pdf' }, { page: '2' }, { slide: '3 The new shop' }, { table: 'rooms.csv' }]);
  for (const line of ['#garden', 'On Friday we paint.', 'From: the shop to the garden', 'Sheet metal: two', 'Slide 3 is missing', 'Part two of the plan', 'section 3 Paint', 'Schedule a call', 'He wrote:', 'Page 3']) {
    assert.deepEqual(saved('x', `${lines(3)}\n${line}\n${lines(3)}`).parts, [], line);
  }
  // The top line of every page is one heading, not one per page.
  assert.deepEqual(saved('Policy', Array.from({ length: 12 }, () => `Section 1. Cover\n${lines(20)}`).join('\n')).parts, [{ heading: 'Section 1. Cover' }]);
});

test('heading lines with no name are passed over, also when they return far apart', () => {
  // Nothing is listed yet when the second empty heading arrives; reading the last entry threw,
  // and the first page of such a record could not be fetched at all.
  for (const empty of ['# #', '## **', '# ########']) {
    const twice = `${empty}\n${lines(20)}\n${empty}\n${lines(300)}`;
    assert.deepEqual(documentOutline([twice]).outline ?? [], [], empty);
    const named = documentOutline([`${empty}\n${lines(20)}\n${empty}\n${lines(20)}\n# Paint order\n${lines(300)}`]);
    assert.deepEqual((named.outline ?? []).map(part => part.heading), ['Paint order'], empty);
  }
});

test('a very large record keeps a small outline that covers all of it, and names stay plain data', () => {
  const big = saved('Big.xlsx', Array.from({ length: 300 }, (_, i) => `Sheet: Tab ${i} with a long name\u0007 ${'n'.repeat(80)} (Big.xlsx)\n${lines(12)}`).join('\n\n'));
  assert.ok(Buffer.byteLength(JSON.stringify(big.map.outline)) <= 2500);
  assert.equal(big.map.outline.length + big.map.outline_more, 300);
  assert.equal(big.map.outline[0].tab, 'Tab 0 with a long name ' + 'n'.repeat(46) + '…');
  assert.ok(big.map.outline.at(-1).offset > big.body.length * 0.9, 'it reaches the end of the record');
  const few = saved('Rooms.xlsx', Array.from({ length: 55 }, (_, i) => `Sheet: Room ${i} (Rooms.xlsx)\n${lines(12)}`).join('\n\n'));
  assert.equal(few.map.outline.length, 55, 'every tab is named as long as the names fit');
  const deep = saved('Notes', ['# Notes', ...Array.from({ length: 30 }, (_, i) => `## Day ${i}\n### Morning ${i}\n${lines(4)}\n#### Tea ${i}\n${lines(4)}`)].join('\n'));
  assert.deepEqual(deep.parts.map(part => part.heading), ['Notes', ...Array.from({ length: 30 }, (_, i) => `Day ${i}`)], 'the deepest headings give way first');
  // One long line and a text without line breaks cost no time.
  const started = performance.now();
  saved('Line', '# '.repeat(200_000));
  saved('Quotes', '> '.repeat(200_000));
  assert.ok(performance.now() - started < 3000);
});

test('both connections describe the outline where a client still shows it', async t => {
  const b = await brain(t, [record('storage', 'x', 'X', 'Hello.')]);
  const { desktop, phone } = await b.tools();
  for (const [list, name] of [[desktop, 'brain_fetch'], [phone, 'fetch']]) {
    const text = list.find(tool => tool.name === name).description.slice(0, 2000);
    assert.match(text, /The first page of a long record has an outline: where each sheet tab, slide, PDF page, attachment, earlier message and heading starts\. To jump, call again with that offset and the same revision\./);
    assert.match(text, /A mail lists its saved attachments with their ids/);
    assert.match(text, /Read every page before you say that something is not in this record\./);
  }
});
