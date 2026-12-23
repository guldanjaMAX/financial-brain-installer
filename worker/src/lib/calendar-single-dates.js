/** Single dates of a repeating Google event that the owner called off.
 *
 * Google reports such a date as an event of its own, `<series>_<date>`, with
 * nothing in it but "cancelled". There is no saved record to mark, so the date
 * is kept on the saved series, where the calendar reading finds it
 * (calendar-days.js). Pure: the callers run the statements. */

/** Stands in the note of a load that has read every such date at least once. A
 * calendar loaded by an older version did not keep them. */
export const SINGLE_DATES_READ = 'called-off single dates of repeating events were read';

/** 20261214 for a whole day, 20261214T160000Z for a time. */
export const isDateStamp = value => typeof value === 'string' && /^\d{8}(?:T\d{6}Z)?$/.test(value);

/** `gcal:primary:abc_20261214T160000Z` as its series and its date, or null. */
export function singleDateOf(sourceId) {
  const at = sourceId.lastIndexOf('_'), date = sourceId.slice(at + 1);
  return at > 0 && isDateStamp(date) ? { series: sourceId.slice(0, at), dates: [date] } : null;
}

/** The write that adds the dates to the series, and a readback for the same
 * batch: `series` saved records, `kept` of them with every date.
 * After "change all following events" the later part is a series of its own,
 * `<series>_R<date>`, while its single dates keep the first name. So every part
 * is told; a date that is not one of its own changes nothing there. */
export function keepSingleDates(source, { series, dates }) {
  const uid = `${source}:${series}`, binds = [source, uid, uid + '_R', uid + '_S', JSON.stringify([...new Set(dates)])];
  const part = `source=?1 AND (doc_uid=?2 OR doc_uid>?3 AND doc_uid<?4) AND deleted_at IS NULL
    AND date_source IN ('calendar:event_start','calendar:all_day_start') AND json_valid(meta) AND json_extract(meta,'$.is_recurring_master')=1`;
  return {
    write: { sql: `/* calendar-cancellation */ UPDATE documents SET meta=json_set(meta,'$.cancelled_dates',json((SELECT json_group_array(value)
      FROM (SELECT value FROM json_each(documents.meta,'$.cancelled_dates') UNION SELECT value FROM json_each(?5))))) WHERE ${part}`, binds },
    readback: { sql: `SELECT COUNT(*) AS series,COALESCE(SUM(NOT EXISTS(SELECT value FROM json_each(?5)
      EXCEPT SELECT value FROM json_each(documents.meta,'$.cancelled_dates'))),0) AS kept FROM documents WHERE ${part}`, binds },
  };
}
