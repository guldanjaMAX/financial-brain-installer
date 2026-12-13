import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUpdateProgress } from '../operations/update-progress.mjs';
import { targetReadback } from '../scripts/run-approved-release-update.mjs';

function fixture(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'update-progress-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let fingerprint='1'.repeat(64);
  const settings={home:root,platform:process.platform,windowsAcl(){},macAcl(){},manifestPath:join(root,'brain.manifest.json'),
    version:'0.4.40',runtimeSha256:'2'.repeat(64),
    pinManifest:()=>({target:join(root,'brain.manifest.json'),fingerprint})};
  return {root,settings,changeManifest(){fingerprint='3'.repeat(64);}};
}

test('Setup target requires the current attempt, final manifest and finished Brain', async t => {
  const f = fixture(t);
  const journal = openUpdateProgress(f.settings);
  const read = (phase, finishedBrain = async () => ({finished: true})) =>
    targetReadback(['--target-readback', f.settings.manifestPath, phase], {progress: () => journal, finishedBrain});
  assert.deepEqual(await read('initial'), {completion: 'unverified', finished: true});
  assert.deepEqual(await read('completed'), {completion: 'unverified', finished: false});
  const old = journal.beginSetupAttempt();
  const current = journal.beginSetupAttempt();
  const fingerprint = f.settings.pinManifest().fingerprint;
  old.finish('verified', fingerprint);
  assert.deepEqual(await read('initial'), {completion: 'unverified', finished: false});
  current.finish('verified', fingerprint);
  assert.deepEqual(await read('completed'), {completion: 'verified', finished: true});
  assert.deepEqual(await read('completed', async () => ({finished: false})), {completion: 'verified', finished: false});
  assert.deepEqual(await read('completed', async () => {
    journal.beginSetupAttempt().finish('verified', fingerprint);
    return {finished: true};
  }), {completion: 'verified', finished: false});
  f.changeManifest();
  assert.deepEqual(await read('completed'), {completion: 'unverified', finished: false});
  const retry = journal.beginSetupAttempt();
  assert.throws(() => retry.finish('verified', fingerprint), /manifest changed/);
  retry.finish('attention', f.settings.pinManifest().fingerprint);
  assert.deepEqual(await read('completed'), {completion: 'attention', finished: false});
});

test('Setup target rejects unsupported invocations before touching a manifest', async () => {
  const options = {progress() { assert.fail('unexpected read'); }};
  const path = join(tmpdir(), 'brain.manifest.json');
  for (const args of [['--owner', path], ['--target-readback', 'relative', 'initial'],
    ['--target-readback', path, 'completed-setup'], ['--target-readback', path, 'completed', 'extra']]) {
    await assert.rejects(targetReadback(args, options), /APPROVED_RELEASE_ARGUMENTS/);
  }
});

test('a torn unpublished receipt is ignored and a fresh process can publish the checkpoint',async t=>{
  const f=fixture(t);let writes=0;
  const interrupted=openUpdateProgress({...f.settings,io:{...fs,writeFileSync(fd,bytes){
    writes++;fs.writeFileSync(fd,bytes.slice(0,8));throw new Error('synthetic disk interruption');
  }}});
  await assert.rejects(()=>interrupted.mark('remote_complete'),/synthetic disk interruption/u);
  assert.equal(writes,1,'the actual private receipt write was reached');
  const retry=openUpdateProgress(f.settings);
  assert.equal(retry.has('remote_complete'),false,'unpublished partial bytes are never trusted');
  await retry.mark('remote_complete');
  assert.equal(openUpdateProgress(f.settings).has('remote_complete'),true);
});

test('different manifest bytes or engine bytes cannot borrow a remote-complete checkpoint',async t=>{
  const f=fixture(t),progress=openUpdateProgress(f.settings);
  await progress.mark('remote_complete');assert.equal(progress.has('remote_complete'),true);
  assert.equal(openUpdateProgress({...f.settings,runtimeSha256:'4'.repeat(64)}).has('remote_complete'),false);
  f.changeManifest();assert.equal(progress.has('remote_complete'),false);
});

test('Windows publishes and reopens a long checkpoint with native private permissions', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = fixture(t);
  const home = join(f.root, 'profile-'.padEnd(100, 'x'));
  const settings = { ...f.settings, home, windowsAcl: undefined };
  const phase = 'schedulers_paused';
  await openUpdateProgress(settings).mark(phase);
  const root = join(home, '.brain', 'update-progress');
  const binding = fs.readdirSync(root)[0];
  const directory = join(root, binding, '1'.repeat(64), phase);
  assert.ok(directory.length > 260);
  assert.ok(join(directory, fs.readdirSync(directory)[0]).length > 286);
  assert.equal(openUpdateProgress(settings).has(phase), true);
});

test('a linked progress root is refused before a receipt can be written',async t=>{
  const f=fixture(t);fs.mkdirSync(join(f.root,'.brain'));fs.mkdirSync(join(f.root,'unrelated'));
  fs.symlinkSync(join(f.root,'unrelated'),join(f.root,'.brain','update-progress'),process.platform==='win32'?'junction':'dir');
  let writes=0;
  const progress=openUpdateProgress({...f.settings,io:{...fs,writeFileSync(...args){writes++;return fs.writeFileSync(...args);}}});
  await assert.rejects(()=>progress.mark('remote_complete'),/links/u);
  assert.equal(writes,0);assert.deepEqual(fs.readdirSync(join(f.root,'unrelated')),[]);
});
