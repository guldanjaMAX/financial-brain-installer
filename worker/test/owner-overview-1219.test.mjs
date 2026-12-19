import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeDocumentAnswer, finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { classifyLedgerQuestion } from '../src/lib/ledger-question.js';
import { retrievalTimeWindow, reliableDocumentTime } from '../src/lib/query-intent.js';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { recordBankBalanceCheck, readBankBalanceChecks } from '../src/lib/bank-balance-tie-out.js';

const now = Date.parse('2026-01-17T14:00:00Z');
const zone = 'America/Phoenix';
const docs = [1,2].map(n => ({n, source:'orders', source_kind:'custom_api', title:'Outlet '+n,
  ts:'2026-01-05T00:00:00Z', date_reliable:true, date_source:'custom_api:period', read_complete:true,
  text_reliable:true, text_source:'native', snippet:'Outlet '+n+' net sales $123.00 for January.'}));

test('profit fallback distinguishes sales from earnings and keeps the sales sources', () => {
  for (const question of ['Show P&L by location', 'Which branch made the most profit?']) {
    const result = finalizeDocumentAnswer({question,docs,searchComplete:true});
    assert.match(result.answer.split('\n')[0], /sales.*expenses.*profit/i);
    assert.match(result.answer, /What it read:.*\[1\].*\[2\]/s);
    assert.doesNotMatch(result.answer.split('\n')[0], /\$123/);
    assert.notEqual(result.answer_contract.written, true);
  }
  const control = finalizeDocumentAnswer({question:'Which locations have sales?',docs});
  assert.doesNotMatch(control.answer,/expenses.*profit/i);
});
