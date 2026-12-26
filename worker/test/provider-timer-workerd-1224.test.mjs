// The native Worker timers refuse a foreign receiver. Node's do not, so only
// the real runtime shows a provider body that can never be read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('provider answers and refusals are readable with the native Worker timers', async t => {
  const built = await build({ stdin: { resolveDir: root, contents: `
    import { providerJson } from './worker/src/lib/provider-sync.js';
    export default { async fetch() {
      const seen = {};
      for (const provider of ['plaid', 'microsoft']) for (const status of [200, 400]) {
        try {
          const data = await providerJson(provider, 'https://provider.invalid/', { method: 'POST', body: {}, maxAttempts: 1,
            fetchImpl: async () => Response.json(status === 200 ? { accounts: [] } : { error_code: 'ITEM_LOGIN_REQUIRED' }, { status }) });
          seen[provider + ' ' + status] = { ok: true, keys: Object.keys(data?.data ?? data ?? {}) };
        } catch (error) { seen[provider + ' ' + status] = { name: error.name, status: error.status ?? null, code: error.code ?? null }; }
      }
      return Response.json(seen);
    } };` }, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', keepNames: true });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: built.outputFiles[0].text,
    compatibilityDate: '2026-01-01', cf: false, host: '127.0.0.1', log: new Log(LogLevel.NONE) }));
  t.after(() => mf.dispose());
  const seen = await (await mf.dispatchFetch('https://brain.invalid/')).json();
  for (const provider of ['plaid', 'microsoft']) {
    assert.equal(seen[`${provider} 200`].ok, true, JSON.stringify(seen));
    assert.equal(seen[`${provider} 400`].name, 'ProviderSyncError', JSON.stringify(seen));
    assert.equal(seen[`${provider} 400`].status, 400);
    assert.notEqual(seen[`${provider} 400`].code, 'response_read_error');
  }
});
