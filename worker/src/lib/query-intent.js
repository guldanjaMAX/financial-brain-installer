/**
 * Deterministic query intent used by both ranking and citation verification.
 *
 * Recency is not relevance. It becomes a ranking signal only when the question
 * explicitly asks about the present and a candidate is tied to a named entity
 * in that question. This deliberately avoids a global "newest wins" rule.
 */

const STRONG_CURRENT_INTENT =
  /\b(?:current(?:ly)?|latest|newest|most recent|right now|today|now)\b|\bwhat(?:'s| is) going on\b/i;
const STILL_INTENT = /\bstill\b/i;
// Present tense can ask for current state without saying "current". Keep the
// shapes narrow and claim-specific so a generic "is this useful" question does
// not turn recency into a global ranking signal.
const PRESENT_RELATIONSHIP_INTENT =
  /\b(?:is|are)\s+[a-z0-9][^?\n]{0,80}?\s+(?:still\s+)?(?:(?:an?|my|our)\s+)?(?:active\s+)?(?:clients?|customers?|members?|patients?|employees?|tenants?|vendors?|partners?)\s*\??(?:$|\n)|\bwho\s+(?:is|are)\s+(?:my|our)\s+(?:active\s+)?(?:clients?|customers?|members?|patients?|employees?|tenants?|vendors?|partners?)\b/i;
const PRESENT_OWNER_FACT_INTENT =
  /\bwhat(?:'s| is)\s+(?:my|our)\s+(?:(?:current|mailing|home|business|primary)\s+)*(?:address|phone(?:\s+number)?|mobile(?:\s+number)?|email(?:\s+address)?)\b/i;
const HISTORICAL_STATE_ANCHOR =
  /\b(?:ever|formerly|once|previously|used to)\b|\b(?:former|past|previous)\s+(?:client|customer|member|patient|employee|tenant|vendor|partner|address|phone|email)\b/i;
const HISTORICAL_ANCHOR =
  /\b(?:yesterday|last\s+(?:week|month|quarter|year)|at that time|then)\b|\b(?:back in|during|as (?:of|at)|in|on|before|through|by|until|prior to)\s+(?:the\s+(?:end|start|beginning)\s+of\s+)?(?:(?:q[1-4](?:\s+of)?\s+)?(?:19|20)\d{2}\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?(?:,?\s+(?:19|20)\d{2})?\b|(?:\d{1,2}[/-]){2}\d{2,4}\b)/i;

const ENTITY_WORDS_TO_IGNORE = new Set([
  "a", "about", "account", "am", "an", "and", "are", "as", "at", "be", "billing", "but",
  "can", "check", "client", "could", "current", "currently", "did", "do", "does", "find", "for", "give",
  "from", "going", "had", "has", "have", "how", "i", "in", "invoice", "is", "it", "latest", "newest",
  "me", "mine", "most", "my", "now", "of", "on", "or", "our", "ours", "owner", "payment",
  "look", "please", "pull", "recent", "regarding", "review", "right", "see", "should", "show", "status", "still", "summarize", "tell", "the", "their", "them", "they", "this", "to", "today",
  "update", "us", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will",
  "with", "would", "you", "your",
]);

const ENTITY_CONTEXT_WORDS = new Set(["about", "for", "of", "on", "regarding", "with"]);
const ENTITY_CONTEXT_LEADING_FILLER = new Set([
  "a", "an", "account", "client", "customer", "my", "our", "status", "the", "their",
]);
const OWNER_PRONOUN = /\b(?:i|me|mine|my|our|ours|us|we)\b/i;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** UTC day bounds for verification, never hidden retrieval filters. The owner
 * timezone is unavailable here. Include each boundary day in a rolling window
 * and use an exclusive upper bound so dated records have unambiguous membership.
 * Calendar months clamp to their last day instead of Date's rollover behavior.
 */
export function queryTimeWindow(query, { now = Date.now() } = {}) {
  if (!Number.isFinite(now)) return null;
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) return null;
  // Strip scalar/identifier positions before looking for temporal expressions.
  const text = String(query || "")
    .replace(/\b(?:card|account|invoice|order|reference)\s*(?:(?:number|ending(?: in)?|ends in|no\.)\s*|#\s*)?[\w*-]*\d[\w*-]*/gi, " ")
    .replace(/(?:[xX•*]+)\s*\d+\b/g, " ")
    .replace(/(?:[$€£¥]\s*|\b(?:USD|EUR|GBP|CAD|AUD|JPY)\s+)[-+−]?[\d,]+(?:\.\d+)?/gi, " ")
    .replace(/\b\d[\d,]*(?:\.\d+)?\s*(?:dollars?|euros?|pounds?|cents?|items?|rows?|transactions?|payments?|charges?|%)/gi, " ");
  const year = date.getUTCFullYear(), month = date.getUTCMonth(), day = date.getUTCDate();
  const today = Date.UTC(year, month, day), dayMs = 86400000;
  const window = (start, end) => Number.isFinite(start) && Number.isFinite(end) && start < end
    ? { start, end } : null;
  const rolling = /\b(last|past|next)\s+([1-9]\d*)\s+(days?|weeks?|months?)\b/i.exec(text);
  if (rolling) {
    const [, direction, countText, unit] = rolling;
    const count = Number(countText);
    if (!Number.isSafeInteger(count) || count > 36600) return null;
    if (direction.toLowerCase() === "next") {
      return /^day/i.test(unit) ? window(today, today + (count + 1) * dayMs) : null;
    }
    if (/^month/i.test(unit)) {
      const first = new Date(Date.UTC(year, month - count, 1));
      const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
      return window(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, lastDay)), today + dayMs);
    }
    return window(today - count * (/^week/i.test(unit) ? 7 : 1) * dayMs, today + dayMs);
  }
  if (/\b(?:so far\s+this year|year[ -]to[ -]date)\b/i.test(text)) return window(Date.UTC(year, 0, 1), today + dayMs);
  if (/\bso far\s+this month\b/i.test(text)) return window(Date.UTC(year, month, 1), today + dayMs);
  if (/\bthis quarter\b/i.test(text)) {
    const quarter = Math.floor(month / 3) * 3;
    return window(Date.UTC(year, quarter, 1), Date.UTC(year, quarter + 3, 1));
  }
  const quarter = /\bq([1-4])\s+((?:19|20)\d{2})\b/i.exec(text);
  if (quarter) return window(Date.UTC(Number(quarter[2]), (Number(quarter[1]) - 1) * 3, 1), Date.UTC(Number(quarter[2]), Number(quarter[1]) * 3, 1));
  // An invalid quarter must not fall through to the broader year interpretation.
  if (/\bq\d\b/i.test(text)) return null;
  const years = [...text.matchAll(/(?<![\d.,])\b(?:19|20)\d{2}\b(?![\d,]|\.\d)/g)].filter(match => {
    const before = text.slice(0, match.index), after = text.slice(match.index + 4);
    return /\b(?:in|during|for|year|from|since|through|until|before|after|of)\s*$|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{1,2},?)?\s*$/i.test(before) ||
      /^-\d{2}-\d{2}\b/.test(after) || /^\s*(?:(?:tax|financial|calendar|fiscal)\s+year|statements?|records?)\b/i.test(after) ||
      !before.trim() && !after.trim();
  });
  if (years.length === 1) return window(Date.UTC(Number(years[0][0]), 0, 1), Date.UTC(Number(years[0][0]) + 1, 0, 1));
  return null;
}

const retrievalTimeZone = (value) => {
  const candidate = String(value || "").trim();
  if (!candidate) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return "UTC";
  }
};

const zonedParts = (instant, timeZone) => Object.fromEntries(
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant))
    .filter((part) => part.type !== "literal")
    .map((part) => [part.type, Number(part.value)]),
);

const localMidnight = ({ year, month, day }, timeZone) => {
  const target = Date.UTC(year, month - 1, day);
  let instant = target;
  // The offset can change between the first guess and the requested local day.
  // Re-reading the zone after each adjustment handles both ordinary offsets and
  // midnight-adjacent daylight-saving transitions without a timezone library.
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = zonedParts(instant, timeZone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const adjustment = target - represented;
    if (adjustment === 0) return instant;
    instant += adjustment;
  }
  return instant;
};

const calendarDay = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
};

const shiftCalendarMonths = ({ year, month, day }, amount) => {
  const target = new Date(Date.UTC(year, month - 1 + amount, 1));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return { year: targetYear, month: targetMonth, day: Math.min(day, lastDay) };
};

/**
 * A deliberately narrower window than queryTimeWindow. Retrieval may discard
 * evidence, so only explicit nearby calendar phrases are safe here. Tax years,
 * quarters, and future ranges remain verification context rather than filters.
 */
export function retrievalTimeWindow(query, { now = Date.now(), timeZone = "UTC" } = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) return null;
  const zone = retrievalTimeZone(timeZone);
  const current = zonedParts(now, zone);
  const today = { year: current.year, month: current.month, day: current.day };
  const text = String(query || "")
    .replace(/\b(?:card|account|invoice|order|reference)\s*(?:(?:number|ending(?: in)?|ends in|no\.)\s*|#\s*)?[\w*-]*\d[\w*-]*/gi, " ")
    .replace(/(?:[xX•*]+)\s*\d+\b/g, " ")
    .replace(/(?:[$€£¥]\s*|\b(?:USD|EUR|GBP|CAD|AUD|JPY)\s+)[-+−]?[\d,]+(?:\.\d+)?/gi, " ")
    .replace(/\b\d[\d,]*(?:\.\d+)?\s*(?:dollars?|euros?|pounds?|cents?|items?|rows?|transactions?|payments?|charges?|%)/gi, " ");
  if (/\b(?:next\s+[1-9]\d*\s+(?:days?|weeks?|months?)|this quarter|last quarter)\b/i.test(text) ||
      /\b(?:19|20)\d{2}\b/.test(text)) return null;

  let startDay = null;
  let endDay = null;
  const rolling = /\b(?:last|past)\s+([1-9]\d*)\s+(days?|weeks?|months?)\b/i.exec(text);
  if (rolling) {
    const count = Number(rolling[1]);
    if (!Number.isSafeInteger(count) || count > 36600) return null;
    startDay = /^month/i.test(rolling[2])
      ? shiftCalendarMonths(today, -count)
      : calendarDay(today.year, today.month, today.day - count * (/^week/i.test(rolling[2]) ? 7 : 1));
    endDay = calendarDay(today.year, today.month, today.day + 1);
  } else if (/\b(?:this|last)\s+week\b/i.test(text)) {
    const dayOfWeek = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
    const mondayOffset = (dayOfWeek + 6) % 7;
    const last = /\blast\s+week\b/i.test(text);
    startDay = calendarDay(today.year, today.month, today.day - mondayOffset - (last ? 7 : 0));
    endDay = calendarDay(startDay.year, startDay.month, startDay.day + 7);
  } else if (/\b(?:this|last)\s+month\b/i.test(text)) {
    const last = /\blast\s+month\b/i.test(text);
    startDay = shiftCalendarMonths({ ...today, day: 1 }, last ? -1 : 0);
    const both = /\b(?:this\s+month\s+(?:vs\.?|versus|with|and|to)\s+last\s+month|last\s+month\s+(?:vs\.?|versus|with|and|to)\s+this\s+month)\b/i.test(text);
    endDay = shiftCalendarMonths(startDay, both ? 2 : 1);
  } else if (/\b(?:today|yesterday)\b/i.test(text)) {
    // A comparison or open-ended range is not a single calendar day.
    if (/\b(?:after|before|since|through|until|tomorrow|prior to)\b/i.test(text) ||
        /\btoday\b/i.test(text) && /\byesterday\b/i.test(text)) return null;
    startDay = calendarDay(today.year, today.month, today.day - Number(/\byesterday\b/i.test(text)));
    endDay = calendarDay(startDay.year, startDay.month, startDay.day + 1);
  } else {
    return null;
  }

  const start = localMidnight(startDay, zone);
  const end = localMidnight(endDay, zone);
  return Number.isFinite(start) && Number.isFinite(end) && start < end
    ? { start, end, timeZone: zone }
    : null;
}

// Render known mail instants in the question's calendar. Keep the stored
// instant for ordering, and never shift a civil date or an unverified date.
export function questionMailDay(row, timeZone) {
  if (!timeZone || row?.date_reliable !== true || !["gmail_internal", "email_header", "imap_internaldate", "message_date_header", "mbox:date_header"].includes(row.date_source) ||
      typeof row.ts !== "string" || !RFC3339_INSTANT.test(row.ts)) return null;
  const instant = parseCanonicalEvidenceDate(row.ts);
  if (instant === null) return null;
  const { year, month, day } = zonedParts(instant, retrievalTimeZone(timeZone));
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

const validCalendarDay = (year, month, day) => {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
};

/**
 * Parse only the two date shapes accepted by the evidence contract: an ISO
 * calendar day or an RFC 3339 instant. Date.parse alone accepts ambiguous
 * locale dates and silently rolls dates such as February 30 into March.
 */
export function parseCanonicalEvidenceDate(value) {
  if (typeof value !== "string") return null;
  let match = ISO_DAY.exec(value);
  if (match) {
    const [, year, month, day] = match.map(Number);
    if (!validCalendarDay(year, month, day)) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  match = RFC3339_INSTANT.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, offsetHour, offsetMinute] = match;
  if (!validCalendarDay(Number(year), Number(month), Number(day)) ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 ||
      (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const normalizedTokens = (value) => String(value || "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .trim()
  .split(/\s+/)
  .filter(Boolean);

// Match a whole mail request. A topic, monetary question or a bare "message"
// still belongs to ordinary retrieval. Only the supported qualifiers can be
// proved by receipt order, inbox labels and the saved From header.
const MAIL_NUMBERS = {one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10};
const MAIL_MONTHS = 'january february march april may june july august september october november december'.split(' ');
const MAIL_WORDS = new Set(('any are arrive arrived can check could did do email emails fetch find for from get give gmail got gotten ' +
  'have i in inbox is it ive last latest list mail mailbox mails me message messages most my new newest of on please pull ' +
  'receive received recent recently saved show tell that the up was what whats which').split(' '));

export function newestMailRequest(query, {now = Date.now(), timeZone = 'UTC', source} = {}) {
  let text = String(query ?? '').trim().toLowerCase();
  if (!text || text.length > 200) return null;
  text = text.replace(/\s+/g,' ').replace(/[?.!]? cite (?:the message|it) by subject and date\.?$/, '')
    .replace(/['’]/g,'').replace(/\be[- ]mail/g,'email').replace(/[?.!,]+$/,'').replace(/, /g,' ')
    .replace(/\b(?:can|could) you /,'').replace(/\btodays\b/,'today');
  const channel = /^(?:email|mail|gmail)$/i.test(source);
  if (channel && /^(?:newest|latest|recent|today|this morning)$/.test(text)) text += ' email';
  if (channel && /^(?:emails?|mail|gmail)$/.test(text)) text = 'latest emails';
  if (!/\b(?:mails?|emails?|gmail|inbox|mailbox)\b/.test(text) ||
      !/\b(?:newest|latest|last|recent|recently|today|this morning|any new)\b/.test(text)) return null;
  let range = null;
  const when = /\b(today|this morning)\b/.exec(text);
  const month = /\b(?:in )?([a-z]+)(?: (20\d\d))?$/.exec(text);
  const index = month ? MAIL_MONTHS.findIndex(name => name === month[1] || name.slice(0,3) === month[1]) : -1;
  if (when || (index >= 0 && !text.endsWith('from '+month[0]))) {
    const zone = retrievalTimeZone(timeZone), local = zonedParts(now,zone);
    if (when) {
      const end = localMidnight(calendarDay(local.year, local.month, local.day+1),zone);
      range = {start:localMidnight(local,zone),end:when[0]==='today' ? end : end-12*3600000,label:when[0]};
      text = text.replace(when[0],'');
    } else {
      const year = Number(month[2] || local.year);
      range = {start:localMidnight(calendarDay(year,index+1,1),zone),end:localMidnight(calendarDay(year,index+2,1),zone),
        label:'in '+MAIL_MONTHS[index]+' '+year};
      text = text.slice(0,month.index);
    }
  }
  text = text.trim();
  const from = /\bfrom (?!my gmail\b|gmail\b|the |an? |me\b|last |yesterday\b)([\p{L}\d@._+-]+(?: [\p{L}\d._+-]+){0,4})$/u.exec(text);
  if (from && /\b(?:about|regarding|with|for|on|in|before|after|since|containing|sent|invoice|spend|paid|to)\b/.test(from[1])) return null;
  if (from) text = text.slice(0,from.index).trim();
  const words = text.split(/\s+/);
  const counts = words.filter(word=>Object.hasOwn(MAIL_NUMBERS,word) || /^(?:[1-9]|1[012])$/.test(word));
  if (counts.length>1 || !words.every(word=>MAIL_WORDS.has(word) || counts.includes(word)) ||
      !/\b(?:mails?|emails?|gmail|inbox|mailbox)\b/.test(text)) return null;
  const count = MAIL_NUMBERS[counts[0]] || Number(counts[0]) || (/\b(?:emails|messages|mails)\b/.test(text) ? 5 : 1);
  return {gmail:words.includes('gmail'),count,range,sender:from?.[1] || null};
}

export function isNewestGmailQuestion(query) {
  return newestMailRequest(query)?.gmail === true;
}
export function isNewestMailQuestion(query) {
  return newestMailRequest(query)?.gmail === false;
}

/** True only for an explicit present/latest request, not an anchored past one. */
export function hasExplicitCurrentIntent(query) {
  const text = String(query || "");
  // A bounded past question such as "latest in May 2025" is historical even
  // though it contains a word that normally requests the present. Suppressing
  // the recency lane is the conservative choice when both signals appear.
  if (HISTORICAL_ANCHOR.test(text) || HISTORICAL_STATE_ANCHOR.test(text)) return false;
  return STRONG_CURRENT_INTENT.test(text) || STILL_INTENT.test(text) ||
    PRESENT_RELATIONSHIP_INTENT.test(text) || PRESENT_OWNER_FACT_INTENT.test(text);
}

/**
 * Pull named anchors from a question without guessing a client from topic words.
 * A caller-provided client filter is authoritative; otherwise only proper-name
 * shaped tokens qualify. If no anchor can be proven, recency stays off.
 */
export function queryEntityAnchors(query, filters = {}, { owner = null } = {}) {
  const anchors = [];
  const add = (tokens) => {
    const phrase = tokens
      .filter((token) => token.length >= 2 && !ENTITY_WORDS_TO_IGNORE.has(token))
      .join(" ");
    if (phrase) anchors.push(phrase);
  };
  if (filters.client) add(normalizedTokens(filters.client));

  const text = String(query || "");
  // Preserve consecutive title-cased words as one anchor. Treating "Acme
  // Health" as two OR alternatives lets any generic health document match.
  for (const match of text.matchAll(/\b[A-Z][A-Za-z0-9'’.-]{1,}(?:\s+[A-Z][A-Za-z0-9'’.-]{1,})*\b/g)) {
    add(normalizedTokens(match[0]));
  }

  // The narrow present relationship form supplies its own grammatical subject,
  // including all-caps business names that are not title-cased proper nouns.
  for (const match of text.matchAll(/\b(?:is|are)\s+([A-Za-z0-9][A-Za-z0-9'’&.-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'’&.-]*){0,5}?)\s+(?:still\s+)?(?:(?:an?|my|our)\s+)?(?:active\s+)?(?:clients?|customers?|members?|patients?|employees?|tenants?|vendors?|partners?)\s*\??(?:$|\n)/gi)) {
    add(normalizedTokens(match[1]));
  }

  // Lowercase names are accepted only in entity-shaped grammar. This finds
  // "with casey" and "for acme health" without promoting every uncommon
  // topic word in a lowercase question to a person or company.
  const words = normalizedTokens(text);
  for (let index = 0; index < words.length; index++) {
    if (!ENTITY_CONTEXT_WORDS.has(words[index])) continue;
    const candidate = [];
    for (let cursor = index + 1; cursor < words.length && candidate.length < 3; cursor++) {
      const token = words[cursor];
      if (ENTITY_CONTEXT_WORDS.has(token)) break;
      if (ENTITY_WORDS_TO_IGNORE.has(token)) {
        // Natural questions often say "of the Taylor account". Skip only
        // harmless leading determiners/descriptors; once a name has started, an
        // ignored word closes it so later clauses cannot be swallowed.
        if (!candidate.length && ENTITY_CONTEXT_LEADING_FILLER.has(token)) continue;
        break;
      }
      candidate.push(token);
    }
    add(candidate);
  }

  // Possessives and the subject immediately before "still" are two other
  // conservative lowercase shapes: "casey's current status" and "is casey
  // still a client".
  for (const match of text.matchAll(/\b((?:[A-Za-z0-9][A-Za-z0-9.-]*\s+){0,2}[A-Za-z0-9][A-Za-z0-9.-]*)['’]s\b/g)) {
    add(normalizedTokens(match[1]));
  }
  for (let index = 1; index < words.length; index++) {
    if (words[index] !== "still") continue;
    const candidate = [];
    for (let cursor = index - 1; cursor >= 0 && candidate.length < 3; cursor--) {
      const token = words[cursor];
      if (ENTITY_WORDS_TO_IGNORE.has(token) || ENTITY_CONTEXT_WORDS.has(token)) break;
      candidate.unshift(token);
    }
    add(candidate);
  }

  // "my" and "our" are entity anchors only when the installation supplied a
  // real owner identity. The generic fallback "the owner" is intentionally not
  // enough to activate recency.
  // A pronoun is a fallback anchor, not an OR alternative to a person or
  // company explicitly named in the question. Otherwise a newer owner-only
  // record can outrank the requested counterparty merely because the question
  // said "my relationship with Taylor".
  if (owner && OWNER_PRONOUN.test(text) && anchors.length === 0) add(normalizedTokens(owner));

  return [...new Set(anchors)];
}

export function reliableDocumentTime(row, periodZone) {
  const reliable = row?.date_reliable === true || row?.date_reliable === 1 || row?.date_reliable === "1";
  if (!reliable) return null;
  const raw = row?.document_date ?? row?.ts;
  const value = typeof raw === "number" ? raw : parseCanonicalEvidenceDate(raw);
  if (!Number.isFinite(value) || !Number.isFinite(new Date(value).getTime())) return null;
  // A timed event's citation day is not its scheduled instant. Leave ordinary
  // ranking and modification evidence alone when no period was requested.
  if (typeof periodZone === "string" && row.date_source === "calendar:event_start" && row.occurred_at != null) {
    if (typeof row.occurred_at !== "string" || !RFC3339_INSTANT.test(row.occurred_at)) return null;
    return parseCanonicalEvidenceDate(row.occurred_at);
  }
  // Period keys and all-day events are civil days stored at UTC midnight.
  if (typeof periodZone === "string" && ["custom_api:period", "calendar:all_day_start"].includes(row.date_source) && value % 86400000 === 0) {
    const day = new Date(value);
    const local = localMidnight({ year:day.getUTCFullYear(), month:day.getUTCMonth()+1, day:day.getUTCDate() },
      retrievalTimeZone(periodZone));
    return Number.isFinite(local) ? local : null;
  }
  return value;
}

// Calendar's corpus date answers when the event is scheduled. It cannot date
// an observation, establish freshness, or order revisions. Project only the
// provider's canonical modification timestamp; a missing timestamp stays
// unknown rather than borrowing the event day or the current retrieval clock.
export function recordObservation(row) {
  if (!/^calendar:(?:event_start|all_day_start)$/.test(row?.date_source || '')) {
    const raw = row?.ts ?? row?.date ?? row?.document_date;
    return { ts:typeof raw === 'number' ? Number.isFinite(new Date(raw).getTime()) ? new Date(raw).toISOString() : null : raw || null,
      date_reliable:row?.date_reliable, date_source:row?.date_source || null };
  }
  let meta = row?.authority_meta ?? row?._authority_meta ?? row?.metadata ?? row?.meta;
  if (typeof meta === 'string') { try { meta=JSON.parse(meta); } catch { meta=null; } }
  const projected = row?.record_observation;
  const raw = projected ? projected.date_source === 'calendar:updated' && projected.date_reliable === true ? projected.ts : null : meta?.updated;
  const time = parseCanonicalEvidenceDate(raw);
  return { ts:time === null ? null : new Date(time).toISOString(), date_reliable:time !== null,
    date_source:time === null ? null : 'calendar:updated' };
}

export function reliableRecordObservationTime(row) {
  if (!/^calendar:(?:event_start|all_day_start)$/.test(row?.date_source || '')) return reliableDocumentTime(row);
  const observation = recordObservation(row);
  if (![true,1,'1'].includes(observation.date_reliable)) return null;
  return parseCanonicalEvidenceDate(observation.ts);
}

/**
 * Revision chronology uses observation time. An explicit request for the
 * latest scheduled event asks for occurrence order, not the newest revision;
 * keep its local day primary and the exact start as a same-day tie breaker.
 */
const scheduledEventOrder = query => /\b(?:latest|newest|most recent)\s+scheduled\s+(?:meetings?|appointments?|calls?|events?|visits?|sessions?|flights?|trips?|deadlines?)\b/i.test(String(query || ''));
function evidenceSortKey(row, scheduled = false) {
  const calendar=/^calendar:(?:event_start|all_day_start)$/.test(row?.date_source || '');
  const storedTime = calendar && !scheduled
    ? reliableRecordObservationTime(row) : reliableDocumentTime(row);
  if (storedTime === null) return null;
  const day = Date.parse(new Date(storedTime).toISOString().slice(0, 10));
  let exact=calendar && scheduled ? null : storedTime;
  if (calendar && scheduled && row.date_source==='calendar:event_start' && typeof row.occurred_at==='string' && row.occurred_at.includes('T')) {
    const start=parseCanonicalEvidenceDate(row.occurred_at);
    if (start!==null && row.occurred_at.slice(0,10)===new Date(day).toISOString().slice(0,10)) exact=start;
  }
  return { day, exact };
}

const compareDocumentOrder = (a, b) => {
  if (a.day !== b.day) return b.day - a.day;
  if (a.exact === b.exact) return 0;
  if (a.exact === null) return 1;
  if (b.exact === null) return -1;
  return b.exact - a.exact;
};

const sameDocumentOrder = (a, b) => a?.day === b?.day && a?.exact === b?.exact;

export function matchesEntityAnchors(row, anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return false;
  const fields = [row?.client, row?.title, row?.text, row?.snippet]
    .filter(Boolean)
    .map((value) => ` ${normalizedTokens(value).join(" ")} `);
  return anchors.some((anchor) => {
    const phrase = normalizedTokens(anchor).join(" ");
    return phrase && fields.some((field) => field.includes(` ${phrase} `));
  });
}

/** Reliable, entity-matched candidates newest first, preserving base order ties. */
export function currentEvidenceCandidates(query, rows, { filters = {}, owner = null } = {}) {
  if (!hasExplicitCurrentIntent(query)) return [];
  const anchors = queryEntityAnchors(query, filters, { owner });
  if (!anchors.length) return [];
  return (Array.isArray(rows) ? rows : [])
    .map((row, index) => ({ row, index, order: evidenceSortKey(row, scheduledEventOrder(query)) }))
    .filter((entry) => entry.order !== null && matchesEntityAnchors(entry.row, anchors))
    .sort((a, b) => compareDocumentOrder(a.order, b.order) || a.index - b.index)
    .map((entry) => entry.row);
}

/** All equally-new direct candidates can share an observation timestamp. */
export function newestCurrentEvidence(query, rows, options = {}) {
  const candidates = currentEvidenceCandidates(query, rows, options);
  if (!candidates.length) return [];
  const newest = evidenceSortKey(candidates[0], scheduledEventOrder(query));
  return candidates.filter((row) => sameDocumentOrder(evidenceSortKey(row, scheduledEventOrder(query)), newest));
}
