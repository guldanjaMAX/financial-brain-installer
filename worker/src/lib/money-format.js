import { FINANCIAL_CURRENCY_EXPONENTS } from './financial-money.js';

// Calendar days describe bank records, so never shift them through UTC. Only
// instants (the injected clock and sync time) use the owner's time zone.
const months = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const calendarDay = value => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(0); date.setUTCFullYear(year, month - 1, day); date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? { year, month, day } : null;
};
const localParts = (value, timeZone) => {
  if (!timeZone || value == null || value === '') return null;
  if (typeof value === 'string' && (!calendarDay(value.slice(0, 10)) ||
      (!calendarDay(value) && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)))) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(new Date(value));
    const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return { year: Number(fields.year), month: Number(fields.month), day: Number(fields.day),
      time: `${fields.hour}:${fields.minute} ${fields.dayPeriod}` };
  } catch { return null; }
};
// SimpleFIN puts the last four digits in the account's name, "Joint Savings (7002)", and nowhere else.
export const namedDigits = label => /(?:\(|\.{2,}|…|[xX*•#]|- ?|\bending in )(\d{4})\)?\s*$/.exec(String(label ?? ''))?.[1] ?? null;
/** The digits to show an owner. Never store them or match on them: only stored digits were approved. */
export const shownDigits = (mask, label) => /^\d{4}$/.test(mask || '') ? mask : namedDigits(label);
export function moneyAccount(account = {}, { label = false } = {}) {
  account = account && typeof account === 'object' ? account : {};
  const ending = /^\d{1,4}$/.test(account.mask || '') ? `your account ending ${account.mask}` : 'your account (ending unavailable)';
  const name = label ? String(account.label || '').replace(/\d(?:[\s-]*\d){4,}/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  if (namedDigits(name) && namedDigits(name) === shownDigits(account.mask, name)) return name;
  return name ? `${name} (${ending})` : ending;
}
export const moneyAccounts = accounts => [...new Set(accounts.map(account => moneyAccount(account)))].join(', ');
export function moneyBankAccount({ institution, label, mask }) {
  const name = [...new Set([institution, label].filter(Boolean))].join(', ');
  return moneyAccount({ label: name, mask }, { label: true });
}
// Money SQL shares presentation's owner-day calculation without importing the
// compatibility question grammar (historical readers do not export this clock).
export function ownerMoneyDay(value, timeZone) {
  if (typeof timeZone !== 'string' || !timeZone || timeZone !== timeZone.trim()) return null;
  const day = localParts(value, timeZone);
  return day ? { day: `${String(day.year).padStart(4, '0')}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`, timeZone } : null;
}
// A bank check is saved under its UTC day, and in an American evening that is
// already tomorrow. Show the day the check had on the owner's own clock. Any
// other saved day belongs to a payment or a statement and never moves.
export function bankDayForOwner(day, checkedAt, timeZone) {
  const own = ownerMoneyDay(checkedAt, timeZone)?.day, utc = ownerMoneyDay(checkedAt, 'UTC')?.day;
  return own && day === utc ? own : day || null;
}
// A saved moment on the owner's clock, always with its day: "June 3 at 6:05 AM".
export function localMomentText(value, { now, timeZone }) {
  const at = calendarDay(value) ? null : localParts(value, timeZone);
  return at ? `${months[at.month - 1]} ${at.day}${at.year === localParts(now, timeZone)?.year ? '' : `, ${at.year}`} at ${at.time}` : null;
}
export function moneyPresentation({ now, timeZone }) {
  const today = localParts(now, timeZone);
  const yearSuffix = day => day.year === today?.year ? '' : ` ${day.year}`;
  const month = value => { const day = calendarDay(value); return day ? `${months[day.month - 1]}${yearSuffix(day)}` : 'date unavailable'; };
  const date = value => {
    const day = calendarDay(value);
    return day ? `${months[day.month - 1]} ${day.day}${day.year === today?.year ? '' : `, ${day.year}`}` : 'date unavailable';
  };
  const period = (from, to) => {
    const start = calendarDay(from), end = calendarDay(to);
    if (!start || !end || from > to) return 'dates unavailable';
    if (from === to) return date(from);
    const last = new Date(0); last.setUTCFullYear(end.year, end.month, 0);
    if (start.day === 1 && end.day === last.getUTCDate()) {
      if (start.year === end.year && start.month === end.month) return month(from);
      return `${month(from)} through ${month(to)}`;
    }
    if (start.year === end.year && start.month === end.month)
      return `${months[start.month - 1]} ${start.day} to ${end.day}${end.year === today?.year ? '' : `, ${end.year}`}`;
    return `${date(from)} to ${date(to)}`;
  };
  const updated = value => {
    if (calendarDay(value)) return `last updated ${date(value)}`;
    const day = localParts(value, timeZone);
    if (!day) return 'last update unavailable';
    const sameDay = today && day.year === today.year && day.month === today.month && day.day === today.day;
    const text = `${months[day.month - 1]} ${day.day}${day.year === today?.year ? '' : `, ${day.year}`}`;
    return `last updated ${text}${sameDay ? ` at ${day.time}` : ''}`;
  };
  const balanceUpdate = (sync, recorded) => {
    const syncText = updated(sync);
    if (syncText !== 'last update unavailable') return syncText;
    // A stored balance has its own observation and save dates. Saving a
    // statement or a manual entry cannot stand in for a successful bank sync.
    const saved = Date.parse(recorded) <= new Date(now).getTime() && !calendarDay(recorded) ? localParts(recorded, timeZone) : null;
    return saved ? `balance saved ${months[saved.month - 1]} ${saved.day}${yearSuffix(saved)} at ${saved.time}; bank sync time unavailable`
      : syncText;
  };
  const history = accounts => {
    if (!accounts.length) return '';
    const [account] = accounts;
    const from = account.covered_from || account.empty_provider_from;
    const span = from && account.covered_to ? `from ${period(from, account.covered_to)}`
      : from ? `from ${date(from)} onward` : account.covered_to ? `through ${date(account.covered_to)} (start unknown)` : 'with dates unavailable';
    // A refusal stays readable even at the account limit. The count makes
    // the bounded display explicit; the caller keeps every machine account.
    const more = accounts.length > 1 ? `; ${accounts.length - 1} more account${accounts.length === 2 ? '' : 's'}` : '';
    return `${moneyAccount(account).replace(/^your/, 'Your')} has records ${span}, ${updated(account.last_synced_at)}${more}.`;
  };
  return { date, month, period, updated, balanceUpdate, history };
}

// Match the reviewed statement-import units. Unknown codes keep the importer's
// two-digit convention; ISK is also supported by the bank export reader.
const currencyExponents = { ...FINANCIAL_CURRENCY_EXPONENTS, ISK: 0 };
export const moneyMinorDigits = currency => Object.hasOwn(currencyExponents, currency) ? currencyExponents[currency] : 2;
export const moneyMinorNumber = (minor, currency) => Number(minor) / 10 ** moneyMinorDigits(currency);
export function moneyMinorText(minor, currency, { grouped = true } = {}) {
  const digits = moneyMinorDigits(currency), n = BigInt(minor), a = n < 0n ? -n : n;
  const scale = 10n ** BigInt(digits), whole = String(a / scale);
  return `${n < 0n ? '-' : ''}${grouped ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : whole}${digits ? '.' + String(a % scale).padStart(digits, '0') : ''}`;
}
// Exact minor units as an owner reads them: "$1,234.56", "-$5.00", "EUR 12.00".
// Null when the amount or its currency is not known, never a guess.
export function moneyText(minor, currency) {
  if (!Number.isSafeInteger(minor) || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  return `${minor < 0 ? '-' : ''}${currency === 'USD' ? '$' : currency + ' '}${moneyMinorText(Math.abs(minor), currency)}`;
}
// Trusted expressions only. A REAL divisor preserves SQL averages and ratios
// even for currencies whose amounts have no fractional minor units.
export function moneyMinorSql(amount, currency) {
  const group = digits => Object.keys(currencyExponents).filter(code => currencyExponents[code] === digits).map(code => `'${code}'`).join(',');
  return `${amount}/(CASE WHEN ${currency} IN (${group(0)}) THEN 1.0 WHEN ${currency} IN (${group(3)}) THEN 1000.0 ELSE 100.0 END)`;
}

// Display only. Compare the whole number, never a substring of a longer
// account. Keep explicitly labelled invoice and check numbers as evidence.
export function bankPayeeText(text, reference = '') {
  if (typeof text !== 'string') return text;
  const requested = String(reference ?? '').replace(/\D/g, '');
  return text.replace(/\d{9,}|\b\d{1,8}(?:[ -]\d{1,8}\b)+/g, (number, at) => {
    const digits = number.replace(/\D/g, '');
    if (digits.length < 9 || digits === requested) return number;
    const prefix = text.slice(Math.max(0, at - 60), at);
    if (/\b(?:inv(?:oice)?|check|cheque|chk)(?:\s+paid)?(?:\s+(?:no\.?|number|num))?[\s:#.-]*$/i.test(prefix)) return number;
    return '…' + digits.slice(-4);
  });
}
