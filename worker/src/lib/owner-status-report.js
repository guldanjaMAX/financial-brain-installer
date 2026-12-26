import { readStoragePace, storagePaceLine } from './storage-pace.js';
// One plain answer to "is anything missing, stuck or behind?": every source
// with its own last good load in the owner's local time, what could not be
// read, and the one thing the owner has to do, if there is one.
//
// Only a question about the program checks its public release. Each source is read
// on its own. A part that cannot be read is named in the answer, so a failed
// check can never look like "everything is up to date".
import { freshnessReport, recentSourceItemDates } from './store-d1.js';
import { distinctSourceNames } from './owner-source-status.js';
import { readBankStatus } from './owner-status-banks.js';
import { AREAS, HELP, isLoadedSource, readSource, savedSources } from './owner-status-sources.js';
import { capital, count, list, monthName, number, ownerClock, ownerZone } from './owner-status-words.js';
import { readUpdateStatus } from './update-status.js';
import { storagePercent } from './storage.js';
import { plainName, readUnreadAttachments, readUnreadDropbox, readUnreadNames, reasonCounts, reasonOf } from './unread-names.js';
import { unreadAttachmentsCopy } from './owner-source-status.js';

const ALSO_CALLED = { amex: 'american express', bofa: 'bank of america', boa: 'bank of america', capone: 'capital one', wf: 'wells fargo' };
/** Every asked word is in the saved name. Called a bank or an account, the start of a word is enough. */
const isNamed = ({ name, isBank }) => (...names) => {
  const have = names.filter(Boolean).join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return (ALSO_CALLED[name] ?? name).split(' ').every(word => have.some(other => isBank ? other.startsWith(word) : other === word || other === word + 's'));
};
const attempt = async read => { try { return await read(); } catch { return null; } };
const are = n => n === 1 ? 'is' : 'are';
/** Areas inside a sentence: "your email, texts and calls". */
const areaList = areas => list(areas.map(area => area === 'calls' ? area : AREAS[area].toLowerCase()));
const NOTHING = 'Nothing needs you';

/** The number of one mailbox, as its line on the page has it. Other mail programs only count emails. */
const mailOf = entry => entry.source.unread_attachments ?? (entry.attachments ? { emails: entry.attachments } : {});
/** The same for all mailboxes together. */
function mailTotal(entries) {
  const boxes = entries.map(mailOf), sum = key => boxes.reduce((total, box) => total + (box[key] ?? 0), 0);
  return { known: sum('count'), emails: sum('emails'), more: boxes.some(box => box.more || box.some) };
}

/** What could not be read, with the newest names. */
async function readUnread(env, entries, wants, readAttachments) {
  const files = new Map(), unknown = [];
  for (const entry of wants.files ? entries.filter(row => row.areas.includes('files')) : []) {
    if (entry.source.kind === 'dropbox') {
      const found = await attempt(() => readUnreadDropbox(env, entry.source.name));
      if (!found) unknown.push('which Dropbox files could not be read');
      else if (found.total) {
        entry.files = found.total;
        entry.line += ` ${count(found.total, 'file')} could not be read.`;
        files.set(entry, found.names);
      }
    } else if (entry.files) files.set(entry, await attempt(() => readUnreadNames(env, entry.source.name)) ?? []);
  }
  const attachments = wants.mail && entries.some(entry => entry.areas.includes('mail')) ? await attempt(readAttachments) : undefined;
  if (attachments === null) unknown.push('which email attachments could not be read');
  // The names have a line of their own. A mailbox without them says its number itself.
  for (const entry of entries) {
    const mail = mailOf(entry), words = mail.emails ? `${count(mail.emails, 'email has an attachment', 'emails have an attachment')} that could not be read`
      : attachments?.of(entry.source.name).count ? '' : unreadAttachmentsCopy(mail);
    if (words) entry.line += ` ${capital(words)}.`;
  }
  return { files, attachments, unknown };
}

function unreadAnswer(entries, { files, attachments, unknown }, wants, clock) {
  const said = [], mail = entries.filter(entry => entry.areas.includes('mail')), { known, emails, more } = mailTotal(entries);
  const newest = (names, total) => names.length < total ? 'The newest ones:' : 'They are:';
  for (const [entry, names] of files) {
    const why = reasonCounts(entry.reasons);
    said.push(`${entry.label}: ${count(entry.files, 'file')} could not be fully read${why ? `: ${why}` : ''}.`);
    if (names.length) said.push(newest(names, entry.files), ...names.map(row => `- "${row.name}": ${reasonOf(row.reason)}`));
    else said.push('Their names are not in your Brain yet. They are on the computer that loads this source.');
  }
  if (wants.files && !files.size && !unknown.length) said.push(entries.some(entry => entry.areas.includes('files'))
    ? 'No file is marked as unread. Every file that was found could be read.' : 'No folder is connected to your Brain, so there are no files it could not read.');
  if (attachments?.total) {
    said.push(`${attachments.partial ? 'In your newest mail, ' : more ? 'At least ' : ''}${count(attachments.total, 'email attachment')} could not be read: ${reasonCounts(attachments.reasons)}. The emails themselves are saved.`);
    if (attachments.names.length) said.push(attachments.people_first ? 'The ones from people come first:' : newest(attachments.names, attachments.total),
      ...attachments.names.map(row => `- "${row.name}"${row.sender ? ` from ${row.sender}` : ''}, ${clock.dayOf(row.at)}: ${reasonOf(row.reason)}`));
    if (attachments.reasons.picture) said.push(`${attachments.signatures ? 'The other pictures' : 'Pictures'} count because they may show a bill.`);
  }
  if (wants.mail) {
    const emailsOnly = mail.filter(entry => entry.emailsOnly);
    for (const entry of emailsOnly) said.push(`${entry.label}: the emails are saved, but what is inside their attachments is not read yet.`);
    if (!mail.length) said.push('No mailbox is connected to your Brain, so there are no emails it could not read.');
    else if (attachments && emailsOnly.length < mail.length) {
      // What only the load has counted has no name here yet.
      const nameless = Math.max(0, known - attachments.total);
      if (nameless) said.push(`${count(nameless, attachments.total ? 'more email attachment' : 'email attachment')} could not be read. The names are not in your Brain yet.`);
      if (emails) said.push(`${count(emails, 'email has an attachment', 'emails have an attachment')} that could not be read. The names are not in your Brain yet.`,
        ...(mail.some(entry => entry.source.unread_attachments?.emails) ? ['This can include mail reports, calendar replies and signature pictures.'] : []));
      if (more && !nameless) said.push(attachments.total ? attachments.partial ? 'Older mail can have more.' : 'There can be more that have no name in your Brain yet.'
        : attachments.partial ? 'Some email attachments could not be read, but none in your newest mail.' : 'Some email attachments could not be read. Their names are not in your Brain yet.');
      // A held message can fail before an attachment record exists.
      if (!attachments.total && !known && !emails && !more &&
          !mail.some(entry => entry.source.gmail_set_aside_reasons?.attachment_unreadable)) said.push('No email attachment is marked as unread.');
    }
    // Use the same receipt as the status answer. A stopped check or an
    // unconfirmed copy says nothing about the size or format of the message.
    for (const entry of mail) if (entry.heldLines.length) {
      const reasons = entry.heldLines.join(' ');
      said.push(mail.length > 1 ? entry.label + ': ' + reasons : reasons);
    }
  }
  if (attachments?.reports) said.push(`${count(attachments.reports, 'mail report was', 'mail reports were')} skipped. A mail program wrote ${attachments.reports === 1 ? 'it' : 'them'}, not a person.`);
  if (attachments?.minor) said.push(`${count(attachments.minor, 'calendar invite, contact card or signature was', 'calendar invites, contact cards and signatures were')} skipped.`);
  if (attachments?.signatures) said.push(`${count(attachments.signatures, 'signature picture was', 'signature pictures were')} skipped. These small pictures recur in mail from the same sender.`);
  if (files.size || attachments?.total) said.push('To get one in, save a copy that opens normally (not locked, not too big) in a connected folder.');
  return said;
}

function monthsAnswer(bank, year, clock) {
  if (year > clock.year) return [`${year} has not started yet, so there are no bank rows for it.`];
  if (!bank.empty.length && !bank.whole.length) return ['No bank account is saved in your Brain yet, so there are no months to check.'];
  const said = [], running = year === clock.year;
  if (bank.empty.length) said.push(
    `Months with no bank rows in ${year}${running ? ` (${clock.month > 1 ? 'January to ' : ''}${monthName(clock.month)}, which is not over yet)` : ''}:`,
    ...bank.empty.slice(0, 60).map(row => `- ${row.title}: ${row.words}${row.why ? ` (${row.why})` : ''}.${row.fromFile ? ` ${row.fromFile}.` : ''}`),
    ...(bank.empty.length > 60 ? [`- and ${bank.empty.length - 60} more accounts. Ask about one bank by name to see them.`] : []));
  if (bank.whole.length) said.push(`${bank.empty.length ? 'Every month has rows' : `Every month of ${year}${running ? ' so far' : ''} has bank rows`}: ${
    list(bank.whole.map(row => row.title + (row.fromFile ? ` (${row.fromFile})` : '')), 40)}.`);
  if (bank.empty.length) said.push(`An empty month can be right for a new or quiet account. If one looks wrong, ${HELP}.`);
  if (bank.closed) said.push(`${count(bank.closed, 'closed account')} ${are(bank.closed)} left out.`);
  return said;
}

const COUNTED = { mail: ['email'], files: ['file'], calendar: ['calendar event'], texts: ['saved conversation'], calls: ['call or meeting', 'calls and meetings'] };
/** Whole files and emails of one source, never their parts. Only on request, because it walks an index. */
function countSaved(env, source) {
  const part = "source_id GLOB '*#part[0-9]*of[0-9]*' AND source_id NOT GLOB '*#part1of[0-9]*'";
  const rows = (attached, gone = '') => `(SELECT count(*) FROM documents WHERE source=?1 AND NOT (${part}) AND instr(source_id,'#mime')${attached ? '>' : '='}0${gone})`;
  const live = attached => `${rows(attached)}-${rows(attached, ' AND deleted_at IS NOT NULL')}`;
  return env.DB.prepare(`SELECT ${live(false)} AS items,${live(true)} AS attachments`).bind(source).first();
}

async function countAnswer(env, entries, areas, onlyAttachments) {
  const counted = [], said = [], sum = (rows, key) => rows.reduce((total, [, row]) => total + row[key], 0);
  for (const entry of entries) counted.push([entry, await countSaved(env, entry.source.name)]);
  for (const area of onlyAttachments ? [] : Object.keys(AREAS)) {
    const rows = counted.filter(([entry]) => (entry.areas.find(own => !areas || areas.includes(own))) === area), total = sum(rows, 'items');
    const filled = rows.filter(([, row]) => row.items).map(([entry, row]) => [entry.label.replace(/^Files from /, ''), row.items]);
    if (rows.length) said.push(`Your Brain has ${count(total, ...COUNTED[area] ?? ['record'])}${!total ? ' yet.' : filled.length === 1 ? `, from ${filled[0][0]}.`
      : `: ${list(filled.map(([label, items]) => `${number(items)} from ${label}`))}.`}${area === 'texts' && total ? ' That counts conversations, not single texts.' : ''}`);
  }
  const attached = sum(counted, 'attachments'), files = entries.reduce((total, entry) => total + entry.files, 0), growing = entries.filter(entry => entry.loading);
  if (attached || onlyAttachments) said.push(`${said.length ? 'It also has' : 'Your Brain has'} ${count(attached, 'email attachment')}.`);
  if (files && !onlyAttachments) said.push(`${count(files, 'file')} could not be fully read.`);
  said.push(growing.length ? `This still grows: ${list(growing.map(entry => entry.gap))}.`
    : 'This is what is saved in your Brain. The place it comes from can hold more.');
  return said;
}

/**
 * `asked` is what ownerStatusQuestion() understood, or nothing for the whole
 * report. The result is null only when the owner used a name that is no bank
 * and no saved source: then the question was about something else.
 */
export async function readOwnerStatusReport(env, options = {}) {
  const { now = Date.now(), timeZone = null, origin = null, money = true, report = null, asked = {} } = options;
  const clock = ownerClock(now, ownerZone(timeZone, env.BRAIN_TIMEZONE)), want = asked.want ?? 'status';
  const onlyAttachments = Boolean(asked.attachments && !asked.areas);
  const areas = want === 'months' ? ['bank'] : asked.areas ?? (onlyAttachments ? ['mail'] : null), wanted = area => !areas || areas.includes(area);
  const named = asked.name ? isNamed(asked) : null;
  // In January "this year" is empty for everybody. The whole status looks back instead.
  const year = asked.year > 0 ? asked.year : asked.year === -1 || want === 'status' && clock.month === 1 ? clock.year - 1 : clock.year;
  const banks = money && ['status', 'months'].includes(want) && (wanted('bank') || Boolean(named));
  const loads = want !== 'months' && (!areas || areas.some(area => area !== 'bank') || Boolean(named));
  // The number for the page's line and the names below come from the same read.
  let unreadMail = null;
  const readAttachments = () => unreadMail ??= readUnreadAttachments(env, now), mailAsked = ['status', 'unread'].includes(want) && (named || wanted('mail') || asked.attachments);
  const [fresh, saved, bank, percent, release, pace] = await Promise.all([
    loads ? report ?? attempt(() => freshnessReport(env, { now, includeStorageCounts: false, attachments: mailAsked ? readAttachments : null })) : null,
    loads ? attempt(() => savedSources(env)) : null,
    banks ? attempt(() => readBankStatus(env, { now, clock, origin, year, named, byAccount: asked.account, showFileDates: want === 'status' })) : null,
    attempt(async () => storagePercent((await env.DB.prepare('SELECT 1').all()).meta)),
    asked.program && env.BRAIN_VERSION ? attempt(() => readUpdateStatus({ installedVersion: env.BRAIN_VERSION, now: () => new Date(now) })) : null,
    money && want === 'status' && !areas && !named ? readStoragePace(env, now) : null,
  ]);
  const sources = saved && Array.isArray(fresh?.sources) && !fresh.unavailable ? fresh.sources.filter(isLoadedSource) : null;
  // Some installations only have the registry receipt. Never replace a
  // bank's own check with an aggregate or show bank data to a restricted caller.
  const citations = [], savedNotes = [];
  if (sources && want === 'status' && !areas && !named) {
    for (const source of fresh.sources) {
      if (source.kind === 'owner-notes' && source.state === 'manual') savedNotes.push(source.owner_status.sentence);
      if (bank && !bank.found && source.kind === 'bank_activity') {
        const at = Date.parse(saved.get(source.name)?.last_ingest_at);
        const ts = Number.isFinite(at) && at <= now ? new Date(at).toISOString() : null;
        citations.push({ n: 1, source: 'status', source_kind: 'status', ref: 'status:bank_activity',
          title: 'Bank activity', ts, date_reliable: Boolean(ts), text_source: 'native', text_reliable: true });
        bank.found = true;
        bank.lines.push(source.owner_status.sentence + ' Last successful update ' + (ts?.slice(0, 10) || 'unknown') + ' [1].');
        if (!ts || source.owner_status.tier !== 'ok') bank.gaps.push('bank activity needs a fresh check');
      }
    }
  }
  const unknown = [banks && !bank ? 'your bank accounts' : '', loads && !sources ? 'your email, calendar, files and other sources' : ''].filter(Boolean);
  const distinct = distinctSourceNames();
  let entries = (sources ?? []).filter(source => source.state !== 'unregistered').map(source => readSource(source, saved.get(source.name), sources, { now, clock, origin, distinct }));
  if (named) {
    entries = entries.filter(entry => named(entry.label, entry.source.name));
    // A bank the owner expects is not here: say so, and show the ones that are.
    if (!bank?.found && !entries.length && !unknown.length) return asked.isBank && banks
      ? readOwnerStatusReport(env, { ...options, asked: { want, year: asked.year, areas: ['bank'], absent: asked.name } }) : null;
  } else if (areas) entries = entries.filter(entry => entry.areas.some(wanted) || asked.attachments && entry.areas.includes('mail'));

  // Owner dates come from the bounded inventory, never from document ingest
  // order. Limit the annotation to the sources selected for this answer.
  if (entries.length && want === 'status') {
    const newest = await attempt(() => recentSourceItemDates(env));
    const zone = ownerZone(timeZone, env.BRAIN_TIMEZONE);
    for (const entry of entries) {
      const { source } = entry;
      // The last full check can be weeks old in a mailbox that catches up. A good load is a check too.
      const at = entry.good === null ? null : new Date(entry.good).toISOString();
      const item = newest?.get(source.name);
      const date = value => Date.parse(value) > now ? (zone ? clock.dayOf(Date.parse(value)) : value.slice(0, 10))
        : zone || areas || named ? clock.when(Date.parse(value)) : value.slice(0, 10);
      const checkLine = at ? 'Last checked ' + date(at) + '.' : 'Last check unknown.';
      const itemLine = item ? 'Newest dated item ' + date(item) + '.' : 'Newest item date unknown.';
      entry.line += '\n' + checkLine + ' ' + itemLine;
      const n = citations.length + 1;
      citations.push({ n, source: 'status', source_kind: 'status', ref: 'status:source:' + n, title: entry.label, ts: at,
        date_reliable: Boolean(at), text_source: 'native', text_reliable: true });
    }
  }
  const wants = { files: !named && wanted('files'), mail: !named && (wanted('mail') || Boolean(asked.attachments)) };
  const unread = sources && ['status', 'unread'].includes(want) ? await readUnread(env, entries, wants, readAttachments) : { files: new Map(), unknown: [] };
  unknown.push(...unread.unknown);

  // What needs a person, and what is simply not in yet.
  const needs = [...bank?.needs ?? [], ...entries.flatMap(entry => entry.needs ?? [])], gaps = [...entries.flatMap(entry => entry.gap ?? []), ...bank?.gaps ?? []];
  const stopped = entries.filter(entry => entry.stopped), total = key => entries.reduce((sum, entry) => sum + entry[key], 0);
  // A half-done update and a full storage hold back every load, so they come first.
  const paused = env.VECTOR_DRAIN_MODE === 'paused-for-upgrade', tight = percent >= 92;
  if (paused) needs.push({ rank: 0, text: 'an update of your Brain has started and is not finished, so new data waits. If it is not running on your computer now, say "Update my Brain" there' });
  if (tight) needs.push({ rank: percent === 100 ? 0 : 3, text: `the storage of your Brain is ${percent === 100 ? 'full, so new data cannot be saved. Nothing is lost'
    : `${percent}% full, so photos, older history and new sources wait`}. To make room, ${HELP}` });
  // Sources that stop together have one cause: the computer that loads them. One that never loaded did not stop.
  const halted = rows => [...new Set(rows.map(entry => entry.stopped))].map(words => {
    const labels = rows.filter(entry => entry.stopped === words).map(entry => entry.label);
    return `${list(labels)} ${words[labels.length > 1 ? 1 : 0]}`;
  }).join(', and ');
  if (stopped.length && paused) gaps.push(halted(stopped));
  else for (const cloud of [false, true]) {
    const own = stopped.filter(entry => entry.cloud === cloud);
    if (own.length) needs.push({ rank: 4, text: `${halted(own)}${cloud ? `; ${HELP}` : `. If the computer that loads your Brain was off, turn it on. If it was on, ${HELP}`}` });
  }
  // The first days of a month are empty for everybody too.
  const holes = (bank?.empty ?? []).filter(row => year !== clock.year || clock.date > 10 || row.empty.some(month => month !== clock.month));
  if (holes.length) gaps.push(`${count(holes.length, 'bank account has', 'bank accounts have')} months with no rows in ${year}`);
  const mail = mailTotal(entries);
  const held = total('held');
  const unreadable = [total('files') && count(total('files'), 'file'),
    held && (entries.some(entry => entry.heldOverlap) ? 'at least ' : '') + count(held, 'email'),
    mail.known ? (mail.more ? 'at least ' : '') + count(mail.known, 'email attachment') : mail.more && 'some email attachments',
    mail.emails && `attachments of ${count(mail.emails, 'email')}`].filter(Boolean);
  if (unreadable.length) gaps.push(`${list(unreadable)} could not be read`);
  const missing = named || want !== 'status' ? [] : Object.keys(AREAS).filter(area => area !== 'other' && wanted(area) &&
    (area === 'bank' ? bank && !bank.found : sources && !entries.some(entry => entry.areas.includes(area))));
  // The row always describes undelivered texts. A delay alone must also
  // prevent the summary from calling everything current.
  if (!gaps.length) gaps.push(...entries.flatMap(entry => entry.delay ?? []));
  const complete = !unknown.length && !gaps.length && !missing.length && !paused && !tight;

  const [first, ...more] = new Set(needs.sort((a, b) => a.rank - b.rank).map(need => need.text));
  // "Nothing needs you" is only true for what was looked at, so it says for what.
  const looked = entries.length > 0 || Boolean(bank?.found);
  const calm = !looked ? (areas || named || missing.length < Object.keys(AREAS).length - 1 ? '' : 'Nothing is connected to your Brain yet.') : named ? `${NOTHING} for this one.` : areas ? `${NOTHING} for your ${areaList(areas)}.` : `${NOTHING}.`;
  const releaseDay = new Date(release?.published_at);
  const published = release?.release_state === 'stable' && release.available &&
    releaseDay <= new Date(now) && releaseDay.toISOString().slice(0, 10) === release.published_at;
  const newer = published && release.status === 'update_available' &&
    `Version ${release.latest_version} is ready. Your Brain runs version ${env.BRAIN_VERSION}. Type "Update my Brain" in Claude Code for desktop.`;
  const verdict = first ? (more.length ? `${count(more.length + 1, 'thing')} need you. Start with this one: ${first}. After that: ${more.join('. Then: ')}.` : `One thing needs you: ${first}.`)
    : unknown.length || want !== 'status' || newer || (asked.program && env.BRAIN_VERSION && !published) ? '' : complete && looked ? `Everything ${named || areas ? 'here ' : ''}is up to date. ${calm}` : calm;
  const absent = missing.length && (looked || areas) ? `Not connected to your Brain yet: ${areaList(missing)}.` : '';
  let answer = [];
  if (want === 'months' && bank) answer = monthsAnswer(bank, year, clock);
  if (want === 'unread' && sources) answer = unreadAnswer(entries, unread, wants, clock);
  if (want === 'count' && sources) {
    answer = !entries.length ? [`There are none yet: nothing ${areas ? `with ${areaList(areas)} ` : ''}is connected to your Brain.`]
      : await attempt(() => countAnswer(env, entries, areas, onlyAttachments)) ?? ['I could not count what is saved just now. Please ask again in a few minutes.'];
  }
  const head = [clock.asOf, asked.absent && `I do not see "${asked.absent}" among your banks.${bank?.found ? ' The ones in your Brain are below.' : ''}`,
    ...answer, want === 'count' ? '' : verdict, newer,
    unknown.length && `I could not check ${list(unknown)} just now. What is saved is still there. Please ask again in a few minutes.`,
    want === 'status' && gaps.length && `Not everything is in yet: ${gaps.join('; ')}.`, areas && absent,
    !money && (wanted('bank') || named) && ['status', 'months'].includes(want) && 'Bank details are not shown on this connection.'];

  const blocks = [];
  if (bank?.lines.length) {
    if (want === 'status' && holes.length) bank.lines.push(`Months with no rows in ${year}: ${list(holes.map(row => `${row.title} (${row.words})`), 40)}. An empty month can be right for a new or quiet account.`);
    blocks.push([want === 'months' ? 'When each bank was last checked' : AREAS.bank, bank.lines]);
  }
  for (const area of want === 'status' ? Object.keys(AREAS) : []) {
    // A source that covers several areas is told once, in the first one shown.
    const lines = entries.filter(entry => (entry.areas.find(own => named || wanted(own)) ?? entry.areas[0]) === area).map(entry => {
      const names = unread.files.get(entry) ?? [];
      return entry.line + (names.length ? ` The newest: ${names.map(row => `"${row.name}" (${reasonOf(row.reason)})`).join(', ')}.` : '');
    });
    if (area === 'mail' && unread.attachments?.names.length) lines.push(`${unread.attachments.people_first ? 'Attachments that could not be read, the ones from people first' : 'Newest attachments that could not be read'}: ${
      unread.attachments.names.map(row => `"${row.name}" (${reasonOf(row.reason)}, ${clock.dayOf(row.at)})`).join(', ')}.`);
    if (lines.length) blocks.push([AREAS[area], lines]);
  }
  if (savedNotes.length) blocks.push(['Notes', savedNotes]);
  const loose = named || areas || want !== 'status' ? [] : (sources ?? []).filter(source => source.state === 'unregistered').map(source => plainName(source.name.replace(/[-_]+/g, ' '), 40)).filter(Boolean);
  const tail = [!areas && absent, loose.length && `Also saved, but not loaded by themselves: ${list(loose)}.`,
    percent >= 85 && !tight && want === 'status' && !areas && !named && `The storage of your Brain is ${percent}% full.`,
    asked.program && env.BRAIN_VERSION && !newer && (published && release.status === 'up_to_date'
      ? `Your Brain program is version ${env.BRAIN_VERSION}, the newest one.`
      : `Your Brain program is version ${env.BRAIN_VERSION}. To check for a newer one, say "Update my Brain" on your computer.`)];
  const checks = [
    'Coverage: The checks saved in your Brain for the sources you asked about.',
    'Missing or counted twice: A successful load alone cannot show whether a source left anything out or sent it twice.',
    pace ? 'Estimates: ' + storagePaceLine(pace) : 'Estimates: None.',
    'How to check: Compare the newest item in each source with what your Brain has saved.',
  ];
  const text = [head, ...blocks.map(([title, lines]) => [title, ...lines.map(line => `- ${line}`)]), checks, tail]
    .map(lines => lines.filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
  return { text, needs_owner: Boolean(first), complete, ...(citations.length ? { citations } : {}) };
}
