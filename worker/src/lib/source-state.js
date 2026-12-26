// How is this source doing? One judge and one wording, for every place that says it.
//
// The Settings page, the status line, the status answer, the phone, the note in front of a search and the
// daily report each had a rule of their own. In the same minute one Drive "stopped" in a search, was "behind"
// in the status answer and "still loading" on the phone. Now freshnessReport judges a source once, the result
// travels with its row as `load_state`, and each place says it with stateSentence(). A place may add what only
// it shows: the unread files, the step to press, what one run did. It never says the state in other words.
//
// Presentation only. A gap of a search opens with the same sentence, but a state never makes a gap or takes one
// away. Never feed a state back into ingest, answer scores or writer health.
import { arrivalSentences, INDEXING_STUCK_MS, needsRepair, recordWords } from './source-arrivals.js';

const DAY = 86_400_000;
/** A list that was read longer ago than this is no longer called up to date, also between two planned checks. */
const IDLE_MS = 2 * DAY;
// A run that ended with one of these goes on by itself. It is no failed try.
const LOADING = new Set(['GOOGLE_CONTENT_PENDING', 'DRIVE_CHECKPOINT_PENDING', 'DROPBOX_CHECKPOINT_PENDING', 'DRIVE_FOLDER_REVIEW_PENDING',
  'OUTLOOK_REFRESH_PENDING', 'OUTLOOK_CALENDAR_REFRESH_PENDING', 'GMAIL_REFRESH_PENDING', 'GMAIL_REFRESH_WRITE_PENDING']);
const SIGN_IN = new Set(['AUTH_EXPIRED', 'AUTH_REQUIRED', 'AUTH_DENIED', 'MICROSOFT_RECONNECT_REQUIRED']);
// Each bank is judged on its own (bank-feed.js), and a saved note or an owner's own answer never loads.
const NOT_JUDGED = new Set(['bank_activity', 'plaid', 'owner-notes', 'owner_notes', 'curated', 'owner-confirmed', 'install-smoke', 'unregistered']);

const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const past = (value, now) => { const ms = typeof value === 'number' ? value : Date.parse(value ?? ''); return Number.isFinite(ms) && ms > 0 && ms <= now ? ms : 0; };
const iso = ms => ms ? new Date(ms).toISOString() : null;

/** How long a source may be silent. Hours do not matter: a daily source can be a little late without anything missing. */
export const inTimeMs = rhythm => Math.max(DAY, 1.5 * rhythm);
/** Silent for this long, it stopped. Before that it is only behind: a computer can be off for a weekend. */
export const stoppedMs = rhythm => Math.max(3 * DAY, 3 * rhythm);

const removedFiles = source => {
  const { operation_class: work, reason_counts: counts = {} } = source.last_failure ?? {};
  return source.kind === 'drive' && source.state === 'review' && work === 'drive_changes_check' &&
    Object.keys(counts).every(reason => ['removal_hold', 'removal_kept'].includes(reason)) ? positive(counts.removal_hold) : 0;
};
/** How many removed files wait to be settled, when nothing else is open in a Drive that was just checked. */
export const driveOnlyRemoved = source => source.last_failure?.error_class === 'file_attention' &&
  Date.parse(source.feed_checked_at) >= Date.parse(source.last_attempt_at) ? removedFiles(source) : 0;
/** A run that ended before the end of the change list reports removed files as a safety review. The next
 * run goes on by itself, so it is an unfinished try and no repair. */
export const driveTryUnfinished = source => source.reason_code === 'SAFETY_REVIEW_REQUIRED' && removedFiles(source) > 0;

/**
 * Every state, how it is proved and what the owner reads. {date} is the last sign of life, in the clock of the
 * place: the newest saved record, the newest run that got something done, or the newest check to the end.
 * "In time" is one and a half times the rhythm of the source, and at least a day. The first row that fits wins.
 * `tier` is its grade. `delayed`: late, and the grade says "behind", because the next load comes by itself.
 * `short` is for a line that names several sources, one and many: "Not everything is in yet: Gmail is behind."
 */
export const SOURCE_STATES = Object.freeze({
  kept: { tier: null, proof: 'The owner retired this source.',
    says: '{source} is kept as it was. It stays searchable and is no longer updated.' },
  sign_in: { tier: 'needs_you', proof: 'The service refused the sign-in, or the saved sign-in is gone.',
    says: '{source} needs you to sign in again. Nothing that came in after {date} is here.',
    short: ['needs you to sign in again', 'need you to sign in again'] },
  repair: { tier: 'needs_you', proof: 'The last load ended with a code that no new try repairs, and nothing came in with it or after it.',
    says: '{source} cannot load until it is repaired. Nothing that came in after {date} is here.',
    short: ['cannot load until it is repaired', 'cannot load until they are repaired'] },
  first_load: { tier: 'catching_up', proof: 'Nothing was saved or checked yet, and a load is under way.',
    says: '{source} is still loading for the first time.',
    short: ['is still loading for the first time', 'are still loading for the first time'] },
  nothing_yet: { tier: 'needs_you', proof: 'Nothing was saved or checked yet, and no load is under way.',
    says: '{source} has nothing loaded yet.',
    short: ['has nothing loaded yet', 'have nothing loaded yet'] },
  by_hand: { tier: null, proof: 'A folder that has no schedule.',
    says: '{source}: last added {date}. New files come in when you add them.' },
  unplanned: { tier: null, proof: 'Any other source that has no schedule.',
    says: '{source} does not load by itself. Nothing that came in after {date} is here.',
    short: ['does not load by itself', 'do not load by themselves'] },
  still_loading: { tier: 'catching_up', proof: 'Records came in lately, but the last check to the end is too old. Or: in time, no failed try, and items still wait.',
    says: '{source}: new files do come in. The last one was saved {date}. The full check is not finished yet: 3 files are still waiting.',
    short: ['is not fully checked yet', 'are not fully checked yet'] },
  loading_now: { tier: 'catching_up', proof: 'A run is open for less than 6 hours, and the row above does not fit.',
    says: '{source} is loading now. What came in after {date} may not be here yet.',
    short: ['is loading now', 'are loading now'] },
  stopped: { tier: 'needs_you', proof: 'No sign of life for 3 times its rhythm, and at least 3 days.',
    says: '{source} stopped loading. Nothing that came in after {date} is here.',
    short: ['stopped loading', 'stopped loading'] },
  behind: { tier: 'needs_you', delayed: true, proof: 'No sign of life in time, but not yet for so long.',
    says: '{source} is behind. Nothing that came in after {date} is here.',
    short: ['is behind', 'are behind'] },
  waits: { tier: 'catching_up', proof: 'In time, and the service asked the Brain to wait.',
    says: '{source} is waiting, because its service asked for a pause. What came in after {date} may not be here yet. It goes on by itself.',
    short: ['waits, because its service asked for a pause', 'wait, because their service asked for a pause'] },
  try_failed: { tier: 'catching_up', proof: 'In time, but the last try ended with an error after the last sign of life.',
    says: '{source}: the last try did not finish. What came in after {date} may not be here yet. It tries again by itself.',
    short: ['did not finish its last try', 'did not finish their last try'] },
  texts_wait: { tier: 'catching_up', proof: 'In time, but conversations that are still open wait on the Mac that reads them.',
    says: 'Some {source} conversations are still on the capture Mac and have not been delivered yet.',
    short: ['has conversations that are not loaded yet', 'have conversations that are not loaded yet'] },
  not_confirmed: { tier: 'catching_up', proof: 'In time, but the last check could not prove that every record came in.',
    says: '{source}: the last check could not confirm that everything came in. It checks again by itself.',
    short: ['could not be fully checked', 'could not be fully checked'] },
  planned: { tier: 'ok', proof: 'In time for a source that loads every few days, and the last check to the end is more than 2 days old.',
    says: '{source} was last checked {date}. Its next check is planned, and newer records are not here yet.',
    short: ['waits for its next planned check', 'wait for their next planned check'] },
  up_to_date: { tier: 'ok', proof: 'The last check to the end is in time. Single files that nobody can read are a remark, not a hole.',
    says: '{source} is up to date.',
    short: ['is up to date', 'are up to date'] },
});

/**
 * Which state is this source in? `row` is its line in the source report, `arrivals` what sourceArrivals() read
 * for it, `rhythm` the milliseconds between two loads (null when nobody loads it by itself), `checked` a check
 * to the end that the row does not carry, `open` the start of a run that has no end and `cloud` a source that the
 * Brain loads itself, so no computer has to be on. `attempted` is its last try there: cloud mail writes no receipt
 * of a run. Null for a row that is no loading source. `daily` of a source without a rhythm is its state for a computer
 * that does load it every day: the Brain learns the rhythm only when the daily update is installed again.
 */
export function judgeSource(row, arrivals, clocks) {
  const { now, rhythm = null, checked = null, open = null, created = null, attempted = null, cloud = false, timeZone = null } = clocks;
  if (NOT_JUDGED.has(row.kind) || NOT_JUDGED.has(row.name) || row.state === 'unregistered') return null;
  const code = row.issue_code || row.reason_code, failure = row.kind === 'drive' ? row.last_failure : null;
  // Drive can read its list of changes to the end while older files still wait. Only when nothing but files that
  // nobody can read is left, that is a whole check. Everywhere else a run that read to the end is one.
  const settled = row.kind !== 'drive' || failure?.error_class === 'file_attention' && failure.feed_caught_up === true && !failure.reason_counts?.item_retry;
  // The newest mail can be read to its end while the older mail still loads, and no new mail is no missing mail.
  const feed = past(row.feed_checked_at, now), kept = Math.max(past(row.feed_saved_at, now), past(row.gmail_newest_checked_at, now));
  const whole = Math.max(arrivals.full ?? 0, past(checked, now), settled ? feed : 0), newest = Math.max(arrivals.newest ?? 0, whole, feed, kept);
  const tried = past(row.last_attempt_at, now), failed = Boolean(row.last_attempt_code) && !LOADING.has(row.last_attempt_code), tripped = failed && tried > newest;
  const running = past(open, now) > 0 && now - past(open, now) <= INDEXING_STUCK_MS, removed = driveOnlyRemoved(row), newMail = past(row.gmail_newest_checked_at, now);
  const unfinished = row.state === 'indexing' || LOADING.has(code) || positive(row.content_pending_count) > 0 || ['catching_up', 'checking_saved_mail'].includes(row.continuation) ||
    failure?.feed_caught_up === true && !settled && (row.state === 'broken' || positive(failure.reason_counts?.item_retry) > 0);
  const is = (id, more) => ({ id, at: iso(newest), checked_at: iso(whole), ...(rhythm !== null ? { scheduled: true } : {}), ...(cloud ? { cloud: true } : {}), ...(removed ? { removed } : {}), ...(timeZone ? { time_zone: timeZone } : {}), ...more });

  if (row.state === 'manual' && String(row.reason).startsWith('historical')) return is('kept');
  if (row.state === 'needs_you' || row.repair_action === 'reconnect_google' || SIGN_IN.has(code) && row.state !== 'ok') return is('sign_in');
  const repair = Boolean(row.setup_issue || needsRepair(code) && !driveTryUnfinished(row) || row.kind === 'custom_api' && row.issue_code || failure?.error_class === 'auth');
  if (repair && !(arrivals.arriving && newest >= tried)) return is('repair');
  // Two weeks without a recording are normal. Only an unconfirmed check says something about Zoom.
  if (row.kind === 'zoom' && row.state === 'review') return is('not_confirmed');
  if (!newest) {
    const age = past(created, now) ? now - past(created, now) : 0, limit = stoppedMs(rhythm ?? DAY);
    const began = Math.max(tried, past(attempted, now));
    const moving = (unfinished || began > tried) && !failed && began > 0 && now - began <= Math.max(IDLE_MS, inTimeMs(rhythm ?? DAY));
    if (running || moving || unfinished && age < limit) return is('first_load');
    return is('nothing_yet', { connected_at: iso(past(created, now)), ...(rhythm !== null && age >= limit ? { overdue: true } : {}) });
  }
  if (rhythm === null) return running ? is('loading_now') : is(row.kind === 'upload' ? 'by_hand' : 'unplanned',
    { ...(failed && tried > whole ? { failed_at: iso(tried) } : {}), daily: judgeSource(row, arrivals, { ...clocks, rhythm: DAY }) });

  const silent = now - newest, late = !whole || now - whole > inTimeMs(rhythm), coming = Boolean(arrivals.saved) && now - arrivals.saved <= inTimeMs(rhythm);
  const still = () => is('still_loading', { ...(coming ? { coming: true } : {}), saved_at: iso(arrivals.saved), moved_at: iso(Math.max(arrivals.moved ?? 0, feed, kept) || newest), ...(newMail ? { new_mail_at: iso(newMail) } : {}),
    waiting: positive(row.gmail_older_waiting) || positive(row.content_pending_count),
    failed: positive(row.content_pending_count) ? 0 : positive(row.failed_documents), ...(repair ? { repair: true } : {}) });
  if (late && coming && !tripped) return still();
  if (running) return is('loading_now');
  if (silent >= stoppedMs(rhythm)) return is('stopped');
  if (silent > inTimeMs(rhythm)) return is('behind');
  if (row.continuation === 'rate_limited' || code === 'RATE_LIMITED') return is('waits');
  if (tripped) return is('try_failed');
  if (late || unfinished) return still();
  if (code === 'IMESSAGE_OPEN_CONVERSATIONS' && row.state === 'stale') return is('texts_wait');
  // A folder and a Drive name the file they could not read. A mailbox that fails on one email can hide more.
  if (['review', 'broken'].includes(row.state) && !(feed && feed >= tried && ['upload', 'drive'].includes(row.kind))) return is('not_confirmed');
  return is(now - whole > IDLE_MS ? 'planned' : 'up_to_date');
}

/**
 * The state after a run of this computer that ended with an error, when the Brain does not know that run yet: the
 * network was gone, or the sign-in of this computer. The same for a run that left work over (`left`, `waiting`) in a
 * source that was whole before it. All else a run can tell is a remark on the state, because the other places say the
 * state that the Brain has.
 */
export function stateAfterRun(state, { status, completed_at = null, issue_code, reason_code, cause } = {}, { saved = false, left = false, waiting = 0 } = {}) {
  if (!state || state.id === 'kept') return state;
  const code = issue_code || cause?.issue_code || reason_code;
  if (SIGN_IN.has(code)) return { ...state, id: 'sign_in' };
  if (status !== 'failed' && ['up_to_date', 'planned'].includes(state.id) && left) return { ...state, id: 'still_loading', ...(saved ? { coming: true, saved_at: completed_at } : {}), moved_at: completed_at, waiting, failed: 0 };
  if (status !== 'failed' || ['sign_in', 'repair', 'first_load', 'nothing_yet', 'stopped', 'behind'].includes(state.id)) return state;
  if (needsRepair(code)) return { ...state, id: 'repair' };
  if (['by_hand', 'unplanned'].includes(state.id)) return { ...state, failed_at: completed_at };
  return { ...state, id: code === 'RATE_LIMITED' ? 'waits' : code === 'drive_check_unverified' ? 'not_confirmed' : 'try_failed' };
}

/** The time as a search shows it. Settings and the status line use the same one, so one state reads the same there. */
export function stateClock(timeZone) {
  try { if (timeZone) new Intl.DateTimeFormat('en-US', { timeZone }); }
  catch { timeZone = undefined; }
  return ms => new Intl.DateTimeFormat('en-US', { timeZone: timeZone || 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', ...(timeZone ? {} : { timeZoneName: 'short' }) }).format(ms).replace(/\s/g, ' ');
}

/**
 * The one sentence for a state. `when` writes a time the way that place writes it. `scheduled` is false when this
 * computer knows that no next load comes by itself: then the sentence does not promise one.
 */
export function stateSentence(state, label, kind, { when = stateClock(state.time_zone), scheduled = true } = {}) {
  const at = value => value ? Date.parse(value) : null;
  if (state.id === 'still_loading') return arrivalSentences(label, kind, { coming: state.coming === true, saved: at(state.saved_at), moved: at(state.moved_at), newMail: at(state.new_mail_at) },
    { when, waiting: state.waiting, failed: state.failed }) + (state.repair ? ' The rest needs a repair first.' : '');
  const said = SOURCE_STATES[state.id].says.split(/(?<=\.) /).filter(part => (state.at || !part.includes('{date}')) &&
    (scheduled || !/^It (?:goes on|tries again|checks again) by itself\.$/.test(part)));
  // Nobody loads this one by itself, so no next try repairs the one that failed.
  if (state.failed_at) said.push(`The last try, ${when(at(state.failed_at))}, did not finish, so newer ${recordWords(kind)} may be missing.`);
  return said.join(' ').replace('{source}', () => label).replace('{date}', () => when(at(state.at)));
}
