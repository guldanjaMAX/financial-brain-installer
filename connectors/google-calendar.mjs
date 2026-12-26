/**
 * Google Calendar connector.
 *
 * Turns a client's calendars into brain documents. Calendar is connective
 * tissue: the brain already holds transcripts and email but is INFERRING the
 * relationship graph from them. Calendar hands it over directly, with dates
 * and attendee lists that are structured rather than guessed.
 *
 * ---------------------------------------------------------------------------
 * VERIFIED AGAINST GOOGLE'S DOCS, 2026-08-16. Each of these changed the design.
 * ---------------------------------------------------------------------------
 *
 * 1. `calendar.events.readonly` is SENSITIVE, not restricted, so no CASA
 *    assessment and no annual re-audit. Google's own sensitive-scope page uses
 *    "reading events stored in Google Calendar" as its worked example, and
 *    projects requesting only sensitive scopes are exempt from the third-party
 *    security assessment.
 *
 * 2. `calendar.events.readonly` does NOT authorize `calendarList.list`. That
 *    endpoint accepts only calendar.readonly, calendar, calendar.calendarlist
 *    and calendar.calendarlist.readonly. So at minimum scope the connector
 *    CANNOT discover which calendars exist. Calendars are therefore explicit
 *    config, defaulting to "primary". Asking for calendarList would widen the
 *    scope past the minimum for the sake of a convenience we do not need,
 *    since the intake call already establishes which calendars matter.
 *
 * 3. syncToken may not be combined with iCalUID, orderBy,
 *    privateExtendedProperty, q, sharedExtendedProperty, timeMin, timeMax or
 *    updatedMin. Sending one is a 400, and every other parameter must stay
 *    identical to the initial request or the behaviour is undefined. That is
 *    why config changes force a resync (see PARAM FINGERPRINT below).
 *
 * 4. syncToken forbids showDeleted=false outright: "All events deleted since
 *    the previous list request will always be in the result set and it is not
 *    allowed to set showDeleted to False." So showDeleted is pinned true on
 *    BOTH the full and the incremental sync. It is not a preference.
 *
 * 5. A 410 means the sync token is dead (reason `fullSyncRequired`) and the
 *    only correct response is to discard local state for that calendar and
 *    resync in full.
 *
 * 6. Refresh tokens die on: user revocation, SIX MONTHS of non-use, a password
 *    change when Gmail scopes are attached, exceeding the live-token cap, and
 *    admin policy. Separately, an OAuth app left in TESTING publishing status
 *    is issued refresh tokens that expire after SEVEN DAYS. That last one is
 *    the failure mode this product cannot survive quietly: the brain stops
 *    updating about a week after handoff and looks like it broke on its own.
 *    `invalid_grant` therefore raises an error that names the cause and the
 *    fix rather than a bare HTTP status.
 *
 * ---------------------------------------------------------------------------
 * WHY singleEvents IS FALSE BY DEFAULT
 * ---------------------------------------------------------------------------
 *
 * singleEvents=true expands a recurring event into one resource per instance.
 * For a calendar UI that is correct. For a retrieval brain it is actively
 * harmful, for three reasons:
 *
 *   a. Vector duplication. A weekly standup over two years becomes 104
 *      near-identical documents whose embeddings are nearly the same vector.
 *      Any query touching standups fills its top 5 with copies of one meeting
 *      and crowds out the one-off that actually answers the question. The
 *      product is sold on retrieval honesty, so this is a correctness issue
 *      wearing a performance costume.
 *
 *   b. No window to bound the expansion. timeMin and timeMax are forbidden
 *      alongside syncToken (see 3), so on every incremental sync there is no
 *      way to cap how far an unbounded "repeats forever" series expands.
 *
 *   c. Cost. Every instance is an embedding call and a stored row, paid by the
 *      client, for information that is by definition identical.
 *
 * With singleEvents=false the API still returns modified and cancelled
 * INSTANCES as their own resources carrying recurringEventId, so the
 * occurrences that genuinely differ are captured individually. The occurrences
 * that do not differ are exactly the ones that carry no new information.
 *
 * The cost of this choice is real and is paid in the renderer: a series master
 * carries only its first occurrence date, so "who did I meet about Henderson
 * in June" against a weekly Henderson series has to reason from the recurrence
 * rather than match a June date. `describeRecurrence` therefore renders the
 * RRULE into plain English with its span ("repeats weekly on Tuesday, from 7
 * April 2026 until 25 August 2026") so the span is in the embedded text rather
 * than locked inside an RRULE string that embeds as noise.
 *
 * Set singleEvents:true in config for a client who truly needs per-instance
 * records. It is supported, it is fingerprinted, and it will force a resync.
 */

import { nextItemRetry } from "../worker/src/lib/item-retry.js";
import { isDeepStrictEqual } from "node:util";
import { fetchBrainWithAdminKey } from "../components/brain-http.mjs";
import { API_BASE, TOKEN_URL, CalendarApiError, RFC3339, normalizeConfig, paramFingerprint, buildListParams, buildEnvelope, changedDates } from "../worker/src/lib/google-calendar-event.js";
export {
  CALENDAR_SCOPE, TOKEN_URL, API_BASE, SOURCE_TYPE, SOURCE_SUBTYPE, SYNC_TOKEN_FORBIDDEN,
  DEFAULT_EVENT_TYPES, CalendarApiError, normalizeConfig, paramFingerprint, buildListParams,
  htmlToText, stripUrlPasscodes, stripPasscodes, stripBoilerplate, readEventTime, humanDate,
  humanTime, describeWhen, describeRecurrence, partitionAttendees, sanitizeConferenceUri,
  conferenceInfo, renderEvent, sourceIdFor, buildEnvelope,
} from "../worker/src/lib/google-calendar-event.js";

/* --------------------------------------------------------------- constants */

const TOKEN_SKEW_MS = 60_000;
const MAX_BACKOFF_MS = 32_000;

// 403 is only retryable for quota reasons. A 403 for insufficient scope must
// fail on the first try: retrying it five times buries the one message that
// tells the installer the OAuth client is wrong.
const RETRYABLE_403_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "backendError",
]);

/* ------------------------------------------------------------------ errors */

export class GoogleAuthError extends Error {
  constructor(message, { needsReconsent = false, status = 0, googleError = null } = {}) {
    super(message);
    this.name = "GoogleAuthError";
    this.needsReconsent = needsReconsent;
    this.status = status;
    this.googleError = googleError;
  }
}

export class SyncTokenExpired extends Error {
  constructor(reason = "fullSyncRequired") {
    super(`sync token expired (${reason}); a full resync is required`);
    this.name = "SyncTokenExpired";
    this.reason = reason;
  }
}

/* -------------------------------------------------------------------- auth */

/**
 * Access-token provider over a long-lived refresh token.
 *
 * Access tokens last an hour; refresh tokens last until something kills them.
 * The token is cached with a minute of skew so a token that expires in flight
 * does not produce a 401 on every call, and concurrent callers share one
 * in-flight refresh instead of racing N of them against the token endpoint
 * (which is itself a way to trip the live-token cap).
 */
export function createTokenProvider({
  clientId,
  clientSecret = null,
  refreshToken,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  if (!clientId) throw new GoogleAuthError("clientId is required");
  if (!refreshToken) throw new GoogleAuthError("refreshToken is required");

  let accessToken = null;
  let expiresAt = 0;
  let inflight = null;
  let refreshes = 0;

  async function doRefresh() {
    const body = new URLSearchParams({
      client_id: clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    // Optional: a native/PKCE client has no secret. A web client does.
    if (clientSecret) body.set("client_secret", clientSecret);

    const res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      /* a non-JSON error body is still an error, handled below */
    }

    if (!res.ok || !data.access_token) {
      const code = data.error || `http_${res.status}`;
      if (code === "invalid_grant") {
        throw new GoogleAuthError(
          "Google rejected the refresh token (invalid_grant). It has been revoked or has expired. " +
            "The three causes worth checking first, in order of likelihood for this install: " +
            "(1) the OAuth app is still in TESTING publishing status, which expires every refresh token after 7 days " +
            "and is the reason a brain silently stops updating about a week after handoff. Publish it to production, " +
            "or register it as an Internal app if the client is on Google Workspace. " +
            "(2) the token went unused for six months. " +
            "(3) the owner revoked access, or changed their password while Gmail scopes were attached. " +
            "In every case the fix is the same: the client re-runs the consent flow and a new refresh token is stored.",
          { needsReconsent: true, status: res.status, googleError: code }
        );
      }
      throw new GoogleAuthError(`token refresh failed: ${code}${data.error_description ? ` (${data.error_description})` : ""}`, {
        status: res.status,
        googleError: code,
      });
    }

    refreshes += 1;
    accessToken = data.access_token;
    expiresAt = now() + (Number(data.expires_in) || 3600) * 1000 - TOKEN_SKEW_MS;
    return accessToken;
  }

  return {
    async get({ force = false } = {}) {
      if (force) {
        accessToken = null;
        expiresAt = 0;
      }
      if (accessToken && now() < expiresAt) return accessToken;
      if (!inflight) {
        inflight = doRefresh().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
    stats: () => ({ refreshes, expiresAt, cached: Boolean(accessToken) }),
  };
}

/* ------------------------------------------------------------------ http */

function backoffMs(attempt) {
  return Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS) + Math.floor(Math.random() * 250);
}

function firstErrorReason(body) {
  const errs = body?.error?.errors;
  if (Array.isArray(errs) && errs.length && errs[0].reason) return errs[0].reason;
  return body?.error?.status || null;
}

function calendarRemaining({ deadlineAt = Infinity, now = Date.now } = {}) {
  const remaining = deadlineAt - now();
  if (remaining <= 0) throw new CalendarApiError("Calendar daily deadline reached; resume saved delivery on the next run", { reason: "requestDeadline" });
  return Math.max(1, Math.floor(Math.min(30_000, remaining)));
}

async function calendarBackoff(ctx, ms) {
  await ctx.sleep(Math.min(ms, calendarRemaining(ctx)));
}

async function calendarGet(path, params, ctx) {
  const url = `${API_BASE}${path}?${params.toString()}`;
  let authRetried = false;

  for (let attempt = 0; ; attempt++) {
    calendarRemaining(ctx);
    const token = await ctx.getAccessToken({ deadlineAt: ctx.deadlineAt, now: ctx.now });
    let res;
    try {
      res = await ctx.fetchImpl(url, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(calendarRemaining(ctx)),
      });
    } catch (e) {
      if (e.reason === "requestDeadline" || ["TimeoutError", "AbortError"].includes(e.name) && ctx.now() >= ctx.deadlineAt) throw e;
      if (attempt >= ctx.maxRetries) throw new CalendarApiError(`network error after ${attempt + 1} attempts: ${e.message}`);
      await calendarBackoff(ctx, backoffMs(attempt));
      continue;
    }

    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* handled by the status checks below */
    }
    if (res.ok) return body || {};

    const reason = firstErrorReason(body);

    // 410 is not an error to retry, it is an instruction to resync.
    if (res.status === 410) throw new SyncTokenExpired(reason || "fullSyncRequired");

    // One forced refresh, then give up. An access token minted seconds ago that
    // still 401s is a scope or client problem, and retrying it just burns quota.
    if (res.status === 401 && !authRetried) {
      authRetried = true;
      await ctx.getAccessToken({ force: true, deadlineAt: ctx.deadlineAt, now: ctx.now });
      continue;
    }

    const retryable =
      res.status === 429 ||
      res.status >= 500 ||
      (res.status === 403 && RETRYABLE_403_REASONS.has(reason));
    if (retryable && attempt < ctx.maxRetries) {
      await calendarBackoff(ctx, backoffMs(attempt));
      continue;
    }

    const detail = body?.error?.message || text.slice(0, 200) || res.statusText;
    throw new CalendarApiError(`calendar API ${res.status}${reason ? ` (${reason})` : ""}: ${detail}`, {
      status: res.status,
      reason,
    });
  }
}

/**
 * Page through one calendar.
 *
 * nextSyncToken appears ONLY on the last page and is mutually exclusive with
 * nextPageToken, so a token is returned only when pagination genuinely ran to
 * the end. A caller that persists a token it did not earn skips every event on
 * the pages it never fetched, permanently and silently.
 */
export async function listEvents({ calendar, syncToken = null, config, ctx, sampleLimit = 0, fields = null }) {
  const cfg = config.calendars ? config : normalizeConfig(config);
  const events = [];
  let pageToken = null;
  let nextSyncToken = null;
  let pages = 0;

  do {
    const params = buildListParams({ syncToken, pageToken, config: cfg });
    if (sampleLimit) params.set("maxResults",String(sampleLimit));
    if (fields) params.set("fields", fields);
    const body = await calendarGet(`/calendars/${encodeURIComponent(calendar.id)}/events`, params, ctx);
    pages += 1;
    // A 200 alone is not enumeration evidence. Reject malformed page shapes
    // and opaque tokens before they can manufacture a terminal empty walk.
    if (!Array.isArray(body?.items) ||
        [body.nextPageToken, body.nextSyncToken].some(token => token !== undefined &&
          (typeof token !== "string" || token.length === 0)) ||
        (body.nextPageToken !== undefined && body.nextSyncToken !== undefined)) {
      throw new CalendarApiError("calendar API returned an invalid events page");
    }
    if (sampleLimit) {
      // Setup's starter does not earn a cursor, even on a terminal page. The
      // daily task must still enumerate history before claiming coverage.
      events.push(...body.items.slice(0,sampleLimit));
      break;
    }
    events.push(...body.items);
    pageToken = body.nextPageToken || null;
    nextSyncToken = body.nextSyncToken || null;
  } while (pageToken);

  return { events, nextSyncToken, pages };
}

/* --------------------------------------------- single dates called off or moved */

const YEARS_AHEAD_MS = 2 * 366 * 86_400_000;
const MAX_REREAD_SERIES = 40;
// 404 and 410: the owner was invited to one date only, or the series is gone.
const notReadable = (e) => e instanceof SyncTokenExpired || e.status === 404 ||
  (e.status === 403 && !RETRYABLE_403_REASONS.has(e.reason));

/**
 * What to say about single dates, for every series this listing touches.
 *
 * A full read already holds every stub. A read of changes holds only the new
 * ones, so each series it touches is read again: its dates in one request, and
 * the series itself when it did not change. Provider holds keep the calendar's
 * position. A single unreadable series waits by ID. Null means too many series
 * changed at once: one full read is then cheaper, and can never run out of time
 * on the same list every day.
 */
async function seriesChanges(events, { calendar, config, full, ctx }) {
  const bySeries = new Map();
  for (const event of events) {
    if (!event?.recurringEventId) continue;
    if (!bySeries.has(event.recurringEventId)) bySeries.set(event.recurringEventId, []);
    bySeries.get(event.recurringEventId).push(event);
  }
  // The first of a month, thirteen months back, so the words do not change daily;
  // later when the owner loads from a later day.
  const today = new Date(ctx.now());
  const since = [new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 13, 1)).toISOString().slice(0, 10),
    String(config.fullSyncSince || "").slice(0, 10)].sort()[1];
  const reread = [];
  if (!full) {
    const listed = new Map(events.filter((event) => Array.isArray(event?.recurrence)).map((event) => [event.id, event]));
    const touched = new Set([...bySeries.keys(), ...listed.keys()]);
    if (touched.size > MAX_REREAD_SERIES) return null;
    for (const id of touched) {
      if (ctx.blocked(id)) continue;
      const path = `/calendars/${encodeURIComponent(calendar.id)}/events/${encodeURIComponent(id)}`;
      bySeries.delete(id);
      try {
        const series = listed.get(id) ?? await calendarGet(path, new URLSearchParams(), {...ctx,maxRetries:0});
        if (series?.status === "cancelled" || !Array.isArray(series?.recurrence)) continue;
        if (series.id !== id) throw new CalendarApiError("Unexpected calendar series");
        const dates = [];
        let pageToken = null;
        do {
          const params = new URLSearchParams({ showDeleted: "true", maxResults: "2500", timeMin: `${since}T00:00:00Z`,
            timeMax: new Date(ctx.now() + YEARS_AHEAD_MS).toISOString(),
            fields: "items(id,status,start,originalStartTime,updated),nextPageToken" });
          if (pageToken) params.set("pageToken", pageToken);
          const body = await calendarGet(`${path}/instances`, params, {...ctx,maxRetries:0});
          if (!Array.isArray(body?.items)) throw new CalendarApiError("calendar API returned an invalid page of dates");
          dates.push(...body.items);
          pageToken = body.nextPageToken || null;
        } while (pageToken);
        bySeries.set(id, dates);
        if (!listed.has(id)) reread.push(series);
      } catch (error) {
        if (ctx.itemError(error)) ctx.defer(id, "series_unreadable");
        else if (!notReadable(error)) throw error;
      }
    }
  }
  return { reread, changed: new Map([...bySeries].map(([id, dates]) => [id, changedDates(dates, since)])) };
}

/* ------------------------------------------------------------------- sync */

function emptyState() {
  return { sync_token: null, param_fingerprint: null, last_synced_at: null, last_error: null, consecutive_failures: 0, full_syncs: 0 };
}

/**
 * Sync one calendar. Never throws for a per-calendar problem: the failure is
 * reported in the result so a broken calendar cannot take down the others.
 *
 * The state contract is the important part. The returned `state` is what the
 * caller persists, and on any failure it carries the INPUT sync token forward
 * unchanged. A token is only ever advanced by a run that paginated to the end
 * and got a nextSyncToken back. Everything already fetched by a failed run is
 * still returned and still safe to ingest, because source_ids are stable and a
 * re-ingest is an upsert.
 */
export async function syncCalendar({
  sampleLimit = 0,
  calendar,
  state = null,
  config = {},
  getAccessToken,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  deadlineAt = Infinity,
}) {
  const cfg = config.calendars ? config : normalizeConfig(config);
  const prev = { ...emptyState(), ...(state || {}) };
  const fingerprint = paramFingerprint(cfg, calendar);
  const retries = new Map((prev.event_retries ?? []).map(r => [r.id,r]));
  const validId = id => typeof id === "string" && id.length && id !== "." && id !== "..";
  const blocked = id => retries.has(id) && retries.get(id).retry_at > now();
  const defer = (id,reason) => {
    if (!validId(id)) throw new CalendarApiError("Missing calendar retry identity");
    retries.set(id,{id,...nextItemRetry(retries.get(id),reason,now())});
  };
  const itemError = error => error instanceof CalendarApiError && !error.needsReconsent &&
    [0,400,408,422,500].includes(error.status ?? 0) && now() < deadlineAt;
  const ctx = { getAccessToken, fetchImpl, sleep, now, deadlineAt, maxRetries: cfg.maxRetries, blocked, defer, itemError };

  const result = {
    calendar_key: calendar.key,
    calendar_id: calendar.id,
    ok: false,
    mode: "incremental",
    reset_reason: null,
    documents: [],
    deletions: [],
    skipped: [],
    events_seen: 0,
    pages: 0,
    // A page walk is not yet an authoritative Calendar snapshot. Google
    // proves the boundary by returning nextSyncToken on the terminal page;
    // the command layer keeps this distinct from `ok`/walk completion.
    authoritative_snapshot: false,
    error: null,
    state: { ...prev },
  };

  let syncToken = prev.sync_token;
  let tokenInvalidated = false;
  if (syncToken && prev.param_fingerprint && prev.param_fingerprint !== fingerprint) {
    // The stored token was minted under a different query. Google calls reusing
    // it undefined behaviour, and undefined behaviour that returns a plausible
    // subset is worse than an obvious failure.
    syncToken = null;
    result.reset_reason = "sync parameters changed since the stored token was issued";
  }
  if (!syncToken) result.mode = "full";

  let listing;
  let series = { reread: [], changed: new Map() };
  try {
    try {
      listing = await listEvents({ calendar, syncToken, config: cfg, ctx, sampleLimit });
    } catch (e) {
      if (!(e instanceof SyncTokenExpired)) throw e;
      // Documented recovery, once per run so a server that always 410s cannot
      // spin. Everything fetched before the 410 is discarded because a full
      // sync is about to return a superset of it anyway.
      result.mode = "full";
      result.reset_reason = `sync token rejected by Google (${e.reason}); resynced in full`;
      syncToken = null;
      // Google has declared the stored token dead. It must never be written
      // back, not even as a fallback when this resync fails to earn a new one.
      // Re-arming it guarantees another 410 next run, which resyncs in full
      // again, forever: a permanent full sync that still reports mode "full"
      // as though it were a one-off recovery.
      tokenInvalidated = true;
      listing = await listEvents({ calendar, syncToken: null, config: cfg, ctx, sampleLimit });
    }
    // Read a small batch of due IDs under the same calendar and query
    // fingerprint. A listing change supersedes the separate point lookup.
    if (!sampleLimit && syncToken && prev.param_fingerprint === fingerprint && retries.size) {
      const listed = new Set(listing.events.map(event=>event?.id));
      const due = [...retries.values()].filter(r=>!blocked(r.id) && !listed.has(r.id))
        .sort((a,b)=>a.retry_at-b.retry_at).slice(0,4);
      for (const {id} of due) {
        if (!validId(id)) throw new CalendarApiError("Invalid calendar retry identity");
        const path = `/calendars/${encodeURIComponent(calendar.id)}/events/${encodeURIComponent(id)}`;
        try {
          const event = await calendarGet(path, new URLSearchParams(), {...ctx,maxRetries:0});
          if (event?.id !== id) throw new CalendarApiError("Unexpected calendar event");
          listing.events.push(event);
        } catch (error) {
          if (!itemError(error) && error.status !== 404 && !(error instanceof SyncTokenExpired)) throw error;
          defer(id,"event_unreadable");
        }
      }
    }
    if (!sampleLimit && !cfg.singleEvents) {
      series = await seriesChanges(listing.events, { calendar, config: cfg, full: !syncToken, ctx });
      if (!series) {
        syncToken = null;
        result.mode = "full";
        result.reset_reason = "many repeating meetings changed at once; the calendar was read in full";
        listing = await listEvents({ calendar, syncToken, config: cfg, ctx });
        series = await seriesChanges(listing.events, { calendar, config: cfg, full: true, ctx });
      }
    }
  } catch (e) {
    // Keep the prior cursor. A daily admission stop is not a failed Google read.
    if (e.reason === "requestDeadline" || (now() >= deadlineAt &&
        [e, e.cause].some(error => ["TimeoutError", "AbortError"].includes(error?.name)))) {
      result.paused = true;
      if (tokenInvalidated) result.state.sync_token = null;
      return result;
    }
    // Never save provider prose or the calendar identity in a failure reason.
    const status = e instanceof SyncTokenExpired ? 410 : Number.isInteger(e?.status) &&
      e.status >= 400 && e.status <= 599 ? e.status : null;
    const issue = e?.needsReconsent || status === 401 ? "AUTH_EXPIRED"
      : status === 429 || (status === 403 && RETRYABLE_403_REASONS.has(e.reason) && e.reason !== "backendError") ? "RATE_LIMITED"
      : status === 403 && e.reason !== "backendError" ? "REMOTE_PERMISSION_DENIED"
      : status === 404 ? "REMOTE_NOT_FOUND"
      : status ? "REMOTE_UNAVAILABLE"
      : e instanceof CalendarApiError && e.message === "calendar API returned an invalid events page"
        ? "EXTRACTION_FAILED" : "NETWORK_UNREACHABLE";
    const message = status === 410 ? "Calendar sync token expired."
      : issue === "REMOTE_PERMISSION_DENIED" && e.reason === "insufficientPermissions"
        ? "Calendar has insufficient authentication scopes."
      : status ? `calendar API ${status}` : issue;
    result.error = {
      message, issue_code: issue,
      name: e.name,
      status,
      needsReconsent: Boolean(e.needsReconsent),
    };
    result.state = {
      ...prev,
      param_fingerprint: prev.param_fingerprint,
      last_error: message,
      ...(tokenInvalidated ? {sync_token:null} : {}),
      consecutive_failures: (prev.consecutive_failures || 0) + 1,
    };
    return result;
  }

  result.pages = listing.pages;
  result.events_seen = listing.events.length;

  // Reconcile before splitting upserts from cancellations. A stale page must
  // never overwrite or cancel a newer revision from another page.
  const revisions = new Map();
  for (const event of [...listing.events, ...series.reread]) {
    if (blocked(event?.id)) continue;
    let out;
    try { out = buildEnvelope(event, { calendar, config: cfg, changed: series.changed.get(event?.id) }); }
    catch (error) {
      if (sampleLimit || !(error instanceof TypeError) || !validId(event?.id)) throw error;
      defer(event.id,"event_unreadable");
      continue;
    }
    const key = out.source_id ?? Symbol();
    const updated = typeof event?.updated === "string" ? RFC3339.exec(event.updated) : null;
    const zone = updated?.[6];
    const timestamp = zone ? Date.parse(event.updated) : NaN;
    if (!revisions.has(key)) {
      revisions.set(key, { newest: out, timestamp: -Infinity, conflict: false, undated: [] });
    }
    const group = revisions.get(key);
    if (!Number.isFinite(timestamp)) {
      group.undated.push(out);
    } else if (timestamp > group.timestamp) {
      group.newest = out;
      group.timestamp = timestamp;
      group.conflict = false;
    } else if (timestamp === group.timestamp && !isDeepStrictEqual(out, group.newest)) {
      group.conflict = true;
    }
  }
  const ambiguous = ({ newest, conflict, undated }) =>
    conflict || undated.some(other => !isDeepStrictEqual(other, newest));
  // When the entire page walk is ambiguous there is no safe peer to
  // advance for. Keep the old token and let the provider replay the walk.
  if (revisions.size && [...revisions.values()].every(ambiguous)) {
    const message = "Google returned conflicting event revisions without a provable order; retry the calendar sync.";
    result.error = { message, name: "CalendarApiError", status: null, needsReconsent: false };
    result.state.last_error = message;
    result.state.consecutive_failures = (prev.consecutive_failures || 0) + 1;
    if (tokenInvalidated) result.state.sync_token = null;
    return result;
  }
  for (const revision of revisions.values()) {
    const out = revision.newest;
    if (blocked(out.event_id)) continue;
    if (ambiguous(revision)) {
      defer(out.event_id,"revision_conflict");
      continue;
    }
    if (out.kind !== "skip") retries.delete(out.event_id);
    else if (retries.has(out.event_id)) defer(out.event_id,"event_unreadable");
    if (out.kind === "upsert") result.documents.push(out.envelope);
    else if (out.kind === "delete") result.deletions.push({ source_id: out.source_id, event_id: out.event_id,
      reason: out.reason, removal_cause: out.removal_cause });
    else result.skipped.push({ source_id: out.source_id || null, event_id: out.event_id, reason: out.reason });
  }

  result.ok = true;
  if (sampleLimit) {
    result.mode = "sample";
    result.state = {...(state || {}), ...(tokenInvalidated ? {sync_token:null} : {})};
    result.warning = "Setup loaded only a small Calendar sample; historical coverage is incomplete.";
    return result;
  }
  result.authoritative_snapshot = Boolean(listing.nextSyncToken) && !retries.size;
  if (retries.size) {
    result.retry_count = retries.size;
    result.terminal_token_received = Boolean(listing.nextSyncToken);
  }
  result.state = {
    // Only advance on a token we actually earned. Google omits nextSyncToken on
    // any page that is not the last one.
    sync_token: listing.nextSyncToken || (tokenInvalidated ? null : prev.sync_token) || null,
    param_fingerprint: fingerprint,
    ...(retries.size ? {event_retries:[...retries.values()]} : {}),
    last_synced_at: new Date(now()).toISOString(),
    last_error: null,
    consecutive_failures: 0,
    full_syncs: (prev.full_syncs || 0) + (result.mode === "full" ? 1 : 0),
  };
  if (!listing.nextSyncToken) {
    result.warning = tokenInvalidated
      ? "Google rejected the stored sync token and this resync earned no replacement, so the token was cleared. The next run does another full sync, which is correct but expensive: if it repeats, the parameter set is probably still changing between runs."
      : "Google returned no nextSyncToken; the stored token was left unchanged and the next run will repeat this range";
  }
  return result;
}

/**
 * Sync every configured calendar, keeping their failures independent.
 *
 * One exception to independence: a dead refresh token fails every calendar
 * identically, so the remaining calendars are short-circuited with the same
 * error rather than each re-hammering the token endpoint, which is itself one
 * of the ways Google revokes a refresh token.
 */
export async function syncAll({ config = {}, state = {}, getAccessToken, fetchImpl = fetch, sleep, now = () => Date.now(), deadlineAt = Infinity, sampleLimit = 0 }) {
  if (!Number.isInteger(sampleLimit) || sampleLimit < 0 || sampleLimit > 3) throw new TypeError("Setup Calendar sample must be bounded by three");
  const cfg = normalizeConfig(config);
  const calendars = cfg.calendars;
  if (!calendars.length) throw new CalendarApiError("no calendars configured");

  const results = [];
  const nextState = { ...state };
  let authDead = null;

  for (const calendar of calendars) {
    if (sampleLimit && results.length) break; // One provider page for the starter.
    if (authDead) {
      results.push({
        calendar_key: calendar.key,
        calendar_id: calendar.id,
        ok: false,
        mode: "skipped",
        documents: [],
        deletions: [],
        skipped: [],
        events_seen: 0,
        pages: 0,
        error: { ...authDead, message: `skipped: ${authDead.message}` },
        state: { ...emptyState(), ...(state[calendar.key] || {}) },
      });
      continue;
    }

    const r = await syncCalendar({
      sampleLimit,
      calendar,
      state: state[calendar.key] || null,
      config: cfg,
      getAccessToken,
      fetchImpl,
      ...(sleep ? { sleep } : {}),
      now,
      deadlineAt,
    });
    results.push(r);
    nextState[calendar.key] = r.state;
    if (r.error && r.error.needsReconsent) authDead = r.error;
  }

  const documents = results.flatMap((r) => r.documents);
  const deletions = results.flatMap((r) => r.deletions);
  return {
    ...(sampleLimit ? {bounded:true} : {}),
    ok: results.every((r) => r.ok),
    calendars: results,
    documents,
    deletions,
    state: nextState,
    summary: {
      calendars_ok: results.filter((r) => r.ok).length,
      calendars_failed: results.filter((r) => !r.ok && !r.paused).length,
      documents: documents.length,
      deletions: deletions.length,
      skipped: results.reduce((n, r) => n + r.skipped.length, 0),
      events_seen: results.reduce((n, r) => n + r.events_seen, 0),
      needs_reconsent: Boolean(authDead),
    },
  };
}

/* ----------------------------------------------------------------- ingest */

export { calendarDeliveryDigest, sendCalendarWindows } from "./calendar-delivery.mjs";

/**
 * POST envelopes at the brain, one at a time, reporting every outcome.
 *
 * Deliberately not fail-fast. One event carrying a pasted API key gets refused
 * by the worker's credential gate with a 422, and a batch that aborts there
 * would drop every later event for a reason that has nothing to do with them.
 */
export async function ingestEnvelopes({
  baseUrl,
  adminKey,
  envelopes,
  fetchImpl = fetch,
  assertOwned = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  deadlineAt = Infinity,
  now = Date.now,
}) {
  const out = { created: 0, updated: 0, unchanged: 0, refused: [], errors: [], total: envelopes.length };
  const url = `${baseUrl.replace(/\/$/, "")}/api/admin/brain/ingest`;
  const maxAttempts = 3;
  for (const envelope of envelopes) {
    const source_id = envelope.source_id;
    let failure;
    const remaining = () => {
      // A deadline must never clear an actual rejection in this window.
      if (now() >= deadlineAt && (failure || out.errors.length || out.refused.length)) {
        throw new CalendarApiError("Calendar delivery incomplete before the daily deadline");
      }
      return calendarRemaining({ deadlineAt, now });
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      assertOwned?.();
      const timeout = remaining();
      try {
        const res = await fetchBrainWithAdminKey(fetchImpl, url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(envelope),
          signal: AbortSignal.timeout(timeout),
        }, () => adminKey);
        const body = await res.text().then((text) => {
          try { return JSON.parse(text); } catch { return null; }
        });
        if (res.ok && ["created", "updated", "unchanged"].includes(body?.action)) {
          out[body.action] += 1;
          failure = null;
          break;
        }
        failure = res.status === 422
          ? { source_id, code: "INPUT_REFUSED", labels: body?.labels || [] }
          : { source_id, code: "INGEST_FAILED", status: res.status };
      } catch (error) {
        if (error?.code === "source_ingest_lock_lost") throw error;
        if (["TimeoutError", "AbortError"].includes(error.name)) remaining();
        failure = { source_id, code: "INGEST_FAILED" };
      }
      if (attempt < maxAttempts) await sleep(Math.min(250 * attempt, remaining()));
    }
    if (failure) {
      const failures = failure.code === "INPUT_REFUSED" ? out.refused : out.errors;
      failures.push(failure);
    }
  }
  return out;
}
