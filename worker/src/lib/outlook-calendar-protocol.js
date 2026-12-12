/** Metadata-only calendar checkpoint. Event text never enters a cursor. */
export const OUTLOOK_CALENDAR_SOURCE = 'outlook-calendar';
export const OUTLOOK_CALENDAR_CURSOR_FORMAT = 'outlook-calendar-delta-v1';
export const calendarWindow = (now = Date.now()) => {
  const day = 86_400_000, date = new Date(now);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return { start: new Date(midnight - 30 * day).toISOString(), end: new Date(midnight + 90 * day).toISOString() };
};
export const initialOutlookCalendarCursor = (now = Date.now()) => JSON.stringify({
  v: 1, window: calendarWindow(now), link: null, pending: null, sequence: 0, rebaselines: 0, complete: false,
});
