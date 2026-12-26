import { API_BASE, buildListParams, normalizeConfig } from './google-calendar-event.js';

export const CALENDAR_REFRESH_FORMAT = 'calendar-refresh-v1';
export const CALENDAR_ORIGINS = ['https://www.googleapis.com', 'https://gmail.googleapis.com', 'https://oauth2.googleapis.com'];
export const calendarFailure = () => Object.assign(new Error('Calendar refresh is incomplete. The saved checkpoint is retained.'),
  { code: 'calendar_incomplete' });
const match = (value, re) => typeof value === 'string' && re.test(value);
const validToken = token => token === null || match(token, /^[^\s\x00-\x20\x7f]{1,8192}$/);
const eventId = /^[A-Za-z0-9_-]{1,1024}$/;
const calendarId = /^(?!\.{1,2}$)[A-Za-z0-9_.@%+-]{1,320}$/;
const calendarKey = /^[a-z0-9_.@%+-]{1,320}$/;
const mailbox = /^[^\s@\x00-\x20\x7f]+@[^\s@\x00-\x20\x7f]+$/;

export function parseCalendarScope(input) {
  if (!input || Object.keys(input).sort().join(',') !== 'account,id,key,since' ||
      !match(input.id, calendarId) || !match(input.key, calendarKey) ||
      !match(input.account, mailbox) || input.account.length > 320 || typeof input.since !== 'string') throw calendarFailure();
  const config = normalizeConfig({ fullSyncSince: input.since });
  if (!config.fullSyncSince) throw calendarFailure();
  return { id: input.id, key: input.key, account: input.account.toLowerCase(), since: config.fullSyncSince };
}

export function parseCalendarBinding(raw) {
  const binding = JSON.parse(raw);
  if (!binding || Object.keys(binding).sort().join(',') !== 'consent,installation,scope,v' || binding.v !== 1 ||
      !match(binding.installation, /^[a-f0-9]{64}$/) || !match(binding.consent, /^[A-Za-z0-9_-]{43}$/) ||
      JSON.stringify(parseCalendarScope(binding.scope)) !== JSON.stringify(binding.scope)) throw calendarFailure();
  return binding;
}

export const initialCalendarCursor = () => JSON.stringify({ v: 1, sync: null, page: null, seq: 0 });

function parseCursor(raw) {
  const cursor = JSON.parse(raw);
  if (!cursor || Object.keys(cursor).sort().join(',') !== 'page,seq,sync,v' || cursor.v !== 1 ||
      !validToken(cursor.sync) || !validToken(cursor.page) || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0 ||
      cursor.seq >= Number.MAX_SAFE_INTEGER) throw calendarFailure();
  return cursor;
}

export function calendarEventOptions(scope) {
  const calendar = { id: scope.id, key: scope.key, label: null };
  const config = normalizeConfig({ calendars: [calendar], fullSyncSince: scope.since, maxResults: 1 });
  return { calendar, config };
}

export function calendarTransition(proposal, raw, scope) {
  const cursor = parseCursor(raw);
  if (proposal?.retryId !== undefined) {
    if (proposal.from !== raw || proposal.calendar !== scope.id ||
        Object.keys(proposal).sort().join(',') !== 'calendar,event,from,retryId' ||
        !match(proposal.retryId,eventId) || proposal.event !== null &&
        (proposal.event?.id !== proposal.retryId || !['cancelled','confirmed','tentative',undefined].includes(proposal.event.status))) throw calendarFailure();
    return {nextCursor:JSON.stringify({...cursor,seq:cursor.seq+1}), complete:false, sequence:cursor.seq+1};
  }
  if (!proposal || proposal.from !== raw || proposal.calendar !== scope.id ||
      Object.keys(proposal).sort().join(',') !== 'calendar,event,expired,from,page,sync' ||
      typeof proposal.expired !== 'boolean' || !validToken(proposal.page) || !validToken(proposal.sync)) throw calendarFailure();
  if (proposal.expired) {
    if (!cursor.sync || proposal.page !== null || proposal.sync !== null || proposal.event !== null) throw calendarFailure();
    return { nextCursor: JSON.stringify({ ...cursor, sync: null, page: null, seq: cursor.seq + 1 }),
      complete: false, sequence: cursor.seq + 1 };
  }
  if (Boolean(proposal.page) === Boolean(proposal.sync) ||
      proposal.page !== null && proposal.page === cursor.page ||
      proposal.event !== null && (!match(proposal.event?.id, eventId) ||
        !['cancelled', 'confirmed', 'tentative', undefined].includes(proposal.event.status))) throw calendarFailure();
  const next = { v: 1, sync: proposal.sync ?? cursor.sync, page: proposal.page, seq: cursor.seq + 1 };
  return { nextCursor: JSON.stringify(next), complete: next.page === null, sequence: next.seq };
}

export async function readCalendarProposal({ cursor: raw, scope, budget, accessToken, retryId }) {
  const cursor = parseCursor(raw);
  if (retryId !== undefined) {
    if (!match(retryId,eventId)) throw calendarFailure();
    const retry = {from:raw,calendar:scope.id,retryId,event:null};
    let response;
    try {
      response = await budget.request(API_BASE + '/calendars/' + encodeURIComponent(scope.id) + '/events/' + retryId,
        {headers:{Authorization:'Bearer '+accessToken}}, {metadata:true});
    } catch (error) {
      if (error.code === 'timeout' && !budget.providerHold) return retry;
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (!budget.providerHold && !response.headers.has('Retry-After') &&
          [400,404,408,410,422,500,502,504].includes(response.status)) return retry;
      throw Object.assign(calendarFailure(), {rejectedToken:response.status===401,retryAfter:response.headers.get('Retry-After')});
    }
    const event=await response.json().catch(()=>null);
    return event?.id===retryId ? {...retry,event} : retry;
  }
  const { config } = calendarEventOptions(scope);
  budget.page();
  const params = buildListParams({ syncToken: cursor.sync, pageToken: cursor.page, config });
  const url = API_BASE + '/calendars/' + encodeURIComponent(scope.id) + '/events?' + params;
  const response = await budget.request(url, { headers: { Authorization: 'Bearer ' + accessToken } }, { metadata: true });
  const proposal = { from: raw, calendar: scope.id, expired: response.status === 410,
    page: null, sync: null, event: null };
  if (proposal.expired) {
    await response.body?.cancel();
    return proposal;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const error = calendarFailure();
    if (response.status === 429 || response.status === 503) error.retryAfter = response.headers.get('Retry-After');
    if (response.status === 401) error.rejectedToken = true;
    throw error;
  }
  const data = await response.json();
  if (!Array.isArray(data?.items) || data.items.length > 1 ||
      (data.kind !== undefined && data.kind !== 'calendar#events')) throw calendarFailure();
  proposal.event = data.items[0] ?? null;
  proposal.page = data.nextPageToken ?? null;
  proposal.sync = data.nextSyncToken ?? null;
  return proposal;
}
