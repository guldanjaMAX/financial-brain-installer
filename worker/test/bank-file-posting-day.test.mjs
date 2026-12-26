import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { handleOwnerBankImport, OWNER_BANK_IMPORT_PREVIEW_PATH, OWNER_BANK_IMPORT_COMMIT_PATH } from '../src/lib/owner-bank-import.js';

const now = '2026-12-23T12:00:00.000Z';
const folder = new URL('../../migrations/d1/', import.meta.url);
function brain() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(folder).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file, folder), 'utf8'));
  const statement = (sql, binds = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...binds).map(row => ({ ...row })) }),
    first: async () => { const row = db.prepare(sql).get(...binds); return row ? { ...row } : null; },
    run: async () => /^\s*SELECT/i.test(sql) ? { results: db.prepare(sql).all(...binds) } : { meta: { changes: Number(db.prepare(sql).run(...binds).changes) } },
  });
  const DB = { prepare: sql => statement(sql), async batch(list) {
    db.exec('BEGIN');
    try { const out = []; for (const item of list) out.push(await item.run()); db.exec('COMMIT'); return out; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
  const spent = () => db.prepare("SELECT count(*) AS rows, sum(amount_minor) AS minor FROM fin_transactions WHERE direction='outflow' AND superseded_by_id IS NULL AND removed_at IS NULL").get();
  return { env: { DB }, db, spent: () => ({ ...spent() }) };
}
const file = `Transaction Date,Post Date,Description,Debit,Credit
11/03/2026,11/05/2026,Lumber Yard,250.00,
11/10/2026,11/12/2026,Paint Shop,40.00,
11/17/2026,11/19/2026,Tool Rental,75.50,
11/24/2026,11/25/2026,Fuel,61.25,
11/25/2026,12/01/2026,Posted six days later,33.00,
`;
const longer = file + '11/27/2026,11/30/2026,Paper,9.00,\n';
/** What 0.4.80 stored for the same file: every row under its purchase day. */
const as0480 = file.replace('Transaction Date,Post Date', 'Date,Ignored').replace(/^(\d\S+?),\d\d\/\d\d\/\d{4}/gm, '$1,');
const read = text => readBankExport(text, { name: 'sample.csv', accountHint: { accountKey: 'acme-card', accountKind: 'card' } });
const store = (env, text, doc) => importBankExport(env, read(text), { now, entitySlug: 'acme', origin: { provenance: 'extracted', sourceDocUid: doc } });

test('a longer download of a file that 0.4.80 stored adds only the new payment', async () => {
  const { env, spent } = brain();
  await store(env, as0480, 'november');
  assert.deepEqual(spent(), { rows: 5, minor: 45975 });
  await store(env, longer, 'november-again');
  assert.deepEqual(spent(), { rows: 6, minor: 46875 });
});

test('the owner page adds only the new payment too', async () => {
  const { env, db, spent } = brain();
  await store(env, as0480, 'november');
  db.exec("UPDATE fin_entities SET relationship='owned'");
  const options = { now, validateEntity: async () => ({ ok: true, entity: { status: 'active', label: 'Acme' } }) };
  const body = { entity_slug: 'acme', file_name: 'november.csv', media_type: 'text/csv', content_base64: Buffer.from(longer).toString('base64'),
    mapping: { account_slug: 'acme-card', account_label: 'Card', account_kind: 'card', institution: 'Bank', currency: 'USD' } };
  const preview = await (await handleOwnerBankImport(env, body, OWNER_BANK_IMPORT_PREVIEW_PATH, options)).json();
  const done = await handleOwnerBankImport(env, { ...body, preview_id: preview.preview_id, request_id: 'request-0000000001', confirmed: true }, OWNER_BANK_IMPORT_COMMIT_PATH, options);
  assert.equal(done.status, 201);
  assert.deepEqual(spent(), { rows: 6, minor: 46875 });
});

test('two equal purchases in one file both stay', async () => {
  const { env, spent } = brain();
  const twice = 'Transaction Date,Post Date,Description,Debit,Credit\n11/16/2026,11/18/2026,Coffee,5.00,\n11/16/2026,11/18/2026,Coffee,5.00,\n';
  await store(env, twice, 'a');
  await store(env, twice + '11/17/2026,11/19/2026,Coffee,5.00,\n', 'b');
  assert.deepEqual(spent(), { rows: 3, minor: 1500 });
});

const bothDates = 'Transaction Date,Posting Date,Description,Debit,Credit\n';
const first = '2026-11-15,2026-11-25,Coffee,5.00,\n';
const second = '2026-11-25,2026-12-02,Coffee,5.00,\n';
const single = 'Date,Description,Debit,Credit\n2026-11-15,Coffee,5.00,\n';
const ownerLoad = async (env, text, id) => {
  const options = { now, validateEntity: async () => ({ ok:true, entity:{status:'active', label:'Acme'} }) };
  const body = {entity_slug:'acme',file_name:'coffee.csv',media_type:'text/csv',content_base64:Buffer.from(text).toString('base64'),
    mapping:{account_slug:'acme-card',account_label:'Card',account_kind:'card',institution:'Bank',currency:'USD'}};
  const preview = await (await handleOwnerBankImport(env,body,OWNER_BANK_IMPORT_PREVIEW_PATH,options)).json();
  assert.ok(preview.preview_id);
  const response = await handleOwnerBankImport(env,{...body,preview_id:preview.preview_id,request_id:'purchase-request-'+id,confirmed:true},OWNER_BANK_IMPORT_COMMIT_PATH,options);
  assert.ok([200,201].includes(response.status));
  const receipt = await response.json();
  assert.equal(receipt.imported,true);
  return receipt;
};
for (const route of ['owner','operator']) {
  const add = (env, text, id) => route === 'owner' ? ownerLoad(env,text,id) : store(env,text,id);
  test(route + ' keeps two identical charges when only one was stored before the upgrade',async t => {
    const { db, env, spent } = brain();
    t.after(() => db.close());
    await store(env,single,'old');
    db.exec("UPDATE fin_entities SET relationship='owned'");
    assert.deepEqual(spent(),{rows:1,minor:500});
    for (const id of ['first','again']) {
      await add(env,bothDates+first+first,id);
      assert.deepEqual(spent(),{rows:2,minor:1000});
    }
  });
  test(route + ' a new purchase on the earlier posting day is still a second purchase',async t => {
    const { db, env, spent } = brain();
    t.after(() => db.close());
    await store(env,bothDates+first,'one');
    db.exec("UPDATE fin_entities SET relationship='owned'");
    assert.deepEqual(spent(),{rows:1,minor:500});
    for (const id of ['new','repeat']) {
      await add(env,bothDates+second,id);
      assert.deepEqual(spent(),{rows:2,minor:1000});
    }
  });
  test(route + ' never treats a different shop on the purchase day as the same transaction',async t => {
    const { db, env, spent } = brain();
    t.after(() => db.close());
    await store(env,single,'one');
    db.exec("UPDATE fin_entities SET relationship='owned'");
    assert.deepEqual(spent(),{rows:1,minor:500});
    for (const id of ['other','repeat']) {
      await add(env,bothDates+first.replace('Coffee','Parking'),id);
      assert.deepEqual(spent(),{rows:2,minor:1000});
    }
  });
}

for (const route of ['owner','operator']) test(route + ' different purchase days can post together at the same shop', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env,bothDates+first,'one');
  db.exec("UPDATE fin_entities SET relationship='owned'");
  assert.deepEqual(spent(),{rows:1,minor:500});
  const other = first.replace('11-15','11-18');
  for (const [id,rows] of [['new',other],['repeat',other],['both',other+first]]) {
    await (route === 'owner' ? ownerLoad : store)(env,bothDates+rows,id);
    assert.deepEqual(spent(),{rows:2,minor:1000});
    const detail=db.prepare('SELECT source_locator AS line FROM fin_transactions ORDER BY line').all().map(r=>r.line).join(' ');
    assert.match(detail,/transaction date 2026-11-15/);
    assert.match(detail,/transaction date 2026-11-18/);
  }
});

test('repeating a parsed CSV without a format tag keeps the same posting identities',async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  const parsed = read(bothDates + first + second);
  delete parsed.format;
  for (const doc of ['one','two']) {
    const result = await importBankExport(env,parsed,{now,entitySlug:'acme',origin:{provenance:'extracted',sourceDocUid:doc}});
    assert.equal(result.imported,true);
    assert.deepEqual(spent(),{rows:2,minor:1000});
  }
});

test('a long source label cannot truncate the purchase day on a replay',async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  const parsed = read(bothDates + first);
  parsed.sourceLabel = 'a'.repeat(275)+'.csv';
  for (const doc of ['one','two']) {
    const result = await importBankExport(env,parsed,{now,entitySlug:'acme',origin:{provenance:'extracted',sourceDocUid:doc}});
    assert.equal(result.imported,true);
    assert.deepEqual(spent(),{rows:1,minor:500});
  }
  assert.match(db.prepare('SELECT source_locator FROM fin_transactions').get().source_locator,/transaction date 2026-11-15$/);
});

const list = (...rows) => 'Date,Description,Debit,Credit\n' + rows.map(([day, text]) => '2026-11-' + day + ',' + text + ',250.00,\n').join('');
for (const route of ['operator', 'owner']) test(route + ' keeps a different check and reports uncertain matches on a cut download', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHECK 101'], [16, 'Example Store 0042'], [17, 'Example Power']), 'one');
  db.exec("UPDATE fin_entities SET relationship='owned'");
  const load = async (text, id) => route === 'owner' ? (await ownerLoad(env, text, id)).import : store(env, text, id);
  const cut = list([15, 'Check Paid #0000000102']);
  assert.equal((await load(cut, 'two')).transactions, 1);
  assert.deepEqual(spent(), { rows: 4, minor: 100000 });
  await load(cut, 'three');
  const same = await load(list([15, 'Check Paid #0000000101'], [15, 'CHK 102']), 'four');
  assert.equal(same.already_in_ledger, 2);
  const unclear = await load(list([16, 'DEBIT CARD PURCHASE 11/16 EXAMPLE STORE'], [17, 'ACH DEBIT ELECTRIC BILL']), 'five');
  assert.equal(unclear.already_in_ledger, 2);
  assert.match(unclear.overlap_note, /^2 .*may repeat.*counted once/);
  assert.deepEqual(spent(), { rows: 4, minor: 100000 });
});

test('a shifted check matches its number before a same-day guess, even in reverse order', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([12, 'CHECK 101'], [15, 'CHECK 102'], [16, 'CHECK 103']), 'first');
  const second = await store(env, list([16, 'Check No. 104'], [15, 'Check Paid #00000101'], [12, 'CHECK #103']), 'second');
  assert.equal(second.already_in_ledger, 2);
  assert.deepEqual(db.prepare('SELECT description FROM fin_transactions ORDER BY id').all().map(r => r.description),
    ['CHECK 101', 'CHECK 102', 'CHECK 103', 'Check No. 104']);
  assert.deepEqual(spent(), { rows: 4, minor: 100000 });
});

test('a check with two dates keeps its number across a change of wording', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  const paper = words => bothDates + '2026-11-15,2026-11-18,' + words + ',250.00,\n';
  await store(env, paper('CHECK 101'), 'one');
  await store(env, paper('Check Paid #0000000101'), 'two');
  await store(env, paper('Check #102'), 'three');
  assert.deepEqual(spent(), { rows: 2, minor: 50000 });
});

test('one missing number alone cannot prove a second payment', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHECK 101']), 'one');
  const again = await store(env, list([15, 'Check Paid']), 'two');
  assert.equal(again.already_in_ledger, 1);
  assert.match(again.overlap_note, /^1 line may repeat/);
  assert.deepEqual(spent(), { rows: 1, minor: 25000 });
});

test('a check that loses its number next to a numbered match is counted once', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHECK 101'], [15, 'CHECK 102']), 'one');
  const next = await store(env, list([15, 'Check Paid'], [15, 'Check Paid #0000000101']), 'two');
  assert.equal(next.already_in_ledger, 2);
  assert.deepEqual(spent(), { rows: 2, minor: 50000 });
});

test('a numbered check is paired before an unnumbered one in either file', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHECK 101'], [15, 'Check Paid']), 'one');
  const next = await store(env, list([15, 'CHECK 102'], [15, 'Check Paid #0000000101']), 'two');
  assert.equal(next.already_in_ledger, 2);
  assert.deepEqual(spent(), { rows: 2, minor: 50000 });
});

test('the same card purchase under new words with both dates still counts once', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, bothDates + first, 'one');
  const next = await store(env, bothDates + first.replace('Coffee', 'DEBIT CARD COFFEE'), 'two');
  assert.equal(next.already_in_ledger, 1);
  assert.deepEqual(spent(), { rows: 1, minor: 500 });
});

test('a possible overlap describes the count of lines, without claiming the underlying payments are identical', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'Example Store']), 'one');
  const next = await store(env, list([15, 'Market']), 'two');
  assert.equal(next.already_in_ledger, 1);
  assert.deepEqual(spent(), { rows: 1, minor: 25000 });
  assert.match(next.overlap_note, /Each pair of lines was counted once/);
});

test('compact check labels retain their numbers and still match padded replays', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHK00341']), 'first');
  const next = await store(env, list([15, 'CHK00342']), 'different');
  assert.equal(next.transactions, 1);
  assert.deepEqual(spent(), { rows: 2, minor: 50000 });
  const again = await store(env, list([15, 'Check #341'], [15, 'Paid cheque no. 342']), 'repeat');
  assert.equal(again.already_in_ledger, 2);
  assert.deepEqual(spent(), { rows: 2, minor: 50000 });
});

for (const words of ['CHECK CARD PURCHASE ACME', 'CHK CARD 1103 ACME', 'CHECK CRD PUR ACME', 'Check-Card Acme'])
  test(`a card purchase named "${words}" is counted once beside a real check of the same amount`, async t => {
    const { db, env, spent } = brain();
    t.after(() => db.close());
    await store(env, list([15, words], [15, 'CHECK 101']), 'one');
    const next = await store(env, list([15, 'ACME STORE 12'], [15, 'CHECK 101']), 'two');
    assert.equal(next.already_in_ledger, 1);
    assert.deepEqual(spent(), { rows: 2, minor: 50000 });
    await store(env, list([15, 'CHECK 102']), 'three');
    assert.deepEqual(spent(), { rows: 3, minor: 75000 });
  });

test('a trace number before the check number does not make a second payment', async t => {
  const { db, env, spent } = brain();
  t.after(() => db.close());
  await store(env, list([15, 'CHECK 1001']), 'one');
  assert.equal((await store(env, list([15, 'CHECK 0099887766 1001']), 'two')).already_in_ledger, 1);
  assert.deepEqual(spent(), { rows: 1, minor: 25000 });
});
