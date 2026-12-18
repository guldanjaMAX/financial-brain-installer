import test from 'node:test';
import assert from 'node:assert/strict';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

const start = Date.parse('2026-12-01T15:00:00Z');
const at = new Date(start).toISOString();
const minute = 60_000;
const checked = kind => ({kind, status:'ready', state:'ok', last_successful_run_at:at,
  latest_run:{started_at:at, finished_at:at, outcome:'completed', walk_complete:true,
    docs_added:1, docs_failed:0, docs_refused:0}});

async function run(covered, minutes = 45, manual = false) {
  let clock = start;
  const calls = [], attempts = [];
  const sources = ['gmail','google_drive','calendar'].map(key=>({key,run_key:key,
    class:'machine-pull',owner:'daily-task',status:'ready',source_names:[key === 'google_drive' ? 'drive' : key]}));
  const receipt = await runDailyRefresh({
    plan:{enabled:true,ready:true,identity:{id:'fixture'},sources,max_runtime_minutes:minutes,
      cron:'0 9 * * *',timezone:'America/New_York'},
    now:()=>new Date(clock),lockNow:()=>0,acquireLock:()=>({assertOwned(){},release(){}}),
    readFreshness:()=>Object.fromEntries(covered.map(key=>[key,checked(key)])),
    scheduledCatchup:manual ? undefined : {definitionHash:'sha256:'+'a'.repeat(64),
      attemptStore:{read:()=>null,write:value=>attempts.push(value)}},
    runSource({key},{deadlineAt}){
      calls.push([key,deadlineAt-clock]);
      clock = deadlineAt;
      return {more_history:true,entries:[{key}]};
    },
  });
  if (!manual) assert.ok(attempts.length,'slot coverage was evaluated');
  assert.equal(calls.reduce((sum,[,work])=>sum+work,0),minutes*minute);
  return {calls,receipt};
}

test('Drive still yields to Calendar when Gmail already has a receipt for this slot',async()=>{
  const {calls,receipt} = await run(['gmail']);
  assert.equal(calls[0][0],'google_drive','the Drive backlog ran first');
  assert.deepEqual(calls,[['google_drive',40*minute],['calendar',5*minute]]);
  assert.ok(receipt.sources.find(row=>row.source==='drive').more_history);
  assert.deepEqual((await run(['gmail'],1)).calls,[['google_drive',30000],['calendar',30000]]);
});

test('a covered Calendar leaves Drive the full slot and a due pair keeps its split',async()=>{
  assert.deepEqual((await run(['gmail','calendar'])).calls,[['google_drive',45*minute]]);
  assert.deepEqual((await run([])).calls,[['gmail',20*minute],['google_drive',20*minute],['calendar',5*minute]]);
});

test('manual catch-up leaves Calendar time even with Gmail first and Drive second',async()=>{
  const {calls} = await run([],45,true);
  assert.deepEqual(calls.map(([key])=>key),['gmail','google_drive','calendar']);
  assert.equal(calls.at(-1)[1],5*minute);
});
