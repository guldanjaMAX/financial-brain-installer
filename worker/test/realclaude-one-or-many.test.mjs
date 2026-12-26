// "remember priscilla wants every invoice as one pdf" was saved. Then the owner asked "how does priscilla want the
// invoices". The Brain had read the note, but behind five records that only name her: the note says "invoice" and
// "wants", the question "invoices" and "want". A long reading is cut at its end, so Claude never saw the note and
// answered that there was nothing. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeDocumentAnswer } from '../src/lib/document-answer.js';

const record = (n, source, title, snippet) => ({ n, source, ref: 'r' + n, title, snippet, ts: `2026-12-${String(n).padStart(2, '0')}T17:00:00.000Z`,
  date_reliable: true, text_source: 'native', text_reliable: true, read_complete: true });
// In the order in which the search found them.
const mails = [1, 2, 3, 4, 5].map(n => record(n, 'gmail', `Tiles for hall ${n}`, `From: Paula Reyes. The tiles for hall ${n} are on the truck. Paula Reyes has the key.`));
const read = (question, last) => finalizeDocumentAnswer({ question, docs: [...mails, last], checks: [{ supported: false, complete: false }], retrievedCount: 6, searchComplete: true, asOf: '2026-12-23' })
  .answer.split('\n').filter(line => line.startsWith('Likely relevant:'));

test('a note that says "every invoice" leads the reading for a question about "the invoices"', () => {
  const lines = read('how does paula want the invoices', record(6, 'owner-notes', 'Paula wants every invoice as one PDF', 'Paula wants every invoice as one PDF.'));
  assert.equal(lines.length, 6, 'no record is dropped');
  assert.match(lines[0], /every invoice as one PDF/);
});

test('a record about "deliveries" leads the reading for a question about one delivery', () => {
  assert.match(read('where does paula want the delivery', record(6, 'gmail', 'Deliveries', 'Paula Reyes: deliveries go to the back door.'))[0], /back door/);
});

// Only one and many are the same word. A longer word stays another word.
test('a longer word with the same start does not lead', () => {
  assert.match(read('what did paula say about the bill', record(6, 'gmail', 'Billing address', 'Paula Reyes: the billing address is new.'))[0], /hall 1/);
});
