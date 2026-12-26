import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, renameSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { captureChosenRootBinding, assertChosenRootBinding, summarizeChosenWalk } from '../ingest/chosen-root.mjs';
import { assertCurrentChosenRoot } from '../operations/chosen-folders.mjs';

test('Mac directory consent without mount numbers keeps its source and checks every physical ancestor', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'selected-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'folder');
  mkdirSync(path);
  const platform = Object.getOwnPropertyDescriptor(process,'platform');
  t.after(() => Object.defineProperty(process,'platform',platform));
  Object.defineProperty(process,'platform',{value:'darwin'});
  const full = captureChosenRootBinding(path);
  const binding = {...full, ancestors:full.ancestors.map(({path,ino}) => ({path,ino}))};
  const digest = createHash('sha256').update(JSON.stringify([1,'darwin',path,binding.ancestors.at(-1)])).digest('hex');
  const root = {path,source:'chosen-'+digest.slice(0,24),binding};
  const manifest = {corpora:{chosen_folders:{enabled:true,version:1,roots:[root]}}};
  assert.equal(assertCurrentChosenRoot(manifest,root),root);
  const fingerprint = dev => summarizeChosenWalk({complete:true,bounded:false,skipped:[],
    files:[{rel:'unit',_localApproval:{identity:{dev,ino:'5'}}}]},binding).fingerprint;
  assert.equal(fingerprint('10'),fingerprint('12'));
  const reject = record => assert.throws(() => assertChosenRootBinding(record),{code:'CHOSEN_ROOT_IDENTITY_CHANGED'});
  const partial = structuredClone(binding);
  partial.ancestors[0].dev = '1';
  reject(partial);
  full.ancestors[0].dev += '1';
  reject(full);
  Object.defineProperty(process,'platform',{value:'linux'});
  reject({...binding,platform:'linux'});
  Object.defineProperty(process,'platform',{value:'darwin'});
  renameSync(path,join(dir,'previous'));
  mkdirSync(path);
  reject(binding);
});
