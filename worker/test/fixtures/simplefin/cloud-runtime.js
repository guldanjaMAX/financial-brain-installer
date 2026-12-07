// Test entry only: the deployed Worker is called unchanged. The clock and
// provider are synthetic; no account, browser, or external network is used.
import worker from '../../../src/index.js';
import { claimSimpleFinAccess, assignSimpleFinAccountEntity, runSimpleFinMaintenance } from '../../../src/lib/simplefin-bank-feed.js';
import { readUpdateStatus } from '../../../src/lib/update-status.js';
import { mintSessionCookie } from '../../../src/lib/sessions.js';

const NativeDate = Date;
let epoch = NativeDate.parse('2026-12-04T15:00:00Z');
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [epoch])); }
  static now() { return epoch; }
};
const check = (value, message) => { if (!value) throw new Error(message); };
const one = (env, sql) => env.DB.prepare(sql).first();

async function prepare(env) {
  await env.DB.prepare(`INSERT INTO fin_entities
    (tenant_id,entity_slug,legal_name,display_label,kind,status,relationship,provenance,basis_state,recorded_at)
    VALUES ('primary','owner-business','Fixture LLC','Fixture','business','active','owned','owner_stated','confirmed',?)`)
    .bind(new Date().toISOString()).run();
  await claimSimpleFinAccess(env, { requestId: 'cloud-runtime-claim-0001',
    setupToken: btoa('https://bridge.invalid/claim') });
  check((await runSimpleFinMaintenance(env, { maxRequestsPerItem: 1 })).items[0]?.ok, 'initial discovery failed');
  const account = await one(env, 'SELECT account_ref FROM simplefin_account_assignments');
  await assignSimpleFinAccountEntity(env, { request_id: 'cloud-runtime-assign-0001',
    account_ref: account.account_ref, entity_slug: 'owner-business' });
  for (let n = 0; (await one(env, 'SELECT backfill_next<=backfill_end AS pending FROM simplefin_connections')).pending; n++) {
    check(n < 10, 'bounded history control did not finish');
    await env.DB.prepare('UPDATE simplefin_connections SET next_pull_at=?').bind(new Date().toISOString()).run();
    check((await runSimpleFinMaintenance(env)).items[0]?.ok, 'history control failed');
  }
  await env.DB.prepare('UPDATE simplefin_connections SET next_pull_at=?').bind(new Date().toISOString()).run();
  return { prepared: true };
}

async function google(env) {
  await env.DB.prepare(`INSERT INTO owner_passkeys
    (credential_id,public_key_jwk,alg,sign_count,nickname,created_at,grant_id,document_grant_id)
    VALUES ('fixture-owner','{}',-7,0,'Owner',1,NULL,NULL)`).run();
  const cookie = (await mintSessionCookie(env, 1, { grantId: null, credentialId: 'fixture-owner' })).split(';')[0];
  const start = await worker.fetch(new Request('https://brain.invalid/api/oauth/google/start', {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://brain.invalid', 'X-Brain-App': '1' },
  }), env, { waitUntil() {} });
  check(start.status === 200, 'native consent start failed');
  const state = new URL((await start.json()).authorization_url).searchParams.get('state');
  const browser = start.headers.get('Set-Cookie').split(';')[0];
  const callback = await worker.fetch(new Request(`https://brain.invalid/api/oauth/google/callback?state=${state}&code=fixture-code`, {
    headers: { Cookie: browser },
  }), env, { waitUntil() {} });
  check(callback.status === 303, 'native callback did not return safely');
  const row = await one(env, 'SELECT claimed,token_sealed IS NOT NULL AS sealed FROM google_cloud_connections');
  check(row.claimed === 1 && row.sealed === 1, 'native exchange did not seal tokens');
  return { connected: true };
}

export default {
  scheduled: (event, env, ctx) => worker.scheduled(event, env, ctx),
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/fixture/egress') {
      const control = await fetch('https://bridge.invalid/control', { redirect: 'manual' });
      check((await control.json()).fixture === true, 'fake outbound service unavailable');
      return Response.json({ intercepted: true });
    }
    if (url.pathname === '/fixture/prepare') return Response.json(await prepare(env));
    if (url.pathname === '/fixture/google') return Response.json(await google(env));
    if (url.pathname === '/fixture/update') return Response.json(await readUpdateStatus({ installedVersion: '0.4.39' }));
    if (url.pathname === '/fixture/clock') {
      epoch = NativeDate.parse(url.searchParams.get('now'));
      check(Number.isFinite(epoch), 'invalid fixture clock');
      return Response.json({ ready: true });
    }
    return worker.fetch(request, env, ctx);
  },
};
