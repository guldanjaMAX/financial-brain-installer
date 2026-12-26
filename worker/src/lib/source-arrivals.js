// Does a source still bring records in, and when did it last do so?
//
// sources.last_ingest_at moves only when a run went from beginning to end and
// nothing was left over. A few files that wait or cannot be read hold it still
// for months while new files are saved every day. It proves when the last full
// check finished. It never proves that nothing came in since then.
//
// Field evidence (24 December): a Drive that saved files almost every day was
// called stopped for months, in front of every answer, and the owner was told to
// turn the computer on.
//
// "Stopped" needs both: nothing was saved, and no run got anything done. Every
// place that judges a source reads it here, so they cannot disagree.
const DAY = 86_400_000;
/** A run that is open for longer than this hangs. */
export const INDEXING_STUCK_MS = 6 * 60 * 60 * 1000;

/**
 * Two more clocks beside a registry row `s`: the newest record really saved, and
 * the newest run that got something done. A finished run that only left items
 * waiting did look at the source. A run that saw records and accepted or
 * confirmed none did not get further, and neither did one that confirmed some
 * and failed before the end. Files that are only online leave a walk open that did
 * reach its end (the last 0 says that it did not give up). Runs are one short walk of idx_sync_runs_source; the
 * upper bound leaves out older receipts that kept their time as text.
 */
export const SOURCE_ARRIVAL_COLUMNS = `
  (SELECT stats.last_ingest_at FROM corpus_stats stats WHERE stats.source=s.name) AS last_saved_at,
  (SELECT MAX(COALESCE(seen.finished_at,seen.started_at)) FROM (
     SELECT run.started_at,run.finished_at,run.docs_added+run.docs_updated AS saved,run.docs_unchanged,run.walk_complete,run.error,run.refusal_reason
       FROM sync_runs run WHERE run.source=s.name AND run.started_at<=253402300799999
      ORDER BY run.started_at DESC LIMIT 40) seen
    WHERE seen.saved>0 OR seen.finished_at IS NOT NULL AND (seen.error='GOOGLE_CONTENT_PENDING'
      OR seen.docs_unchanged>0 AND (seen.error IS NULL OR seen.walk_complete=1 OR rtrim(seen.refusal_reason,'"}') GLOB '*local_cloud_waiting_v1:*:0'))) AS last_moved_at`;

const SIGN_IN = new Set(['AUTH_EXPIRED', 'AUTH_REQUIRED', 'AUTH_DENIED', 'MICROSOFT_RECONNECT_REQUIRED', 'REMOTE_PERMISSION_DENIED']);
// Trying again does not repair these. A person has to look.
const NEEDS_REPAIR = new Set(['REMOTE_PERMISSION_DENIED', 'SAFETY_REVIEW_REQUIRED', 'CONFIG_INVALID', 'SOURCE_PROGRESS_STALLED',
  'GMAIL_HISTORY_RECONCILIATION_REQUIRED', 'MICROSOFT_ACCOUNT_NOT_SUPPORTED', 'MICROSOFT_DRIVE_UNAVAILABLE', 'REMOTE_NOT_FOUND', 'VECTOR_DRAIN_FAILED']);
export const needsRepair = code => NEEDS_REPAIR.has(code);
// A clock in the future proves nothing.
const past = (value, now) => {
  const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(ms) && ms > 0 && ms <= now ? ms : null;
};

/**
 * `full` is the last full check, `saved` the newest saved record, `moved` the
 * newest run that got something done and `newest` the latest of the three.
 * `arriving`: something came in, or a run moved, after the last full check and
 * within the rhythm of this source, or a run is open right now after a pause (the
 * oldest open one counts, so a load that breaks off every day is not alive).
 * `running`: only such an open run speaks for it. `coming`: a record itself came in that
 * lately. `quiet`: past its rhythm without any of it.
 */
export function sourceArrivals(row, now, code = row.stale_reason) {
  const full = past(row.last_ingest_at, now);
  // The bank list is as old as its slowest bank. One bank that loads proves nothing for the others.
  if (row.kind === 'bank_activity') return { full, saved: null, moved: null, newest: full, arriving: false, running: false, coming: false, quiet: false };
  // Without a sign-in nothing new can come in. A record saved some other way must not cover that up.
  const closed = SIGN_IN.has(String(code ?? '').trim().toUpperCase());
  // A run can read a whole list to its end while it saves and confirms nothing. The feed dates prove that.
  const moved = Math.max(...[row.last_moved_at, row.feed_checked_at, row.feed_saved_at].map(value => past(value, now) ?? 0)) || null, saved = closed ? null : past(row.last_saved_at, now);
  const newest = Math.max(full ?? 0, saved ?? 0, moved ?? 0) || null;
  const rhythm = Math.max(DAY, 1500 * (Number(row.expected_refresh_seconds) || 0)), late = newest !== null && now - newest > rhythm;
  const open = past(typeof row.indexing_started_at === 'string' ? Date.parse(row.indexing_started_at) : row.indexing_started_at, now);
  const running = late && !closed && open !== null && now - open <= INDEXING_STUCK_MS;
  return { full, saved, moved: running ? open : moved, newest, running, coming: saved !== null && now - saved <= rhythm,
    arriving: running || !closed && newest !== null && !late && newest > (full ?? 0), quiet: late && !running };
}

/**
 * A good load of a mailbox: it ended without an error, nothing in it failed, and
 * it saved or confirmed mail, or the registry accepted its end as a check. An email
 * that is kept out on purpose, or an attachment that nobody can read, is a remark on
 * the load, not a hole in it: those are counted where the owner reads them. A run to
 * the end that saw nothing is a check by itself, as in providerNoChangeCheckAt. Only
 * an Outlook one is not: its end must be proven first, and then the registry has it.
 * `run` is an alias of sync_runs, `registry` the source's last_ingest_at in
 * milliseconds, `kind` the kind of the source.
 *
 * Field evidence (24 December): the mail list asked for a load without any remark
 * and said "last fully loaded" three weeks ago. The health answer had this morning.
 */
export const goodLoadSql = (run, registry, kind) => `typeof(${run}.finished_at)='integer' AND ${run}.error IS NULL AND COALESCE(${run}.docs_failed,0)=0 AND (
      ${run}.walk_complete=1 AND (${run}.finished_at<=${registry}
        OR ${kind}<>'microsoft' AND ${run}.files_seen=0 AND ${run}.refusal_reason IS NULL AND COALESCE(${run}.docs_refused,0)=0)
      OR ${run}.docs_added+${run}.docs_updated+${run}.docs_unchanged>0 AND
        (${run}.refusal_reason IS NULL OR ${run}.docs_refused>0 OR ${run}.refusal_reason GLOB 'unread_inputs_v1:*'))`;

/**
 * The one clock for "when was this mail last loaded?", for the mail list, the
 * search reply and the health answer. `run` is the newest good load, `whole` says
 * that it went to the end, and `cloud` is the last finished check in the cloud,
 * which not every mailbox writes down as a run. Only without both is the
 * registry's own save time used: a load that broke off can have moved it.
 */
export function mailLoad({ run, whole, cloud, ingest, cursor }, now) {
  const own = past(run, now) ?? 0, checked = past(cloud, now) ?? 0, proven = Math.max(own, checked) || null;
  return { at: proven ?? (Math.max(past(ingest, now) ?? 0, past(cursor, now) ?? 0) || null), proven,
    whole: proven === null || checked >= own || Boolean(whole) };
}

const FILES = { come: 'new files do come in', one: 'file', many: 'files' }, MAIL = { come: 'mail does come in', one: 'email', many: 'emails' },
  MESSAGES = { come: 'new messages do come in', one: 'message', many: 'messages' }, RECORDS = { come: 'new records do come in', one: 'record', many: 'records' };
const WORDS = { drive: FILES, dropbox: FILES, upload: FILES, notion: FILES, gmail: MAIL, imap: MAIL,
  imessage: MESSAGES, whatsapp: MESSAGES, slack: MESSAGES, 'iphone-backup': MESSAGES };
/** emails, files, messages or records. */
export const recordWords = kind => (WORDS[kind] ?? RECORDS).many;
const counted = (n, { one, many }) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * What an owner may hear while the full check is still open: what comes in, and
 * how far the full check is. `when` writes a time the way that place writes it.
 * `newMail` is the start of a check that read the newest mail of a mailbox to its
 * end. Then only older mail can be missing, and the owner reads up to when.
 */
export function arrivalSentences(label, kind, { coming, saved = null, moved = null, newMail = null }, { when = null, waiting = 0, failed = 0 } = {}) {
  const plain = WORDS[kind] ?? RECORDS, words = newMail === null ? plain : { ...plain, one: 'older ' + plain.one, many: 'older ' + plain.many };
  const first = newMail !== null ? [coming ? `${label}: ${words.come}.` : `${label} is still being checked.`, when && `The newest mail was last checked ${when(newMail)}.`]
    : coming ? [`${label}: ${words.come}.`, when && `The last one was saved ${when(saved)}.`]
    : [`${label} is still being checked.`, when && moved !== null && `The last check ran ${when(moved)}.`, when && saved !== null && `The last new ${words.one} was saved ${when(saved)}.`];
  const open = [waiting > 0 && `${counted(waiting, words)} ${waiting === 1 ? 'is' : 'are'} still waiting`,
    failed > 0 && `${counted(failed, plain)} could not be loaded in the last run`].filter(Boolean);
  return [...first, open.length ? `The full check is not finished yet: ${open.join(' and ')}.`
    : `The full check is not finished yet, so some ${words.many} may still be missing.`].filter(Boolean).join(' ');
}
