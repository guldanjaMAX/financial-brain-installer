// Offline-reviewed pilot. MAIN provisions the independent signing key and
// separate owner-account spool before enabling AUDIT_ENABLED=1. Neither the
// admin key nor the session signing key is an audit-key fallback.
import { withBindings } from './worker-env.js';

const VERSION = 1;
const ZERO = '0'.repeat(64);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{64}$/;
const KINDS = new Set(['login', 'consent', 'grant', 'renewal', 'replay', 'tool', 'disconnect', 'recovery', 'limit', 'sensitive_change']);
const PHASES = new Set(['start', 'complete', 'unknown', 'commit']);
const OUTCOMES = new Set(['success', 'failure', 'denied', 'unknown', 'committed']);
const TOOLS = new Set(['ask', 'search', 'fetch', 'brain_money_query', 'brain_money_overview', 'brain_money_guide', 'remember', 'diagnose', 'delete_preview', 'other']);
const ACTIONS = new Set(['challenge_issue', 'challenge_consume', 'enrollment_issue', 'enrollment_consume',
  'passkey_store', 'passkey_use', 'passkey_rename', 'passkey_revoke', 'grant_create', 'grant_credential', 'grant_revoke',
  'sessions_revoke', 'client_register', 'consent_approve', 'code_consume', 'token_issue', 'connection_revoke',
  'body_limit', 'request_limit', 'guard_unavailable', 'recovery_complete']);
const EVENT_KEYS = ['version', 'event_id', 'request_id', 'grant_ref', 'actor_ref', 'kind', 'phase', 'outcome', 'tool', 'action', 'occurred_at'];
const bytes = value => new TextEncoder().encode(value);
const hex = buffer => [...new Uint8Array(buffer)].map(value => value.toString(16).padStart(2, '0')).join('');

export class SecurityAuditError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new SecurityAuditError(code); };
export const auditEnabled = env => env?.AUDIT_ENABLED === '1';
export const auditRequestEnv = (env, ctx) => auditEnabled(env) ? withBindings(env, {
  AUDIT_REQUEST_ID: crypto.randomUUID(),
  AUDIT_WAIT_UNTIL: ctx?.waitUntil ? work => ctx.waitUntil(work) : undefined,
}) : env;

async function signingKey(env) {
  const key = env.AUDIT_SIGNING_KEY;
  if (key?.type === 'secret' && key.algorithm?.name === 'HMAC' && key.algorithm?.hash?.name === 'SHA-256' && key.algorithm.length >= 256) return key;
  if (typeof key !== 'string' || !HEX.test(key)) fail('AUDIT_KEY_UNAVAILABLE');
  const material = Uint8Array.from(key.match(/../g), value => parseInt(value, 16));
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function identity(env) {
  if (!UUID.test(env.AUDIT_LOG_ID || '') || !UUID.test(env.AUDIT_KEY_ID || '')) fail('AUDIT_IDENTITY_UNAVAILABLE');
}

async function reference(env, domain, value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) fail('AUDIT_REFERENCE_INVALID');
  return hex(await crypto.subtle.sign('HMAC', await signingKey(env), bytes(JSON.stringify(['audit-reference-v1', env.AUDIT_LOG_ID, domain, value]))));
}

function validEvent(event) {
  return event && Object.keys(event).join(',') === EVENT_KEYS.join(',') && event.version === VERSION &&
    UUID.test(event.event_id) && UUID.test(event.request_id) &&
    (event.grant_ref === null || HEX.test(event.grant_ref)) && (event.actor_ref === null || HEX.test(event.actor_ref)) &&
    KINDS.has(event.kind) && PHASES.has(event.phase) && OUTCOMES.has(event.outcome) &&
    (event.tool === null || TOOLS.has(event.tool)) && (event.action === null || ACTIONS.has(event.action)) &&
    Number.isSafeInteger(event.occurred_at) && event.occurred_at >= 0;
}

async function eventFor(env, input) {
  identity(env);
  const event = {
    version: VERSION, event_id: input.eventId ?? crypto.randomUUID(), request_id: input.requestId ?? env.AUDIT_REQUEST_ID ?? crypto.randomUUID(),
    grant_ref: await reference(env, 'grant', input.grant), actor_ref: await reference(env, 'actor', input.actor),
    kind: input.kind, phase: input.phase, outcome: input.outcome,
    tool: input.tool == null ? null : (TOOLS.has(input.tool) ? input.tool : 'other'),
    action: input.action ?? null, occurred_at: env.AUDIT_CLOCK ? env.AUDIT_CLOCK() : Date.now(),
  };
  // No spread of input, free text, errors, URLs, titles, prompts or answers.
  if (!validEvent(event)) fail('AUDIT_EVENT_INVALID');
  return event;
}

function checkpointBody(checkpoint) {
  return JSON.stringify(['audit-checkpoint-v1', checkpoint.log_id, checkpoint.key_id, checkpoint.stream, checkpoint.sequence, checkpoint.hash]);
}

async function checkpointFor(env, stream, sequence, hash) {
  const checkpoint = { version: VERSION, log_id: env.AUDIT_LOG_ID, key_id: env.AUDIT_KEY_ID, stream, sequence, hash };
  return { ...checkpoint, mac: hex(await crypto.subtle.sign('HMAC', await signingKey(env), bytes(checkpointBody(checkpoint)))) };
}

async function authenticCheckpoint(env, checkpoint, stream) {
  if (checkpoint?.version !== VERSION || checkpoint.log_id !== env.AUDIT_LOG_ID || checkpoint.key_id !== env.AUDIT_KEY_ID ||
      checkpoint.stream !== stream || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 0 ||
      !HEX.test(checkpoint.hash || '') || !HEX.test(checkpoint.mac || '')) return false;
  return crypto.subtle.verify('HMAC', await signingKey(env), Uint8Array.from(checkpoint.mac.match(/../g), value => parseInt(value, 16)), bytes(checkpointBody(checkpoint)));
}

async function eventHash(logId, stream, sequence, previous, event) {
  return hex(await crypto.subtle.digest('SHA-256', bytes(JSON.stringify(['audit-event-v1', logId, stream, sequence, previous, event]))));
}

function database(env, stream) {
  const db = stream === 'primary' ? env.DB : env.AUDIT_SPOOL;
  if (!db || (stream === 'spool' && db === env.DB)) fail('AUDIT_DURABLE_PATH_UNAVAILABLE');
  return db.withSession ? db.withSession('first-primary') : db;
}

async function append(env, event, stream, mutations = []) {
  const db = database(env, stream);
  const eventJson = JSON.stringify(event);
  for (let attempt = 0; attempt < 64; attempt++) {
    const existing = await db.prepare('SELECT * FROM security_audit_events WHERE event_id = ?').bind(event.event_id).first();
    if (existing) {
      if (existing.event_json !== eventJson) fail('AUDIT_EVENT_CONFLICT');
      if (mutations.length) fail('AUDIT_MUTATION_OUTCOME_UNKNOWN');
      const row = await db.prepare('SELECT checkpoint_json FROM security_audit_checkpoints WHERE sequence = ?').bind(existing.sequence).first();
      const checkpoint = JSON.parse(row?.checkpoint_json || 'null');
      if (!(await authenticCheckpoint(env, checkpoint, stream)) || checkpoint.sequence !== existing.sequence || checkpoint.hash !== existing.event_hash ||
          existing.event_hash !== await eventHash(existing.log_id, stream, existing.sequence, existing.previous_hash, event)) fail('AUDIT_CHECKPOINT_INVALID');
      return { event, checkpoint, results: [] };
    }
    const head = await db.prepare('SELECT * FROM security_audit_head WHERE singleton = 1').first();
    if (!head || (head.log_id && head.log_id !== env.AUDIT_LOG_ID) || (head.stream && head.stream !== stream)) fail('AUDIT_HEAD_INVALID');
    if (head.sequence > 0) {
      const row = await db.prepare('SELECT checkpoint_json FROM security_audit_checkpoints WHERE sequence = ?').bind(head.sequence).first();
      const retained = JSON.parse(row?.checkpoint_json || 'null');
      if (!(await authenticCheckpoint(env, retained, stream)) || retained.sequence !== head.sequence || retained.hash !== head.event_hash) fail('AUDIT_HEAD_INVALID');
    } else if (head.event_hash !== ZERO) fail('AUDIT_HEAD_INVALID');
    const sequence = head.sequence + 1;
    const hash = await eventHash(env.AUDIT_LOG_ID, stream, sequence, head.event_hash, event);
    const checkpoint = await checkpointFor(env, stream, sequence, hash);
    try {
      const results = await db.batch([
        db.prepare(`INSERT INTO security_audit_append_guard
          (singleton, sequence, previous_hash, log_id, stream) VALUES (1, ?, ?, ?, ?)`)
          .bind(sequence, head.event_hash, env.AUDIT_LOG_ID, stream),
        db.prepare(`INSERT INTO security_audit_events
          (sequence, event_id, log_id, stream, previous_hash, event_hash, event_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(sequence, event.event_id, env.AUDIT_LOG_ID, stream, head.event_hash, hash, eventJson),
        db.prepare('INSERT INTO security_audit_checkpoints (sequence, checkpoint_json) VALUES (?, ?)').bind(sequence, JSON.stringify(checkpoint)),
        db.prepare(`UPDATE security_audit_head SET sequence = ?, event_hash = ?, log_id = ?, stream = ? WHERE singleton = 1`)
          .bind(sequence, hash, env.AUDIT_LOG_ID, stream),
        db.prepare('DELETE FROM security_audit_append_guard WHERE singleton = 1'),
        ...(typeof mutations === "function" ? await mutations({ event, checkpoint }) : mutations),
      ]);
      return { event, checkpoint, results: results.slice(5) };
    } catch (error) {
      // Only a stale chain head is retryable. Never retry a failed mutation
      // or expose a database's raw error, which can contain bound private data.
      if (!/audit_chain_conflict/.test(String(error?.message || ''))) fail('AUDIT_PERSISTENCE_UNAVAILABLE');
    }
  }
  fail('AUDIT_CONTENTION_LIMIT');
}

export async function recordAuditEvent(env, input) {
  if (!auditEnabled(env)) return { status: 'disabled' };
  const event = await eventFor(env, input);
  let receipt;
  try { receipt = { status: 'primary', ...await append(env, event, 'primary') }; }
  catch {
    try { receipt = { status: 'spooled', ...await append(env, event, 'spool') }; }
    catch { fail('AUDIT_ALL_DURABLE_PATHS_UNAVAILABLE'); }
  }
  if (env.AUDIT_ANALYTICS) {
    try {
      const work = env.AUDIT_ANALYTICS.writeDataPoint({ blobs: [event.kind, event.phase, event.outcome], doubles: [1] });
      if (work?.then) {
        const optional = Promise.resolve(work).catch(() => {});
        if (env.AUDIT_WAIT_UNTIL) env.AUDIT_WAIT_UNTIL(optional);
        else void optional;
      }
    }
    catch { /* Optional analytics is never the durable receipt or an answer gate. */ }
  }
  return receipt;
}

// Mutations may NOT fall back to a separate database: that would split the
// security state and its receipt into two independently failing commits.
export async function securityBatch(env, input, statements) {
  if (!auditEnabled(env)) return env.DB.batch(statements);
  const event = await eventFor(env, { ...input, phase: 'commit', outcome: 'committed' });
  try { return (await append(env, event, 'primary', statements)).results; }
  catch (error) { throw error instanceof SecurityAuditError ? error : new SecurityAuditError('AUDIT_PERSISTENCE_UNAVAILABLE'); }
}

export async function securityRun(env, input, statement) {
  if (!auditEnabled(env)) return statement.run();
  return (await securityBatch(env, input, [statement]))[0];
}

export async function securityFirst(env, input, statement) {
  if (!auditEnabled(env)) return statement.first();
  return (await securityBatch(env, input, [statement]))[0]?.results?.[0] || null;
}

export async function auditCheckpoint(env, stream = 'primary') {
  identity(env);
  const db = database(env, stream);
  const head = await db.prepare('SELECT * FROM security_audit_head WHERE singleton = 1').first();
  if (!head) fail('AUDIT_HEAD_INVALID');
  if (head.sequence === 0 && head.event_hash === ZERO) return checkpointFor(env, stream, 0, ZERO);
  const row = await db.prepare('SELECT checkpoint_json FROM security_audit_checkpoints WHERE sequence = ?').bind(head.sequence).first();
  const checkpoint = JSON.parse(row?.checkpoint_json || 'null');
  if (!(await authenticCheckpoint(env, checkpoint, stream)) || checkpoint.sequence !== head.sequence || checkpoint.hash !== head.event_hash) fail('AUDIT_CHECKPOINT_INVALID');
  return checkpoint;
}

export async function verifyAuditChain(env, records, checkpoint) {
  let checked = 0;
  const invalid = reason => ({ ok: false, checked, reason });
  try {
    if (!['primary', 'spool'].includes(checkpoint?.stream) || !(await authenticCheckpoint(env, checkpoint, checkpoint.stream))) return invalid('checkpoint');
    let previous = ZERO;
    for (const record of records) {
      checked++;
      if (record.sequence !== checked || record.previous_hash !== previous || record.log_id !== env.AUDIT_LOG_ID || record.stream !== checkpoint.stream) return invalid('ordering');
      const event = JSON.parse(record.event_json);
      if (!validEvent(event) || event.event_id !== record.event_id || record.event_json !== JSON.stringify(event)) return invalid('event');
      const expected = await eventHash(record.log_id, record.stream, record.sequence, previous, event);
      if (expected !== record.event_hash) return invalid('hash');
      previous = expected;
    }
    if (checked !== checkpoint.sequence || previous !== checkpoint.hash) return invalid('checkpoint_head');
    return { ok: true, checked };
  } catch { return invalid('invalid'); }
}

export async function recoverAuditSpool(env, { limit = 100 } = {}) {
  if (!auditEnabled(env)) return { delivered: 0, status: 'disabled' };
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('AUDIT_RECOVERY_LIMIT_INVALID');
  const spool = database(env, 'spool');
  const checkpoint = await auditCheckpoint(env, 'spool');
  // Verify a fixed authenticated prefix in small pages. Concurrent appends
  // belong to the next recovery and cannot invalidate this read snapshot.
  if (!(await authenticCheckpoint(env, checkpoint, 'spool'))) fail('AUDIT_SPOOL_INVALID');
  let checked = 0;
  let previous = ZERO;
  while (checked < checkpoint.sequence) {
    const { results: page } = await spool.prepare(`SELECT * FROM security_audit_events
      WHERE sequence > ? AND sequence <= ? ORDER BY sequence LIMIT 128`).bind(checked, checkpoint.sequence).all();
    if (!page.length) fail('AUDIT_SPOOL_INVALID');
    for (const record of page) {
      const event = JSON.parse(record.event_json);
      if (record.sequence !== ++checked || record.previous_hash !== previous || record.log_id !== env.AUDIT_LOG_ID ||
          record.stream !== 'spool' || !validEvent(event) || record.event_id !== event.event_id ||
          record.event_hash !== await eventHash(record.log_id, 'spool', record.sequence, previous, event)) fail('AUDIT_SPOOL_INVALID');
      previous = record.event_hash;
    }
  }
  if (previous !== checkpoint.hash) fail('AUDIT_SPOOL_INVALID');
  const { results: pending } = await spool.prepare(`SELECT e.* FROM security_audit_events e
    LEFT JOIN security_audit_spool_deliveries d ON d.event_id = e.event_id
    WHERE d.event_id IS NULL AND e.sequence <= ? ORDER BY e.sequence LIMIT ?`).bind(checkpoint.sequence, limit).all();
  let delivered = 0;
  for (const record of pending) {
    const receipt = await append(env, JSON.parse(record.event_json), 'primary');
    await spool.batch([spool.prepare(`INSERT INTO security_audit_spool_deliveries
      (event_id, primary_sequence, primary_hash) VALUES (?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING`).bind(record.event_id, receipt.checkpoint.sequence, receipt.checkpoint.hash)]);
    delivered++;
  }
  return { delivered, status: 'complete' };
}

export function auditCallOutcomes(records) {
  const calls = new Map();
  for (const record of records) {
    const event = JSON.parse(record.event_json);
    if (event.kind !== 'tool') continue;
    const outcome = event.phase === 'start' ? 'unknown' : event.outcome;
    if (event.phase !== 'start' || !calls.has(event.request_id)) calls.set(event.request_id, outcome);
  }
  return [...calls].map(([request_id, outcome]) => ({ request_id, outcome }));
}

export async function withToolAudit(env, input, run) {
  if (!auditEnabled(env)) return run();
  const requestId = env.AUDIT_REQUEST_ID ?? crypto.randomUUID();
  let unavailable = false;
  const record = async (phase, outcome) => {
    try { await recordAuditEvent(env, { ...input, kind: 'tool', requestId, phase, outcome }); }
    catch { unavailable = true; }
  };
  await record('start', 'unknown');
  try {
    const response = await run();
    let outcome = 'unknown';
    try {
      const envelope = await response.clone().json();
      outcome = !response.ok || envelope.error || envelope.result?.isError ? 'failure' : 'success';
    } catch { /* An unclassified response is never recorded as success. */ }
    await record('complete', outcome);
    if (unavailable) {
      const headers = new Headers(response.headers);
      headers.set('X-Brain-Audit-Status', 'unavailable');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    return response;
  } catch (error) {
    await record('unknown', 'unknown');
    throw error;
  }
}

// Covers malformed, denied and failed ceremonies too, without inspecting a
// request body, credential, redirect or private response. Store helpers below
// each ceremony provide the atomic mutation receipts; these are route outcomes.
export async function withSecurityRequestAudit(env, input, run) {
  if (!auditEnabled(env)) return run();
  const requestId = env.AUDIT_REQUEST_ID ?? crypto.randomUUID();
  await recordAuditEvent(env, { ...input, requestId, phase: 'start', outcome: 'unknown' });
  try {
    const response = await run();
    const outcome = response.ok ? 'success' : (response.status < 500 ? 'denied' : 'failure');
    await recordAuditEvent(env, { ...input, requestId, phase: 'complete', outcome });
    return response;
  } catch (error) {
    try { await recordAuditEvent(env, { ...input, requestId, phase: 'unknown', outcome: 'unknown' }); }
    catch { /* The caller receives the original failure, never a fake success. */ }
    throw error;
  }
}

// Recovery requires a primary receipt; mail uses this exact checkpoint in the
// same transaction. No spool fallback can split security state from notices.
export async function recoverySecurityBatch(env, input, buildStatements) {
  if (!auditEnabled(env) || typeof buildStatements !== 'function') fail('AUDIT_RECOVERY_REQUIRED');
  const event = await eventFor(env, { ...input, kind: 'recovery', action: 'recovery_complete', phase: 'commit', outcome: 'committed' });
  return append(env, event, 'primary', buildStatements);
}

const canonicalRecovery = value => Array.isArray(value) ? '[' + value.map(canonicalRecovery).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalRecovery(value[k])).join(',') + '}'
    : JSON.stringify(value);

// Native audit/outbox adapter. Recipient and credential snapshots are bound by
// the recovery event's keyed actor reference, not merely an editable JSON hash.
export async function verifyRecoveryMailCheckpoint(env, checkpoint, payload) {
  try {
    if (payload?.kind !== 'recovery' || payload.period !== null || payload.events?.length !== 1 ||
        !payload.binding || !(await authenticCheckpoint(env, checkpoint, 'primary'))) return false;
    const row = await env.DB.prepare('SELECT * FROM security_audit_events WHERE sequence=?').bind(checkpoint.sequence).first();
    const event = payload.events[0];
    if (!row || row.event_hash !== checkpoint.hash || row.event_id !== event.event_id ||
        canonicalRecovery(JSON.parse(row.event_json)) !== canonicalRecovery(event) ||
        event.kind !== 'recovery' || event.action !== 'recovery_complete' || event.outcome !== 'committed' ||
        event.actor_ref !== await reference(env, 'actor', hex(await crypto.subtle.digest('SHA-256', bytes(canonicalRecovery(payload.binding)))))) return false;
    return row.event_hash === await eventHash(row.log_id, row.stream, row.sequence, row.previous_hash, JSON.parse(row.event_json));
  } catch { return false; }
}
