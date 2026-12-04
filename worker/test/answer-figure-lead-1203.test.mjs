import test from 'node:test';
import assert from 'node:assert/strict';
import {finalizeDocumentAnswer} from '../src/lib/document-answer.js';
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
