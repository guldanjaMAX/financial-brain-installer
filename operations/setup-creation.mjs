// Setup-only control-plane resilience. Diagnostics contain fixed classes, never locators or response text.
import {AsyncLocalStorage} from 'node:async_hooks';
import {writeSync} from 'node:fs';

const context = new AsyncLocalStorage();
const delays = [500, 1500];
export const SETUP_CREATION_STOP = 'Cloudflare could not finish creating your Brain. Your saved progress is kept; choose Try again.';
const resources = ['d1', 'vectorize', 'vectorize-metadata', 'worker'];
export const setupCreationActive = () => Boolean(context.getStore());
const stopCodes = Object.freeze(['SETUP_CREATION_STOPPED', 'SETUP_CREATION_UNVERIFIED', 'SETUP_CREATION_AMBIGUOUS', 'SETUP_METADATA_INDEX_WAIT']);
export const setupCreationStopped = error => stopCodes.includes(error?.code);
export const setupMetadataWaitOptions = () => context.getStore()?.metadataWait ?? {};

export function setupCloudflareLine({resource, operation, attempt, status, code, outcome}) {
  if (!resources.includes(resource) || !['create', 'readback'].includes(operation) ||
      !Number.isInteger(attempt) || attempt < 1 || attempt > 3 ||
      (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) ||
      (code !== null && (!Number.isInteger(code) || code < 0 || code > 99999999)) ||
      !['ok', 'http', 'timeout', 'network', 'invalid', 'not-visible'].includes(outcome)) return null;
  return `Setup cloudflare ${resource} ${operation} ${attempt} ${status ?? '-'} ${code ?? '-'} ${outcome}`;
}

function emit(facts) {
  const line = setupCloudflareLine(facts);
  if (line) {try {context.getStore()?.emit(line);} catch { /* Optional diagnostic sinks cannot stop Setup. */ }}
}
function failure(cause, code = 'SETUP_CREATION_STOPPED') {
  const message = code === 'SETUP_CREATION_AMBIGUOUS'
    ? 'Cloudflare may have created a resource that Setup could not verify. Your saved progress is kept; choose Help.'
    : SETUP_CREATION_STOP;
  return Object.assign(new Error(message), {code, cause});
}
function descriptor(path, options) {
  const method = options.method ?? 'GET';
  const match = /^\/accounts\/[^/]+\/(d1\/database|vectorize\/v2\/indexes|workers\/scripts)(?:\/([^/?]+))?(\/metadata_index\/(?:list|create))?(?:\?.*)?$/.exec(path);
  if (!match) return null;
  const resource = match[3] ? 'vectorize-metadata' : match[1] === 'd1/database' ? 'd1' : match[1] === 'workers/scripts' ? 'worker' : 'vectorize';
  if (method !== 'GET' && !(method === 'POST' && resource !== 'worker') && !(method === 'PUT' && resource === 'worker' && match[2])) return null;
  return {resource, operation: method === 'GET' ? 'readback' : 'create', method};
}

export function withSetupCreation(action, options = {}) {
  if (context.getStore()) return action();
  return context.run({sleep: options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    emit: options.emit ?? (line => writeSync(2, line + '\n')), metadataWait: options.metadataWait}, action);
}

// Called at the real HTTP boundary, including successful responses. Only the first
// numeric provider code is retained; messages, URLs, headers and identifiers never enter a frame.
export function observeSetupCloudflareResponse(status, json) {
  const active = context.getStore(), call = active?.call;
  if (!call) return;
  call.recorded = true;
  const code = Array.isArray(json?.errors) ? json.errors.map(e => e?.code)
    .find(code => Number.isInteger(code) && code >= 0 && code <= 99999999) ?? null : null;
  if (active.readback?.resource === call.resource) active.readback.response = {status, code};
  emit({...call, status, code, outcome: json?.success === true && status < 400 ? 'ok' : json ? 'http' : 'invalid'});
}

export async function setupCloudflareRequest(path, options, action, readback) {
  const active = context.getStore(), request = active && descriptor(path, options);
  if (!request) return action();
  for (let attempt = 1; ; attempt++) {
    const call = {...request, attempt, recorded: false};
    try {return await context.run({...active, call}, action);}
    catch (error) {
      const timeout = error?.transport === 'timeout' || ['TimeoutError', 'AbortError'].includes(error?.name);
      if (!call.recorded) emit({...call, status: null, code: null, outcome: timeout ? 'timeout' : 'network'});
      const transient = error?.status === 429 || error?.status >= 500 && error?.status <= 599 ||
        request.method === 'GET' && error?.status === 404 || timeout || error?.retryable === true;
      // POST replies can be lost after creation. Never replay an ambiguous create:
      // exact persisted ownership plus readback is the only authority to resume it.
      const replaySafe = request.method === 'GET' || request.method === 'PUT' || error?.status === 429;
      if (transient && !replaySafe && readback) {
        // A server failure/timeout may follow a committed POST. Bounded inventory
        // retries collect evidence without creating twice or claiming a stranger's resource.
        for (let poll = 1; poll <= 3; poll++) {
          const observation = {...request, operation: 'readback', attempt: poll, recorded: false};
          try {await context.run({...active, call: observation}, readback);}
          catch (readError) {
            if (!observation.recorded) emit({...observation, status: null, code: null,
              outcome: readError?.transport === 'timeout' ? 'timeout' : 'network'});
            if (readError?.status === 401 || readError?.status === 403) break;
          }
          if (poll < 3) await active.sleep(delays[poll - 1]);
        }
        throw failure(error, 'SETUP_CREATION_AMBIGUOUS');
      }
      if (!transient || !replaySafe || attempt > delays.length) throw failure(error);
      await active.sleep(delays[attempt - 1]);
    }
  }
}

export async function setupCreationReadback(resource, read, visible) {
  const active = context.getStore();
  if (!active) return read();
  for (let attempt = 1; ; attempt++) {
    const readback = {resource, response: null};
    const result = await context.run({...active, readback}, read);
    if (visible(result)) return result;
    const response = readback.response;
    emit({resource, operation: 'readback', attempt, status: response?.status ?? null, code: response?.code ?? null, outcome: 'not-visible'});
    if (attempt > delays.length) throw failure(null, 'SETUP_CREATION_UNVERIFIED');
    await active.sleep(delays[attempt - 1]);
  }
}
