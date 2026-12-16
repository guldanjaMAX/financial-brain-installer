/** Owner enrollment consumes only installer-reviewed configuration, never browser cursors or scopes. */
import { driveAccountIdOK } from './drive-account-identity.js';
import { googleCloudPlan } from './google-cloud-plan.js';
import { readGoogleCloudToken } from './google-consent.js';
import { gmailRefreshBinding, gmailRefreshCursor, GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION } from './gmail-refresh.js';
import { addedDriveRootsCursor, driveRefreshBinding, initialDriveCursor, DRIVE_CURSOR_FORMAT } from './drive-refresh.js';
import { driveHistoryAuthority } from './drive-history.js';
import { DRIVE_HISTORY_FORMAT, reviewedDriveScope } from './drive-history-protocol.js';
import { calendarRefreshBinding } from './calendar-refresh.js';
import { CALENDAR_REFRESH_FORMAT, initialCalendarCursor } from './calendar-refresh-protocol.js';
import { sourceState, enrollRefreshSources, expandDriveRefreshScope } from './refresh-store.js';
import { prepare } from './commit-boundary.js';
import { parseGmailBinding, gmailDigest } from './gmail-refresh-protocol.js';
import { readMailboxProfile } from './cloud-gmail-reader.js';
const unavailable = () => { throw new Error('Google source preparation is incomplete.'); };
const guard = (sql, ...args) => prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN ${sql}
  THEN 1 ELSE json_extract('{}','refresh-fence') END) ON CONFLICT(id) DO NOTHING`).bind(...args);

export async function reconcileApprovedDriveRoots(env) {
  if (!env.GOOGLE_CLOUD_SOURCES) return false;
  let plan;
  try { plan = googleCloudPlan(JSON.parse(env.GOOGLE_CLOUD_SOURCES)).drive; }
  catch { return false; }
  if (!plan) return false;
  const scope = JSON.stringify(plan.scope);
  const saved = await env.DB.prepare("SELECT scope FROM sources WHERE name='drive' AND kind='drive'").first();
  if (!saved?.scope || saved.scope === scope) return false;
  const row = await sourceState(env,'drive');
  if (!row || !['cloud','laptop'].includes(row.mode) || row.kind !== 'drive' || row.cursor_format !== DRIVE_CURSOR_FORMAT ||
      row.bridge_version !== DRIVE_CURSOR_FORMAT || row.expires_at > row.progress_now) return false;
  const identity = await env.DB.prepare("SELECT account_id FROM drive_source_accounts WHERE source='drive'").first();
  if (!driveAccountIdOK(identity?.account_id)) return false;
  let cursor, binding;
  try {
    if (row.binding !== await driveRefreshBinding(env,'drive',saved.scope,identity)) return false;
    cursor = addedDriveRootsCursor(row.cursor,saved.scope,scope);
    if (!cursor) return false;
    binding = await driveRefreshBinding(env,'drive',scope,identity);
  } catch { return false; }
  return expandDriveRefreshScope(env,row,{previous:saved.scope,scope,cursor,binding});
}
async function preparation(env) {
  const plan = googleCloudPlan(JSON.parse(env.GOOGLE_CLOUD_SOURCES));
  const consent = await env.DB.prepare("SELECT state_hash,token_sealed,drive_account_id,grant_generation FROM google_cloud_connections WHERE tenant_id='primary'").first();
  const token = await readGoogleCloudToken(env);
  if (!consent?.token_sealed || token?.consent_state !== consent.state_hash || !driveAccountIdOK(consent.drive_account_id) || token.drive_account_id!==consent.drive_account_id || token.grant_generation!==consent.grant_generation ||
      plan.calendar && token.calendar_account !== plan.calendar.scope.account) unavailable();
  const install = await env.DB.prepare('SELECT client_slug,installed_at FROM install_state WHERE id=1').first();
  if (!install?.client_slug || !install.installed_at) unavailable();
  const guards = [guard(`EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND token_sealed=?)
    AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)`,
    consent.state_hash, consent.token_sealed, install.client_slug, install.installed_at)];
  const inputs = [], sources = [], reconnects = [];
  for (const kind of ['gmail', 'drive', 'calendar']) {
    if (!plan[kind]) continue;
    const saved = await env.DB.prepare('SELECT kind,status,sync_cursor,scope FROM sources WHERE name=?').bind(kind).first();
    const current = await sourceState(env, kind);
    let binding, cursor, cursorFormat, bridgeVersion, returning = false;
    if (kind === 'gmail') {
      const g = plan.gmail;
      // The reviewed baseline is required. Older laptop receipts keep their
      // cursor privately; they have no D1 sync_cursor. A present D1 marker must
      // match exactly. No profile marker is ever invented here.
      if (!saved || saved.kind !== kind) unavailable();
      if (saved.scope !== null) {
        const scope = JSON.parse(saved.scope);
        if (!scope || typeof scope !== 'object' || Array.isArray(scope) || (scope?.since ?? null) !== g.since || Object.keys(scope ?? {}).some(k => k !== 'since')) unavailable();
      }
      if (!current && (saved.status !== 'ready' || saved.sync_cursor !== null && saved.sync_cursor !== g.history_id)) unavailable();
      binding = await gmailRefreshBinding(env, { source:kind, mailbox:g.mailbox, since:g.since });
      cursor = gmailRefreshCursor(g.history_id); cursorFormat = GMAIL_CURSOR_FORMAT; bridgeVersion = GMAIL_BRIDGE_VERSION;
      guards.push(guard(`EXISTS(SELECT 1 FROM sources WHERE name='gmail' AND kind='gmail' AND scope IS ?
        AND (? OR (status='ready' AND sync_cursor IS ?)))`, saved.scope, Number(Boolean(current)), saved.sync_cursor));
    } else if (kind === 'drive' && current?.cursor_format === DRIVE_HISTORY_FORMAT) {
      const { scope, current:authority } = await driveHistoryAuthority(env, current);
      if (JSON.stringify(scope) !== JSON.stringify(reviewedDriveScope(plan.drive.scope))) unavailable();
      guards.push(guard("EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive' AND account_id=? AND grant_generation=?)",
        authority.drive_account_id,authority.grant_generation));
      if (current.mode === 'laptop') {
        const job = await env.DB.prepare("SELECT binding,promoted_generation FROM refresh_history_loads WHERE source='drive'").first();
        // A return is reversible through the reviewed owner plan. Initial
        // history still needs its separate completeness and promotion proof.
        if (!job || job.binding !== current.binding || !Number.isSafeInteger(job.promoted_generation) ||
            job.promoted_generation < 1 || current.expires_at > current.progress_now) unavailable();
        returning = true;
        guards.push(guard("EXISTS(SELECT 1 FROM refresh_history_loads WHERE source='drive' AND binding=? AND promoted_generation=?)",
          current.binding,job.promoted_generation));
      }
      binding = current.binding;
      cursorFormat = current.cursor_format;
      bridgeVersion = current.bridge_version;
      guards.push(guard("EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope=?)", saved?.scope));
    } else if (kind === 'drive') {
      const scope = JSON.stringify(plan.drive.scope);
      if (saved && (!current || saved.kind !== kind || saved.scope !== scope)) unavailable();
      // Never replace an existing Drive cursor with a new baseline. A source
      // with earlier laptop progress needs the separately reviewed reconciliation.
      guards.push(saved
        ? guard("EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope=? AND sync_cursor IS ?)", saved.scope, saved.sync_cursor)
        : guard("NOT EXISTS(SELECT 1 FROM sources WHERE name='drive')"));
      if (!saved) guards.push(prepare(`INSERT INTO sources(name,kind,status,created_at,scope)
        VALUES('drive','drive','pending',strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),?)`).bind(scope));
      const identity=await env.DB.prepare('SELECT account_id,grant_generation FROM drive_source_accounts WHERE source=?').bind(kind).first();
      if (identity) {
        // A laptop may already have bound this otherwise new source. Accept
        // its handoff only in the ownership batch, against that exact binding.
        if (identity.account_id!==consent.drive_account_id || !Number.isSafeInteger(identity.grant_generation) ||
            identity.grant_generation<1 || identity.grant_generation>consent.grant_generation ||
            current && identity.grant_generation!==consent.grant_generation) unavailable();
        guards.push(guard('EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=? AND account_id=? AND grant_generation=?)',
          kind,identity.account_id,identity.grant_generation));
        if (identity.grant_generation!==consent.grant_generation) guards.push(prepare('UPDATE drive_source_accounts SET grant_generation=? WHERE source=?')
          .bind(consent.grant_generation,kind));
      } else {
        if (current) unavailable();
        guards.push(prepare('INSERT INTO drive_source_accounts(source,account_id,grant_generation) VALUES(?,?,?)')
          .bind(kind,consent.drive_account_id,consent.grant_generation));
      }
      binding = await driveRefreshBinding(env, kind, scope,{account_id:consent.drive_account_id});
      cursor = initialDriveCursor(); cursorFormat = DRIVE_CURSOR_FORMAT; bridgeVersion = DRIVE_CURSOR_FORMAT;
    } else {
      const scope = plan.calendar.scope;
      const scopeText = JSON.stringify(scope);
      if (saved && (saved.kind !== kind || (current || saved.scope !== null) && saved.scope !== scopeText)) unavailable();
      // Legacy Calendar tokens remain local. Adopt only a namespace whose
      // retained documents all belong to the reviewed calendar resource.
      if (!current) guards.push(guard(`NOT EXISTS(SELECT 1 FROM documents WHERE source='calendar' AND
        (CASE WHEN json_valid(meta) THEN json_extract(meta,'$.calendar_id') END IS NOT ? OR
         CASE WHEN json_valid(meta) THEN json_extract(meta,'$.calendar_key') END IS NOT ?))`, scope.id, scope.key));
      guards.push(saved
        ? guard("EXISTS(SELECT 1 FROM sources WHERE name='calendar' AND kind='calendar' AND scope IS ? AND sync_cursor IS ?)", saved.scope, saved.sync_cursor)
        : guard("NOT EXISTS(SELECT 1 FROM sources WHERE name='calendar')"));
      if (!current) guards.push(prepare(`INSERT INTO sources(name,kind,status,created_at,scope)
        VALUES('calendar','calendar','pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'),?)
        ON CONFLICT(name) DO UPDATE SET scope=excluded.scope`).bind(scopeText));
      binding = await calendarRefreshBinding(env, scope);
      cursor = initialCalendarCursor(); cursorFormat = CALENDAR_REFRESH_FORMAT; bridgeVersion = CALENDAR_REFRESH_FORMAT;
    }
    let rebind = false;
    if (current && kind === 'gmail' && current.binding !== binding) {
      const prior = parseGmailBinding(current.binding), next = parseGmailBinding(binding);
      rebind = prior.consent !== next.consent && ['v','source','installation','mailbox','since'].every(k => prior[k] === next[k]);
      if (!rebind) unavailable();
    }
    if (current && (current.kind !== kind || current.binding !== binding && !rebind || current.mode !== 'cloud' && !returning ||
        current.cursor_format !== cursorFormat || current.bridge_version !== bridgeVersion)) unavailable();
    // Retry only reconciles an existing matching source; never resets its cursor.
    guards.push(current
      ? guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND kind=? AND binding=? AND mode=?
          AND cursor_format=? AND bridge_version=?)`,kind,kind,current.binding,current.mode,cursorFormat,bridgeVersion)
      : guard('NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?)',kind));
    if (!current) inputs.push({source:kind,kind,binding,cursor,cursorFormat,bridgeVersion,mode:'cloud'});
    if (rebind || returning || current?.outcome === 'held') reconnects.push({ ...current, nextBinding:binding });
    sources.push({kind, enrolled:Boolean(current) && !rebind && !returning});
  }
  return {inputs,guards,sources,reconnects,plan,consent};
}
export async function googleCloudEnrollmentStatus(env) {
  try {
    const { sources, reconnects } = await preparation(env);
    const enrolled = sources.length > 0 && sources.every(s => s.enrolled);
    return { enrolled:enrolled && reconnects.length === 0,
      state:reconnects.length ? 'reconnect_ready' : enrolled ? 'enrolled' : 'prepared', sources };
  } catch {
    return { enrolled:false, state:'needs_preparation', sources:[] };
  }
}
export async function enrollGoogleCloudSources(env, { transport = globalThis.fetch } = {}) {
  const {inputs,guards,reconnects,plan,consent} = await preparation(env);
  if (reconnects.some(r => r.kind === 'gmail')) {
    const profile = await readMailboxProfile({ env, transport, expectedConsent:consent.state_hash });
    if (profile.code || profile.mailbox !== plan.gmail.mailbox ||
        await gmailDigest(profile.mailbox) !== parseGmailBinding(reconnects.find(r => r.kind === 'gmail').binding).mailbox) unavailable();
  }
  if (inputs.length || reconnects.length) await enrollRefreshSources(env,inputs,guards,reconnects);
  const status = await googleCloudEnrollmentStatus(env);
  if (!status.enrolled) unavailable();
  return status;
}
