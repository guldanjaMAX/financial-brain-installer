import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';
import { buildMailRefreshTask, readFilesAfterDaily, runMailRefresh } from '../operations/mail-refresh.mjs';

for (const phase of process.platform === 'win32' ? ['spare'] : ['spare','timer']) test('Gmail hold applies to ' + phase, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'mail-hold-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file = join(home,'brain.manifest.json');
  const sources = {calendar:{state:'selected'},gmail:{state:'selected'}};
  const m = {client:{slug:'shop'},corpora:{gmail:{enabled:true},calendar:{enabled:true}},
    operations:{daily_refresh:{enabled:true,sources}}};
  const now = () => new Date(2026,11,22,10,15).getTime();
  const calls = [];
  const options = { now, home, uid:42, readTransaction:()=>null, lockOptions:{platform:'darwin',home,machineLockRoot:join(home,'locks')},
    brainModule:{cmdIngestRemote:async (_m,_p,flags)=>{
      calls.push(flags['attachments-only'] ? 'files' : 'bodies');
      return {created:1,updated:0};
    }} };
  const checkpoint = join(home,'.brain-ingest-gmail.json');
  writeFileSync(checkpoint,'{}');
  const {ino,mtimeMs,size}=statSync(checkpoint);
  writeFileSync(checkpoint+'.gmail-counts',JSON.stringify({ino,mtime:mtimeMs,size,
    gmail_attachments:{read:0,waiting:1,cannot_read:0,reasons:{}}}));
  writeFileSync(file, JSON.stringify(m));
  if (phase === 'timer') options.expectedHash = buildMailRefreshTask(m,file,options).definition_hash;
  const run = async () => {
    writeFileSync(file, JSON.stringify(m));
    const plan = await planDailyRefresh({m,manifestPath:file,platform:'darwin',principal:'uid:42',
      planLoadFn:async()=>Object.keys(sources).map(key=>({key,status:'ready'}))});
    assert.ok(plan.ready);
    const gmail = plan.sources.find(s=>s.key==='gmail');
    assert.equal(gmail.selection,sources.gmail.state);
    if (phase==='timer') return runMailRefresh(file,options);
    return readFilesAfterDaily(file,{kind:'daily_refresh',started_at:new Date(now()).toISOString(),
      sources:[{source:'gmail',status:gmail.status,reason_code:gmail.selection==='held'?'source_held':null}]},options);
  };
  await run();
  assert.deepEqual(calls, phase==='timer'?['bodies','files']:['files']);
  calls.length=0;
  sources.gmail={state:'held',reason:'Review scope'};
  await run();
  assert.deepEqual(calls,[]);
});
