import { jsonResponse, privateNoStore } from './core.js';

// Classify only provider/database signatures. A bank/provider saying "busy"
// is not evidence of D1 contention. Never publish the exception's text or SQL.
export function isD1Busy(error) {
  for (let depth = 0; error && depth < 4; depth++, error = error.cause) {
    if ([7429, '7429', 'SQLITE_BUSY', 'D1_BUSY'].includes(error.code)) return true;
    const message = typeof error.message === 'string' ? error.message.slice(0, 1024) : '';
    if (/\b(?:SQLITE_BUSY|D1_BUSY|7429)\b/i.test(message) ||
        (/\bD1(?:_ERROR|_EXEC_ERROR| DB)?\b/i.test(message) && /\b(?:overloaded|busy|database is locked)\b/i.test(message))) return true;
  }
  return false;
}

export function d1BusyResponse() {
  const response = privateNoStore(jsonResponse({
    error: 'Your Brain database is busy. Try again shortly.', code: 'D1_BUSY',
  }, 503));
  response.headers.set('Retry-After', '10');
  return response;
}
