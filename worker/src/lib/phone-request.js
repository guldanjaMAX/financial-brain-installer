// Recognize everyday requests about the Brain itself ("is everything loaded",
// "update my brain") so they do not end as a search through documents. Only a
// short, whole sentence counts. Everything else returns null and keeps going to
// the ordinary document and money tools.
import { moneyQuestionHandoff } from './money-handoff.js';
import { isMonthlyReportQuestion } from './monthly-report-contract.js';

const microsoft = name => source => source.kind === 'microsoft' && source.name !== name;
const kinds = (...list) => source => list.includes(source.kind);
// `part`: a connection of this kind does not prove that this part is in it.
// `files`: the owner can also have loaded these as a folder, without a connection.
const SERVICES = [
  { label: 'Gmail', words: 'gmail|g mail|google mail', has: kinds('gmail') },
  { label: 'Google Drive', words: 'google drive|g drive|gdrive|drive', has: kinds('drive'), files: true },
  { label: 'Google Calendar', words: 'google calendar|gcal', has: kinds('calendar') },
  { label: 'Google', words: 'google', has: kinds('gmail', 'drive', 'calendar') },
  { label: 'Outlook', words: '(?:microsoft )?outlook(?: 365)?|hotmail|microsoft(?: 365)?|office 365|exchange', has: kinds('microsoft') },
  { label: 'OneDrive', words: 'one drive|onedrive|sharepoint', has: kinds('microsoft'), part: true, files: true },
  { label: 'bank', words: 'credit cards?|cards?|amex|american express|chase|wells fargo|bank of america|capital one|citi(?:bank)?|discover|us bank',
    has: () => false, bank: true, ask: false },
  { label: 'bank', words: 'bank accounts?|bank feeds?|(?:bank )?transactions|checking accounts?|savings accounts?|banks?', has: () => false, bank: true },
  { label: 'email', words: 'e ?mails?|mail|inbox', has: source => kinds('gmail', 'imap')(source) || microsoft('outlook-calendar')(source) },
  { label: 'calendar', words: 'calendars?', has: source => source.kind === 'calendar' || microsoft('outlook')(source) },
  { label: 'files', words: 'files|documents', has: kinds('drive', 'dropbox', 'box', 'upload'), part: true, add: false },
  { label: 'Messages', words: 'texts|text messages|i ?messages|messages', has: kinds('imessage', 'whatsapp') },
  { label: 'WhatsApp', words: 'whats ?app', has: kinds('whatsapp') },
  { label: 'Dropbox', words: 'drop ?box', has: kinds('dropbox'), files: true },
  { label: 'QuickBooks', words: 'quick ?books|qbo', has: kinds('quickbooks') },
  { label: 'Zoom', words: 'zoom', has: kinds('zoom') },
  { label: 'Slack', words: 'slack', has: kinds('slack') },
  { label: 'Notion', words: 'notion', has: kinds('notion') },
  { label: 'HubSpot', words: 'hub ?spot', has: kinds('hubspot') },
];
// In the patterns below one service is one capital letter: "my outlook" is "my E".
// With all their names in every pattern, the first question took 0.4 seconds more.
const sign = service => String.fromCharCode(65 + SERVICES.indexOf(service));
const signsOf = list => `[${list.map(sign).join('')}]`;
const NAMES = new RegExp(`\\b(?:${SERVICES.map(service => `(${service.words})`).join('|')})\\b`, 'g');
const withSigns = text => text.replace(NAMES, (...found) => sign(SERVICES[found.slice(1).findIndex(Boolean)]));
const serviceOf = letter => SERVICES[letter.charCodeAt(0) - 65];
export const phoneService = words => {
  const said = withSigns(plainWords(words).replace(/^(?:my|our|the|a|an|another|new) /, ''));
  return /^[A-Z](?: accounts?| connections?| sources?)?$/.test(said) ? serviceOf(said) : null;
};

// ---- Plain words, with small typing slips repaired ----
const VOCABULARY = new Set(('update updated updates updating upgrade version versions latest newest financial brain everything loaded loading ' +
  'anything something missing current synced syncing refresh refreshed connect connected reconnect connection connections outlook gmail google drive ' +
  'calendar microsoft onedrive dropbox quickbooks account accounts email emails report reports saved monthly upload folder files ' +
  'document documents photo photos status working stuck broken bank banks mail file data sync load records sources transactions complete finished').split(' '));
// One slip of the finger: two swapped letters, or a wrong, missing or extra one.
function oneSlip(a, b) {
  if (a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2)) return true;
  // In a short word another letter makes another word: "mall" is not "mail".
  return Math.min(a.length, b.length) > 4 && (a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i + 1));
}
function plainWords(value) {
  return String(value ?? '').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f'’‘]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/\bup ?(?:to|2) ?date\b/g, 'up to date').replace(/^up date\b/, 'update').replace(/\bre connect/g, 'reconnect').replace(/\bre run\b/g, 'rerun')
    // Brian is also a person. Only "my brian" can be a slip for "my brain".
    .replace(/\b(my|our|the|your) brian\b/g, '$1 brain').replace(/^(update|upgrade) brian$/, '$1 brain')
    .split(' ').map(word => word.length < 4 || VOCABULARY.has(word) || word === 'brian' ? word
      : [...VOCABULARY].find(known => oneSlip(word, known)) || word).join(' ');
}
// The longest first, so "do you know if" is not cut after "do you know".
const LEAD = new RegExp(`^(?:(?:${('hey|hi|hello|ok|okay|so|and|claude|please|pls|plz|kindly|just|quickly|can you|could you|would you|will you|can i|could i|' +
  'can we|should i|should we|how do i|how do we|how can i|how can we|how would i|how to|i want to|i want you to|i need to|i need you to|i would like to|i would like you to|' +
  'id like to|id like you to|want to|help me|lets|let us|go ahead and|try to|do you know|do you know if|do you know of|tell me|tell me if|let me know if|' +
  'check if|check whether|check that|see if|make sure|is it possible to').split('|').sort((a, b) => b.length - a.length).join('|')}) )+`);
const TAIL = /(?: (?:please|pls|plz|now|right now|yet|today|again|so far|last night|this morning|for me|thanks|thank you|claude|asap|real quick|from here|from my phone|on my phone|automatically))+$/;

// ---- The pieces of a request ----
const BRAIN = '(?:(?:my|our|the|your|this) )?(?:financial )?brain';
const PLACE = `(?: (?:in|into|to|from|with|on|for|of) ${BRAIN})?`;
const ASKED = SERVICES.filter(service => service.ask !== false);
const MINE = '(?:(?:all |any )?(?:of )?(?:my|our|the) )?(?:new |latest |newest )?';
const labelled = (...labels) => signsOf(ASKED.filter(service => labels.includes(service.label)));
const PART = `(?: data| records| feeds?| accounts?| connection| sync| ${labelled('bank', 'Messages', 'email', 'calendar')})?`;
const named = list => `${MINE}(?<service>${signsOf(list)})${PART}`;
// Two names ("my email and calendar") carry no single name, so all are shown.
const pair = list => `${MINE}${signsOf(list)}(?: ${MINE}${signsOf(list)})*? (?:and|or) ${MINE}${signsOf(list)}${PART}`;
const STUFF = `(?:everything(?: (?:in|on) ${BRAIN})?|(?:all |any )?(?:of )?(?:my|our|the|your) (?:data|stuff|records|information|info|connections|accounts|apps|(?:data )?sources)|` +
  `all (?:my )?(?:data|connections|accounts|(?:data )?sources)|(?:each|every) (?:sources?|connections?|accounts?|app)|${BRAIN}|${pair(ASKED)})`;
const SUBJECT = `(?:${STUFF}|${named(ASKED)})`;
const ADDED = SERVICES.filter(service => service.add !== false);
const TO_ADD = signsOf(ADDED);
const FILL = '(?:been |be |get |gotten |all |still |fully |completely |finished |done |now |not )*';
const DONE = '(?:loaded|loading|up to date|synced|syncing|connected|refreshed|updated|imported|working)';
const LOADED = `(?:${DONE}|current|caught up|in|load|load in|sync|update|updating|refresh|refreshing|come in|coming in|work)`;
const STATE = `${FILL}${LOADED}(?: and ${LOADED})?${PLACE}`;
const STUCK = '(?:stuck|broken|out of date|left to load|failing|disconnected|signed out|logged out)';
const ONE_TROUBLE = `(?:${STUCK}|missing|wrong|outdated|behind|stale|incomplete)`;
const TROUBLE = `${ONE_TROUBLE}(?: (?:or |and )?${ONE_TROUBLE}){0,3}`;
const VERSION = '(?:new |newer |brain )*(?:updates?|versions?)';
const NAME_WORD = '(?!(?:on|about|for|from|of|to|and|that|which|with)\\b)[a-z0-9]+';
const REPORT_NAME = `(?<report>(?:${NAME_WORD} ){0,5}?`;
const FILE = '(?:[a-z0-9]+ )?(?:files?|pdfs?|documents?|docs?|photos?|pictures?|images?|scans?|spreadsheets?|excel|csv|statements?|receipts?|folders?|attachments?|letters?|contracts?|invoices?|bills?|papers?)';
const PUT = '(?:add|upload|save|load|import|put|store|attach|drop|include)';
const LINK = '(?:connect|reconnect|link|relink|hook up)';
const NOT_CHAT = '(?!claude|chat ?gpt|codex)';

const PATTERNS = [
  // A new version of the Brain.
  ['update', `(?:update|upgrade)(?: ${BRAIN})?(?: to (?:the )?(?:latest|newest|new) version)?|${BRAIN} (?:update|upgrade)|update (?:the )?(?:software|app|program|system)`],
  ['update', `(?:install|get|download|run|start|do) (?:the |an |my |any )?(?:latest |newest |new |brain )?(?:update|upgrade|version)${PLACE}`],
  // "Are there any updates?" alone is mostly about news.
  ['update', `(?:(?:is|are) there |any )(?:a |an |any )?${VERSION}(?: available| ready| to install| for ${BRAIN}| of ${BRAIN})`],
  ['update', `is there an? (?:new |newer |brain )*(?:update|version)|(?:check|look) for (?:a |an |any )?${VERSION}${PLACE}`],
  ['update', `(?:do i|does ${BRAIN}) need (?:to update(?: ${BRAIN})?|an? (?:update|upgrade)|updating)`],
  ['update', `(?:what|which) version (?:of ${BRAIN} )?(?:am i|are we|do i have|is ${BRAIN})(?: on| running| using)?`],
  ['update', `(?:whats |what is )?(?:(?:my|the) )?(?:brain version|version (?:of|on) ${BRAIN})|(?:my )?version`],
  ['update', `(?:am i|are we|is ${BRAIN}) (?:on|running|using) (?:the )?(?:latest|newest|current) (?:version|update)`],
  // New mail, files and bank rows, right now.
  ['load_now', `(?:sync|refresh|reload|load|import|bring in|update) ${SUBJECT}(?: in)?${PLACE}|sync|refresh`],
  // What is loaded, what is not, and since when.
  ['status', `(?:why )?(?:is|isnt|are|arent|was|were|did|didnt|does|doesnt|has|hasnt|have|havent|wont) (?:it|${SUBJECT}) (?:${STATE}|${TROUBLE})`],
  ['status', `(?:why )?${SUBJECT} (?:is|isnt|are|arent|didnt|doesnt|does|did|has|hasnt|have|havent|wont|will|stopped|got|looks|seems) (?:${STATE}|${TROUBLE})`],
  ['status', `(?:everything|all) ${DONE}|(?:are you|are we|am i) (?:all )?(?:loaded|up to date|synced|caught up)`],
  ['status', `(?:is|are|has|have) ${STUFF} (?:all )?(?:done|complete|completed|finished|ready|running|online|on|ok|okay|good|fine|healthy|there|in there)`],
  ['status', `(?:is |are )?(?:there )?(?:anything|something|(?:what|which) (?:connections|accounts|apps|(?:data )?sources) (?:is|are)) (?:is |else |still |not )*(?:${TROUBLE}|${LOADED})${PLACE}`],
  // "What is missing?" alone is mostly about a document.
  ['status', `(?:what|whats|what is|what isnt) (?:is |else |still |not )*(?:(?:${DONE}|${STUCK})${PLACE}|(?:${TROUBLE}|in) (?:in |from |with |on )?(?:${BRAIN}|(?:my|our) data))`],
  ['status', `how (?:much|many)(?: of)? ${SUBJECT} (?:is|are|has|have|did|do i have) ${STATE}|when will (?:it|${SUBJECT}) ${STATE}`],
  ['status', `(?:when will ${SUBJECT} ${FILL}|how long until ${SUBJECT} (?:is |are ))(?:loaded|done|finished|ready|complete)(?: loading| syncing)?`],
  ['status', `(?:(?:(?:is|are) there |any |do i have )(?:a |an |any )?(?:problems?|issues?|errors?|trouble) with|(?:whats|what is) wrong with|fix|repair) ${SUBJECT}`],
  ['status', `(?:when|what time|what day) (?:did|was|were|is|has) (?:the last time )?(?:you|it|${SUBJECT}) (?:last |been |most recently |recently )*(?:${LOADED}|check|checked|run)(?: last)?${PLACE}`],
  ['status', `when did you last (?:check|load|get|read|see|sync|update|refresh) ${SUBJECT}`],
  // A card or bank by name can be a money question. Its last update cannot.
  ['status', `when (?:did|was|were) ${named(SERVICES)} last (?:updated?|sync|synced|load|loaded|refresh|refreshed)`],
  ['status', `(?:when (?:was|is) )?(?:(?:the|my) )?(?:last|latest|most recent) (?:${named(SERVICES)} )?(?:daily )?(?:update|sync|refresh|load|import)(?: time| date)?${PLACE}`],
  ['status', `how (?:fresh|current|recent|up to date|far behind) (?:is|are) (?:you|${SUBJECT})|how old is (?:my|our|the) data`],
  ['status', `(?:how is|hows) (?:the |my )?(?:loading|load|sync|syncing|import|refresh) (?:going|doing|coming|coming along)`],
  ['status', `status|(?:whats |what is )?(?:(?:the|my|our) )?(?:current |latest )?(?:brain|system|sync|loading|connections?|data) (?:status|progress|health|health check|checkup)|${named(SERVICES)} status`],
  ['status', `(?:whats |what is |run |do )?(?:(?:the|a|my) )?(?:current |latest )?(?:status|health|health check|checkup) (?:of|on|for) ${SUBJECT}`],
  ['status', `(?:check|check on|check up on|test|how is|hows) (?:${BRAIN}|(?:my |the )?(?:connections|sources|data))(?: doing| going| looking| status| health)?`],
  ['status', `(?:what|which) (?:(?:things|apps|services|programs|email accounts) )?(?:are |do i have |do we have |have i )?(?:connected|hooked up|linked|synced)${PLACE}`],
  ['status', `did (?:the |my |last nights |todays |yesterdays |this mornings )*(?:daily |nightly |morning |overnight )*(?:update|refresh|load|sync|import) (?:run|work|finish|complete|happen|go through|go ok)(?: last night| this morning| ok| yesterday)?`],
  ['status', `(?:(?:do|did) you (?:have|get|load|see|have access to)|are you connected to|can you (?:see|access)) ${SUBJECT}|what (?:do you have access to|are you connected to|can you access|can you see)`],
  // Something new, or something that needs a new sign-in.
  ['connect', `(?:${LINK}|set up|setup|add|integrate|turn on|enable|sign (?:back )?in ?to|log (?:back )?in ?to|login to) (?:(?:to|with|my|our|the|a|an|another|new|more|your|work|personal|business|company|second|other) )*` +
    `(?<service>${TO_ADD})(?: accounts?| ${labelled('email', 'calendar')}| connections?| sources?| feed)?${PLACE}(?: too| as well)?`],
  ['connect', `(?:${LINK}|set up|setup|add) ${pair(ADDED)}${PLACE}`],
  ['connect', `(?:i )?(?:need|want) (?:my |our )?(?<service>${TO_ADD})(?: accounts?| ${labelled('email', 'calendar')})? (?:connected|added|hooked up|set up|synced|linked)${PLACE}`],
  ['connect', `${LINK} (?:my |our |the )?${NOT_CHAT}(?<other>${NAME_WORD}(?: ${NAME_WORD}){0,3}?)(?: accounts?)? (?:to|with|into) ${BRAIN}`],
  ['connect', `${LINK} (?:my|our) ${NOT_CHAT}(?<other>${NAME_WORD}(?: ${NAME_WORD}){0,2}?)(?: accounts?)?`],
  ['connect', '(?:connect|add) (?:(?:a|an|another|new|more|something|my) )*(?:accounts?|connections?|sources?|new|something)'],
  ['other', `(?:disconnect|unlink|unhook|log ?out of|sign out of) (?:my |our |the )?${TO_ADD}(?: accounts?| connection)?(?: from ${BRAIN})?`],
  // A file. "Save this to my brain" without a file is a note and is not caught.
  ['add_file', `${PUT} (?:(?:this|these|that|those|the attached|attached|new) )+${FILE}(?: (?:in|into|to|on) (?:here|there|it|${BRAIN}))?`],
  ['add_file', `${PUT} (?:(?:a|an|the|my|some|more|new|another|attached) )*${FILE} (?:in|into|to) (?:here|${BRAIN})`],
  ['add_file', '(?:add|upload) (?:(?:a|an|some|more|new|another|my|attached|the attached) )*(?:files?|pdfs?|documents?|photos?|folders?|attachments?)'],
  ['add_file', `(?:upload|load|import) (?:this|these|that|it)(?: in)?${PLACE}`],
  // Saved reports.
  ['run_report', `(?:run|rerun) (?:(?:my|our|the|a) )?(?:saved )?${REPORT_NAME}reports?)`],
  ['run_report', '(?:run|rerun) (?:(?:my|our|the|a) )?(?<report>pfs|personal financial statement)(?: (?:for|as of|through) [a-z0-9 ]{2,24})?'],
  ['run_report', '(?:run|rerun) (?:(?:my|our|the|a) )?(?<report>p l|pnl|profit and loss)(?: statement)?'],
  ['list_reports', '(?:what|which) (?:saved )?reports (?:do i have|do we have|are saved|are there|can you run|can i run|have i saved|did i save)(?: saved)?|do i have (?:any )?(?:saved )?reports'],
  ['list_reports', '(?:list|show|show me|see) (?:all )?(?:(?:of )?(?:my|our|the) )?(?:saved )?reports|(?:my )?(?:saved )?reports'],
  ['save_report', `(?:save|keep) (?:this|that|it) as (?:(?:a|an|my|the|our) )?(?:saved )?${REPORT_NAME}report)`],
  ['help', `(?:i need |get )?help(?: me)?(?: with)? ${BRAIN}`],
].map(([about, source]) => ({ about, pattern: new RegExp(`^(?:${source})$`), source, signs: /\[[A-Z]+\]/.test(source), free: source.includes('[a-z0-9') }));
// A pattern that is not `free` has only these words. A sentence with one more word,
// such as a person or a street, is about something else, and none of them is tried.
// Write each word out above: only an optional last letter or blank is read here.
const WORDS = new Set([...SERVICES.map(sign), ...PATTERNS.filter(({ free }) => !free).flatMap(({ source }) => [source, source.replaceAll(' ?', '')])
  .flatMap(source => source.match(/[a-z0-9]+\??/g)).flatMap(word => word.endsWith('?') ? [word.slice(0, -1), word.slice(0, -2)] : word)]);

/** The owner's request as { about, name }, or null when it is an ordinary question. */
export function phoneRequest(question) {
  const typed = String(question ?? '').trim();
  if (!typed || typed.length > 120 || isMonthlyReportQuestion(typed)) return null;
  // "Is anything stuck? When did each source last update?" is one check of everything.
  const parts = typed.split(/[?!;\n]+|\.(?=\s|$)/).filter(part => /\w/.test(part));
  if (parts.length > 1) return parts.every(part => oneRequest(part)?.about === 'status') ? { about: 'status' } : null;
  return oneRequest(typed);
}

function oneRequest(typed) {
  const asked = plainWords(typed), short = asked.replace(TAIL, '');
  const ways = [...new Set([short.replace(LEAD, ''), short, asked])].map(text => ({ text, signs: withSigns(text) }));
  for (const way of ways) way.known = way.signs.split(' ').every(word => WORDS.has(word));
  for (const { about, pattern, signs, free } of PATTERNS) {
    let found = null;
    for (const way of ways) if (!found && (free || way.known)) found = pattern.exec(signs ? way.signs : way.text);
    if (!found) continue;
    // The phone can already work out "run my cash flow". The money tools keep it.
    if (about === 'run_report' && moneyQuestionHandoff(typed)) return null;
    const { service, other, report } = found.groups || {};
    // Show a name the way the owner wrote it, such as "PFS" or "P&L".
    const own = report || other;
    const name = service ? serviceOf(service).label : own && (typed.match(new RegExp(own.split(' ').join('[^a-z0-9]+'), 'i'))?.[0] || own);
    return { about, ...(name ? { name } : {}) };
  }
  return null;
}
