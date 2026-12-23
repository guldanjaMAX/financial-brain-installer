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
