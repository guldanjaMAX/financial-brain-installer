/** Single dates of repeating events that were called off before the Brain could
 * keep them.
 *
 * Google reports such a date once, when it changes. A calendar that is loaded
 * already never hears of the older ones again, so the first good load after the
 * update asks for the whole list once: ids only, no titles and no people. From
 * then on every load keeps new ones by itself (calendar-single-dates.js in the
 * Worker). */
import { normalizeConfig, sourceIdFor } from '../worker/src/lib/google-calendar-event.js';
import { isDateStamp } from '../worker/src/lib/calendar-single-dates.js';

const FIELDS = 'items(id,status,recurringEventId),nextPageToken,nextSyncToken';
// The route reads at most 4 KB at a time.
const DATES_AT_ONCE = 100;

/** True when every called-off date is known. Anything that goes wrong here
 * leaves the finished load alone: the next load asks again.
 * @param {{ok: boolean, bounded?: boolean, calendars: object[], state: object}} result of syncAll; its state is updated
 * @param {Function} [list] listEvents of the connector
 * @param {(items: {source_id: string, dates: string[]}[]) => Promise<unknown>} mark
 * @param {() => void} save keeps the state */
export async function readSingleDatesOnce({ config, result, list, mark, save, context }) {
  if (result.state.calendar_single_dates_read) return true;
  if (!result.ok || result.bounded) return false;
  try {
    const settings = { ...normalizeConfig(config), maxResults: 2500 };
    for (const calendar of settings.calendars) {
      // A complete first load has just seen them all.
      const loaded = result.calendars.find(item => item.calendar_key === calendar.key);
      if (loaded?.mode === 'full' && loaded.authoritative_snapshot) continue;
      if (!list) return false;
      const { events } = await list({ calendar, config: settings, fields: FIELDS, ctx: { maxRetries: settings.maxRetries, ...context } });
      const series = new Map();
      for (const { id, status, recurringEventId } of events) {
        const date = String(id).split('_').at(-1);
        if (status === 'cancelled' && recurringEventId && isDateStamp(date)) series.set(recurringEventId, [...(series.get(recurringEventId) ?? []), date]);
      }
      const items = [];
      for (const [id, dates] of series) for (let i = 0; i < dates.length; i += DATES_AT_ONCE)
        items.push({ source_id: sourceIdFor(calendar.key, id), dates: dates.slice(i, i + DATES_AT_ONCE) });
      await mark(items);
    }
    result.state.calendar_single_dates_read = true;
    save();
    return true;
  } catch (error) {
    if (error?.code === 'source_ingest_lock_lost') throw error;
    return false;
  }
}
