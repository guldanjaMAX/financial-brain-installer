const transferVerb = '(?:(?:(?:online|mobile|internet)(?: banking)?|automatic|scheduled|recurring|internal|account|bank|funds|ach) )?(?:transfers?|xfer|xfr|trf|tfr)|(?:incoming |outgoing )?wire(?: transfer)?(?: in| out)?|ach (?:credit|debit)|zelle(?: payment| transfer)?';
const transferLead = new RegExp('^(?:' + transferVerb + ')(?=\\s|$)', 'i');
const directedTransfer = new RegExp('^(' + transferVerb + ') (to|from|into) (.+)$');
const genericTransfer = new RegExp('^(?:' + transferVerb + ')(?: in| out| credit| debit| withdrawal| deposit)?$');
const reference = '(?:ref(?:erence)?|conf(?:irmation)?|trace|transaction(?: id)?|trn|id)\\.?(?: (?:number|no\\.?))?(?:\\s*[:#]+\\s*|\\s+)';
const code = '(?=[a-z0-9/-]*\\d)[a-z0-9]+(?:[-/][a-z0-9]+)*';
const leadingReference = new RegExp('^(' + transferVerb + ') ' + reference + code + ' (?=(?:to|from|into) )', 'i');
const trailingReference = new RegExp('(?:\\s+|\\s*[;,]\\s*)' + reference + code + '\\.?$', 'i');
const trailingDate = /(?:\s+on\s+\d{1,2}-\d{1,2}|\s+(?:on\s+)?(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])))\.?$/i;
const words = value => (String(value || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ');
const safeLabel = value => value.replace(/\d(?:[\s-]*\d){4,}/g, '[redacted]');
const accountLocator = value => value.replace(/^(chk|sav)(?= (?:(?:account|acct) )?(?:ending (?:in )?)?x{0,4}\d{2,4}$)/,
  (_, kind) => kind === 'chk' ? 'checking' : 'savings');

// Trim only bank syntax. An unmarked number can be part of the account
// locator or the party's name, so it stays in the memo.
export function normalizeTransferMemo(value) {
  const memo = String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!transferLead.test(memo)) return memo;
  return memo.replace(leadingReference, '$1 ')
    .replace(trailingReference, '').replace(trailingDate, '').replace(trailingReference, '')
    .replace(/[;,]\s*$/, '').trim();
}

export function directedTransferEndpoints(description) {
  const match = directedTransfer.exec(words(normalizeTransferMemo(description)));
  if (!match) return null;
  const [, verb, direction, locator] = match;
  const bilateral = direction === 'from' && /^(.+?) (?:to|into) (.+)$/.exec(locator);
  return bilateral ? { form: 'bilateral', source: accountLocator(bilateral[1]), destination: accountLocator(bilateral[2]) }
    : { form: 'unary', verb, direction: direction === 'into' ? 'to' : direction, locator: accountLocator(locator) };
}

export function isUnqualifiedWire(endpoint) {
  return endpoint?.form === 'unary' && /^(?:(?:incoming|outgoing) )?wire(?: in| out)?$/.test(endpoint.verb);
}

function plaidDetails(row) {
  return row.plaid_details_json ? JSON.parse(row.plaid_details_json) || {} : {};
}

export const plaidOriginalText = row => plaidDetails(row).original_description || null;

export function bankTransferMemo(row) {
  const original = plaidDetails(row).original_description;
  return transferLead.test(normalizeTransferMemo(original)) ? original : row.description;
}

// A Plaid payment app or financial institution often describes the rail.
// Only merchant and income-source names supply an attributed outside party.
function outsideParties(details) {
  return (details.counterparties || []).filter(party => ['merchant', 'income_source'].includes(party.type));
}

// Plaid's merchant name replaces the bank's own text in description.
export const bankOriginalText = row => plaidDetails(row).original_description || row.description || '';
export const plaidInstitutionNames = row => (plaidDetails(row).counterparties || [])
  .filter(party => party.type === 'financial_institution').map(party => party.name);

export function transferCounterparty(row) {
  const parties = new Set(outsideParties(plaidDetails(row)).map(party => party.name));
  return parties.size === 1 ? [...parties][0] : null;
}

export const hasPlaidOutsideParty = row => Boolean(row.plaid_details_json && outsideParties(plaidDetails(row)).length);

// Plaid stores the merchant name as the description, so the bank's own words
// and the shop terminal are only left in the evidence beside the posting.
export function plaidPosting(row) {
  const details = plaidDetails(row);
  return { text: words(details.original_description || row.description), inStore: details.payment_channel === 'in store' };
}

export function missingPlaidTransferEvidence(error) {
  return [error?.message, error?.cause?.message].some(message =>
    /no such table:\s*(?:main\.)?fin_plaid_transaction_evidence\b/i.test(message || ''));
}

export async function readWithOptionalPlaidTransferEvidence(read) {
  try {
    return await read(true);
  } catch (error) {
    if (!missingPlaidTransferEvidence(error)) throw error;
    // During schema upgrades preserve the existing read with no Plaid evidence.
    return read(false);
  }
}

// Zelle prints a new code after the name on every payment, Wells Fargo a date,
// a reference and a note, Bank of America a quoted note. The person is still
// one group. A name that starts with a phone number keeps its whole text: the
// label hides long numbers, which would merge two people. Readers of the note
// get the whole memo: only this label is trimmed.
const zelleTail = /^(zelle\b.*?\b(?:to|from) (?=\S*[a-z])\S.*?)(?: on \d{1,2}\/\d{1,2} ref\b.*| for ".*"| (?=\S*\d)[a-z0-9]{8,})$/i;

export function transferGroupMemo(row) {
  const raw = bankTransferMemo(row);
  const payee = words(row.payee);
  if (payee && payee !== words(raw) && !genericTransfer.test(payee)) return null;
  const counterparty = transferCounterparty(row);
  if (counterparty) return safeLabel(counterparty);
  const memo = normalizeTransferMemo(raw).replace(zelleTail, '$1');
  return transferLead.test(memo) && memo !== row.description?.trim() ? safeLabel(memo) : null;
}

const outsideTransferWords = /\b(?:client|customer|invoice|sale|sales|payroll|wages|refunds?|refunded|reversals?|reversed|returns?|returned|reimbursement|chargebacks?|revenue|income|bonus|cashback|fees?|interest|payouts?)\b/i;
// Plaid also uses TRANSFER_IN for cash/check deposits and older loan codes.
// Those subtypes, and the corresponding cash withdrawal subtype, stay with
// their existing cash and loan readers.
function plaidTransferCode(row) {
  if (row.source_provider !== 'plaid' || row.basis_state !== 'confirmed') return null;
  const details = plaidDetails(row);
  if (details.payment_channel === 'in store' || outsideParties(details).length ||
      row.category_basis_state === 'confirmed' && row.category &&
        !/^(?:(?:internal |bank )?transfers?|savings)(?:\b|_)/i.test(row.category)) return null;
  const code = details.category_detailed || details.category_primary || row.category || '';
  const prefix = row.direction === 'inflow' ? 'TRANSFER_IN' : 'TRANSFER_OUT';
  if (!(code === prefix || code.startsWith(prefix + '_')) || /_(?:DEPOSIT|CASH_ADVANCES_AND_LOANS|WITHDRAWAL|CRYPTO)$/.test(code)) return null;
  const text = words([row.description, row.payee, details.original_description].filter(Boolean).join(' '));
  if (outsideTransferWords.test(text) || /\b(?:cash|check|cheque|atm|mobile|remote) deposit\b/.test(text)) return null;
  return code;
}

// Banks print a product name or the holder before an account's digits, and use
// verbs outside the closed list. After "to" or "from" the digits of the actual
// counterpart still name it. Other digits, or a wrong kind, veto the match.
const accountDigits = /(?:x{2,}|[*•.]{2,}|\b(?:account|acct|checking|chk|savings|sav|ending)\b[^\d;]{0,12})\d*(\d{4})(?!\d)/gi;
const masksOf = account => [account, ...(account.members || [])].map(a => a.mask).filter(mask => /^\d{4}$/.test(mask || ''));

function namedCounterpart(row, self, other, accounts) {
  const details = plaidDetails(row), theirs = masksOf(other);
  const shared = [...accounts.values()].some(a => a !== other && masksOf(a).some(mask => theirs.includes(mask)));
  const wrongKind = other.account_kind === 'savings' ? /\b(?:checking|chk)\b/i : /\b(?:savings|sav)\b/i;
  let named = null;
  for (const text of [details.original_description, row.description].filter(Boolean)) for (const match of text.matchAll(accountDigits)) {
    if (!shared && masksOf(self).includes(match[1])) continue;
    const [, toward, between] = /.*\b(to|into|from)\b(.*)$/i.exec(text.slice(0, match.index) + match[0]) || [];
    if (shared || !theirs.includes(match[1]) || !toward || wrongKind.test(between) ||
        /from/i.test(toward) !== (row.direction === 'inflow')) return null;
    named = 'exact';
  }
  if (named) return named;
  // A transfer between two banks often names only the other bank. A wire names
  // a bank as its route, so there it says nothing about whose money it is.
  const bank = words(other.institution), said = words([details.original_description, row.description, row.payee].filter(Boolean).join(' '));
  return bank && bank !== words(self.institution) && !/\b(?:\w*wire|wt|via)\b/.test(said) && (' ' + said + ' ').includes(' ' + bank + ' ') ? 'other_bank' : null;
}

function transferLeg(row, self, other, accounts, resolves) {
  if (!plaidTransferCode(row)) return null;
  const details = plaidDetails(row);
  const memo = bankTransferMemo(row);
  const text = words(normalizeTransferMemo(memo));
  const payee = words(row.payee);
  const banks = (details.counterparties || []).filter(party => party.type === 'financial_institution');
  const namesBank = value => banks.some(party => words(party.name) === value);
  const belongsToOther = value => other && resolves(value, other, accounts);
  if (payee && payee !== words(memo) && !genericTransfer.test(payee) && !namesBank(payee) && !belongsToOther(payee)) return null;
  const endpoint = directedTransferEndpoints(memo);
  if (endpoint?.form === 'bilateral') {
    const [posting, peer] = row.direction === 'outflow' ? [endpoint.source, endpoint.destination] : [endpoint.destination, endpoint.source];
    if (resolves(posting, self, accounts) && belongsToOther(peer)) return 'exact';
  } else if (endpoint) {
    if (endpoint.direction !== (row.direction === 'outflow' ? 'to' : 'from')) return null;
    if (belongsToOther(endpoint.locator)) return 'exact';
    if (namesBank(endpoint.locator)) return 'bank';
  } else if (genericTransfer.test(text)) return 'generic';
  return other ? namedCounterpart(row, self, other, accounts) : null;
}

export function possiblePlaidOwnCredit(row, self, accounts, resolves) {
  if (row.direction !== 'inflow' || !['checking', 'savings'].includes(self?.account_kind)) return false;
  const code = plaidTransferCode(row);
  if (!code) return false;
  // An opaque account-transfer label can still be reported as possible own
  // money when the bank did not send any named payer.
  return Boolean(transferLeg(row, self, null, accounts, resolves) ||
    /_(?:ACCOUNT_TRANSFER|SAVINGS)$/.test(code) && !row.payee &&
    !directedTransferEndpoints(bankTransferMemo(row)));
}

// Wires and ACH credits print their sender in a fixed place: after B/O (by
// order of), ORG, ORIG or ORIG CO NAME, or before DES. Other bank lines only
// show a company by its legal form.
const senderField = /(?:^|[\s/])(?:b\/o|orig(?:inator|inating)?(?: (?:co|company))?(?: name)?)\s*:(.*)|[\s/]org\s*=(.*)|^(.+?)\s+des\s*:/i;
const legalForm = /\b(?:inc|incorporated|llc|llp|corp|corporation|ltd|pllc)\b/;
const nameFiller = /^(?:inc|incorporated|llc|llp|lp|corp|corporation|co|company|ltd|limited|pllc|the|and|of|household|family|personal|trust|[a-z])$/;
// These senders, and an ACH entry called a transfer, often carry the owner's
// own or borrowed money. A wire's rail name is not such an entry.
const moneyHouse = /\b(?:bank|credit union|bkg|brokerage|securities|investments?|loans?|lending|lenders?|mortgage|funding|capital|financ(?:e|ial|ing)|title|escrow|schwab|fidelity|vanguard|robinhood|coinbase|merrill|ally|sofi|marcus|goldman sachs|discover|citi|chase|wells fargo|american express|amex)\b/;
const transferEntry = /(?<!\b(?:real time|book|\w*wire) )\b\w*(?:transf|trnsf|xfe?r|tfr)\w*|\bp2p\b/;

// True when the bank's own text names a sender who is neither the owner nor a
// money house. That receipt is somebody's payment, not unlabelled own money.
export function namesOutsideSender(row, owners = []) {
  const text = String(plaidDetails(row).original_description || row.description || '').normalize('NFKC');
  if (transferEntry.test(words(text))) return false;
  const own = owners.flatMap(owner => [owner.legal_name, owner.display_label]).map(words)
    .map(name => ({ name, key: name.split(' ').filter(word => word && !nameFiller.test(word)) })).filter(owner => owner.key.length);
  const field = senderField.exec(text);
  if (field) {
    // The name ends where the next bank field starts. ACH cuts it at 16 letters.
    const sender = words((' ' + (field.slice(1).find(Boolean) || '')).replace(/\s+(?:orig\s+)?\S*[:=#].*$/i, '')), parts = sender.split(' ');
    return Boolean(sender) && !moneyHouse.test(sender) &&
      !own.some(owner => owner.name.startsWith(sender) || owner.key.every(word => parts.includes(word)));
  }
  // Without a sender field the owner can stand beside the payer as receiver.
  const others = own.reduce((rest, owner) => rest.replaceAll(owner.name, ' ').replaceAll(owner.key.join(' '), ' '), words(text));
  return legalForm.test(others) && !moneyHouse.test(others);
}

export function plaidTransferPairEvidence(pair, accounts, resolves) {
  const { out: debitRow, in: creditRow } = pair;
  if (debitRow.source_provider !== 'plaid' || creditRow.source_provider !== 'plaid' ||
      debitRow.direction !== 'outflow' || creditRow.direction !== 'inflow' ||
      debitRow.amount_minor <= 0 || debitRow.amount_minor !== creditRow.amount_minor || debitRow.currency !== creditRow.currency ||
      !(Math.abs(Date.parse(debitRow.posted_on) - Date.parse(creditRow.posted_on)) <= 3 * 86400000)) return null;
  const out = accounts.get(pair.out.effective_account_slug), into = accounts.get(pair.in.effective_account_slug);
  if (!out || !into || out === into ||
      [out, into].some(account => !['checking', 'savings'].includes(account.account_kind) || account.account_kind_balance_conflict)) return null;
  const debit = transferLeg(pair.out, out, into, accounts, resolves);
  const credit = transferLeg(pair.in, into, out, accounts, resolves);
  if (!debit || !credit) return null;
  if (debit === 'exact' || credit === 'exact') {
    // A named institution must agree with the actual other account.
    const agrees = (row, account) => plaidDetails(row).counterparties?.some(party =>
      party.type === 'financial_institution' && words(party.name) === words(account.institution));
    if (debit === 'bank' && !agrees(pair.out, into) || credit === 'bank' && !agrees(pair.in, out)) return null;
    return 'plaid_transfer_endpoint';
  }
  // The caller already established a unique exact-cents/date match. Without
  // a locator, paired account-transfer codes still yield an estimated reading.
  return [debit, credit].every(leg => ['generic', 'other_bank'].includes(leg)) &&
    [pair.out, pair.in].every(row => /_(?:ACCOUNT_TRANSFER|SAVINGS)$/.test(plaidTransferCode(row))) ? 'plaid_transfer_categories' : null;
}
