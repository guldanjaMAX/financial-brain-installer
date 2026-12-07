import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runPasskeyRecovery } from '../operations/passkey-recovery.mjs';
import { selectCloudflareOAuthAccount } from '../operations/cloudflare-oauth-session.mjs';
const account = 'a'.repeat(32), db = '11111111-2222-4333-8444-555555555555';
const manifest = { brain: { worker_name: 'fixture-brain', domain: 'brain.invalid' }, infrastructure: { cloudflare: { account_id: account, d1_database_id: db, auth_profile: 'financial-brain-' + 'a'.repeat(24) } } };
let original, network = 0;
before(() => { original = globalThis.fetch; globalThis.fetch = async () => { network++; throw Error('offline'); }; });
after(() => { globalThis.fetch = original; assert.equal(network, 0); });
function fixture({ wrongAccount = false, badBinding = false, badRoute = false, missingReadback = false } = {}) {
  const calls = [], writes = [], shown = [];
  const deps = {
    withSession: async options => {
      calls.push('fresh_signin'); assert.equal(options.reauthorize, true); assert.equal(options.preflightMode, 'passkey-recovery');
      const selected = await selectCloudflareOAuthAccount([{ id: wrongAccount ? 'b'.repeat(32) : account, name: 'Fixture' }], { expectedAccountId: options.expectedAccountId });
      return options.action({ account: selected, token: Buffer.from('synthetic-token') });
    },
    controlRequest: async (path, token, options = {}) => {
      assert.ok(Buffer.isBuffer(token)); calls.push(path);
      if (path.endsWith('/settings')) return { bindings: [{ name: 'DB', type: 'd1', id: badBinding ? 'wrong' : db }] };
      if (path.includes('/workers/domains')) return [{ service: 'fixture-brain', hostname: badRoute ? 'wrong.invalid' : 'brain.invalid' }];
      if (path.endsWith('/query')) {
        if (/^SELECT r.instance AS/s.test(options.body.sql)) return [{ results: [{ installation: 'c'.repeat(32), generation: 1 }] }];
        if (/^SELECT ceremony_hash/.test(options.body.sql)) {
          if (missingReadback) return [{ results: [] }];
          const [ceremony_hash, installation, origin, prior_generation, challenge, created_at, expires_at] = writes[0].params;
          return [{ results: [{ ceremony_hash, installation, origin, prior_generation, challenge, created_at, expires_at }] }];
        }
        writes.push(options.body); return [{ success: true, meta: { changes: 1 }, results: [] }];
      }
      throw Error('unexpected control path');
    },
    presentCeremony: async url => { shown.push(url); return true; }, now: () => 1796122800000,
  };
  return { deps, calls, writes, shown };
}
test('wrong signed-in Cloudflare account reaches selection and cannot write recovery authority', async () => {
  const f = fixture({ wrongAccount: true });
  await assert.rejects(runPasskeyRecovery({ manifest }, f.deps), { code: 'CLOUDFLARE_ACCOUNT_BINDING_MISMATCH' });
  assert.deepEqual(f.calls, ['fresh_signin']); assert.equal(f.writes.length, 0); assert.equal(f.shown.length, 0);
});
for (const fault of ['badBinding', 'badRoute']) test(`${fault} cannot issue authority after exact-account proof`, async () => {
  const f = fixture({ [fault]: true });
  await assert.rejects(runPasskeyRecovery({ manifest }, f.deps), /recovery_target_mismatch/);
  assert.ok(f.calls.some(p => /workers/.test(p)), 'target decision reached'); assert.equal(f.writes.length, 0);
});
test('verified Worker route and DB issue a short-lived hash-only ceremony through control plane', async () => {
  const f = fixture(); const result = await runPasskeyRecovery({ manifest }, f.deps);
  assert.equal(result.authorized, true); assert.equal(f.writes.length, 1); assert.equal(f.shown.length, 1);
  const target = new URL(f.shown[0]); assert.equal(target.origin, 'https://brain.invalid');
  assert.equal(target.pathname, '/auth/recovery'); assert.equal(target.search, '');
  const capability = new URLSearchParams(target.hash.slice(1)).get('ceremony'); assert.ok(capability);
  assert.equal(JSON.stringify(f.writes).includes(capability), false, 'only its hash is durable');
  assert.ok(f.calls.every(p => p === 'fresh_signin' || p.startsWith('/accounts/' + account + '/')));
});
test('CLI recovery dispatch exists without admin-key lookup', async () => {
  const { cmdRecoverPasskey } = await import('../brain.mjs'); assert.equal(typeof cmdRecoverPasskey, 'function');
  const f = fixture(); let loaded = 0;
  const result = await cmdRecoverPasskey(['synthetic.manifest.json'], { loadManifest: () => { loaded++; return { m: manifest }; }, ...f.deps });
  assert.equal(loaded, 1); assert.equal(result.authorized, true); assert.equal(f.writes.length, 1);
});

for (const wrongAccount of [false, true]) test(`real named OAuth wrapper freshly reauthorizes, checks exact account and clears token (${wrongAccount ? 'wrong' : 'right'})`, async () => {
  const { cloudflareOAuthRequest } = await import('../operations/cloudflare-oauth-session.mjs');
  const f = fixture(), processCalls = [], apiCalls = [], tokens = [];
  const oauthOptions = {
    platformName: 'darwin', environment: { PATH: '/fixture/bin', HOME: process.env.HOME, BRAIN_NO_WRANGLER_LOGIN: '1' },
    processRunner: (_command, args) => {
      processCalls.push(args);
      return { status: 0, signal: null, error: null, stdout: args.includes('token') ? Buffer.from(JSON.stringify({ type: 'oauth', token: 'fixture-token-0123456789abcdef0123456789' })) : Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname.replace(/^\/client\/v4/, ''); apiCalls.push(path);
      let result;
      if (path === '/accounts') result = [{ id: wrongAccount ? 'b'.repeat(32) : account, name: 'Fixture' }];
      else if (path === '/accounts/' + account) result = { id: account, name: 'Fixture' };
      else result = await f.deps.controlRequest(path, Buffer.from('synthetic'), { body: options.body ? JSON.parse(options.body) : undefined });
      return new Response(JSON.stringify({ success: true, errors: [], messages: [], result,
        result_info: { page: 1, count: 1, total_count: 1, total_pages: 1 } }), { headers: { 'Content-Type': 'application/json' } });
    },
  };
  const deps = { ...f.deps, oauthOptions, presentCeremony: async url => {
    assert.ok(tokens.every(token => token.every(byte => byte === 0)), 'control token cleared before browser handoff');
    return f.deps.presentCeremony(url);
  }, controlRequest: (path, token, options) => {
    tokens.push(token); return cloudflareOAuthRequest(path, token, options);
  } }; delete deps.withSession;
  const run = runPasskeyRecovery({ manifest }, deps);
  if (wrongAccount) await assert.rejects(run, { code: 'CLOUDFLARE_ACCOUNT_BINDING_MISMATCH' }); else assert.equal((await run).authorized, true);
  assert.ok(processCalls.some(args => args.includes('create')), 'real named fresh sign-in decision reached with injected process');
  assert.ok(processCalls.some(args => args.includes('token')), 'real token capture path reached');
  assert.equal(apiCalls.filter(path => /vectorize|\/ai|\/r2/.test(path)).length, 0);
  assert.ok(tokens.every(token => token.every(byte => byte === 0)), 'captured token zeroed after control action');
  assert.equal(f.writes.length, wrongAccount ? 0 : 1);
});

test('browser handoff keeps the recovery capability out of process arguments', async () => {
  const { presentRecoveryCeremony } = await import('../operations/passkey-recovery.mjs');
  const { EventEmitter } = await import('node:events');
  let handler, listenHost, closed = 0, opened;
  const server = new EventEmitter();
  server.listen = (_port, host, ready) => { listenHost = host; queueMicrotask(ready); };
  server.address = () => ({ port: 53000 }); server.close = callback => { closed++; callback?.(); };
  const ceremonyUrl = 'https://brain.invalid/auth/recovery#ceremony=synthetic-ephemeral-proof';
  const response = { writeHead(status, headers) { this.status=status; this.headers=headers; }, end() {} };
  assert.equal(await presentRecoveryCeremony(ceremonyUrl, {
    createServer: fn => { handler=fn; return server; },
    openBrowser: url => { opened=url; handler({ method:'GET', url:'/', headers:{host:'127.0.0.1:53000',accept:'text/html','sec-fetch-site':'none','sec-fetch-mode':'navigate'} }, response); return true; },
  }), true);
  assert.equal(listenHost, '127.0.0.1'); assert.equal(opened, 'http://127.0.0.1:53000/');
  assert.equal(opened.includes('ceremony'), false); assert.equal(closed, 1);
  assert.equal(response.status, 302); assert.equal(response.headers.Location, ceremonyUrl);
  assert.equal(response.headers['Cache-Control'], 'no-store');
});

test('entry credential wrapper reaches recovery without any ambient Wrangler lookup', async () => {
  const { runCliCommandWithCredentialBoundary } = await import('../brain.mjs'); let reached=0, credentials=0;
  await runCliCommandWithCredentialBoundary('recover-passkey', () => { reached++; }, { withWranglerSession: () => { credentials++; throw Error('unexpected'); } });
  assert.equal(reached, 1); assert.equal(credentials, 0);
});

test('missing control-plane readback never opens an enrollment browser', async () => {
  const f = fixture({ missingReadback: true });
  await assert.rejects(runPasskeyRecovery({ manifest }, f.deps), /recovery_authorization_unconfirmed/);
  assert.equal(f.writes.length, 1, 'issuance write was actually attempted'); assert.equal(f.shown.length, 0);
});
