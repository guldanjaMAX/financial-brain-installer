/** Read-only, bounded calendarView delta. Continuations stay on the exact Graph collection. */
import { microsoftCloudAccessToken } from './microsoft-consent.js';
import { GRAPH_ORIGIN, graphId } from './cloud-outlook-reader.js';
import { knownMicrosoftTimeZone } from './microsoft-time.js';

export const OUTLOOK_CALENDAR_PREFER = 'IdType="ImmutableId", outlook.body-content-type="text", outlook.timezone="UTC", odata.maxpagesize=10';
const fail = code => { throw Object.assign(new Error('Outlook calendar refresh is incomplete.'), { code }); };
const path = '/v1.0/me/calendarView/delta';
export function calendarDeltaUrl(window, link = null) {
  if (!window || !['start', 'end'].every(k => typeof window[k] === 'string' &&
      Number.isFinite(Date.parse(window[k])) && new Date(window[k]).toISOString() === window[k]) ||
      Date.parse(window.end) - Date.parse(window.start) !== 120 * 86_400_000) fail('cursor');
  if (link === null) {
    const url = new URL(GRAPH_ORIGIN + path);
    url.search = new URLSearchParams({ startDateTime: window.start, endDateTime: window.end }).toString();
    return url.href;
  }
  if (typeof link !== 'string' || link.length === 0 || link.length > 16000) fail('cursor');
  let url; try { url = new URL(link); } catch { fail('cursor'); }
  if (url.origin !== GRAPH_ORIGIN || url.username || url.password || url.hash || url.pathname !== path ||
      ['startDateTime', 'endDateTime'].some(k => url.searchParams.has(k) &&
        (url.searchParams.getAll(k).length !== 1 || url.searchParams.get(k) !== window[k === 'startDateTime' ? 'start' : 'end']))) fail('cursor');
  return url.href;
}

export function createOutlookCalendarReader({ env, expectedConsent, accessToken = microsoftCloudAccessToken, transport, now = Date.now }) {
  async function request(url, budget, prefer = OUTLOOK_CALENDAR_PREFER, rejectedToken = undefined) {
    const acquired = await accessToken(env, { expectedStateHash: expectedConsent,
      requiredScope: 'Calendars.Read', rejectedToken, transport: (u, options) => budget.request(u, options, { metadata: true }) });
    if (!acquired.accessToken) fail(acquired.reason ?? 'needs_reconnect');
    const response = await (transport ?? ((u, options) => budget.request(u, options)))(url, {
      method: 'GET', redirect: 'manual', headers: { Authorization: 'Bearer ' + acquired.accessToken, Prefer: prefer },
    });
    if (response.redirected || response.status >= 300 && response.status < 400) { await response.body?.cancel(); fail('redirect'); }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      if (response.status === 401 && rejectedToken === undefined) return request(url, budget, prefer, acquired.accessToken);
      // Calendar access can be denied independently of the shared mail grant.
      fail('needs_reconnect');
    }
    if (response.status === 410) { await response.body?.cancel(); fail('cursor_expired'); }
    if (response.status === 429 || response.status === 503) {
      const after = response.headers.get('Retry-After'); await response.body?.cancel();
      const at = /^\d{1,8}$/.test(after ?? '') ? now() + Number(after) * 1000 : Date.parse(after ?? '');
      throw Object.assign(new Error('Outlook calendar refresh is paused.'), { code: response.status === 429 ? 'throttled' : 'provider_unavailable',
        retryAt: Number.isFinite(at) ? Math.max(now() + 1000, at) : now() + 60_000 });
    }
    if (!response.ok) { await response.body?.cancel(); fail(response.status === 404 ? 'not_found' : 'provider_unavailable'); }
    const reader = response.body?.getReader(); if (!reader) fail('provider_response');
    const parts = []; let length = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break;
      length += value.length; if (length > 2 * 1024 * 1024) fail('response_too_large'); parts.push(value); }
    } finally { await reader.cancel(); reader.releaseLock(); }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.length; }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { fail('provider_response'); }
  }
  return {
    async page(window, link, budget) {
      budget.page(); const data = await request(calendarDeltaUrl(window, link), budget);
      const next = data?.['@odata.nextLink'] ?? null, delta = data?.['@odata.deltaLink'] ?? null;
      if (!Array.isArray(data?.value) || data.value.length > 100 || Boolean(next) === Boolean(delta)) fail('provider_response');
      if (next !== null) calendarDeltaUrl(window, next); if (delta !== null) calendarDeltaUrl(window, delta);
      if (next === link && next !== null) fail('cursor');
      const items = data.value.map(item => {
        if (!graphId(item?.id) || item.isCancelled !== undefined && typeof item.isCancelled !== 'boolean') fail('provider_response');
        return { id: item.id, removed: Boolean(item['@removed']), cancelled: item.isCancelled === true };
      });
      return { items, next, delta };
    },
    async event(id, budget) {
      if (!graphId(id)) fail('cursor');
      const url = GRAPH_ORIGIN + '/v1.0/me/events/' + encodeURIComponent(id).replaceAll("'", '%27');
      let item = await request(url, budget);
      if (item?.id !== id) fail('provider_response');
      if (['isCancelled', 'isAllDay'].some(flag => item[flag] !== undefined && typeof item[flag] !== 'boolean')) fail('provider_response');
      if (item.type !== undefined && !['singleInstance', 'occurrence', 'exception', 'seriesMaster'].includes(item.type)) fail('provider_response');
      if (item.type === 'seriesMaster') return item;
      if (item.isAllDay === true) {
        const zone = knownMicrosoftTimeZone(item.originalStartTimeZone || item.start?.timeZone) || knownMicrosoftTimeZone(env.BRAIN_TIMEZONE);
        if (!zone) fail('provider_response');
        if (zone !== item.start?.timeZone) {
          item = await request(url, budget, OUTLOOK_CALENDAR_PREFER.replace('outlook.timezone="UTC"', `outlook.timezone="${zone}"`));
          if (item?.id !== id || item.isAllDay !== true || knownMicrosoftTimeZone(item.start?.timeZone) !== zone) fail('provider_response');
          if (item.isCancelled !== undefined && typeof item.isCancelled !== 'boolean') fail('provider_response');
        }
        if (![item.start, item.end].every(slot => knownMicrosoftTimeZone(slot?.timeZone) === zone &&
          /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?$/.test(slot?.dateTime ?? ''))) fail('provider_response');
      }
      return item;
    },
  };
}
