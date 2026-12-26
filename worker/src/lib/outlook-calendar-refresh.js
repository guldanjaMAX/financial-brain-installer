import {holdRead,clearRead,appendDueReads,graphItemFault,hasRetry} from './refresh-item-retry.js';
/** Calendar records, retained status and the covered cursor share the source lease. */
import { prepare, preparedPayloadDigest } from './commit-boundary.js';
import { prepareD1RefreshDocument } from './store.js';
import { sanitizeEnvelope, scanEnvelope } from './secret-scan.js';
import { restampFirstPartySourceProvenance, withFirstPartySourceProvenance } from './provenance-receipt.js';
import { GRAPH_ORIGIN, graphId } from './cloud-outlook-reader.js';
import { createOutlookCalendarReader, calendarDeltaUrl } from './cloud-outlook-calendar-reader.js';
import { outlookCalendarInstruction } from './microsoft-calendar-event.js';
import { microsoftCloudAuthority } from './microsoft-cloud-enroll.js';
import { hasMicrosoftCalendarScope } from './microsoft-consent.js';
import { microsoftStatusNotice } from './microsoft-retained-status.js';
import { OUTLOOK_CALENDAR_SOURCE as SOURCE, OUTLOOK_CALENDAR_CURSOR_FORMAT as FORMAT,
  calendarWindow, initialOutlookCalendarCursor } from './outlook-calendar-protocol.js';
export { initialOutlookCalendarCursor, FORMAT as OUTLOOK_CALENDAR_CURSOR_FORMAT };
const fail = code => { throw Object.assign(new Error('Outlook calendar refresh is incomplete.'), { code }); };
const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
  x => x.toString(16).padStart(2, '0')).join('');
const encode = value => { const text = JSON.stringify(value); if (text.length > 60000) fail('cursor'); return text; };
const check = (condition, ...args) => prepare(`/* outlook-calendar-guard */ INSERT INTO sources(name,kind,status,created_at)
  VALUES(CASE WHEN ${condition} THEN 'outlook-calendar' ELSE json_extract('{}','microsoft-calendar-authorization') END,
    'microsoft','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(...args);
function parseCursor(raw) {
  let c; try { c = JSON.parse(raw); } catch { fail('cursor'); }
  if (c?.v !== 1 || typeof c.complete !== 'boolean' || !Number.isSafeInteger(c.sequence) || c.sequence < 0 ||
      c.sequence >= Number.MAX_SAFE_INTEGER || c.detailsMissing !== undefined && typeof c.detailsMissing !== 'boolean' || !Number.isSafeInteger(c.rebaselines) || c.rebaselines < 0 || c.rebaselines >= Number.MAX_SAFE_INTEGER) fail('cursor');
  if (c.previousObservation !== undefined && (typeof c.previousObservation !== 'string' || c.previousObservation.length > 100)) fail('cursor');
  calendarDeltaUrl(c.window, c.link);
  if (c.pending !== null) {
    const p = c.pending;
    if (!Array.isArray(p?.items) || p.items.length > 100 || !Number.isInteger(p.index) || p.index < 0 || p.index > p.items.length ||
        !Number.isSafeInteger(p.observedAt) || p.observedAt < 0 || Boolean(p.next) === Boolean(p.delta) ||
        p.items.some(item => !graphId(item?.id) || typeof item.removed !== 'boolean' || typeof item.cancelled !== 'boolean')) fail('cursor');
    if (p.next !== null) calendarDeltaUrl(c.window, p.next); if (p.delta !== null) calendarDeltaUrl(c.window, p.delta);
  }
  return c;
}
const observation = c => c.window.start + ':' + c.rebaselines;
function receipt(c, complete = false) {
  return prepare(`UPDATE sources SET status=CASE WHEN ${hasRetry(SOURCE)} THEN 'pending' ELSE ? END,
    stale_reason=CASE WHEN ${hasRetry(SOURCE)} THEN 'OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING' ELSE ? END,scope=?,
    last_ingest_at=CASE WHEN ? AND NOT ${hasRetry(SOURCE)} THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE last_ingest_at END,
    last_complete_sweep_at=CASE WHEN ? AND NOT ${hasRetry(SOURCE)} THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END
    WHERE name='outlook-calendar' AND kind='microsoft'`)
    .bind(complete && !c.detailsMissing ? 'ready' : 'pending', c.detailsMissing ? 'OUTLOOK_CALENDAR_EVENT_DETAILS_MISSING' : complete ? null : 'OUTLOOK_CALENDAR_REFRESH_PENDING',
      JSON.stringify({ window_start: c.window.start, window_end: c.window.end, observation: observation(c),
        previous_observation: c.previousObservation ?? null }), Number(complete), Number(complete && !c.detailsMissing));
}
function statusEnvelope(id, state, c, detailsMissing = false) {
  return withFirstPartySourceProvenance({ source_type: SOURCE, source_id: 'status:outlook:event:' + id,
    title: 'Outlook calendar provider status', content: (state === 'active' ? 'Microsoft provider status: active' : microsoftStatusNotice(state)) +
      (detailsMissing ? '\nThe original event details and scheduled date are missing.' : ''),
    date_reliable: false, metadata: { workload: 'retained_status', retained_source_id: 'outlook:event:' + id,
      microsoft_status: state, microsoft_calendar_observation: observation(c) } }, { textSource: 'native', textReliable: true });
}

export function createOutlookCalendarRefreshAdapter({ env, row, accessToken, transport, now = Date.now }) {
  if (row.source !== SOURCE || row.kind !== 'microsoft' || row.mode !== 'cloud') fail('binding');
  return { binding: row.binding, cursorFormat: FORMAT, bridgeVersion: FORMAT,
    origins: [GRAPH_ORIGIN, 'https://login.microsoftonline.com'], async next({ cursor, budget }) {
      const c = parseCursor(cursor), next = structuredClone(c);
      const current = await microsoftCloudAuthority(env);
      if (env.CLOUD_MICROSOFT_ENABLED !== '1' || current.binding !== row.binding || !hasMicrosoftCalendarScope(current.row.scopes)) fail('needs_reconnect');
      const guards = [check(`EXISTS(SELECT 1 FROM microsoft_cloud_connections WHERE tenant_id='primary' AND state_hash=?
        AND account_id=? AND client_id=? AND scopes=? AND token_sealed IS NOT NULL AND last_error IS NULL)
        AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)
        AND EXISTS(SELECT 1 FROM sources WHERE name='outlook-calendar' AND kind='microsoft')`,
      current.row.state_hash, current.row.account_id, current.row.client_id, current.row.scopes,
      current.install.client_slug, current.install.installed_at)];
      const reader = createOutlookCalendarReader({ env, expectedConsent: current.row.state_hash, accessToken, transport, now });
      next.sequence++; next.complete = false;
      const checkpoint = (complete = false) => ({ checkpoint: true, complete, nextCursor: encode(next), guards: [...guards, receipt(next, complete)] });
      // Finish a saved window before rolling it. A resumed nextLink always keeps
      // the initial range; a new range never borrows an older range's delta token.
      if (c.complete && Date.parse(calendarWindow(now()).start) - Date.parse(c.window.start) >= 7 * 86_400_000) {
        next.previousObservation = observation(c); next.detailsMissing = false;
        next.window = calendarWindow(now()); next.link = null; next.pending = null;
        return checkpoint();
      }
      if (!c.pending) {
        try { next.pending = { ...await reader.page(c.window, c.link, budget), index: 0, observedAt: now() }; }
        catch (error) {
          if (error.code !== 'cursor_expired') throw error;
          next.link = null; next.rebaselines++; next.detailsMissing = false;
          delete next.previousObservation; return checkpoint();
        }
        await appendDueReads(env,SOURCE,next,now());
        return checkpoint();
      }
      if (c.pending.index === c.pending.items.length) {
        next.link = c.pending.next ?? c.pending.delta; next.pending = null; next.complete = Boolean(c.pending.delta);
        if (next.complete) delete next.previousObservation;
        return checkpoint(next.complete);
      }
      const change = c.pending.items[c.pending.index], id = 'outlook:event:' + change.id, uid = SOURCE + ':' + id;
      next.pending.index++;
      const prior = await env.DB.prepare('SELECT content_hash,meta,deleted_at FROM documents WHERE doc_uid=?').bind(uid).first();
      guards.push(check(`NOT EXISTS(SELECT 1 FROM documents WHERE doc_uid=?) OR EXISTS
        (SELECT 1 FROM documents WHERE doc_uid=? AND content_hash IS ? AND meta IS ? AND deleted_at IS ?)`,
      uid, uid, prior?.content_hash ?? null, prior?.meta ?? null, prior?.deleted_at ?? null));
      const removed = await env.DB.prepare('SELECT 1 AS removed FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind(uid).first();
      guards.push(check(`${removed ? 'EXISTS' : 'NOT EXISTS'}(SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL)`, uid));
      guards.push(clearRead(SOURCE,change.id));
      if (removed || prior?.deleted_at != null) return checkpoint();
      let detailsMissing = false;
      let state = change.cancelled ? 'cancelled' : change.removed ? 'removed_from_view' : 'active', envelope;
      if (state === 'active' || state === 'cancelled' && !prior) {
        let item;
        try { item = await reader.event(change.id, budget); }
        catch (error) {
          if (error.code === 'not_found') { if (state === 'active') state = 'removed_from_view'; }
          else if (['provider_response', 'response_too_large'].includes(error.code)) detailsMissing = true;
          else if (graphItemFault(error,budget)) {
            guards.pop(); // keep the previous retry count
            guards.push(await holdRead(env,SOURCE,change.id,'event',now()));
            return checkpoint();
          } else throw error;
        }
        if (item?.type === 'seriesMaster') return checkpoint();
        if (item?.isCancelled === true) state = 'cancelled';
        if (item?.isCancelled === false) state = 'active';
        if (item && (state === 'active' || !prior)) {
          // Conversion failures describe this event, not the remaining delta page.
          try {
            const instruction = outlookCalendarInstruction({ ...item, isCancelled: state === 'cancelled' }, env.BRAIN_TIMEZONE || null, { sourceType: SOURCE });
            if (instruction.kind === 'upsert') {
              envelope = restampFirstPartySourceProvenance(sanitizeEnvelope(instruction.envelope), { textSource: 'native', textReliable: true });
              envelope.metadata.microsoft_calendar_observation = observation(c);
              if (scanEnvelope(envelope).shouldRefuse) { envelope = null; detailsMissing = true; }
            } else detailsMissing = true;
          } catch { detailsMissing = true; }
        }
      }
      if (detailsMissing) {
        state = 'unavailable'; next.detailsMissing = true;
        guards.push(await holdRead(env,SOURCE,change.id,'event',now()));
      }
      const envelopes = [];
      if (envelope) envelopes.push(envelope);
      if (state !== 'active' || (envelope && await env.DB.prepare('SELECT 1 AS present FROM documents WHERE doc_uid=? AND deleted_at IS NULL').bind(SOURCE + ':status:' + id).first())) {
        envelopes.push(statusEnvelope(change.id, state, c, detailsMissing || !prior && !envelope));
      }
      if (!envelopes.length) return checkpoint();
      const statements = []; let chunks = 0, textBytes = 0;
      for (const raw of envelopes) {
        const incoming = restampFirstPartySourceProvenance(sanitizeEnvelope(raw), { textSource: 'native', textReliable: true });
        if (scanEnvelope(incoming).shouldRefuse) fail('content_safety');
        // Observation alone is control metadata, not a new semantic revision.
        // Let the canonical builder prove the full event unchanged with its old
        // observation, then advance that observation under the same cursor fence.
        const retained = raw === envelope ? prior : await env.DB.prepare(
          'SELECT content_hash,meta FROM documents WHERE doc_uid=? AND deleted_at IS NULL').bind(SOURCE + ':' + raw.source_id).first();
        const priorObservation = retained?.meta ? JSON.parse(retained.meta).microsoft_calendar_observation : null;
        const currentObservation = incoming.metadata.microsoft_calendar_observation;
        if (typeof priorObservation === 'string') incoming.metadata.microsoft_calendar_observation = priorObservation;
        let prepared = await prepareD1RefreshDocument(env, incoming, { digest: await hash(JSON.stringify(incoming)), observedAt: c.pending.observedAt });
        if (typeof priorObservation === 'string' && priorObservation !== currentObservation) {
          incoming.metadata.microsoft_calendar_observation = currentObservation;
          if (prepared.action === 'unchanged') {
            if (raw !== envelope) guards.push(check('EXISTS(SELECT 1 FROM documents WHERE doc_uid=? AND content_hash IS ? AND meta IS ? AND deleted_at IS NULL)',
              SOURCE + ':' + raw.source_id, retained.content_hash, retained.meta));
            guards.push(prepare(`UPDATE documents SET meta=json_set(meta,'$.microsoft_calendar_observation',?)
              WHERE doc_uid=? AND content_hash IS ? AND meta IS ? AND deleted_at IS NULL`)
              .bind(currentObservation, SOURCE + ':' + raw.source_id, retained.content_hash, retained.meta));
          } else prepared = await prepareD1RefreshDocument(env, incoming, { digest: await hash(JSON.stringify(incoming)), observedAt: c.pending.observedAt });
        }
        statements.push(...prepared.atomic_statements ?? []); chunks += prepared.chunks ?? 0;
        textBytes += new TextEncoder().encode(incoming.content).length;
      }
      if (!statements.length) return checkpoint();
      return { complete: false, nextCursor: encode(next), guards, item: { id, revision: next.sequence + ':' + await hash(JSON.stringify(envelopes)),
        order: next.sequence, payloadHash: await preparedPayloadDigest(statements), textBytes, chunks,
        statements: statements.slice(0, 1), debt: [...statements.slice(1), receipt(next)] } };
    } };
}
