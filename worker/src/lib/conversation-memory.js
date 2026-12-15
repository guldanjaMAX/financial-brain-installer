import { jsonResponse, privateNoStore, validateAdminKey } from './core.js';
import { sha256Hex } from './auth-store.js';
import { backendOf, D1 } from './store.js';
import {
  CONVERSATION_CONTEXT, CONVERSATION_MAX_BYTES, CONVERSATION_POLICY_PATH, CONVERSATION_READ_PATH,
  CONVERSATION_SAVE_PATH, validateConversationRead, validateConversationSummary,
} from './conversation-memory-contract.js';

export const CONVERSATION_OWNER = 'primary';
const DEFAULT_POLICY = Object.freeze({ conversation_summaries_enabled: false, revision: 0, updated_at: null });
const unavailable = () => ({
  complete: false, policy: null, code: 'conversation_unavailable',
  error: 'Saved chat summaries could not be checked. Try again.',
});
const failed = (code, error) => ({ saved: false, code, error });
export async function readConversationPolicy(env, { canSave = true, needsApproval = false, writesPaused = false } = {}) {
  if (backendOf(env) !== D1 || !env.DB) return null;
  try {
    // Old on-request saves can exist even when there is no policy row.
    const row = await env.DB.prepare(`SELECT conversation_summaries_enabled, revision, updated_at,
        (SELECT MAX(saved_at) FROM conversation_summaries WHERE owner_id = ?) AS last_saved_at
      FROM (SELECT 1) LEFT JOIN conversation_summary_policy ON owner_id = ?`)
      .bind(CONVERSATION_OWNER, CONVERSATION_OWNER).first();
    const enabled = row.conversation_summaries_enabled === 1;
    return { ...(row.revision ? row : DEFAULT_POLICY), conversation_summaries_enabled: enabled,
      last_saved_at: row.last_saved_at,
      save_status: !enabled || writesPaused ? 'Read only' : needsApproval ? 'Needs approval' : canSave ? 'Can save' : 'Read only' };
  } catch {
    return null;
  }
}

async function setPolicy(env, enabled) {
  await env.DB.prepare(`INSERT INTO conversation_summary_policy
      (owner_id, conversation_summaries_enabled, revision, updated_at) SELECT ?, ?, 1, ? WHERE ? = 1
      OR EXISTS (SELECT 1 FROM conversation_summary_policy WHERE owner_id = ?)
    ON CONFLICT(owner_id) DO UPDATE SET conversation_summaries_enabled=excluded.conversation_summaries_enabled,
      revision=conversation_summary_policy.revision + 1, updated_at=excluded.updated_at
    WHERE conversation_summary_policy.conversation_summaries_enabled <> excluded.conversation_summaries_enabled`)
    .bind(CONVERSATION_OWNER, Number(enabled), new Date().toISOString(), Number(enabled), CONVERSATION_OWNER).run();
  return readConversationPolicy(env);
}

export async function saveConversation(env, args, { channel, grant, now = Date.now, writesPaused = false }) {
  if (writesPaused) return failed('conversation_paused', 'Brain writes are paused for an upgrade or rollback.');
  if (backendOf(env) !== D1 || !env.DB) return failed('conversation_unavailable', 'Saved chat summaries are unavailable.');
  if (channel === 'remote_mcp' && grant?.boundaries?.automatic_chat_summaries !== true) {
    return failed('conversation_approval_required', 'This connection needs owner approval for automatic chat summaries.');
  }
  const checked = validateConversationSummary(args);
  if (checked.code) return { saved: false, ...checked };
  const id = await sha256Hex(checked.serialized);
  const savedAt = new Date(now()).toISOString();

  // Both statements require a live ON row, including receipt lookups for exact retries.
  const active = 'p.owner_id = ? AND p.conversation_summaries_enabled = 1';
  const generation = '(SELECT session_generation FROM install_state WHERE id = 1)';
  const gate = grant?.consentGrantId ? `EXISTS (
      SELECT 1 FROM connector_grants g JOIN connector_token_grants tg ON tg.grant_id = g.grant_id
      JOIN oauth_tokens t ON t.token_hash = tg.token_hash
      JOIN oauth_refresh_families f ON f.family_id = t.family_id AND f.grant_id = g.grant_id
      JOIN oauth_clients c ON c.client_id = g.client_id
      WHERE g.grant_id = ? AND t.token_hash = ? AND g.owner_id = ? AND g.revoked_at IS NULL
        AND g.scope = 'structured-contributor' AND json_extract(g.boundaries_json, '$.automatic_chat_summaries') = 1
        AND t.revoked_at IS NULL AND f.revoked_at IS NULL
        AND g.expires_at > ? AND t.expires_at > ? AND f.expires_at > ?
        AND c.authorization_epoch = g.client_authorization_epoch
        AND g.authorization_epoch = ${generation}
    )` : grant ? `EXISTS (
      SELECT 1 FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
      WHERE t.token_hash = ? AND t.family_id IS NULL AND t.revoked_at IS NULL AND t.expires_at > ?
        AND t.session_generation = ${generation} AND c.renewal_required = 0
        AND t.scope = 'structured-contributor' AND t.authorization_epoch = c.authorization_epoch
    )` : 'true';
  const time = now();
  const bindings = grant?.consentGrantId ? [grant.consentGrantId, grant.tokenHash, CONVERSATION_OWNER, time, time, time]
    : grant ? [grant.tokenHash, time] : [];
  try {
    const [, receipt] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO conversation_summaries
        (owner_id, id, saved_at, policy_revision, channel, title, as_of, summary_json)
        SELECT p.owner_id, ?, ?, p.revision, ?, ?, ?, ? FROM conversation_summary_policy p
        WHERE ${active} AND ${gate} ON CONFLICT(owner_id, id) DO NOTHING`).bind(
          id, savedAt, channel, checked.summary.title, checked.summary.as_of, checked.serialized, CONVERSATION_OWNER, ...bindings),
      env.DB.prepare(`SELECT s.id, s.saved_at, s.policy_revision, s.channel, s.confidence
        FROM conversation_summary_policy p LEFT JOIN conversation_summaries s
          ON s.owner_id = p.owner_id AND s.id = ? AND s.summary_json = ? AND ${gate}
        WHERE ${active}`).bind(id, checked.serialized, ...bindings, CONVERSATION_OWNER),
    ]);
    const stored = receipt.results?.[0];
    if (!stored) return failed('conversation_disabled', 'Chat summaries are OFF. This call stored no summary.');
    return stored.id ? { saved: true, ...stored, message: 'Saved one chat summary.' }
      : failed('conversation_permission_changed', 'Connection permission changed. This call stored no summary.');
  } catch {
    return failed('conversation_receipt_unconfirmed', 'The Brain could not confirm the save. Check saved summaries before retrying.');
  }
}

export async function recallConversations(env, args, permissions) {
  const policy = await readConversationPolicy(env, permissions);
  if (!policy) return unavailable();
  if (!validateConversationRead(args)) return { complete: false, policy, code: 'conversation_invalid_read',
    error: 'Use recent, search with a topic, or read with a summary ID. List limits are 1 through 10.' };
  try {
    const base = { policy, guidance: CONVERSATION_CONTEXT };
    if (args.mode === 'read') {
      const row = await env.DB.prepare(`SELECT id, saved_at, channel, confidence, summary_json FROM conversation_summaries
        WHERE owner_id = ? AND id = ?`).bind(CONVERSATION_OWNER, args.id).first();
      if (!row) return { ...base, complete: true, results: [], message: 'No saved chat summary matched that ID.' };
      const { summary_json, ...details } = row;
      return { ...base, complete: true, results: [{ ...details, summary: JSON.parse(summary_json) }] };
    }
    const before = args.before_id && await env.DB.prepare(`SELECT saved_at, id FROM conversation_summaries
      WHERE owner_id = ? AND id = ?`).bind(CONVERSATION_OWNER, args.before_id).first();
    if (args.before_id && !before) return { ...base, complete: false, code: 'conversation_cursor_unavailable',
      error: 'This summary page could not be checked. Start the read again without the cursor.' };
    const limit = args.limit ?? 3;
    const searching = args.mode === 'search';
    const scanLimit = searching ? 64 : limit;
    // Search a bounded index window and return metadata only. Evaluate Unicode
    // case in JavaScript because SQLite lower() only folds ASCII by default.
    const result = await env.DB.prepare(`SELECT id, saved_at, channel, confidence, title, as_of${searching ? ', summary_json' : ''}
      FROM conversation_summaries WHERE owner_id = ? ${before ? 'AND (saved_at, id) < (?, ?)' : ''}
      ORDER BY saved_at DESC, id DESC LIMIT ?`).bind(
        CONVERSATION_OWNER, ...(before ? [before.saved_at, before.id] : []), scanLimit + 1).all();
    if (result.success === false || !Array.isArray(result.results)) throw new Error('Incomplete conversation page');
    const window = result.results.slice(0, scanLimit);
    const topic = args.query?.trim().toLowerCase();
    const matches = searching ? window.filter(row => Object.values(JSON.parse(row.summary_json))
      .flat().some(value => value.toLowerCase().includes(topic))) : window;
    const page = matches.slice(0, limit);
    const cursor = matches.length > limit ? page.at(-1) : result.results.length > scanLimit ? window.at(-1) : null;
    return { ...base, complete: !cursor, results: page.map(({ summary_json, ...row }) => row),
      ...(cursor ? { next_before_id: cursor.id, message: 'This read is partial. Continue with next_before_id.' }
        : page.length ? {} : { message: 'No saved chat summaries matched this read.' }) };
  } catch {
    return { ...unavailable(), policy };
  }
}

const reply = (data, status = 200) => privateNoStore(jsonResponse(data, status));

async function boundedJson(request) {
  const reader = request.body?.getReader();
  const invalid = () => ({ error: reply(failed('conversation_invalid', 'Send one valid JSON object.'), 400) });
  if (!reader) return invalid();
  const buffer = new Uint8Array(CONVERSATION_MAX_BYTES);
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (used + value.byteLength > buffer.length) {
        await reader.cancel().catch(() => {});
        return { error: reply(failed('conversation_too_large', 'A chat summary can contain up to 8 KiB.'), 413) };
      }
      buffer.set(value, used);
      used += value.byteLength;
    }
    return { body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used))) };
  } catch {
    return invalid();
  } finally {
    reader.releaseLock();
  }
}

// Both policy routes authenticate the caller before entering this handler.
export async function handleConversationPolicy(env, request, { writesPaused }) {
  if (request.method === 'GET') {
    const policy = await readConversationPolicy(env, { writesPaused });
    return policy ? reply(policy) : reply(unavailable(), 503);
  }
  if (request.method !== 'POST') return reply({ code: 'method_not_allowed' }, 405);
  const { body, error } = await boundedJson(request);
  if (error) return error;
  if (body === null || typeof body !== 'object' || Object.keys(body).length !== 1 ||
      typeof body.conversation_summaries_enabled !== 'boolean') return reply({ code: 'conversation_invalid_policy' }, 400);
  // Disabling saves remains available during an upgrade.
  if (writesPaused && body.conversation_summaries_enabled) return reply({ code: 'conversation_paused' }, 503);
  try {
    if (!await readConversationPolicy(env)) return reply(unavailable(), 503);
    const policy = await setPolicy(env, body.conversation_summaries_enabled);
    return policy ? reply(policy) : reply(unavailable(), 503);
  } catch {
    return reply(unavailable(), 503);
  }
}

export async function handleConversationAdmin(env, request, path, options) {
  if (!validateAdminKey(request, env)) return reply({ code: 'owner_required' }, 403);
  if (path === CONVERSATION_POLICY_PATH) return handleConversationPolicy(env, request, options);
  if (request.method !== 'POST') return reply({ code: 'method_not_allowed' }, 405);
  const { body, error } = await boundedJson(request);
  if (error) return error;
  if (path === CONVERSATION_READ_PATH) return reply(await recallConversations(env, body, options));
  if (path === CONVERSATION_SAVE_PATH) return reply(await saveConversation(env, body, { channel: 'local_mcp', writesPaused: options.writesPaused }));
  return reply({ code: 'not_found' }, 404);
}
