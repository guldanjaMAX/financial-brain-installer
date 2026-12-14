import { SAVE_IMAGE_BASE64_CHARS, SAVE_IMAGE_LIMIT_NOTE } from './save-anything-schema.js';

// One URL serves the initialization era and the per-request-metadata era.
// Validation precedes authentication bookkeeping and every protected read.
export const MCP_CURRENT = '2026-07-28';
export const MCP_LEGACY = Object.freeze(['2025-03-26', '2025-06-18', '2025-11-25']);
export const MCP_BODY_BYTES = 65_536;
const MCP_PHOTO_BODY_BYTES = SAVE_IMAGE_BASE64_CHARS + MCP_BODY_BYTES;
export const mcpPilot = env => env.MCP_DUAL_ERA_PILOT === '1' ||
  env.BRAIN_CONNECTOR_CONSENT_PILOT === '1' || env.CONNECTOR_RENEWAL_PILOT === '1';
export const mcpVersions = env => mcpPilot(env) ? [MCP_CURRENT, ...MCP_LEGACY] : [...MCP_LEGACY, '2024-11-05'];
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function mcpProtocolError(id, code, message, status = 400, data, headers = {}) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }),
    error: { code, message, ...(data ? { data } : {}) } }), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', ...headers },
  });
}

function originAllowed(request, url, env) {
  const origin = request.headers.get('Origin');
  if (origin === null) return true; // Native/cloud clients legitimately omit it.
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || parsed.protocol !== 'https:') return false;
    if (origin === url.origin) return true;
    // Deployment configuration, never a client label or OAuth metadata claim.
    const allowed = JSON.parse(env.MCP_ALLOWED_ORIGINS || '[]');
    return Array.isArray(allowed) && allowed.includes(origin);
  } catch { return false; }
}

async function readBoundedMessage(request) {
  const declared = request.headers.get('Content-Length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MCP_PHOTO_BODY_BYTES)) return { tooLarge: true, overPhotoLimit: true };
  const reader = request.body?.getReader();
  if (!reader) return { invalid: true };
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MCP_PHOTO_BODY_BYTES) {
        await reader.cancel();
        return { tooLarge: true, overPhotoLimit: true };
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    const message = JSON.parse(body);
    const photoSave = message?.method === 'tools/call' && message.params?.name === 'remember' && message.params?.arguments?.kind === 'photo';
    const image = message?.params?.arguments?.content_base64;
    if (size > MCP_BODY_BYTES && (!photoSave || typeof image !== 'string' ||
        size - image.length > MCP_BODY_BYTES)) return { tooLarge: true };
    return { message };
  } catch { return { invalid: true }; }
  finally { reader.releaseLock(); }
}

function headerNameValue(value) {
  if (value === null) return null;
  if (value.startsWith('=?base64?') && value.endsWith('?=')) {
    try {
      const bytes = Uint8Array.from(atob(value.slice(9, -2)), char => char.charCodeAt(0));
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { return null; }
  }
  return /^[\x20-\x7e]+$/.test(value) && value.trim() === value ? value : null;
}

export async function prepareMcpRequest(env, request, url) {
  // The released default path predates the pilot's protocol/origin/body rules.
  // Opting in may select the new contract; an ordinary update cannot silently
  // reject a previously supported reader before its answer dependency runs.
  if (!mcpPilot(env) && request.headers.get('MCP-Protocol-Version') !== MCP_CURRENT) return {};
  const fail = (id, code, message, status, data, headers) => ({ response: mcpProtocolError(id, code, message, status, data, headers) });
  if (!originAllowed(request, url, env)) return fail(undefined, -32600, 'Invalid request origin', 403, { code: 'MCP_ORIGIN_INVALID' });
  if (request.method !== 'POST') return fail(undefined, -32600, 'Use POST for MCP messages', 405, undefined, { Allow: 'POST' });
  const parsed = await readBoundedMessage(request);
  if (parsed.tooLarge) return fail(undefined, -32600, 'MCP request body exceeds the byte limit' +
    (parsed.overPhotoLimit ? '. ' + SAVE_IMAGE_LIMIT_NOTE : ''), 413, { code: 'MCP_BODY_TOO_LARGE' });
  if (parsed.invalid) return fail(undefined, -32700, 'Request body must be UTF-8 JSON', 400);
  const m = parsed.message;
  if (!object(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string' || !m.method ||
      (Object.hasOwn(m, 'id') && !(typeof m.id === 'string' || Number.isSafeInteger(m.id))) ||
      (Object.hasOwn(m, 'params') && !object(m.params)) || 'result' in m || 'error' in m) {
    return fail(undefined, -32600, 'Malformed JSON-RPC request', 400);
  }
  const notification = !Object.hasOwn(m, 'id');
  const meta = m.params?._meta;
  const bodyVersion = meta?.['io.modelcontextprotocol/protocolVersion'];
  const header = request.headers.get('MCP-Protocol-Version');
  const version = header ?? (m.method === 'initialize' ? m.params?.protocolVersion : '2025-03-26');
  const supported = mcpVersions(env);
  // Legacy initialize negotiates an implemented legacy revision. It must
  // never pretend HTTP+SSE (2024-11-05) works on this POST-only endpoint.
  if (m.method !== 'initialize' && !supported.includes(version) || header && !supported.includes(header)) {
    return fail(m.id, -32022, 'Unsupported protocol version', 400, { supported, requested: version });
  }
  const modern = version === MCP_CURRENT;
  if (modern || bodyVersion === MCP_CURRENT) {
    if (header !== bodyVersion || request.headers.get('Mcp-Method') !== m.method ||
        (m.method === 'tools/call' && headerNameValue(request.headers.get('Mcp-Name')) !== m.params?.name)) {
      return fail(m.id, -32020, 'Header mismatch', 400);
    }
    if (!object(meta) || typeof bodyVersion !== 'string' || !object(meta['io.modelcontextprotocol/clientCapabilities'])) {
      return fail(m.id, -32602, 'Required per-request metadata is missing or invalid', 400);
    }
  }
  // Never execute a tool as a notification. A notification has no response
  // channel on which to deliver its answer, result limits, or receipt.
  if (notification && (modern || !['notifications/initialized','notifications/cancelled'].includes(m.method))) {
    return fail(undefined, -32600, 'Unsupported client notification', 400);
  }
  if (!notification && m.method.startsWith('notifications/')) return fail(m.id, -32600, 'Notifications cannot have request ids', 400);
  if (m.method === 'tools/call' && (typeof m.params?.name !== 'string' || !m.params.name ||
      (Object.hasOwn(m.params, 'arguments') && !object(m.params.arguments)))) {
    return fail(m.id, -32602, 'Tool name and object arguments are required', 400);
  }
  return { message: m, version, modern };
}
