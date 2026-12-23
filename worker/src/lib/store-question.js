// Closed forms only. A purchase at a store, a file location or a sales tax
// question must still reach the existing readers.
export const STORE_GUIDE = 'For sales by store or location, store lists, missing months and labor, use the store figures first.';
export const MONTHS = 'January February March April May June July August September October November December'.split(' ');
const month = '(' + MONTHS.map(m => m.slice(0,3) + '(?:' + m.slice(3) + ')?').join('|') + ')';
const compare = new RegExp('^compare (?:sales (?:for )?)?' + month + '(?: (\\d{4}))? (?:and|to|vs) ' + month +
  '(?: (\\d{4}))?(?: sales)? by (?:stores?|locations?)$','i');

export function storeQuestion(question) {
  const q = String(question ?? '').trim().toLowerCase().replace(/’/g,"'").replace(/[?.!]+$/, '')
    .replace(/\s+/g,' ').replace(/^(?:please |can you )/, '').replace(/\bstroes\b/g,'stores');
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
  return labor ? {kind:'labor', name:labor[1]} : null;
}
