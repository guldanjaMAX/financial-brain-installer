import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.BRAIN_ACL_PROBE_SOURCE;
const product = path => root ? pathToFileURL(join(root,path)) : new URL(`../${path}`,import.meta.url);
const {runCliCommandWithCredentialBoundary, reportAnticipatedCliFailure} = await import(product('brain.mjs'));
const {runDailyRefreshCli} = await import(product('operations/daily-refresh-run.mjs'));
for (const command of ['update','daily','doctor','support']) {
  test(`${command} repairs before credential boundary and command's first write`, async () => {
    const calls=[];
    await runCliCommandWithCredentialBoundary(command,()=>calls.push('write'),{
      ensureBrainDirectoryAccess:()=>calls.push('repair'),
      withWranglerSession:async run=>{calls.push('credentials'); return run();},
    });
    assert.equal(calls[0],'repair'); assert.equal(calls.at(-1),'write');
  });
  test(`${command} failed repair is anticipated, plain, and prevents writes and credential lookup`, async () => {
    let repairs=0,writes=0,credentials=0;
    const error=new Error('private native detail');
    error.code='WINDOWS_BRAIN_FOLDER_ACCESS';
    await assert.rejects(Promise.resolve().then(()=>runCliCommandWithCredentialBoundary(command,()=>writes++,{
      ensureBrainDirectoryAccess:()=>{repairs++;throw error;}, withWranglerSession:()=>{credentials++;},
    })), e=>{
      const lines=[];
      assert.equal(reportAnticipatedCliFailure(e,{write:line=>lines.push(line),support:{root:process.env.HOME}}),true);
      assert.match(lines.join('\n'),/WINDOWS_BRAIN_FOLDER_ACCESS/);
      assert.doesNotMatch(lines.join('\n'),/EPERM|INTERNAL_ERROR|private native detail/); return true;
    });
    assert.equal(repairs,1,'the repair decision was reached'); assert.equal(writes,0);assert.equal(credentials,0);
  });
}
test('scheduled daily entry repairs before observation or plan writes', async t=>{
  const home=mkdtempSync(join(tmpdir(),'brain-acl-entry-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const path=join(home,'manifest.json');writeFileSync(path,'{}');
  const calls=[];
  await assert.rejects(runDailyRefreshCli(path,{
    home,ensureBrainDirectoryAccess:()=>calls.push('repair'),brainModule:{},
    buildPlan:()=>{calls.push('plan');throw new Error('PLAN_REACHED');},
  }),/PLAN_REACHED/);
  assert.deepEqual(calls,['repair','plan']);
});
test('scheduled daily entry failed repair stops before parsing or observation', async t=>{
  const home=mkdtempSync(join(tmpdir(),'brain-acl-stop-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  let repairs=0,plans=0;
  await assert.rejects(runDailyRefreshCli(join(home,'absent.json'),{
    home,ensureBrainDirectoryAccess:()=>{repairs++;throw Object.assign(new Error('safe permission message'),{code:'WINDOWS_BRAIN_FOLDER_ACCESS'});},
    brainModule:{},buildPlan:()=>plans++,
  }),{code:'WINDOWS_BRAIN_FOLDER_ACCESS'});
  assert.equal(repairs,1);assert.equal(plans,0);
});
test('a repair failure from a nested help or refresh write stays anticipated',()=>{
  const lines=[];
  const error=Object.assign(new Error('private native detail'),{code:'WINDOWS_BRAIN_FOLDER_ACCESS'});
  assert.equal(reportAnticipatedCliFailure(error,{write:line=>lines.push(line),support:{root:process.env.HOME}}),true);
  assert.match(lines.join('\n'),/WINDOWS_BRAIN_FOLDER_ACCESS/);
  assert.doesNotMatch(lines.join('\n'),/private native detail|INTERNAL_ERROR/);
});
