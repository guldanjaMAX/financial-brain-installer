import { limitMoneyConfidence, unknownMoneyConfidence } from './money-confidence.js';

const report = (pack, kind) => pack.reports.find(member => member.kind === kind && !member.referenceOnly);
const amount = (row, column = 0) => row?.values[column]?.minor === undefined ? null : BigInt(row.values[column].minor);
const at = (member, label) => amount(member.rows.find(row => row.label === label));
const sum = (values) => values.reduce((total, value) => total + value, 0n);
const group = (rows, name) => rows.filter(row => row.label.startsWith(`${name}: `));
const mapAmounts = (rows, value = amount) => new Map(rows.map(row => [row.label, value(row)]));
const mapsMatch = (left, right) => left.size === right.size && [...left].every(([key, value]) => value === right.get(key));

function groupTotal(member, name, totalLabel) {
  const rows = group(member.rows, name);
  const total = at(member, totalLabel);
  const values = rows.map(row => amount(row));
  if (!rows.length || total === null || values.includes(null) || sum(values) !== total) return null;
  return total;
}

function profitLoss(member) {
  const income = groupTotal(member, 'Income', 'Total Income');
  const expenses = groupTotal(member, 'Expense', 'Total Expenses');
  const net = at(member, 'Net Income');
  const knownTotals = new Set(['Total Income', 'Total Expenses', 'Net Income']);
  if (income === null || expenses === null || net === null || income - expenses !== net ||
      member.rows.some(row => !knownTotals.has(row.label) && !/^(?:Income|Expense): .+/u.test(row.label))) return null;
  return { net, income, expenses };
}

function balanceSheet(member) {
  const asset = groupTotal(member, 'Asset', 'Total Assets');
  const liability = groupTotal(member, 'Liability', 'Total Liabilities');
  const equity = groupTotal(member, 'Equity', 'Total Equity');
  const knownTotals = new Set(['Total Assets', 'Total Liabilities', 'Total Equity']);
  return asset !== null && liability !== null && equity !== null && asset === liability + equity &&
    member.rows.every(row => knownTotals.has(row.label) || /^(?:Asset|Liability|Equity): .+/u.test(row.label));
}

function trialBalance(member) {
  const total = member.rows.find(row => row.label === 'Total');
  const rows = member.rows.filter(row => row !== total);
  const debit = rows.map(row => amount(row, 0)), credit = rows.map(row => amount(row, 1));
  if (!rows.length || debit.some(value => value === null || value < 0n) || credit.some(value => value === null || value < 0n) ||
      debit.some((value, index) => value > 0n && credit[index] > 0n) ||
      amount(total, 0) !== sum(debit) || amount(total, 1) !== sum(credit) || amount(total, 0) !== amount(total, 1)) return null;
  return mapAmounts(rows, row => amount(row, 0) - amount(row, 1));
}

function independentTrialAccounts(sheet, ytd) {
  const accounts = [
    ...group(sheet.rows, 'Asset').map(row => [row.label, amount(row)]),
    ...[...group(sheet.rows, 'Liability'), ...group(sheet.rows, 'Equity').filter(row => row.label !== 'Equity: Net Income'),
      ...group(ytd.rows, 'Income')].map(row => [row.label, -amount(row)]),
    ...group(ytd.rows, 'Expense').map(row => [row.label, amount(row)]),
  ];
  return new Map(accounts);
}

const ageing = [
  ['ar_aging', 'A/R aging', 'Customer', 'Total A/R', 'Asset: Accounts Receivable'],
  ['ap_aging', 'A/P aging', 'Vendor', 'Total A/P', 'Liability: Accounts Payable'],
];

export function reconcileMonthlyPack(pack, { now = Date.now() } = {}) {
  const findings = [];
  const issue = (code, detail, conflict = false) => findings.push({ code, detail, conflict });
  const monthly = report(pack, 'profit_loss_month');
  const ytd = report(pack, 'profit_loss_ytd');
  const sheet = report(pack, 'balance_sheet');
  const trial = report(pack, 'trial_balance');
  const current = monthly && profitLoss(monthly);
  const year = ytd && profitLoss(ytd);
  const balance = sheet && balanceSheet(sheet);
  const trialAccounts = trial && trialBalance(trial);
  const reviewed = pack.reviewed;
  if (!monthly) issue('monthly_missing', 'The monthly profit and loss with readable spreadsheet or CSV amounts is missing.');
  else if (!current) issue('monthly_totals_conflict', 'The detail rows and printed monthly profit and loss totals could not be tied.', true);
  if (!ytd) issue('ytd_missing', 'The year-to-date profit and loss is missing.');
  else if (!year) issue('ytd_totals_conflict', 'The detail rows and printed year-to-date profit and loss totals could not be tied.', true);
  if (current && year && monthly.start === ytd.start && (current.income !== year.income || current.expenses !== year.expenses)) {
    issue('same_period_profit_loss_mismatch', 'The monthly and year-to-date profit and loss cover the same dates and their totals differ.', true);
  }
  if (!sheet) issue('balance_sheet_missing', 'The closing balance sheet is missing.');
  else if (!balance) issue('balance_equation_mismatch', 'The balance sheet totals could not be tied to the detail or to assets equalling liabilities plus equity.', true);
  if (!trial) issue('trial_balance_missing', 'The closing trial balance is missing.');
  else if (!trialAccounts) issue('trial_balance_mismatch', 'The trial balance detail, printed debits and printed credits could not be tied.', true);
  if (year && balance && at(sheet, 'Equity: Net Income') !== year.net) {
    issue('ytd_equity_mismatch', 'Year-to-date net income did not tie to the balance sheet net income line.', true);
  }
  if (trialAccounts && balance && year && !mapsMatch(trialAccounts, independentTrialAccounts(sheet, ytd))) {
    issue('trial_account_mismatch', 'The trial balance accounts did not tie to the balance sheet and year-to-date profit and loss.', true);
  }
  if (!reviewed) {
    issue('review_missing', 'A reviewer’s independent expected net income and trial balance accounts are missing.');
  } else {
    if (current && BigInt(reviewed.netIncomeMinor) !== current.net) {
      issue('reviewed_net_mismatch', 'The printed net income and the reviewer’s expected amount differ.', true);
    }
    const expected = new Map(reviewed.trialAccounts.map(row => [row.account, BigInt(row.minor)]));
    if (trialAccounts && (expected.size !== reviewed.trialAccounts.length || !mapsMatch(trialAccounts, expected))) {
      issue('reviewed_trial_mismatch', 'The trial balance accounts and the reviewer’s expected amounts differ.', true);
    }
    const at = Date.parse(reviewed.at);
    const newest = Math.max(...pack.reports.flatMap(member => member.originals.map(original => Date.parse(original.exportedAt))));
    if (!Number.isFinite(at) || at < newest || at > now) {
      issue('review_stale', 'The latest exports have no dated close review that covers this revision.');
    }
  }
  for (const [kind, title, prefix, totalLabel, controlLabel] of ageing) {
    const member = report(pack, kind);
    if (!member) {
      const control = sheet ? at(sheet, controlLabel) : null;
      if (!pack.notApplicable.includes(kind) || (control !== null && control !== 0n)) {
        issue(`${kind}_missing`, `${title} is missing for the close.`);
      }
      continue;
    }
    const agingTotal = groupTotal(member, prefix, totalLabel);
    if (agingTotal === null || member.rows.some(row => row.label !== totalLabel && !row.label.startsWith(`${prefix}: `))) {
      issue(`${kind}_totals_conflict`, `The ${title} detail and its printed total could not be tied.`, true);
    } else if (pack.basis !== 'accrual' || !balance || member.end !== sheet.end) {
      issue(`${kind}_not_comparable`, `${title} lacks a comparable accrual balance sheet for the same close and filters.`);
    } else if (agingTotal !== at(sheet, controlLabel)) {
      issue(`${kind}_control_mismatch`, `The ${title} total differs from the balance sheet control account.`, true);
    }
  }
  const hasNativeReference = monthly?.originals.some(original => original.format === 'pdf');
  if (monthly && !hasNativeReference) issue('independent_pdf_missing', 'The native PDF reference for the monthly net income line is missing.');
  const selected = current && !findings.some(row => ['reviewed_net_mismatch', 'same_period_profit_loss_mismatch'].includes(row.code))
    ? current.net : null;
  const duplicateCopies = pack.reports.reduce((count, member) => count + member.originals.length - 1, 0);
  const verified = { level: 'High', percent: 100, reasons: [], missing: [] };
  const assessment = selected === null ? unknownMoneyConfidence() : findings.reduce((score, finding) =>
    limitMoneyConfidence(score, finding.detail, finding.detail, finding.conflict ? 69 : 89), verified);
  return { selected, monthly, findings, duplicateCopies, assessment };
}
