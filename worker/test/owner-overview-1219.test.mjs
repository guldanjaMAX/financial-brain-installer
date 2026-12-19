import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeDocumentAnswer, finalizeOwnerLedgerAnswer } from '../src/lib/document-answer.js';
import { classifyLedgerQuestion } from '../src/lib/ledger-question.js';
import { retrievalTimeWindow, reliableDocumentTime } from '../src/lib/query-intent.js';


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

test('a month comparison includes both months across a year boundary', () => {
  const range = q => retrievalTimeWindow(q, {now, timeZone:zone});
  const start = Date.parse('2025-12-01T07:00:00Z');
  const end = Date.parse('2026-02-01T07:00:00Z');
  for (const q of ['Sales this month vs last month', 'Last month versus this month', 'Compare this month with last month']) {
    assert.deepEqual(range(q), {start,end,timeZone:zone});
  }
  assert.equal(range('Last month').end, Date.parse('2026-01-01T07:00:00Z'));
  assert.equal(range('This month').start, range('Last month').end);
  assert.equal(range('This month vs last month in 2025'), null);
});

test('a store period at midnight UTC retains its calendar day for west-of-UTC comparisons', () => {
  const row = {ts:'2026-01-01T00:00:00.000Z',date_source:'custom_api:period',date_reliable:true};
  assert.equal(reliableDocumentTime(row, zone), Date.parse('2026-01-01T07:00:00Z'));
  assert.equal(reliableDocumentTime({...row,date_reliable:false}, zone), null);
  assert.equal(reliableDocumentTime({...row,date_source:'gmail:internalDate'}, zone), Date.parse(row.ts));
  assert.equal(reliableDocumentTime(row), Date.parse(row.ts));
});

test('a balance request by last four uses the account kind and mask without a fictitious nickname', () => {
  for (const [question,kind] of [
    ["What's the balance on the account ending 4433?",null],
    ['What is the balance in the account ending 4433?',null],
    ['How much money is in savings ending 4433?', 'savings'],
  ]) {
    const parsed = classifyLedgerQuestion(question);
    assert.equal(parsed.kind, 'balance');
    assert.equal(parsed.mask, '4433');
    assert.equal(parsed.accountKind, kind);
    assert.ok(!parsed.accountSelector && !parsed.literalAccount);
  }
  const named = classifyLedgerQuestion('What is the balance in North account ending 4433?');
  assert.ok(named.literalAccount || named.accountSelector || !named.kind);
  assert.notEqual(classifyLedgerQuestion('How much money is in savings ending 4433 last year?').kind,'balance');
});
test('cash in each bank account asks for recorded balances without a mixed-date sum', () => {
  const result = classifyLedgerQuestion('How much cash is in each bank account?');
  assert.equal(result.kind,'balance');
  assert.ok(!result.cashOnlyBalance);
  assert.notEqual(classifyLedgerQuestion('How much cash is in each bank account for taxes?').kind,'balance');
});

test('the ledger footer explains uncertainty and a check in everyday language', () => {
  const result = finalizeOwnerLedgerAnswer({answer:'Recorded spending: $2.00.',ledger:{kind:'expense_summary'},
    gaps:[{missing:'The last statement.'}]});
  assert.doesNotMatch(result.answer,/lifecycle|unproved movements|supporting-row/i);
  assert.match(result.answer,/Estimates:.*categories.*missing/i);
  assert.match(result.answer,/How to check:.*comparison.*unavailable.*statements/i);
  assert.match(result.answer,/Missing or counted twice: The last statement/);
  assert.equal(result.confidence.percent,0);
});

test('a two-month reading quotes only unambiguous store rows and retains the evidence checks', () => {
  const history = (n, store) => ({...docs[0], n, title:store+' sales by month',
    date_source:'custom_api:fetched_date', ts:'2026-01-17T00:00:00.000Z',
    snippet:'['+store+' sales by month] '+store+' monthly sales history through 2026-01-17. '+
      '| period | net_sales | transactions | units | | --- | --- | --- | --- | '+
      '| 2025-12-01 | $430.00 | 12 | 30 | | 2026-01-01 | $500.00 | 13 | 30 |'});
  const one = history(1,'South'), two = history(2,'North');
  const read = (last, question='Compare net sales this month vs last month by store.') =>
    finalizeDocumentAnswer({question,docs:[one,last],asOf:'2026-01-17',searchComplete:true});
  const result = read(two);
  const lead = result.answer.split('\n\nCoverage:')[0];
  assert.match(lead,/South.*2025-12-01.*\$430\.00.*2026-01-01.*\$500\.00.*\[1\]/);
  assert.match(lead,/North.*\[2\]/);
  assert.match(lead,/month.*partial/i);
  assert.equal(result.answer_contract.reading_in_coverage,true);
  assert.notEqual(result.answer_contract.written,true);
  for (const change of [{date_reliable:false}, {snippet:two.snippet.replace('2026-01-01','2025-12-01')},
    {snippet:two.snippet+' | 2026-01-01 | $900.00 | 21 | 50 |'}, {title:one.title}]) {
    assert.doesNotMatch(read({...two,...change}).answer.split('\n')[0],/net sales/i);
  }
  assert.doesNotMatch(read(two,'Compare net sales this month vs last month by store excluding refunds.').answer.split('\n')[0],/net sales/i);
});
