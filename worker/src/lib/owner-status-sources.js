// One source in plain words for the status answer: its own last good load, how
// far behind it is, what it could not read, and whether a person has to act.
// It reads the source report the Brain already keeps. Failure codes stay here;
// the owner sees a sentence.
import { normalizeUnreadSummary, parseUnreadInputs } from './unread-inputs.js';
import { reconnectUrl, signInProvider } from './provider-signin.js';
import { count, list } from './owner-status-words.js';
import { reasonCounts } from './unread-names.js';
import { driveOnlyRemoved, driveOnlyWaits, driveTryUnfinished, removedFilesMessage } from './owner-source-status.js';

const DAY = 86_400_000;
export const HELP = 'say "Help with my Brain"';
/** The order the owner reads them in. */
export const AREAS = { bank: 'Bank', business: 'Business data', mail: 'Email', calendar: 'Calendar', files: 'Files',
  texts: 'Texts', calls: 'Calls and meetings', other: 'Other' };
const UNITS = { business: 'records', mail: 'emails', calendar: 'events', files: 'files', texts: 'texts', calls: 'calls', other: 'records' };
const KINDS = {
  gmail: ['mail', 'Gmail'], imap: ['mail', 'Email'], calendar: ['calendar', 'Google Calendar'],
  drive: ['files', 'Google Drive'], dropbox: ['files', 'Dropbox'], notion: ['files', 'Notion'], upload: ['files', 'Files from your computer'],
  imessage: ['texts', 'iMessage'], whatsapp: ['texts', 'WhatsApp'], slack: ['texts', 'Slack'], 'iphone-backup': ['texts', 'iPhone backup'],
  zoom: ['calls', 'Zoom'], granola: ['calls', 'Granola'],
  custom_api: ['business', 'Business data'], quickbooks: ['business', 'QuickBooks'], hubspot: ['business', 'HubSpot'],
};
// Saved notes and the bank rows' searchable copy are not sources that load.
const NOT_LOADED = new Set(['bank_activity', 'plaid', 'owner-notes', 'owner_notes', 'curated', 'owner-confirmed', 'install-smoke']);
const LOADING = new Set(['GOOGLE_CONTENT_PENDING', 'DRIVE_CHECKPOINT_PENDING', 'DROPBOX_CHECKPOINT_PENDING', 'DRIVE_FOLDER_REVIEW_PENDING',
  'OUTLOOK_REFRESH_PENDING', 'OUTLOOK_CALENDAR_REFRESH_PENDING', 'GMAIL_REFRESH_PENDING', 'GMAIL_REFRESH_WRITE_PENDING']);
const SIGN_IN = new Set(['AUTH_EXPIRED', 'AUTH_REQUIRED', 'AUTH_DENIED', 'MICROSOFT_RECONNECT_REQUIRED']);
// Trying again does not repair these. A person has to look.
const NEEDS_HELP = new Set(['REMOTE_PERMISSION_DENIED', 'SAFETY_REVIEW_REQUIRED', 'CONFIG_INVALID', 'SOURCE_PROGRESS_STALLED',
  'GMAIL_HISTORY_RECONCILIATION_REQUIRED', 'MICROSOFT_ACCOUNT_NOT_SUPPORTED', 'MICROSOFT_DRIVE_UNAVAILABLE', 'REMOTE_NOT_FOUND', 'VECTOR_DRAIN_FAILED']);
const OPEN_TEXTS = 'IMESSAGE_OPEN_CONVERSATIONS';

export const isLoadedSource = source => !NOT_LOADED.has(source.name) && !NOT_LOADED.has(source.kind);

function placeOf(source, siblings) {
  if (source.kind === 'microsoft') {
    if (source.name === 'outlook') return { areas: ['mail'], label: 'Outlook' };
    if (source.name === 'outlook-calendar') return { areas: ['calendar'], label: 'Outlook calendar' };
    return { areas: ['mail', 'calendar', 'files'], label: 'Microsoft 365' };
  }
  const [area, label] = KINDS[source.kind] ?? ['other', 'Other records'];
  const name = String(source.name ?? '').replace(/[-_]+/g, ' ').trim();
  const named = !source.setup_issue && (!KINDS[source.kind] || ['custom_api', 'upload'].includes(source.kind) ||
    siblings.some(other => other !== source && other.kind === source.kind));
  return { areas: [area], label: named && /^(?!.*(?:\d *){4})\p{L}[\p{L}\p{N} .]{0,59}$/u.test(name) && name !== source.kind ? `${label} (${name})` : label };
}

/** source name => its last good load, its age, and the last count of what it could not read. */
export async function savedSources(env) {
  const { results } = await env.DB.prepare(`SELECT s.name,s.created_at,s.last_ingest_at,
    (SELECT r.refusal_reason FROM sync_runs r WHERE r.source=s.name AND r.finished_at IS NOT NULL
      AND (r.error IS NULL OR substr(r.refusal_reason,1,17)='unread_inputs_v1:') ORDER BY r.started_at DESC LIMIT 1) AS last_reason
    FROM sources s ORDER BY s.name LIMIT 500`).all();
  const saved = new Map(results.map(row => [row.name, row]));
  try {
    const cloud = await env.DB.prepare("SELECT source,kind,last_attempt_at FROM refresh_sources WHERE mode='cloud'").all();
    for (const row of cloud.results) if (saved.has(row.source)) saved.get(row.source).cloud = row;
  } catch { /* A Brain without cloud loading has no such table. */ }
  return saved;
}

/**
 * { label, areas, line, needs?, gap?, stopped?, emailsOnly?, loading, cloud, good, files, reasons, attachments, held }
 * `needs` is set only when a person has to act. `gap` is what is not in yet.
 */
export function readSource(source, saved, siblings, { now, clock, origin, distinct = label => label }) {
  const { areas, label: base } = placeOf(source, siblings), unit = UNITS[areas[0]];
  const label = distinct(base);
  const at = value => { const ms = Date.parse(value ?? ''); return Number.isFinite(ms) && ms <= now ? ms : null; };
  const code = source.issue_code || source.reason_code;
  // The Brain loads these itself, so no computer has to be on. Cloud Outlook keeps its own times.
  const cloud = saved?.cloud ?? null, tried = at(source.last_attempt_at) ?? at(cloud?.last_attempt_at ? new Date(cloud.last_attempt_at).toISOString() : null);
  // A source can be checked to the end and still hold back single files.
  const checked = at(source.feed_checked_at), kept = at(source.feed_saved_at);
  const accepted = at(saved?.last_ingest_at);
  const good = Math.max(accepted ?? 0, at(source.last_good_run_at) ?? 0, checked ?? 0, kept ?? 0, at(source.last_check_at) ?? 0) || null;
  const every = source.expected_every_days > 0 ? source.expected_every_days : cloud?.kind === 'microsoft' ? 1 : null, daily = every === 1 ? 'every day' : `every ${every} days`;
  const loading = driveOnlyWaits(source, now) || source.state === 'indexing' || LOADING.has(code) || source.content_pending_count > 0 ||
    ['catching_up', 'checking_saved_mail'].includes(source.continuation);
  const newer = tried !== null && tried > (good ?? 0);
  const failed = newer && Boolean(source.last_attempt_code) && !LOADING.has(source.last_attempt_code);
  const late = every !== null && good !== null && now - good > every * 1.5 * DAY;
  // A long first load is moving while its parts keep coming in.
  const moving = loading && !failed && tried !== null && now - tried <= Math.max(2, (every ?? 1) * 1.5) * DAY;
  const since = good ?? at(saved?.created_at);
  const stopped = every !== null && !moving && since !== null && now - since > Math.max(3, every * 3) * DAY;
  const say = [], entry = { source, areas, label, loading, cloud: Boolean(cloud), good, files: 0, reasons: {}, attachments: 0, held: 0 };

  if (source.state === 'manual' && String(source.reason).startsWith('historical')) {
    entry.line = `${label}: kept as it was and still searchable, but no longer updated${good === null ? '' : ` (last load ${clock.when(good)})`}.`;
    return entry;
  }
  const once = source.kind === 'upload' && every === null;
  if (once && good !== null) say.push(`last added ${clock.when(good)}. New files come in when you add them.`);
  else if (checked !== null && good === checked) say.push(`last checked for new ${unit} ${clock.when(checked)}.`);
  else if (kept !== null && good === kept) say.push(`last accepted records ${clock.when(kept)}.`);
  else if (accepted && good > accepted) say.push(`last accepted records ${clock.when(accepted)}.`);
  else say.push(good === null ? (loading ? 'still loading for the first time.' : 'nothing has loaded yet.') : `last good load ${clock.when(good)}.`);

  const provider = signInProvider(source.kind);
  if (source.state === 'needs_you' || source.repair_action === 'reconnect_google' || SIGN_IN.has(code) && source.state !== 'ok') {
    say.push('It needs you to sign in again.');
    entry.needs = { rank: 2, text: provider ? `sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again. Open Access${origin ? ` (${origin}${reconnectUrl(provider)})` : ' in your Brain'}`
      : `${label} needs a new sign-in; ${HELP}` };
  } else if (source.setup_issue || NEEDS_HELP.has(code) && !driveTryUnfinished(source) || source.kind === 'custom_api' && source.issue_code ||
      source.kind === 'drive' && source.last_failure?.error_class === 'auth') {
    say.push('It cannot load until it is repaired.');
    entry.needs = { rank: 3, text: `${label} needs a repair; ${HELP}` };
  } else if (stopped) {
    say.push(good === null ? `It was connected ${clock.when(since)}.` : `That is too long ago: it should load ${daily}.`);
    entry.stopped = true;
  } else if (source.continuation === 'rate_limited' || code === 'RATE_LIMITED') {
    say.push('The service asked the Brain to wait. It goes on by itself.');
    entry.gap = `${label} is waiting for its turn`;
  } else if (failed) {
    say.push(`${late ? 'It is behind: the' : 'The'} last try, ${clock.when(tried)}, did not finish, so newer ${unit} may be missing.${every ? ' It tries again by itself.' : ''}`);
    entry.gap = late ? `${label} is behind` : `the newest ${label} load did not finish`;
  } else if (loading) {
    say.push(`${good === null ? 'The' : 'It is still loading; the'} rest comes in by itself${newer ? ` (it last worked on it ${clock.when(tried)})` : ''}.`);
    entry.gap = `${label} is still loading`;
  } else if (late) {
    say.push(`It is behind: it should load ${daily}. Newer ${unit} may be missing.`);
    entry.gap = `${label} is behind`;
  } else if (['review', 'broken'].includes(source.state) && (checked === null || newer || areas[0] === 'mail')) {
    say.push(`The last check could not confirm that everything came in.${every ? ' It checks again by itself.' : ''}`);
    entry.gap = `${label} could not be fully checked`;
  } else if (every === null && source.kind !== 'upload' && source.state !== 'ok') { // Zoom sends its calls by itself.
    say.push('It does not load by itself.');
    if (good !== null && now - good > 7 * DAY && source.kind !== 'iphone-backup') entry.gap = `${label} does not load by itself`;
  } else if (code === OPEN_TEXTS) say.push('The newest conversations come in a few hours after they go quiet.');
  if (code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ') {
    entry.emailsOnly = true;
    say.push('It saves the emails. What is inside their attachments is not read yet.');
  }

  if (source.content_pending_count > 0) say.push(areas[0] === 'mail' ? `${count(source.content_pending_count, 'email is', 'emails are')} known but not read yet.`
    : `${count(source.content_pending_count, 'file is', 'files are')} known but not read yet.`);
  // While a new load runs, the last finished one still knows what was unread.
  const unread = normalizeUnreadSummary(source.unread_inputs) ?? parseUnreadInputs(saved?.last_reason);
  if (unread?.count) {
    const { attachment = 0, ...reasons } = unread.reasons;
    Object.assign(entry, { attachments: attachment, files: unread.count - attachment, reasons });
    if (entry.files) say.push(`${count(entry.files, 'file')} could not be fully read: ${reasonCounts(reasons)}.`);
  } else if (source.kind === 'drive' && source.failed_documents > 0 && ['review', 'broken'].includes(source.state)) {
    entry.files = source.failed_documents;
    say.push(`${count(entry.files, 'file')} could not be loaded in the last run.`);
  }
  const aside = source.gmail_set_aside_reasons ?? {};
  entry.held = ['malformed_mime', 'message_oversize', 'provider_4xx', 'provider_5xx'].reduce((sum, key) => sum + (aside[key] ?? 0), 0);
  if (entry.held) say.push(`${count(entry.held, 'email')} could not be loaded: ${list([aside.message_oversize ? 'too big' : '', aside.malformed_mime ? 'damaged' : '',
    aside.provider_4xx || aside.provider_5xx ? 'not handed over by the mail service' : ''].filter(Boolean))}.`);
  if (source.refused_rows > 0) say.push(`${count(source.refused_rows, 'record')} could not be read in the last load.`);
  if (source.cloud_waiting) say.push(source.cloud_waiting.files ? `${count(source.cloud_waiting.files, 'file is', 'files are')} only online and not on your computer yet.`
    : 'Some files are only online and not on your computer yet.');
  const removed = driveOnlyRemoved(source);
  if (removed) say.push(removedFilesMessage(removed));
  // The Brain's own judgement still counts when nothing above explains it.
  if (source.owner_status?.tier === 'needs_you' && !source.owner_status.delayed && !removed && code !== OPEN_TEXTS && !entry.needs && !entry.gap && !entry.stopped &&
      !unread?.count && !entry.files && !entry.held && !source.gmail_set_aside_count) {
    say.push('The last check found something that needs a look.');
    entry.needs = { rank: 4, text: `${label} needs a look; ${HELP}` };
  }
  if (code === OPEN_TEXTS && source.state === 'stale') {
    say.push('Some conversations are still on the capture Mac and have not been delivered yet.');
    entry.delay = `${label} has conversations that are not loaded yet`;
  }
  entry.line = `${label}: ${say.join(' ')}`;
  return entry;
}
