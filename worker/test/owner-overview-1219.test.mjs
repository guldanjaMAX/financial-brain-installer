import test from 'node:test';
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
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

const leadReading = (question, doc, other = docs[1]) => {
  const result = finalizeDocumentAnswer({ question, docs:[other, doc], asOf:'2026-01-17', searchComplete:true });
  assert.equal(result.answer_contract.reading_in_coverage, true);
  assert.notEqual(result.answer_contract.written, true);
  assert.match(result.answer, /What it read:.*\[3\]/s);
  const payload = { ...result, mode:'think', gaps:[], results:[docs[0], other, doc].map((row,i) =>
    ({...row, chunk_uid:'record-' + i})), citations:result.usedDocs.map(({n,title,source}) => ({n,title,source})) };
  if (other.n === 2 && result.answer.split('\n')[0].includes('[3]')) {
    assert.equal(answerResponseContractDiagnostic(payload), null);
    const tampered = result.answer.replace(/\d+/, '9999');
    assert.ok(answerResponseContractDiagnostic({...payload, answer:tampered}));
    if (/\$|USD /.test(result.answer.split('\n')[0])) {
      const altered = result.answer.replace(/(\$|USD )[\d,.]+/, '$1999.99');
      assert.notEqual(altered, result.answer);
      assert.ok(answerResponseContractDiagnostic({...payload, answer:altered}));
    }
  }
  return result.answer.split('\n\nCoverage:')[0];
};

test('a named email fee or scheduled Drive event leads with its single literal statement', () => {
  const fee = { ...docs[0], n:3, source_kind:'gmail', title:'Example service fee', date_source:'gmail:internalDate',
    snippet:'[Example service fee] The Example service fee is USD 42.09 for January 2026.' };
  const event = { ...docs[0], n:3, source_kind:'drive', title:'North inventory count.txt', date_reliable:false, date_source:'content',
    snippet:'[North inventory count.txt] The North inventory count is scheduled for January 28, 2026.' };
  const q = 'According to the Example service fee email, what is the January 2026 fee?';
  assert.match(leadReading(q, fee), /USD 42\.09.*January 2026.*\[3\]/);
  assert.match(leadReading('When is the North inventory count scheduled in Drive?', event), /January 28, 2026.*\[3\]/);
  for (const change of [{ read_complete:false }, { source_kind:'drive' }, { selection:{state:'superseded'} },
    { snippet:fee.snippet+' Corrected to USD 80.' }, { snippet:fee.snippet.replace('January','February') }])
    assert.doesNotMatch(leadReading(q, { ...fee, ...change }), /42\.09/);
  assert.doesNotMatch(leadReading(q, fee, {...fee, n:4}), /42\.09/);
});

test('month and store questions cite only the requested report or cells, retaining partial dates', () => {
  const report = { ...docs[0], n:3, title:'2025-12-01 sales across all stores', ts:'2025-12-01T00:00:00Z',
    snippet:'[2025-12-01 sales across all stores] 2025-12-01: net sales $1,204.12 across 1 store and stream rows. '+
      '| store | revenue_stream | net_sales | transactions | units | | --- | --- | --- | --- | --- | '+
      '| East | goods | $1,204.12 | 1 | 4 | | Grand total | all | $1,204.12 | 1 | 4 |' };
  const q = 'What were net sales across all stores in December 2025?';
  assert.match(leadReading(q,report), /2025-12.*\$1,204\.12.*\[3\]/);
  assert.doesNotMatch(leadReading(q,{...report,snippet:report.snippet.replace('all | $1,204.12','all | $1,204.11')}), /1,204/);
  const history = { ...docs[0], n:3, title:'East sales by month', ts:'2026-01-17T00:00:00Z', date_source:'custom_api:fetched_date',
    snippet:'[East sales by month] East monthly sales history through 2026-01-17. '+
      '| period | net_sales | transactions | units | | --- | --- | --- | --- | '+
      '| 2025-12-01 | $705.02 | 1 | 4 | | 2026-01-01 | $320.07 | 3 | 6 |' };
  assert.match(leadReading('Show me East sales by month.',history), /\$705\.02.*\$320\.07.*\[3\]/s);
  const single = 'How much did East sell in January 2026?';
  const lead = leadReading(single,history);
  assert.match(lead, /2026-01-17.*partial.*\$320\.07.*\[3\]/is);
  assert.doesNotMatch(lead, /705/);
  for (const change of [{date_reliable:false}, {snippet:history.snippet.replace('2025-12-01','2026-01-01')},
    {title:'West sales by month'}, {snippet:history.snippet+' Revised amounts pending.'}])
    assert.doesNotMatch(leadReading(single, {...history,...change}), /320/);
});
