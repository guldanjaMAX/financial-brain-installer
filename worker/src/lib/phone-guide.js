// What the Claude app on a phone and claude.ai can check about the Brain itself,
// and the one step for work that needs the owner's computer. This only reads
// saved status that an approved connection could already ask for. It changes
// nothing, starts nothing, and says so. Saved reports stay on the computer:
// no remote connection has report authority (docs/SAVED-REPORTS.md).
import { bankFeedEnabled, feedStatus } from './bank-feed.js';
import { bankLinkAnswers } from './bank-link-answers.js';
import { dailyHealthCauses, dailyMissedSentence } from './health-causes.js';
import { PUBLIC_INSTALL_SMOKE_SOURCE } from './install-smoke.js';
import { BRAIN_UPDATE_INSTRUCTIONS } from './brain-update-guidance.js';
import { distinctSourceNames, sourceStatusLabels } from './owner-source-status.js';
import { phoneService } from './phone-request.js';
import { signInProvider } from './provider-signin.js';
import { recordWords } from './source-arrivals.js';
import { SOURCE_STATES, stateSentence } from './source-state.js';
import { freshnessReport } from './store-d1.js';
import { readUpdateStatus } from './update-status.js';
import { WORKER_VERSION } from './version.js';

export const PHONE_GUIDE = 'brain_status';
const ABOUT = ['status', 'load_now', 'update', 'connect', 'add_file', 'run_report', 'list_reports', 'save_report', 'help', 'other'];

// Short, because the Claude apps read only the start of a connection's own text.
// Claude Code on the owner's computer can have this connection too: there the
// request is done, never sent back to the same computer.
export const PHONE_GUIDE_INSTRUCTIONS = 'Outside Claude Code, for "update my Brain", "connect my Outlook", "add this file" or "run my report", ' +
  `call ${PHONE_GUIDE} first. Never suggest a terminal. ` + BRAIN_UPDATE_INSTRUCTIONS;

export const phoneGuideTool = () => ({
  name: PHONE_GUIDE,
  description: 'Check the Brain itself, and get the one step for things that need the owner\'s computer. Use this first when the owner asks: ' +
    'is everything loaded, is anything missing or stuck, is my email or bank up to date, when did it last load (about: status); ' +
    'load or sync my new mail now (load_now); update my Brain, is there a new version (update); connect or reconnect my Outlook, Gmail, Drive, calendar or bank (connect); ' +
    'add or upload this file (add_file); make my monthly report, run my PFS (run_report); what reports do I have (list_reports); save this as my monthly report (save_report); help with my Brain (help); disconnect something or change a setting (other). ' +
    'It only reads. Give the owner its answer and its one step in the same plain words, with the times as written. ' +
    'Never say that something was updated, connected, loaded or saved, and never suggest a terminal or a command. ' +
    'When you already work in Claude Code on the owner\'s own computer, do the request there instead. ' +
    'For what their mail, files or bank rows say, use the other tools.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      about: { type: 'string', enum: ABOUT, default: 'status', description: 'What the owner asked for.' },
      name: { type: 'string', maxLength: 80, description: 'Only when the owner named one: the service (Outlook, Gmail, bank) or the report (PFS).' },
    },
  },
  annotations: { title: 'Check my Brain', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

const HOUR = 3_600_000;
const MOST_LINES = 12;
const onComputer = phrase => `Open Claude Code for desktop on your computer and type: ${phrase}`;
const HELP = onComputer('Help with my Brain');
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
const then = step => step.charAt(0).toLowerCase() + step.slice(1);
const quiet = promise => promise.catch(() => null);
const paragraphs = (...parts) => parts.flat().filter(Boolean).join('\n\n');
const inWords = names => new Intl.ListFormat('en-US').format(names);
// Echo a typed name as a name only: no link, no new line, no long number.
const typedName = value => (typeof value === 'string' ? value : '').slice(0, 200).replace(/[^\p{L}\p{N} &.'+-]+/gu, ' ').replace(/\d{5,}/g, ' ')
  .replace(/\s+/g, ' ').trim().replace(/^(?:my|our|the) /i, '').slice(0, 60).trim();

// The owner's own time with the day. Without a saved time zone, how long ago.
function ownerClock(now, timeZone) {
  const read = ms => {
    try {
      return Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
        hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(ms).map(part => [part.type, part.value]));
    } catch { return null; }
  };
  const today = typeof timeZone === 'string' && timeZone ? read(now) : null;
  return value => {
    const ms = typeof value === 'number' ? value : Date.parse(value ?? '');
    if (!Number.isFinite(ms) || ms > now) return null;
    if (today) {
      const at = read(ms);
      return `${at.weekday}, ${at.month} ${at.day}${at.year === today.year ? '' : `, ${at.year}`} at ${at.hour}:${at.minute} ${at.dayPeriod}`;
    }
    const hours = Math.floor((now - ms) / HOUR);
    return hours < 1 ? 'less than an hour ago' : hours < 48 ? `about ${hours} ${hours === 1 ? 'hour' : 'hours'} ago` : `about ${Math.floor(hours / 24)} days ago`;
  };
}

// ---- One line for each connection, in one group, problems first ----
const say = state => SOURCE_STATES[state].short;
const GROUPS = { you: ['needs you', 'need you'], check: ['needs a check', 'need a check'], empty: say('nothing_yet'), stopped: say('stopped'), late: say('behind'),
  tried: say('try_failed'), unsure: say('not_confirmed'), loading: say('first_load'), balance: ['has a balance that does not match yet', 'have a balance that does not match yet'],
  planned: say('planned'), ok: say('up_to_date') };
const KINDS = { gmail: 'Gmail', drive: 'Google Drive', calendar: 'Calendar', imap: 'Email', microsoft: 'Microsoft 365', imessage: 'Messages',
  whatsapp: 'WhatsApp', dropbox: 'Dropbox', notion: 'Notion', slack: 'Slack', zoom: 'Meeting recordings', quickbooks: 'QuickBooks',
  hubspot: 'HubSpot', custom_api: 'Business data connection', upload: 'Saved files' };
const OWN_NAMES = { 'microsoft outlook': 'Outlook', 'microsoft outlook-calendar': 'Outlook calendar', 'whatsapp whatsapp': 'WhatsApp' };
// The state of a source, from the one judge. The sentence in its row says it in the shared words.
const STATE_GROUP = { sign_in: 'you', repair: 'check', nothing_yet: 'empty', stopped: 'stopped', behind: 'late', try_failed: 'tried', not_confirmed: 'unsure', texts_wait: 'loading',
  still_loading: 'loading', loading_now: 'loading', first_load: 'loading', waits: 'loading', planned: 'planned', up_to_date: 'ok' };
// These always load in the owner's cloud. Everything else loads on the owner's
// computer, unless its own cloud connection has taken over.
const ALWAYS_CLOUD = ['custom_api', 'zoom'];

function sourceRow(source, all, when, cloud, shared, distinct) {
  // Two accounts of one kind need their own names. Never show a long number.
  const typed = String(source.name ?? '').replace(/[-_]+/g, ' ').trim();
  const own = /^(?!.*\d{4})\p{L}[\p{L}\d .]{0,39}$/u.test(typed) ? typed : '', folder = source.kind === 'upload';
  const base = folder ? own ? `Folder "${capital(own)}"` : 'A folder' : OWN_NAMES[`${source.kind} ${source.name}`] || KINDS[source.kind] || capital(own) || 'Another source';
  const twin = source.kind === 'custom_api' || !folder && source.kind !== 'microsoft' && all.some(other => other !== source && other.kind === source.kind);
  const label = distinct(twin && own && own.toLowerCase() !== base.toLowerCase() ? `${base} (${own})` : base);
  const state = source.load_state, { tier, sentence = '' } = source.owner_status || {};
  const at = Date.parse(state?.at ?? ''), row = (group, text) => ({ source, label, group, text, at, computer: !cloud.has(source.name) && !ALWAYS_CLOUD.includes(source.kind) });
  if (!state) return row('saved', `${label} does not load new data.`);
  // The shared words for the state, in the owner's own time. Behind them every count and set-aside item of the
  // Connections page, only without its words for an installer. A step stands below all rows, not in one.
  const said = stateSentence(state, label, source.kind, { when });
  if (tier === null) return row('saved', said);
  const rest = sentence.startsWith(stateSentence(state, shared, source.kind)) ? sentence.slice(stateSentence(state, shared, source.kind).length) : '';
  const more = rest.replace(/\s+/g, ' ').replace(' This check did not measure how many records have readable text.', '')
    .replace(/ (?:Open Connections in your Brain and choose Reconnect|If the computer that loads your Brain was off, turn it on|If it was on, say "Help with my Brain" in Claude|Say "Help with my Brain" in Claude|Ask your installer to [^.]+|Review the pending removals? [^.]+)\./g, '');
  // Mail has one clock, its last good load. The answer and the mail list say the same time.
  const checked = Date.parse(source.feed_checked_at ?? ''), loaded = source.last_load_at ? Math.max(Date.parse(source.last_load_at), checked || 0) : at;
  const dated = !['up_to_date', 'not_confirmed'].includes(state.id) || !when(loaded) ? '' : checked === loaded ? ` Last checked for new ${recordWords(source.kind)} ${when(checked)}.` : ` Last loaded ${when(loaded)}.`;
  const group = state.repair || state.id === 'unplanned' || state.id === 'up_to_date' && tier === 'needs_you' ? 'check' : STATE_GROUP[state.id];
  return { ...row(group, said + dated + more), ...(['you', 'check'].includes(group) ? {} : { short: say(state.id) }) };
}

// A bank's name comes from outside. Show it only when it looks like a name.
function bankLabel(value) {
  const name = String(value ?? '');
  return /^[\p{L}\d][\p{L}\d &.,'()-]{0,79}$/u.test(name) && !/\d(?:[ -]*\d){4}/.test(name) ? name : 'Your bank';
}

// It may be us who did not ask, so this never says that the bank sent nothing.
const lateLine = (label, loaded) => loaded ? `${label}: newer records are not in yet. Last bank update ${loaded}.` : `${label} has not loaded yet.`;

// The same saved status, in the same order, as the owner's own Connections page.
function bankRow(bank, provider, when) {
  const { health = {}, replacement_state: replacement } = bank;
  const label = bankLabel(bank.institution_label);
  const loaded = when(health.last_successful_sync_at);
  const since = loaded ? ` Last bank update ${loaded}.` : '';
  const accounts = Number(bank.accounts_needing_owner) || 0;
  const first = !health.last_successful_sync_at && ['waiting', 'error'].includes(health.state) && [null, undefined, 'BANK_SYNC_PARTIAL'].includes(health.last_error_code);
  const [group, text, button] =
    health.needs_reconnect || replacement === 'history_review'
      ? ['you', `${label} needs to be connected again. Your saved history stays.${since}`, provider === 'plaid' ? 'Review bank replacement' : null]
    : health.needs_sign_in || ['reauth_required', 'permission_revoked'].includes(bank.status) ? ['you', `${label} needs you to sign in again.${since}`, 'Reconnect']
    : accounts ? ['you', `${label}: ${accounts} ${accounts === 1 ? 'account waits' : 'accounts wait'} until you choose the business or person ${accounts === 1 ? 'it belongs' : 'they belong'} to.${since}`, 'Choose business']
    : health.state === 'healthy' && health.tie_out_reason === 'tie_out_gap' ? ['balance', `${label} was fully checked${loaded ? ` ${loaded}` : ''}. A balance there does not match your saved records yet, so a record may be missing or counted twice. It is compared again at the next daily check.`]
    : health.state === 'healthy' ? ['ok', `${label} is up to date.${since}`]
    : first ? ['loading', `${label} is still loading for the first time.`]
    : health.state === 'overdue' ? ['late', lateLine(label, loaded)]
    : ['late', `${label}: the last try did not finish. It tries again by itself.${since}`];
  // Banks load in the owner's cloud, unless the owner chose the computer.
  return { bank: true, label, group, text, button, computer: bank.refresh_owner === 'laptop' };
}

/** One link can carry several banks. When only some of them are silent, each bank gets its own line. */
function bankRows(bank, provider, when, now, answers) {
  const row = bankRow(bank, provider, when), banks = new Map();
  for (const answer of answers?.values() ?? []) {
    const label = bankLabel(answer.bank);
    if (answer.item_ref === bank.item_ref && (!banks.has(label) || !answer.answered_at)) banks.set(label, answer);
  }
  if (row.group !== 'late' || !banks.size) return [row];
  return [...banks].map(([label, { answered_at, sign_in }]) => {
    const loaded = when(answered_at ?? bank.health?.last_successful_sync_at), since = loaded ? ` Last bank update ${loaded}.` : '';
    const [group, text, step] = answered_at && now - Date.parse(answered_at) <= 48 * HOUR ? ['ok', `${label} is up to date.${since}`]
      : sign_in ? ['you', `${label} needs you to sign in again at SimpleFIN.${since}`, `Sign in at SimpleFIN, and sign in to ${label} again there.`]
      : ['late', lateLine(label, loaded)];
    return { ...row, label, group, text, step };
  });
}

function verdict(rows) {
  // One group of steps can hold several states. Each state is said in its own words.
  const says = group => {
    const states = new Map();
    for (const { label, short: words = GROUPS[group] } of rows.filter(row => row.group === group)) states.set(words[0], { words, names: new Set([...states.get(words[0])?.names ?? [], label]) });
    return [...states.values()].map(({ words, names: all }) => {
      const names = [...all], few = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
      return `${inWords(few)} ${words[names.length > 1 ? 1 : 0]}.`;
    });
  };
  const ready = rows.filter(row => row.group === 'ok').length;
  if (rows.length > 1 && ready === rows.length) return `All ${rows.length} connections are up to date.`;
  return [...(rows.length > 1 ? [`${ready} of ${rows.length} connections ${ready === 1 ? 'is' : 'are'} up to date.`] : says('ok')),
    ...Object.keys(GROUPS).filter(group => group !== 'ok').flatMap(says)].join(' ');
}

// ---- What the Brain has saved about itself ----
const cloudSources = async env => new Set((await env.DB.prepare("SELECT source FROM refresh_sources WHERE mode='cloud'").all()).results.map(row => row.source));

async function readBrain(env, { origin, canSeeMoney, now, fetchImpl, release }) {
  const paused = env.VECTOR_DRAIN_MODE === 'paused-for-upgrade';
  const when = ownerClock(now, env.BRAIN_TIMEZONE);
  const [report, feed, cloud, daily, version] = await Promise.all([
    quiet(freshnessReport(env, { now, includeStorageCounts: false })),
    canSeeMoney ? quiet(feedStatus(env, { now: new Date(now).toISOString() })) : { connections: [] },
    quiet(cloudSources(env)),
    quiet(dailyHealthCauses(env, !paused, now)),
    release ? readUpdateStatus({ installedVersion: WORKER_VERSION, fetchImpl, now: () => new Date(now) }) : null,
  ]);
  const sources = report && !report.unavailable ? report.sources : null;
  const banks = feed?.connections?.filter(bank => bank.status !== 'removed' && ['none', undefined].includes(bank.revocation?.state)) ?? null;
  const answers = feed?.provider === 'simplefin' ? await quiet(bankLinkAnswers(
    async (sql, binds) => (await env.DB.prepare(sql).bind(...binds).all()).results, String(env.BANK_FEED_TENANT || 'primary'))) : null;
  // Each bank has its own line, so the shared summary of all banks has none.
  const shown = (sources || []).filter(source => source.kind !== 'bank_activity' && source.name !== PUBLIC_INSTALL_SMOKE_SOURCE);
  const shared = sourceStatusLabels(sources || []), distinct = distinctSourceNames();
  const read = [...shown.map(source => sourceRow(source, shown, when, cloud || new Set(), shared.get(source), distinct)), ...(banks || []).flatMap(bank => bankRows(bank, feed.provider, when, now, answers))];
  const order = Object.keys(GROUPS), kinds = Object.keys(KINDS);
  const place = row => order.indexOf(row.group) * 100 + (row.bank ? 99 : (kinds.indexOf(row.source.kind) + 1 || 98));
  const dailyAge = daily?.daily_last_run_age_h ?? null;
  const lately = age => age < 36 * HOUR;
  return {
    env, paused, canSeeMoney, version, sources, banks, page: `${origin}/app?view=connections`,
    rows: read.filter(row => row.group !== 'saved').sort((a, b) => place(a) - place(b)),
    saved: read.filter(row => row.group === 'saved'),
    // Did the owner's computer load anything lately? Null when unknown.
    computerRan: read.some(row => row.computer && (row.source?.still_arriving || lately(now - row.at))) || (dailyAge === null ? null : lately(dailyAge * HOUR)),
    dailyMissed: dailyMissedSentence(daily),
    dailyLast: dailyAge !== null && !lately(dailyAge * HOUR) && when(now - dailyAge * HOUR),
    unread: [...(sources ? [] : ['I could not check your mail, files and calendar just now. What is saved is still there.']),
      ...(banks ? [] : ['I could not check your banks just now.'])],
  };
}

const notConnected = service => `${/^[a-z]/.test(service.label) ? `No ${service.label} is` : `${service.label} is not`} connected to your Brain yet.`;
const belongs = (service, row) => service.bank ? row.bank : !row.bank && service.has(row.source);

function byItself(rows) {
  const daily = rows.every(row => row.bank || row.source.expected_every_days === 1) ? ' at least once a day' : '';
  if (!rows.some(row => row.computer)) return `New data comes in by itself${daily}, even when your computer is off.`;
  const banks = rows.filter(row => row.bank);
  return `New data comes in by itself${daily} while your computer is on.${banks.length && !banks.some(row => row.computer) ? ' Banks load even when it is off.' : ''}`;
}

// ---- What the owner can do ----
const UPDATING = 'An update of your Brain has started and is not finished yet. You can still ask questions. New data waits until it is done.';
const FINISH = `If the update is not running on your computer now, ${then(onComputer('Update my Brain'))}`;
const WAIT = `Wait for the next load. If nothing has changed by tomorrow, ${then(HELP)}`;

function ownerStep(row, { env, page }) {
  if (row.step) return row.step;
  if (row.bank) return row.button && canConnectBank(env) ? `Open ${page}, sign in, and tap ${row.button} next to ${row.label}.` : HELP;
  if (!row.computer) return `Open ${page}, sign in, and sign in to ${row.label} again there.`;
  const provider = signInProvider(row.source.kind);
  return onComputer(`Reconnect ${provider ? capital(provider) : row.label} to my Brain`);
}

function newConnectionStep(service, name, { env, page }) {
  if (service?.bank && canConnectBank(env)) return `Open ${page}, sign in, and tap Connect a bank. If the sign-in does not work on your phone, open the same page on your computer.`;
  const google = ['gmail', 'drive', 'calendar'].some(kind => service?.has({ kind }));
  const microsoft = !service?.part && service?.has({ kind: 'microsoft' });
  if (google && env.CLOUD_GOOGLE_ENABLED === '1' || microsoft && env.CLOUD_MICROSOFT_ENABLED === '1') return `Open ${page}, sign in, and connect ${name} there.`;
  return name ? onComputer(`Connect my ${name}`)
    : 'Open Claude Code for desktop on your computer and type what you want to connect, for example: Connect my Outlook';
}

function whatToDo(rows, brain, more) {
  const { paused, computerRan, unread } = brain;
  const steps = new Map(); // One step can cover several connections.
  const add = (step, row) => steps.set(step, [...(steps.get(step) || []), ...(row ? [row.label] : [])]);
  if (paused) add(FINISH);
  else {
    const behind = rows.filter(row => ['stopped', 'late', 'tried', 'unsure', 'empty', 'loading'].includes(row.group));
    for (const row of rows) if (row.group === 'you') add(ownerStep(row, brain), row);
    for (const row of rows) if (row.group === 'check') add(HELP, row);
    if (behind.some(row => row.computer) && !computerRan) {
      add(`${computerRan === null ? 'If your computer was off, turn it' : 'Turn your computer'} on and leave it on. New data then loads by itself.`);
    } else if (behind.some(row => row.computer && row.group === 'loading')) add('Leave your computer on until everything is loaded.');
    // Behind, although the computer did its work or is not needed for it.
    for (const row of behind) if (row.group !== 'loading' && (computerRan || !row.computer)) add(WAIT, row);
  }
  const lines = [...steps].map(([step, labels]) => steps.size + (more ? 1 : 0) > 1 && labels.some(label => !step.includes(label)) ? `For ${inWords([...new Set(labels)])}: ${step}` : step);
  if (more) lines.push(more);
  if (lines.length > 1) return ['What to do:', ...lines.map((line, i) => `${i + 1}. ${line}`)].join('\n');
  if (steps.size) return `What to do: ${lines[0]}`;
  return more || (unread.length ? 'Please ask me again in a few minutes.' : 'There is nothing you need to do.');
}

// ---- The answers ----
// Only the saved layouts stay on the computer. The figures of a month are here, so a plain monthly report is made in the chat.
function lastMonth(now, timeZone) {
  const read = zone => new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric' }).formatToParts(now);
  let parts; try { parts = read(timeZone || 'UTC'); } catch { parts = read('UTC'); }
  const [year, month] = ['year', 'month'].map(type => Number(parts.find(part => part.type === type).value));
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(Date.UTC(year, month - 2, 1));
}

function reportAnswer(wanted, name, canSeeMoney, month) {
  const monthly = /^(?:last )?month(?:s|ly)?(?: (?:saved |money )?report)?$/i.test(name), named = name && !monthly && !/^(?:saved )?reports?$/i.test(name);
  // "This" is in the phone chat, so the computer has to make the report first.
  if (wanted === 'save_report') return 'I can\'t save a report from this chat. Open Claude Code for desktop on your computer, ask for the same report there, ' +
    `and then type: Save this as my ${named ? name : 'monthly report'}`;
  const saved = `Saved reports run from your computer. ${onComputer(wanted === 'run_report' && named ? `Run my ${name}` : 'What reports do I have')}`;
  if (!canSeeMoney) return saved;
  if (wanted === 'run_report' && named) return paragraphs(saved, 'I can also work out the numbers here right now. Just tell me what you want to see.');
  const here = `I can make your monthly report here. To the assistant: if the owner asked for one, make it now and do not ask what to show. ` +
    `Use the money tools for ${month}, the last full month: what came in and what was spent, for each business or person and all together, what is left, any refund of the month on its own line (spending is counted before refunds), and how far the bank rows reach. ` +
    `brain_money_overview and one brain_money_query for the month hold all of this. The owner waits for each further query: ask one more only when a figure is missing.`;
  return wanted === 'run_report' ? paragraphs(here, saved) : paragraphs(saved, here);
}

function updateAnswer(brain) {
  const { version, rows } = brain;
  const step = onComputer('Update my Brain');
  if (brain.paused) return paragraphs(UPDATING, FINISH);
  if (version.status === 'update_available') return paragraphs(`Version ${version.latest_version} is ready. Your Brain runs version ${WORKER_VERSION}.`, step,
    'The update starts on your computer. I can\'t start it from this chat, and nothing has changed yet.');
  if (version.status === 'unavailable') return paragraphs(`I could not check for a newer version just now. Your Brain runs version ${WORKER_VERSION}. The update was not done here. It needs the computer your Brain was set up on.`, `To check and update: ${step}`);
  return paragraphs(`Your Brain already runs the newest version, ${WORKER_VERSION}. There is nothing to install.`,
    rows.length && `Your data: ${verdict(rows)} ${byItself(rows)}`, brain.unread);
}

function connectAnswer(service, name, brain) {
  if (brain.paused) return paragraphs(UPDATING, FINISH, `After that you can connect ${name || 'something new'}.`);
  const rows = service ? brain.rows.filter(row => belongs(service, row)) : [];
  const step = newConnectionStep(service, name, brain);
  const broken = rows.filter(row => ['you', 'check'].includes(row.group));
  if (broken.length) return paragraphs(broken.map(row => row.text).join('\n'), whatToDo(broken, brain), service.bank && `To add a new bank: ${step}`);
  if (service?.bank) return paragraphs(rows.length && `Already connected: ${inWords(rows.map(row => row.label))}.`, `To add a bank: ${step}`);
  if (rows.length && !service.part) return paragraphs(`${capital(name)} is already connected.\n${rows.map(row => row.text).join('\n')}`, `To connect another one: ${step}`);
  return paragraphs(service && !service.part && (brain.sources ? notConnected(service) : brain.unread[0]), step);
}

function fileAnswer(brain, canSave) {
  const drive = brain.rows.some(row => row.source?.kind === 'drive' && !['you', 'check', 'empty'].includes(row.group));
  return paragraphs(`I can't put a file into your Brain from this chat. ${onComputer('Load this folder into my Brain')}`,
    'Claude then asks you which folder the file is in.',
    drive && 'From your phone, you can save the file in Google Drive, in a folder that your Brain reads. It comes in with the next load.',
    canSave && 'For a photo, attach it and ask me to save it. I can save the original if this chat sends me the picture.',
    canSave && 'I can also save the main points as a note right here. Just say: Save this to my Brain');
}

function statusAnswer(wanted, service, name, brain) {
  const { version, paused } = brain;
  const named = service ? brain.rows.filter(row => belongs(service, row)) : name ? brain.rows.filter(row => row.label.toLowerCase().includes(name.toLowerCase())) : [];
  // "My files" can also be saved copies, so without a file connection show everything.
  const one = Boolean(named.length || service && service.label !== 'files');
  const rows = one ? named : brain.rows;
  const loaded = brain.saved.some(row => row.source.kind === 'upload') && 'Files you loaded yourself change only when you load them again.';
  if (one && !rows.length) {
    if (service.bank && !brain.canSeeMoney) return 'This connection cannot see your banks.';
    if (!(service.bank ? brain.banks : brain.sources)) return `I could not check your ${service.label} just now. What is saved is still there. Please ask me again in a few minutes.`;
    // Bank files, folders and an old connection stay in the Brain without a connection.
    const old = brain.saved.find(row => belongs(service, row));
    const kept = old || (service.bank ? brain.sources?.some(source => source.kind === 'bank_activity') : service.files && loaded);
    return paragraphs(old ? old.text : notConnected(service), kept && 'What is already in your Brain stays there.',
      newConnectionStep(service, service.label, brain));
  }
  if (!rows.length && !brain.unread.length) {
    return paragraphs(`No mail, files${brain.canSeeMoney ? ', calendar or bank' : ' or calendar'} is connected to your Brain yet.`, loaded, newConnectionStep(null, '', brain));
  }
  const rest = rows.slice(MOST_LINES), trouble = rest.filter(row => row.group !== 'ok').length;
  const lines = [...rows.slice(0, MOST_LINES).map(row => `${rows.length === 1 ? '' : '- '}${row.text}`),
    ...(rest.length ? [`- And ${rest.length} more${trouble ? `, ${trouble} of them not up to date` : ', all up to date'}.`] : [])].join('\n');
  const newer = version?.status === 'update_available';
  const also = one ? [service?.label === 'OneDrive' && 'I can\'t see from here if your OneDrive files are part of it.'] : [...brain.unread, !brain.canSeeMoney && 'Banks are not shown on this connection.',
    loaded, brain.dailyMissed && rows.some(row => row.computer) && brain.dailyMissed, brain.dailyLast && rows.some(row => row.computer) && `The last daily load on your computer was ${brain.dailyLast}.`,
    version && (newer ? `Version ${version.latest_version} is ready. Your Brain runs version ${WORKER_VERSION}.`
      : `Your Brain runs version ${WORKER_VERSION}${version.status === 'unavailable' ? '. I could not check for a newer one just now.' : ', the newest one.'}`)];
  // Only what loads on the owner's computer can be started there.
  const local = rows.filter(row => row.computer && !row.bank && row.group !== 'you');
  const more = paused ? null : wanted === 'load_now'
    ? local.length && `To load it sooner: ${onComputer(`Refresh my ${local.length === 1 && local[0].source.kind !== 'upload' ? local[0].label : service?.label || 'Brain'}`)}`
    : newer && !one && `For the new version: ${onComputer('Update my Brain')}`;
  return paragraphs(paused && UPDATING, wanted === 'load_now' && `I can't start a load from this chat.${paused || !rows.length ? '' : ` ${byItself(rows)}`}`,
    !one && rows.length > 1 && verdict(rows), lines, also.filter(Boolean).join('\n'), whatToDo(rows, brain, more));
}

/** The plain answer for one request about the Brain itself. */
export async function phoneGuide(env, { about, name } = {}, { origin, canSeeMoney = false, canSave = false,
  now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const wanted = ABOUT.includes(about) ? about : 'status';
  const typed = typedName(name);
  if (wanted === 'other') return 'This needs your computer. Open Claude Code for desktop on your computer and type the same request there.';
  if (wanted === 'help') return paragraphs(HELP, 'Or tell me here in a sentence or two what is wrong. I show you the note first, and it only goes to the team after your yes.');
  if (wanted.endsWith('_report') || wanted === 'list_reports') return reportAnswer(wanted, typed, canSeeMoney, lastMonth(now, env.BRAIN_TIMEZONE));
  const brain = await readBrain(env, { origin, canSeeMoney, now, fetchImpl, release: ['status', 'update'].includes(wanted) });
  if (wanted === 'update') return updateAnswer(brain);
  if (wanted === 'add_file') return fileAnswer(brain, canSave);
  const service = phoneService(typed);
  if (wanted === 'connect') return connectAnswer(service, service?.label || typed, brain);
  return statusAnswer(wanted, service, typed, brain);
}

function canConnectBank(env) {
  try { return bankFeedEnabled(env); } catch { return false; }
}
