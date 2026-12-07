import test from 'node:test';
import assert from 'node:assert/strict';
import {DOCUMENT_AMOUNT_NO_MATCH, finalizeDocumentAnswer} from '../src/lib/document-answer.js';
import {withLedgerAnswer} from '../src/lib/ledger-answer.js';
import {build,doc} from './fixtures/document-audit/cross-source-freshness/lib.mjs';
const asOf='2026-12-03', question='What is the invoice amount in synthetic-invoice-proof?';
const invoice={n:2,title:'Invoice',source:'documents',ref:'fixture',snippet:'synthetic-invoice-proof. Invoice amount: USD 731.29.',
  ts:asOf,date_reliable:true,text_source:'native',text_reliable:true,read_complete:true};
const bank={...invoice,n:1,title:'Bank activity',source:'bank_activity',ref:'sandbox',snippet:'Bank activity: USD 42.19.'};
const check={supported:true,complete:true,evidence:[2]};
const firstFigure=b=>/USD\s*(-?\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(b.answer)?.[1];
function contract(b) {
  assert.ok(b.answer.trim());
  assert.match(b.answer,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(b.answer,/cannot answer|can't answer|confidence\s*[:(]|\b(?:High|Medium|Low) confidence/i);
  assert.ok(b.confidence.missing.every(m=>b.answer.includes(m)));
}
for(const [label,extra] of [
  ['no draft',{}],['rejected draft',{draft:'USD 42.19 [1].',checks:[{supported:false,complete:false}]}],
  ['cited draft rebuilt by provenance',{draft:'Invoice amount: USD 731.29 [2].',checks:[check],approvedDocs:[invoice]}],
  ['multiple cited records',{draft:'Bank activity: USD 42.19 [1]. Invoice amount: USD 731.29 [2].',checks:[check],approvedDocs:[bank,invoice]}],
  ['unresolved correction',{draft:'Invoice amount: USD 731.29 [2].',docs:[bank,{...invoice,selection:{state:'unresolved'}}]}],
])test('invoice leads despite bank-first retrieval: '+label,()=>{
  const b=finalizeDocumentAnswer({question,docs:[bank,invoice],searchComplete:true,asOf,...extra});
  assert.equal(b.answer_contract.kind,'document');assert.ok(b.usedDocs.length>=2,'both real records reached the finalizer');
  contract(b);assert.equal(firstFigure(b),'731.29');assert.match(b.answer,/USD 42\.19/,'context retained');
  assert.ok(b.confidence.percent<90,'uncertain reading never promoted');
});
const row='| 2026-12-02 | Synthetic shop | [amount to verify] | outflow |';
const moneyQ='What amount does the bank activity record list for this one Sandbox row: '+row+'? Quote this one row only, not a sum.';
const table={...bank,snippet:'# Bank activity\n| Date | Description | Amount | Direction |\n| 2026-12-01 | Synthetic cafe | USD 42.19 | outflow |\n| 2026-12-02 | Synthetic shop | USD 19.17 | outflow |'};
test('money question reaches document continuation, not ledger finalizer',async()=>{
  let continued=0,provider=0;
  const response=await withLedgerAnswer({env:{BRAIN_TIMEZONE:'UTC'},question:moneyQ,scopePrincipalKind:'owner',grantScope:{all:true},
    now:Date.parse(asOf+'T12:00:00Z'),callLLM:async()=>{provider++;throw Error('unexpected provider');}},async gap=>{
      continued++;return Response.json({mode:'think',...finalizeDocumentAnswer({question:moneyQ,docs:[invoice,table],gaps:gap?[gap]:[],searchComplete:true,asOf})});
    });
  const b=await response.json();assert.equal(continued,1,'actual ledger decision reached its continuation');assert.equal(provider,0);
  assert.equal(b.answer_contract.kind,'document');contract(b);
});
test('selected bank row leads before neighboring rows within the same document',()=>{
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[invoice,table],searchComplete:true,asOf});
  contract(b);assert.equal(firstFigure(b),'19.17');
  assert.match(b.answer,/Synthetic cafe.*USD 42\.19/s,'neighboring context retained');
});
test('ambiguous duplicate row identifiers never nominate one row as the requested row',()=>{
  const duplicated={...table,snippet:table.snippet+'\n| 2026-12-02 | Synthetic shop | USD 21.33 | outflow |'};
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[duplicated],searchComplete:true,asOf});
  assert.ok(b.usedDocs.length===1);contract(b);assert.doesNotMatch(b.answer.split('\n')[0],/^The requested row says:/);
  assert.match(b.answer,/USD 19\.17/);assert.match(b.answer,/USD 21\.33/);assert.ok(b.confidence.percent<90);
});
test('actual HTTP think route preserves a requested row before candidate whitespace normalization',async()=>{
  const h=await build({sources:[{name:'documents',kind:'upload',lastIngestDaysAgo:0,sweepDaysAgo:0}],
    docs:[doc('documents','table','Bank activity',table.snippet,1)],draft:'The documents do not answer the question.'});
  try {
    const r=await h.think(moneyQ);
    assert.equal(r.http,200);assert.equal(r.body.answer_contract.kind,'document');
    assert.ok(h.fixture.seen.sql.some(s=>s.includes('LIMIT 501')),'real full-record read reached');
    contract(r.body);assert.equal(firstFigure(r.body),'19.17');
    assert.match(r.body.answer.split('\n')[0],/^The requested row says:/);
  }finally{h.close();}
});
test('a contiguous asked identifier outranks detached copies of its words',()=>{
  const decoy={...bank,snippet:'setup journey separate from abcd1234 invoice amount USD 99.11.'};
  const actual={...invoice,snippet:'setup-journey-abcd1234. Invoice amount: USD 731.29.'};
  const b=finalizeDocumentAnswer({question:'What is the invoice amount in setup-journey-abcd1234?',docs:[decoy,actual],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);assert.equal(firstFigure(b),'731.29');
});
test('a non-amount wildcard question cannot nominate a row amount',()=>{
  const b=finalizeDocumentAnswer({question:'What status for | 2026-12-02 | Synthetic shop | [my status] | outflow |?',docs:[table],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);assert.doesNotMatch(b.answer.split('\n')[0],/^The requested row says:/);
});
test('qualified or unresolved ordinary records retain their context before any selected figure',()=>{
  for(const extra of [{snippet:'This row is void.\n'+table.snippet},{selection:{state:'unresolved'}}]) {
    const b=finalizeDocumentAnswer({question:moneyQ,docs:[{...table,...extra}],searchComplete:true,asOf});
    assert.equal(b.usedDocs.length,1);assert.doesNotMatch(b.answer.split('\n')[0],/^The requested row says:/);assert.ok(b.confidence.percent<90);
  }
});
test('a matching unresolved or qualified other record prevents a unique-row lead',()=>{
  const correction={...table,n:3,snippet:table.snippet.replace('USD 19.17','USD 21.33')};
  for(const other of [{...correction,selection:{state:'unresolved'}},{...correction,snippet:'This row is void.\n'+correction.snippet}]) {
    const b=finalizeDocumentAnswer({question:moneyQ,docs:[table,other],searchComplete:true,asOf});
    assert.equal(b.usedDocs.length,2);assert.doesNotMatch(b.answer.split('\n')[0],/^The requested row says:/);
  }
});
test('identical copies from overlapping chunks are one quoted row, never an added amount',()=>{
  const row='| 2026-12-02 | Synthetic shop | USD 19.17 | outflow |';
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[{...table,snippet:table.snippet+'\n'+row}],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);assert.match(b.answer.split('\n')[0],/^The requested row says:/);assert.equal(firstFigure(b),'19.17');
});
test('a bounded-out table cannot certify unique row selection in another record',()=>{
  const large={...table,n:3,snippet:Array(129).fill('| 2026-12-02 | Other shop | USD 21.33 | outflow |').join('\n')};
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[table,large],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);assert.doesNotMatch(b.answer.split('\n')[0],/^The requested row says:/);
});

// The entire first part, not merely its first line, is the owner lead.
const leadOf=b=>b.answer.split('\n\nCoverage:')[0];
const readingOf=b=>b.answer.split('\n\nCoverage:')[1]?.split('\nMissing or counted twice:')[0]||'';
const moneyIn=value=>[...value.matchAll(/USD\s*[+−-]?\d[\d,]*(?:\.\d+)?/g)].map(m=>m[0]);
for(const [label,extra] of [
  ['rung 3',{}],
  ['rejected model',{draft:'Bank activity: USD 42.19 [1].',checks:[{supported:false,complete:false}]}],
  ['provenance rebuild',{draft:'Invoice amount: USD 731.29 [2].',checks:[check],approvedDocs:[invoice]}],
  ['multiple draft citations',{draft:'Bank activity: USD 42.19 [1]. Invoice amount: USD 731.29 [2].',checks:[check],approvedDocs:[bank,invoice]}],
])test('LEADWALL: one invoice clause in the whole lead; all records under coverage: '+label,()=>{
  const b=finalizeDocumentAnswer({question,docs:[bank,invoice],searchComplete:true,asOf,...extra});
  assert.equal(b.usedDocs.length,2,'both evidence records reached finalization');contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),['USD 731.29']);
  assert.match(leadOf(b),/2026-12-03.*\[2\]/);
  assert.match(readingOf(b),/What it read:\n/);
  assert.match(readingOf(b),/Bank activity.*USD 42\.19.*\[1\]/);
  assert.match(readingOf(b),/Invoice.*USD 731\.29.*\[2\]/);
});
test('LEADWALL: bank lead quotes exactly the requested row, with no table totals or other records',()=>{
  const summary={...table,source_kind:'bank_activity',snippet:'Money in: USD 0.00. Money out: USD 1000.00. Net: USD -1000.00.\n'+table.snippet};
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[summary,invoice],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),['USD 19.17']);
  assert.match(leadOf(b),/2026-12-02.*Synthetic shop.*\[1\]/);
  assert.match(readingOf(b),/USD 0\.00.*USD 1000\.00.*USD -1000\.00/s);
  assert.match(readingOf(b),/USD 42\.19/);assert.match(readingOf(b),/USD 731\.29/);
});
test('LEADWALL: ambiguous rows give a plain gap before both cited alternatives',()=>{
  const duplicate={...table,snippet:table.snippet+'\n| 2026-12-02 | Synthetic shop | USD 21.33 | outflow |'};
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[duplicate],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),[]);assert.equal(leadOf(b),DOCUMENT_AMOUNT_NO_MATCH);
  assert.match(readingOf(b),/USD 19\.17.*USD 21\.33/s);
});
test('LEADWALL: retrieval relevance alone never selects a target record',()=>{
  const b=finalizeDocumentAnswer({question:'What is the amount?',docs:[bank,invoice],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),[]);assert.equal(leadOf(b),DOCUMENT_AMOUNT_NO_MATCH);
  assert.match(readingOf(b),/USD 42\.19/);assert.match(readingOf(b),/USD 731\.29/);
});
test('LEADWALL: source title amounts and other fields never precede the requested invoice clause',()=>{
  const target={...invoice,title:'Other quote USD 99.11',snippet:'synthetic-invoice-proof. Other amount: USD 99.11. Invoice amount: USD 731.29.'};
  const b=finalizeDocumentAnswer({question,docs:[bank,target],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),['USD 731.29']);assert.match(leadOf(b),/2026-12-03.*\[2\]/);
  assert.match(readingOf(b),/USD 99\.11/);
});
test('LEADWALL: multiple records with the exact identifier do not nominate one amount',()=>{
  const correction={...invoice,n:3,snippet:invoice.snippet.replace('731.29','21.33')};
  const b=finalizeDocumentAnswer({question,docs:[invoice,correction],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.match(readingOf(b),/USD 731\.29/);assert.match(readingOf(b),/USD 21\.33/);
});
test('LEADWALL: one general reading lead replaces a wall without silently losing context',()=>{
  const docs=[{...invoice,n:1,snippet:'The review is on Monday.'},{...bank,n:2,snippet:'The review is on Tuesday.'}];
  const b=finalizeDocumentAnswer({question:'When is the review?',docs,searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,2);contract(b);assert.ok(leadOf(b).split('\n').filter(Boolean).length===1);
  assert.match(readingOf(b),/Monday.*\[1\]/);assert.match(readingOf(b),/Tuesday.*\[2\]/);
});
test('LEADWALL: the actual HTTP route puts neighboring rows and other records under coverage',async()=>{
  const h=await build({sources:[{name:'documents',kind:'upload',lastIngestDaysAgo:0,sweepDaysAgo:0}],
    docs:[doc('documents','table','Bank activity',table.snippet,1),doc('documents','invoice','Invoice',invoice.snippet,1)],
    draft:'The documents do not answer the question.'});
  try {
    const r=await h.think(moneyQ);
    assert.equal(r.http,200);assert.ok(h.fixture.seen.sql.some(s=>s.includes('LIMIT 501')),'full-record path reached');
    assert.deepEqual(moneyIn(leadOf(r.body)),['USD 19.17']);
    assert.match(readingOf(r.body),/USD 42\.19/);assert.match(readingOf(r.body),/USD 731\.29/);contract(r.body);
  }finally{h.close();}
});

for(const [label,extra] of [
  ['a different field after an unknown invoice amount',{snippet:'synthetic-invoice-proof. Invoice amount: unknown, deposit: USD 98.51.'}],
  ['a suffix amount plus another field',{snippet:'synthetic-invoice-proof. Invoice amount: 250 dollars plus USD 98.51.'}],
  ['a competing scaled amount',{snippet:invoice.snippet+' Invoice amount: USD 98.51 million.'}],
  ['a cancelled title',{title:'Cancelled invoice'}],
  ['a non-operative selection',{selection:{state:'superseded'}}],
  ['a qualified additional excerpt',{retrieval_excerpts:['The remittance was void.']}],
  ['a next-line scale',{snippet:'synthetic-invoice-proof.\nInvoice amount: USD 500.00\nmillion.'}],
  ['a global scale',{snippet:'synthetic-invoice-proof.\nAll amounts in thousands.\nInvoice amount: USD 500.00.'}],
  ['payment terms mistaken for currency',{snippet:'synthetic-invoice-proof. Invoice amount: NET 30.'}],
])test('LEADWALL: unsafe requested amount retains all context without nominating a lead: '+label,()=>{
  const b=finalizeDocumentAnswer({question,docs:[{...invoice,...extra}],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.doesNotMatch(leadOf(b),/requested record says:/);
  assert.match(readingOf(b),/says:/);assert.ok(b.confidence.percent<90);
});
test('LEADWALL: a lone search result does not establish an unmatched named record',()=>{
  const b=finalizeDocumentAnswer({question:'What is the invoice amount in OtherVendor?',docs:[invoice],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.match(readingOf(b),/USD 731\.29/);
});
test('LEADWALL: ambiguous explicit rows never fall back to a different document-level amount',()=>{
  const duplicate={...table,snippet:'Transaction amount: USD 55.50.\n'+table.snippet+'\n| 2026-12-02 | Synthetic shop | USD 21.33 | outflow |'};
  const b=finalizeDocumentAnswer({question:'What transaction amount for '+row+'?',docs:[duplicate],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.match(readingOf(b),/USD 55\.50.*USD 19\.17.*USD 21\.33/s);
});
test('LEADWALL: a second suffix money value inside a row prevents a single-figure nomination',()=>{
  const q=moneyQ.replace('Synthetic shop','15 dollars at shop'),d={...table,snippet:table.snippet.replace('Synthetic shop','15 dollars at shop')};
  const b=finalizeDocumentAnswer({question:q,docs:[d],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.doesNotMatch(leadOf(b),/15 dollars/);assert.match(readingOf(b),/15 dollars at shop/);
});
for(const [label,extra] of [
  ['a noncanonical competing amount',{snippet:table.snippet+'\n| 2026-12-02 | Synthetic shop | USD 2 million | outflow |'}],
  ['unverified text',{text_reliable:false}],
  ['failed successor discovery',{selection:{state:'unknown',reason:'discovery_unavailable'}}],
])test('LEADWALL: row uniqueness needs the full reliable inventory: '+label,()=>{
  const b=finalizeDocumentAnswer({question:moneyQ,docs:[{...table,...extra}],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,1);contract(b);assert.deepEqual(moneyIn(leadOf(b)),[]);
  assert.match(readingOf(b),/USD 19\.17/);
});
test('LEADWALL: actual generated invoice heading and marker survive the HTTP field-clause read',async()=>{
  const content='# Setup journey invoice\nsynthetic-invoice-proof\nInvoice amount: USD 731.29. Synthetic test record only.\n';
  const h=await build({sources:[{name:'documents',kind:'upload',lastIngestDaysAgo:0,sweepDaysAgo:0}],
    docs:[doc('documents','invoice','journey-invoice.md',content,1)],draft:'The documents do not answer the question.'});
  try {
    const r=await h.think(question);assert.equal(r.http,200);
    assert.ok(h.fixture.seen.sql.some(s=>s.includes('LIMIT 501')),'generated record read reached');
    assert.deepEqual(moneyIn(leadOf(r.body)),['USD 731.29']);
    assert.match(leadOf(r.body),/As of .*\[1\]/);contract(r.body);
  }finally{h.close();}
});
for(const q of [question,moneyQ])test('LEADWALL: field-shaped totals and many same-day records stay outside the lead: '+(q===question?'invoice':'bank row'),()=>{
  const summary={...table,source_kind:'bank_activity',snippet:'Money in: USD 0.00. Money out: USD 1000.00. Net: USD -1000.00.\n'+table.snippet};
  const context=Array.from({length:10},(_,i)=>({...bank,n:i+3,ref:'synthetic-context-'+i,
    snippet:`Other account: USD ${100+i}.00. Other posting: USD ${200+i}.00.`}));
  const b=finalizeDocumentAnswer({question:q,docs:[summary,invoice,...context],searchComplete:true,asOf});
  assert.equal(b.usedDocs.length,12,'the entire field-shaped reading reached the decision');contract(b);
  assert.deepEqual(moneyIn(leadOf(b)),[q===question?'USD 731.29':'USD 19.17']);
  assert.ok(moneyIn(readingOf(b)).length>=26,'all original monetary occurrences remain in coverage');
  for(const d of b.usedDocs)assert.ok(readingOf(b).includes('['+d.n+']'),'each read record stays cited');
});
