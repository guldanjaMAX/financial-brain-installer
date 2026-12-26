// Only the native session header and dated writer lines describe a text.
// A name in a message body is neither a sender nor evidence of a reply.
import { localDay, longDay, nameWords } from './person-call-request.js';
import { mailFrom } from './mail-answer.js';

function session(row, owner, now, allowUnlinked) {
  if (!row.read_complete || !row.date_reliable || !row.text_reliable ||
      row.date_source !== 'migration:conversation_session_start' || !['imessage', 'sms'].includes(row.platform)) return null;
  // Older owner-only stretches lack the other participant in the header.
  // Only a one-to-one chat identifier can restore that link. Group chats,
  // ambiguous joins and unknown handles must never share a reply.
  const link = /^message-thread:((?:any|imessage|sms);-;(\+?\d{7,15}))#session:(.+)$/i.exec(row.uri);
  if ((!link && !allowUnlinked) || (link && link[3] !== row.source_id)) return null;
  const [, thread, number] = link || [];
  const header = /^Messages: (\d+)\n\n/m.exec(row.snippet);
  if (!header) return null;
  if (allowUnlinked) {
    const chat = /^Conversation: (.+)$/m.exec(row.snippet.slice(0, header.index))?.[1];
    if (!chat || chat.split(', ').some(label => label !== (owner || 'Owner') && !/^\+?\d{7,15}$/.test(label))) return null;
  }
  const body = row.snippet.slice(header.index + header[0].length);
  const lines = [...body.matchAll(/^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\] ([^:\n]+): /gm)];
  if (!lines.length || lines.length !== Number(header[1]) || lines[0].index !== 0 ||
      Date.parse(lines[0][1]) !== Date.parse(row.ts)) return null;
  const turns = [];
  for (const [i, line] of lines.entries()) {
    const [, stamp, writer] = line;
    const at = Date.parse(stamp), sent = writer === (owner || 'Owner') && writer !== number;
    if (!Number.isFinite(at) || at > now || at < turns.at(-1)?.at ||
        (!sent && (link ? writer !== number : !/^\+?\d{7,15}$/.test(writer)))) return null;
    const message = body.slice(line.index + line[0].length, lines[i+1]?.index).trim();
    turns.push({ at, sent, number:number || writer, message });
  }
  return { key:JSON.stringify([row.source, thread]), turns };
}

function stamp(at, zone) {
  const time = new Intl.DateTimeFormat('en-US', { timeZone:zone || 'UTC', hour:'numeric', minute:'2-digit' })
    .format(at).replace(/[\u202f\u00a0]/g, ' ');
  return longDay(localDay(at, zone)) + ' at ' + time + (zone ? '' : ' UTC');
}
const latest = (a, b) => b.at - a.at;

// Only the display copies are masked. Keep ids, dates and the authorized
// original for matching, and never use a suffix as the thread identity.
const phoneKey = number => number.replace(/[ ().-]/g, '');
const mask = (value, numbers) => value.replace(/(?<!\d)\+?\d{7,15}\b/g, n =>
  numbers.has(n) || n.startsWith('+') ? '•'.repeat(n.length - 4) + n.slice(-4) : n);
export function textDisplayRows(calls, rows) {
  if (!calls?.request.review) return rows;
  return rows.map(row => {
    const chat = ['imessage', 'sms'].includes(row.platform);
    if (!chat && !['contact','contacts'].includes(row.category)) return row;
    const numbers = new Set();
    for (const [, list] of (row.snippet || '').matchAll(/^(?:Conversation|Participants|Phone|Mobile): (.+)$/gmi))
      for (const item of list.split(', ')) numbers.add(phoneKey(item));
    // A repaired session keeps its original body. A bare phone may therefore
    // appear only in the participant list just before the date in its title.
    if (chat && / · \d{4}-\d\d-\d\d$/.test(row.title || '')) {
      const people = row.title.split(' · ').at(-2).replace(/ and \d+ more$/, '');
      for (const name of people.split(', ')) if (/^\d{7,15}$/.test(name)) numbers.add(name);
    }
    const display = value => mask(value || '', numbers);
    return { ...row, title:display(row.title), snippet:display(row.snippet),
      ...(chat ? { uri:null } : {}),
      ...(row.retrieval_excerpts ? { retrieval_excerpts:row.retrieval_excerpts.map(display) } : {}) };
  });
}

// A sender, attendee or labelled contact can suggest a full name. A
// mention in a quoted email or in the body of a meeting cannot.
function knownPeople(rows, word, numbers) {
  const clues = new Set();
  for (const row of rows) {
    if (!row.read_complete || !row.text_reliable) continue;
    const head = row.snippet.replace(/^\[[^\n]*\]\n\n/, '').split(/\n\n/, 1)[0];
    const add = (label, source, phone) => {
      const name = label?.replace(/\s*<[^<>]*>\s*$/, '').replace(/^"|"$/g, '').trim();
      if (!name || !/^[\p{L}\p{M}'’-]+(?: [\p{L}\p{M}'’-]+){0,3}$/u.test(name) || name.length > 60 ||
          nameWords(name)[0] !== word) return;
      const same = phone && numbers.has(phoneKey(phone));
      clues.add('"' + name + '" in ' + source + (same ? ' with the number ending ' + phoneKey(phone).slice(-4) : ''));
    };
    if (row.category === 'calendar' || row.source_kind === 'calendar') {
      for (const [, list] of head.matchAll(/^(?:Attendees|Organizer): (.+)$/gm))
        for (const name of list.split(', ')) add(name, 'your calendar');
    } else if (['contact','contacts'].includes(row.category) || row.source_kind === 'contacts') {
      const number = /^(?:Phone|Mobile): ([+\d ().-]+)$/im.exec(head)?.[1];
      add(/^(?:Name|Contact): (.+)$/im.exec(head)?.[1], 'your saved contacts', number);
    } else if (['gmail','imap','microsoft'].includes(row.source_kind) || row.category === 'email') {
      add(mailFrom(row), 'your mail');
    }
  }
  return [...clues].slice(0, 4);
}

function unnamedNote(request, zone, rows, incoming) {
  const word = request.people[0].words[0], name = word[0].toUpperCase() + word.slice(1);
  const latestByNumber = new Map();
  for (const turn of incoming.sort(latest)) {
    const key = phoneKey(turn.number);
    if (!latestByNumber.has(key)) latestByNumber.set(key, turn);
  }
  const shown = [...latestByNumber.values()].slice(0, 3);
  const lines = [];
  if (shown.length) {
    lines.push('Your saved text conversations include these recent messages from unnamed numbers.');
    for (const { number, at, message } of shown) {
      const plain = mask(message, latestByNumber).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').replace(/["“”]/g, "'").trim();
      const preview = plain.length > 100 ? plain.slice(0, 99) + '…' : plain;
      lines.push('Number ending ' + number.slice(-4) + ' on ' + stamp(at, zone) + ' wrote "' + preview + '"');
    }
  }
  lines.push('I found no saved text with ' + name + ' as the sender among those I checked.');
  const clues = knownPeople(rows, word, latestByNumber);
  if (clues.length) lines.push('I also found ' + clues.join(', ') + '. A name alone can’t confirm who texted you.');
  if (request.incompleteNames) lines.push('I couldn’t finish checking other saved records for that name.');
  const endings = [...latestByNumber.keys()].map(number => number.slice(-4));
  const unique = shown.find(turn => endings.indexOf(turn.number.slice(-4)) === endings.lastIndexOf(turn.number.slice(-4)));
  if (unique) lines.push('If you recognize it, say "The number ending ' + unique.number.slice(-4) + ' is ' + name + '."');
  else if (shown.length) lines.push('Those numbers share the same ending. Tell me which dated text is from ' + name + '.');
  else lines.push('Try the last four digits or a few words from the text.');
  return { text:lines.join(' '), calls:[] };
}

export function textReviewNote({ request, zone, now, owner }, rows) {
  const threads = new Map();
  let unclear = false;
  for (const row of rows) {
    if (!['imessage', 'sms'].includes(row.platform)) continue;
    const saved = session(row, owner, now, request.review === 'unnamed');
    if (!saved) { unclear = true; continue; }
    if (!threads.has(saved.key)) threads.set(saved.key, []);
    threads.get(saved.key).push(...saved.turns);
  }
  const inRange = turn => !request.days || (localDay(turn.at, zone) >= request.days.start && localDay(turn.at, zone) <= request.days.end);
  if (request.review === 'unnamed') {
    return unnamedNote(request, zone, rows, [...threads.values()].flat().filter(turn => !turn.sent && inRange(turn)));
  }
  const pending = [], answered = [];
  for (const turns of threads.values()) {
    turns.sort(latest);
    const incoming = turns.find(turn => !turn.sent && inRange(turn));
    if (!incoming) continue;
    const reply = turns.find(turn => turn.sent);
    if (reply?.at === incoming.at) { unclear = true; continue; }
    if (reply?.at > incoming.at) answered.push(reply);
    else pending.push(incoming);
  }
  const describe = list => list.sort(latest).slice(0, 5)
    .map(turn => 'ending ' + turn.number.slice(-4) + ' on ' + stamp(turn.at, zone)).join(', ');
  const lines = [];
  if (pending.length) lines.push('Your saved text conversations show no later reply from you to ' +
    (pending.length === 1 ? 'the text from the number ' : 'texts from numbers ') + describe(pending) + '.');
  if (answered.length) lines.push((lines.length ? 'You wrote back to ' : 'Your saved text conversations show you wrote back to ') +
    (answered.length === 1 ? 'the number ' : 'numbers ') + describe(answered) + '.');
  if (pending.length > 5) lines.push('I listed the five newest texts with no visible reply.');
  if (answered.length > 5) lines.push('I listed the five newest replies.');
  if (unclear) lines.push(lines.length ? 'I could not link some texts to a direct conversation.'
    : 'Your saved text conversations include texts I could not link to a direct conversation.');
  if (!lines.length) return null;
  lines.push('This covers only the texts I could check here. A later reply may be missing.');
  return { text:lines.join(' '), calls:[] };
}
