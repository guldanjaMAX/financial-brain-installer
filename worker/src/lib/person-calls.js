/**
 * The newest saved calls (or text conversations) with one person.
 *
 * Ranked search compares words. Its pool holds 50 passages, so the call of
 * this morning is lost when its title has only a first name and older notes
 * repeat the question. This read compares start times instead, the way the
 * newest-mail read does, and looks for the person where a call names people:
 * its title, its guests, its speakers and its host.
 *
 * It runs beside the ranked search and only adds: a failure or a slow read
 * leaves the ordinary results as they were. Every row passes the same zone,
 * grant, filter, deletion and visibility rules as a ranked row. A title is
 * data. It is shown in quotes and only after the sensitive-record screen.
 */
import { activeChunkLimitSql, activeChunkSql } from './retained-ingest.js';
import { currentMemorySql } from './memory-supersession.js';
import { customApiVisibilitySql, readWithCustomApiVisibility } from './custom-api-visibility.js';
import { oneEditApart } from './retrieval-expansion.js';
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { addDays, callTimeZone, foldName, localDay, longDay, nameWords, personCallRequest, realDay } from './person-call-request.js';

const DAY = 86_400_000;
const READ_LIMIT_MS = 8_000;
// Guests and speakers are read for this many of the newest calls. A name in a
// title is found in every saved call.
const NAMED_CALLS = 400;
const SHOWN_CALLS = 40;
const ROSTER_CALLS = 120;
const CALL_SOURCE_NAMES = ['zoom', 'granola', 'meeting', 'transcript', 'otter', 'fireflies', 'fathom', 'calls'];
const CALL_TITLES = ['transcript', 'vtt', 'meeting notes', 'meeting summary', 'meeting recording', 'meeting minutes',
  'call notes', 'call summary', 'call recording', 'notes by gemini', 'otter ai'];

/* ------------------------------------------------------------ the read */

function poolSql(kind, rowKey, bind, words) {
  if (kind === 'text') return `
    SELECT ${rowKey} AS id FROM documents WHERE platform IN ('imessage','sms','whatsapp','fb_messenger','signal','telegram')
    UNION SELECT ${rowKey} FROM (SELECT ${rowKey} FROM documents WHERE category='message' EXCEPT SELECT ${rowKey} FROM documents WHERE platform='email')`;
  // Files in Drive or a folder carry no call marker, so their titles decide.
  const titled = `{title} : (${CALL_TITLES.map(title => `"${title}"`).join(' OR ')})`;
  const match = words.length ? `${titled} AND (${words.map(word => `"${word}"`).join(' OR ')})` : titled;
  return `
    SELECT ${rowKey} AS id FROM documents WHERE category='meeting'
    UNION SELECT ${rowKey} FROM documents WHERE platform IN ('zoom','granola','otter','fireflies','fathom')
    UNION SELECT d.${rowKey} FROM sources s CROSS JOIN documents d ON d.source=s.name
      WHERE s.kind='zoom' OR ${CALL_SOURCE_NAMES.map(name => `instr(lower(s.name),'${name}')>0`).join(' OR ')}
    UNION SELECT d.${rowKey} FROM (SELECT DISTINCT c.doc_uid FROM (
        SELECT rowid AS id FROM chunks_fts WHERE chunks_fts MATCH ${bind(match)} ORDER BY rowid DESC LIMIT 4000
      ) hit CROSS JOIN chunks c ON c.id=hit.id) file CROSS JOIN documents d ON d.doc_uid=file.doc_uid
      LEFT JOIN sources s ON s.name=d.source
      WHERE COALESCE(s.kind,'upload') IN ('drive','dropbox','microsoft','upload','notion')`;
}

/**
 * Start times are compared before any large column is read. Metadata can hold
 * a whole meeting, and the later columns of a row sit behind it.
 */
async function callPage(context, { words = [], days = null, roster = false }) {
  const { env, request, filters, access, scope, now, deps } = context;
  const params = [];
  const bind = value => '?' + params.push(value);
  // A scoped connection reads copies of its permitted rows. Copies have no rowid.
  const rowKey = env[CONNECTOR_READ_SCOPE] ? 'doc_uid' : 'rowid';
  const pool = poolSql(request.kind, rowKey, bind, words);
  const add = part => { params.push(...part.params); return part.clause; };
  const rules = add(deps.filterSql(filters, 'd', params.length + 1)) + add(deps.scopeSql(scope, 'd', params.length + 1)) +
    add(deps.accessSql(access, 'd', 'd', params.length + 1));
  // A day-only date is midnight UTC, so the bounds are a day wide. The exact
  // local day is checked on the returned rows.
  const span = days ? `AND d.document_date>=${bind(Date.parse(days.start + 'T00:00:00Z') - DAY)}
      AND d.document_date<${bind(Date.parse(days.end + 'T00:00:00Z') + 2 * DAY)}` : '';
  const until = bind(now + 14 * 3_600_000);
  const keys = words.map(word => bind(word));
  const hit = text => keys.length ? `(${keys.map(key => `instr(lower(COALESCE(${text},'')),${key})>0`).join(' OR ')})` : '0';
  // A speaker label opens a line: "Casey:", "**Casey Rowe:**", "[12s] Casey:".
  // The words come as rows of one list: D1 refuses more than five joined SELECTs.
  const said = keys.length ? `(SELECT group_concat(piece,char(10)) FROM (
      SELECT substr(text,max(1,at-40),160) AS piece FROM (
        SELECT text, chunk_ix, max(instr(t,char(10)||word.value), instr(t,'**'||word.value), instr(t,'] '||word.value), instr(t,'<v '||word.value)) AS at
          FROM body CROSS JOIN json_each(${bind(JSON.stringify(words))}) word WHERE instr(t,word.value)>0
      ) WHERE at>0 ORDER BY instr(substr(text,at+1,60),':')>0 DESC, chunk_ix LIMIT 6))` : 'NULL';
  const page = await readWithCustomApiVisibility(env, pointer => env.DB.prepare(`
    /* newest calls with a person */
    WITH pool AS (${pool}
    ), dated AS MATERIALIZED (
      SELECT d.${rowKey} AS id, d.document_date AS at, ${hit('d.title')} AS titled,
        row_number() OVER (ORDER BY d.document_date DESC, d.doc_uid) AS place,
        row_number() OVER (PARTITION BY ${hit('d.title')} ORDER BY d.document_date DESC, d.doc_uid) AS title_place
      FROM pool CROSS JOIN documents d ON d.${rowKey}=pool.id LEFT JOIN sources src ON src.name=d.source
      WHERE d.document_date>0 AND d.document_date<=${until} ${span}
        AND COALESCE(src.kind,'') NOT IN ('gmail','imap','calendar','owner-notes') AND COALESCE(d.category,'') NOT IN ('calendar','email')
        AND d.source_id NOT LIKE 'outlook:%'${rules}
    ), shown AS MATERIALIZED (
      SELECT dated.at, dated.place, dated.titled, d.doc_uid, d.source, d.title, d.date_source, d.date_reliable,
        d.content_hash LIKE 'pending:%' AS pending, ${activeChunkLimitSql('d.meta')} AS active,
        CASE WHEN json_valid(d.meta) THEN substr(json_array(
          json_extract(d.meta,'$.attendees'), json_extract(d.meta,'$.participants'), json_extract(d.meta,'$.speakers'),
          json_extract(d.meta,'$.organizer'), json_extract(d.meta,'$.host'), json_extract(d.meta,'$.zoom_host_email'),
          json_extract(d.meta,'$.granola.owner_email')),1,${roster ? 1200 : 4000}) END AS people
      FROM dated CROSS JOIN documents d ON d.${rowKey}=dated.id
      WHERE (dated.place<=${roster ? ROSTER_CALLS : NAMED_CALLS} OR (dated.titled AND dated.title_place<=${SHOWN_CALLS}))
        AND d.deleted_at IS NULL ${currentMemorySql('d')}${customApiVisibilitySql('d', pointer)}
    ), named AS MATERIALIZED (
      SELECT shown.*, (WITH body AS (SELECT c.text, c.chunk_ix, lower(c.text) AS t FROM chunks c WHERE c.doc_uid=shown.doc_uid
          AND c.chunk_ix<min(shown.active,CASE WHEN shown.place<=${SHOWN_CALLS} THEN 60 ELSE 6 END)) SELECT ${said}) AS said
      FROM shown
    )
    SELECT doc_uid, source, title, at, place, date_source, date_reliable, pending, people, said,
      (SELECT COUNT(*) FROM shown) AS examined,
      (SELECT substr(c.text,1,${roster ? 700 : 1600}) FROM chunks c WHERE c.doc_uid=named.doc_uid AND c.chunk_ix=0 AND named.active>0) AS head,
      (SELECT MAX(c.chunk_ix) FROM chunks c WHERE c.doc_uid=named.doc_uid AND c.chunk_ix<named.active) AS size
    FROM named WHERE ${roster ? '1' : `place<=${Math.max(request.count + 2, 4)} OR titled OR said IS NOT NULL OR ${hit('people')}`}
    ORDER BY at DESC, doc_uid LIMIT ${roster ? ROSTER_CALLS : SHOWN_CALLS}`).bind(...params).all());
  return (page.results || []).map(row => callEntry(row, context)).filter(entry => !(entry.exact && entry.start > now + 300_000))
    .sort((a, b) => b.day.localeCompare(a.day) || Number(b.exact) - Number(a.exact) || b.start - a.start || a.uid.localeCompare(b.uid));
}

/* ------------------------------------------------------------ one saved call */

const words = text => new Set(text.split(/\s+/));
const TOPIC_WORDS = words('for about re regarding on discuss discussing');
const JOINER = /^(?:and|with|between|x|vs)$/;
const TITLE_WORDS = words(`call calls meeting meetings zoom chat intro introduction introductory prep sync weekly biweekly monthly daily quarterly annual
  kickoff kick off review follow followup up catch check in one on1 notes note transcript transcripts transcription vtt txt docx recording recordings summary
  recap minutes session interview demo onboarding discussion conversation connect discovery strategy planning update status team standup huddle google meet
  teams gemini by to personal room gmt am pm est edt cst cdt mst mdt pst pdt utc et ct pt the a an of at audio video quick phone first second third final new fw`);
const NOT_PEOPLE = words(`speaker unknown me you them attendee guest host owner meeting date platform messages conversation summary transcript notes note
  decision decisions action actions item items next steps step agenda topic topics location duration source link url time recording key points overview subject
  private started start end title details context background question questions answer follow up http https mailto part document tasks todo will is was to and the null true false`);
const PEOPLE_LINE = /^\W*(?:attendees?|participants?|invited|speakers?|people|with|who)\W*:\s*(.+)$/i;
const SPEAKER = /^\s*(?:[[(<][^\])>\n]{0,40}[\])>]\s*|\d[\d:.]*\s+|<v\s+)?(?:\*\*|__)?(\p{L}[\p{L}\p{M}\p{N}'’.@ _-]{0,60}?)\s*(?:\([^)\n]{0,40}\))?\s*(?:\*\*|__)?\s*(?::(?:\*\*|__)?(?=\s|$)|>|\s{2,}\d{1,2}:\d\d)/u;

const person = (name, extra = {}) => {
  const text = String(name).replace(/\((?:[^()]*)\)/g, ' ').replace(/\s+/g, ' ').trim();
  const mail = /[^\s<>"]+@[^\s<>"]+/.exec(text)?.[0];
  const plain = text.replace(/<?[^\s<>"]+@[^\s<>"]+>?/g, '').trim();
  return { name: plain || null, words: [...new Set([...nameWords(plain), ...(mail ? nameWords(mail.split('@')[0]) : [])])], mail: Boolean(mail && !plain), ...extra };
};
const isPerson = item => item.words.length > 0 && item.words.length <= 6 && item.words.some(word => /\p{L}{2}/u.test(word)) &&
  !item.words.some(word => NOT_PEOPLE.has(word));

/** "Casey and Morgan prep for Riley": Casey and Morgan met. Riley is a topic. */
function titlePeople(title, owner) {
  const people = [];
  let run = [], topic = false, joined = false;
  const close = next => {
    // "Casey Rowe Morgan Vale" is a guest beside the owner, without a comma.
    const guest = run.filter(part => !owner.includes(foldName(part)));
    const names = owner.length > 1 && guest.length && guest.length + owner.length === run.length ? guest : run;
    if (run.length && names.length <= 4) people.push({ ...person(names.join(' ')), topic, joined: joined || next || names === guest });
    run = []; joined = next;
  };
  for (const [part] of String(title || '').matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’.@_]*|[^\s]/gu)) {
    const word = foldName(part).replace(/['’]s$/, '');
    if (!/^[\p{L}\p{N}]/u.test(part)) {
      if (/[&/+<>,]/.test(part)) close(true);
      else { close(false); topic = false; }
    } else if (JOINER.test(word)) { close(true); if (word !== 'and') topic = false; }
    else if (TOPIC_WORDS.has(word)) { close(false); topic = true; }
    else if (TITLE_WORDS.has(word) || /\d/.test(word)) { close(false); joined = false; }
    else { run.push(part.replace(/['’]s$/, '')); if (/['’]s$/.test(part)) close(false); }
  }
  close(false);
  return people.filter(isPerson);
}

function callEntry(row, { zone, owner }) {
  const head = String(row.head || ''), lines = head.split('\n');
  const people = [];
  const list = text => { for (const name of String(text || '').split(/[",;[\]\n]|\\n/)) { const found = person(name); if (isPerson(found)) people.push(found); } };
  list(row.people);
  const labels = new Map();
  for (const line of [...lines, ...String(row.said || '').split('\n').map(piece => '\u0000' + piece)]) {
    const asked = line.startsWith('\u0000'), text = asked ? line.slice(1) : line;
    const guests = PEOPLE_LINE.exec(text)?.[1];
    if (guests) { list(guests); continue; }
    const label = SPEAKER.exec(text)?.[1] || '', found = person(label);
    // "Casey will send it:" is a sentence. A label is a few capitalised words.
    if (!isPerson(found) || found.words.length > 4 || !(label.split(/\s+/).every(word => /^[\p{Lu}\p{N}]/u.test(word)) || found.words.length <= 2)) continue;
    const key = found.words.join(' '), seen = labels.get(key) || { ...found, count: 0 };
    seen.count += asked ? 2 : 1;
    labels.set(key, seen);
  }
  for (const label of labels.values()) people.push({ ...label, spoke: true });
  const entry = { uid: row.doc_uid, source: row.source, title: String(row.title || ''), place: row.place, size: Number(row.size) || 0,
    // A record whose text is being replaced cannot be read yet.
    pending: Boolean(row.pending) || row.head === null, examined: Number(row.examined) || 0, people, titled: titlePeople(row.title, owner), ...callTime(row, lines, zone) };
  // One heading such as "Pricing:" is not a second speaker. Labels repeat. A
  // bare address does not say who else was on the call.
  entry.known = people.filter(item => item.spoke ? item.count > 1 : !item.mail);
  return entry;
}

/** The start time, and whether only its day or the file's own date is known. */
function callTime(row, lines, zone) {
  const at = Number(row.at), source = String(row.date_source || '');
  const clocked = /^(?:zoom:|granola:|migration:conversation)/.test(source) || at % DAY !== 0;
  const filed = !row.date_reliable && /created|modified|mtime/.test(source);
  let start = at, exact = clocked && !filed, day = clocked ? localDay(at, zone) : new Date(at).toISOString().slice(0, 10), known = !filed;
  if (!exact) {
    // The record can state its own start: a "Date:" line or a Zoom file name.
    const stamp = /GMT(20\d\d)(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(row.title || '');
    const line = lines.map(text => /^\W*(?:meeting date|date|start(?:ed)?(?: time)?|when)\W*:\s*\W*(20\d\d-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))?)/i.exec(text)?.[1]).find(Boolean);
    const named = /\b(20\d\d)[-_. ](\d\d)[-_. ](\d\d)\b/.exec(row.title || '');
    const time = stamp ? Date.UTC(+stamp[1], stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]) : line ? Date.parse(line.replace(' ', 'T')) : NaN;
    const early = filed ? 90 * DAY : 1.5 * DAY;
    if (Number.isFinite(time) && time >= at - early && time <= at + 1.5 * DAY) {
      start = time; exact = Boolean(stamp) || /[T ]\d\d:/.test(line); known = true;
      day = exact ? localDay(time, zone) : line.slice(0, 10);
    } else if (filed && named && realDay(named[1], named[2], named[3])) {
      const key = named.slice(1).join('-'), stated = Date.parse(key + 'T00:00:00Z');
      if (stated >= at - early && stated <= at + 1.5 * DAY) { day = key; start = stated; known = true; }
    }
  }
  return { start, exact, day, filed: !known };
}

/* ------------------------------------------------------------ who was on it */

const same = (left, right) => left === right || (Math.min(left.length, right.length) === 1 && left[0] === right[0]);
const NICKNAMES = ['michael mike mick', 'robert bob rob bobby', 'william bill will billy', 'richard rick dick rich', 'elizabeth liz beth betty eliza',
  'katherine kate katie kathy kat', 'margaret maggie meg peggy', 'jim jimmy jamie', 'john jack johnny', 'joseph joe joey', 'edward ed eddie ted',
  'anthony tony', 'thomas tom tommy', 'steven steve stephen', 'jennifer jen jenny', 'rebecca becky becca', 'deborah deb debbie debra', 'andrew andy drew',
  'charles charlie chuck', 'lawrence larry', 'gerald jerry', 'susan sue', 'patricia pat patty trish', 'daniel dan danny', 'matthew matt', 'nicholas nick'].map(line => line.split(' '));
const sound = word => word.replace(/ph/g, 'f').replace(/ck|c(?![ehiy])|q/g, 'k').replace(/c/g, 's').replace(/z/g, 's').replace(/ie|ey|ee|y/g, 'i')
  .replace(/ea|ai|ay/g, 'e').replace(/(.)\1+/g, '$1').replace(/(?<=.{2})[eh]$/, '');
// A misspelled or short name. The saved name is always said in the answer.
const near = (left, right) => {
  if (same(left, right)) return true;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return (short.length >= 3 && long.startsWith(short)) || (short.length >= 5 && oneEditApart(left, right)) ||
    (short.length >= 3 && sound(left) === sound(right)) || NICKNAMES.some(names => names.includes(left) && names.includes(right));
};

function sameName(asked, saved, close) {
  if (asked.every(word => saved.some(other => close(word, other)))) return true;
  if (asked.length < 2) return false;
  // "Casey" alone may be Casey Rowe. "Casey Long" is somebody else.
  if (saved.length === 1) return close(asked[0], saved[0]) || close(asked.at(-1), saved[0]);
  return asked.length > 2 && close(asked[0], saved[0]) && close(asked.at(-1), saved.at(-1));
}

/** 3: a guest or speaker. 2: named in the title as a person. 1: only in the title. */
function presence(entry, asked, close, owner) {
  const isOwner = item => owner.length > 0 && (owner.every(word => item.words.includes(word)) || (item.words.length === 1 && item.words[0] === owner[0]));
  const best = list => list.filter(item => !isOwner(item) && sameName(asked, item.words, close)).sort((a, b) => b.words.length - a.words.length)[0];
  // "Casey" in a title is the Casey Rowe who is saved as a speaker, not Casey Lund.
  const namesake = item => item.words.length === 1 && asked.length > 1 && entry.people.some(guest => guest.words.length > 1 &&
    close(item.words[0], guest.words[0]) && !sameName(asked, guest.words, close));
  const titles = entry.titled.filter(item => !namesake(item)), titled = best(titles.filter(item => !item.topic));
  const onCall = best(entry.people);
  if (onCall) return { level: 3, name: [onCall, titled].filter(item => item?.name).sort((a, b) => b.words.length - a.words.length)[0]?.name || null };
  const others = new Set(entry.known.filter(item => !isOwner(item)).map(item => item.words[0])).size;
  if (titled && others < (titled.joined ? 2 : 1)) return { level: 2, name: titled.name };
  const topic = best(titles.filter(item => item.topic)), all = nameWords(entry.title);
  return topic || asked.every(word => all.some(other => close(word, other))) ? { level: 1, name: topic?.name || null } : { level: 0, name: null };
}

const alike = (left, right) => {
  const [a, b] = [left, right].map(entry => new Set(nameWords(entry.title)));
  const shared = [...a].filter(word => b.has(word)).length;
  return shared > 0 && shared * 2 >= Math.min(a.size, b.size);
};
/** Different sources can save one call. Their copies are one call here. */
function sameCall(left, right) {
  if (left.source === right.source) return left.start === right.start && foldName(left.title) === foldName(right.title);
  if (left.exact && right.exact) return Math.abs(left.start - right.start) <= 30 * 60_000;
  return left.day === right.day && (alike(left, right) || (left.level > 1 && right.level > 1));
}

function choose(entries, people, { request, close = same, days = null, owner }) {
  const groups = [];
  for (const entry of entries) {
    if (entry.pending || (days && (entry.day < days.start || entry.day > days.end))) continue;
    const seen = people.map(item => presence(entry, item, close, owner));
    const level = people.length ? Math.min(...seen.map(item => item.level)) : 3;
    if (!level) continue;
    const call = { ...entry, level, names: seen.map(item => item.name) };
    const group = groups.find(other => sameCall(other.best, call));
    if (!group) { groups.push({ best: call, copies: [] }); continue; }
    // The longest copy answers, unless only its day is known and it may be
    // another call of that day. An exact start time is kept from any copy.
    const kept = group.best, longer = call.size > kept.size && (call.exact === kept.exact || alike(call, kept));
    const [best, other] = longer ? [call, kept] : [kept, call];
    const timed = [best, other].find(item => item.exact) || [best, other].find(item => !item.filed) || best;
    group.best = { ...best, start: timed.start, exact: timed.exact, day: timed.day, filed: timed.filed, level: Math.max(best.level, other.level),
      names: best.names.map((name, i) => [name, other.names[i]].filter(Boolean).sort((a, b) => b.length - a.length)[0] || null) };
    group.copies.push(other.uid);
  }
  const sure = groups.filter(group => group.best.level >= 2);
  return { calls: sure.length ? sure : groups, sure: sure.length > 0, all: groups };
}

/* ------------------------------------------------------------ the result */

/** What counts as a topic word: "leases" finds lease and leasing, "car" finds cars and not care. */
function spellings(word) {
  const one = word.length > 3 ? word.replace(/(?<=x|ch|sh|ss|z)es$|(?<!s)s$/, '') : word;
  const forms = /ing$/.test(one) && one.length > 6 ? [one, one.slice(0, -3), one.slice(0, -3) + 'e'] : one.endsWith('e') ? [one, one.slice(0, -1) + 'ing'] : [one];
  return forms.flatMap(form => form.length > 3 ? [form + '*'] : ['', 's', 'es'].map(end => `${form}${end}[^a-z0-9]*`)).map(form => [word, '*[^a-z0-9]' + form]);
}

/** "My last call with Casey about the roof": which of these calls say a word of the topic, in any saved copy. */
async function callsAbout({ env, request }, groups) {
  const copies = group => [group.best.uid, ...group.copies];
  const { results } = await env.DB.prepare(`
    /* calls about a topic */
    SELECT d.doc_uid, (SELECT json_group_array(json_extract(word.value,'$[0]')) FROM json_each(?2) word WHERE EXISTS(
        SELECT 1 FROM chunks c WHERE c.doc_uid=d.doc_uid AND ' '||lower(c.text)||' ' GLOB json_extract(word.value,'$[1]')${activeChunkSql('c', 'd')})) AS said
      FROM documents d WHERE d.doc_uid IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(groups.flatMap(copies)), JSON.stringify(request.about.flatMap(spellings))).all();
  const said = new Map((results || []).map(row => [row.doc_uid, JSON.parse(row.said)]));
  return groups.map(group => ({ ...group, best: { ...group.best, said: [...new Set(copies(group).flatMap(uid => said.get(uid) || []))] } }))
    .filter(group => group.best.said.length);
}

async function readPersonCalls(context) {
  const { request } = context;
  const owner = context.owner;
  const definite = request.people.length > 0 && request.people.every(item => item.sure);
  const keysOf = lists => [...new Set(lists.flat())].filter(word => /^[a-z0-9]{2,40}$/.test(word)).slice(0, 8);
  const options = { request, owner };
  let people = request.people.map(item => item.words), partial = false, missed = null, guess = null;
  const search = async (days) => {
    const entries = await callPage(context, { words: keysOf([...people, ...request.people.map(item => item.spare || [])]), days });
    let found = choose(entries, people, { ...options, days });
    if (!found.calls.length && request.people.some(item => item.spare)) {
      const spare = request.people.map(item => item.spare || item.words), again = choose(entries, spare, { ...options, days });
      if (again.calls.length) { people = spare; found = again; }
    }
    if (!found.calls.length && people.length && !definite) {
      // Left-over words mix a person with a topic. Keep the words that name
      // somebody on a call, and remember that the rest was not matched.
      const single = [...new Set(people.flat())].filter(word => entries.some(entry => presence(entry, [word], same, owner).level >= 2));
      const again = single.length ? choose(entries, single.map(word => [word]), { ...options, days }) : found;
      if (again.calls.length) { found = again; partial = single.length < new Set(people.flat()).size; }
    }
    return { entries, found };
  };
  let { entries, found } = await search(request.days);
  if (!found.calls.length && request.days) {
    ({ entries, found } = await search(null));
    if (found.calls.length) missed = request.days;
  }
  if (!found.calls.length && definite) {
    const roster = await callPage(context, { roster: true });
    const again = choose(roster, people, { ...options, close: near });
    if (again.calls.length && again.sure) {
      found = again;
      guess = again.calls[0].best.names.filter(Boolean).join(' and ') || null;
    }
    entries = roster.length ? roster : entries;
  }
  // The newest call that says the topic answers. A newer one without it is
  // still named, so nobody takes the older one for the last call. When the
  // text cannot be searched, the newest call answers as for any question.
  let without = null, looked = 0;
  if (request.about.length && found.calls.length) {
    const checked = found.calls.slice(0, SHOWN_CALLS), calls = await callsAbout(context, checked).catch(() => null);
    if (calls?.length) {
      if (calls[0].best.uid !== checked[0].best.uid) without = checked[0].best;
      found = { ...found, calls };
    } else if (calls) looked = checked.length;
  }
  const leads = found.calls.slice(0, missed ? 1 : request.count).map(group => group.best);
  const first = leads[0] || null, later = entry => first && !entry.pending && !leads.some(lead => lead.uid === entry.uid || sameCall(lead, entry)) &&
    (entry.day > first.day || (entry.exact && first.exact && entry.start > first.start));
  const anyCall = entries.filter(entry => !entry.pending);
  const relevant = {
    without,
    before: request.count === 1 && !request.days ? found.calls[1]?.best || null : null,
    // A newer call that has the name in its title only, or names nobody.
    mention: found.sure ? found.all.find(group => group.best.level === 1 && later(group.best))?.best || null : null,
    unnamed: first && people.length && !request.days ? anyCall.find(entry => later(entry) && entry.place <= 3 && !entry.known.length &&
      !entry.titled.some(item => !item.topic)) || null : null,
    newest: !first || (people.length && !missed) ? anyCall[0] || null : null,
    other: people.length === 1 && people[0].length === 1 && first?.names[0] ? found.calls.find(group => group.best.names[0] &&
      nameWords(group.best.names[0]).length > 1 && nameWords(first.names[0]).length > 1 &&
      nameWords(group.best.names[0]).join(' ') !== nameWords(first.names[0]).join(' '))?.best || null : null,
  };
  // Only the day of the newest call is said, so it needs no row of its own.
  const { newest, ...shown } = relevant;
  const picked = [...leads, ...Object.values(shown).filter(Boolean)];
  const uids = [...new Set(picked.map(entry => entry.uid))];
  const rows = uids.length ? await callRows(context, uids) : [];
  const readable = new Set(rows.map(row => row.doc_uid));
  const keep = entry => entry && readable.has(entry.uid) ? entry : null;
  return { request, zone: context.zone, now: context.now, sure: found.sure, partial, missed, guess, looked, examined: entries[0]?.examined || 0,
    leads: leads.filter(keep), hidden: leads.some(entry => !keep(entry)), newestDay: newest?.day || null,
    ...Object.fromEntries(Object.entries(shown).map(([key, entry]) => [key, keep(entry)])),
    copies: found.calls.flatMap(group => group.copies), pending: first ? entries.some(entry => entry.pending && entry.day >= first.day && entry.place <= 3) : false,
    // An absence can only be stated for the whole saved set and a stated name.
    complete: definite && !Object.keys(context.filters).length, rows };
}

async function callRows({ env, filters, access, scope, bounded, deps }, uids) {
  const params = [...uids];
  const add = part => { params.push(...part.params); return part.clause; };
  const rules = add(deps.filterSql(filters, 'd', params.length + 1)) + add(deps.scopeSql(scope, 'd', params.length + 1)) +
    add(deps.accessSql(access, 'd', 'd', params.length + 1));
  const page = await readWithCustomApiVisibility(env, pointer => env.DB.prepare(`
    /* rows of the newest calls */
    SELECT ${deps.projection(bounded, true, { uri: 'd.uri' })}
    FROM documents d CROSS JOIN chunks c ON c.doc_uid=d.doc_uid AND c.source=d.source AND c.chunk_ix=0
    LEFT JOIN sources src ON src.name=d.source
    WHERE d.doc_uid IN (${uids.map((_, i) => '?' + (i + 1)).join(',')}) AND d.deleted_at IS NULL AND d.content_hash NOT LIKE 'pending:%'
      ${activeChunkSql('c', 'd')}${currentMemorySql('d')}${customApiVisibilitySql('d', pointer)}${rules}`).bind(...params).all());
  return deps.prepare(page.results || []);
}

/**
 * Start the read beside the ranked search. The promise never rejects: when the
 * comparison fails or takes too long, the ordinary results stay as they are
 * and the answer says that a newer call may exist.
 */
export function startPersonCalls(env, { query, filters = {}, access = null, scope = null, now = Date.now(), bounded = false, deps }) {
  const zone = callTimeZone(env.BRAIN_TIMEZONE);
  const request = personCallRequest(query, { now, timeZone: zone, owner: env.BRAIN_OWNER, source: filters.source });
  if (!request) return null;
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve({ request, failed: true }), READ_LIMIT_MS); });
  const read = readPersonCalls({ env, request, filters, access, scope, now, bounded, deps, zone, owner: nameWords(env.BRAIN_OWNER) })
    .catch(() => ({ request, failed: true }));
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/* ------------------------------------------------------------ their place in the results */

const PROMPT_DOCS = 12;
// One call answers. A few older records help only when it does not.
const OLDER_DOCS = 3;
const CALL_PROMPT_CHARS = 48_000;
const utcDay = value => Number(value) > 0 ? new Date(Number(value)).toISOString().slice(0, 10) : null;

/**
 * Put the by-time calls in front of the ranked rows. For an answer, `prompt`
 * names those calls and provably older records only: another file of today
 * cannot say what was decided on the last call, and an undated file would only
 * cast doubt on it. The other rows stay in the results.
 */
export function placePersonCalls(ranked, calls, { bounded = false } = {}) {
  if (!calls || calls.failed) return { rows: ranked, calls };
  const { rows: read, ...facts } = calls, { request, leads } = calls;
  const wanted = request.recent || !bounded || (request.line && !calls.partial);
  if (!wanted) return { rows: ranked, calls: null };
  const found = new Map([...read, ...ranked].map(row => [row.doc_uid, row]));
  // A ranked row keeps the passage that matched the question.
  const rowOf = entry => ({ ...found.get(entry.uid), local_time: callClock(entry, calls.zone), local_day: entry.day });
  const front = leads.map(rowOf), taken = new Set(leads.map(entry => entry.uid));
  const extra = list => list.filter(entry => entry && !taken.has(entry.uid) && taken.add(entry.uid)).map(rowOf);
  if (!bounded) {
    const beside = extra([calls.before, calls.without, calls.mention, calls.unnamed, calls.other]);
    return { rows: [...front, ...beside, ...ranked.filter(row => !taken.has(row.doc_uid))], calls: facts };
  }
  const before = extra([calls.before]), others = extra([calls.without, calls.mention, calls.unnamed, calls.other]);
  const rest = ranked.filter(row => !taken.has(row.doc_uid) && !calls.copies.includes(row.doc_uid));
  const copies = ranked.filter(row => !taken.has(row.doc_uid) && calls.copies.includes(row.doc_uid));
  if (!front.length) return { rows: ranked, calls: facts };
  const newest = utcDay(front[0].document_date), names = leads.flatMap(entry => entry.names.flatMap(nameWords)).concat(request.people.flatMap(item => item.words));
  const older = row => Number(row.date_reliable) === 1 && utcDay(row.document_date) !== null && utcDay(row.document_date) < newest;
  const named = row => !names.length || nameWords(`${row.title} ${row.text}`).some(word => names.includes(word));
  const prompt = [...front, ...before.filter(older), ...rest.filter(row => older(row) && named(row)).slice(0, OLDER_DOCS)], shown = new Set(prompt.map(row => row.doc_uid));
  return { rows: [...prompt, ...others, ...[...before, ...rest].filter(row => !shown.has(row.doc_uid)), ...copies],
    calls: { ...facts, prompt: [...shown] } };
}

/** How many of the screened results the answering model reads. */
export function personCallDepth(calls, rows) {
  const read = calls?.prompt ? rows.filter(row => calls.prompt.includes(row.doc_uid)).length : 0;
  return read || PROMPT_DOCS;
}
/** A decision can stand anywhere in a call, so the asked call is read at length. */
export const personCallChars = (calls, doc) => calls?.prompt && calls.leads.some(entry => entry.uid === doc.doc_uid)
  ? Math.floor(CALL_PROMPT_CHARS / calls.leads.length) : undefined;

/* ------------------------------------------------------------ the words */

const clock = (ms, zone, options) => new Intl.DateTimeFormat('en-US', { timeZone: zone, ...options }).format(ms).replace(/[\u202f\u00a0]/g, ' ');
/** "Tuesday, December 22, 2026 at 9:00 AM" in the owner's time zone. */
export function callClock(entry, zone) {
  const day = longDay(entry.day);
  return entry.exact && zone ? `${day} at ${clock(entry.start, zone, { hour: 'numeric', minute: '2-digit' })}` : day;
}
const plainTitle = title => `"${String(title || 'no title').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/["`*|]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "'")
  .replace(/https?:\/\/\S+/gi, 'a link').replace(/\s+/g, ' ').trim().slice(0, 120)}"`;
const plainName = name => plainTitle(name).slice(1, -1).slice(0, 60).trim();
const listed = (names, last = 'and') => names.length > 1 ? `${names.slice(0, -1).join(', ')} ${last} ${names.at(-1)}` : names[0] || '';
const quoted = (words, last) => listed(words.map(word => `"${word}"`), last);
/** ' that mentions "roof"', in the owner's own words. */
function mentioning(leads) {
  const words = [...new Set(leads.flatMap(entry => entry.said || []))];
  return !words.length ? '' : leads.length > 1 ? ` that mention ${quoted(words, 'or')}` : ` that mentions ${quoted(words)}`;
}

/**
 * One plain paragraph for the owner, built from saved start times. It names
 * only calls whose rows passed the sensitive-record screen, so `rows` are the
 * screened results. Null when there is nothing certain to say.
 */
export function personCallLine(calls, rows = []) {
  if (!calls) return null;
  const { request, zone, now } = calls;
  if (calls.failed) return request.recent ? 'I could not compare the start times of your saved calls just now, so a newer one may exist.' : null;
  const visible = new Set(rows.map(row => row.doc_uid)), seen = entry => entry && visible.has(entry.uid) ? entry : null;
  const texts = request.kind === 'text', one = texts ? 'text conversation' : 'call', today = localDay(now, zone);
  const when = entry => {
    const relative = entry.day === today ? ' (today)' : entry.day === addDays(today, -1) ? ' (yesterday)' : '';
    const at = callClock(entry, zone) + relative;
    // Without a name in the question the title says who the texts are with.
    return texts ? `started ${at}${asked ? '' : `, ${plainTitle(entry.title)}`}` : `${entry.filed ? `${at} (the day the file was saved)` : at}, ${plainTitle(entry.title)}`;
  };
  const asked = listed(request.people.map(item => item.words.map(word => word[0].toUpperCase() + word.slice(1)).join(' ')));
  const leads = calls.leads.filter(seen), newest = calls.newestDay, parts = [];
  if (!leads.length) {
    if (calls.leads.length || calls.hidden) return request.recent ? `The newest saved ${one}${asked ? ` with ${asked}` : ''} could not be shown here.` : null;
    if (!request.recent || !calls.complete || texts) return null;
    parts.push(calls.examined
      ? `I found no saved call that shows ${asked} (I checked the names on your ${calls.examined === 1 ? 'one saved call' : `${calls.examined} newest saved calls`}).`
      : 'I found no saved calls or meeting notes yet.');
    if (newest) parts.push(`The newest saved call of any kind is from ${longDay(newest)}.`);
    return parts.join(' ');
  }
  const names = leads[0].names.map((name, i) => name ? plainName(name) : request.people[i].words.map(word => word[0].toUpperCase() + word.slice(1)).join(' '));
  const person = names.length ? ` with ${listed(names)}` : '', topic = mentioning(leads), many = leads.length > 1;
  if (calls.guess) parts.push(`I read "${asked}" as ${plainName(calls.guess)}.`);
  if (calls.missed) parts.push(`I found no saved ${one}${person} ${calls.missed.label}.`);
  const list = many ? leads.map((entry, i) => `${i + 1}) ${when(entry)}`).join('; ') : when(leads[0]);
  if (!calls.sure) parts.push(`The newest saved ${one} with "${listed(names)}" in its title${topic}: ${list}. The people saved with it have other names, or none are saved.`);
  else if (request.days && !calls.missed) parts.push(`Your saved ${one}${many ? 's' : ''}${person} ${request.days.label}${topic}: ${list}.`);
  else parts.push(`Your ${many ? `${leads.length} ` : ''}newest saved ${one}${many ? 's' : ''}${person}${topic}: ${list}.`);
  if (seen(calls.before)) parts.push(`The one before: ${when(calls.before)}.`);
  if (seen(calls.without)) parts.push(`A newer saved ${one}${person} does not have ${request.about.length > 1 ? 'these words' : 'that word'}: ${when(calls.without)}.`);
  if (calls.looked) parts.push(`I did not find ${quoted(request.about, 'or')} in ${calls.looked > 1 ? `the ${calls.looked} newest saved ${one}s${person}` : 'it'}.`);
  if (seen(calls.mention)) parts.push(`A newer saved ${one} has the name only in its title, and does not show ${listed(names)} on it: ${when(calls.mention)}.`);
  if (seen(calls.unnamed)) parts.push(`A newer saved ${one} does not say who was on it: ${when(calls.unnamed)}.`);
  if (calls.hidden || leads.length < calls.leads.length) parts.push(`A newer saved ${one} could not be shown here.`);
  if (calls.pending) parts.push(`Another ${one} is still being saved.`);
  if (seen(calls.other)) parts.push(`You also have saved ${one}s with ${plainName(calls.other.names[0])}; the newest one is from ${longDay(calls.other.day)}.`);
  // Say since when nothing was saved, so an old call is not taken as the last.
  if (!texts && request.recent && newest && !request.days && newest <= addDays(today, -4)) parts.push(`No call after ${longDay(newest)} is saved yet.`);
  return parts.join(' ');
}

/** The paragraph, with the calls it names for a caller that can read them in full. */
export function personCallNote(calls, rows = []) {
  const text = personCallLine(calls, rows);
  if (!text) return null;
  const visible = new Set(rows.map(row => row.doc_uid));
  return { text, calls: (calls.leads || []).filter(entry => visible.has(entry.uid))
    .map(entry => ({ id: entry.uid, title: entry.title, started: callClock(entry, calls.zone) })) };
}

/**
 * Put that paragraph in front of a finished reading. The Worker compared the
 * start times itself: a fact about the records, beside the reading. It
 * approves no draft and moves no confidence.
 */
export function leadWithPersonCalls(reading, calls, rows) {
  const note = personCallNote(calls, rows);
  if (!note) return;
  reading.answer = `${note.text}\n\n${reading.answer}`;
  reading.saved_call_note = note.text;
  if (note.calls.length) reading.saved_calls = note.calls;
}

/** Tell the answering model which numbered document is the newest call. */
export function personCallOrder(calls, docs = []) {
  if (!calls?.leads?.length) return '';
  const lines = calls.leads.map(entry => [docs.find(doc => doc.doc_uid === entry.uid)?.n, entry]).filter(([n]) => n)
    .map(([n, entry]) => `[${n}] started ${callClock(entry, calls.zone)}`);
  if (!lines.length) return '';
  const who = listed(calls.leads[0].names.filter(Boolean).map(plainName)), one = calls.request.kind === 'text' ? 'text conversation' : 'call';
  return `\n\nCALL ORDER (the Worker compared the saved start times; local time, newest first):\n${lines.join('\n')}\n` +
    `The newest saved ${one}${who ? ` with ${who}` : ''}${mentioning(calls.leads.slice(0, 1))}${calls.request.days && !calls.missed ? ` ${calls.request.days.label}` : ''} is document ${lines[0].slice(0, lines[0].indexOf(' '))}.`;
}

export const PERSON_CALL_INSTRUCTION = 'The CALL ORDER block says which saved call or text conversation is the newest one. Answer the question from that document first and cite it. If you name its day or time, use the CALL ORDER wording, never UTC. If it does not contain what was asked, say so, then you may use an older document and give its day.';
