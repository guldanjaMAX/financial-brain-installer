import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index.js';
import { createProductFixture } from './product-contract-fixture.mjs';

const faults = [
  () => Object.assign(new Error('synthetic database detail'), { code: 7429 }),
  () => Object.assign(new Error('synthetic database detail'), { code: '7429' }),
  () => new Error('D1 DB is overloaded'),
  () => new Error('D1_ERROR: database is busy'),
  () => Object.assign(new Error('D1_ERROR'), { cause: new Error('SQLITE_BUSY: database is locked') }),
];
const routes = [
  ['/api/bank-feed/status?update_selfcheck=1', undefined],
  ['/api/bank-feed/custody', undefined],
  ['/api/admin/brain/freshness', undefined],
  ['/api/admin/brain/sources', { mode: 'bounded' }],
];
for (const [path, body] of routes) test(`D1 busy is retryable on ${path}`, async t => {
  const f = await createProductFixture({ env: { BANK_FEED_ENABLED: 'true', BANK_FEED_PROVIDER: 'plaid',
    CLOUD_GOOGLE_ENABLED: '1', BANK_FEED_ENV: 'sandbox', BANK_FEED_CLIENT_ID: crypto.randomUUID(), BANK_FEED_SECRET: crypto.randomUUID() } });
  t.after(() => f.close());
  t.mock.method(Date, 'now', () => Date.parse('2026-12-05T19:00:00Z'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const request = (authorized = true) => new Request('https://brain.invalid' + path, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
      ...(authorized ? { 'X-Admin-Key': f.env.ADMIN_KEY } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const clean = await worker.fetch(request(), f.env, {});
  assert.equal(clean.status, 200, 'healthy route control reached');
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  for (const fault of faults) {
    let attempts = 0;
    const mock = t.mock.method(f.env.DB, 'prepare', sql => {
      // The supplemental storage-count fallback is an existing HTTP 200
      // contract. Reproduce the uncaught cloud-receipt read instead.
      if (path.endsWith('/freshness') && !sql.startsWith('WITH consent AS')) return prepare(sql);
      attempts++; throw fault();
    });
    const response = await worker.fetch(request(), f.env, {});
    assert.ok(attempts > 0, 'real D1 read decision reached');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '10');
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.deepEqual(await response.json(), { error: 'Your Brain database is busy. Try again shortly.', code: 'D1_BUSY' });
    const denied = await worker.fetch(request(false), f.env, {});
    assert.equal(denied.status, 401, 'authorization stays a 4xx decision');
    mock.mock.restore();
  }
  const recovered = await worker.fetch(request(), f.env, {});
  assert.equal(recovered.status, 200);
  const recoveredBody = await recovered.json(), cleanBody = await clean.json();
  if (path.endsWith('/sources')) {
    assert.ok(Number.isFinite(Date.parse(recoveredBody.as_of)));
    recoveredBody.as_of = cleanBody.as_of;
  }
  assert.deepEqual(recoveredBody, cleanBody, 'success body is unchanged');
});

test('an ordinary bank failure retains its generic 502 decision', async t => {
  const f = await createProductFixture({ env: { BANK_FEED_ENABLED: 'true', BANK_FEED_PROVIDER: 'plaid',
    CLOUD_GOOGLE_ENABLED: '1', BANK_FEED_ENV: 'sandbox', BANK_FEED_CLIENT_ID: crypto.randomUUID(), BANK_FEED_SECRET: crypto.randomUUID() } });
  t.after(() => f.close());
  t.mock.method(Date, 'now', () => Date.parse('2026-12-05T19:00:00Z'));
  let attempts = 0;
  t.mock.method(f.env.DB, 'prepare', () => { attempts++; throw new Error('synthetic unrelated failure'); });
  const response = await worker.fetch(new Request('https://brain.invalid/api/bank-feed/status?update_selfcheck=1', {
    headers: { 'X-Admin-Key': f.env.ADMIN_KEY },
  }), f.env, {});
  assert.ok(attempts > 0);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('Retry-After'), null);
});

test('an ambiguous bank outcome keeps its existing do-not-retry guidance even with a D1 busy cause', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  let attempts = 0;
  t.mock.method(f.env.DB, 'prepare', () => {
    attempts++;
    throw Object.assign(new Error('D1 DB is overloaded'), { code: 7429, outcome_unknown: true });
  });
  const response = await worker.fetch(new Request('https://brain.invalid/api/bank-feed/custody', {
    headers: { 'X-Admin-Key': f.env.ADMIN_KEY },
  }), f.env, {});
  assert.ok(attempts > 0, 'the real custody route reached its database read');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), null);
  const body = await response.json();
  assert.equal(body.outcome_unknown, true);
  assert.equal(body.retry_safe, false);
  assert.match(body.recovery, /Keep this page open/);
});

test('D1 busy mapping does not add automatic retry guidance to a source mutation', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  let attempts = 0;
  t.mock.method(f.env.DB, 'prepare', () => { attempts++; throw Object.assign(new Error('D1 DB is overloaded'), { code: 7429 }); });
  const response = await worker.fetch(new Request('https://brain.invalid/api/admin/brain/source-expectation', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': f.env.ADMIN_KEY },
    body: JSON.stringify({ source: 'fixture-source', expected_refresh_seconds: 86400 }),
  }), f.env, {});
  assert.ok(attempts > 0, 'the mutation reached its registered-source decision');
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('Retry-After'), null);
});
