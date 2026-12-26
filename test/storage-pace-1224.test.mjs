import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { readOwnerStatusReport } from '../worker/src/lib/owner-status-report.js';

const cli = new URL('../brain.mjs', import.meta.url).href;
const hook = registerHooks({ load(url, context, next) {
  const result = next(url, context);
  return url === cli ? { ...result, source: result.source + '\nexport { finishDoctor };' } : result;
} });
const { readOwnerCheckupEvidence, finishDoctor } = await import(cli);
hook.deregister();
const day = 86_400_000, start = Date.UTC(2026, 8, 1), end = start + 28 * day;
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const f = await createProductFixture();
  t.after(() => f.close());
  for (const [name, kind, n] of [['private-a','gmail',15],['private-b','drive',8000]]) {
    f.raw('INSERT INTO sources(name,kind,created_at) VALUES(?,?,?)', name, kind, new Date(start).toISOString());
    f.raw('INSERT INTO corpus_stats(source,documents) VALUES(?,?)', name, n);
  }
  f.bytes = 5e9;
  const prepare = f.DB.prepare;
  f.DB.prepare = sql => {
    const wrap = stmt => ({ ...stmt, bind: (...args) => wrap(stmt.bind(...args)), all: async () => {
      const result = await stmt.all();
      return { ...result, meta: { ...result.meta, size_after: f.bytes } };
    } });
    return wrap(prepare(sql));
  };
  f.cron = async at => {
    t.mock.timers.setTime(at);
    const jobs = [];
    await f.worker.scheduled({ scheduledTime: at }, f.env, {waitUntil: p => jobs.push(p)});
    await Promise.all(jobs);
  };
  f.get = (path, headers) => f.worker.fetch(new Request('https://brain.invalid'+path, {headers}), f.env, {waitUntil(){}});
  f.page = async () => {
    const response = await f.post('/api/app/system', {}, await f.ownerHeaders());
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(body.sources.length >= 2);
    return body.source_status_summary;
  };
  await f.cron(start);
  f.raw("UPDATE corpus_stats SET documents=32 WHERE source='private-a'");
  f.raw("UPDATE corpus_stats SET documents=8001 WHERE source='private-b'");
  f.bytes = 6e9;
  t.mock.timers.setTime(end);
  return f;
}
const line = 'Storage: about 4 months left at this pace. Gmail gained the most records.';
test('the owner page and the general five-part answer use four full weeks, with no warning at four months', async t => {
  const f = await fixture(t);
  assert.ok((await f.page()).endsWith(line));
  const answer = await readOwnerStatusReport(f.env);
  assert.ok(answer.text.includes('Estimates: '+line));
  assert.doesNotMatch(answer.text, /Space is running low/);
  assert.doesNotMatch((await readOwnerStatusReport(f.env, {money:false})).text, /at this pace/);
});

test('real checkup reader and printer share the page line without adding it to help or health', async t => {
  const f = await fixture(t);
  const evidence = await readOwnerCheckupEvidence('', 'https://brain.invalid', {
    resolveKey: () => f.env.ADMIN_KEY, request: (url, {headers}) => f.get(new URL(url).pathname + new URL(url).search, headers),
  });
  const lines = [];
  await finishDoctor([], { ownerChecklist: true, doctorManifest: {}, manifestPath: 'synthetic.manifest.json',
    options: { readOwnerCheckupEvidence: async () => evidence, reportChecklist: row => lines.push(row) } });
  assert.equal(lines.filter(row => row === line).length, 1);
  assert.doesNotMatch(JSON.stringify(evidence.diagnostics), /storage_pace|gained the most/);
  for (const path of ['/health','/api/admin/brain/freshness?status_only=1&sealed_help=1']) {
    const res = await f.get(path, {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(res.status,200);
    assert.doesNotMatch(await res.text(), /storage_pace|gained the most/);
  }
});

test('only net growth over a full, recent four weeks counts, and the sample is once per day', async t => {
  const f = await fixture(t);
  const {readStoragePace, sampleStorage} = await import('../worker/src/lib/storage-pace.js');
  const history = () => f.rows("SELECT detail FROM source_events WHERE source_name='@storage'");
  await sampleStorage(f.env,start);
  assert.equal(history().length,1);
  assert.equal(JSON.parse(history()[0].detail).bytes,5e9);
  assert.doesNotMatch(history()[0].detail,/private-/);
  for (const now of [end-1,end+day]) {
    f.seen.sql.length = 0;
    assert.equal(await readStoragePace(f.env,now),undefined);
    assert.equal(f.seen.sql.length,1);
    assert.match(f.seen.sql[0],/storage_sample_v1/);
  }
  for (const bytes of [5e9,4e9,0,null,1e10]) {
    f.bytes = bytes;
    f.seen.sql.length = 0;
    assert.equal(await readStoragePace(f.env,end),undefined);
    assert.equal(f.seen.sql.length,2);
    assert.match(f.seen.sql[1],/FROM corpus_stats/);
  }
  f.bytes = 6e9;
  await sampleStorage(f.env,start+31*day);
  assert.equal(history().length,1);
  assert.equal(JSON.parse(history()[0].detail).bytes,6e9);
});

test('warn only below three months, handle ties, and never echo source input', async t => {
  const f = await fixture(t);
  const {readStoragePace, storagePaceLine} = await import('../worker/src/lib/storage-pace.js');
  f.bytes = 6.15e9; // 3.08 months
  assert.equal(storagePaceLine(await readStoragePace(f.env)),line.replace('4 months','3 months'));
  f.bytes = 6.5e9; // 2.15 months
  f.raw("UPDATE corpus_stats SET documents=8017 WHERE source='private-b'");
  assert.match(await f.page(),/about 2 months left at this pace\. Two or more sources tied for the most new records\. Space is running low\.$/);
  f.bytes = 8e9;
  f.raw("UPDATE corpus_stats SET documents=8020 WHERE source='private-b'");
  assert.match(await f.page(),/less than 1 month left at this pace\. Google Drive gained the most records\. Space is running low\.$/);
  assert.equal(storagePaceLine({months:1,source:'untrusted'}),'Storage: about 1 month left at this pace. Space is running low.');
  assert.equal(storagePaceLine({months:'5',source:'drive'}),undefined);
});

test('a failed or damaged sample never takes down the page or changes the answer contract', async t => {
  const f = await fixture(t);
  const readAttempts = () => f.seen.sql.filter(sql => /storage_sample_v1/.test(sql)).length;
  f.seen.sql.length = 0;
  f.control.failOn = /storage_sample_v1/;
  assert.doesNotMatch(await f.page(),/at this pace/);
  assert.ok(readAttempts() > 0);
  f.control.failOn = null;
  f.raw("UPDATE source_events SET detail='{' WHERE source_name='@storage'");
  f.seen.sql.length = 0;
  const answer = await readOwnerStatusReport(f.env);
  assert.match(answer.text,/Estimates: None\./);
  assert.match(answer.text,/How to check:/);
  assert.equal(readAttempts(),1);
});

test('round the estimate without turning almost two months into one or hiding a warning', async t => {
  const f = await fixture(t);
  f.bytes = 6.6e9; // 1.96 months
  assert.match(await f.page(), /about 2 months left at this pace\. Gmail gained the most records\. Space is running low\.$/);
  f.bytes = 6.2e9; // 2.91 months
  assert.match(await f.page(), /less than 3 months left at this pace\. Gmail gained the most records\. Space is running low\.$/);
});

test('one status answer reads unread mail once and retains the four-week storage estimate', async t => {
  const f = await fixture(t);
  for (const [part, type] of [['1', 'application/pdf'], ['2', 'text/calendar']]) {
    const id = 'letter#mime0.' + part;
    f.raw(`INSERT INTO documents(doc_uid, source, source_id, title, document_date, date_reliable, ingested_at, content_hash, meta)
      VALUES (?, 'private-a', ?, 'Fixture', ?, 1, ?, ?, ?)`, id, id, end - day, end - day, 'hash-' + part,
    JSON.stringify({ extracted_as: 'gmail_attachment', attachment: { filename: 'part', mime_type: type, status: 'unsupported' } }));
  }
  const prepare = f.DB.prepare;
  let reads = 0;
  f.DB.prepare = sql => {
    if (sql.includes('$.attachment.filename')) reads++;
    return prepare(sql);
  };
  const answer = await readOwnerStatusReport(f.env);
  assert.equal(reads, 1, 'one saved-record query supplies the list and count');
  assert.match(answer.text, /1 email attachment could not be read/);
  assert.ok(answer.text.includes('Estimates: ' + line));
});
