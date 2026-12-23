// A feed without structured transfer data still prints the last four digits of the
// other account in the bank text. When those digits name exactly one connected
// account, they are identity, and both legs together are proof of an own movement.
// A fee, an outside payee, an unknown number or a wrong direction vetoes the pair.
const bankTextRow = row => row.source_provider === 'simplefin' || !row.source_provider;
const fromFeed = row => row.source_provider === 'simplefin';
const NOT_A_MOVEMENT = /\b(?:customer|client|invoice|refund|refunded|returned|reversal|reversed|chargeback|charge|fee|interest)\b/;
const markedDigits = text => [...String(text || '').matchAll(/(?:\b(?:ending(?: in)?|card|x+)|[.*•]{2,})\s*(\d{4})\b/gi)];
const holders = (digits, accounts) => [...accounts.values()].filter(a => (a.members || [a]).some(m => m.mask === digits));
const namesOnly = (row, other, accounts) => {
  const refs = markedDigits(row.description);
  return refs.length > 0 && refs.every(ref => {
    const named = holders(ref[1], accounts);
    return named.length === 1 && named[0] === other;
  }) ? refs : null;
};

/** 'transfer', 'card_payment' or null. `rules` are the reader's own vetoes and text form. */
export function digitPairKind(pair, accounts, { normalize, outsidePayee, expenseCategory }) {
  const legs = [pair.out, pair.in];
  const from = accounts.get(pair.out.effective_account_slug), to = accounts.get(pair.in.effective_account_slug);
  if (!from || !to || from === to || pair.out.direction !== 'outflow' || pair.in.direction !== 'inflow' ||
      !(pair.out.amount_minor > 0) || pair.out.amount_minor !== pair.in.amount_minor || pair.out.currency !== pair.in.currency ||
      !legs.some(fromFeed) || !legs.every(bankTextRow) || legs.some(row => row.basis_state !== 'confirmed') ||
      [from, to].some(account => account.account_kind_balance_conflict) || !['checking', 'savings'].includes(from.account_kind)) return null;
  if (legs.some(row => NOT_A_MOVEMENT.test(normalize(row.description)) || expenseCategory(row) || outsidePayee(row, accounts))) return null;
  const sent = namesOnly(pair.out, to, accounts);
  if (!sent) return null;
  if (to.account_kind === 'card') return /\b(?:payment|autopay|pmt|pymt|epay)\b/.test(normalize(pair.out.description)) &&
    /^(?:(?:autopay|auto|online|automatic|mobile|internet) )*payment (?:thank you|received)(?: thank you)?$/.test(normalize(pair.in.description)) ? 'card_payment' : null;
  const received = namesOnly(pair.in, from, accounts);
  if (!['checking', 'savings'].includes(to.account_kind) || !received) return null;
  const says = (refs, word) => refs.every(ref => (/.*\b(to|into|from)\b/is.exec(ref.input.slice(0, ref.index))?.[1] || '').toLowerCase().replace('into', 'to') === word);
  return says(sent, 'to') && says(received, 'from') ? 'transfer' : null;
}

/** Pairs settled one to one by digits. Equal amounts that only meet by chance do not compete with them. */
export function digitPairs(rows, accounts, rules) {
  const groups = new Map(), found = [];
  for (const row of rows) {
    if (!(row.amount_minor > 0) || !row.posted_on || !bankTextRow(row)) continue;
    const key = `${row.currency}|${row.amount_minor}`;
    if (!groups.has(key)) groups.set(key, { out: [], in: [] });
    groups.get(key)[row.direction === 'outflow' ? 'out' : 'in'].push(row);
  }
  for (const group of groups.values()) for (const out of group.out) for (const incoming of group.in)
    if (Math.abs(Date.parse(out.posted_on) - Date.parse(incoming.posted_on)) <= 3 * 86400000 && digitPairKind({ out, in: incoming }, accounts, rules))
      found.push({ out, in: incoming });
  const uses = side => { const n = new Map(); for (const pair of found) n.set(pair[side].id, (n.get(pair[side].id) || 0) + 1); return n; };
  const outs = uses('out'), ins = uses('in');
  return found.filter(pair => outs.get(pair.out.id) === 1 && ins.get(pair.in.id) === 1);
}

// A bare number after PAYMENT isn't a general account locator. Only use it
// for a spending estimate when the caller found a unique reciprocal pair.
export function acknowledgedRepayment(pair, accounts, normalize) {
  const { out, in: credit } = pair;
  const source = accounts.get(out.effective_account_slug), target = accounts.get(credit.effective_account_slug);
  if (!['checking', 'savings'].includes(source?.account_kind) || !['card', 'loan'].includes(target?.account_kind) ||
      source.account_kind_balance_conflict || target.account_kind_balance_conflict ||
      ![out, credit].every(r => fromFeed(r) && r.basis_state === 'confirmed' && !r.category) ||
      out.direction !== 'outflow' || credit.direction !== 'inflow' || out.currency !== credit.currency ||
      !(out.amount_minor > 0) || out.amount_minor !== credit.amount_minor ||
      !(Math.abs(Date.parse(out.posted_on) - Date.parse(credit.posted_on)) <= 3 * 86400000)) return null;
  const paid = normalize(out.description), receipt = normalize(credit.description);
  const match = /^(?:(.+?) )?(credit card|card|visa|mastercard|home loan|loan) payment (\d{4})$/.exec(paid);
  if (!match || NOT_A_MOVEMENT.test(paid) || holders(match[3], accounts).length !== 1 || match[3] !== target.mask) return null;
  const loan = match[2].endsWith('loan');
  if (loan !== (target.account_kind === 'loan') ||
      !(loan ? /^(?:loan )?payment received$/ : /^payment (?:thank you|received)$/).test(receipt)) return null;
  const issuer = new Set(normalize(target.institution).split(' '));
  if (match[1] && match[1].split(' ').some(word => !issuer.has(word))) return null;
  const words = new Set((paid + ' ' + receipt + (loan ? '' : ' card')).split(' '));
  if ([out, credit].some(r => normalize(r.payee).split(' ').some(word => word && !words.has(word)))) return null;
  return target.account_kind;
}
