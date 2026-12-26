// Closed forms only. A purchase at a store, a file location or a sales tax
// question must still reach the existing readers.
export const STORE_GUIDE = 'For sales by store or location, store lists, missing months and labor, use the store figures first.';
export const MONTHS = 'January February March April May June July August September October November December'.split(' ');
const month = '(' + MONTHS.map(m => m.slice(0,3) + '(?:' + m.slice(3) + ')?').join('|') + ')';
const compare = new RegExp('^compare (?:sales (?:for )?)?' + month + '(?: (\\d{4}))? (?:and|to|vs) ' + month +
  '(?: (\\d{4}))?(?: sales)? by (?:stores?|locations?)$','i');

// Only remove a date in one of the supported positions. An unknown filter
// must never silently turn into the default (last full month).
const periodWord = "(?:this month|last month|" + month + "(?: (\\d{4}))?)";
const endPeriod = new RegExp(" (?:(?<!bring )in |for |during )?(" + periodWord + ")$","i");
const startPeriod = new RegExp("^(" + periodWord + ")(?:'s)? ","i");
const middlePeriod = new RegExp(" (" + periodWord + ") (?=by (?:store|location)s?$)","i");
const metric = '(?:(?:total|net) )?(?:sales|revenue)';
const byPlace = '(?:by (?:store|location)s?|(?:for |at |from |in )?(?:each|every) (?:store|location))';
const byStore = new RegExp('^(?:' + metric + ' ' + byPlace + '|(?:store|location) ' + metric + ')$');
const rank = new RegExp('^(?:(?:which|what) (?:store|location) (?:sells the most|sold the most|made the most money|(?:has|had) the (?:most|highest|best) ' + metric + ')|rank (?:stores|locations) by ' + metric + ')$');
const sold = /^(?:how much|what|how much money|how much revenue) (?:did|has|have|does) (.+?) (?:sell|sold|bring in|make|do in sales)$/;
const named = new RegExp('^(?:' + metric + ' (?:at|for|from|in) (.+)|(.+?)(?:\\x27s)? ' + metric + ')$');
const bankTerms = /\b(?:bank|deposit(?:ed|s)?|checking|savings|payments?|paid|pay|fees?|refunds?|tax(?:es)?|charges?|transfers?|account|payouts?|spend|spent|card|loan|cash|withdrawals?|balance)\b/;

function salesQuestion(question) {
  if (bankTerms.test(question)) return null;
  let q = question.replace(/^(?:show(?: me)?|give me|tell me|compare|break down|what (?:was|were|is|are)|what's) /,'')
    .replace(/^(?:our|my|the) /,'');
  const when = endPeriod.exec(q) || startPeriod.exec(q) || middlePeriod.exec(q);
  if (when) q = q.replace(when[0],' ').trim().replace(/^(?:our|my|the) /,'');
  const date = when?.[2] ? { month:[when[2],when[3]] } : { current:when?.[1]==='this month' };
  if (rank.test(q)) return {kind:'rank',...date};
  if (byStore.test(q) || /^how did (?:my |our |the )?(?:stores|locations) do$/.test(q) ||
      /^how much (?:did|have) (?:we|i) (?:sell|sold) (?:at each|by|in each|at every) (?:store|location)$/.test(q))
    return {kind:'period',...date};
  const sale = sold.exec(q);
  if (sale && /^(?:each|every) (?:store|location)$/.test(sale[1])) return {kind:'period',...date};
  const match = named.exec(q);
  const name = sale?.[1] || match?.[1] || match?.[2];
  // Require an explicit store context. A sale of a security, a company
  // revenue question or an email search is not a location lookup.
  if (!name || !/\b(?:store|location)\b/.test(name) || !/^[\p{L}\d &.'()-]{1,100}$/u.test(name) ||
      /\b(?:by|for|each|every|and|or|excluding|except|all|from|to|about|sales|report|last|this|with|without|in|email)\b/.test(name)) return null;
  return {kind:'period',name,...date};
}

export function storeQuestion(question) {
  const q = String(question ?? '').trim().toLowerCase().replace(/’/g,"'").replace(/[?.!]+$/, '')
    .replace(/\s+/g,' ').replace(/^(?:please |(?:can|could|would) you (?:please )?)/, '').replace(/\bstroes\b/g,'stores');
  if (/^(?:(?:what are|which|list|show me) )?(?:all (?:of )?)?(?:my |the |our )?(?:stores|locations)(?: (?:you know about|do you know about|do (?:we|i) have))?$/.test(q))
    return { kind:'list' };
  if (/^(?:which|what) (?:stores|locations) (?:did not|didn't|haven't|have not) report(?: (?:this|last) month)?$/.test(q))
    return { kind:'missing', last:q.endsWith('last month') };
  if (/^(?:which|what) (?:store|location) (?:sells the most|sold the most|has the (?:most|highest) sales)(?: (?:this|last) month)?$/.test(q))
    return { kind:'rank', current:q.endsWith('this month') };
  if (/^(?:how did (?:my |our |the )?(?:stores|locations) do|(?:show me )?(?:my )?sales by (?:store|location)) (?:last|this) (?:week|month)$/.test(q))
    return { kind:'period', week:q.endsWith('week'), current:q.includes(' this ') };
  const pair = compare.exec(q);
  if (pair) return { kind:'compare', pair:pair.slice(1) };
  const labor = /^(?:what is|what's|whats|show me) (?:(?:store|location) )?([\p{L}\d &.'-]{1,90})'s labou?r (?:percent(?:age)?|%)$/u.exec(q);
  return labor ? {kind:'labor', name:labor[1]} : salesQuestion(q);
}
