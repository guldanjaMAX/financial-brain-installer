/** Reviewed instance configuration, never credentials or an inferred full-mailbox checkpoint. */
import { normalizeGmailSince } from './gmail-policy.js';
import { parseDriveScope } from './drive-refresh.js';
import { parseCalendarScope } from './calendar-refresh-protocol.js';
const fail = () => { throw new Error('Google source preparation is incomplete.'); };
export function googleCloudPlan(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['gmail', 'drive', 'calendar'].includes(k)) || !Object.keys(value).length) fail();
  const plan = {};
  if (value.gmail !== undefined) {
    const g = value.gmail;
    if (!g || Object.keys(g).some(k => !['mailbox','history_id','since','baseline_reviewed','writers_quiescent'].includes(k)) ||
        g.baseline_reviewed !== true || g.writers_quiescent !== true ||
        typeof g.mailbox !== 'string' || g.mailbox.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(g.mailbox) ||
        typeof g.history_id !== 'string' || !/^\d{1,20}$/.test(g.history_id)) fail();
    plan.gmail = { ...g, since: normalizeGmailSince(g.since ?? null) };
  }
  if (value.drive !== undefined) {
    const d = value.drive;
    if (!d || d.writers_quiescent !== true || Object.keys(d).some(k => !['scope','writers_quiescent'].includes(k))) fail();
    parseDriveScope(JSON.stringify(d.scope));
    plan.drive = { scope: d.scope, writers_quiescent: true };
  }
  if (value.calendar !== undefined) {
    const calendar = value.calendar;
    if (!calendar || calendar.writers_quiescent !== true ||
        Object.keys(calendar).sort().join(',') !== 'scope,writers_quiescent') fail();
    const scope = parseCalendarScope(calendar.scope);
    if (plan.gmail && plan.gmail.mailbox.toLowerCase() !== scope.account) fail();
    plan.calendar = { scope, writers_quiescent: true };
  }
  return plan;
}
