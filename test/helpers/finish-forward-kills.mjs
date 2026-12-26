import './credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPDATE_PHASES as phases } from '../../operations/update-progress.mjs';

// A new Node process loads persisted D1, task, assistant and custody state.
// SIGKILL gives finally blocks no chance to fake crash recovery.
const childPath = fileURLToPath(new URL('../fixtures/finish-forward-child-1205.mjs', import.meta.url));
const localPhases = ['active_worker','acceptance_checked','versions_committed','remote_complete','daily_complete','assistants_complete','local_complete','complete'];
function launch(root, shape, stop, reopen) {
  const child=spawn(process.execPath,[childPath,root,String(shape.schema),shape.setupMade?'yes':'no',stop,reopen?'yes':'no'],{
    env:{ HOME:root,USERPROFILE:root,TMPDIR:root,TMP:root,TEMP:root,BRAIN_NO_WRANGLER_LOGIN:'1' },
    stdio:['ignore','ignore','pipe','ipc'],
  });
  const exited=once(child,'exit');
  return {child,exited};
}

export function registerFinishForwardKills(shape) {
  assert.ok(phases.length > 0, 'a kill phase must be exercised');
  for (const phase of phases) test(`SIGKILL schema ${shape.schema}${shape.setupMade?' Setup-made':''} at ${phase} finishes forward`,{timeout:30_000},async t=>{
    const root=realpathSync.native(mkdtempSync(join(tmpdir(),'finish-forward-kill-')));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const first=launch(root,shape,phase,false);
    t.after(()=>first.child.kill('SIGKILL'));
    const [checkpoint]=await once(first.child,'message');
    assert.equal(checkpoint.phase,phase,'the durable kill decision was reached');
    first.child.kill('SIGKILL');
    assert.equal((await first.exited)[1],'SIGKILL');
    const eventsBefore=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    const deployments=eventsBefore.filter(e=>e.startsWith('deploy:')).length;
    // Except the final marker (published after cleanup), the killed process
    // still owns a newly written lock. Do not age it to make recovery pass.
    if(phase!=='complete')assert.ok(readdirSync(join(root,'machine-locks')).some(n=>n.startsWith('brain-lifecycle-')),'dead holder left its fresh lifecycle lock');
    for(let retry=0;retry<2;retry++){
      const next=launch(root,shape,'none',true);
      t.after(()=>next.child.kill('SIGKILL'));
      const [result]=await once(next.child,'message');
      assert.deepEqual(result,{done:true,amount:12345,schema:106,acceptance:true,witness_unchanged:true});
      assert.equal((await next.exited)[0],0);
    }
    const eventsAfter=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    if(localPhases.includes(phase))assert.equal(eventsAfter.filter(e=>e.startsWith('deploy:')).length,deployments,'local recovery never uploads a completed Worker again');
  });
}
