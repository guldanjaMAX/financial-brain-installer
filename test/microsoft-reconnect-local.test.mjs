import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { authorizeProvider, loadProviderCredentials, saveProviderCredentials, providerAccessToken,
  providerCredentialStatus, providerOAuthConfig, ProviderOAuthError } from '../connectors/provider-oauth.mjs';
import { providerAuthCode, providerResponseAuthCode } from '../worker/src/lib/provider-signin.js';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

globalThis.fetch = async () => assert.fail('unscripted network');
const NOW = Date.parse('2026-12-09T17:00:00Z');
function fixture(t, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ms-reconnect-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const storage = { home, backend: 'file', platform: 'linux', environment: {} };
  saveProviderCredentials('microsoft', { access_token: 'synthetic-old-access', refresh_token: 'synthetic-old-refresh',
    expires_at: NOW - 1, client_id: 'synthetic-client', scopes: providerOAuthConfig('microsoft').scopes,
    sync_states: { microsoft: { cursor: { retained: true } } }, ...extra }, storage);
  return storage;
}
function callback() {
  let handle, opened = 0;
  return {
    createServerImpl(handler) { handle = handler; return { on() {}, close() {},
      listen(_port, _host, ready) { queueMicrotask(ready); } }; },
    openImpl(url) {
      opened++;
      const auth = new URL(url), target = new URL(auth.searchParams.get('redirect_uri'));
      target.searchParams.set('state', auth.searchParams.get('state'));
      target.searchParams.set('code', 'synthetic-code');
      queueMicrotask(() => handle({ headers: { host: target.host }, url: target.pathname + target.search }, {
        writeHead(status) { assert.equal(status, 200); return this; }, end() {},
      }));
      return true;
    },
    count: () => opened,
  };
}

test('a rejected legacy refresh reaches fresh sign-in and retains the old cursor separately', async t => {
  const storage = fixture(t), browser = callback();
  let refreshes = 0, exchanges = 0, identities = 0;
  const saved = await authorizeProvider('microsoft', { clientId: 'synthetic-client', storage, now: NOW,
    timeoutMs: 250, ...browser, log() {}, fetchImpl: async (url, init) => {
      if (String(url).includes('/token')) {
        if (init.body.get('grant_type') === 'refresh_token') {
          refreshes++; return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        exchanges++;
        return Response.json({ access_token: 'synthetic-new-access', refresh_token: 'synthetic-new-refresh', expires_in: 3600 });
      }
      identities++;
      return init.headers.Authorization === 'Bearer synthetic-old-access'
        ? Response.json({}, { status: 401 }) : Response.json({ id: 'synthetic-account' });
    } });
  assert.equal(browser.count(), 1, 'fresh sign-in decision reached');
  assert.deepEqual([refreshes, exchanges, identities], [1, 1, 2]);
  assert.deepEqual(saved.sync_states, {});
  assert.deepEqual(saved.microsoft_binding.bindings.legacy.sync_states,
    { microsoft: { cursor: { retained: true } } });
  assert.equal(saved.oauth_refresh_fence, undefined);
});

test('invalid_grant is a sign-in receipt, with one attempted refresh and no cursor promotion', async t => {
  const storage = fixture(t, { provider_metadata: { microsoft_account_fingerprint: 'a'.repeat(64) } });
  const receipts = []; let attempts = 0, syncs = 0, saves = 0;
  await assert.rejects(runProviderConnector({ provider: 'microsoft', source: 'microsoft',
    now: () => new Date(NOW), base: 'https://fixture.invalid', adminKey: 'synthetic-only',
    resolveAccess: () => providerAccessToken('microsoft', { storage, now: NOW, fetchImpl: async () => {
      attempts++; return Response.json({ error: 'invalid_grant' }, { status: 400 });
    } }),
    loadState: () => ({ cursor: { retained: true } }), saveState() { saves++; },
    sync() { syncs++; assert.fail('no data call with a rejected grant'); },
    postReceipt: async (_base, _key, row) => receipts.push(row),
  }), error => error.supportCode === 'AUTH_EXPIRED');
  assert.equal(attempts, 1, 'provider rejection decision reached');
  assert.equal(syncs, 0); assert.equal(saves, 0);
  assert.equal(receipts.at(-1).issue_code, 'AUTH_EXPIRED');
  assert.equal(receipts.at(-1).provider_auth_code, 'invalid_grant');
  assert.equal(loadProviderCredentials('microsoft', storage).oauth_refresh_fence.providerAuthCode, 'invalid_grant');
});

test('saved connection without calendar consent stays connected and advertises reconnect', t => {
  const storage = fixture(t, { scopes: ['Mail.Read'] });
  const status = providerCredentialStatus('microsoft', storage);
  assert.equal(status.readable, true, 'saved credential was read');
  assert.equal(status.connected, true);
  assert.equal(status.code, 'reconsent_required');
  assert.equal(status.reconnect_required, true);
});

test('only recorded scope arrays lacking calendar access advertise reconsent', t => {
  for (const scopes of [undefined, null, 'Mail.Read', ['Calendars.Read'], ['calendars.read'],
    ['https://graph.microsoft.com/calendars.read'], ['https://graph.microsoft.com/Calendars.Read']]) {
    const status = providerCredentialStatus('microsoft', fixture(t, { scopes }));
    assert.equal(status.readable, true, 'saved credential reached the scope decision');
    assert.equal(status.connected, true);
    assert.equal(status.code, undefined);
    assert.equal(status.reconnect_required, undefined);
  }
  for (const scopes of [[], ['Mail.Read'], ['NotCalendars.Read'], ['Calendars.ReadWrite']]) {
    const status = providerCredentialStatus('microsoft', fixture(t, { scopes }));
    assert.equal(status.readable, true, 'recorded scopes reached the reconsent decision');
    assert.equal(status.connected, true);
    assert.equal(status.code, 'reconsent_required');
    assert.equal(status.reconnect_required, true);
  }
});

for (const code of ['refresh_outcome_unknown', 'refresh_persistence_unverified']) {
  test(`${code} keeps its specific diagnostic instead of a dead-grant stamp`, () => {
    const error = new ProviderOAuthError('microsoft', 'refresh', 'synthetic renewal uncertainty', { code });
    assert.equal(error.code, code, 'the production error constructor classified the requested code');
    assert.equal(error.supportCode, undefined);
  });
}

test('a retained uncertain fence is read without attempting refresh or claiming a dead grant', async t => {
  const storage = fixture(t, { oauth_refresh_fence: { state: 'verification_required' } });
  let attempts = 0;
  await assert.rejects(providerAccessToken('microsoft', { storage, now: NOW, fetchImpl: async () => {
    attempts++; assert.fail('an uncertain retained fence cannot spend a refresh grant');
  } }), error => {
    assert.equal(error.code, 'refresh_outcome_unknown', 'the stored fence decision was reached');
    assert.equal(error.supportCode, undefined);
    return true;
  });
  assert.equal(attempts, 0);
  assert.equal(loadProviderCredentials('microsoft', storage).oauth_refresh_fence.state, 'verification_required');
});

test('throttling, invalid clients and temporary outages never classify as dead grants', () => {
  let classified = 0;
  for (const [code, status] of [['invalid_client', 400], ['temporarily_unavailable', 400],
    ['invalid_grant', 429], ['invalid_grant', 503]]) {
    classified++;
    assert.equal(providerResponseAuthCode('microsoft', { error: code }, status), null);
    const error = new ProviderOAuthError('microsoft', 'refresh', 'synthetic provider failure', { code, status });
    assert.equal(providerAuthCode(error, 'microsoft'), null);
    assert.equal(error.supportCode, undefined);
  }
  assert.equal(classified, 4, 'all requested production classifier decisions were exercised');
});

test('a recoverable timeout fence offers its guarded retry instead of sign-in', t => {
  const storage = fixture(t, { oauth_refresh_fence: { state: 'outcome_unknown', microsoft_timeout_retry: 1,
    token_fingerprint: createHash('sha256').update('microsoft-refresh-v1:synthetic-old-refresh').digest('hex') } });
  const status = providerCredentialStatus('microsoft', storage);
  assert.equal(status.readable, true, 'the retained fence decision was reached');
  assert.equal(status.code, 'refresh_retry_pending');
  assert.equal(status.reconnect_required, false);
});

test('a network failure before renewal stays a retry, and cannot launch sign-in', async t => {
  const storage = fixture(t), browser = callback(); let attempts = 0;
  await assert.rejects(authorizeProvider('microsoft', { clientId: 'synthetic-client', storage,
    now: NOW, ...browser, timeoutMs: 250, log() {}, fetchImpl: async url => {
      attempts++;
      if (!String(url).includes('/token')) return Response.json({}, { status: 401 });
      throw Object.assign(new Error('synthetic network failure'), { code: 'ENOTFOUND' });
    } }), error => error.supportCode === 'NETWORK_UNREACHABLE');
  assert.equal(attempts, 2, 'identity read and renewal attempt reached');
  assert.equal(browser.count(), 0);
  assert.equal(loadProviderCredentials('microsoft', storage).oauth_refresh_fence, undefined);
});

test('the daily runner records a sign-in action without advancing freshness', async () => {
  let attempted = 0;
  const receipts = [];
  const result = await runDailyRefresh({
    plan: { ready: true, enabled: true, identity: { id: 'synthetic-reconnect' },
      manifest_path: '/fixtures/brain.manifest.json', manifest_content_hash: 'synthetic', source_plan_hash: 'synthetic',
      sources: [{ key: 'microsoft', run_key: 'microsoft', source_names: ['microsoft'],
        class: 'machine-pull', owner: 'daily-task', status: 'ready' }] },
    now: () => new Date(NOW), lockNow: () => 0,
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    readFreshness: async () => ({}), readCheckpoint: () => null,
    runSource: async () => { attempted++; throw new ProviderOAuthError('microsoft', 'refresh', 'synthetic rejection',
      { code: 'invalid_grant', status: 400 }); },
    writeReceipt: row => receipts.push(row),
  });
  assert.equal(attempted, 1, 'the real daily source decision reached the attempted refresh');
  const row = receipts.find(row => row.kind === 'daily_refresh_source' && row.source === 'microsoft');
  assert.equal(row.issue_code, 'AUTH_EXPIRED');
  assert.equal(row.freshness_advanced, false);
  assert.match(JSON.stringify(result), /needs you to reconnect your account/);
});
