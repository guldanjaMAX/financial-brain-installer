// A made-up owner's Brain for the status answer, and the three doors an owner
// uses: the Brain's own answer route, the computer and the phone. Every name,
// bank, file and number is invented.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { unreadInputsReason } from '../src/lib/unread-inputs.js';

export const ZONE = 'America/Phoenix';
export const NOW = Date.parse('2026-12-22T19:05:00Z'); // Tuesday, 12:05 PM in Phoenix.
export const ZONE_HEADER = 'X-Brain-Owner-Time-Zone';
const localConnector = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));

export async function emptyBrain(t, env = {}) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', async () => { throw Error('network forbidden'); });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production', BRAIN_TIMEZONE: ZONE, ...env } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  f.source = (name, kind, good, { every = 86400, status = 'ready', stale = null, created = '2026-06-01T15:00:00.000Z' } = {}) => f.raw(
    `INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds,stale_reason)
     VALUES (?,?,?,?,?,?,?,?)`, name, kind, status, created, good, good, every, stale);
  f.run = (source, started, { finished = started, error = null, reasons = null, failed = 0 } = {}) => {
    const count = Object.values(reasons ?? {}).reduce((sum, n) => sum + n, 0);
    f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,docs_failed,error,refusal_reason)
      VALUES (?,?,'daily',?,?,?,1,?,?,?)`, `${source}-${started}`, source, Date.parse(started), finished && Date.parse(finished), error || !finished ? 0 : 1, failed, error,
    count ? unreadInputsReason({ version: 1, count, reasons, retrying: 0, review: count }) : null);
  };
  f.document = (source, id, { title = id, date = '2026-12-10T17:00:00Z', saved = date, meta = null, deleted = null } = {}) => f.raw(
    `INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash,meta,deleted_at)
     VALUES (?,?,?,?,?,1,?,?,?,?)`, `${source}:${id}`, source, id, title, Date.parse(date), Date.parse(saved), `hash-${source}-${id}`, meta && JSON.stringify(meta), deleted);
  f.attachment = (mail, status, filename, { sender = 'Pat Example <pat@example.invalid>', date, type, part = '0.1', box = 'mail' } = {}) => f.document(box, `${mail}#mime${part}`,
    { date, meta: { extracted_as: 'gmail_attachment', attachment: { filename, status, sender, ...(type === undefined ? {} : { mime_type: type }) } } });
  f.bank = (ref, name, good, { status = 'connected', error = null } = {}) => {
    f.raw(`INSERT INTO bank_feed_items(item_ref,institution_label,access_ciphertext,access_iv,environment,status,status_detail,connected_at,last_synced_at)
      VALUES (?,?,'c3ludGhldGljY2lwaGVydGV4dA==','c3ludGhldGljaXY=','production',?,?,'2026-03-20T15:00:00.000Z',?)`, ref, name, status, error, good);
    f.raw(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at)
      VALUES (?,'2026-01-01','2026-12-01','2026-12-01','2026-12-23T18:00:00.000Z',?)`, ref, good ?? '2026-12-22T18:53:45.000Z');
    f.raw(`INSERT INTO bank_feed_health(tenant_id,item_ref,last_attempt_at,last_successful_sync_at,last_error_code) VALUES ('primary',?,?,?,?)`,
      ref, '2026-12-22T18:53:45.000Z', good, error);
  };
  f.link = (item, slug, bank, business = 'owner-business') => {
    const ref = 'sfa_' + createHash('sha256').update(slug).digest('hex').slice(0, 32);
    f.raw(`INSERT INTO simplefin_account_assignments(item_ref,provider_account_id,source_account_id,account_ref,account_label,institution_label,currency,entity_slug,first_seen_at,last_seen_at)
      VALUES (?,?,?,?,?,?,'USD',?,'2026-03-20T15:00:00.000Z','2026-12-22T18:53:45.000Z')`, item, 'key-' + slug, 'source-' + slug, ref, slug, bank, business);
    return ref;
  };
  f.account = (slug, label, mask, bank, item, { kind = 'checking', status = 'open', opened = null, closed = null } = {}) => f.raw(`INSERT INTO fin_accounts
    (account_slug,entity_slug,external_ref,source_feed,institution,label,mask,account_kind,balance_role,currency,feed_mode,status,opened_on,closed_on,provenance,basis_state,recorded_at)
    VALUES (?,'owner-business',?,?,?,?,?,?,?,'USD',?,?,?,?,?,'confirmed','2026-03-20T15:00:00.000Z')`, slug, item ? f.link(item, slug, bank) : null,
  item ? 'bank-feed:' + item : null, bank, label, mask, kind, ['card', 'loan'].includes(kind) ? 'liability' : 'asset', item ? 'live' : 'manual', status, opened, closed, item ? 'feed' : 'owner_stated');
  f.rowsIn = (slug, months, { year = 2026, day = '05', item = null } = {}) => months.forEach(month => {
    const posted = `${year}-${String(month).padStart(2, '0')}-${month === 12 && year === 2026 ? '21' : day}`;
    f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,source_feed,posted_on,amount_minor,direction,currency,pending,provenance,basis_state,recorded_at)
      VALUES (?,?,?,?,4321,'outflow','USD',0,?,'confirmed',?)`, `${slug}-${posted}`, slug, item ? 'bank-feed:' + item : null, posted, item ? 'feed' : 'owner_stated', posted);
  });
  return f;
}
export const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** One working owner's Brain with the usual small troubles in it. */
export async function brain(t, env) {
  const f = await emptyBrain(t, env);
  f.source('mail', 'gmail', '2026-12-22T16:38:00.000Z');
  f.run('mail', '2026-12-22T16:38:00.000Z', { reasons: { attachment: 3 } });
  f.source('calendar', 'calendar', '2026-12-21T23:12:00.000Z');
  f.source('drive', 'drive', '2026-12-18T16:40:00.000Z', { status: 'indexing', stale: 'DRIVE_CHECKPOINT_PENDING' });
  f.run('drive', '2026-12-18T16:40:00.000Z', { reasons: { scan: 2, too_large: 1, password_protected: 2 } });
  f.run('drive', '2026-12-22T17:30:00.000Z', { finished: null });
  f.source('orders', 'custom_api', '2026-12-22T14:20:00.000Z');
  f.source('phone-texts', 'imessage', '2026-12-22T15:05:00.000Z', { stale: 'IMESSAGE_OPEN_CONVERSATIONS' });
  f.source('zoom', 'zoom', '2026-12-22T14:55:00.000Z');
  f.document('drive', 'file-1', { title: 'Lease', saved: '2026-12-22T08:10:00Z' }); // The last saved document, 1:10 AM in Phoenix.
  f.attachment('mail-1', 'encrypted', 'Statement November.pdf', { date: '2026-12-20T17:00:00Z' });
  f.attachment('mail-2', 'file_limit', 'Site photos.zip', { date: '2026-12-15T17:00:00Z', sender: '"Robin Sample" <robin@example.invalid>' });
  f.attachment('mail-3', 'unsupported', 'invite.ics', { type: 'text/calendar', date: '2026-12-21T17:00:00Z' });
  f.attachment('mail-4', 'extracted', 'Quote.pdf', { date: '2026-12-21T18:00:00Z' });
  f.bank('item-juniper', 'Juniper Bank', '2026-12-22T18:53:45.000Z');
  f.bank('item-saguaro', 'Saguaro Credit Union', '2026-12-18T15:00:00.000Z', { status: 'reauth_required', error: 'simplefin_login_required' });
  f.account('juniper-checking', 'Checking', '1234', 'Juniper Bank', 'item-juniper');
  f.rowsIn('juniper-checking', range(4, 12), { item: 'item-juniper' });
  f.account('juniper-old', 'Checking', '1234', 'Juniper Bank', null); // The same account, from an older bank file.
  f.rowsIn('juniper-old', range(1, 3));
  f.account('juniper-savings', 'Savings', '5678', 'Juniper Bank', 'item-juniper', { kind: 'savings' });
  f.rowsIn('juniper-savings', [1, 2, 6, 11, 12], { item: 'item-juniper' });
  f.account('juniper-reserve', 'Reserve', '3456', 'Juniper Bank', 'item-juniper', { kind: 'savings' });
  f.account('saguaro-card', 'Card', '9012', 'Saguaro Credit Union', 'item-saguaro', { kind: 'card' });
  f.rowsIn('saguaro-card', range(1, 12), { item: 'item-saguaro' });
  return f;
}

export const ask = async (f, q, headers = {}) => {
  const response = await f.post('/api/rag/think', { q }, { ...await f.ownerHeaders(), ...headers });
  assert.equal(response.status, 200);
  return response.json();
};
/** The real local connector against the same Worker. Only the socket and the computer's clock are replaced. An `older` Worker does not know the zone header. */
export const computer = (f, { profile = 'owner-assistant', paths = [], older = false } = {}) => async (method, params = {}) => {
  const replies = [];
  await localConnector({ PROFILE: profile, localAsOf: () => ({ date: '2026-12-22', time_zone: ZONE }), ok: (_id, reply) => replies.push(reply),
    fetchWithBrainCredential: (_fetch, url, options) => {
      paths.push(new URL(url).pathname + new URL(url).search);
      const headers = new Headers(options.headers);
      headers.set('X-Admin-Key', f.env.ADMIN_KEY);
      if (older) headers.delete(ZONE_HEADER);
      return f.worker.fetch(new Request(url, { ...options, headers }), f.env, { waitUntil() {} });
    } }, `handle(${JSON.stringify({ id: 1, method, params })})`).result;
  assert.equal(replies.length, 1);
  return replies[0];
};
export const health = async (f, args = {}, options) => JSON.parse((await computer(f, options)('tools/call', { name: 'brain_health', arguments: args })).content[0].text);
/** The real phone and claude.ai route with a saved access token. */
export const phone = (f, scope = 'librarian') => {
  const token = randomBytes(24).toString('base64url');
  f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at) VALUES (?,'fixture-client',?,1,?,?)`,
    createHash('sha256').update(token).digest('hex'), scope, NOW, NOW + 60_000);
  return async (method, params = {}) => {
    const response = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer ' + token });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
};
export const calmWords = text => {
  assert.doesNotMatch(text, /\bUTC\b|\bGMT\b|\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}/, 'no machine time');
  assert.doesNotMatch(text, /[A-Z]{3,}_[A-Z_]{3,}|item-|sfa_|juniper-|\breceipt|projection|corpus|undefined|\bnull\b|NaN/, 'no codes');
  assert.doesNotMatch(text, /\$|\b43\.21\b|\bUSD\b/, 'no dollar figure');
};
