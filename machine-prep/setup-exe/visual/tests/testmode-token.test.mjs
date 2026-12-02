// TEST-only product token acceptance (testmode-product.diff, verifyInstallerTestToken), run against the
// PATCHED test package (no network: every Cloudflare read is a stub).
//   TESTMODE_PRODUCT_PACKAGE=<owner package + testmode-product.diff> node --test visual/tests/testmode-token.test.mjs
// Founder 12-02: the fleet's user-owned test token cannot read its own policies (Cloudflare 9109). Then the
// exact "GET /accounts is only the test account" check is the bound; readable policies stay strictly checked.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const root = process.env.TESTMODE_PRODUCT_PACKAGE;
const skip = root ? false : 'set TESTMODE_PRODUCT_PACKAGE to the patched test package';
const accountId = 'a'.repeat(32), other = 'c'.repeat(32), tokenId = 'b'.repeat(32);
const token = 'TESTMODE_CF_SENTINEL_' + 'x'.repeat(40);
const environment = {CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId};
const denied = Object.assign(Error('denied'), {code: 'INSTALLER_UNSCOPED_APPROVAL'});
const exact = [{id: accountId, name: 'Robot test account'}];

// kind: 'account' (account-owned) or 'user'; policies: 'throws' | 'empty' | array; accounts: array
function stub({kind = 'user', active = true, policies = 'throws', accounts = exact}) {
  const calls = [];
  const request = async route => {
    calls.push(route);
    if (route === `/accounts/${accountId}/tokens/verify`) {
      if (kind === 'account') return {id: tokenId, status: active ? 'active' : 'disabled'};
      throw denied;                                   // user tokens fail the account endpoint
    }
    if (route === '/user/tokens/verify') return {id: tokenId, status: active ? 'active' : 'disabled'};
    if (route === '/user/tokens/' + tokenId) {
      if (policies === 'throws') throw denied;        // Cloudflare 9109 -> cloudflareRead denies
      if (policies === 'empty') return undefined;     // success without a result
      return {id: tokenId, policies};
    }
    if (route === '/accounts') return accounts;
    throw Error(token);
  };
  return {request, calls};
}
async function outcome(options) {
  const {verifyInstallerTestToken} = await import(pathToFileURL(path.join(root, 'operations/installer-session.mjs')).href);
  const {request, calls} = stub(options);
  try {
    const value = await verifyInstallerTestToken({accountId, environment, request});
    return {ok: true, value, calls};
  } catch (error) {
    assert.equal(error?.code, 'INSTALLER_UNSCOPED_APPROVAL', 'fixed non-secret rejection');
    assert.ok(!String(error).includes(token) && !JSON.stringify(error).includes(token), 'no credential in the error');
    return {ok: false, calls};
  }
}
const testPolicy = [{effect: 'allow', resources: {['com.cloudflare.api.account.' + accountId]: '*'}, permission_groups: [{id: 'x'}]}];
const foreignPolicy = [{effect: 'allow', resources: {['com.cloudflare.api.account.' + other]: '*'}, permission_groups: [{id: 'x'}]}];
const widePolicy = [{effect: 'allow', resources: {['com.cloudflare.api.account.' + accountId]: '*', ['com.cloudflare.api.account.' + other]: '*'}}];

test('account-owned token + exactly the test account => accepted', {skip}, async () => {
  const r = await outcome({kind: 'account'});
  assert.ok(r.ok); assert.equal(r.value.id, accountId);
  assert.ok(!r.calls.includes('/user/tokens/verify'), 'account-owned path needs no user endpoints');
});
test('user-owned, policies unreadable (9109) + exactly the test account => accepted (bounded by /accounts)', {skip}, async () => {
  const r = await outcome({policies: 'throws'});
  assert.ok(r.ok); assert.ok(r.calls.includes('/accounts'));
});
test('user-owned, policy read returns no result + exactly the test account => accepted', {skip}, async () => {
  assert.ok((await outcome({policies: 'empty'})).ok);
});
test('user-owned, policies unreadable + two accounts => denied', {skip}, async () => {
  assert.ok(!(await outcome({policies: 'throws', accounts: [...exact, {id: other, name: 'Other'}]})).ok);
});
test('user-owned, policies unreadable + one foreign account => denied', {skip}, async () => {
  assert.ok(!(await outcome({policies: 'throws', accounts: [{id: other, name: 'Other'}]})).ok);
});
test('user-owned, readable but foreign policy => denied (strict check kept)', {skip}, async () => {
  assert.ok(!(await outcome({policies: foreignPolicy})).ok);
});
test('user-owned, readable policy naming two accounts => denied', {skip}, async () => {
  assert.ok(!(await outcome({policies: widePolicy})).ok);
});
test('user-owned, readable but empty policy list => denied', {skip}, async () => {
  assert.ok(!(await outcome({policies: []})).ok);
});
test('user-owned, readable test-account-only policy + exact account => accepted', {skip}, async () => {
  assert.ok((await outcome({policies: testPolicy})).ok);
});
test('inactive user token => denied even if everything else is exact', {skip}, async () => {
  assert.ok(!(await outcome({active: false, policies: testPolicy})).ok);
});
