import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { splitStatements } from '../../brain.mjs';

// This is a required native gate, never a silent skip when Miniflare/workerd
// is absent. It dispatches the actual scheduled() with real D1 and native fetch.
test('SimpleFIN scheduled ledger import and both redirect fixes run inside Miniflare', { timeout: 120_000 }, async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const entry = fileURLToPath(new URL('./fixtures/simplefin/cloud-runtime.js', import.meta.url));
  const bundle = await build({ entryPoints:[entry], bundle:true, write:false, format:'esm', platform:'browser', target:'es2022', keepNames:true });
  const now = '2026-12-04T15:00:00.000Z';
  let pulls = 0, exchanges = 0, controls = 0, unexpectedOutbound = 0, amount = '-1.25', status = 200;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text,
    // The default cf metadata lookup is a network request, even with fake egress.
    cf: false, host: '127.0.0.1', port: 0,
    compatibilityDate: '2026-01-01', d1Databases: ['DB'],
    bindings: { STORAGE: 'd1', ADMIN_KEY: 'fixture-admin',
      SESSION_SIGNING_KEY: 'fixture-session-signing-key-0123456789',
      BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BANK_FEED_WRAPPING_KEY_V2: 'v2.' + 'A'.repeat(43),
      CLOUD_GOOGLE_ENABLED: '1', GOOGLE_OAUTH_OBSERVABILITY_REVIEWED: '1',
      GOOGLE_CLIENT_ID: 'fixture-web-client', GOOGLE_CLIENT_SECRET: 'fixture-client-secret',
      GOOGLE_TOKEN_SEAL_KEY: Buffer.alloc(32, 7).toString('base64'),
      GOOGLE_OAUTH_REDIRECT_URI: 'https://brain.invalid/api/oauth/google/callback' },
    outboundService: async request => {
      const url = new URL(request.url);
      if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
        exchanges++;
        assert.equal(request.method, 'POST');
        return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer',
          expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly' });
      }
      if (url.hostname === 'financialbrain.ai') return Response.json({ schema_version: 2, release_state: 'held',
        available: false, release: null, published_at: null, update_url: 'https://financialbrain.ai/update',
        installer: null, runtime_identity: null, changes: [], held_reason: 'Synthetic native gate.',
        proof: { archive_release_gate: 'not_passed', automated_release_suite: 'pending', live_client_acceptance: 'required' } });
      if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/about') {
        return Response.json({ user: { permissionId: 'fixture-drive-user' } });
      }
      if (url.hostname !== 'bridge.invalid') unexpectedOutbound++;
      assert.equal(url.hostname, 'bridge.invalid', 'all outbound traffic must reach the fake provider');
      if (url.pathname === '/control') { controls++; return Response.json({ fixture: true }); }
      if (url.pathname === '/claim') {
        assert.equal(request.method, 'POST');
        return new Response('https://synthetic:synthetic@bridge.invalid/access');
      }
      assert.equal(url.pathname, '/access/accounts');
      assert.equal(request.method, 'GET');
      assert.equal(url.username + url.password, '');
      assert.ok(request.headers.get('Authorization')?.startsWith('Basic '));
      pulls++;
      if (status !== 200) return new Response(null, { status,
        ...(status === 307 ? { headers: { Location: 'https://redirect.invalid/never' } } : {}) });
      const start = Number(url.searchParams.get('start-date')), end = Number(url.searchParams.get('end-date'));
      assert.ok(start < end, 'real start-date and exclusive end-date windows reached native fetch');
      const posted = Date.parse(now) / 1000 - 3600;
      return Response.json({ errlist: [], accounts: [{ id: 'fixture-account', name: 'Checking 1234', currency: 'USD',
        balance: '10.00', 'balance-date': Date.parse(now) / 1000,
        transactions: posted >= start && posted < end ? [{ id: 'daily-transaction', posted, amount }] : [] }] });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const nativeWorker = await mf.getWorker();
  const scheduled = async time => {
    const result = await nativeWorker.scheduled({ scheduledTime: new Date(time), cron: '* * * * *' });
    assert.equal(result.outcome, 'ok');
  };
  const migrations = readdirSync(new URL('../../migrations/d1/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
  for (const file of migrations) {
    const statements = splitStatements(readFileSync(new URL(`../../migrations/d1/${file}`, import.meta.url), 'utf8'));
    if (statements.length) await db.batch(statements.map(sql => db.prepare(sql)));
  }
  const schema = Math.max(...migrations.map(f => Number.parseInt(f, 10)));
  await db.prepare(`INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,ring)
    VALUES(1,'fixture','0.0.0-test',?,0,?,'test')`).bind(schema, now).run();
  const call = async (path, options) => {
    const response = await mf.dispatchFetch('https://brain.invalid' + path, options);
    assert.equal(response.status, 200, 'the native fixture reached the product decision');
    return response.json();
  };
  assert.equal((await call('/fixture/egress')).intercepted, true);
  assert.equal(controls, 1, 'native manual fetch reached the fake outbound service before any provider host');
  assert.equal((await call('/fixture/google')).connected, true);
  assert.equal(exchanges, 1, 'native PKCE exchange reached the provider exactly once');
  assert.equal((await call('/fixture/update')).status, 'release_held', 'native update fetch completed');
  assert.equal((await call('/fixture/prepare')).prepared, true);
  const before = pulls;
  amount = '-1.75';
  await scheduled(now);
  assert.equal(pulls, before + 1, 'actual scheduled() reached native provider fetch');
  const ledger = () => db.prepare('SELECT txn_uid,raw_amount_minor FROM fin_transactions WHERE removed_at IS NULL').all();
  const first = (await ledger()).results;
  assert.equal(first.length, 1);
  assert.equal(first[0].raw_amount_minor, -175, 'scheduled correction went through the shared import engine');
  const health = async () => db.prepare('SELECT last_cloud_success_at,last_cloud_error_code FROM bank_feed_health').first();
  assert.equal((await health()).last_cloud_success_at, now, 'only the scheduled pull certifies cloud success');
  await call('/fixture/clock?now=2026-12-04T15:30:00Z');
  assert.equal((await call('/api/bank-feed/sync', { method: 'POST', headers: { 'X-Admin-Key': 'fixture-admin',
    'Content-Type': 'application/json' }, body: JSON.stringify({ daily: true }) })).ran, 1);
  assert.deepEqual((await ledger()).results, first, 'PC wake replay does not duplicate the cloud import');
  assert.equal((await health()).last_cloud_success_at, now, 'a computer wake cannot relabel the receipt');
  for (const [code, day] of [[429, '05'], [307, '06'], [401, '07']]) {
    status = code;
    await call(`/fixture/clock?now=2026-12-${day}T16:00:00Z`);
    await scheduled(`2026-12-${day}T16:00:00Z`);
    assert.equal(pulls, before + 3 + Number(day) - 5, 'one request per scheduled error decision, no redirect following');
    assert.deepEqual((await ledger()).results, first, 'failed reads keep ledger figures unchanged');
    const latest = await db.prepare('SELECT last_error_code FROM bank_feed_health').first();
    assert.equal(latest.last_error_code, code === 429 ? 'simplefin_rate_limited' : code === 401 ? 'simplefin_login_required' : 'BANK_SYNC_FAILED');
    assert.equal((await health()).last_cloud_error_code, code === 429 ? 'simplefin_rate_limited' : code === 401 ? 'simplefin_login_required' : 'simplefin_pull_refused');
  }
  assert.equal(unexpectedOutbound, 0, 'a swallowed redirect error cannot hide a request to the redirect destination');
});
