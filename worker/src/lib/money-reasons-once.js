// A money answer says each reason once.
//
// The evidence check writes one sentence for every account, direction and kind
// of uncertain amount, and a second one that asks for its proof. For one
// household that was half of the reply. Lines that say the same share one
// sentence here, and each keeps its own account, amount and dates in it. No
// amount, date or warning is left out: only the words are said once.

import { confidenceText } from './money-confidence.js';

const DAYS = '\\d{4}-\\d{2}-\\d{2} through \\d{4}-\\d{2}-\\d{2}', SPANS = `(?:${DAYS}(?:, ${DAYS})*|the available history)`;
const PROOF = 'posted statement rows, a proved owned counterpart for transfers/payments, or confirmed classification evidence.';
const STATEMENTS = 'Supply complete statements or successfully synced history and confirm these coverage dates.';
const whole = text => new RegExp(`^${text}$`, 's'), literal = text => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const listed = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const upper = text => text[0].toUpperCase() + text.slice(1);

// "Account ending 1000" is "1000" behind "by account ending:".
const short = who => who.replace(/^Account (?:ending )?/, '');
const accounts = items => listed([...new Set(items.map(({ who }) => short(who)))]);
const oneDay = text => text.replace(/(\d{4}-\d{2}-\d{2}) through \1/g, '$1');
/** "by account: 1000: $5.00 of inflow, $7.00 of outflow (postings …); 1001: …". What one account shares is said once too. */
function perAccount(items) {
  const rows = [];
  for (const { who, own, after = '' } of items) {
    const last = rows.at(-1);
    if (last?.who === who && last.after === after) last.own.push(own); else rows.push({ who, after, own: [own] });
  }
  return `by account${items.every(({ who }) => who.startsWith('Account ending ')) ? ' ending' : ''}: ` +
    rows.map(({ who, own, after }) => oneDay(`${short(who)}: ${own.join(', ')}${after && ` (${after})`}`)).join('; ');
}

const counted = items => items.map(({ who, count, sums }) => ({ who, own: `${count} with ${sums}` }));
/** "USD $5.00 and USD $7.00 for one, USD $9.00 for two". Two equal amounts can be two payments, so both stay. */
function perParty(items) {
  const parties = new Map();
  for (const { own } of items) {
    const [, amount, party] = /^([A-Z]{3} \S+)( for .+)$/s.exec(own) ?? [, own, ''];
    if (parties.has(party)) parties.get(party).push(amount); else parties.set(party, [amount]);
  }
  return [...parties].map(([party, amounts]) => listed(amounts) + party).join(', ');
}

// [the line, its shared sentence]. Lines come together when these groups are
// the same. Every other group is the own part of one line and stays in it.
const SHARED = ['kind', 'span', 'rest', 'ending', 'joint'];
const PARTY = [whole('(?<own>.*?) (?<rest>has no complete party type certificate: .*)'), items => `${perParty(items)}. Each ${items[0].rest}`];
const ESTIMATE = [whole('(?<own>.+ rests on .+?\\.) (?<rest>These estimated dollars keep their current treatment in the figure\\. Confirm these rows\\.)'),
  items => `${items.map(({ own }) => own).join(' ')} ${items[0].rest}`];
const KIND = '(?<who>Account ending .+?)', AMOUNT = '[A-Z]{3} \\S+ \\((?:inflow|outflow)\\), .+';
// The same words about several accounts. A line with an amount or a count stays on its own: it could be read as one sum.
const SAME = [whole('(?<who>Account (?<ending>ending )?\\d{4})(?<joint>: | has | is )(?<rest>(?:\\D|\\d{4}-\\d{2}-\\d{2})+)'), items =>
  items.length < 2 || new Set(items.map(({ who }) => who)).size < 2 ? null
    : `Accounts ${items[0].ending ?? ''}${accounts(items)}${{ ': ': ': ', ' has ': ' have ', ' is ': ' are ' }[items[0].joint]}${items[0].rest}`];
// The party lines hold words from the bank, so they are recognised first.
const REASONS = [
  PARTY,
  [whole(`${KIND} has (?<kind>[a-z][a-z ;]+): (?<own>${AMOUNT})\\.`), items => `${upper(items[0].kind)}, ${perAccount(items)}.`],
  [whole(`${KIND}(?:: bank history only starts (?<start>\\d{4}-\\d{2}-\\d{2}); it)? has (?<count>\\d+ days) without confirmed complete coverage: (?<days>${DAYS}); missing dollar impact is unknown\\.`),
    items => `Days without confirmed complete coverage; their missing dollar impact is unknown. ${upper(perAccount(items.map(({ who, count, days, start }) =>
      ({ who, own: `${count} (${days}${start ? `; bank history only starts ${start}` : ''})` }))))}.`],
  [whole('(?<who>.*?Account .+?): (?<own>\\S+ of (?:inflow|outflow)) for (?<span>.+) \\((?<after>postings .+)\\) have unproved income, expense or payment membership\\.'),
    items => `Unproved income, expense or payment membership for ${items[0].span}, ${perAccount(items)}.`],
  [whole(`(?<who>.*?Account .+?): (?<own>${SPANS}) unverified; amount not known yet; (?<after>rows seen .+)\\.`),
    items => `Unverified, amount not known yet, ${perAccount(items)}.`],
  [whole('(?<who>.*?Account .+?): (?<own>\\S+) may repeat another posting for (?<span>.+?); (?<rest>it may be counted twice, .+)\\.'),
    items => `May repeat another posting for ${items[0].span}; ${items[0].rest}, ${perAccount(items)}.`],
  [whole('(?<who>.*?Account .+?): (?<count>\\d+) pending rows for (?<span>.+?), (?<sums>\\S+ inflow and \\S+ outflow), are excluded\\.'),
    items => `Pending rows for ${items[0].span} are excluded, ${perAccount(counted(items))}.`],
  [whole('(?<who>.*?Account .+?): (?<count>\\d+) stale pending holds older than 14 days, (?<sums>\\S+ inflow and \\S+ outflow); status unknown\\.'),
    items => `Stale pending holds older than 14 days, status unknown, ${perAccount(counted(items))}.`],
  [whole(`(?<who>.*?Account .+?): possible feed hole (?<own>${SPANS}) in a busy account; amount not known yet\\.`),
    items => `Possible feed hole in a busy account, amount not known yet, ${perAccount(items)}.`],
  ESTIMATE, SAME,
];
// A check that repeats the account, amount and dates of its reason points to
// that reason instead. Without the reason beside it, it keeps them.
const RESOLVE = `${KIND}: resolve (?<kind>[a-z][a-z ;]+): (?<own>${AMOUNT}) with ${literal(PROOF)}`;
const SUPPLY = `${KIND}: (?<own>${DAYS}) \\((?<count>\\d+) days\\)\\. ${literal(STATEMENTS)}`;
const SUPPLIES = [whole(`(?<own>Account ending [0-9]{4}: .*?\\.) (?<rest>${literal(STATEMENTS)})`), items => `${items.map(({ own }) => own).join(' ')} ${items[0].rest}`];
const checksBeside = reasons => {
  const known = new Set(reasons.map(line => line.replace(/: bank history only starts [\d-]+; it has /, ' has ')));
  return [
    [whole(RESOLVE), items => `Resolve each listed ${listed([...new Set(items.map(({ kind }) => kind.split(';')[0]))])} with ${PROOF}`,
      ({ who, kind, own }) => known.has(`${who} has ${kind}: ${own}.`)],
    [whole(SUPPLY), items => `Accounts ending ${accounts(items)}: supply complete statements or successfully synced history for the listed days without confirmed coverage, and confirm these coverage dates.`,
      ({ who, own, count }) => known.has(`${who} has ${count} days without confirmed complete coverage: ${own}; missing dollar impact is unknown.`)],
    [whole(RESOLVE), items => `Resolve ${items[0].kind}, ${perAccount(items)}, with ${PROOF}`],
    SUPPLIES,
    [whole(`(?<who>.*?Account .+?): a complete dated statement or verified feed coverage for (?<own>${SPANS})\\.`),
      items => `A complete dated statement or verified feed coverage, ${perAccount(items)}.`],
    SAME,
  ];
};

function once(lines, families) {
  const groups = new Map();
  const keys = lines.map(text => {
    for (const [number, [pattern, , beside]] of families.entries()) {
      const found = pattern.exec(text)?.groups;
      if (!found || beside && !beside(found)) continue;
      const key = JSON.stringify([number, ...beside ? [] : SHARED.map(name => found[name])]);
      const group = groups.get(key);
      if (group) group.items.push(found); else groups.set(key, { text, say: families[number][1], items: [found] });
      return key;
    }
    // Exactly the same sentence says nothing new. Two equal amounts can be two payments.
    const key = /\d[.,]\d|[$€£]\d/.test(text) ? Symbol() : text;
    if (!groups.has(key)) groups.set(key, { text, items: [] });
    return key;
  });
  const place = new Map([...groups.keys()].map((key, position) => [key, position]));
  return { lines: [...groups.values()].map(({ text, say, items }) => items.length > 1 && say(items) || text), indexes: new Map(keys.map((key, at) => [at, place.get(key)])) };
}

/** One assessment with each reason and each check once. A measured gap says which line is its own. */
function assessmentOnce({ gaps, selection_gaps, ...assessment }, forReasons, forChecks) {
  const reasons = once(assessment.reasons, forReasons), checks = once(assessment.missing, forChecks(assessment.reasons));
  const reasonAt = new Map(assessment.reasons.map((text, at) => [text, at])), checkAt = new Map(assessment.missing.map((text, at) => [text, at]));
  const compact = ({ why, missing, reason_index = reasonAt.get(why), missing_index = checkAt.get(missing), ...gap }) => ({
    ...gap,
    ...(reasons.indexes.has(reason_index) ? { reason_index: reasons.indexes.get(reason_index) } : why !== undefined && { why }),
    ...(checks.indexes.has(missing_index) ? { missing_index: checks.indexes.get(missing_index) } : missing !== undefined && { missing }),
  });
  if (gaps) assessment.gaps = gaps.map(compact);
  if (selection_gaps?.length) {
    const repeated = new Set((assessment.gaps ?? []).map(gap => JSON.stringify(gap)));
    const extra = selection_gaps.map(compact).filter(gap => !repeated.has(JSON.stringify(gap)));
    if (extra.length) assessment.selection_gaps = extra;
  }
  return { ...assessment, reasons: reasons.lines, missing: checks.lines };
}

/**
 * A money reply with each reason once, in both of its assessments. The text
 * that was made from the same lines is left out. Any other warning text stays.
 */
export function replyOnce(input, forReasons = REASONS, forChecks = checksBeside) {
  const result = { ...input };
  for (const field of ['confidence', 'answer_confidence']) {
    const original = input[field], text = field + '_text';
    if (!Array.isArray(original?.reasons) || !Array.isArray(original.missing)) continue;
    if (result[text] === confidenceText(original)) delete result[text];
    result[field] = assessmentOnce(original, forReasons, forChecks);
  }
  return result;
}

/**
 * The reply whose size decides what is sent. Only the party lines and the
 * coverage dates share their words in it. With every shared sentence counted,
 * the room that they free would be filled with more evidence again.
 */
export const replyForSize = input => replyOnce(input, [PARTY], () => [SUPPLIES]);
