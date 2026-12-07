import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const run=(path,boundary=0,side='none',scenario='complete')=>spawnSync(process.execPath,['--no-warnings','test/fixtures/drive-history-crash.mjs',path,String(boundary),side,scenario],{encoding:'utf8',env:{...process.env,BRAIN_NO_WRANGLER_LOGIN:'1'}});
function receipt(r){assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout.trim());}
function complete(r){assert.equal(r.mode,'cloud');assert.equal(r.feed,'covered_2');for(const k of ['docs','chunks','items','loaded'])assert.equal(r[k],1,k);}
for(const scenario of ['complete','quota'])test(`Drive ${scenario} process exit before and after every managed write reopens without duplicates`,t=>{
 const dir=mkdtempSync(join(tmpdir(),'drive-history-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const normal=receipt(run(join(dir,'inventory.sqlite')));complete(normal);assert.ok(normal.decisions>=8,'the inventory must include enrollment, claim, checkpoints, release and promotion');
 const probe=scenario==='complete'?normal:receipt(run(join(dir,'quota-inventory.sqlite'),-1,'none','quota'));
 assert.ok(probe.decisions>=5,'quota inventory includes its failing provider decision and durable finalizer');
 let reached=0;
 for(let n=1;n<=probe.decisions;n++)for(const side of ['before','after']) {
 const path=join(dir,`${scenario}-${n}-${side}.sqlite`),killed=run(path,n,side,scenario);
 assert.equal(killed.status,91,`boundary ${n}/${probe.decisions} ${side}: ${killed.stderr}`);reached++;
 complete(receipt(run(path)));
 }
 assert.equal(reached,probe.decisions*2);t.diagnostic(JSON.stringify({scenario,writeBoundaries:probe.decisions,actualProcessExits:reached}));
});
