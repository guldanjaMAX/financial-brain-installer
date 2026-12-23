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

// Tools that are already installed repeat a failed request only when its
// answer carries one of these D1 sentences. A failed request therefore names
// the matching sentence, in these exact words, and never the thrown text,
// which can also hold SQL, a record or a name. A fault that a repeat cannot
// clear (a missing table, a daily limit) has no sentence here.
const D1_FAULT_LINES = [
  [/\bexceeded (?:its )?CPU time limit\b/i, 'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.'],
  [/\bD1 DB is overloaded\b/i, 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.'],
  [/\bnetwork connection lost\b/i, 'D1_ERROR: Network connection lost.'],
  [/\bDatabase reset because\b/i, 'D1_ERROR: Database reset because of a temporary fault.'],
];

export function d1FaultLine(error) {
  // A D1 message ends at its line break. A reason on another line belongs to
  // something else and must not make a permanent fault look temporary.
  const message = typeof error?.message === 'string' ? error.message.slice(0, 4096) : '';
  const lines = message.split(/[\r\n]/).filter(line => /\bD1_ERROR\b/.test(line));
  return D1_FAULT_LINES.find(([reason]) => lines.some(line => reason.test(line)))?.[1] ?? null;
}

export function d1BusyResponse() {
  const response = privateNoStore(jsonResponse({
    error: 'Your Brain database is busy. Try again shortly.', code: 'D1_BUSY',
  }, 503));
  response.headers.set('Retry-After', '10');
  return response;
}
