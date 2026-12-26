import { GMAIL_READ_REASONS } from "./source-receipt.js";
// One source in plain words for the status answer: its state, its own last good
// load, what it could not read, and whether a person has to act. It reads the
// source report the Brain already keeps. The state and its sentence come from
// source-state.js, as in every other place. Failure codes stay here; the owner
// sees a sentence.
import { normalizeUnreadSummary, parseUnreadInputs } from './unread-inputs.js';
import { reconnectUrl, signInProvider } from './provider-signin.js';
import { count, list } from './owner-status-words.js';
import { reasonCounts } from './unread-names.js';
import { removedFilesMessage, openConversationsWaiting, TEXTS_CATCHING_UP } from './owner-source-status.js';
import { driveOnlyRemoved, SOURCE_STATES, stateSentence } from './source-state.js';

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
  const code = source.issue_code || source.reason_code, state = source.load_state ??
    { id: openConversationsWaiting(source) ? 'texts_wait' : 'not_confirmed', at: null };
  // A source can be checked to the end and still hold back single files.
  const checked = at(source.feed_checked_at), kept = at(source.feed_saved_at);
  // Mail has one clock for its last good load, the same one as in the mail list, and never the mail of a load that broke off.
  const accepted = at(source.last_load_at ?? saved?.last_ingest_at);
  const good = Math.max(accepted ?? 0, checked ?? 0, ...(source.last_load_at ? [] : [kept ?? 0, at(source.last_good_run_at) ?? 0, at(source.last_check_at) ?? 0])) || null;
  const say = [stateSentence(state, label, source.kind, { when: clock.when })], loading = ['still_loading', 'loading_now', 'first_load'].includes(state.id);
  const entry = { source, areas, label, loading, cloud: Boolean(state.cloud), good, files: 0, reasons: {}, attachments: 0, held: 0, heldLines: [] };
  if (state.id === 'kept') { entry.line = say[0]; return entry; }

  // Its last check to the end, when that is not the date the sentence already gives.
  if (['up_to_date', 'not_confirmed', 'texts_wait'].includes(state.id)) {
    if (good) say.push(good === checked ? `Last checked for new ${unit} ${clock.when(checked)}.`
      : good === kept && good !== accepted ? `Last accepted records ${clock.when(kept)}.`
      : accepted && good > accepted ? `Last accepted records ${clock.when(accepted)}.` : `Last good load ${clock.when(good)}.`);
  } else if (['still_loading', 'loading_now', 'try_failed', 'waits', 'behind', 'stopped', 'sign_in', 'repair'].includes(state.id)) {
    // For mail the last good load can be one that did not go to the end. After a Drive read its list of changes to the
    // end, the old date of its last whole load would only frighten: single files can hold that one back for months.
    const named = Date.parse(state.id !== 'still_loading' ? state.at : state.coming ? state.saved_at : state.moved_at);
    if (accepted === null) say.push('The first full load is not finished.');
    else if (accepted !== named && !(checked > accepted)) say.push(`The last ${source.last_load_at ? 'good load' : 'full check, from beginning to end,'} was ${clock.when(accepted)}.`);
  } else if (state.id === 'nothing_yet' && state.overdue) say.push(`It was connected ${clock.when(Date.parse(state.connected_at))}.`);

  const provider = signInProvider(source.kind);
  const short = id => `${label} ${SOURCE_STATES[id].short[0]}`;
  if (['still_loading', 'loading_now', 'first_load', 'behind', 'waits', 'try_failed', 'not_confirmed'].includes(state.id) || state.id === 'nothing_yet' && !state.overdue ||
      state.id === 'unplanned' && now - Date.parse(state.at) > 7 * DAY && source.kind !== 'iphone-backup') entry.gap = short(state.id);
  else if (state.failed_at) entry.gap = short('try_failed');
  // Its next check comes by itself. Until then nothing here may be called complete.
  else if (['planned', 'texts_wait'].includes(state.id)) entry.delay = short(state.id);
  if (state.id === 'sign_in') entry.needs = { rank: 2, text: provider ? `sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again. Open Access${origin ? ` (${origin}${reconnectUrl(provider)})` : ' in your Brain'}`
    : `${label} needs a new sign-in; ${HELP}` };
  else if (state.id === 'repair' || state.repair) entry.needs = { rank: 3, text: `${label} needs a repair; ${HELP}` };
  else if (state.id === 'stopped' || state.overdue) entry.stopped = SOURCE_STATES[state.id].short;
  else if (state.id === 'texts_wait') say.push(TEXTS_CATCHING_UP);
  if (code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ') {
    entry.emailsOnly = true;
    say.push('It saves the emails. What is inside their attachments is not read yet.');
  }

  // The sentence of a source that still loads counts them already.
  if (source.content_pending_count > 0 && state.id !== 'still_loading') say.push(areas[0] === 'mail' ? `${count(source.content_pending_count, 'email is', 'emails are')} known but not read yet.`
    : `${count(source.content_pending_count, 'file is', 'files are')} known but not read yet.`);
  // While a new load runs, the last finished one still knows what was unread.
  const unread = normalizeUnreadSummary(source.unread_inputs) ?? parseUnreadInputs(saved?.last_reason);
  if (unread?.count) {
    const { attachment = 0, ...reasons } = unread.reasons;
    Object.assign(entry, { attachments: attachment, files: unread.count - attachment, reasons });
    if (entry.files) say.push(`${count(entry.files, 'file')} could not be fully read: ${reasonCounts(reasons)}.`);
  } else if (source.kind === 'drive' && source.failed_documents > 0 && ['review', 'broken'].includes(source.state)) {
    entry.files = source.failed_documents;
    if (state.id !== 'still_loading') say.push(`${count(entry.files, 'file')} could not be loaded in the last run.`);
  }
  const word = source.withheld_reasons?.drive_file_old_word;
  if (source.kind === 'drive' && Number.isSafeInteger(word) && word > 0) {
    say.push(count(word, 'old Word file') + ' (.doc) ' + (word === 1 ? 'was' : 'were') + ' not read.');
    entry.files = Math.max(entry.files || 0, word);
  }
  const aside = source.gmail_set_aside_reasons ?? {};
  entry.held = ['malformed_mime', 'message_oversize', 'provider_4xx', 'provider_5xx'].reduce((sum, key) => sum + (aside[key] ?? 0), 0);
  if (entry.held) entry.heldLines.push(`${count(entry.held, 'email')} could not be loaded: ${list([aside.message_oversize ? 'too big' : '', aside.malformed_mime ? 'damaged' : '',
    aside.provider_4xx || aside.provider_5xx ? 'not handed over by the mail service' : ''].filter(Boolean))}.`);
  // A failed message parse is different from an unsupported file on a saved email.
  for (const [code, reason] of Object.entries({ ...GMAIL_READ_REASONS, attachment_unreadable: 'an attachment could not be read' })) {
    if (!Number.isSafeInteger(aside[code]) || aside[code] < 1) continue;
    entry.held += aside[code];
    entry.heldLines.push(count(aside[code], 'email') + ' set aside (' + reason + ').');
  }
  // A bounded check can explain only some old flags. The two measurements
  // can include the same messages, so only the larger is a safe lower bound.
  const flagged = source.gmail_unreadable_count;
  if (source.kind === 'gmail' && Number.isSafeInteger(flagged) && flagged > 0 && flagged !== entry.held) {
    entry.heldOverlap = entry.held > 0;
    entry.heldLines.unshift(`The last check counted ${count(flagged, 'email')} it could not read. ` +
      (entry.heldOverlap ? 'The two counts may include the same emails.' : 'The reasons were not recorded.'));
    entry.held = Math.max(flagged, entry.held);
  }
  say.push(...entry.heldLines);
  if (source.refused_rows > 0) say.push(`${count(source.refused_rows, 'record')} could not be read in the last load.`);
  if (source.cloud_waiting) say.push(source.cloud_waiting.files ? `${count(source.cloud_waiting.files, 'file is', 'files are')} only online and not on your computer yet.`
    : 'Some files are only online and not on your computer yet.');
  const removed = driveOnlyRemoved(source);
  if (removed) say.push(removedFilesMessage(removed));
  // On an older capture, an unconfirmed check must not hide a reported failure.
  const olderCapture = !source.load_state && source.kind === 'imessage';
  // The Brain's own judgement still counts when nothing above explains it.
  if (source.owner_status?.tier === 'needs_you' && !source.owner_status.delayed && !removed && state.id !== 'texts_wait' && !entry.needs && (!entry.gap || olderCapture) && !entry.stopped &&
      !unread?.count && !entry.files && !entry.held && !source.gmail_set_aside_count) {
    say.push('The last check found something that needs a look.');
    entry.needs = { rank: 4, text: `${label} needs a look; ${HELP}` };
  }
  entry.line = say.join(' ');
  return entry;
}
