import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cmdLoad} from '../brain.mjs';

const seeded={created:0,updated:0,unchanged:0,complete:false,seeded:true};
const page={...seeded,seeded:false,created:3,more_history:true,
  first_load:{complete:0,total:1,checked:3}};
async function load(t,receipt,{source='google_drive',allowPartialRefresh=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'drive-first-result-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const manifest=join(root,'manifest.json');
  writeFileSync(manifest,JSON.stringify({brain:{domain:'brain.invalid'},corpora:{[source]:{enabled:true}}}));
  let calls=0,error,result;const output=[];
  try {result=await cmdLoad(manifest,{flags:{only:source},lifecycleLockHeld:true,allowPartialRefresh,
    probes:{[source]:async()=>({connected:true})},log:line=>output.push(line),
    commands:{ingestRemote:async()=>{calls++;return structuredClone(receipt);}}});}
  catch(caught){error=caught;}
  assert.equal(calls,1,'the actual load dispatcher reached the source result decision');
  return {error,result,text:output.join('\n')};
}
for(const [label,receipt,count] of [['seed-only',seeded,0],['bounded-page',page,3]]) {
  for(const allowPartialRefresh of [false,true])test(`${label} Drive progress succeeds with partial refresh ${allowPartialRefresh}`,async t=>{
    const r=await load(t,receipt,{allowPartialRefresh});
    assert.ifError(r.error);
    assert.match(r.text,new RegExp(`first load started, ${count} files so far this run; continues on the next run`));
    assert.doesNotMatch(r.text,/retry just this one/);
    const entry=r.result.entries.find(row=>row.key==='google_drive');
    assert.equal(entry.status,'partial','coverage remains honestly incomplete');
    assert.equal(entry.refreshSucceeded,false,'starting is not a verified current-source check');
    assert.equal(r.result.more_history,true,'the ordinary next run retains continuation work');
  });
}
for(const [label,extra] of [
  ['failed write',{failed:1}],['held file',{failures:1}],['withheld file',{refused:1}],
  ['excluded gap',{excluded:1}],['scope error',{first_load_error:'synthetic unresolved folder'}],
  ['source error',{cause:{stage:'approved_root',issue_code:'REMOTE_PERMISSION_DENIED'}}],
  ['pending recovery',{recovery_pending:1}],['owner review',{review_required:true}],
  ['pending decision',{pending_removals:1}],['unread input',{unread_inputs:{count:1}}],
])test(`Drive first-load progress does not hide ${label}`,async t=>{
  const r=await load(t,{...page,...extra});
  assert.ok(r.error,'the reached partial result retains its existing failure outcome');
});
test('an incomplete Drive receipt without saved first-load progress still fails',async t=>{
  assert.ok((await load(t,{...seeded,seeded:false})).error);
});
test('a seeded Gmail receipt retains its own exit policy',async t=>{
  assert.ok((await load(t,seeded,{source:'gmail'})).error);
});
