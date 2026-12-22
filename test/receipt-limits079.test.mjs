import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, writeFileSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openUpdateSelfcheck} from '../operations/update-selfcheck.mjs';
import {openUpdateFinishRecheck} from '../operations/update-finish-checks.mjs';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-check-'));
  const checks = [];
  const options = {platform:'win32',directory,windowsAcl(path, flags) {
    checks.push([path,flags.directory, flags.verifyOnly]);
  }};
  return {directory,checks,options};
}
const categories = ['bank','secrets','sources','daily','claude'];
function passed({options, checks}) {
  const store = openUpdateSelfcheck('fixture','db',options);
  store.claim(Object.fromEntries(categories.map(k => [k,{unavailable:true}])));
  const report = {checks:categories.map(category => ({category,status:'passed',before:{},after:{}}))};
  const baseline = checks.find(([, dir]) => !dir)[0];
  store.rememberPassed(report);
  const receipt = checks.find(([path, dir]) => !dir && path !== baseline)[0];
  checks.length = 0;
  return {store,receipt};
}
test('five completed categories and baseline each receive one verified cleanup', () => {
  const f = fixture();
  const {store} = passed(f);
  store.clear();
  assert.equal(f.checks.filter(([,dir]) => dir).length, 6);
  assert.equal(new Set(f.checks.filter(([,dir]) => !dir).map(([file]) => file)).size, 6);
  assert.ok(f.checks.every(([, ,verify]) => verify));
  assert.deepEqual(readdirSync(f.directory), []);
});
test('a changed completed receipt cannot be silently removed', () => {
  const f = fixture();
  const {store,receipt} = passed(f);
  writeFileSync(receipt, '{}\n');
  assert.throws(() => store.clear());
  assert.ok(f.checks.some(([path,dir,verify]) => path === receipt && !dir && verify));
  assert.equal(readFileSync(receipt,'utf8'),'{}\n');
});
test('finish markers use one exact read per clear', () => {
  const f = fixture();
  const recheck = openUpdateFinishRecheck(join(f.directory,'input'),{},'fixture',f.options);
  recheck.save();
  recheck.requireConnections();
  f.checks.length = 0;
  recheck.clear();
  assert.equal(f.checks.filter(([,dir]) => dir).length, 2);
  assert.equal(f.checks.filter(([,dir]) => !dir).length, 2);
  assert.deepEqual(readdirSync(f.directory), []);
});
test('finish marker contents are compared before unlink', () => {
  const f = fixture();
  const recheck = openUpdateFinishRecheck(join(f.directory,'input'),{},'fixture',f.options);
  recheck.requireConnections();
  const file = f.checks.find(([,dir]) => !dir)[0];
  writeFileSync(file,'{}\n');
  f.checks.length = 0;
  assert.throws(() => recheck.clear());
  assert.ok(f.checks.some(([path,dir,verify]) => file === path && !dir && verify));
  assert.equal(readFileSync(file,'utf8'),'{}\n');
});
