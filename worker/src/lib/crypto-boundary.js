import { jsonResponse, privateNoStore } from './core.js';

// Only fixed boundary identifiers and reason codes belong in this event.
// Never pass the underlying exception, even when it came from a verifier.
export function recordFailure(boundary, reason) {
  try {
    console.warn('crypto_boundary_failure', JSON.stringify({ boundary, reason }));
  } catch { /* Logging must not change the answer. */ }
}

export function passkeyFailure(boundary, { code, status = 403, reason = 'verification_failed' } = {}) {
  recordFailure(boundary, reason);
  return privateNoStore(jsonResponse({ error: 'Passkey verification failed.', code }, status));
}

// The inventory and bank paths also handle provider and storage errors whose
// reviewed details are useful. Separate native exceptions before formatting.
class PrivateOperationFailure extends Error {}

export function privateException(error) {
  return error instanceof PrivateOperationFailure ||
    (typeof DOMException !== 'undefined' && error instanceof DOMException) ||
    /^(?:Operation|Data|InvalidAccess|NotSupported|QuotaExceeded|TypeMismatch|Syntax|Type)Error$/.test(error?.name);
}

// A binding may throw a plain Error or reject asynchronously. Discard it at
// the source before any caller can persist or rewrap its message or cause.
export async function cryptoStep(run) {
  try { return await run(); }
  catch { throw new PrivateOperationFailure('The step did not finish'); }
}
