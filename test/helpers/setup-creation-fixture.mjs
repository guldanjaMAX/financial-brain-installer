// Synthetic control plane only. The child never opens a socket or a credential store.
import {readFileSync, writeFileSync} from 'node:fs';
import {cmdSetup, cloudflareApiRequest} from '../../brain.mjs';

export async function creationFixture(manifest, provider, {fault, emit = () => {}, sleep = async () => {}, pause,
  metadataVisibleAfterMs, requireSharedMetadataPoll = false} = {}) {
  const state = JSON.parse(readFileSync(provider, 'utf8'));
  const calls = [], frames = [], waits = [], progress = [];
  let metadataElapsed = 0;
  let creationElapsed = 0, metadataCreates = 0;
  let injected = false, lag = 0;
  const account = 'a'.repeat(32), base = `/client/v4/accounts/${account}`;
  const persist = () => writeFileSync(provider, JSON.stringify(state));
  const response = (result, status = 200, code = null, message = 'synthetic private response') => new Response(JSON.stringify({
    success: code === null, result, errors: code === null ? [] : [{code, message}],
  }), {status});
  const priorFetch = globalThis.fetch, priorToken = process.env.CLOUDFLARE_API_TOKEN;
  const priorLog = console.log, priorError = console.error;
  process.env.CLOUDFLARE_API_TOKEN = 'synthetic-control-token';
  console.log = console.error = () => {};
  globalThis.fetch = async (input, init = {}) => {
    const path = new URL(input).pathname, method = init.method || 'GET';
    calls.push({method, path});
    if (pause && state.created.length === pause && method === 'GET') {
      process.send?.({reachedPartial: pause});
      await new Promise(() => {});
    }
    if (path === '/client/v4/accounts') return response([{id: account, name: 'Synthetic account'}]);
    const d1 = path === base + '/d1/database', vector = path === base + '/vectorize/v2/indexes';
    if (d1 && method === 'GET') {
      if (fault === 'always-503') return response(null, 503, 1000);
      if (!injected && ['429', '503', 'timeout', '403'].includes(fault)) {
        injected = true;
        if (fault === 'timeout') throw Object.assign(new Error('private timeout'), {name: 'TimeoutError'});
        return response(null, Number(fault), fault === '403' ? 10000 : 1000);
      }
      if (state.database && fault === 'lag' && lag++ < 2) return response([]);
      return response(state.database ? [{name: 'synthetic-brain', uuid: 'synthetic-db'}] : []);
    }
    if (d1 && method === 'POST') {
      if (state.database) throw new Error('DUPLICATE_DATABASE');
      state.database = true; state.created.push('d1'); persist();
      return response({name: 'synthetic-brain', uuid: 'synthetic-db'});
    }
    if (path.endsWith('/query')) return response([{results: []}]);
    if (vector && method === 'GET') {
      if (state.index && fault === 'vector-lag' && lag++ < 2) return response([]);
      return response(state.index ? [{name: 'synthetic-brain', config: {dimensions: 768, metric: 'cosine'}}] : []);
    }
    if (vector && method === 'POST') {
      if (!injected && fault === 'create-429') {injected = true; return response(null, 429, 1000);}
      if (state.index) throw new Error('DUPLICATE_INDEX');
      state.index = true; state.created.push('vectorize'); persist();
      if (fault === 'create-503-committed') return response(null, 503, 1000);
      if (fault === 'create-timeout-committed') throw Object.assign(new Error('private timeout'), {name: 'TimeoutError'});
      return response({name: 'synthetic-brain'});
    }
    if (path.endsWith('/metadata_index/list') && method === 'GET') {
      calls.at(-1).requested = state.metadata.length;
      calls.at(-1).elapsed = metadataElapsed;
      if (requireSharedMetadataPoll && state.metadata.length > 0 && state.metadata.length < 6)
        throw Object.assign(new Error('METADATA_POLLED_BEFORE_ALL_REQUESTS'), {code: 'SETUP_CREATION_STOPPED'});
      if (!injected && fault === 'metadata-read-404') {injected = true; return response(null, 404, 1000);}
      if (fault === 'metadata-read-410') return response(null, 410, 1000, 'index not found');
      if (fault === 'metadata-create-404' && injected && metadataCreates === 1 && creationElapsed < 1000)
        return response(null, 404, 1000);
      if (!injected && (fault === 'metadata-read-403' || fault === 'metadata-verify-403' && state.metadata.length > 0)) {
        injected = true; calls.at(-1).denied = true; return response(null, 403, 10000);
      }
      return response({metadataIndexes: metadataVisibleAfterMs === undefined || metadataElapsed >= metadataVisibleAfterMs ? state.metadata : []});
    }
    if (path.endsWith('/metadata_index/create') && method === 'POST') {
      const property = JSON.parse(init.body);
      metadataCreates++;
      calls.at(-1).property = property.propertyName;
      if (fault === 'metadata-create-expired' && metadataCreates === 1) creationElapsed = 60000;
      if (['metadata-create-expired', 'metadata-create-404', 'metadata-create-always-404'].includes(fault) &&
          (!injected || fault === 'metadata-create-always-404')) {
        injected = true; return response(null, 404, 1000);
      }
      if (fault === 'metadata-create-not-found' && !injected) {
        injected = true; return response(null, 400, 1000, 'Vectorize index not found');
      }
      if (fault === 'metadata-create-quota') return response(null, 400, 1000, 'Quota exceeded: metadata index already exists');
      if (fault === 'metadata-create-already' && !injected) {
        injected = true; state.metadata.push(property); persist();
        return response(null, 409, 1000, 'Metadata index already exists');
      }
      if (!injected && fault === 'metadata-create-403') {
        injected = true; calls.at(-1).denied = true; return response(null, 403, 10000);
      }
      state.metadata.push(property); persist();
      if (!injected && fault === 'metadata-timeout-committed') {
        injected = true; throw Object.assign(new Error('private timeout'), {name: 'TimeoutError'});
      }
      return response({});
    }
    if (path === base + '/workers/scripts' && method === 'GET') return response(state.worker ? [{id: 'synthetic-brain'}] : []);
    if (path === base + '/workers/scripts/synthetic-brain' && method === 'PUT') {
      if (!state.worker) {state.worker = true; state.created.push('worker'); persist();}
      return response({});
    }
    throw new Error('UNMODELED_SYNTHETIC_CALL');
  };
  try {
    await cmdSetup(manifest, {
      flags: {'no-connect': true}, preflightChecks: [], ask: async () => '',
      configureStandardAdminKeyStorage: () => ({changed: false}),
      prepareSetupAdminKey: async () => ({source: 'durable', value: 'synthetic-admin-key'}),
      setupCreationOptions: {emit: line => {frames.push(line); emit(line);}, now: () => creationElapsed,
        sleep: async ms => {creationElapsed += ms; waits.push(ms); await sleep(ms);},
        ...(metadataVisibleAfterMs === undefined ? {} : {metadataWait: {
          now: () => metadataElapsed, sleep: async ms => {metadataElapsed += ms; waits.push(ms); await sleep(ms);},
          log: line => progress.push({line, elapsed: metadataElapsed}),
        }})},
      cmdVerify: async () => {}, cmdMigrate: async () => {},
      // Exercise the real Cloudflare request boundary without compiling/uploading a Worker.
      cmdDeploy: async () => cloudflareApiRequest(`/accounts/${account}/workers/scripts/synthetic-brain`, {method: 'PUT', body: {}}),
      cmdSecrets: async () => {}, cmdDrain: async () => {}, cmdHealth: async () => {},
      probeExistingWorkerHealth: async () => ({version: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url))).version}),
      ensureSetupDrainSchedule: async () => {},
      rememberInstalledManifest: () => {}, backlogCount: async () => 0, connectAgents: false,
    });
    return {calls, frames, waits, state, progress};
  } catch (error) { Object.assign(error, {fixture: {calls, frames, waits, state, progress}}); throw error; }
  finally {
    globalThis.fetch = priorFetch; console.log = priorLog; console.error = priorError;
    if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = priorToken;
  }
}

if (process.argv[2] === '--child') {
  creationFixture(process.argv[3], process.argv[4], {pause: Number(process.argv[5]) || null})
    .then(() => process.exit(0), () => process.exit(1));
}
