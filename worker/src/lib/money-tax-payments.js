import { hasTaxPaymentParty } from './clean-money-evidence.js';
import { hasTaxPaymentWording } from './clean-money-risk.js';
import { normalizeLedgerText } from './money-analysis.js';
import { moneyMinorNumber, shownDigits } from './money-format.js';
import { plaidOriginalText } from './transfer-group-label.js';

const taxTypes = new Map([
  ['estimated federal', 'estimated_federal'], ['estimated federal tax', 'estimated_federal'], ['federal estimated tax', 'estimated_federal'],
  ['estimated state', 'estimated_state'], ['estimated state tax', 'estimated_state'], ['state estimated tax', 'estimated_state'],
  ['payroll', 'payroll'], ['payroll tax', 'payroll'], ['payroll taxes', 'payroll'],
  ['other', 'other'], ['other tax', 'other'], ['sales tax', 'other'], ['sales taxes', 'other'], ['not tax', 'not_tax'],
]);

// Property, payroll and state tax bills say "tax" or name the office that collects it. They are listed with the
// type unproved, like the others. A bank text holds 16 characters of that office's name: "GA DEPT OF REVEN".
// Help with taxes and money put aside for taxes are not tax payments.
const taxBill = /\b(?:tax(?:es|ation)?|county treas(?:u|ury?|urer?)?|dep(?:artmen)?t (?:of )?rev(?:e|en|enu|enue)?|cdtfa|edd(?= (?:eft|e ?pay|tax|pay|pmt|pymt|\d)|$))\b/;
const notTaxBill = /\b(?:prep|preparers?|preparation|services?|software|block|hewitt|cpas?|accountants?|accounting|advis[oe]rs?|advisory|consult(?:ants?|ing)?|relief|resolution|defense|solutions?|pros?|professionals?|associates?|attorneys?|law|transfers?|xfers?|trf|tfr|savings|reserves?|refunds?|to tax (?:acct|account|fund)|(?<!commercial )rent|lease|invoices?|liberty tax)\b/;
const namesTaxBill = row => {
  const text = normalizeLedgerText([row.description, row.payee].filter(Boolean).join(' '));
  return taxBill.test(text) && !notTaxBill.test(text);
};

// A payroll company collects tax in a debit of its own, next to net pay and its
// fee. Only the bank's text says which one it is: the payee is the same.
const payrollTaxDebit = /\b(?:gusto|adp|paychex|paycom|paylocity|rippling|onpay|surepayroll|justworks|trinet|patriot software|(?:intuit|quickbooks|square|toast|7shifts|wave) payroll)(?:(?! (?:net|fees?|rem|wages?|pay|invoice|401k|hsa|garnish\w*)\b).){0,80}? (?:payroll ?)?tax(?:es)?\b/;

// Evidence beside the payee's name: the bank's own tax category, or the tax
// debit of a payroll company. Neither one proves the type of tax.
function taxEvidence(row) {
  if (row.provenance === 'feed' && normalizeLedgerText(row.category) === 'government and non profit tax payment') return 'bank_tax_category';
  return payrollTaxDebit.test(normalizeLedgerText([plaidOriginalText(row), row.description].filter(Boolean).join(' '))) ? 'payroll_company_tax_debit' : null;
}

// Read posted debits from the scoped snapshot. A memo year can nominate a
// candidate in a separate period but cannot establish its tax treatment.
export function taxPaymentRows(snapshot, decisions, { from, to }, possibleTaxYear) {
  const byId = new Map(decisions.map(d => [d.id, d]));
  const memoYear = possibleTaxYear === undefined ? null : new RegExp(`\\b${possibleTaxYear}\\b`);
  const rows = [], excluded = [];
  for (const row of [...snapshot.rows, ...snapshot.duplicate_rows]) {
    if (row.direction !== 'outflow' || !(row.amount_minor > 0) || row.posted_on < from || row.posted_on > to) continue;
    if (memoYear && !memoYear.test(row.description ?? '')) continue;
    const decision = byId.get(row.id);
    if (decision && !['ordinary', 'own_transfer', 'likely_duplicate'].includes(decision.money_kind)) continue;
    const category = row.category_basis_state === 'confirmed' ? normalizeLedgerText(row.category) : '';
    const type = taxTypes.get(category);
    // Generic confirmed labels such as Other or Payroll do not nominate a payment on their own.
    const typedTax = type && !['other', 'payroll', 'not tax'].includes(category);
    const flagged = decision?.kind_unproved === 'tax_payment_type_unproved' || decision?.estimate_reason === 'tax_payment_type_unproved';
    // Transfer proof, duplicate precedence and confirmed categories can mask the risk flag.
    const evidence = taxEvidence(row);
    if (!flagged && !typedTax && !evidence && !hasTaxPaymentParty(row) && !hasTaxPaymentWording(row) &&
        (decision?.money_kind === 'own_transfer' || !namesTaxBill(row))) continue;
    const item = {
      id: row.id, tenant_id: row.tenant_id, txn_uid: row.txn_uid, posted_on: row.posted_on,
      payee: row.payee ?? null, amount_minor: row.amount_minor, amount: moneyMinorNumber(row.amount_minor, row.currency), currency: row.currency,
      account_last4: shownDigits(row.account, row.account_label),
      type_status: type ? 'confirmed' : 'type_unproved', tax_type: type ?? null, ...(evidence && { found_by: evidence }),
    };
    if (!item.payee && row.description) item.description = row.description;
    if (memoYear) {
      item.candidate_label = `possibly for ${possibleTaxYear}, paid ${row.posted_on}`;
      item.type_status = 'type_unproved';
      item.tax_type = null;
    } else if (type) item.confirmed_category = row.category;

    if (!decision) excluded.push({ ...item, exclusion_reason: 'duplicate', exclusion_basis: row.reason ?? 'duplicate_feed' });
    else if (decision.money_kind === 'likely_duplicate') excluded.push({ ...item, exclusion_reason: 'duplicate', exclusion_basis: decision.estimate_reason });
    else if (decision.money_kind === 'own_transfer' && (!decision.estimated || decision.kind_proof === 'pair'))
      excluded.push({ ...item, exclusion_reason: 'own_transfer' });
    else if (type === 'not_tax') excluded.push({ ...item, exclusion_reason: 'owner_confirmed_not_tax' });
    else rows.push(item);
  }
  const order = (a, b) => a.posted_on.localeCompare(b.posted_on) || a.id - b.id;
  return memoYear ? rows.sort(order) : [...rows.sort(order), ...excluded.sort(order)];
}

/** The posting year's sum over every payment found. The list can be cut, by max_rows or by the size of the reply. */
export function taxPaymentTotals(posted) {
  const totals = new Map();
  for (const group of taxPaymentPage({ rows: posted }).groups) {
    const key = JSON.stringify([group.tenant_id, group.currency]);
    const total = totals.get(key) ?? { tenant_id: group.tenant_id, currency: group.currency, payments: 0, minor: 0n };
    total.payments += group.count;
    total.minor += BigInt(group.subtotal_minor);
    totals.set(key, total);
  }
  return [...totals.values()].map(({ minor, ...total }) => ({ ...total,
    total_minor: minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : String(minor), covers: 'every payment found in the posting year, listed or not' }));
}

export function taxPaymentPage(result) {
  const rows = [], excluded = [], adjacent_january_candidates = [], grouped = new Map();
  for (const row of result.rows) {
    if (row.exclusion_reason) { excluded.push(row); continue; }
    if (row.candidate_label) { adjacent_january_candidates.push(row); continue; }
    rows.push(row);
    const key = JSON.stringify([row.tenant_id, row.payee, row.currency]);
    const group = grouped.get(key) ?? { tenant_id: row.tenant_id, payee: row.payee, currency: row.currency, count: 0, subtotal_minor: 0n };
    group.count++;
    group.subtotal_minor += BigInt(row.amount_minor);
    grouped.set(key, group);
  }
  const groups = [...grouped.values()].map(group => ({
    ...group, subtotal_minor: group.subtotal_minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(group.subtotal_minor) : String(group.subtotal_minor),
  }));
  return { ...result, rows, row_count: rows.length, excluded, excluded_count: excluded.length, groups, adjacent_january_candidates };
}
