import { CURRENT_VERSION } from '../helpers/package-version.mjs';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const product = new URL('../../', import.meta.url);
const entry = pathToFileURL(process.argv[1]);
const support = new URL('support-send.mjs', entry);
const doctor = process.argv[2] === 'doctor';
const readable = doctor && basename(process.argv[3]) === 'readable.json';
const account = 'a'.repeat(32);
const origin = 'https://help-fixture.synthetic-help.workers.dev';
const source = { name: 'synthetic-folder', kind: 'folder', state: 'broken', reason_code: 'AUTH_EXPIRED',
  documents: 12, last_good_run_at: '2026-12-03T12:00:00Z' };

// Both CLI invocations use the real entry point and Help module in scratch.
// Resolve the other product imports from the checkout, with fixture adapters
// only for the external credentials, native tools, scheduler, and transport.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (![entry.href, support.href].includes(context.parentURL) || !specifier.startsWith('./') ||
        specifier === './support-send.mjs') return nextResolve(specifier, context);
    const module = new URL(specifier, product).href;
    let adapter;
    if (specifier === './operations/cloudflare-token-store.mjs') {
      adapter = `export function loadStoredCloudflareToken(id) {
        if (id !== ${JSON.stringify(account)}) throw new Error('Unexpected fixture account');
        return Buffer.from('synthetic-control-plane-proof');
      }`;
    } else if (specifier === './operations/daily-refresh-scheduler.mjs') {
      adapter = `export function statusDailyRefreshSchedule() {
        return { installed: true, enabled: true, verified: true, registered_node_usable: true,
          registered_runner_usable: true, next_run_at: '2026-12-05T12:00:00Z',
          state: { loaded: true, definition: { native_contract: { trigger_enabled: true, hour: 9, minute: 0 } } } };
      }`;
    }
    if (!adapter) return nextResolve(module, context);
    return nextResolve('data:text/javascript,' + encodeURIComponent(`export * from ${JSON.stringify(module)};\n${adapter}`), context);
  },
});

process.env.BRAIN_TEST_USER_ROOT = process.env.HOME;
await import('./isolate-support-root.mjs');
await import('./support-journal-acl-preload.mjs');

if (doctor) {
  assert.equal(process.env.BRAIN_NO_WRANGLER_LOGIN, '1');
  assert.equal(process.env.ADMIN_KEY, undefined);
  if (readable) process.env.ADMIN_KEY = 'synthetic-owner-proof';
  // Doctor still performs the real checks and writes its own receipt. Native
  // version probes are unavailable in the fixture except for the planner's SID.
  cp.spawnSync = (command, args) => {
    if (/whoami(?:\.exe)?$/iu.test(command) && args.includes('/user')) {
      return { status: 0, stdout: '"fixture","S-1-5-21-1-2-3-1001"\r\n', stderr: '' };
    }
    return { error: Object.assign(new Error('Synthetic tool unavailable'), { code: 'ENOENT' }) };
  };
  syncBuiltinESMExports();
}

globalThis.fetch = async input => {
  const url = new URL(input);
  if (!doctor) process.exit(87);
  if (url.origin === 'https://api.cloudflare.com') {
    const path = url.pathname.replace(/^\/client\/v4/u, '');
    if (path === '/accounts') return Response.json({ success: true, result: [{ id: account }] });
    if (path === `/accounts/${account}/workers/subdomain`) {
      return Response.json({ success: true, result: { subdomain: 'synthetic-help' } });
    }
    return Response.json({ success: false, errors: [] }, { status: 403 });
  }
  if (url.origin === origin) {
    if (url.pathname === '/health') throw new Error('Synthetic Brain is unreachable');
    if (!readable) process.exit(88);
    if (url.pathname === '/api/admin/brain/freshness') return Response.json({ sources: [source] });
    if (url.pathname === '/api/admin/brain/documents') return Response.json({ version: CURRENT_VERSION });
  }
  process.exit(87);
};
