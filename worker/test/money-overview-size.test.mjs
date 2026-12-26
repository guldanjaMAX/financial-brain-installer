import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { handleMoneyOverview, overviewMoney } from '../src/lib/money-overview.js';
import { boundMoneyMcpReply, boundMoneyQueryReply, moneyReplyBytes } from '../src/lib/money-query-contract.js';
import { handleMoneyQuery } from '../src/lib/money-query.js';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
const AS_OF='2026-01-01T02:00:00Z', FROM='2023-01-01', THROUGH='2025-12-31';
const sha=text=>createHash('sha256').update(text).digest('hex');
const clone=value=>JSON.parse(JSON.stringify(value));
let networkCalls=0;
const harness=await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
function seed(t, rowCount = 40_000, accountCount = 12, missingHistory = 0, bank = 'Synthetic Credit Union') {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(AS_OF));
  t.mock.method(globalThis, 'fetch', async () => {
    networkCalls++;
    throw new Error('Offline guard reached');
  });
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  // Both are in-process synthetic provider implementations, never services.
  f.env.AI = { async run() { return { data: [[0.1, 0.2]] }; } };
  f.env.VECTORIZE = { async query() { return { matches: [] }; }, async describe() { return { vectorCount: 0 }; } };
  f.run("INSERT INTO install_state (id,client_slug,product_version,schema_version,gate_version,installed_at,ring) VALUES (1,'fixture','0.0.0-test',48,0,?,'test')", AS_OF);
  f.db.exec('BEGIN');
  for (let a = 0; a < accountCount; a++) {
    const slug = `account-${a + 1}`;
    f.account(slug, 'manual');
    f.run('UPDATE fin_accounts SET mask=? WHERE account_slug=?', String(1000 + a), slug);
    if (a < accountCount - missingHistory) f.coverage(slug, FROM, THROUGH);
    if (missingHistory) f.run('UPDATE fin_accounts SET institution=? WHERE account_slug=?', bank, slug);
  }
  const total = { in_minor: 0, out_minor: 0, count: 0 };
  const monthly = {}; const byAccount = {};
  const days = Math.round((Date.parse(THROUGH) - Date.parse(FROM)) / 86400000) + 1;
  for (let i = 0; i < rowCount; i++) {
    const day = new Date(Date.parse(FROM) + Math.floor(i * days / rowCount) * 86400000).toISOString().slice(0, 10);
    const cents = 100 + i;
    const direction = Math.floor(i / accountCount) % 3 === 0 ? 'inflow' : 'outflow';
    f.row(`transaction-${i + 1}`, `account-${i % accountCount + 1}`, day, cents, direction, { description: 'Synthetic posted movement' });
    const key = JSON.stringify([day.slice(0,7),`account-${i%accountCount+1}`]);
    byAccount[key] ??= {in_minor:0,out_minor:0,count:0};
    const field = direction === 'inflow' ? 'in_minor' : 'out_minor';
    byAccount[key][field] += cents; byAccount[key].count++;
    total[field] += cents; total.count++;
    monthly[day.slice(0, 7)] ??= { in_minor: 0, out_minor: 0, count: 0 };
    monthly[day.slice(0, 7)][field] += cents; monthly[day.slice(0, 7)].count++;
  }
  const document = f.db.prepare(`INSERT INTO documents
    (doc_uid,source,source_id,title,document_date,date_source,date_reliable,ingested_at,content_hash,text_source,text_reliable)
    VALUES (?,'records',?,? ,?,'document',1,?,?,'native',1)`);
  const chunk = f.db.prepare(`INSERT INTO chunks
    (chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
    VALUES (?,?,0,?,'records',?,?)`);
  for (let i = 0; i < 2000; i++) {
    const id = `records:record-${i + 1}`, title = `Synthetic review memo ${i + 1}`;
    const date = Date.parse(FROM) + Math.floor(i * days / 2000) * 86400000;
    const text = 'Review memo. ' + 'Synthetic evidence excerpt. '.repeat(200);
    document.run(id, `record-${i + 1}`, title, date, date, sha(text));
    chunk.run(`chunk-${i + 1}`, id, text, title, date);
  }
  f.db.exec('COMMIT');
  const counts = f.db.prepare(`SELECT
    (SELECT count(*) FROM fin_accounts) AS accounts,
    (SELECT count(*) FROM fin_transactions) AS transactions,
    (SELECT count(*) FROM documents) AS documents,
    (SELECT count(*) FROM chunks) AS chunks,
    (SELECT min(posted_on) FROM fin_transactions) AS first_day,
    (SELECT max(posted_on) FROM fin_transactions) AS last_day`).get();
  assert.deepEqual(clone(counts), { accounts: accountCount, transactions: rowCount, documents: 2000, chunks: 2000, first_day: FROM, last_day: THROUGH });
  return { f, total, monthly, byAccount, counts };
}


async function reply(f,name,args,remote=false) {
  if (remote) {
    const url=new URL('https://fixture.invalid/mcp');
    const response=await handleMcp(f.env,new Request(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),url,{grant:{profile:'librarian'}});
    const wire=await response.text(), envelope=JSON.parse(wire);
    assert.equal(envelope.result.isError,undefined,'remote answer retained');
    return {payload:JSON.parse(envelope.result.content[0].text),bytes:Buffer.byteLength(wire)};
  }
  let wire, reached=0;
  const call=async(path,request)=>{
    reached++;
    const handler=path.endsWith('money-overview')?handleMoneyOverview:handleMoneyQuery;
    const response=await handler(f.env,new Request('https://fixture.invalid'+path,{method:'POST',body:JSON.stringify(request.body)}));
    assert.equal(response.status,200);
    return response.json();
  };
  const {result}=harness({PROFILE:'owner-assistant',call,callMoneyQuery:body=>call('/api/admin/brain/money-query',{body}),
    localAsOf:()=>({date:THROUGH,time_zone:'America/Phoenix'}),process:{stdout:{write:line=>{wire=line;}}}},'({handle})');
  await result.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  assert.ok(reached>0,'backend decision reached');
  const envelope=JSON.parse(wire);
  assert.equal(envelope.result.isError,undefined,'answer retained');
  const payload=JSON.parse(envelope.result.content[0].text);
  return {payload,bytes:Buffer.byteLength(wire)};
}
test('D7 large book returns exact monthly and account gross totals below 50 KB',async t=>{
  const {f,monthly,byAccount}=seed(t);
  const {payload:p,bytes}=await reply(f,'brain_money_overview',{});
  assert.equal(p.accounts.length,12,'inventory decision reached');
  assert.ok(f.calls.length>0,'real SQL executed');
  assert.ok(!f.calls.some(sql=>sql.includes('AS mq_snapshot')), 'large-book aggregation must not build a discarded transaction snapshot');
  assert.ok(Array.isArray(p.months),'monthly figures must survive large books');
  assert.equal(p.months.length,12);
  for(const month of p.months) {
    const a=month.totals.find(r=>r.currency==='USD'), e=monthly[month.month];
    assert.deepEqual([a.money_in_minor,a.money_out_minor,a.row_count],[e.in_minor,e.out_minor,e.count]);
    assert.equal(month.accounts.length,12);
    for(const cells of month.accounts) {
      const account=Object.fromEntries(p.monthly_account_columns.map((key,i)=>[key,cells[i]]));
      const expected=byAccount[JSON.stringify([month.month,account.account_slug])];
      assert.deepEqual([account.money_in_minor,account.money_out_minor,account.row_count],
        [expected.in_minor,expected.out_minor,expected.count]);
    }
  }
  assert.ok(p.confidence.percent<90,'unclassified large-book amounts cannot be High');
  assert.ok(p.confidence.reasons.length && p.confidence.missing.length);
  assert.ok(bytes<50_000,`overview wire bytes ${bytes}`);
  assert.equal(networkCalls,0);
  t.diagnostic(JSON.stringify({overview_wire_bytes:bytes,months:p.months.length,account_months:p.months.reduce((n,m)=>n+m.accounts.length,0)}));
  assert.deepEqual({
    claimsCleanClassification: /clean posted|exclude classified/.test(p.coverage_text),
    explainsUnknownIncomeAndExpense: /Income\/expense are unknown/.test(p.coverage_text),
    claimsAllHistory: p.confidence.reasons.some(reason => reason.includes('all recorded history')),
  }, {
    claimsCleanClassification: false,
    explainsUnknownIncomeAndExpense: true,
    claimsAllHistory: false,
  });
});

test('a 12-account classified book keeps clean posted wording in summary coverage', async t => {
  const { f } = seed(t, 9_000);
  const { payload } = await reply(f, 'brain_money_overview', {});
  assert.equal(payload.coverage_detail, 'summary');
  assert.ok(Number.isInteger(payload.months[11].totals.find(row => row.currency === 'USD').income_minor));
  assert.match(payload.coverage_text, /clean posted/);
});

function seedAccountAggregate(t, accounts) {
  const f = overviewFixture(t);
  t.mock.method(Date, 'now', () => Date.parse(AS_OF));
  for (let i = 0; i < accounts; i++) {
    const slug = `checking-${i}`;
    f.account(slug, 'live');
    f.connection(slug);
    f.run('UPDATE fin_accounts SET mask=? WHERE account_slug=?', String(2500 + i), slug);
    if (i < accounts - 1) f.coverage(slug, THROUGH, THROUGH);
    f.row(`posted-${i}`, slug, THROUGH, 101 + i, 'inflow', { description: 'Payroll deposit' });
    if (i < accounts - 1) f.run("UPDATE fin_transactions SET payee=?, category='INCOME_WAGES', category_basis_state='confirmed' WHERE txn_uid=?",
      `Outside employer ${i}`, `posted-${i}`);
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-12-31T20:00:00Z');
  f.row('pending', 'checking-0', THROUGH, 1234, 'outflow', { pending: true, description: 'Card authorization' });
  const args = { sql: `SELECT currency,SUM(amount_minor) AS cents FROM txn WHERE posted_on='${THROUGH}' GROUP BY currency`,
    from: THROUGH, through: THROUGH };
  return { f, args };
}

test('one aggregate on a 20-account feed retains cents and material coverage in both MCP replies', async t => {
  const { f, args } = seedAccountAggregate(t, 20);
  for (const remote of [false, true]) {
    const { payload, bytes } = await reply(f, 'brain_money_query', args, remote);
    assert.ok(bytes < 50_000, `one aggregate took ${bytes} bytes`);
    assert.deepEqual(payload.rows, [{ currency: 'USD', cents: 2210 }]);
    assert.equal(payload.byte_limited, undefined);
    assert.equal(payload.confidence_text, undefined);
    assert.equal(payload.evidence.accounts.length, 20);
    assert.equal(payload.evidence.accounts.find(a => a.account_slug === 'checking-0').pending.outflow_minor, 1234);
    assert.equal(payload.evidence.accounts.find(a => a.account_slug === 'checking-1').pending, undefined);
    assert.deepEqual(payload.evidence.accounts.find(a => a.account_slug === 'checking-19').unverified_dates, [{ from: THROUGH, to: THROUGH }]);
    t.diagnostic(JSON.stringify({ remote, aggregate_wire_bytes: bytes }));
  }
});

test('a 41-account feed keeps the named gap and the observed cents in the aggregate and overview', async t => {
  const { f, args } = seedAccountAggregate(t, 41);
  f.run('UPDATE fin_accounts SET institution=? WHERE account_slug=?', 'Synthetic Credit Union', 'checking-40');
  for (const remote of [false, true]) {
    const response = await handleMoneyQuery(f.env, new Request('https://fixture.invalid/api/admin/brain/money-query',
      { method:'POST', body:JSON.stringify(args) })); // Both doors let the Worker use the owner's own posting calendar.
    assert.equal(response.status, 200, 'uncompacted query decision reached');
    const direct = await response.json();
    const projection = boundMoneyMcpReply(direct, () => 0);
    const aggregate = await reply(f, 'brain_money_query', args, remote);
    assert.ok(aggregate.bytes <= 50_000, `wide aggregate wire bytes ${aggregate.bytes}`);
    assert.deepEqual(aggregate.payload.rows, [{ currency:'USD', cents:4961 }]);
    assert.equal(aggregate.payload.byte_limited, undefined);
    assert.deepEqual(aggregate.payload.certificate, direct.certificate);
    assert.equal(aggregate.payload.confidence.percent, direct.confidence.percent);
    assert.deepEqual(aggregate.payload.evidence.accounts.map(account =>
      ({ ...aggregate.payload.evidence.account_defaults, ...account })), projection.evidence.accounts,
    'defaults restore all original account evidence, including every cent and date');
    for (const reason of projection.confidence.reasons) {
      const party = /^(.*?) (has no complete party type certificate: .*)$/.exec(reason);
      assert.ok(aggregate.payload.confidence.reasons.some(value => party
        ? value.includes(party[1]) && value.includes(party[2]) : value === reason),
      'each original amount, party and evidence limit remains in the reasons');
    }
    for (const gap of aggregate.payload.confidence.gaps || []) {
      if (gap.reason_index !== undefined) assert.ok(aggregate.payload.confidence.reasons[gap.reason_index]);
      if (gap.missing_index !== undefined) assert.ok(aggregate.payload.confidence.missing[gap.missing_index]);
    }
    assert.equal(aggregate.payload.bank_history_gaps.length, 1);
    const [gap] = aggregate.payload.bank_history_gaps;
    assert.match(gap.account, /Synthetic Credit Union.*2540/);
    assert.deepEqual(gap.dates, [THROUGH]);
    const overview = await reply(f, 'brain_money_overview', {}, remote);
    assert.ok(overview.bytes < 50_000, `wide overview wire bytes ${overview.bytes}`);
    assert.equal(overview.payload.accounts.length, 41);
    assert.equal(overview.payload.months.length, 12);
    assert.equal(overview.payload.months.at(-1).totals.find(row => row.currency === 'USD').money_in_minor, 4961);
    const account = overview.payload.accounts.find(a => a.account_slug === 'checking-40');
    assert.equal(account.bank, 'Synthetic Credit Union');
    assert.deepEqual(account.unverified_dates, [['2025-01-01', THROUGH]]);
    t.diagnostic(JSON.stringify({ remote, aggregate_wire_bytes: aggregate.bytes, overview_wire_bytes: overview.bytes }));
  }
});

test('41 stale accounts with longer bank names retain every named date and cent under 50 KB', async t => {
  const { f, args } = seedAccountAggregate(t, 41);
  const bank = 'Synthetic Regional Federal Credit Union';
  f.run('UPDATE fin_accounts SET institution=?', bank);
  f.run('UPDATE bank_feed_items SET last_synced_at=?', '2025-11-15T20:00:00Z');
  for (const remote of [false, true]) {
    const aggregate = await reply(f, 'brain_money_query', args, remote);
    assert.deepEqual(aggregate.payload.rows, [{ currency:'USD', cents:4961 }]);
    assert.equal(aggregate.payload.bank_history_gaps.length, 41, 'all stale-feed decisions reached');
    for (const gap of aggregate.payload.bank_history_gaps) {
      assert.ok(gap.account.includes(bank));
      assert.equal(gap.freshness.to, THROUGH);
      assert.equal(gap.freshness.data_through, '2025-11-15');
    }
    assert.ok(aggregate.bytes <= 50_000, `long bank aggregate wire bytes ${aggregate.bytes}`);
    const overview = await reply(f, 'brain_money_overview', {}, remote);
    assert.equal(overview.payload.accounts.length, 41);
    assert.equal(overview.payload.months.at(-1).totals[0].money_in_minor, 4961);
    for (const account of overview.payload.accounts) {
      assert.equal(account.bank, bank);
      assert.ok(account.unverified_dates.length);
      // A connected assistant gets the same moment on the owner's own clock.
      assert.equal(({ ...overview.payload.account_defaults, ...account }).last_sync, remote ? '2025-11-15T12:00:00-08:00' : '2025-11-15T20:00:00Z');
    }
    assert.ok(overview.bytes <= 50_000, `long bank overview wire bytes ${overview.bytes}`);
    t.diagnostic(JSON.stringify({ remote, long_bank_aggregate_bytes:aggregate.bytes, long_bank_overview_bytes:overview.bytes }));
  }
});

for (const [missingHistory, bank] of [[8, 'Synthetic Credit Union'], [41, 'Synthetic Credit Union'],
  [41, 'Synthetic Regional Federal Credit Union']])
test(`dense 41-account overview names all ${missingHistory} gaps below 50 KB without changing monthly cents${bank.length > 25 ? ' (long bank name)' : ''}`, async t => {
  const { f, monthly, byAccount } = seed(t, 40_000, 41, missingHistory, bank);
  for (const remote of [false, true]) {
    const { payload, bytes } = await reply(f, 'brain_money_overview', {}, remote);
    assert.equal(payload.accounts.length, 41, 'complete inventory decision reached');
    assert.ok(f.calls.length > 0, 'real SQL decision reached');
    assert.equal(payload.months.length, 12);
    assert.ok(bytes <= 50_000, `dense overview wire bytes ${bytes}`);
    const accounts = payload.accounts.map(account => ({ ...payload.account_defaults, ...account }));
    const missing = accounts.filter(account => account.unverified_dates?.length);
    assert.equal(missing.length, missingHistory);
    for (const account of missing) {
      assert.equal(account.bank, bank);
      assert.match(account.label, /^account-\d+$/);
      assert.deepEqual(account.unverified_dates, [['2025-01-01', THROUGH]]);
    }
    for (const month of payload.months) {
      const actual = month.totals.find(row => row.currency === 'USD'), expected = monthly[month.month];
      assert.deepEqual([actual.money_in_minor, actual.money_out_minor, actual.row_count],
        [expected.in_minor, expected.out_minor, expected.count]);
      assert.equal(month.accounts.length, 41);
      for (const cells of month.accounts) {
        const row = Object.fromEntries(payload.monthly_account_columns.map((field, index) => [field, cells[index]]));
        const account = accounts[row.account_index];
        assert.equal(account.tenant_id, 'primary');
        assert.equal(account.currency, 'USD');
        const expected = byAccount[JSON.stringify([month.month, account.account_slug])];
        assert.deepEqual([row.money_in_minor, row.money_out_minor, row.row_count],
          [expected.in_minor, expected.out_minor, expected.count]);
      }
    }
    assert.equal(networkCalls, 0);
    t.diagnostic(JSON.stringify({ remote, missingHistory, overview_wire_bytes:bytes, account_months:492 }));
  }
});
test('money query bounds Unicode and escaped JSON bytes with a complete green control',async t=>{
  const f=overviewFixture(t);
  t.mock.method(Date,'now',()=>Date.parse(AS_OF));
  f.account('deposit'); f.coverage('deposit',FROM,THROUGH);
  f.db.exec('BEGIN');
  for(let i=1;i<=1000;i++)f.row(`row-${i}`,'deposit',THROUGH,i);
  f.db.exec('COMMIT');
  for(const remote of [false,true]) for(const char of ['界',String.fromCharCode(1)]) {
    const {payload:p,bytes}=await reply(f,'brain_money_query',{
      sql:`SELECT id, replace(printf('%01900d',id),'0',char(${char.codePointAt(0)})) AS padding FROM fin_transactions WHERE id BETWEEN 1 AND 1000 ORDER BY id`,max_rows:1000},remote);
    assert.ok(p.row_count>0,'size decision reached nonempty real rows');
    assert.equal(p.truncated,true);
    assert.equal(p.truncated_reason,'size');
    assert.ok(bytes <= (remote ? 1_000_000 : 64_000), `query wire bytes ${bytes}`);
    t.diagnostic(JSON.stringify({query_wire_bytes:bytes,row_count:p.row_count}));
  }
  const {payload:green}=await reply(f,'brain_money_query',{sql:'SELECT id FROM fin_transactions WHERE id BETWEEN 1 AND 10 ORDER BY id'});
  assert.equal(green.row_count,10);assert.equal(green.truncated,false);
});

test('a complete smaller book survives byte compaction of its confidence evidence',async t=>{
  const f=overviewFixture(t);
  t.mock.method(Date,'now',()=>Date.parse(AS_OF));
  f.account('deposit');f.coverage('deposit',FROM,THROUGH);
  f.db.exec('BEGIN');
  for(let i=1;i<=1500;i++)f.row(`small-${i}`,'deposit',THROUGH,i,'inflow',{description:'Synthetic posted movement'});
  f.db.exec('COMMIT');
  const p=await overviewMoney(f.env,{now:()=>Date.parse(AS_OF)});
  assert.equal(p.accounts.length,1,'account and real read decisions reached');
  assert.ok(f.calls.some(sql=>sql.includes('mq_membership')),'full classification read reached');
  assert.ok(Array.isArray(p.months),'evidence compaction must preserve completed monthly totals');
  assert.equal(p.months[11].totals[0].money_in_minor,1500*1501/2);
  assert.ok(p.confidence.percent<90);
});


test('the byte budget also bounds oversized incomplete-input evidence without losing its figure or row count',()=>{
  const base={complete:false,rows:[{figure:321}],row_count:1,truncated:false,truncated_reason:null,
    bank_history_gaps:Array.from({length:41},(_,i)=>({account:`Synthetic Bank checking ${i}`,
      dates:[`2025-01-01 through ${THROUGH}`]})),
    confidence:{level:'Low',percent:0,reasons:['A partial input was read.'],missing:['Read omitted rows.'],
      gaps:[{code:'input_incomplete',missing_rows:20000,from:'2025-01-01',to:THROUGH,
        amounts:Array.from({length:20000},(_,i)=>({currency:`C${i}`,inflow_minor:321,outflow_minor:0}))}]}};
  assert.ok(moneyReplyBytes(base)>1_000_000,'oversized metadata decision is reached with a real figure');
  let measurements=0;
  const result=boundMoneyQueryReply(base,value=>{measurements++;return moneyReplyBytes(value);});
  assert.ok(measurements>1,'overflow decision reached');
  assert.equal(result.byte_limited,true,'the metadata overflow fallback was reached');
  assert.deepEqual(result.bank_history_gaps,base.bank_history_gaps,'all named banks and dates survive the final fallback');
  assert.ok(moneyReplyBytes(result)<=1_000_000,'full response has a byte bound even before rows are removed');
  assert.equal(result.rows[0].figure,321);
  assert.equal(result.confidence.gaps.find(g=>g.code==='input_incomplete').missing_rows,20000);
  assert.equal(result.confidence.percent,0);
  const green={...base,confidence:{level:'Low',percent:0,reasons:['Partial'],missing:['Read missing rows.']}};
  assert.deepEqual(boundMoneyQueryReply(green),green,'small complete-payload control is unchanged');
});
