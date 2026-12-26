import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { ledgerFixture, NOW } from './ledger-review-fixture.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { withLedgerAnswer } = await import(process.env.PRODUCT_CONTRACT_ROOT
  ? pathToFileURL(resolve(process.env.PRODUCT_CONTRACT_ROOT,'worker/src/lib/ledger-answer.js')).href
  : '../src/lib/ledger-answer.js');
import { answerResponseContractDiagnostic } from '../../acceptance.mjs';
import { documentIdentityDecision, identityClarificationAnswer } from '../src/lib/answer-identity.js';
import { cmdAsk } from '../../brain.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { handleMcp } from '../src/lib/mcp-endpoint.js';

const DATE = '2026-11-12T19:00:00Z';
function contract(body) {
  assert.equal(answerResponseContractDiagnostic(body), null, Object.keys(body).join(','));
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(body.answer.includes(label));
  assert.doesNotMatch(body.answer, /Confidence:|\b(?:High|Medium|Low)\s*\(?\d+%|I cannot|I can't|answer withheld/i);
}
async function documents(t, labels = ['Riley North', 'Riley South']) {
  t.mock.method(Date, 'now', () => Date.parse(DATE));
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const calls = [];
  const f = await createProductFixture({env:{BRAIN_TIMEZONE:'UTC', AI:{async run(model, input) {
    if (String(model).includes('bge-')) return {data:[[0.1,0.2]]};
    calls.push(JSON.stringify(input));
    return {response:calls.at(-1).includes('verify a proposed answer')
      ? {supported:true,complete:true,evidence:[1,2],reason:'synthetic approval'}
      : 'The invoice amount is $125.00 [1]. The invoice amount is $987.00 [2].'};
  }}}});
  t.after(() => f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('records','upload','ready',?,?,?,86400)", DATE, DATE, DATE);
  const saved = await f.post('/api/admin/brain/ingest/batch', {docs:labels.map((label, i) => ({
    source_type:'records',source_id:`invoice-${i}`,title:`${label} invoice`,
    content:`${label} invoice amount is $${i ? '987.00' : '125.00'}.`,
    occurred_at:'2026-11-10',date_source:'fixture:recorded_at',date_reliable:true,
    text_source:'native',text_reliable:true,
    metadata:{client_name:label,entity_slug:`synthetic-${i}`,evidence_lineage:{version:1,kind:'source_record'}},
  }))}, {'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(saved.status, 200, 'production ingest accepted the synthetic records');
  assert.equal(f.first('SELECT count(*) n FROM documents').n, 2);
  const ask = async (q, options = {}) => {
    const start = f.seen.sql.length;
    const response = await f.post('/api/rag/think', {q,...options}, {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status, 200);
    assert.ok(f.seen.sql.slice(start).some(sql => /FROM chunks_fts/.test(sql)), 'real retrieval reached');
    return response.json();
  };
  return {...f, ask, calls};
}

test('a small result limit cannot hide another identity with the same short name', async t => {
  const f = await documents(t);
  const body = await f.ask('What is the Riley invoice amount?', {limit:1});
  assert.equal(body.identity_resolution?.state, 'ambiguous');
  assert.equal(f.calls.length, 0, 'a narrow result page still resolves identity first');
  assert.doesNotMatch(JSON.stringify(body), /125\.00|987\.00/);
  contract(body);
});

test('explicitly asking for both complete names keeps their separate dated records', async t => {
  const f = await documents(t, ['Riley North', 'Riley South LLC']);
  const body = await f.ask('Show the invoice amounts for both Riley North and Riley South LLC.');
  assert.match(body.answer, /125\.00/);
  assert.match(body.answer, /987\.00/);
  assert.doesNotMatch(body.answer, /Which one do you mean/);
  assert.equal(body.citations.length, 2, 'both requested subjects retain independent citations');
  contract(body);
});

test('a generic client question keeps the separate records without an identity wall', async t => {
  const f = await documents(t,['Client North','Client South']);
  const body = await f.ask('List the invoice amounts by client.');
  assert.match(body.answer,/125\.00/);
  assert.match(body.answer,/987\.00/);
  assert.doesNotMatch(body.answer,/Which one do you mean/);
  assert.equal(body.citations.length,2);
  contract(body);
});

test('a fully named subject cannot hide a second ambiguous short name', async t => {
  const f = await documents(t,['Riley North','Casey East']);
  const saved = await f.post('/api/admin/brain/ingest/batch',{docs:[{
    source_type:'records',source_id:'invoice-2',title:'Casey West invoice',content:'Casey West invoice amount is $784.00.',
    occurred_at:'2026-11-10',date_source:'fixture:recorded_at',date_reliable:true,text_source:'native',text_reliable:true,
    metadata:{client_name:'Casey West',entity_slug:'synthetic-2',evidence_lineage:{version:1,kind:'source_record'}},
  }]},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(saved.status,200);
  assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
  const body = await f.ask('Compare the invoice amounts for Riley North and Casey.');
  assert.equal(body.identity_resolution?.state,'ambiguous');
  assert.match(body.answer,/Which one.*Casey East.*Casey West/);
  assert.equal(f.calls.length,0,'each requested name resolves before generation');
  assert.doesNotMatch(JSON.stringify(body),/125\.00|987\.00|784\.00/);
  contract(body);
});

test('acceptance rejects a clarification marker carrying invented prose, figures or candidates', () => {
  const good = identityClarificationAnswer({state:'ambiguous',kind:'subject',examined_count:2,choices:['Fixture A','Fixture B']});
  contract(good);
  for (const change of [
    {answer:good.answer+'\nThe amount is $900.'},
    {extra:'The amount is $900.'},
    {confidence:{...good.confidence,percent:100,band:'High'}},
    {results:[{chunk_uid:'records:foreign#0',title:'Foreign record'}]},
    {usedDocs:[{snippet:'The amount is $900.'}]},
    {ledger:{total_minor:90000}},
  ]) assert.notEqual(answerResponseContractDiagnostic({...good,...change}), null, 'forged clarification must fail acceptance');
});

test('a short person name asks one which-one question before exporting either invoice', async t => {
  const f = await documents(t);
  const body = await f.ask('What is the Riley invoice amount?');
  assert.doesNotMatch(JSON.stringify(body), /125\.00|987\.00/, 'unresolved subjects export no invoice figures');
  assert.equal(body.identity_resolution?.state, 'ambiguous');
  assert.match(body.answer, /Which.*Riley North.*Riley South.*\?/i);
  assert.equal(body.answer.match(/\?/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(body), /125\.00|987\.00/);
  assert.deepEqual(body.citations, []);
  assert.deepEqual(body.results, []);
  assert.equal(f.calls.length, 0, 'ambiguity is decided before answer generation');
  assert.ok(body.confidence.percent < 90);
  contract(body);
});

test('full-name context states the selected subject and retains only its dated evidence', async t => {
  const f = await documents(t);
  const body = await f.ask('What is the Riley North invoice amount?');
  assert.equal(body.identity_resolution?.state, 'resolved');
  assert.match(body.answer, /Riley North/);
  assert.match(body.answer, /125\.00/);
  assert.doesNotMatch(JSON.stringify(body), /987\.00/);
  assert.ok(body.citations.length > 0, 'selected evidence remains useful');
  assert.ok(body.citations.every(c => c.ts?.startsWith('2026-11-10')));
  contract(body);
});

test('an existing client filter supplies context without exposing another client as a choice', async t => {
  const f = await documents(t);
  const body = await f.ask('What is the Riley invoice amount?',{client:'Riley North'});
  assert.equal(body.identity_resolution?.state,'resolved');
  assert.match(body.answer,/125\.00/);
  assert.doesNotMatch(JSON.stringify(body),/Riley South|987\.00/);
  assert.ok(body.citations.length > 0);
  contract(body);
});

test('an unlabelled record that names the chosen subject stays in its reading', () => {
  const labelled = {client:'Riley North LLC',entity_slug:'a',title:'Contract',snippet:'The Riley North LLC fee is $125.'};
  const mail = {client:null,title:'Price change',snippet:'Riley North raises its fee to $150.'};
  const unrelated = {client:null,title:'Water bill',snippet:'Amount due: $40.'};
  const other = {client:'Casey East',entity_slug:'b',title:'Contract',snippet:'Casey East wrote to Riley North.'};
  const decision = documentIdentityDecision([labelled,mail,unrelated,other],'What fee does Riley North charge?');
  assert.equal(decision.state,'resolved');
  assert.deepEqual(decision.rows,[labelled,mail],'the newer mail stays, other subjects and unrelated records do not');
});

test('a person and company with the same short label remain separate identities', async t => {
  const f = await documents(t, ['Riley', 'Riley LLC']);
  const ambiguous = await f.ask('What is the Riley invoice amount?');
  assert.equal(ambiguous.identity_resolution?.state, 'ambiguous');
  assert.doesNotMatch(JSON.stringify(ambiguous), /125\.00|987\.00/);
  contract(ambiguous);
  const resolved = await f.ask('What is the Riley LLC invoice amount?');
  assert.equal(resolved.identity_resolution?.state, 'resolved');
  assert.match(resolved.answer, /987\.00/);
  assert.doesNotMatch(JSON.stringify(resolved), /125\.00/);
  contract(resolved);
});

test('identical labels with different stored entity keys cannot silently merge', async t => {
  const f = await documents(t, ['Riley', 'Riley']);
  const body = await f.ask('What is the Riley invoice amount?');
  assert.equal(body.identity_resolution?.state, 'ambiguous');
  assert.doesNotMatch(JSON.stringify(body), /125\.00|987\.00/);
  assert.match(body.answer, /Which/);
  contract(body);
});

test('different clients within one owning entity are not aliases of that entity', async t => {
  const f = await documents(t);
  f.raw("UPDATE documents SET entity_slug='same-owner'");
  const ambiguous = await f.ask('What is the Riley invoice amount?');
  assert.equal(ambiguous.identity_resolution?.state, 'ambiguous');
  assert.doesNotMatch(JSON.stringify(ambiguous), /125\.00|987\.00/);
  contract(ambiguous);
  const resolved = await f.ask('What is the Riley North invoice amount?');
  assert.match(resolved.answer, /125\.00/);
  assert.doesNotMatch(JSON.stringify(resolved), /987\.00/);
  contract(resolved);
});

test('short names and names beginning with an ordinary word still clarify', async t => {
  for (const labels of [['Jo North','Jo South'],['The Cedar Group','The Cedar Studio']]) {
    await t.test(labels[0].startsWith('Jo') ? 'short name' : 'ordinary first word', async t => {
      const f = await documents(t,labels);
      const body = await f.ask(`What is the ${labels[0].startsWith('Jo') ? 'Jo' : 'The Cedar'} invoice amount?`);
      assert.equal(body.identity_resolution?.state,'ambiguous');
      assert.doesNotMatch(JSON.stringify(body),/125\.00|987\.00/);
      contract(body);
    });
  }
});

test('the real owner CLI renders one question and keeps the deterministic score internal', async t => {
  const f = await documents(t);
  const body = await f.ask('What is the Riley invoice amount?');
  const directory = mkdtempSync(join(process.env.HOME,'names-owner-cli-'));
  const manifest = join(directory,'brain.manifest.json');
  writeFileSync(manifest,JSON.stringify({client:{slug:'fixture'},brain:{domain:'fixture.invalid'},infrastructure:{cloudflare:{account_id:'unused'}}}));
  const output = [];
  t.mock.method(console,'log',(...parts) => output.push(parts.join(' ')));
  try {
    await cmdAsk(manifest,{ask:async () => 'What is the Riley invoice amount?',adminKey:f.env.ADMIN_KEY,
      http:async () => Response.json(body)});
  } finally { rmSync(directory,{recursive:true,force:true}); }
  const text = output.join('\n');
  assert.match(text,/Which one.*Riley North.*Riley South/);
  assert.equal(text.match(/\?/g)?.length,1);
  assert.doesNotMatch(text,/Confidence:|\b(?:High|Medium|Low)\s*\(?\d+%|125\.00|987\.00/);
  for (const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:']) assert.ok(text.includes(label));
});

test('the shipped MCP ask renderer preserves clarification as an owner answer', async t => {
  const f = await documents(t);
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question:'What is the Riley invoice amount?'}},
  })});
  const response = await handleMcp(f.env,request,url,{grant:{profile:'librarian'},think:async body => f.ask(body.q)});
  const rpc = await response.json();
  assert.equal(rpc.result.isError,undefined);
  const text = rpc.result.content.map(item => item.text || '').join('\n');
  assert.match(text,/Which one.*Riley North.*Riley South/);
  assert.equal(text.match(/\?/g)?.length,1);
  assert.doesNotMatch(text,/Confidence:|\b(?:High|Medium|Low)\s*\(?\d+%|125\.00|987\.00/);
  for (const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:']) assert.ok(text.includes(label));
});

function accounts(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = ledgerFixture(t);
  f.env.RERANK_MODEL = 'claude-haiku-4-5-20251001';
  f.env.ANTHROPIC_API_KEY = 'synthetic-no-network-key';
  f.raw("UPDATE fin_accounts SET label='Reserve Checking' WHERE account_slug='fixture-account'");
  f.raw(`INSERT INTO fin_accounts (account_slug,entity_slug,account_kind,balance_role,mask,label,feed_mode,provenance,source_feed,basis_state,recorded_at)
    VALUES ('second-account','owner','checking','asset','1234','Reserve Checking','live','feed','bank-feed:fixture-feed','confirmed',?)`, NOW);
  f.raw(`INSERT INTO fin_account_coverage (account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,source_feed,basis_state,recorded_at)
    VALUES ('second-account','complete','2024-01-01','2026-10-31',?,'feed','bank-feed:fixture-feed','confirmed',?)`, NOW, NOW);
  f.add('first-charge','Ordinary charge','Fixture Vendor',{cents:12500,direction:'outflow'});
  f.raw(`INSERT INTO fin_transactions (txn_uid,account_slug,posted_on,amount_minor,direction,description,payee,provenance,source_feed,basis_state,recorded_at)
    VALUES ('second-charge','second-account','2026-10-05',98700,'outflow','Ordinary charge','Fixture Vendor','feed','bank-feed:fixture-feed','confirmed',?)`, NOW);
  f.read = async (question, selector = 'Reserve Checking', grammar = false, kind = 'expense_summary') => {
    const start = f.calls.length;
    const changes = f.first('SELECT total_changes() n').n;
    const response = await withLedgerAnswer({env:f.env,question,
      callLLM:async () => {
        assert.equal(grammar,false,'a complete grammar plan bypasses extraction');
        return {content:[{type:'text',text:JSON.stringify({ambiguous:false,unanswered_part:null,intents:[{kind,direction:kind === 'transfers' ? null : 'outflow',vendor_text:null,account_hint:selector,count:null,amount_text:null,date_text:null,period:{type:'none'}}]})}]};
      },
      now:Date.parse(NOW),grantScope:{all:true},scopePrincipalKind:'owner'}, () => assert.fail('unrelated document fallback'));
    assert.ok(f.calls.slice(start).some(sql => /FROM fin_accounts/.test(sql)), 'populated account inventory reached');
    assert.equal(f.first('SELECT total_changes() n').n,changes,'reading is read only');
    return response.json();
  };
  return f;
}

test('a named account cannot add transactions from two account identities', async t => {
  const f = accounts(t);
  const before = f.first('SELECT total_changes() n').n;
  const body = await f.read('Could you retrieve spending in Reserve Checking this month?');
  assert.ok(f.calls.some(sql => /FROM fin_accounts/.test(sql)), 'populated account inventory reached');
  assert.doesNotMatch(JSON.stringify(body), /1112\.00|125\.00|987\.00/, 'unresolved accounts export no transaction figures');
  assert.equal(body.identity_resolution?.state, 'ambiguous');
  assert.match(body.answer, /Which.*account.*\?/i);
  assert.doesNotMatch(JSON.stringify(body), /1112\.00|125\.00|987\.00/);
  assert.equal(f.first('SELECT total_changes() n').n, before, 'read only');
  contract(body);
});

test('a generic ownership prefix preserves a real duplicate nickname or ending clarification', async t => {
  const f = accounts(t);
  for (const selector of ['our business Reserve Checking', 'business account ending 1234']) {
    const body = await f.read(`Could you retrieve spending for ${selector}?`, selector);
    assert.equal(body.identity_resolution?.state, 'ambiguous', selector);
    assert.equal(body.identity_resolution.examined_count, 2, 'both matching accounts reached the decision');
    assert.equal(body.ledger, undefined);
    assert.deepEqual(body.citations, []);
    assert.match(body.answer, /^Which account do you mean\?/);
    contract(body);
  }
});

test('duplicate exact account nicknames remain identities even when their words are generic', async t => {
  const f = accounts(t);
  f.raw("UPDATE fin_accounts SET label='Business Checking'");
  for (const selector of ['Business Checking', 'our Business Checking']) {
    const body = await f.read(`Could you retrieve spending for ${selector}?`, selector);
    assert.equal(body.identity_resolution?.state, 'ambiguous', selector);
    assert.equal(body.identity_resolution.examined_count, 2, 'both exact recorded names reached the decision');
    assert.equal(body.ledger, undefined);
    assert.deepEqual(body.citations, []);
    contract(body);
  }
});

test('generic words in a literal nickname do not establish an ownership or type denominator', async t => {
  const f = accounts(t);
  f.raw("UPDATE fin_accounts SET label='My Bank Checking'");
  const body = await f.read('Could you retrieve spending for My Bank?', 'My Bank');
  assert.equal(body.identity_resolution?.state, 'ambiguous');
  assert.equal(body.identity_resolution.examined_count, 2, 'both matching recorded nicknames reached the decision');
  assert.equal(body.ledger, undefined);
  assert.deepEqual(body.citations, []);
  contract(body);
});

test('refund qualification cannot replace an unresolved account question with a different answer', async t => {
  const f = accounts(t);
  const body = await f.read('Could you retrieve spending in Reserve Checking this month after refunds?');
  assert.equal(body.identity_resolution?.state,'ambiguous');
  assert.match(body.answer,/^Which account do you mean\?/);
  assert.doesNotMatch(JSON.stringify(body),/125\.00|987\.00/);
  contract(body);
});

test('the modern MCP money handoff asks which account before delegating an ambiguous ending', async t => {
  const f = accounts(t);
  const url = new URL('https://fixture.invalid/mcp');
  const question = 'How much money went out this month for account 1234?';
  const request = new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question}},
  })});
  const response = await handleMcp(f.env,request,url,{grant:{profile:'librarian'},think:async () => assert.fail('modern money handoff does not read legacy figures')});
  const rpc = await response.json();
  assert.equal(rpc.result.isError,undefined);
  const text = rpc.result.content.map(item => item.text || '').join('\n');
  assert.match(text,/Which account do you mean\?/);
  assert.equal(text.match(/\?/g)?.length,1);
  assert.doesNotMatch(text,/125\.00|987\.00|1,112\.00|Confidence:/);
  assert.ok(f.calls.some(sql => /FROM fin_accounts/.test(sql)),'money handoff reached the confirmed identity inventory');
  for (const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:']) assert.ok(text.includes(label));
});

test('modern identity checks do not turn a payee or quoted record topic into account scope', async t => {
  const f = accounts(t);
  for (const question of ['How much did I spend at Reserve Checking this month?',
    'What does the memo say about "Reserve Checking policy"? And how much money went out this month?']) {
    const url = new URL('https://fixture.invalid/mcp');
    const request = new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question}},
    })});
    const response = await handleMcp(f.env,request,url,{grant:{profile:'librarian'},think:async () => assert.fail('bank clause keeps the money tools')});
    const rpc = await response.json();
    assert.equal(rpc.result.isError,undefined);
    const text = rpc.result.content.map(item => item.text || '').join('\n');
    assert.match(text,/brain_money_overview/);
    assert.doesNotMatch(text,/Which account|125\.00|987\.00/);
  }
});

test('the MCP identity preflight cannot see a matching account outside its grant', async t => {
  const f = accounts(t);
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question:'How much money went out this month for account 1234?'}},
  })});
  const response = await handleMcp(f.env,request,url,{grant:{profile:'librarian',grantId:'names-grant',epoch:1,
    dataBoundary:{sources:['bank-feed:fixture-feed'],categories:[null],accounts:[{tenant_id:'primary',account_slug:'fixture-account'}]}},
    think:async () => assert.fail('money question keeps the money tools')});
  const rpc = await response.json();
  assert.equal(rpc.result.isError,undefined);
  const text = rpc.result.content.map(item => item.text || '').join('\n');
  assert.match(text,/brain_money_overview/);
  assert.doesNotMatch(text,/Which account|second-account|987\.00/);
  assert.ok(f.calls.some(sql => /mq_cb_fin_accounts/.test(sql)),'identity inventory used the real grant-scoped SQL wrapper');
});

test('a full account name and a different known ending cannot silently select another account', async t => {
  const f = accounts(t);
  f.raw("UPDATE fin_accounts SET label='Reserve North' WHERE account_slug='fixture-account'");
  f.raw("UPDATE fin_accounts SET label='Reserve South',mask='5678' WHERE account_slug='second-account'");
  const url = new URL('https://fixture.invalid/mcp');
  const request = new Request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question:'How much money went out from Reserve North account ending 5678 this month?'}},
  })});
  const response = await handleMcp(f.env,request,url,{grant:{profile:'librarian'},think:async () => assert.fail('no legacy figure read')});
  const rpc = await response.json();
  assert.equal(rpc.result.isError,undefined);
  const text = rpc.result.content.map(item => item.text || '').join('\n');
  assert.match(text,/Which account do you mean\?/);
  assert.doesNotMatch(text,/Subjects used for this reading: Reserve South|125\.00|987\.00/);
  for (const label of ['Coverage:','Missing or counted twice:','Estimates:','How to check:']) assert.ok(text.includes(label));
});


test('matching ending digits clarify while different ending digits resolve exactly', async t => {
  const f = accounts(t);
  const ambiguous = await f.read('How much money went out this month for account 1234?', '1234', true);
  assert.equal(ambiguous.identity_resolution?.state, 'ambiguous');
  assert.doesNotMatch(JSON.stringify(ambiguous), /125\.00|987\.00/);
  contract(ambiguous);
  const business = await f.read('Could you retrieve spending in business account ending 1234 this month?','business account ending 1234');
  assert.equal(business.identity_resolution?.state,'ambiguous','an ownership role cannot merge a shared ending');
  assert.doesNotMatch(JSON.stringify(business),/125\.00|987\.00/);
  contract(business);
  f.raw("UPDATE fin_accounts SET mask='1235' WHERE account_slug='second-account'");
  const exact = await f.read('How much money went out this month for account 1234?', '1234', true);
  assert.equal(exact.ledger.total_minor,12500);
  assert.doesNotMatch(exact.answer, /987\.00/);
  assert.equal(exact.citations.length,1);
});

test('an ambiguous transfer endpoint asks which account before reading either leg', async t => {
  const f = accounts(t);
  f.raw(`INSERT INTO fin_accounts (account_slug,entity_slug,account_kind,balance_role,mask,label,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('savings','owner','savings','asset','5678','Savings','manual','owner_stated','confirmed',?)`, NOW);
  const before = f.calls.length;
  const body = await f.read('Could you retrieve transfers between Reserve Checking and Savings last month?', null, false, 'transfers');
  assert.equal(body.identity_resolution?.state,'ambiguous');
  assert.equal(f.calls.slice(before).some(sql => /CROSS JOIN fin_transactions/.test(sql)),false,'identity decision precedes transaction reads');
  assert.match(body.answer,/Which account/);
  contract(body);
});

test('two confirmed entities sharing a display label ask one subject question', async t => {
  const f = accounts(t);
  f.owner('second-owner');
  f.raw("UPDATE fin_accounts SET entity_slug='second-owner',label='Other Checking' WHERE account_slug='second-account'");
  const body = await f.read('Could you retrieve spending in Synthetic owner this month?', 'Synthetic owner');
  assert.equal(body.identity_resolution?.state,'ambiguous');
  assert.match(body.answer,/Which one/);
  assert.doesNotMatch(JSON.stringify(body),/125\.00|987\.00/);
  contract(body);
  f.raw("UPDATE fin_entities SET display_label='Other owner' WHERE entity_slug='second-owner'");
  const resolved = await f.read('Could you retrieve spending in Synthetic owner this month?', 'Synthetic owner');
  assert.equal(resolved.ledger.total_minor,12500,'a unique entity label scopes its own accounts');
  assert.doesNotMatch(resolved.answer,/987\.00/);
});
