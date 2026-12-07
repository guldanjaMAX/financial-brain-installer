import { moneyMinorDigits } from './money-format.js';
import { scanEnvelope } from './secret-scan.js';
import { sha256Hex } from './auth-store.js';
import { REPORT_SOURCE_PREFIX } from './monthly-report-contract.js';

export const REPORT_PACK_ROUTE = '/api/admin/brain/monthly-report-pack';
export const REPORT_PACK_MAX_FILE_BYTES = 400_000;
const id = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const hash = /^[a-f0-9]{64}$/u;
const titles = Object.freeze({
  profit_loss_month: 'Profit and Loss', profit_loss_ytd: 'Profit and Loss',
  balance_sheet: 'Balance Sheet', trial_balance: 'Trial Balance',
  ar_aging: 'A/R Aging Summary', ap_aging: 'A/P Aging Summary', general_ledger: 'General Ledger',
});
export const MONTHLY_REPORT_KINDS = Object.freeze(Object.keys(titles));
const snapshotKinds = new Set(['balance_sheet', 'trial_balance', 'ar_aging', 'ap_aging']);
const optionalKinds = new Set(['ar_aging', 'ap_aging', 'general_ledger']);
const currencyCodes = new Set(['USD', 'CAD', 'GBP', 'EUR']);
const scales = new Map([['whole', 0], ['thousands', 3]]);
const clockPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const clean = (text, length) => typeof text === 'string' && text.length > 0 && text.length <= length &&
  text.trim() === text && !/[\p{Cc}\p{Cf}]/u.test(text);

export class MonthlyPackError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const requirePack = (condition, code) => { if (!condition) throw new MonthlyPackError(code); };

function instant(value) {
  if (typeof value !== 'string' || !clockPattern.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();
  return (value === iso || value.replace(/Z$/u, '.000Z') === iso) ? iso : null;
}

export function monthlyPackSelection(input) {
  const { company, month, basis, currency, scale, filters, fiscalStartMonth = 1 } = input ?? {};
  requirePack(typeof company?.id === 'string' && id.test(company.id) && typeof company?.source === 'string' && id.test(company.source), 'company_binding_invalid');
  requirePack(!company.source.startsWith(REPORT_SOURCE_PREFIX) || company.source === REPORT_SOURCE_PREFIX + company.id,
    'report_feed_binding_invalid');
  requirePack(typeof month === 'string' && /^20\d\d-(?:0[1-9]|1[0-2])$/u.test(month), 'period_invalid');
  requirePack(basis === 'cash' || basis === 'accrual', 'basis_invalid');
  requirePack(currencyCodes.has(currency) && scales.has(scale) && clean(filters, 200) &&
    Number.isInteger(fiscalStartMonth) && fiscalStartMonth >= 1 && fiscalStartMonth <= 12, 'report_scope_invalid');
  return { company: { id: company.id, source: company.source }, month, basis, currency, scale, filters, fiscalStartMonth };
}

export function monthlyReportPeriod(month, fiscalStartMonth = 1) {
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5));
  const end = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const fiscalYear = monthNumber < fiscalStartMonth ? year - 1 : year;
  return { start: `${month}-01`, end, fiscalStart: `${fiscalYear}-${String(fiscalStartMonth).padStart(2, '0')}-01` };
}

export function reportMinorAmount(display, currency, scale) {
  requirePack(currencyCodes.has(currency) && scales.has(scale) && typeof display === 'string', 'amount_invalid');
  const match = /^(-|\()?(\d{1,3}(?:,\d{3})+|\d{1,16})(?:\.(\d{1,5}))?(\))?$/u.exec(display);
  requirePack(match && Boolean(match[1] === '(') === Boolean(match[4]), 'amount_invalid');
  const [, sign, whole, fraction = ''] = match;
  const digits = moneyMinorDigits(currency) + scales.get(scale);
  requirePack(fraction.length <= digits && whole.length <= 22, 'amount_precision_unsupported');
  const units = BigInt(whole.replaceAll(',', '') + fraction.padEnd(digits, '0'));
  return (sign ? -units : units).toString();
}

function readGrid(file, selection, cutoff) {
  const { kind, name, format, grid, sheet, pages } = file;
  const { company, month, fiscalStartMonth, basis, currency, scale, filters } = selection;
  const period = monthlyReportPeriod(month, fiscalStartMonth);
  const snapshot = snapshotKinds.has(kind);
  const start = snapshot ? null : kind === 'profit_loss_ytd' ? period.fiscalStart : period.start;
  const expected = [['Company', company.name], ['Report', titles[kind]], ...(snapshot ? [] : [['From', start]]),
    [snapshot ? 'As of' : 'Through', period.end], ['Basis', basis], ['Currency', currency], ['Units', scale], ['Filters', filters]];
  requirePack(Array.isArray(grid) && grid.length <= 5000 && grid.length > expected.length + 2, 'report_incomplete');
  for (const [index, [label, value]] of expected.entries()) {
    const row = grid[index];
    requirePack(Array.isArray(row) && row[0] === label && row[1] === value && row.slice(2).every(cell => cell === ''),
      label === 'Company' ? 'printed_company_mismatch' : 'printed_scope_mismatch');
  }
  const timeRow = grid[expected.length];
  const exportedAt = instant(timeRow?.[1]);
  requirePack(timeRow?.[0] === 'Exported at' && timeRow.slice(2).every(cell => cell === '') &&
    exportedAt && exportedAt.slice(0, 10) > period.end && exportedAt <= cutoff, 'export_time_invalid');
  const headerIndex = expected.length + 1;
  const headers = kind === 'trial_balance' ? ['Label', 'Debit', 'Credit'] : ['Label', 'Amount'];
  requirePack(JSON.stringify(grid[headerIndex]) === JSON.stringify(headers), 'amount_columns_ambiguous');
  const body = grid.slice(headerIndex + 1);
  const seen = new Set();
  const rows = body.map(row => {
    requirePack(Array.isArray(row) && row.length === headers.length && clean(row[0], 180) && !seen.has(row[0]), 'row_ambiguous');
    const [label, ...displays] = row;
    seen.add(label);
    return { label, values: displays.map(display => display === '' ? null : { display, minor: reportMinorAmount(display, currency, scale) }) };
  });
  const essential = {
    profit_loss_month: ['Total Income', 'Net Income'], profit_loss_ytd: ['Total Income', 'Net Income'],
    balance_sheet: ['Total Assets', 'Total Liabilities', 'Total Equity'], trial_balance: ['Total'],
    ar_aging: ['Total A/R'], ap_aging: ['Total A/P'], general_ledger: ['Total'],
  }[kind];
  requirePack(essential.every(label => rows.some(row => row.label === label && row.values.every(Boolean))), 'report_totals_missing');
  if (format === 'xlsx') requirePack(clean(sheet, 31), 'sheet_location_invalid');
  if (format === 'pdf') requirePack(Array.isArray(pages) && pages.length === grid.length && pages.every(location =>
    Number.isInteger(location?.page) && location.page > 0 && Number.isInteger(location.line) && location.line > 0), 'page_location_invalid');
  const locations = body.map((_row, index) => headers.slice(1).map((_header, col) => {
    const offset = headerIndex + 1 + index;
    if (format === 'pdf') return { page: pages[offset].page, line: pages[offset].line };
    const cell = `${String.fromCharCode(66 + col)}${offset + 1}`;
    return format === 'xlsx' ? { sheet, cell } : { cell };
  }));
  return { kind, title: titles[kind], start, end: period.end, headers, rows,
    original: { name, format, exportedAt, locations, printedHeaders: grid.slice(0, headerIndex + 1) } };
}

export async function normalizeMonthlyPack(input, { now = new Date().toISOString() } = {}) {
  const selection = monthlyPackSelection(input);
  const cutoff = instant(now);
  const { revision, files, notApplicable = [], reviewed = null } = input;
  requirePack(cutoff && clean(input.company.name, 120) && Number.isSafeInteger(revision) && revision > 0, 'pack_revision_invalid');
  requirePack(Array.isArray(files) && files.length > 0 && files.length <= 21, 'report_files_invalid');
  requirePack(Array.isArray(notApplicable) && new Set(notApplicable).size === notApplicable.length &&
    notApplicable.every(kind => optionalKinds.has(kind)), 'report_applicability_invalid');
  if (reviewed !== null) requirePack(clean(reviewed?.reference, 120) && typeof reviewed.netIncomeMinor === 'string' && /^-?\d{1,20}$/u.test(reviewed.netIncomeMinor) &&
    (reviewed.at === undefined || instant(reviewed.at)) &&
    Array.isArray(reviewed?.trialAccounts) && reviewed.trialAccounts.length > 0 && reviewed.trialAccounts.length <= 5000 &&
    reviewed.trialAccounts.every(row => clean(row?.account, 180) && typeof row.minor === 'string' && /^-?\d{1,20}$/u.test(row.minor)), 'reviewed_values_invalid');
  selection.company.name = input.company.name;
  const grouped = new Map();
  const seen = new Set();
  for (const file of files) {
    requirePack(file && MONTHLY_REPORT_KINDS.includes(file.kind) && !notApplicable.includes(file.kind) &&
      ['csv', 'xlsx', 'pdf'].includes(file.format) && clean(file.name, 160) && !/[/\\]/u.test(file.name) &&
      file.name.toLowerCase().endsWith(`.${file.format}`) && typeof file.bytes === 'string' && file.bytes.length <= Math.ceil(REPORT_PACK_MAX_FILE_BYTES / 3) * 4,
    'report_file_invalid');
    let raw;
    try { raw = atob(file.bytes); } catch { throw new MonthlyPackError('report_bytes_invalid'); }
    requirePack(raw.length && raw.length <= REPORT_PACK_MAX_FILE_BYTES && btoa(raw) === file.bytes && !seen.has(file.name), 'report_bytes_invalid');
    seen.add(file.name);
    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
    const contentHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    requirePack(hash.test(file.contentHash) && contentHash === file.contentHash, 'report_hash_mismatch');
    const parsed = readGrid(file, selection, cutoff);
    requirePack(!scanEnvelope({ name: file.name, grid: file.grid, sheet: file.sheet }).shouldRefuse, 'report_sensitive_material');
    const member = grouped.get(file.kind) ?? [];
    member.push({ ...parsed, original: { ...parsed.original, bytes: file.bytes, contentHash } });
    grouped.set(file.kind, member);
  }
  const reports = [];
  for (const kind of MONTHLY_REPORT_KINDS) {
    const group = grouped.get(kind);
    if (!group) continue;
    group.sort((a, b) => Number(a.original.format === 'pdf') - Number(b.original.format === 'pdf') ||
      b.original.exportedAt.localeCompare(a.original.exportedAt) ||
      (a.original.name < b.original.name ? -1 : 1));
    const { original, ...canonical } = group[0];
    const values = report => JSON.stringify(report.rows.map(row => [row.label, ...row.values.map(value => value?.minor ?? null)]));
    requirePack(group.every(report => values(report) === values(canonical)), 'report_copies_conflict');
    reports.push({ ...canonical, referenceOnly: original.format === 'pdf', originals: group.map(report => report.original) });
  }
  requirePack(!scanEnvelope({ company: selection.company, filters: selection.filters, reviewed }).shouldRefuse, 'report_sensitive_material');
  const review = reviewed && { reference: reviewed.reference, at: instant(reviewed.at), netIncomeMinor: reviewed.netIncomeMinor,
    trialAccounts: reviewed.trialAccounts.map(({ account, minor }) => ({ account, minor })) };
  const pack = { ...selection, revision, reports, reviewed: review,
    missing: MONTHLY_REPORT_KINDS.filter(kind => !grouped.has(kind) && !notApplicable.includes(kind)),
    notApplicable: [...notApplicable].sort() };
  return { ...pack, digest: await sha256Hex(JSON.stringify(pack)) };
}
