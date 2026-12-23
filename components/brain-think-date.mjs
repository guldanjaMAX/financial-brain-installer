const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const ORDINAL = '(?:st|nd|rd|th)?';
const YEAR = String.raw`(?:,?\s+(\d{4})(?!\d))?`;
const MONTH_DAY = new RegExp(String.raw`\b${MONTH}\.?\s+(\d{1,2})${ORDINAL}(?![\d:])${YEAR}`, 'gi');
const DAY_MONTH = new RegExp(String.raw`(?<![\d:.$])\b(\d{1,2})${ORDINAL}\s+(?:of\s+)?${MONTH}\b\.?${YEAR}`, 'gi');
const ISO_DAY = /(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d-])/g;
const MONTH_KEYS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_MS = 86_400_000;
// Use local calendar days. A missing year rolls back for dates over 31 days ahead.
export function questionDateWindow(question, now = new Date()) {
  if (typeof question !== 'string') return null;
  const yearNow = now.getFullYear();
  const today = Date.UTC(yearNow, now.getMonth(), now.getDate());
  const days = [];
  const add = (year, month, day) => {
    const y = year ? Number(year) : yearNow - Number(Date.UTC(yearNow, month - 1, day) > today + 31 * DAY_MS);
    const date = new Date(Date.UTC(y, month - 1, day));
    if (y >= 1970 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) days.push(date.toISOString().slice(0, 10));
  };
  const monthOf = name => MONTH_KEYS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  for (const [, y, m, d] of question.matchAll(ISO_DAY)) add(y, Number(m), Number(d));
  for (const [, m, d, y] of question.matchAll(MONTH_DAY)) add(y, monthOf(m), Number(d));
  for (const [, d, m, y] of question.matchAll(DAY_MONTH)) add(y, monthOf(m), Number(d));
  if (/\btoday\b/i.test(question)) days.push(new Date(today).toISOString().slice(0, 10));
  if (/\byesterday\b/i.test(question)) days.push(new Date(today - DAY_MS).toISOString().slice(0, 10));
  days.sort();
  return days.length ? { from: days[0], to: days.at(-1) } : null;
}

// Only a complete one-day Worker window can replace a relative day. Verify
// both adjacent instants so 23- and 25-hour days work without a fixed offset.
export function questionDayBounds(question, window) {
  if (window?.basis !== 'question' || typeof window.time_zone !== 'string' ||
      !/\b(?:today|yesterday)\b/i.test(question)) return null;
  try {
    const from = Date.parse(window.from), to = Date.parse(window.to);
    if (!(from < to) || new Date(from).toISOString() !== window.from || new Date(to).toISOString() !== window.to) return null;
    const format = new Intl.DateTimeFormat('en-CA', {
      timeZone: window.time_zone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const day = instant => {
      const p = Object.fromEntries(format.formatToParts(instant).map(part => [part.type, part.value]));
      return p.year + '-' + p.month + '-' + p.day;
    };
    const date = day(from);
    if (day(to) !== date || day(from - 1) === date || day(to + 1) === date) return null;
    return { date, from: window.from, to: window.to };
  } catch { return null; }
}

const rowTime = row => Date.parse(row?.ts ?? row?.date ?? '');
export function inDateWindow(row, fromMs, toMs) {
  const time = rowTime(row);
  return time >= fromMs && time <= toMs;
}

const rowKey = row => JSON.stringify([row?.source ?? null, row?.ref ?? row?.source_id ?? null, row?.title ?? null, row?.ts ?? null]);
export function leadWithDated(results, datedRows) {
  const lead = [...datedRows].sort((left, right) => rowTime(right) - rowTime(left))
    .map(row => ({ ...row, question_date_match: true }));
  const seen = new Set(lead.map(rowKey));
  return [...lead, ...(Array.isArray(results) ? results : []).filter(row => !seen.has(rowKey(row)))];
}
