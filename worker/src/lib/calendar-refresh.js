import {holdRead,clearRead,dueReads,hasRetry} from './refresh-item-retry.js';
import { prepare, preparedPayloadDigest } from './commit-boundary.js';
import { gmailAuthority, installationAuthority } from './gmail-refresh.js';
import { gmailDigest } from './gmail-refresh-protocol.js';
import { CALENDAR_READONLY_SCOPE, googleCloudAccessToken } from './google-consent.js';
import { buildEnvelope } from './google-calendar-event.js';
import { keepSingleDates, singleDateOf } from './calendar-single-dates.js';
import { restampFirstPartySourceProvenance } from './provenance-receipt.js';
import { sanitizeEnvelope, scanEnvelope } from './secret-scan.js';
import { prepareD1RefreshDocument } from './store.js';
import { CALENDAR_REFRESH_FORMAT, CALENDAR_ORIGINS, calendarFailure, calendarEventOptions,
  calendarTransition, parseCalendarBinding, parseCalendarScope, readCalendarProposal } from './calendar-refresh-protocol.js';

const encode = JSON.stringify;
const textEncoder = new TextEncoder();
const nowSQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const check = (condition, ...args) => prepare(`/* calendar-refresh-guard */ INSERT INTO sources(name,kind,status,created_at)
  VALUES(CASE WHEN ${condition} THEN 'calendar' ELSE json_extract('{}','refresh-fence') END,
    'calendar','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(...args);

export async function calendarRefreshBinding(env, scope) {
  const current = await gmailAuthority(env);
  if (!current.scopes.split(/\s+/).includes(CALENDAR_READONLY_SCOPE)) throw calendarFailure();
  return encode({ v: 1, installation: current.installation, consent: current.state_hash, scope });
}

function currentPlan(env) {
  const calendar = JSON.parse(env.GOOGLE_CLOUD_SOURCES ?? '{}').calendar;
  if (calendar?.writers_quiescent !== true) throw calendarFailure();
  return parseCalendarScope(calendar.scope);
}

export function calendarRefreshRegistration({ now = Date.now } = {}) {
  return ({ env, row }) => {
    const binding = parseCalendarBinding(row.binding);
    const scope = binding.scope;
    const scopeText = encode(scope);
    if (row.source !== 'calendar' || row.kind !== 'calendar' ||
        row.mode === 'cloud' && encode(currentPlan(env)) !== scopeText) throw calendarFailure();
    const options = calendarEventOptions(scope);
    async function authority() {
      const current = row.mode === 'cloud' ? await gmailAuthority(env) : await installationAuthority(env);
      const saved = await env.DB.prepare("SELECT scope FROM sources WHERE name='calendar' AND kind='calendar'").first();
      if (saved?.scope !== scopeText || current.installation !== binding.installation ||
          row.mode === 'cloud' && (current.state_hash !== binding.consent ||
            !current.scopes.split(/\s+/).includes(CALENDAR_READONLY_SCOPE))) throw calendarFailure();
      return current;
    }
    async function build(proposal, cursor, current) {
      const unit = calendarTransition(proposal, cursor, scope);
      if (proposal.retryId && !(await dueReads(env,row.source,now())).includes(proposal.retryId)) throw calendarFailure();
      const guards = [check(`EXISTS(SELECT 1 FROM sources WHERE name='calendar' AND kind='calendar' AND scope=?)
        AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)`,
        scopeText, current.client_slug, current.installed_at)];
      if (row.mode === 'cloud') guards.push(check(`EXISTS(SELECT 1 FROM google_cloud_connections
        WHERE tenant_id='primary' AND state_hash=? AND token_sealed IS NOT NULL AND scopes=? AND client_id=? AND redirect_uri=?)`,
        binding.consent, current.scopes, env.GOOGLE_CLIENT_ID, env.GOOGLE_OAUTH_REDIRECT_URI));
      // The status statement follows ledger changes, including a failure
      // on the last event. A quiet sync cannot clear a missing event.
      const eventId=proposal.retryId ?? proposal.event?.id;
      const beforeStatus=guards.length;
      let afterStatus=beforeStatus;
      const defer=async () => {
        // Preserve identity and removal checks, discard the provisional
        // success receipt and clear operation when this read is incomplete.
        guards.splice(beforeStatus,afterStatus-beforeStatus);
        guards.push(await holdRead(env,row.source,eventId,'event',now()));
        guards.push(prepare("UPDATE sources SET status='pending',stale_reason=COALESCE(stale_reason,'CALENDAR_REFRESH_PENDING') WHERE name='calendar'"));
        return {...unit,guards};
      };
      if (proposal.retryId && !proposal.event) return defer();
      if (eventId) guards.push(clearRead(row.source,eventId));
      if (unit.complete) guards.push(prepare(`UPDATE sources SET last_ingest_at=${nowSQL},
        status=CASE WHEN stale_reason IS NULL OR stale_reason='CALENDAR_REFRESH_PENDING' THEN 'ready' ELSE status END,
        stale_reason=CASE WHEN stale_reason='CALENDAR_REFRESH_PENDING' THEN NULL ELSE stale_reason END
        WHERE name='calendar' AND NOT ${hasRetry('calendar')}`));
      else guards.push(prepare(`UPDATE sources SET status='indexing',stale_reason=COALESCE(stale_reason,'CALENDAR_REFRESH_PENDING')
        WHERE name='calendar'`));
      afterStatus=guards.length;
      if (!proposal.event) return { ...unit, guards };

      let result;
      try { result=buildEnvelope(proposal.event, options); }
      catch (error) {
        if (error instanceof TypeError && eventId) return defer();
        throw error;
      }
      const uid = 'calendar:' + result.source_id;
      const prior = await env.DB.prepare('SELECT meta,date_source,deleted_at FROM documents WHERE doc_uid=?').bind(uid).first();
      const meta = prior ? JSON.parse(prior.meta) : null;
      if (prior && (!/^calendar:(?:event_start|all_day_start)$/.test(prior.date_source) ||
          meta?.calendar_key !== scope.key || meta?.calendar_id !== scope.id ||
          Object.hasOwn(meta, 'part_of') || Object.hasOwn(meta, 'family_of'))) throw calendarFailure();
      guards.push(check("NOT EXISTS(SELECT 1 FROM documents WHERE doc_uid=?) OR EXISTS(SELECT 1 FROM documents WHERE doc_uid=? AND meta IS ? AND deleted_at IS ?)",
        uid, uid, prior?.meta ?? null, prior?.deleted_at ?? null));
      const removed = await env.DB.prepare('SELECT 1 AS removed FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind(uid).first();
      guards.push(check(`${removed ? 'EXISTS' : 'NOT EXISTS'}(SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL)`, uid));
      if (removed || prior?.deleted_at != null) return { ...unit, guards };
      if (result.kind === 'delete') {
        if (prior) guards.push(prepare(`/* calendar-cancellation */ UPDATE documents SET meta=json_set(meta,'$.status','cancelled')
          WHERE doc_uid=? AND source='calendar' AND source_id=? AND deleted_at IS NULL`).bind(uid, result.source_id));
        // One date of a repeating event: kept on the series. In a first pass the
        // series can still be on its way, so only the laptop load, which saves
        // every event first, says that all such dates are known.
        const single = prior ? null : singleDateOf(result.source_id);
        if (single) {
          const { sql, binds } = keepSingleDates('calendar', single).write;
          guards.push(prepare(sql).bind(...binds));
        }
        return { ...unit, guards };
      }
      if (result.kind === 'skip') {
        if (prior || result.reason === 'event has no start time') return defer();
        return { ...unit, guards };
      }
      const updated = Date.parse(result.envelope.metadata.updated);
      const priorUpdated = Date.parse(meta?.updated);
      if (Number.isFinite(priorUpdated) && (!Number.isFinite(updated) || updated < priorUpdated ||
          (updated === priorUpdated && meta.status === 'cancelled'))) return { ...unit, guards };
      const incoming = restampFirstPartySourceProvenance(sanitizeEnvelope(result.envelope), {
        sourceType: 'calendar', textSource: 'native', textReliable: true,
      });
      if (scanEnvelope(incoming).shouldRefuse) return defer();
      const digest = await gmailDigest(encode(incoming));
      const built = await prepareD1RefreshDocument(env, incoming, { digest, observedAt: now() });
      if (!built.atomic_statements) return { ...unit, guards };
      const statements = built.atomic_statements;
      return { ...unit, guards, item: {
        id: result.source_id, revision: unit.sequence + ':' + digest, order: unit.sequence,
        payloadHash: await preparedPayloadDigest(statements), textBytes: textEncoder.encode(incoming.content).length,
        chunks: built.chunks, statements: statements.slice(0, 1), debt: statements.slice(1),
      } };
    }
    let checkedRetries=false;
    async function proposalContext() {
      if (checkedRetries) return null;
      checkedRetries=true;
      const [retryId]=await dueReads(env,row.source,now());
      return retryId ? {retryId} : null;
    }
    return {
      proposalContext,
      binding: row.binding, cursorFormat: CALENDAR_REFRESH_FORMAT, bridgeVersion: CALENDAR_REFRESH_FORMAT,
      origins: CALENDAR_ORIGINS,
      async next({ cursor, budget }) {
        const current = await authority();
        const acquired = await googleCloudAccessToken(env, { expectedStateHash: binding.consent,
          transport: (url, opts) => budget.request(url, opts, { metadata: true }) });
        if (!acquired.accessToken) throw Object.assign(calendarFailure(), { retryAfter: acquired.retryAfter });
        const retryId=(await proposalContext())?.retryId;
        let proposal;
        try {
          proposal = await readCalendarProposal({ cursor, scope, budget, retryId, accessToken: acquired.accessToken });
        } catch (error) {
          if (!error.rejectedToken) throw error;
          const renewed = await googleCloudAccessToken(env, { expectedStateHash: binding.consent, rejectedToken: acquired.accessToken,
            transport: (url, opts) => budget.request(url, opts, { metadata: true }) });
          if (!renewed.accessToken) throw Object.assign(calendarFailure(), { retryAfter: renewed.retryAfter });
          proposal = await readCalendarProposal({ cursor, scope, budget, retryId, accessToken: renewed.accessToken });
        }
        return build(proposal, cursor, current);
      },
      async fromLaptop(proposal, { cursor }) {
        return build(proposal, cursor, await authority());
      },
    };
  };
}
