// Does this bank row carry that name? Banks cut names short, glue words
// together and add their own words. A likeness is only ever offered together
// with the bank's own spelling; it never proves who was paid.
import { vendorAliasesFor } from './vendor-aliases.js';

const list = text => new Set(text.split(' '));
const LEGAL = list('inc llc llp ltd corp co company incorporated limited corporation pllc pc plc gmbh lp pbc sa bv');
// Words that say nothing about who was paid.
const PLAIN = list('the and of a an for de la my our services service svc svcs group holdings enterprises solutions international intl ' +
  'usa payment payments pymt pmt pay paid bill bills billing billpay invoice invoices inv accounts receivable support noreply reply ' +
  'com net org www mail email http https ach web ppd ccd tel pos debit credit crd card purchase checkcard check cheque chk online mobile internet ' +
  'transfer xfer autopay auto recurring automatic electronic withdrawal deposit wire outgoing incoming external bank to from on ref reference id trace sent received ' +
  'zelle venmo paypal sq tst sp visa mastercard mc amex ending number num no acct account conf confirmation thank you');
// A shared first word like these joins too many different businesses.
const COMMON = list('american america national first united city state county global general new north south east west central premier best blue green red ' +
  'black white golden gold silver royal pacific atlantic western eastern southern northern sun home house pro smart quality advanced superior ' +
  'universal family community local modern classic great big little open next one san los saint mount lake river valley mountain desert ocean ' +
  'medical dental health legal law tax insurance financial capital consulting management property properties design digital media tech technology ' +
  'systems software cleaning plumbing electric electrical construction roofing landscaping supply store shop market foods auto parts repair ' +
  // States. Four that are also first names (Carolina, Dakota, Georgia, Virginia) are left out.
  'alabama alaska arizona arkansas california colorado connecticut delaware florida hawaii idaho illinois indiana iowa kansas kentucky louisiana maine ' +
  'maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada hampshire jersey mexico york ohio oklahoma oregon pennsylvania ' +
  'rhode island tennessee texas utah vermont washington wisconsin wyoming');

const words = value => (String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/['’`]/g, '').replace(/(?<=\p{L})\s?&\s?(?=\p{L}\b)/gu, '')
  .replace(/\b(\p{L})\.(?=\p{L}\b)/gu, '$1').match(/[\p{L}\p{N}]+/gu) || []);
const telling = tokens => {
  const kept = tokens.filter(word => !LEGAL.has(word) && !PLAIN.has(word));
  if (kept.length) return kept;
  // "PayPal" or "The Card Company" has nothing else to go by.
  const rest = tokens.filter(word => !LEGAL.has(word));
  return rest.length ? rest : tokens;
};

export function wantedName(value) {
  const all = words(value), tokens = telling(all);
  if (!tokens.length) return null;
  const plain = [...new Set([all.join(' '), all.filter(w => !LEGAL.has(w)).join(' '), tokens.join(' ')])];
  return { tokens, joined: tokens.join(''), aliases: [...new Set(plain.flatMap(vendorAliasesFor))] };
}

// Letters swapped, dropped, added or changed: the number of slips.
function slips(a, b, most) {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let before = [], last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    before = last; last = row;
  }
  return last[b.length];
}
const hasDigit = word => /\d/.test(word);
function alike(wanted, seen) {
  if (wanted === seen || wanted === seen + 's' || seen === wanted + 's') return 'equal';
  if (hasDigit(wanted) || hasDigit(seen)) return null;
  const [short, long] = wanted.length < seen.length ? [wanted, seen] : [seen, wanted];
  if (short.length >= 5 && long.startsWith(short) || short.length === 4 && long.length <= 6 && long.startsWith(short)) return 'near';
  if (short.length >= 5 && slips(wanted, seen, long.length >= 9 ? 2 : 1) <= (long.length >= 9 ? 2 : 1)) return 'near';
  // BRGHTWTR for Brightwater: the same letters in order, mostly without vowels.
  if (seen.length >= 4 && seen.length < wanted.length && seen.length * 2 >= wanted.length && seen[0] === wanted[0] &&
      (seen.match(/[aeiou]/g) || []).length <= 1) {
    let at = 0;
    for (const letter of wanted) if (letter === seen[at]) at++;
    if (at === seen.length) return 'squeezed';
  }
  return null;
}

const holds = (tokens, phrase) => ` ${tokens.join(' ')} `.includes(` ${phrase} `);

/** 'same', 'part' (looks alike, but cut short or misspelled) or null. */
export function nameFit(names, text) {
  const all = words(text), seen = all.filter(word => !LEGAL.has(word));
  let best = null;
  for (const name of names) {
    if (name.aliases.some(alias => holds(all, words(alias).join(' '))) || name.joined.length >= 6 && seen.join('').includes(name.joined)) return 'same';
    let equal = 0, near = 0, squeezed = 0, known = false;
    for (const wanted of name.tokens) {
      const likeness = seen.map(word => alike(wanted, word));
      if (likeness.includes('equal')) equal++;
      else if (likeness.includes('near')) near++;
      else if (likeness.includes('squeezed')) squeezed++;
      else continue;
      if (!COMMON.has(wanted) && !hasDigit(wanted) && wanted.length >= 4 && (likeness.includes('equal') || likeness.includes('near'))) known = true;
    }
    if (equal + near === name.tokens.length && equal) return 'same';
    const initials = name.tokens.length >= 3 ? name.tokens.map(word => word[0]).join('') : null;
    if (known || equal + near + squeezed >= 2 || name.tokens.length === 1 && near || initials && seen.includes(initials) ||
        // BRIGHTWATERPLU: one glued word that stops early.
        seen.some(word => word.length >= 8 && word.length > name.tokens[0].length && name.joined.startsWith(word))) best = 'part';
  }
  return best;
}

/** True when the bank shows no name at all, such as "CHECK 1042". */
export const nameless = text => !words(text).some(word => word.length >= 3 && !hasDigit(word) && !PLAIN.has(word) && !LEGAL.has(word));

const codes = value => (String(value ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
const bare = word => word.replace(/^0+(?=\d)/, '');
export function wantedReference(value) {
  const parts = codes(value).filter(word => !['invoice', 'inv', 'bill', 'no', 'number', 'check', 'chk', 'cheque', 'ref'].includes(word));
  const joined = parts.join('');
  return /\d/.test(joined) && joined.length >= 3 ? { joined: bare(joined.replace(/^inv(?=\d)/, '')), long: joined.length >= 5 } : null;
}
export const referenceFit = (reference, text) => {
  const seen = codes(text).map(word => bare(word.replace(/^inv(?=\d)/, '')));
  return seen.includes(reference.joined) || reference.long && seen.join('').includes(reference.joined);
};
