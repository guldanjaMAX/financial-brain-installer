import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { read, workbook } from './helpers/gmail-attachment-fixtures.mjs';

test('one Gmail delivery indexes Excel and Word text with separate file and message citations', async () => {
  const doc = {
    name: 'instructions.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: zipSync({
      'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>Use the Juniper reference when paying the balance.</w:t></w:r></w:p></w:body></w:document>'),
    }),
  };
  const result = await read([workbook(), doc]);
  assert.match(result.envelope.content, /Synthetic report delivery/);
  const files = result.attachments?.map(part => part.envelope) ?? [];
  assert.equal(files.length, 2, 'expected both searchable file records');
  for (const [index, name, evidence] of [[0, 'report.xlsx', /1234\.56/], [1, doc.name, /Juniper reference/]]) {
    assert.match(files[index].content, evidence);
    assert.ok(files[index].title.includes(name));
    assert.equal(files[index].uri, result.envelope.uri);
    assert.ok(files[index].uri.includes('fixture-message'));
  }
  assert.equal(result.unread, undefined);
});
