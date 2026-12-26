import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { prepare } from '../src/lib/commit-boundary.js';

// Dynamic import keeps the initial missing-runner probe visible as a test failure.
const runner = () => import('../src/lib/refresh-runner.js');
const START = Date.parse('2026-12-01T00:00:00Z');
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  for (const name of ['0003_sources.sql','0004_corpus.sql','0006_freshness.sql','0073_commit_boundary.sql', '0085_refresh_runner.sql', '0091_source_progress.sql']) {
    db.exec(readFileSync(new URL('../../migrations/d1/' + name, import.meta.url), 'utf8'));
  }
  db.exec('CREATE TABLE fixture_records(id TEXT PRIMARY KEY, revision INTEGER, payload TEXT); CREATE TABLE fixture_debt(id TEXT PRIMARY KEY)');
  const f = { db, now: START, guards: 0, batches: 0, reads: 0, beforeBatch: null };
  db.function('unixepoch', { varargs: true }, () => f.now / 1000);
  function execute({ sql, args }) {
    if (/AS refresh_guard/.test(sql)) f.guards++;
    const s = db.prepare(sql);
    if (s.columns().length) return { results: s.all(...args), success: true };
    return { results: [], success: true, meta: { changes: Number(s.run(...args).changes) } };
  }
  function prepared(sql, args = []) {
    return { sql, args, bind: (...a) => prepared(sql, a),
      first: async () => { f.reads++; f.beforeRead?.(sql); return execute({sql,args}).results[0] ?? null; },
      all: async () => { f.reads++; return execute({sql,args}); } };
  }
  f.env = { CLOUD_GOOGLE_ENABLED: '1', STORAGE: 'd1', DB: { prepare: prepared, async batch(ss) {
    f.batches++; f.beforeBatch?.(ss); db.exec('BEGIN');
    try { const r = ss.map(execute); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  } } };
  f.rows = () => db.prepare('SELECT * FROM fixture_records ORDER BY id').all().map(x => ({...x}));
  f.state = () => db.prepare('SELECT * FROM refresh_sources WHERE source=?').get('fixture');
  return f;
}
const binding = JSON.stringify({ install: 'synthetic', account: 'synthetic', scope: 1, auth: 1 });
async function enrolled(f, mode = 'cloud') {
  const r = await runner();
  await r.enrollRefreshSource(f.env, { source: 'fixture', kind: 'fake', binding,
    cursorFormat: 'fixture-v1', cursor: '0', bridgeVersion: 'fixture-v1', mode });
  return r;
}
function adapter(f, { crash, beforeReturn, revision = 1, replay = false } = {}) {
  const seen = { calls: 0, admissions: 0 };
  return { seen, binding, cursorFormat: 'fixture-v1', bridgeVersion: 'fixture-v1',
    async next({ cursor, budget }) {
      seen.calls++; if (Number(cursor) % 2 === 0) budget.page();
      if (crash?.(cursor)) throw new Error('synthetic interruption');
      await beforeReturn?.(cursor);
      const n = Number(cursor) + 1;
      if (n > 3) return { nextCursor: cursor, complete: true };
      const id = replay ? 'item-1' : 'item-' + n;
      seen.admissions++;
      return { nextCursor: String(n), complete: n === 3, item: {
        id, revision: String(revision), order: revision, payloadHash: 'synthetic-payload-' + revision,
        textBytes: 20, chunks: 1,
        statements: [prepare('INSERT INTO fixture_records VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload').bind(id,revision,'synthetic')],
        debt: [prepare('INSERT OR IGNORE INTO fixture_debt VALUES(?)').bind(id)],
      } };
    } };
}

test('OFF performs zero refresh D1 work', async () => {
  const r = await runner(); let reads = 0, flags = 0;
  const result = await r.runCloudRefresh({get CLOUD_GOOGLE_ENABLED(){flags++;return undefined;},DB: {prepare() { reads++; throw Error('unexpected'); }} });
  assert.equal(result.code, 'off'); assert.equal(reads, 0); assert.ok(flags>0);
});
test('bounded cloud run persists a typed cursor and resumes without duplicate record/debt', async t => {
  const f = fixture(t), r = await enrolled(f), a = adapter(f);
  const first = await r.runCloudRefresh(f.env, { adapters: {fake:a}, limits: {items: 1}, now: () => 0 });
  assert.equal(first.committed, 1, JSON.stringify(first)); assert.equal(a.seen.calls, 1); assert.equal(f.state().cursor,'1');
  f.now += 900000;
  await r.runCloudRefresh(f.env, {adapters:{fake:a}, now:()=>0});
  f.now += 900000;
  await r.runCloudRefresh(f.env, {adapters:{fake:a}, now:()=>0});
  assert.equal(f.rows().length,3); assert.equal(f.db.prepare('SELECT count(*) n FROM fixture_debt').get().n,3);
  assert.equal(f.state().cursor,'3'); assert.ok(f.guards > 0);
});
test('cloud, laptop and a second cloud invocation cannot overlap', async t => {
  const f = fixture(t), r = await enrolled(f);
  let release, entered; const entry = new Promise(ok => entered=ok), pause = new Promise(ok=>release=ok);
  const a = adapter(f,{beforeReturn:async()=>{entered();await pause;}});
  const active = r.runCloudRefresh(f.env,{adapters:{fake:a},limits:{items:1},now:()=>0});
  await entry;
  const guards = f.guards;
  const other = await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0});
  const laptop = await r.runRefreshSource(f.env,'fixture','laptop',a,{now:()=>0});
  assert.equal(other.code,'busy'); assert.equal(laptop.code,'not_owner'); assert.ok(f.guards > guards);
  assert.equal(a.seen.calls,1); release(); await active; assert.equal(f.rows().length,1);
});
test('crash after first covered unit retains cursor, bounded retry survives restart', async t => {
  const f = fixture(t), r = await enrolled(f), a = adapter(f,{crash: c=>c==='1'});
  const failed = await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0});
  assert.equal(failed.failed,1); assert.equal(a.seen.calls,2); assert.equal(f.state().cursor,'1');
  const calls=a.seen.calls;
  await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0}); assert.equal(a.seen.calls,calls);
  f.now+=2000; await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0});
  f.now+=5000; await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0});
  f.now+=900000; await r.runCloudRefresh(f.env,{adapters:{fake:a},now:()=>0});
  assert.equal(f.state().attempts,3); assert.equal(a.seen.calls,4); assert.equal(f.rows().length,1);
});
test('return fences an in-flight cloud result and laptop resumes same cursor once', async t => {
  const f = fixture(t), r = await enrolled(f);
  await r.runCloudRefresh(f.env,{adapters:{fake:adapter(f)},limits:{items:1},now:()=>0});
  f.now+=900000;
  let release, entered; const entry=new Promise(ok=>entered=ok), pause=new Promise(ok=>release=ok);
  const a=adapter(f,{beforeReturn:async()=>{entered();await pause;}});
  const cloud=r.runCloudRefresh(f.env,{adapters:{fake:a},limits:{items:1},now:()=>0}); await entry;
  const generation=f.state().generation;
  const returned=await r.returnRefreshToLaptop(f.env,'fixture');
  assert.equal(returned.mode,'laptop'); assert.equal(returned.cursor,'1'); assert.ok(returned.generation>generation);
  const guards=f.guards; release(); await cloud;
  assert.ok(f.guards>guards); assert.equal(f.rows().length,1); assert.equal(f.state().cursor,'1');
  await r.runRefreshSource(f.env,'fixture','laptop',adapter(f),{now:()=>0});
  assert.equal(f.rows().length,3); assert.equal(f.state().cursor,'3');
  const again=await r.returnRefreshToLaptop(f.env,'fixture'); assert.equal(again.generation,returned.generation+1);
});
test('expired lease cannot commit at database-time boundary; new owner recovers', async t => {
  const f=fixture(t),r=await enrolled(f),a=adapter(f,{beforeReturn:async()=>{f.now+=150000;}});
  const before=f.guards;
  await r.runRefreshSource(f.env,'fixture','cloud',a,{limits:{items:1},now:()=>0});
  assert.equal(a.seen.admissions,1); assert.ok(f.guards>before); assert.equal(f.rows().length,0); assert.equal(f.state().cursor,'0');
  f.now+=5000;
  await r.runRefreshSource(f.env,'fixture','cloud',adapter(f),{now:()=>0}); assert.equal(f.rows().length,3);
});
test('wrong binding and cursor bridge hold before adapter work; correct control writes', async t=>{
  const f=fixture(t),r=await enrolled(f),a=adapter(f);
  const reads=f.reads;
  assert.equal((await r.runRefreshSource(f.env,'fixture','cloud',{...a,binding:binding+' '},{now:()=>0})).code,'binding');
  assert.equal((await r.runRefreshSource(f.env,'fixture','cloud',{...a,cursorFormat:'other'},{now:()=>0})).code,'binding');
  assert.ok(f.reads>reads);assert.equal(a.seen.calls,0);
  await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});assert.equal(f.rows().length,3);
});
test('paused global boundary rejects refresh with positive admission; healthy control writes',async t=>{
  const f=fixture(t),r=await enrolled(f),a=adapter(f);f.db.exec("UPDATE write_barrier SET state='paused',epoch=epoch+1");
  const reads=f.reads;await assert.rejects(r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0}));
  assert.ok(f.reads>reads);assert.equal(a.seen.calls,0);assert.equal(f.rows().length,0);
  f.db.exec("UPDATE write_barrier SET state='open',epoch=epoch+1");
  await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});assert.equal(f.rows().length,3);
});

for (const [name,limits,change] of [
  ['chunks',{chunks:1},a=>a],
  ['text bytes',{textBytes:1},a=>a],
  ['D1 statements',{statements:28},a=>a],
  ['pages',{pages:1},a=>a],
]) test(`${name} bound reaches admission and preserves the last covered cursor`,async t=>{
  const f=fixture(t),r=await enrolled(f),a=change(adapter(f));const guards=f.guards;
  await r.runRefreshSource(f.env,'fixture','cloud',a,{limits,now:()=>0});
  assert.ok(a.seen.calls>0);assert.ok(f.guards>guards);
  assert.ok(f.rows().length<3);assert.equal(Number(f.state().cursor),f.rows().length);
});
test('time boundary stops a completed late reader before record/debt/cursor commit',async t=>{
  const f=fixture(t),r=await enrolled(f);let tick=0;
  const a=adapter(f,{beforeReturn:async()=>{tick=105000;}});
  const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>tick});
  assert.equal(result.code,'budget');assert.equal(a.seen.calls,1);assert.equal(f.rows().length,0);assert.equal(f.state().cursor,'0');
});
test('receipt loss after durable item commit reopens from durable checkpoint without duplicates',async t=>{
  const f=fixture(t),r=await enrolled(f),a=adapter(f);const original=f.env.DB.batch;let lost=0;
  f.env.DB.batch=async ss=>{
    const result=await original(ss);
    if(!lost && ss.some(s=>/INSERT INTO fixture_records/.test(s.sql))){lost++;throw Error('synthetic response loss');}
    return result;
  };
  await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(lost,1);assert.equal(f.state().cursor,'1');assert.equal(f.rows().length,1);
  f.now+=2000;f.env.DB.batch=original;
  await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(f.rows().length,3);assert.equal(f.db.prepare('SELECT count(*) n FROM fixture_debt').get().n,3);
});
test('duplicate revision is a no-op; conflicting revision payload holds instead of overwriting',async t=>{
  const f=fixture(t),r=await enrolled(f),a=adapter(f,{replay:true});
  const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(a.seen.calls,3);assert.equal(result.committed,1);assert.equal(result.replayed,2);assert.equal(f.rows().length,1);
  // A new provider checkpoint replays the identity, but the conflicting revision
  // cannot be hidden by a claimed duplicate marker.
  f.now+=900000;f.db.exec("UPDATE refresh_sources SET cursor='0'");
  const conflict={...a,async next(args){const unit=await a.next(args);unit.item.payloadHash='different';return unit;}};
  const held=await r.runRefreshSource(f.env,'fixture','cloud',conflict,{now:()=>0});
  assert.equal(held.code,'conflict');assert.equal(f.state().cursor,'0');assert.equal(f.rows().length,1);
});
test('claimed payload hash cannot hide a changed prepared payload at the same revision',async t=>{
  const f=fixture(t),r=await enrolled(f),a=adapter(f,{replay:true});
  await r.runRefreshSource(f.env,'fixture','cloud',a,{limits:{items:1},now:()=>0});
  const forged={...a,async next(args){const unit=await a.next(args);unit.item.statements=[prepare("UPDATE fixture_records SET payload='changed' WHERE id=?").bind('item-1')];return unit;}};
  const result=await r.runRefreshSource(f.env,'fixture','cloud',forged,{now:()=>0});
  assert.equal(a.seen.calls,2);assert.equal(result.code,'conflict');assert.equal(f.state().cursor,'1');assert.equal(f.rows()[0].payload,'synthetic');
});
test('two direct source claims race under D1 fence and leave exactly one admitted writer',async t=>{
  const f=fixture(t),r=await enrolled(f);let release,entered;
  const entry=new Promise(ok=>entered=ok),pause=new Promise(ok=>release=ok);
  const a=adapter(f,{beforeReturn:async()=>{entered();await pause;}});
  const active=r.runRefreshSource(f.env,'fixture','cloud',a,{limits:{items:1},now:()=>0});await entry;
  const guards=f.guards;
  const denied=await r.runRefreshSource(f.env,'fixture','cloud',adapter(f),{now:()=>0});
  assert.equal(denied.code,'busy');assert.ok(f.guards>guards);assert.equal(a.seen.calls,1);
  release();await active;assert.equal(f.rows().length,1);
});
test('a repeated return reconciles the existing mode without bumping generation or resetting retry debt',async t=>{
  const f=fixture(t),r=await enrolled(f);
  const first=await r.returnRefreshToLaptop(f.env,'fixture');const guards=f.guards;
  const second=await r.returnRefreshToLaptop(f.env,'fixture');
  assert.ok(f.guards>guards);assert.equal(second.generation,first.generation);assert.equal(second.cursor,first.cursor);
  assert.equal(second.attempts,first.attempts);
});
test('a mutable adapter buffer or statement array cannot change the payload after replay hashing',async t=>{
  const f=fixture(t),r=await enrolled(f),bytes=new Uint8Array([1,2]);let reached=0;
  const item={id:'item-1',revision:'1',order:1,payloadHash:'synthetic',textBytes:2,chunks:1,
    statements:[prepare('INSERT INTO fixture_records VALUES(?,?,?)').bind('item-1',1,bytes)],
    debt:[prepare('INSERT INTO fixture_debt VALUES(?)').bind('item-1')]};
  f.beforeRead=sql=>{if(/FROM refresh_items/.test(sql) && !reached++){
    bytes[0]=9;item.id='changed';item.statements.splice(0,1,prepare("INSERT INTO fixture_records VALUES('changed',1,'changed')"));
  }};
  const a={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',next:async()=>({item,nextCursor:'1',complete:true})};
  const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(result.committed,1);assert.equal(reached,1);
  assert.equal(f.rows()[0].id,'item-1');assert.deepEqual([...f.rows()[0].payload],[1,2]);
  assert.equal(f.db.prepare('SELECT item_id FROM refresh_items').get().item_id,'item-1');
});

test('three budget-limited checks at one unfinished cursor acquire a durable stall receipt', async t => {
  const f=fixture(t);let decisions=0;
  f.db.exec("INSERT INTO sources(name,kind,status,created_at) VALUES('fixture','gmail','ready','2026-12-01')");
  const r=await enrolled(f);
  const a={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next(){
    decisions++;throw Object.assign(new Error('synthetic bounded check'),{code:'budget'});
  }};
  for(let i=0;i<3;i++){
    const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
    assert.equal(result.failed,0);f.now+=1000;
  }
  assert.equal(decisions,3,'three real provider/checkpoint decisions were reached');
  const held=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(held.code,'stalled');assert.equal(decisions,3);
  assert.equal(held.progress.no_progress_count,3);assert.equal(f.state().cursor,'0');
  assert.equal(f.db.prepare("SELECT stale_reason FROM sources WHERE name='fixture'").get().stale_reason,'SOURCE_PROGRESS_STALLED');
  assert.ok(held.progress.next_retry_at>f.now);
  f.now=held.progress.next_retry_at;
  await r.runRefreshSource(f.env,'fixture','cloud',adapter(f),{now:()=>0});
  assert.equal(f.rows().length,3,'a later recovery preserves and resumes the checkpoint');
  assert.equal(f.db.prepare("SELECT stale_reason FROM sources WHERE name='fixture'").get().stale_reason,null);
});

test('completed empty cloud checks stay current without adding records', async t => {
  const f=fixture(t),r=await enrolled(f);let checks=0;
  const a={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor}) {
    checks++;return {nextCursor:cursor,complete:true};
  }};
  for(let i=0;i<5;i++){
    const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
    assert.equal(result.code,'complete');assert.equal(result.committed,0);
    assert.equal(result.progress.reason_code,'current');assert.equal(result.progress.no_progress_count,0);f.now+=900000;
  }
  assert.equal(checks,5);assert.equal(f.rows().length,0);assert.equal(f.state().cursor,'0');
});
test('a cloud cooldown preserves provider retry time and permits a later recovery', async t => {
  const f=fixture(t),r=await enrolled(f);let checks=0;
  const a={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',origins:['https://fixture.invalid'],async next({budget}) {
    checks++;await budget.request('https://fixture.invalid');throw Object.assign(new Error('synthetic quota'),{code:'retry'});
  }};
  const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0,
    transport:async()=>new Response(null,{status:429,headers:{'Retry-After':'86400'}})});
  assert.equal(checks,1);assert.equal(result.progress.reason_code,'provider_cooldown');
  assert.equal(result.progress.next_retry_at,START+86400000);
  assert.equal((await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0})).code,'provider_cooldown');
  assert.equal(checks,1);f.now=START+86400000;
  await r.runRefreshSource(f.env,'fixture','cloud',adapter(f),{now:()=>0});assert.equal(f.rows().length,3);
});
test('a stalled cloud source cannot consume another source turn', async t => {
  const f=fixture(t),r=await enrolled(f);let blocked=0,healthy=0;
  await r.enrollRefreshSource(f.env,{source:'peer',kind:'healthy',binding,cursorFormat:'fixture-v1',cursor:'0',bridgeVersion:'fixture-v1',mode:'cloud'});
  const stuck={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next(){blocked++;throw Object.assign(new Error('bounded'),{code:'budget'});}};
  const peer={...stuck,async next({cursor}){healthy++;return {nextCursor:String(Number(cursor)+1),complete:true};}};
  for(let i=0;i<4;i++) {await r.runCloudRefresh(f.env,{adapters:{fake:stuck,healthy:peer},now:()=>0});f.now+=1000;}
  assert.equal(blocked,3);assert.equal(healthy,1);
  f.now+=900000;await r.runCloudRefresh(f.env,{adapters:{fake:stuck,healthy:peer},now:()=>0});
  assert.equal(blocked,3);assert.equal(healthy,2,'the peer progresses during the stalled source recovery wait');
  assert.equal(f.db.prepare("SELECT cursor FROM refresh_sources WHERE source='peer'").get().cursor,'2');
});

test('partial cloud checkpoint advances without any document or replay work', async t => {
  const f=fixture(t),r=await enrolled(f);let checks=0;
  const a={binding,cursorFormat:'fixture-v1',bridgeVersion:'fixture-v1',async next({cursor,budget}) {
    budget.page();checks++;return {nextCursor:String(Number(cursor)+1),complete:false,checkpoint:true};
  }};
  for(let i=0;i<4;i++){
    const result=await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
    assert.equal(result.committed,0);assert.equal(result.replayed,0);assert.equal(result.progress.reason_code,'progress');
    assert.equal(result.progress.no_progress_count,0);f.now+=1000;
  }
  assert.equal(checks,8);assert.equal(f.state().cursor,'8');assert.equal(f.rows().length,0);
});
test('a successor lease fences both the old progress ledger and source-status finalizer', async t => {
  const f=fixture(t),r=await enrolled(f);let reached=0;
  const successor=JSON.stringify((await import('../src/lib/source-progress-policy.js')).sourceProgress(null,{
    checkpoint_revision:'sha256:'+'f'.repeat(64),provider_check_complete:true,phase:'live'},f.now));
  const a=adapter(f,{beforeReturn:async()=>{
    reached++;f.db.exec("UPDATE refresh_sources SET generation=generation+1,lease_id='successor' WHERE source='fixture'");
    f.db.prepare('INSERT INTO refresh_progress VALUES(?,?)').run('fixture',successor);
  }});
  await r.runRefreshSource(f.env,'fixture','cloud',a,{now:()=>0});
  assert.equal(reached,1);assert.equal(f.state().lease_id,'successor');
  assert.equal(f.db.prepare("SELECT receipt FROM refresh_progress WHERE source='fixture'").get().receipt,successor);
  assert.equal(f.rows().length,0);
});

test('two exhausted sources cannot reserve both cloud turns ahead of eligible work', async t => {
  const f = fixture(t), r = await enrolled(f);
  for (const source of ['held', 'ready', 'waiting']) {
    await r.enrollRefreshSource(f.env, { source, kind: 'fake', binding,
      cursorFormat: 'fixture-v1', cursor: '0', bridgeVersion: 'fixture-v1', mode: 'cloud' });
  }
  f.db.exec("UPDATE refresh_sources SET attempts=3, outcome='held' WHERE source IN ('fixture','held')");
  const before = f.state();
  const peer = { binding, cursorFormat:'fixture-v1', bridgeVersion:'fixture-v1',
    async next() { return { nextCursor: '1', complete: true }; } };
  const result = await r.runCloudRefresh(f.env, { adapters: { fake: peer }, now: () => 0 });
  assert.equal(result.sources, 2);
  assert.deepEqual(f.db.prepare("SELECT source FROM refresh_sources WHERE cursor='1' ORDER BY source")
    .all().map(row => row.source), ['ready', 'waiting']);
  assert.deepEqual(f.state(), before, 'exhausted source keeps its cursor, lease and retry debt');
});

test('a quiet terminal page cannot certify a source with unread items, and recovery releases it', async t => {
  const f = fixture(t);
  const r = await runner();
  const source = 'calendar';
  f.db.exec("CREATE TABLE google_cloud_connections(id TEXT);CREATE TABLE owner_removals(family_uid TEXT,restored_at TEXT);ALTER TABLE refresh_sources ADD COLUMN last_failure_code TEXT");
  f.db.exec(readFileSync(new URL('../../migrations/d1/0101_history_load.sql', import.meta.url),'utf8'));
  f.db.exec(readFileSync(new URL('../../migrations/d1/0092_provider_signin.sql', import.meta.url),'utf8'));
  await r.enrollRefreshSource(f.env, {source,kind:'calendar',binding,cursorFormat:'fixture-v1',cursor:'0',bridgeVersion:'fixture-v1',mode:'cloud'});
  const token = JSON.stringify({kind:'ITEM_CLOUD_RETRY',folder:null,waiting_since:START,attempts:1,retry_at:START+900000,reason:'event'});
  f.db.prepare("INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES('calendar','x',0,'blocked',?)").run(token);
  let calls = 0;
  const a = {...adapter(f),next:async () => {
    calls++;
    return {complete:true,nextCursor:String(calls),guards:calls === 1 ? [] :
      [prepare("DELETE FROM refresh_history_items WHERE source='calendar' AND item_id='x'")]};
  }};
  const run = () => r.runRefreshSource(f.env,source,'cloud',a,{now:()=>0});
  const state = () => f.db.prepare("SELECT * FROM refresh_sources WHERE source='calendar'").get();
  const pending = await run();
  assert.equal(calls,1);
  assert.equal(state().cursor,'1');
  assert.equal(pending.code,'partial');
  assert.equal(state().outcome,'partial');
  assert.equal(state().last_success_at,null);
  f.now += 900000;
  assert.equal((await run()).code,'complete');
  assert.equal(calls,2);
  assert.equal(state().outcome,'complete');
  assert.equal(state().last_success_at,f.now);
});

test('laptop finishes the page but reports partial until the last item is read', async () => {
  const {createLaptopRefreshBridge} = await import('../../operations/laptop-refresh-bridge.mjs');
  let calls = 0, releases = 0;
  const client = {
    claimLaptop: async () => ({binding,cursor:'0'}),
    coverLaptop: async () => ({outcome:'checkpoint',cursor:'1',complete:true,waiting:++calls === 1}),
    finishLaptop: async (_source,_owned,{failed}) => { assert.equal(failed,false); releases++; },
  };
  const adapter = {binding,next:async () => ({complete:true,nextCursor:'1',proposal:{}})};
  const bridge = createLaptopRefreshBridge({client,adapter,now:()=>0});
  const run = () => bridge.run({state:{source:'calendar'},lease:{assertOwned(){}}});
  const result = await run();
  assert.equal(calls,1);
  assert.equal(releases,1);
  assert.equal(result.status,'partial');
  assert.equal((await run()).status,'complete');
  assert.equal(calls,2);
  assert.equal(releases,2);
});
