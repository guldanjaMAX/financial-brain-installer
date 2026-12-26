import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';

test('bank sign-in returns to a bounded bank intent only after owner verification', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-01T00:00:00Z')});
  const f = await createProductFixture();
  t.after(() => f.close());
  const visit = async (query, Cookie = '') => {
    const mark = f.seen.sql.length;
    const request = new Request('https://brain.invalid/app/connect/bank' + query, {headers:{Cookie,Accept:'text/html'}});
    const response = await f.worker.fetch(request,f.env,{});
    const reads = f.seen.sql.slice(mark);
    assert.ok(reads.length && reads.every(sql => /^\s*(SELECT|WITH)/i.test(sql)));
    if (Cookie) assert.ok(reads.some(sql => /FROM owner_passkeys/i.test(sql)));
    return response;
  };
  const owner = (await f.ownerHeaders()).Cookie;
  const ordinary = '?mode=replace&item_ref=one';
  f.raw('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT, checksum TEXT)');
  assert.equal((await visit(ordinary)).status,401);
  for (const query of ['','?add=1']) {
    const page = await visit(query);
    assert.equal(page.status,401,'an older installation keeps its page');
    assert.equal(page.headers.get('Set-Cookie'),null);
  }
  f.raw("INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES(-1,'installer_0001_attempts',1,'other')");
  assert.equal((await visit(ordinary)).status,401);
  const fake = owner+'; __Host-brain-bank-return=mode%3Dreplace';
  assert.equal((await visit('',fake)).headers.get('Location'),null);
  f.raw("UPDATE schema_migrations SET checksum='7de7b01371711747' WHERE version=-1");
  for (const query of ['?mode=reauthorise&item_ref=one','?mode=replace&item_ref=two&operation_ref=op',
      '?oauth_state_id=state-1','?add=1']) {
    const first = await visit(query + '&next=https://elsewhere.invalid&code=untrusted');
    assert.equal(first.status,303);
    assert.equal(first.headers.get('Location'),'/app?then=connect-bank');
    assert.equal(first.headers.get('Cache-Control'),'private, no-store');
    assert.equal(first.headers.get('Referrer-Policy'),'no-referrer');
    const cookie = first.headers.get('Set-Cookie');
    const lifetime = Number(/; Max-Age=(\d+)$/.exec(cookie)?.[1]);
    const expires = Date.now() + lifetime * 1000;
    t.mock.timers.tick(20 * 60 * 1000);
    assert.ok(Date.now() < expires, 'the bank step survives a 20-minute sign-in');
    assert.match(cookie, /^__Host-brain-bank-return=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/);
    assert.doesNotMatch(cookie,/elsewhere|untrusted/);
    const returned = await visit('',owner+'; '+cookie.split(';')[0]);
    assert.equal(returned.status,303);
    assert.equal(returned.headers.get('Location'),'/app/connect/bank'+query);
    assert.match(returned.headers.get('Set-Cookie'),/Max-Age=0/);
  }
  for (const query of ['?add=0', '?add=1&add=1', '?add=01', '?add=1&mode=other']) {
    const rejected = await visit(query);
    assert.equal(rejected.status, 303);
    assert.equal(rejected.headers.get('Location'), '/app?then=connect-bank');
    assert.match(rejected.headers.get('Set-Cookie'), /Max-Age=0/);
  }
  const malformed = await visit('?mode=other&item_ref=a&item_ref=b&operation_ref='+'x'.repeat(257));
  assert.equal(malformed.headers.get('Location'),'/app?then=connect-bank');
  assert.match(malformed.headers.get('Set-Cookie'),/Max-Age=0/);
  const name = malformed.headers.get('Set-Cookie').split('=')[0];
  for (const value of ['%zz',encodeURIComponent('next=//elsewhere.invalid&mode=other')]) {
    const res = await visit('',owner+'; '+name+'='+value);
    assert.equal(res.headers.get('Location'),'/app/connect/bank');
    assert.match(res.headers.get('Set-Cookie'),/Max-Age=0/);
  }
  f.raw("INSERT INTO grants (grant_id,display_name,capabilities,created_at,created_by) VALUES ('unit','Guest','[\"ask\"]',1,'Owner')");
  const guest = (await f.ownerHeaders({grantId:'unit'})).Cookie;
  const denied = await visit('?mode=replace&item_ref=one',guest);
  assert.equal(denied.status,403);
  assert.equal(denied.headers.get('Location'),null);
});

test('sign-out immediately clears a pending bank step along with the session', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-10-01T00:00:00Z')});
  const f = await createProductFixture();
  t.after(() => f.close());
  const headers = await f.ownerHeaders();
  const Cookie = headers.Cookie + '; __Host-brain-bank-return=add%3D1';
  for (const path of ['/api/app/signout', '/api/app/signout-all']) {
    const response = await f.post(path, {}, {...headers, Cookie});
    assert.equal(response.status, 200);
    assert.equal((await response.json())[path.endsWith('-all') ? 'signed_out_everywhere' : 'signed_out'], true);
    const cleared = response.headers.getSetCookie();
    assert.ok(cleared.some(value => /^brain_session=; .*Max-Age=0/.test(value)));
    assert.ok(cleared.includes('__Host-brain-bank-return=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0'));
  }
});
