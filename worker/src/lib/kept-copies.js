// Saved copies that the owner kept after the file left Google Drive.
//
// Only the computer that reads Drive knows them. It sends file ids, never a
// name, spread over 64 pages, and only the pages that this Brain does not hold
// yet: one Drive had 35,237 of them. The pages stand under a name of their own
// in the owner's Brain, "@kept:<source>", and leave with the source.
//
// The computer uses this module too, so both sides build a page the same way.

const PREFIX = '@kept:', EVENT = 'kept_copies:';
export const KEPT_PAGES = 64;
/** The list travels with a receipt that matters more. The rest waits for the next check. */
export const KEPT_IDS = 10_000;
const ID = /^[A-Za-z0-9_-]{1,120}$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const mixed = text => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
};
const pageOf = id => mixed(id) % KEPT_PAGES;

/** One page as it is stored: its mark, then every id with the way it left. */
function pageText({ gone, moved }) {
  const ids = [...gone.map(id => id + ':gone'), ...moved.map(id => id + ':moved')].sort();
  return ids.length ? `${mixed(ids.join('|')).toString(36)}-${ids.length}|${ids.join('|')}|` : '';
}
const markOf = text => text.slice(0, text.indexOf('|'));

// ------------------------------------------------------- on the owner's computer --

/** The pages to send: those that differ from the marks in `held`, at most KEPT_IDS ids. */
export function keptCopyPages(files, held) {
  if (!plain(held)) return []; // An older Brain does not keep this list.
  const pages = Array.from({ length: KEPT_PAGES }, (_, page) => ({ page, gone: [], moved: [] }));
  for (const { id, how } of files) if (ID.test(id)) pages[pageOf(id)][how].push(id);
  let room = KEPT_IDS;
  return pages.filter(page => {
    const size = page.gone.length + page.moved.length;
    if (markOf(pageText(page)) === (held[page.page] ?? '') || size > room) return false;
    room -= size;
    return true;
  });
}

// ------------------------------------------------------------- in the owner's Brain --

/** The pages of a receipt, or null when they are not that. */
export function normalizeKeptCopies(value) {
  const ids = list => Array.isArray(list) && list.every(id => typeof id === 'string' && ID.test(id));
  if (!Array.isArray(value) || !value.every(row => plain(row) && Number.isInteger(row.page) && row.page >= 0 && row.page < KEPT_PAGES &&
      ids(row.gone) && ids(row.moved)) || new Set(value.map(row => row.page)).size !== value.length ||
      value.reduce((sum, row) => sum + row.gone.length + row.moved.length, 0) > KEPT_IDS) return null;
  return value.map(({ page, gone, moved }) => ({ page, gone, moved }));
}

/** What the Brain holds: page => mark. Null, and nothing is sent, when that cannot be read: a list never costs a load its receipt. */
export async function keptCopyMarks(db, source) {
  try {
    const { results } = await db.prepare(`SELECT event,substr(detail,1,instr(detail,'|')-1) AS mark FROM source_events WHERE source_name=?1`)
      .bind(PREFIX + source).all();
    return Object.fromEntries(results.map(row => [row.event.slice(EVENT.length), row.mark]));
  } catch { return null; }
}

/** For the receipt's own transaction: every page that came replaces the one before it. */
export function keptCopyStatements(db, source, pages) {
  const rows = JSON.stringify(pages.map(page => ({ event: EVENT + page.page, count: page.gone.length + page.moved.length, text: pageText(page) })));
  // By the clock that also dates a saved copy, never the computer's.
  const at = new Date(Date.now()).toISOString();
  return [db.prepare("DELETE FROM source_events WHERE source_name=?1 AND event IN (SELECT json_extract(value,'$.event') FROM json_each(?2))").bind(PREFIX + source, rows),
    db.prepare(`INSERT INTO source_events (source_name,event,at,documents,detail)
      SELECT ?1,json_extract(value,'$.event'),?2,json_extract(value,'$.count'),json_extract(value,'$.text')
      FROM json_each(?3) WHERE json_extract(value,'$.count')>0`).bind(PREFIX + source, at, rows)];
}

export const forgetKeptCopies = (db, source) => db.prepare('DELETE FROM source_events WHERE source_name=?1').bind(PREFIX + source).run();

const savedOn = (ms, timeZone) => {
  const words = zone => new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'long', day: 'numeric' }).format(ms);
  try { return words(timeZone || 'UTC'); } catch { return words('UTC'); }
};

/**
 * The part of a read about found records that asks for their saved copies.
 *
 * It travels inside a statement that is sent anyway. While mail is loading, a
 * busy database lets every further statement wait for a turn of its own, and
 * the owner waits with it. A Drive that the cloud reads is no longer looked at
 * by the computer, so its files are left out.
 */
export function keptCopyPart(rows) {
  const wanted = rows.filter(row => row?.source_kind === 'drive' && typeof row.source_id === 'string').map(row => {
    const id = row.source_id.split('#')[0];
    return { uid: row.doc_uid, event: EVENT + pageOf(id), id: `|${id}:` };
  });
  return wanted.length ? { value: JSON.stringify(wanted), sql: `SELECT d.doc_uid,NULL,d.ingested_at,e.at,
        instr(e.detail,json_extract(w.value,'$.id')||'gone|')>0
      FROM json_each(?) w JOIN documents d ON d.doc_uid=json_extract(w.value,'$.uid')
      JOIN source_events e ON e.source_name='${PREFIX}'||d.source AND e.event=json_extract(w.value,'$.event')
      WHERE instr(e.detail,json_extract(w.value,'$.id'))>0
        AND NOT EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=d.source AND r.mode='cloud')` } : null;
}

/**
 * "saved copy from December 3, 2025, no longer in your Drive". A copy that was
 * saved after the list came from a file that is there again and gets no words.
 */
export const keptCopyWords = ({ ingested_at, listed_at, gone }, timeZone) => ingested_at <= Date.parse(listed_at)
  ? `saved copy from ${savedOn(ingested_at, timeZone)}, no longer in ${gone ? 'your Drive' : 'the folders your Brain reads'}` : undefined;
