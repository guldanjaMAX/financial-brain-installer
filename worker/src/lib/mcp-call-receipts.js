import { mcpProtocolError } from './mcp-transport.js';

const TTL = 5 * 60_000;
const te = new TextEncoder();
async function digest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(value)))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function canonical(value, depth = 0) {
  if (depth > 64) throw new Error('request nesting exceeds the receipt budget');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
    .map(key => [key, canonical(value[key], depth + 1)]));
  return value;
}

// Every retry is authenticated by the router BEFORE this store is consulted.
// Idempotency-Key identifies a logical retry across RPC ids; absent that header,
// only the same RPC id plus exact arguments is a retry. A fresh id is new work.
export async function claimMcpCall(env, request, message, grant, version) {
  const key = request.headers.get('Idempotency-Key');
  if (key !== null && !/^[\x21-\x7e]{1,128}$/.test(key)) {
    return { response: mcpProtocolError(message.id, -32602, 'Invalid idempotency key') };
  }
  const now = Date.now();
  // Bounded opportunistic retention. Never remove uncertain paid work, and
  // never scan or rewrite corpus, financial, or security-audit records.
  await env.DB.prepare(`DELETE FROM mcp_call_receipts WHERE request_key IN
    (SELECT request_key FROM mcp_call_receipts WHERE state='complete' AND expires_at<=? LIMIT 100)`)
    .bind(now).run();
  const requestDigest = await digest(JSON.stringify(canonical({ version, name: message.params.name,
    arguments: message.params.arguments || {} })));
  const identity = key === null ? ['rpc', typeof message.id, message.id, requestDigest] : ['logical', key];
  // A rotated bearer represents the same immutable consent. Authentication
  // still runs before every replay; a new consent or epoch has its own key.
  const authority = grant.consentGrantId
    ? ['consent', grant.consentGrantId, grant.authorizationEpoch, grant.ownerGeneration, grant.resource]
    : ['bearer', grant.tokenHash];
  const requestKey = await digest(JSON.stringify([authority, grant.clientId, grant.profile, identity]));
  const prior = await env.DB.prepare('SELECT request_digest,state,result_json,expires_at FROM mcp_call_receipts WHERE request_key=?')
    .bind(requestKey).first();
  // An abandoned pending receipt is NEVER automatically retried: its paid work
  // may still be running. Its recovery is a separate owner-reviewed operation.
  if (prior?.state === 'complete' && prior.expires_at <= now) {
    await env.DB.prepare("DELETE FROM mcp_call_receipts WHERE request_key=? AND state='complete' AND expires_at<=?")
      .bind(requestKey, now).run();
  }
  const claim = await env.DB.prepare(`INSERT INTO mcp_call_receipts
    (request_key,request_digest,state,created_at,expires_at) VALUES (?,?,'pending',?,?)
    ON CONFLICT(request_key) DO NOTHING RETURNING request_key`)
    .bind(requestKey, requestDigest, now, now + TTL).first();
  if (!claim) {
    const existing = await env.DB.prepare('SELECT request_digest,state,result_json FROM mcp_call_receipts WHERE request_key=?')
      .bind(requestKey).first();
    if (existing?.request_digest !== requestDigest) return { response: mcpProtocolError(message.id, 40901,
      'The retry key already identifies different tool arguments', 409, { code: 'MCP_RETRY_CONFLICT' }) };
    if (existing.state === 'complete') return { result: JSON.parse(existing.result_json) };
    return { pending: true };
  }
  return { async complete(result) {
    await env.DB.prepare("UPDATE mcp_call_receipts SET state='complete',result_json=?,expires_at=? WHERE request_key=? AND request_digest=? AND state='pending'")
      .bind(JSON.stringify(result), Date.now() + TTL, requestKey, requestDigest).run();
  } };
}
