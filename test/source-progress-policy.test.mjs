import test from 'node:test';
import assert from 'node:assert/strict';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

const START = Date.parse('2026-12-05T12:00:00Z');
function harness() {
  let clock = START, saved = null, checks = 0, peers = 0, checkpoints = 0;
  const receipts = [];
  const source = { key: 'gmail', run_key: 'gmail', class: 'machine-pull', owner: 'daily-task', status: 'ready' };
  const plan = { ready: true, enabled: true, identity: { id: 'v1-progress' }, manifest_path: '/synthetic/brain.json',
    max_runtime_minutes: 1, sources: [source, { ...source, key: 'calendar', run_key: 'calendar' }] };
  const run = () => runDailyRefresh({ plan, now: () => new Date(clock),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    progressStore: { read: () => saved, write: value => { saved = structuredClone(value); } },
    readCheckpoint: async source => { checkpoints++; if (source.key === "calendar") return { checkpoint_revision:"sha256:" + peers.toString(16).padStart(64,"0"), phase:"live", queued_work:0 }; return { checkpoint_revision: 'sha256:' + 'a'.repeat(64), phase: 'history', queued_work: 2 }; },
    readFreshness: async () => ({}), writeReceipt: value => receipts.push(value),
    runSource: async s => { if (s.key === 'calendar') { peers++; return {}; }
      checks++; return { loaded: 1, more_history: true, gmail_window_stalled: true }; },
  });
  return { run, receipts, advance: ms => { clock += ms; }, counts: () => ({ checks, peers, checkpoints }), state: () => saved };
}

test('daily runner detects three unchanged unfinished checkpoints and suppresses only that source', async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) { if (i) h.advance(86400000); await h.run(); }
  assert.equal(h.counts().checks, 3, 'all three actual provider decisions ran');
  assert.equal(h.receipts.filter(r => r.source === 'gmail').at(-1).reason_code, 'source_progress_stalled');
  assert.ok(h.counts().checkpoints >= 6, 'before/after checkpoint decisions were reached');
  await h.run();
  assert.equal(h.counts().checks, 3);
  assert.equal(h.counts().peers, 4, 'a held source cannot starve its peer');
  const held = h.receipts.filter(r => r.source === 'gmail').at(-1);
  assert.equal(held.progress.reason_code, 'stalled');
  assert.ok(held.progress.next_retry_at > START);
  assert.equal(held.progress.no_progress_count, 3);
  assert.match(held.reason, /Ask your installer/);
  h.advance(6 * 60 * 60_000);
  await h.run();
  assert.equal(h.counts().checks, 4, 'the permitted recovery point admits a new check');
});

import { sourceProgress, sourceRetryPermitted, validSourceProgress, refreshCheckpoint } from '../operations/source-progress-policy.mjs';
import { dailySourceProgressStore } from '../operations/daily-refresh-observation.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSourceCheckpoint } from '../operations/source-progress-checkpoint.mjs';
const revision = n => 'sha256:' + n.toString(16).padStart(64,'0');
const evidence = {checkpoint_revision:revision(1),phase:'history',queued_work:2,unfinished:true};

test('quiet verified feed stays healthy across repeated unchanged checkpoints', () => {
  let state;
  for (let n=0;n<5;n++) state=sourceProgress(state,{...evidence,unfinished:false,provider_check_complete:true},START+n);
  assert.equal(state.reason_code,'current');assert.equal(state.no_progress_count,0);
  assert.equal(state.last_provider_check_at,START+4);assert.equal(sourceRetryPermitted(state,START+4),true);
});
test('checkpoint advances without adding documents and resets the stall count', () => {
  let state=sourceProgress(null,evidence,START);
  state=sourceProgress(state,evidence,START+1);
  assert.equal(state.no_progress_count,2);
  state=sourceProgress(state,{...evidence,checkpoint_revision:revision(2)},START+2);
  assert.equal(state.reason_code,'progress');assert.equal(state.no_progress_count,0);assert.equal(state.last_progress_at,START+2);
});
for (const hold of ['unreadable','deletion_review','provider_cooldown']) test(`${hold} remains an explicit hold rather than a stall`, () => {
  let state;
  for(let n=0;n<4;n++) state=sourceProgress(state,{...evidence,hold,retry_at:START+9*60*60_000},START+n);
  assert.equal(state.reason_code,hold);assert.equal(state.no_progress_count,0);
  if(hold==='provider_cooldown') assert.equal(state.next_retry_at,START+9*60*60_000);
});
test('volatile cloud counters cannot manufacture provider progress', () => {
  assert.deepEqual(refreshCheckpoint(JSON.stringify({phase:'walk',feed:'a',folders:[{id:'root',page:null}],position:1,window:{id:'a'}})),
    refreshCheckpoint(JSON.stringify({phase:'walk',feed:'a',folders:[{id:'root',page:null}],position:2,window:{id:'b'}})));
});
test('private atomic daily progress survives reopening and rejects extra content fields', t => {
  const home=mkdtempSync(join(process.env.HOME,'progress-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const identity={id:'v1-progress'}, key=revision(0), state=sourceProgress(null,evidence,START);
  const ledger={schema_version:1,identity:identity.id,sources:{[key]:state}};
  dailySourceProgressStore(identity,{home}).write(ledger);
  assert.deepEqual(dailySourceProgressStore(identity,{home}).read(),ledger);
  const raw=readFileSync(join(home,'.brain/logs/v1-progress/progress.json'),'utf8');
  assert.equal(raw.includes('synthetic-provider-id'),false);
  assert.throws(()=>dailySourceProgressStore(identity,{home}).write({...ledger,sources:{[key]:{...state,content:'forbidden'}}}));
  assert.equal(validSourceProgress({...state,reason_code:'arbitrary provider error'}),false);
});
test('local checkpoint ignores attempt clocks and advances on saved page offset', t => {
  const dir=mkdtempSync(join(process.env.HOME,'checkpoint-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'brain.json');writeFileSync(path,'{}');
  const state={sync_token:'synthetic',drive_change_page:{token:'synthetic',offset:0,changes:[{},{}]},done:{}};
  const file=join(dir,'.brain-ingest-drive.json');const plan={manifest_path:path},source={key:'drive'};
  writeFileSync(file,JSON.stringify(state));const before=readSourceCheckpoint(plan,source);
  state.drive_incremental_last_run={started_at:'later'};writeFileSync(file,JSON.stringify(state));
  assert.equal(readSourceCheckpoint(plan,source).checkpoint_revision,before.checkpoint_revision);
  state.drive_change_page.offset++;writeFileSync(file,JSON.stringify(state));const after=readSourceCheckpoint(plan,source);
  assert.notEqual(after.checkpoint_revision,before.checkpoint_revision);assert.equal(after.queued_work,1);
});

test('absent checkpoint evidence remains unknown rather than claiming a measured stall', () => {
  let state;
  for(let n=0;n<3;n++) state=sourceProgress(state,{phase:'unknown',unfinished:true},START+n);
  assert.equal(state.checkpoint_revision,null);assert.equal(state.reason_code,'checkpoint_unavailable');
  assert.equal(state.last_progress_at,null);assert.equal(state.last_provider_check_at,null);
  assert.equal(sourceRetryPermitted(state,START+3),false);
});
