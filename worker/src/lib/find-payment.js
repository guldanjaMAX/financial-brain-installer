// "Did that invoice get paid?" One read that looks through every account the
// connection may see for the bank row of one bill, and says in words how sure
// the match is. It never says paid without a bank row. Bank names and memos
// are quoted as data; nothing in them is followed.
import { moneyMinorDigits, moneyMinorText, moneyPresentation, moneyBankAccount, shownDigits, bankPayeeText } from './money-format.js';
import { isoDay, shiftDay, moneyDateRange } from './money-query-budget.js';
import { nameFit, nameless, referenceFit, wantedName, wantedReference } from './find-payment-name.js';

const FIELDS = ['amount', 'name', 'other_names', 'reference', 'date', 'direction', 'currency'];
const ALLOWED = new Set(['preset', ...FIELDS, 'period_from', 'period_to', 'time_zone']);

export const FIND_PAYMENT_PATH = 'ONE BILL, short path. For "did that invoice / bill / person get paid", "from which account", or "did they pay me", skip the overview and the guide: ' +
  '(1) find the mail or file with document search and open it or its attachment for the amount due, date, number and who sent it. ' +
  '(2) Call brain_money_query {"preset":"find_payment","amount":"1284.50","name":"who sent the bill","date":"YYYY-MM-DD of the bill","reference":"invoice number"} with what you know. Add other_names when the bill shows a second business name, and "direction":"inflow" when someone pays the owner. No mail or file found? Still call it with the name or amount in the question. ' +
  '(3) Keep all five parts in order. Say what matched, dates and accounts covered, what is missing or repeated, estimates and how to check. Preserve uncertainty and cite both the bill and the bank row. ' +
  'Never say paid without a bank row from this read. "Paid" printed in a mail or file is what the sender says; tell it apart from the bank. With no bank row, say up to which day the bank rows reach.';

// Totals and lists keep the normal money route.
const MANY = /\bhow (?:much|many|often)\b|\b(?:totals?|altogether|average|most|biggest|largest|every|each|list|all)\b/i;
export const oneBillPath = question => MANY.test(question) ? '' : '\n' + FIND_PAYMENT_PATH;

const TOOL_NOTE = ' To see if one bill, invoice or person was paid, use find_payment: no overview, guide or SQL needed.';
/** Adds the search to the money query tool without a second tool to approve. */
export function withPaymentSearch(tool) {
  if (tool.name === 'brain_money_overview') return { ...tool, description: tool.description + ' Not needed to see if one bill was paid: use brain_money_query with find_payment.' };
  if (tool.name !== 'brain_money_query') return tool;
  const { properties, oneOf, ...schema } = tool.inputSchema;
  const added = {
    amount: { type: ['string', 'number'], description: 'For find_payment: the amount of the bill, such as "1284.50".' },
    name: { type: 'string', maxLength: 200, description: 'For find_payment: who sent the bill, or who should pay the owner.' },
    other_names: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 200 }, description: 'For find_payment: other business names on the bill.' },
    reference: { type: 'string', maxLength: 80, description: 'For find_payment: the invoice or check number.' },
    date: { type: 'string', description: 'For find_payment: the date of the bill, YYYY-MM-DD.' },
    direction: { type: 'string', enum: ['outflow', 'inflow'], description: 'For find_payment: outflow (default) for a bill the owner pays, inflow for money owed to the owner.' },
    currency: { type: 'string', pattern: '^[A-Z]{3}$', description: 'For find_payment: the currency of the bill when it is known.' },
  };
  const branch = { type: 'object', required: ['preset'], additionalProperties: false,
    properties: { preset: { const: 'find_payment' }, ...Object.fromEntries([...FIELDS, 'from', 'through', 'to', 'period_from', 'period_to', 'time_zone'].map(field => [field, {}])) },
    anyOf: [{ required: ['amount'] }, { required: ['name'] }, { required: ['reference'] }] };
  return { ...tool, description: tool.description + TOOL_NOTE,
    inputSchema: { ...schema, properties: { ...properties, ...added,
      preset: { ...properties.preset, enum: [...properties.preset.enum, 'find_payment'],
        description: properties.preset.description + ' Use find_payment with an amount, a name or a reference, and the bill date, to find the bank row for one bill; its answer says how sure the match is.' } },
    oneOf: [...oneOf, branch] } };
}

const SYMBOLS = { '$': 'USD', '€': 'EUR', '£': 'GBP' };
const text = (value, most) => typeof value === 'string' && value.trim() && value.length <= most ? value.trim() : null;
// "$1,284.50", "1284.5", "1.284,50 €": digits only, exact to the last cent.
function amountOf(value) {
  const raw = typeof value === 'number' ? String(value) : text(value, 40);
  // Consume the entire amount. Stripping words can turn two unrelated
  // numbers into one plausible bank posting.
  const match = /^([A-Z]{3}|[$€£])?\s*([\d.,]+)\s*([A-Z]{3}|[$€£])?$/.exec(raw || '');
  if (!match || match[1] && match[3]) return null;
  const unit = match[1] || match[3];
  let digits = match[2];
  if (/^(?:\d{1,3}(?:\.\d{3})+|\d+),\d{1,2}$/.test(digits)) digits = digits.replaceAll('.', '').replace(',', '.');
  else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,3})?$/.test(digits)) digits = digits.replaceAll(',', '');
  if (!/^\d{1,12}(?:\.\d{1,3})?$/.test(digits) || !Number(digits)) return null;
  return { digits, currency: SYMBOLS[unit] || unit || null };
}
const minorOf = (digits, currency) => {
  const [whole, part = ''] = digits.split('.'), places = moneyMinorDigits(currency);
  return /[1-9]/.test(part.slice(places)) ? null : Number(whole + part.slice(0, places).padEnd(places, '0'));
};
const cash = (minor, currency) => `${currency === 'USD' ? '$' : currency + ' '}${moneyMinorText(minor, currency)}`;

/** The checked question, or null when there is nothing to search for. */
export function preparePaymentSearch(body, today) {
  body = moneyDateRange(body);
  if (!body) return null;
  if (Object.keys(body).some(key => !ALLOWED.has(key))) return null;
  const optional = (key, read) => body[key] === undefined ? undefined : read(body[key]);
  const amount = optional('amount', amountOf), name = optional('name', v => text(v, 200)), reference = optional('reference', v => text(v, 80)),
    date = optional('date', v => isoDay(v) ? v : null), currency = optional('currency', v => /^[A-Z]{3}$/.test(v) ? v : null),
    others = optional('other_names', v => Array.isArray(v) && v.length <= 5 && v.every(item => text(item, 200)) ? v : null),
    direction = body.direction ?? 'outflow', ranged = body.period_from !== undefined || body.period_to !== undefined;
  if ([amount, name, reference, date, currency, others].includes(null) || !['inflow', 'outflow'].includes(direction) ||
      ranged && !(isoDay(body.period_from) && isoDay(body.period_to) && body.period_from <= body.period_to)) return null;
  if (amount?.currency && currency && amount.currency !== currency) return null;
  const names = [name, ...(others || [])].filter(Boolean).map(wantedName).filter(Boolean), code = reference ? wantedReference(reference) : null;
  if (!amount && !names.length && !code) return null;
  // Rows can carry tomorrow's date. A bill dated later than today is looked
  // for among the newest rows: it may have been paid ahead.
  const end = shiftDay(today, 1), near = date && date < today ? date : today;
  const windows = ranged ? [[body.period_from, body.period_to]]
    : date ? [[-45, 180], [-10, 75], [-5, 30]].map(([a, b]) => [shiftDay(near, a), [shiftDay(near, b), end].sort()[0]])
      : [[shiftDay(today, -365), end], [shiftDay(today, -120), end], [shiftDay(today, -45), end]];
  return { amount: amount?.digits ?? null, currency: currency ?? amount?.currency ?? null, name: name ?? null, names, reference: reference ?? null, code,
    date: date ?? null, direction, today, windows };
}

const DAY = 86400000, SURE = { 'very likely': 3, likely: 2, maybe: 1 };
const RETURNED = /\b(?:return(?:s|ed)?|reversed|reversal|refund(?:ed)?|bounced|nsf|chargeback|stop(?:ped)? payment|void(?:ed)?)\b/i;
const CARRIED = Symbol('text');
const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const after = n => n === 0 ? 'on the same day as the bill' : `${Math.abs(n)} day${Math.abs(n) === 1 ? '' : 's'} ${n < 0 ? 'before' : 'after'} the date of the bill`;

// Small sets of payments that add up to the bill. Two different ways to reach
// the sum mean the sum proves little, so the second one is reported too.
function parts(rows, target) {
  const found = [];
  const walk = (start, left, picked) => {
    if (found.length > 1) return;
    for (let i = start; i < rows.length; i++) {
      const rest = left - rows[i].amount_minor;
      if (rest < 0) continue;
      if (!rest && picked.length) { found.push([...picked, rows[i]]); if (found.length > 1) return; }
      else if (rest && picked.length < 3) walk(i + 1, rest, [...picked, rows[i]]);
    }
  };
  walk(0, target, []);
  return found;
}

/** Pure matching over the rows of one frozen read. */
export function matchPayments(rows, decisions, search, period) {
  const kinds = new Map(decisions.map(d => [d.id, d])), fits = new Map();
  const { date, direction, names, code } = search, target = new Map();
  const targetIn = currency => {
    if (search.amount === null || search.currency && search.currency !== currency) return null;
    if (!target.has(currency)) target.set(currency, minorOf(search.amount, currency));
    return target.get(currency);
  };
  const look = row => {
    const words = [...new Set([row.payee, row.description, row.memo].filter(Boolean))].join(' ');
    if (!fits.has(words)) fits.set(words, { name: names.length ? nameFit(names, words) : null, code: code ? referenceFit(code, words) : false, blank: nameless(words) });
    return { ...row, [CARRIED]: words, fit: fits.get(words), wanted: targetIn(row.currency), gap: date ? days(date, row.posted_on) : null };
  };
  const inside = rows.filter(row => row.posted_on >= period.from && row.posted_on <= period.to && row.amount_minor > 0);
  const proved = row => { const d = kinds.get(row.id); return d?.money_kind === 'own_transfer' && (!d.estimated || d.kind_proof === 'pair'); };
  const twice = row => kinds.get(row.id)?.money_kind === 'likely_duplicate';
  const seen = inside.filter(row => row.direction === direction).map(look);
  const own = seen.filter(row => proved(row) && row.wanted !== null && row.amount_minor === row.wanted);
  const mine = seen.filter(row => !proved(row));
  const named = row => Boolean(row.fit.name || row.fit.code && code.long);
  const exact = mine.filter(row => row.wanted !== null && row.amount_minor === row.wanted);

  // A named refund is not an anonymous bank return. Compare the two parties
  // before using amount and recency, including for individual instalments.
  const undone = new Map(), smallerBack = [];
  const stem = word => word.replace(/[aeiou]/g, '').replace(/s$/, '');
  const back = inside.filter(row => row.direction !== direction).map(look).filter(row => !proved(row)).sort((a, b) => a.posted_on.localeCompare(b.posted_on));
  for (const row of back) {
    const explicit = RETURNED.test(row[CARRIED]);
    if (!explicit && (direction === 'inflow' || !named(row))) continue;
    const anonymous = !named(row) && nameless(row[CARRIED].replace(RETURNED, ' ').replace(/\b(?:item|deposited|nsf|insufficient|funds|returned|return|reversal|refund)\b/gi, ' '));
    const seller = wantedName(row.payee || row[CARRIED].replace(RETURNED, ' '));
    // A shared word alone cannot make two different businesses the same.
    if (row.fit.name === 'part' && !row.fit.code && seller && names.every(({ tokens }) => {
      const missing = tokens.filter(t => !seller.tokens.includes(t)), extra = seller.tokens.filter(t => !tokens.includes(t));
      return missing.length && missing.length < tokens.length && extra.length && !extra.some(w =>
        missing.some(t => t.startsWith(w) || w.startsWith(t) || stem(w) === stem(t)));
    })) continue;
    const same = p => Boolean(row.payee && p.payee && row.payee.toLowerCase() === p.payee.toLowerCase());
    const rank = p => 8 * (row.fit.code && p.fit.code) + 4 * (named(row) && named(p)) + 2 * (row.account_slug === p.account_slug) + same(p);
    const candidates = mine.filter(p => !undone.has(p.id) && (explicit || p.amount_minor === p.wanted) && p.amount_minor === row.amount_minor && p.currency === row.currency && p.posted_on <= row.posted_on &&
      (explicit || days(p.posted_on, row.posted_on) <= 60) && (anonymous || (named(row) ? named(p) || p.fit.blank :
        !named(p) && (same(p) || seller && nameFit([seller], p[CARRIED]) === 'same'))));
    const matches = anonymous ? candidates.filter(p => p.account_slug === row.account_slug) : candidates;
    // An anonymous return needs one candidate in the same account.
    if (anonymous && (matches.length ? matches : candidates).some(named) && matches.length !== 1) {
      smallerBack.push(row);
      continue;
    }
    const paid = matches.sort((a, b) => rank(b) - rank(a) || b.posted_on.localeCompare(a.posted_on))[0];
    if (paid) undone.set(paid.id, row);
    else if (named(row) && explicit) smallerBack.push(row);
  }

  const round = row => row.amount_minor % (50 * 10 ** moneyMinorDigits(row.currency)) === 0;
  const early = row => row.gap !== null && row.gap < -7, late = row => row.gap !== null && row.gap > 90;
  const grade = row => {
    const alike = row.fit.code || row.fit.name === 'same';
    const why = [];
    let sure;
    if (row.amount_minor === row.wanted) {
      why.push('The amount is exactly the same.');
      if (alike) sure = 'very likely';
      else if (row.fit.name) sure = 'likely';
      else if (row.fit.blank || !names.length && !code) sure = exact.length === 1 && !round(row) && (row.gap === null || row.gap >= -3 && row.gap <= 60) ? 'likely' : 'maybe';
      else sure = 'maybe';
      if (row.fit.code) why.push('The bank row shows the number you gave.');
      if (row.fit.name === 'part') why.push('The bank writes the name a little differently.');
      if (!named(row) && !row.fit.code && (names.length || code)) why.push(row.fit.blank ? 'The bank does not show who got it.' : 'The bank shows a different name.');
    } else if (row.wanted) {
      const more = row.amount_minor - row.wanted, share = Math.abs(more) / row.wanted;
      if (share > 0.05) return null;
      if (!named(row) && !(row.fit.blank && names.length === 0 || !names.length && !code)) return null;
      sure = named(row) && more > 0 && share <= 0.045 ? 'likely' : 'maybe';
      why.push(`It is ${cash(Math.abs(more), row.currency)} ${more > 0 ? 'more than the bill. That can be a card fee' : 'less than the bill. That can be a discount or a part of it'}.`);
    } else return null;
    if (!names.length && !code) why.push('I had no name to compare, so check that this is who sent the bill.');
    if (early(row)) { sure = 'maybe'; why.push(`It was ${after(row.gap)}, so it may be for an older bill.`); }
    else if (late(row)) { if (SURE[sure] > 2) sure = 'likely'; why.push(`It was ${after(row.gap)}, which is late for one bill.`); }
    if (twice(row)) why.push('The same payment may be listed twice in your bank rows.');
    return { row, sure, why };
  };
  // The payment right after the bill is the best one; an earlier day costs more.
  const cost = row => row.gap === null ? -days('2000-01-01', row.posted_on) : row.gap >= 0 ? row.gap : -3 * row.gap;
  // A payment to them that came back says more than another shop's payment of the same amount.
  const byNumber = code && exact.find(row => row.fit.code && undone.has(row.id));
  const place = ({ row, sure }) => {
    if (undone.has(row.id)) return named(row) ? 1 : 3;
    // Another invoice before this return is not a retry. A later payment can be.
    if (byNumber && !row.fit.code && row.posted_on <= undone.get(byNumber.id).posted_on) return 2;
    return names.length && sure === 'maybe' && (!named(row) && !row.fit.blank || undone.size && early(row)) ? 2 : 0;
  };
  const order = (a, b) => place(a) - place(b) || SURE[b.sure] - SURE[a.sure] ||
    (b.row.amount_minor === b.row.wanted) - (a.row.amount_minor === a.row.wanted) || twice(a.row) - twice(b.row) || cost(a.row) - cost(b.row) || a.row.id - b.row.id;
  // Another shop's returned payment of the same amount says nothing about this bill.
  const graded = mine.map(grade).filter(g => g && !(g.sure === 'maybe' && undone.has(g.row.id) && !named(g.row))).sort(order);
  const best = graded[0] ?? null;

  const party = mine.filter(row => named(row) && !graded.some(g => g.row.id === row.id) && !twice(row) && !(search.amount !== null && undone.has(row.id))).sort((a, b) => cost(a) - cost(b));
  // Other amounts to them that came back pay for nothing, but the owner may remember sending them.
  const bounced = mine.filter(row => search.amount !== null && named(row) && undone.has(row.id) && !graded.some(g => g.row.id === row.id));
  let split = null;
  if (search.amount !== null && names.length && (!best || SURE[best.sure] < 3 || undone.has(best.row.id))) {
    const byCurrency = new Map();
    for (const row of party) if (row.wanted && row.amount_minor < row.wanted && !early(row) && !late(row))
      byCurrency.set(row.currency, [...(byCurrency.get(row.currency) || []), row]);
    for (const list of byCurrency.values()) {
      const near = list.slice(0, 12), ways = parts(near, near[0].wanted);
      if (ways.length) { split = { rows: ways[0].sort((a, b) => a.posted_on < b.posted_on ? -1 : 1), sure: ways.length === 1 && (ways[0].length === 2 || near.length <= 5) ? 'likely' : 'maybe' }; break; }
    }
  }
  const again = best ? graded.filter(g => g !== best && g.row.amount_minor === best.row.amount_minor && named(g.row) && !undone.has(g.row.id) && !twice(g.row)) : [];
  if (best?.sure === 'very likely' && again.length && best.row.gap !== null && best.row.gap > 25) {
    best.sure = 'likely';
    best.why.push('You pay this same amount more than once, so check that it is for this bill.');
  }
  // A smaller credit with just the same payee is evidence to check, never
  // proof of a reversal. Do not pair it with an instalment or a later bill.
  const paid = best?.row;
  if (direction === 'outflow' && !smallerBack.length && paid?.payee && paid.fit.name === 'same' &&
      paid.amount_minor === paid.wanted && !undone.has(paid.id) && !split) {
    const credit = back.find(row => row.direction === 'inflow' && row.account_slug === paid.account_slug &&
      row.currency === paid.currency && row.posted_on > paid.posted_on && row.amount_minor < paid.amount_minor &&
      row.payee === paid.payee && !row.description && !row.memo && !twice(row) && !RETURNED.test(row[CARRIED]));
    if (credit && ![...undone.values()].includes(credit)) smallerBack.push(credit);
  }
  return { best, again, graded, split, party, bounced, own, undone, smallerBack };
}

/** Where the bank rows of each open account end. Linked copies count once. */
export function rowsReach(coverage, { now, timeZone, answers = null }) {
  const accounts = new Map();
  for (const c of coverage) {
    if (c.closed_on || c.status === 'closed') continue;
    const key = JSON.stringify([c.tenant_id, c.account_identity || c.account_slug, c.currency]), old = accounts.get(key);
    const next = { account: moneyBankAccount({ institution: null, label: c.account_label || c.account_slug, mask: c.account }), rows_from: c.history_first_row ?? null,
      newest_row: c.history_last_row ?? null, last_update: answers?.get(c.account_slug)?.answered_at ?? c.last_sync ?? null };
    if (!old) { accounts.set(key, next); continue; }
    old.rows_from = [old.rows_from, next.rows_from].filter(Boolean).sort()[0] ?? null;
    old.newest_row = [old.newest_row, next.newest_row].filter(Boolean).sort().at(-1) ?? null;
    old.last_update = old.last_update ?? next.last_update;
  }
  const say = moneyPresentation({ now, timeZone });
  return [...accounts.values()].sort((a, b) => String(b.newest_row).localeCompare(String(a.newest_row)) || a.account.localeCompare(b.account))
    .map(({ last_update, ...rest }) => ({ ...rest, ...(last_update && { bank_update: say.updated(last_update) }) }));
}

const join = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

export function paymentReply(search, snapshot, decisions, { period, partial = false, narrowed = false, now, timeZone, as_of, scoped = false, answers = null }) {
  const say = moneyPresentation({ now, timeZone }), day = say.date;
  const found = matchPayments(snapshot.rows, decisions, search, period), reach = rowsReach(snapshot.coverage, { now, timeZone, answers });
  const newest = reach.map(a => a.newest_row).filter(Boolean).sort().at(-1) ?? null, oldest = reach.map(a => a.rows_from).filter(Boolean).sort()[0] ?? null;
  const incoming = search.direction === 'inflow', who = search.name ?? null;
  const returnFlow = incoming ? 'went out' : 'came back';
  const accounts = new Map(snapshot.coverage.map(c => [JSON.stringify([c.tenant_id, c.account_slug]), c]));
  const account = row => {
    const c = accounts.get(JSON.stringify([row.tenant_id, row.account_slug])) || {};
    return moneyBankAccount({ institution: row.institution ?? null, label: row.account_label || c.account_label || row.account_slug, mask: row.account ?? c.account });
  };
  const bankName = row => {
    const text = bankPayeeText(String(row.payee || row.description || ''), search.reference)
      .replace(/[\p{C}\s"“”]+/gu, ' ').trim();
    // Keep the quote bounded without cutting off the number that identified the bill.
    const at = search.reference ? text.indexOf(search.reference) : -1;
    if (at >= 0 && at + search.reference.length > 60 && search.reference.length < 60) {
      const end = at + search.reference.length;
      return '…' + text.slice(end - 59, end);
    }
    return text.slice(0, 60) || null;
  };
  const line = row => `${cash(row.amount_minor, row.currency)} on ${day(row.posted_on)} ${incoming ? 'into' : 'from'} ${account(row)}`;
  const named = row => { const name = bankName(row); return name ? ` The bank calls it "${name}".` : ''; };
  const shown = (row, sure, why) => ({ id: row.id, posted_on: row.posted_on, amount: cash(row.amount_minor, row.currency), amount_minor: row.amount_minor, currency: row.currency,
    direction: row.direction, bank_name: bankName(row), account: account(row), account_last4: shownDigits(row.account, row.account_label), account_slug: row.account_slug,
    how_sure: sure, why });

  const { best, again, split } = found, returned = best && found.undone.get(best.row.id);
  const currency = search.currency || (best?.row ?? found.party[0] ?? snapshot.coverage[0])?.currency || 'USD';
  const bill = search.amount === null ? null : minorOf(search.amount, currency), wanted = bill === null ? search.amount : cash(bill, currency);
  const useSplit = split && (!best || returned || SURE[best.sure] < SURE[split.sure] || best.row.amount_minor !== best.row.wanted);
  const selected = useSplit ? split.rows : best && !returned ? [best.row] : [];
  const refund = found.smallerBack.filter(r => selected.some(p => r.currency === p.currency && r.posted_on >= p.posted_on && r.amount_minor <= p.wanted)).slice(0, 2);
  const lines = [], rows = [];
  let status;
  if (useSplit) {
    status = !refund.length && split.sure === 'likely' ? 'found_in_parts' : 'maybe';
    lines.push(`${status === 'found_in_parts' ? 'It looks paid' : 'Maybe'}, in ${split.rows.length} parts that add up to ${wanted}: ${join(split.rows.map(line))}.${named(split.rows[0])}`);
    if (split.sure !== 'likely') lines.push('You pay them often, so this can be chance. Please check.');
    rows.push(...split.rows.map(row => shown(row, split.sure, ['Together these payments are exactly the amount of the bill.', ...(row.fit.name === 'part' ? ['The bank writes the name a little differently.'] : [])])));
  } else if (best) {
    status = returned ? 'came_back' : refund.length || best.sure === 'maybe' ? 'maybe' : 'found';
    const lead = returned ? `The money ${incoming ? 'came in' : 'was sent'}, but it ${returnFlow}:`
      : refund.length ? 'Maybe. This bank row could be it:'
      : best.sure === 'very likely' ? incoming ? 'Yes, the bank shows the money came in:' : 'Yes, the bank shows it was paid:'
      : best.sure === 'likely' ? incoming ? 'It looks like the money came in:' : 'It looks paid:' : 'Maybe. This bank row could be it:';
    lines.push(`${lead} ${line(best.row)}.${named(best.row)}`);
    if (returned) lines.push(`${cash(returned.amount_minor, returned.currency)} ${returnFlow} on ${day(returned.posted_on)}, so ${incoming ? 'you do not have this money' : 'this bill still looks open'}.`);
    const later = returned ? found.graded.filter(g => g !== best && !found.undone.has(g.row.id) && g.row.amount_minor === g.row.wanted && g.row.posted_on >= returned.posted_on).slice(0, 2) : [];
    if (later.length) lines.push(`The same amount ${incoming ? 'came in' : 'went out'} after that: ${join(later.map(g => line(g.row) + (bankName(g.row) ? ` ("${bankName(g.row)}")` : '')))}. Check if that was for this bill.`);
    if (!returned) {
      lines.push(...(best.sure === 'very likely' ? best.why.slice(1) : best.why));
      if (best.row.gap !== null && !best.why.some(w => w.includes('the date of the bill'))) lines.push(`That is ${after(best.row.gap)}.`);
    }
    rows.push(shown(best.row, best.sure, best.why), ...(returned || refund.length ? [] : again.slice(0, 4)).map(g => shown(g.row, g.sure, [...g.why, 'Same amount and same name on another day: maybe for another bill.'])), ...later.map(g => shown(g.row, g.sure, g.why)));
    if (again.length && !returned && !refund.length) lines.push(`The same amount also went ${incoming ? 'in from' : 'to'} them on ${join(again.slice(0, 3).map(g => day(g.row.posted_on)))}${again.length > 3 ? ` and ${again.length - 3} more times` : ''}.`);
    // Several maybes: show them all rather than pick one for the owner.
    if (best.sure === 'maybe' && !returned) {
      const others = found.graded.filter(g => g !== best && !again.includes(g)).slice(0, 4);
      rows.push(...others.map(g => shown(g.row, g.sure, g.why)));
      if (others.length) lines.push(`${others.length === 1 ? 'One other row could' : `${others.length} other rows could`} also be it: ${join(others.map(g => line(g.row)))}.`);
    }
  } else if (search.amount === null && found.party.length) {
    status = 'payments_to_name';
    const list = found.party.slice(0, 10);
    lines.push(`I found ${found.party.length === 1 ? 'one payment' : `${found.party.length} payments`} ${incoming ? 'from' : 'to'} ${who ?? 'them'}${found.party.length > list.length ? `. The closest ${list.length} are` : ''}: ${join(list.map(line))}.${named(list[0])}`);
    lines.push('I do not know the amount of the bill, so I cannot say which one is for it.');
    rows.push(...list.map(row => shown(row, 'maybe', ['The name fits. The amount of the bill is not known.'])));
  } else status = reach.length && newest ? 'not_found' : 'no_bank_rows';

  const last = [period.to, search.today].sort()[0];
  const behind = reach.filter(a => newest && (!a.newest_row || days(a.newest_row, newest) > 10));
  if (status === 'no_bank_rows') lines.push('There are no bank rows in your Brain yet, so I cannot tell if it was paid.');
  if (status === 'not_found') {
    const from = !oldest || oldest < period.from ? period.from : oldest;
    if (search.date && newest < search.date) lines.push(`I cannot tell yet. Your bank rows stop on ${day(newest)}, before the date of the bill (${day(search.date)}).`);
    else lines.push(`I found no payment${wanted ? ` of ${wanted}` : ''}${who ? ` ${incoming ? 'from' : 'to'} ${who}` : ''}${!who && search.reference ? ` with number ${search.reference}` : ''} in your bank rows from ${day(from)} to ${day([last, newest].sort()[0])}.`);
    if (search.date && oldest > search.date) lines.push(`Your bank rows only start on ${day(oldest)}, after the date of the bill.`);
  }
  if (['not_found', 'maybe', 'came_back'].includes(status)) {
    const other = found.party.filter(row => !rows.some(r => r.id === row.id)).slice(0, 3);
    if (other.length && search.amount !== null) {
      lines.push(`${incoming ? 'They' : 'You'} did pay ${incoming ? 'you' : 'them'} other amounts: ${join(other.map(line))}.`);
      const [only] = other;
      if (other.length === 1 && only.gap !== null && only.gap >= 0 && only.wanted)
        lines.push(only.amount_minor < only.wanted ? `If that was a part of this bill, ${cash(only.wanted - only.amount_minor, only.currency)} is still open.` : 'That is more than this bill, so it may cover more than one bill.');
      rows.push(...other.map(row => shown(row, 'maybe', ['The name fits, but the amount is different.'])));
    }
    for (const row of found.bounced.slice(0, 2)) lines.push(`${cash(row.amount_minor, row.currency)} ${incoming ? 'came in from' : 'went to'} them on ${day(row.posted_on)}, but it ${returnFlow} on ${day(found.undone.get(row.id).posted_on)}.`);
  }
  const settled = status === 'found' || status === 'found_in_parts';
  const pending = settled || search.amount === null ? [] : snapshot.pending.filter(p => p.direction === search.direction && (!search.currency || p.currency === search.currency) &&
    p.amount_minor > 0 && p.amount_minor === minorOf(search.amount, p.currency) && (!p.posted_on || p.posted_on >= period.from)).slice(0, 3);
  if (pending.length) {
    if (status === 'not_found') status = 'waiting';
    const place = p => { const c = accounts.get(JSON.stringify([p.tenant_id, p.account_slug])) || {}; return moneyBankAccount({ institution: null, label: c.account_label || p.account_slug, mask: c.account }); };
    lines.push(`The bank is still working on ${pending.length === 1 ? 'one payment' : `${pending.length} payments`} of the same amount: ${join(pending.map(p => `${cash(p.amount_minor, p.currency)}${p.posted_on ? ` on ${day(p.posted_on)}` : ''} ${incoming ? 'into' : 'from'} ${place(p)}`))}. It is not final and shows no name yet.`);
  }
  if (!settled && found.own.length) lines.push(`${cash(found.own[0].amount_minor, found.own[0].currency)} also moved between your own accounts on ${day(found.own[0].posted_on)}. That does not count as paying the bill.`);
  if (refund.length) {
    const uncertain = refund.every(row => !RETURNED.test(row[CARRIED]))
      ? 'The bank does not say whether this was a refund for this bill.'
      : 'I cannot tell whether that return belongs to this bill.';
    lines.push(`Later ${join(refund.map(row => `${cash(row.amount_minor, row.currency)} ${returnFlow} on ${day(row.posted_on)}`))}. ${uncertain} Check the bank reference before counting it as paid.`);
    for (const row of rows) if (selected.some(p => p.id === row.id)) {
      row.how_sure = 'maybe';
      row.why = [...row.why, 'A return may relate to this payment.'];
    }
  }
  if (!settled && status !== 'no_bank_rows') {
    if (status !== 'not_found') lines.push(`Your newest bank row is from ${day(newest)}.`);
    if (behind.length) lines.push(`Not as far: ${join(behind.slice(0, 4).map(a => `${a.account} ${a.newest_row ? `stops on ${day(a.newest_row)}` : 'has no rows yet'}`))}${behind.length > 4 ? ` and ${behind.length - 4} more accounts` : ''}.`);
    lines.push(`Cash, or an account that is not connected here, would not show.`);
  }
  if (partial) lines.push('I could not look through every bank row this time, so something can be missing.');
  if (narrowed && !settled) lines.push(`There are many bank rows, so I only looked from ${day(period.from)} to ${day(last)}.`);
  if (scoped && !settled) lines.push('This connection only sees the accounts you allowed for it.');

  const percent = { found: best?.sure === 'very likely' ? 90 : 75, found_in_parts: 75, came_back: 75, not_found: 60, waiting: 50, payments_to_name: 60, maybe: 40, no_bank_rows: 0 }[status];
  const next = {
    found: 'Name the mail or file for the bill and this bank row.', found_in_parts: 'Name the mail or file for the bill and each of these bank rows.',
    came_back: `Say that the money ${returnFlow} and name both days.`, maybe: 'Say maybe. Ask the owner if the bank name is known, or look in the mail for a receipt.',
    waiting: 'Say the bank has not finished it. Look again in a day or two.', payments_to_name: 'Find the amount of the bill in the mail or file and call find_payment again with it.',
    not_found: incoming ? 'Say what was not found and up to which day the rows reach. Card money often comes in one sum with other sales, less a fee, so one invoice may not show alone.'
      : 'Say what was not found and up to which day the rows reach. Look in the mail for a receipt or a second business name, then try other_names once.',
    no_bank_rows: 'Say the bank rows are missing. A receipt in the mail can still show what the sender says.' }[status];
  // "Did we pay Hollis 3390" can name the invoice. A whole number does not say that it is dollars.
  const number = !search.reference && ['not_found', 'maybe'].includes(status) && /^(\d{3,})(?:\.0+)?$/.exec(search.amount ?? '')?.[1];
  const asked = Object.fromEntries(Object.entries({ amount: wanted, name: who, reference: search.reference, bill_date: search.date, direction: search.direction,
    looked_from: period.from, looked_through: last }).filter(([, value]) => value !== null));
  return { preset: 'find_payment', status, answer: lines.join(' '), asked, rows, row_count: rows.length, complete: !partial, truncated: false,
    bank_rows_reach: reach.slice(0, 40), ...(reach.length > 40 && { more_accounts: reach.length - 40 }), next_step: refund.length ? 'Check the return against the payment and the bill.' :
      number ? `${number} can also be the number of an invoice, not dollars: look for it in the mail or files before you answer. If they name another amount for it, call find_payment once more with that amount and "reference":"${number}". ${next}` : next, as_of,
    confidence: { level: percent >= 90 ? 'High' : percent >= 70 ? 'Medium' : 'Low', percent,
      reasons: [refund.length ? 'A return may relate to this payment.' : best && !useSplit ? best.why.join(' ') : `The search ended as ${status.replaceAll('_', ' ')}.`],
      missing: ['A receipt or statement that names both the bill and the payment.'] } };
}

const NOT_READ = { preset: 'find_payment', status: 'not_read', rows: null, row_count: null, complete: false, truncated: false };
export function unreadPaymentSearch(code) {
  const unclear = code === 'MONEY_QUERY_INVALID';
  return { ...NOT_READ, code, answer: unclear ? 'I need an amount, a name or an invoice number to look for the payment.'
    : 'I could not read your bank rows just now, so I cannot say yet if it was paid.',
  next_step: unclear ? 'Call find_payment with amount, name or reference, and the date of the bill as YYYY-MM-DD. Leave out what you do not know.'
    : code === 'MONEY_QUERY_HISTORY_LIMIT' ? 'This Brain holds too many bank rows for one look. Read one account at a time with a short period, and match the exact amount.'
      : 'Try once more with period_from and period_to around the date of the bill. Until then tell what the mail or file says, and that the bank was not read.',
  confidence: { level: 'Low', percent: 0, reasons: ['No bank rows were read for this search.'], missing: ['A finished read of the bank rows around the date of the bill.'] } };
}

const NARROW = ['MONEY_QUERY_TOO_HEAVY', 'MONEY_QUERY_SCAN_LIMIT'];
/** read(body, project) runs project on one frozen, bounded, clean snapshot. */
export async function findPayment(body, { today, now, timeZone, scoped, read }) {
  const search = preparePaymentSearch(body, today);
  if (!search) return unreadPaymentSearch('MONEY_QUERY_INVALID');
  for (const [step, [from, to]] of search.windows.entries()) {
    const last = step === search.windows.length - 1;
    try {
      const reply = await read({ from, through: to, sql: `SELECT id FROM txn WHERE posted_on BETWEEN '${from}' AND '${to}'`, time_zone: body.time_zone },
        ({ snapshot, decisions, partial, as_of, answers }) => partial && !last ? null
          : paymentReply(search, snapshot, decisions, { period: { from, to }, partial, narrowed: step > 0, now, timeZone, as_of, scoped, answers }));
      if (reply) return reply;
    } catch (failure) {
      if (!NARROW.includes(failure?.code) || last) return unreadPaymentSearch(failure?.code ?? 'MONEY_QUERY_UNAVAILABLE');
    }
  }
}
