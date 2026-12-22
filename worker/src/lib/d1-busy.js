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

// Wider than isD1Busy on purpose, and only for deciding whether public health
// may repeat ONE failed read. A request that waited in the database queue is
// refused when the queue clears, seconds after the retry wrapper's own
// deadline, so that refusal is never retried there. A missing table, a missing
// column or an invalid value is not pressure and is never repeated.
export function isD1Pressure(error, elapsedMs = 0) {
  let pressure = isD1Busy(error) || elapsedMs >= 1500;
  for (let depth = 0; error && depth < 4; depth++, error = error.cause) {
    const message = typeof error.message === 'string' ? error.message.slice(0, 1024) : '';
    if (/no such (?:table|column)/i.test(message)) return false;
    if (/\b(?:overloaded|too many resources|queued for too long|timed? ?out|exceeded timeout|object to be reset|connection lost)\b/i.test(message)) pressure = true;
  }
  return pressure;
}

export function d1BusyResponse() {
  const response = privateNoStore(jsonResponse({
    error: 'Your Brain database is busy. Try again shortly.', code: 'D1_BUSY',
  }, 503));
  response.headers.set('Retry-After', '10');
  return response;
}
