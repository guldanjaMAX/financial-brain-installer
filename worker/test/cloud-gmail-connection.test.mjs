import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { splitStatements } from '../../brain.mjs';
import { mintSessionCookie } from '../src/lib/sessions.js';
import { handleGoogleConsent, readGoogleCloudToken } from '../src/lib/google-consent.js';
import * as gmail from '../src/lib/cloud-gmail-reader.js';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const BASE = 'https://brain.invalid';
const PREFIX = '/api/oauth/google';
const scopes = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/drive.readonly'].join(' ');
const id = 'fixture1';
const mail = () => Response.json({ id, payload: { mimeType: 'text/plain', body: { data: Buffer.from('Synthetic readable body.').toString('base64url') } } });

async function fixture(t) {
  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected ambient transport'); });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const name of readdirSync(new URL('../../migrations/d1/', import.meta.url)).filter(x => x.endsWith('.sql')).sort()) {
    for (const sql of splitStatements(readFileSync(new URL(`../../migrations/d1/${name}`, import.meta.url), 'utf8'))) db.exec(sql);
  }
  db.exec(`INSERT INTO install_state (id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0-test','2026-01-01');
    INSERT INTO owner_passkeys (credential_id,public_key_jwk,alg,sign_count,nickname,created_at,grant_id,document_grant_id)
    VALUES ('fixture-owner','{}',-7,0,'Owner',1,NULL,NULL);`);
  db.function('unixepoch', { varargs: true }, () => clock / 1000);
  const sqlCalls = [];
  const statement = (sql, args = []) => ({
    sql, args,
    bind: (...next) => statement(sql, next),
    first: async () => { sqlCalls.push(sql); return db.prepare(sql).get(...args) ?? null; },
    all: async () => { sqlCalls.push(sql); return { results: db.prepare(sql).all(...args) }; },
    run: async () => { sqlCalls.push(sql); return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
  });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async statements => {
    db.exec('BEGIN');
    try {
      const results = statements.map(({ sql, args }) => {
        sqlCalls.push(sql);
        const results = db.prepare(sql).all(...args);
        return { results, meta: { changes: db.prepare('SELECT changes() AS n').get().n } };
      });
      db.exec('COMMIT'); return results;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } }, SESSION_SIGNING_KEY: randomBytes(32).toString('hex'),
    GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: randomBytes(24).toString('hex'),
    GOOGLE_TOKEN_SEAL_KEY: randomBytes(32).toString('base64'),
    GOOGLE_OAUTH_REDIRECT_URI: `${BASE}${PREFIX}/callback`, CLOUD_GOOGLE_ENABLED: '1',
    GOOGLE_OAUTH_OBSERVABILITY_REVIEWED: '1' };
  const access = randomBytes(24).toString('hex'), refresh = randomBytes(24).toString('hex');
  const owner = { 'X-Brain-App': '1', Cookie: (await mintSessionCookie(env, 1, { grantId: null, credentialId: 'fixture-owner' })).split(';')[0] };
  const route = async (path, options = {}, fetchImpl) => {
    const request = new Request(`${BASE}${PREFIX}${path}`, options);
    return handleGoogleConsent(env, request, new URL(request.url), new URL(request.url).pathname, { fetchImpl });
  };
  const started = await route('/start', { method: 'POST', headers: owner });
  assert.equal(started.status, 200);
  const state = new URL((await started.json()).authorization_url).searchParams.get('state');
  let exchanges = 0;
  await route(`/callback?state=${state}&code=fixture-code`, { headers: { Cookie: started.headers.get('Set-Cookie').split(';')[0] } }, async url => {
    if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
    exchanges++;
    return Response.json({ access_token: access, refresh_token: refresh, scope: scopes, token_type: 'Bearer', expires_in: 3600 });
  });
  assert.equal(exchanges, 1, 'green control: real consent exchange reached');
  assert.ok((await readGoogleCloudToken(env))?.access_token === access, 'sealed consent token is readable internally');
  return { db, env, owner, route, access, refresh, sqlCalls, advance: ms => { clock += ms; } };
}

test('reader consumes the sealed consent token without a plaintext token argument', async t => {
  const f = await fixture(t);
  let calls = 0;
  const transport = async (url, options) => {
    calls++;
    assert.equal(new URL(url).origin, 'https://gmail.googleapis.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization === `Bearer ${f.access}`, true, 'authenticated with sealed token');
    return mail();
  };
  assert.equal((await gmail.readMessage(id, { accessToken: f.access, transport })).outcome, 'ok', 'green control: real reader path works');
  const result = await gmail.readMessage(id, { env: f.env, transport });
  assert.equal(result.outcome, 'ok');
  assert.equal(calls, 2);
});

const renewedGrant = (access, extra = {}) => Response.json({ access_token: access, token_type: 'Bearer', expires_in: 3600, ...extra });
const expire = f => f.advance(3_600_001);
const history = (...ids) => Response.json({ historyId: '9007199254740993124', history: ids.length ? [{ messagesAdded: ids.map(id => ({ message: { id } })) }] : [] });
const run = (f, transport, input = {}) => gmail.readMailboxChanges({ cursor: '9007199254740993123', ...input }, { env: f.env, transport });
const stored = f => f.db.prepare('SELECT token_sealed FROM google_cloud_connections').get()?.token_sealed;

test('expired token refreshes once, seals rotation and authenticates the Gmail read', async t => {
  const f = await fixture(t); expire(f);
  const access = randomBytes(24).toString('hex'), refresh = randomBytes(24).toString('hex');
  const before = stored(f), calls = [], logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
  const transport = async (url, options) => {
    calls.push(new URL(url).pathname);
    if (new URL(url).origin === 'https://oauth2.googleapis.com') {
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'manual');
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token') === f.refresh, true);
      return renewedGrant(access, { refresh_token: refresh, scope: scopes });
    }
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization === `Bearer ${access}`, true);
    return mail();
  };
  assert.equal((await gmail.readMessage(id, { env: f.env, accessToken: 'ignored', transport })).outcome, 'ok');
  assert.equal((await gmail.readMessage(id, { env: f.env, transport })).outcome, 'ok');
  assert.equal(calls.filter(x => x === '/token').length, 1);
  assert.equal(calls.length, 3);
  assert.notEqual(stored(f), before);
  const saved = await readGoogleCloudToken(f.env);
  assert.equal(saved.access_token === access && saved.refresh_token === refresh, true);
  assert.equal([access, refresh, f.access, f.refresh].some(value => stored(f).includes(value)), false);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM google_cloud_refresh_leases').get().n, 0);
  assert.ok(f.sqlCalls.some(sql => sql.includes('commit_boundary_guard')), 'refresh reached the real write gate');
  assert.equal(logs.length, 0, 'no content or credentials enter logs');
});

test('401 forces one refresh and retries Gmail once, retaining an omitted refresh token', async t => {
  const f = await fixture(t), access = randomBytes(24).toString('hex');
  let reads = 0, refreshes = 0;
  const transport = async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') { refreshes++; return renewedGrant(access); }
    reads++;
    if (reads === 1) return new Response(null, { status: 401 });
    assert.equal(options.headers.Authorization === `Bearer ${access}`, true);
    return mail();
  };
  assert.equal((await gmail.readMessage(id, { env: f.env, transport })).outcome, 'ok');
  assert.equal(reads, 2); assert.equal(refreshes, 1);
  assert.equal((await readGoogleCloudToken(f.env)).refresh_token === f.refresh, true);
  reads = 0; refreshes = 0;
  const result = await gmail.readMessage(id, { env: f.env, transport: async url => {
    if (url === 'https://oauth2.googleapis.com/token') { refreshes++; return renewedGrant(randomBytes(24).toString('hex')); }
    reads++; return new Response(null, { status: 401 });
  } });
  assert.equal(result.code, 'TokenExpired');
  assert.equal(reads, 2); assert.equal(refreshes, 1, 'no unbounded auth retry');
});

test('concurrent isolates share a durable refresh lease and only one exchanges', async t => {
  const f = await fixture(t); expire(f);
  let enter, finish, exchanges = 0, reads = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const resume = new Promise(resolve => { finish = resolve; });
  const transport = async url => {
    if (url === 'https://oauth2.googleapis.com/token') { exchanges++; enter(); await resume; return renewedGrant(randomBytes(24).toString('hex')); }
    reads++; return mail();
  };
  const first = gmail.readMessage(id, { env: f.env, transport });
  await entered;
  const second = await gmail.readMessage(id, { env: { ...f.env }, transport });
  assert.equal(second.code, 'Retryable'); assert.equal(second.reason, 'refresh_in_progress');
  assert.equal(exchanges, 1); assert.equal(reads, 0);
  finish(); assert.equal((await first).outcome, 'ok');
  assert.equal(reads, 1);
});

test('revoked consent clears the sealed credential and stops subsequent provider retries', async t => {
  const f = await fixture(t); expire(f);
  let calls = 0;
  const transport = async url => { calls++; assert.equal(url, 'https://oauth2.googleapis.com/token'); return Response.json({ error: 'invalid_grant', error_description: f.refresh }, { status: 400 }); };
  const before = stored(f); assert.ok(before, 'green control: connected before revocation');
  const result = await run(f, transport);
  assert.deepEqual(result, { code: 'TokenExpired', reason: 'needs_sign_in', providerAuthCode: 'invalid_grant' });
  assert.equal(calls, 1); assert.equal(stored(f), null);
  assert.deepEqual(await run(f, transport), result); assert.equal(calls, 1);
  assert.equal((await (await f.route('/status', { headers: f.owner })).json()).connected, false);
  assert.equal(Object.hasOwn(result, 'nextCursor'), false);
});

test('disconnect, a new consent start, or gate closure fences a refresh already in flight', async t => {
  for (const action of ['disconnect', 'new_start', 'gate', 'epoch', 'deployment']) {
    const f = await fixture(t); expire(f);
    const before = stored(f); let exchanges = 0, reads = 0;
    const result = await gmail.readMessage(id, { env: f.env, transport: async url => {
      if (url !== 'https://oauth2.googleapis.com/token') { reads++; return mail(); }
      exchanges++;
      if (action === 'disconnect') assert.equal((await f.route('/disconnect', { method: 'POST', headers: f.owner })).status, 200);
      if (action === 'new_start') assert.equal((await f.route('/start', { method: 'POST', headers: f.owner })).status, 200);
      if (action === 'gate') f.db.exec("UPDATE write_barrier SET state='paused'");
      if (action === 'epoch') f.db.exec('UPDATE write_barrier SET epoch=epoch+1');
      if (action === 'deployment') f.env.VECTOR_DRAIN_MODE = 'paused-for-upgrade';
      return renewedGrant(randomBytes(24).toString('hex'));
    } });
    assert.equal(exchanges, 1, 'refresh decision reached before mutation');
    assert.equal(reads, 0); assert.equal(result.code, 'Retryable');
    assert.equal(stored(f), action === 'disconnect' ? undefined : before);
  }
});

test('history produces read, skipped and not_read outcomes; partial window cannot advance', async t => {
  const f = await fixture(t); let calls = 0;
  const result = await run(f, async url => {
    calls++; const path = new URL(url).pathname;
    if (path.endsWith('/history')) { assert.equal(new URL(url).searchParams.get('startHistoryId'), '9007199254740993123'); return history(id, 'deleted', 'broken'); }
    if (path.endsWith('/deleted')) return new Response(null, { status: 404 });
    if (path.endsWith('/broken')) return new Response(null, { status: 503 });
    return mail();
  });
  assert.equal(calls, 4, 'all three item decisions reached');
  assert.deepEqual(result.counts, { read: 1, skipped: 1, not_read: 1 });
  assert.deepEqual(result.outcomes.map(x => x.outcome), ['read', 'skipped', 'not_read']);
  assert.equal(result.outcomes[2].reason, 'provider_unavailable');
  assert.equal(Object.hasOwn(result, 'nextCursor'), false);
  calls = 0;
  const complete = await run(f, async url => { calls++; return new URL(url).pathname.endsWith('/history') ? history(id) : mail(); });
  assert.equal(calls, 2); assert.equal(complete.nextCursor, '9007199254740993124');
  assert.deepEqual(complete.counts, { read: 1, skipped: 0, not_read: 0 });
});

test('unreadable bodies, attachments and the message limit remain explicit gaps', async t => {
  const f = await fixture(t); let calls = 0;
  const result = await run(f, async url => {
    calls++;
    if (new URL(url).pathname.endsWith('/history')) return history(id, 'deferred');
    return Response.json({ id, payload: { parts: [{ filename: 'fixture.bin', body: { attachmentId: 'fixture-attachment', size: 42 } }] } });
  }, { maxMessages: 1 });
  assert.equal(calls, 2);
  assert.deepEqual(result.counts, { read: 0, skipped: 0, not_read: 2 });
  assert.equal(result.outcomes[0].reason, 'no_readable_body');
  assert.equal(result.outcomes[0].partial_flags.attachments_omitted_count, 1);
  assert.equal(result.outcomes[1].reason, 'message_limit');
  assert.equal(Object.hasOwn(result, 'nextCursor'), false);
});

test('refresh quota, redirect, scope escalation and malformed grants never replace the saved credential', async t => {
  for (const kind of ['quota', 'redirect', 'write_scope', 'malformed', 'oversize', 'server']) {
    const f = await fixture(t); expire(f); const before = stored(f); let calls = 0;
    const result = await run(f, async (url, options) => {
      calls++; assert.equal(url, 'https://oauth2.googleapis.com/token'); assert.equal(options.redirect, 'manual');
      if (kind === 'quota') return new Response(null, { status: 429, headers: { 'Retry-After': '17' } });
      if (kind === 'redirect') return Response.redirect('https://redirect.invalid/', 302);
      if (kind === 'write_scope') return renewedGrant(randomBytes(24).toString('hex'), { scope: 'https://mail.google.com/' });
      if (kind === 'oversize') return new Response(' '.repeat(32_769));
      if (kind === 'server') return new Response(null, { status: 503 });
      return Response.json({ access_token: 'fixture', expires_in: 3600 });
    });
    assert.equal(calls, 1); assert.equal(result.code, kind === 'quota' ? 'RateLimited' : 'Retryable');
    if (kind === 'quota') assert.equal(result.retryAfter, '17');
    assert.equal(Object.hasOwn(result, 'nextCursor'), false);
    assert.equal(stored(f), before);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM google_cloud_refresh_leases').get().n, 0);
  }
});

test('refresh deadline includes a stalled response body and releases the lease', async t => {
  const f = await fixture(t); expire(f);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enter, signal, calls = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = run(f, async (_url, options) => {
    calls++; signal = options.signal;
    return new Response(new ReadableStream({ pull() { enter(); return new Promise(() => {}); } }));
  });
  await entered; assert.equal(signal.aborted, false);
  t.mock.timers.tick(15_000);
  const result = await pending;
  assert.equal(calls, 1); assert.equal(signal.aborted, true);
  assert.equal(result.code, 'Retryable'); assert.equal(Object.hasOwn(result, 'nextCursor'), false);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM google_cloud_refresh_leases').get().n, 0);
});

test('cloud migrations keep a unique contiguous append-only version sequence', () => {
  const versions = readdirSync(new URL('../../migrations/d1/', import.meta.url)).filter(x => /^\d{4}_.+\.sql$/.test(x))
    .map(x => Number(x.slice(0, 4))).sort((a, b) => a - b);
  assert.ok(versions.length > 71, 'green control: cloud schema additions were inspected');
  assert.equal(new Set(versions).size, versions.length, 'each migration version has exactly one identity');
  assert.deepEqual(versions, Array.from({ length: versions.length }, (_, i) => i + 1));
});

test('recovered Google cloud connection needs a fresh sign-in', async t => {
  const f = await fixture(t);
  const { recoveryExportTables, V048_RECOVERY_DURABLE_TABLES } = await import('../../operations/cloudflare-recovery-adapter.mjs');
  const connection = 'google_cloud_connections', lease = 'google_cloud_refresh_leases';
  for (const version of [48, 72, 73, 74, 75]) {
    assert.equal(recoveryExportTables([{ version }]).includes(connection), false);
    assert.equal(recoveryExportTables([{ version }]).includes(lease), false);
  }
  assert.equal(V048_RECOVERY_DURABLE_TABLES.includes(connection), false);
  const selected = recoveryExportTables([{ version: 75 }]);
  assert.ok(selected.includes('documents'));
  const target = new DatabaseSync(':memory:'); t.after(() => target.close());
  target.exec(readFileSync(new URL('../../migrations/d1/0074_google_cloud_consent.sql', import.meta.url), 'utf8'));
  target.exec(readFileSync(new URL('../../migrations/d1/0075_google_cloud_refresh.sql', import.meta.url), 'utf8'));
  f.db.prepare('INSERT INTO google_cloud_refresh_leases VALUES (?,?,?)').run('primary', 'opaque-lease', NOW + 30_000);
  for (const table of [connection, lease]) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 1);
  }
  let copied = 0;
  for (const table of selected.filter(x => [connection, lease].includes(x))) {
    for (const row of f.db.prepare(`SELECT * FROM ${table}`).all()) {
      const keys = Object.keys(row);
      target.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
      copied++;
    }
  }
  assert.equal(copied, 0);
  const restored = await readGoogleCloudToken({ ...f.env, DB: { prepare: sql => ({ bind: (...args) => ({ first: async () => target.prepare(sql).get(...args) }) }) } });
  assert.equal(restored, null);
});
