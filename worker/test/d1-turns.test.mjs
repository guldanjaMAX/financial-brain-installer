import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { retryD1, resilientDB, resilientEnv, admitD1 } from '../src/lib/d1-turns.js';
import { publicHealthFlags } from '../src/lib/public-health-flags.js';

test('D1 fetch keeps hidden getters on their original receiver even with auditing', async () => {
  for (const AUDIT_ENABLED of ['0', '1']) {
    const env = { STORAGE: 'd1', AUDIT_ENABLED, get UNUSED() { assert.fail('eager binding read'); } };
    Object.defineProperty(env, 'BRAIN_NAME', { get() {
      assert.equal(this, env);
      return 'fixture';
    } });
    const response = await worker.fetch(new Request('https://brain.invalid/health'), env, {});
    assert.equal((await response.json()).brain, 'fixture');
    assert.equal(Object.hasOwn(env, 'AUDIT_REQUEST_ID'), false);
  }
});

test('DB lookup stays lazy and follows binding changes without mutating env', () => {
  let db = { prepare() {} }, reads = 0;
  const env = Object.freeze({ get DB() { reads++; assert.equal(this, env); return db; } });
  const view = resilientEnv(env);
  assert.equal(reads, 0);
  assert.equal(view.DB, resilientDB(db));
  db = { prepare() {} };
  assert.equal(view.DB, resilientDB(db));
  assert.equal(reads, 2);
});

test('D1 retries are bounded, jittered and preserve the last fault', async () => {
  for (const error of [{code:7429},{cause:{code:'D1_BUSY'}}, Error('overloaded'),
    Error('D1_ERROR: Too many resources consumed within a 10 second window')]) {
    let calls = 0;
    const delays = [];
    await assert.rejects(retryD1(() => { calls++; throw error; },
      { random:()=>0.5, now:()=>0, sleep:ms=>delays.push(ms) }), e => e === error);
    assert.deepEqual(delays,[300,750]);
    assert.equal(calls,3);
  }
  let calls = 0;
  await assert.rejects(retryD1(() => { calls++; throw Error('bank busy'); }));
  assert.equal(calls,1);
  let n = 0;
  assert.equal(await retryD1(() => { if (!n++) throw {code:'7429'}; return 9; },{sleep:()=>{}}),9);
});

test('never replay a write, mixed batch or returning CTE', async () => {
  let calls = 0;
  const fail = async () => { calls++; throw Error('D1 DB is overloaded'); };
  const raw = { bind(){return this;}, all:fail, run:fail };
  const db = resilientDB({ prepare:()=>raw, batch: statements => {
    assert.deepEqual(statements,[raw,raw]); return fail();
  } });
  const write = db.prepare('WITH a AS (SELECT 1) UPDATE t SET i=2 RETURNING i');
  await assert.rejects(write.all());
  await assert.rejects(db.batch([db.prepare('SELECT ?').bind(1),write]));
  assert.equal(calls,2);
});

test('background starts and update observations exclude each other in either order', async () => {
  const db = new DatabaseSync(':memory:');
  let now = 120;
  db.function('unixepoch',()=>now);
  db.exec(readFileSync(new URL('d1-turns.sql', import.meta.url),'utf8'));
  const env = {STORAGE:'d1',D1_TURNS:'on',DB:{prepare(sql){
    const statement = db.prepare(sql);
    return {run:()=>statement.run(),first:()=>statement.get(), bind:(...args)=>({first:()=>statement.get(...args)})};
  }}};
  try {
    assert(await admitD1(env,'interactive'));
    assert(!await admitD1(env,'background'));
    now += 31;
    assert(await admitD1(env,'background'));
    assert(!await admitD1(env,'finish'));
    now = 180;
    assert(!await admitD1(env,'background'));
    assert(await admitD1(env,'finish'));
    assert(!await admitD1(env,'background'));
    now = 240;
    assert(await admitD1(env,'background'));
  } finally { db.close(); }
});

test('health flags share one round trip and reuse the settled cache', async () => {
  let batches = 0;
  const db = {prepare(){return {bind(){return this;}};},async batch(statements){
    batches++;
    assert.equal(statements.length,2);
    return [{results:[]},{results:[]}];
  }};
  const env = Object.freeze({ DB:db });
  assert.equal((await publicHealthFlags(resilientEnv(env),true,1)).bank,'none');
  await publicHealthFlags(resilientEnv(env),true,2);
  assert.equal(batches,1);
});
