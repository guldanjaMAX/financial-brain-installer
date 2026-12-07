import { createProductFixture } from '../../worker/test/product-contract-fixture.mjs';

export async function openPackDatabase() {
  const f = await createProductFixture();
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES ('reports_a','upload','2026-12-01'), ('reports_b','upload','2026-12-01')");
  return f;
}

export function reportRows(input, {
  title = 'Profit and Loss', start = `${input.month}-01`, end = `${input.month}-30`,
  columns = ['Label', 'Amount'],
  rows = [['Income: Sales', input.amount], ['Total Income', input.amount], ['Expense: Rent', '0.00'], ['Net Income', input.amount]],
} = {}) {
  return [
    ['Company', input.company.name], ['Report', title],
    ...(start ? [['From', start]] : []), [start ? 'Through' : 'As of', end],
    ['Basis', input.basis], ['Currency', input.currency], ['Units', input.scale],
    ['Filters', input.filters], ['Exported at', input.exportedAt], columns, ...rows,
  ];
}

export function csvReport(rows, kind = 'profit_loss_month', name = 'Monthly.csv') {
  const escape = value => '"' + String(value).replaceAll('"', '""') + '"';
  return { name, kind, bytes: Buffer.from(rows.map(row => row.map(escape).join(',')).join('\r\n') + '\r\n') };
}

export function monthlyInput({ id = 'synthetic-a', source = 'reports_a', name = 'Synthetic Branch A',
  revision = 1, amount = '25.00', basis = 'accrual', currency = 'USD', scale = 'whole', filters = 'All',
  exportedAt = '2026-12-02T15:00:00.000Z', now = '2026-12-05T12:00:00.000Z' } = {}) {
  const input = { company: { id, source, name }, month: '2026-11', basis, currency, scale, filters, revision, amount, exportedAt, now };
  return { ...input, files: [csvReport(reportRows(input))] };
}

// A native-text PDF with a real xref and no derived or OCR text.
export function nativePdf(lines) {
  const escaped = line => line.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 10 Tf 35 730 Td 15 TL\n${lines.map(line => `(${escaped(line)}) Tj T*`).join('\n')}\nET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = text.length;
    text += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return Buffer.from(`${text}xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`);
}

export function fullPack(options = {}) {
  const input = monthlyInput(options);
  const newer = input.amount === '26.00';
  const income = newer ? '101.00' : '100.00';
  const bank = newer ? '201.00' : '200.00';
  const total = newer ? '326.00' : '325.00';
  const profitLoss = [['Income: Sales', income], ['Total Income', income],
    ['Expense: Rent', '75.00'], ['Total Expenses', '75.00'], ['Net Income', input.amount]];
  const monthly = reportRows(input, { rows: profitLoss });
  const file = (kind, title, rows, extra = {}) => csvReport(reportRows(input, { title, rows, ...extra }), kind, `${kind}.csv`);
  return { ...input, notApplicable: ['general_ledger'], reviewed: {
    reference: 'Synthetic independent close review', at: '2026-12-04T12:00:00.000Z', netIncomeMinor: newer ? '2600' : '2500',
    trialAccounts: [{ account: 'Asset: Bank', minor: newer ? '20100' : '20000' }, { account: 'Asset: Accounts Receivable', minor: '5000' },
      { account: 'Liability: Accounts Payable', minor: '-5000' }, { account: 'Equity: Opening Equity', minor: '-17500' },
      { account: 'Income: Sales', minor: newer ? '-10100' : '-10000' }, { account: 'Expense: Rent', minor: '7500' }],
  }, files: [
    csvReport(monthly), { name: 'Monthly.pdf', kind: 'profit_loss_month', bytes: nativePdf(monthly.map(row => row.join(' | '))) },
    file('profit_loss_ytd', 'Profit and Loss', profitLoss, { start: '2026-01-01' }),
    file('balance_sheet', 'Balance Sheet', [['Asset: Bank', bank], ['Asset: Accounts Receivable', '50.00'],
      ['Total Assets', newer ? '251.00' : '250.00'], ['Liability: Accounts Payable', '50.00'], ['Total Liabilities', '50.00'],
      ['Equity: Opening Equity', '175.00'], ['Equity: Net Income', input.amount], ['Total Equity', bank]], { start: null }),
    file('trial_balance', 'Trial Balance', [['Asset: Bank', bank, '0.00'], ['Asset: Accounts Receivable', '50.00', '0.00'],
      ['Liability: Accounts Payable', '0.00', '50.00'], ['Equity: Opening Equity', '0.00', '175.00'], ['Income: Sales', '0.00', income],
      ['Expense: Rent', '75.00', '0.00'], ['Total', total, total]], { start: null, columns: ['Label', 'Debit', 'Credit'] }),
    file('ar_aging', 'A/R Aging Summary', [['Customer: Synthetic Customer', '50.00'], ['Total A/R', '50.00']], { start: null }),
    file('ap_aging', 'A/P Aging Summary', [['Vendor: Synthetic Vendor', '50.00'], ['Total A/P', '50.00']], { start: null }),
  ] };
}
