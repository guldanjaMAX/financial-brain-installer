import { child, escapeXML } from './xml.mjs';
import { qbxmlRequest, qbxmlResponse, readerError, success } from './qbxml.mjs';

const PAGE_SIZE = 100;
const include = '<IncludeRetElement>ListID</IncludeRetElement><IncludeRetElement>Name</IncludeRetElement>';

async function vendorNames(query) {
  const names = new Map(), ids = new Set();
  let iterator = null, remaining = null;
  for (let requestId = 2; requestId < 10_002; requestId++) {
    const attributes = iterator ? ` iterator="Continue" iteratorID="${escapeXML(iterator)}"` : ' iterator="Start"';
    const xml = await query(qbxmlRequest('Vendor', requestId,
      `<MaxReturned>${PAGE_SIZE}</MaxReturned>${iterator ? '' : '<ActiveStatus>All</ActiveStatus>'}${include}`, attributes));
    const reply = qbxmlResponse(xml, 'Vendor', requestId);
    const rows = reply.children;
    if (iterator === null && reply.attrs.statusCode === '1' && reply.attrs.statusSeverity === 'Info' && rows.length === 0 &&
        [undefined, '0'].includes(reply.attrs.iteratorRemainingCount)) return { names, requestId: requestId + 1 };
    const count = reply.attrs.iteratorRemainingCount;
    const next = Number(count), token = reply.attrs.iteratorID;
    if (!success(reply) || !/^(0|[1-9][0-9]*)$/.test(count ?? '') || !Number.isSafeInteger(next) ||
        !rows.length || rows.length > PAGE_SIZE || (next > 0 && !token) ||
        (iterator !== null && (token !== iterator || remaining !== next + rows.length))) break;
    for (const row of rows) {
      const id = child(row, 'ListID').text, name = child(row, 'Name').text;
      if (row.qname !== 'VendorRet' || row.uri || !id || !name || names.has(name) || ids.has(id))
        throw readerError('QBD_VENDOR_ITERATOR_INCOMPLETE');
      names.set(name, id);
      ids.add(id);
    }
    if (next === 0) return { names, requestId: requestId + 1 };
    iterator = token;
    remaining = next;
  }
  throw readerError('QBD_VENDOR_ITERATOR_INCOMPLETE');
}

export function closingDate(value) {
  const time = Date.parse(`${value}T00:00:00Z`);
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value;
}

function cents(amount) {
  if (!/^-?\d{1,24}\.\d{2}$/.test(amount ?? '')) throw new Error();
  return BigInt(amount.replace('.', ''));
}

function parseReport(reply, asOf, names) {
  const report = child(reply, 'ReportRet');
  const day = new Date(`${asOf}T00:00:00Z`);
  const labels = [asOf, ...['long', 'short'].map(dateStyle =>
    new Intl.DateTimeFormat('en-US', { dateStyle, timeZone: 'UTC' }).format(day)),
    new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' }).format(day)];
  const title = child(report, 'ReportTitle').text;
  const subtitle = child(report, 'ReportSubtitle').text;
  const basis = child(report, 'ReportBasis').text;
  if (!success(reply) || reply.children.length !== 1 || title !== 'A/P Aging Summary' ||
      !labels.some(label => subtitle === `As of ${label}`) || !['Accrual', 'None'].includes(basis)) throw new Error();
  const columns = report.children.filter(el => el.name === 'ColDesc');
  const ids = columns.map(el => el.attrs.colID);
  const balances = columns.filter(el => el.attrs.dataType === 'AMTTYPE' &&
    el.children.some(title => title.name === 'ColTitle' && /^total$/i.test(title.attrs.value ?? '')));
  if (String(columns.length) !== child(report, 'NumColumns').text || new Set(ids).size !== ids.length ||
      ids.some(id => !/^[1-9]\d*$/.test(id ?? '')) || balances.length !== 1) throw new Error();
  const column = balances[0].attrs.colID;
  const rows = child(report, 'ReportData').children;
  if (!rows.length || String(rows.length) !== child(report, 'NumRows').text) throw new Error();
  let sum = 0n, total = null;
  const vendors = [], seen = new Set();
  for (const [index, row] of rows.entries()) {
    const amountCells = row.children.filter(el => el.name === 'ColData' && el.attrs.colID === column);
    if (row.attrs.rowNumber !== String(index + 1) || amountCells.length !== 1) throw new Error();
    const amount = amountCells[0].attrs.value;
    const value = cents(amount);
    if (row.name === 'TotalRow' && index === rows.length - 1) { total = amount; break; }
    if (row.name !== 'DataRow') throw new Error();
    const data = child(row, 'RowData');
    const name = data.attrs.value, id = names.get(name);
    if (data.attrs.rowType !== 'vendor' || !id || seen.has(id)) throw new Error();
    seen.add(id);
    sum += value;
    vendors.push({ id, name, amount, row: index + 1 });
  }
  if (total === null || sum !== cents(total)) throw new Error();
  return { title, asOf, basis: basis === 'None' ? null : basis, total, vendors, totalRow: rows.length };
}

// Use QuickBooks' dated open-payables report for the liability. The vendor
// list identifies rows only. Live balances and payment queries cannot give a close.
export async function readVendorClosing(query, asOf) {
  if (!closingDate(asOf)) throw readerError('QBD_AP_REPORT_INCOMPLETE');
  const { names, requestId } = await vendorNames(query);
  // Enterprise 24 sdkdatabind.DLL defines this report, ToReportDate and the
  // ReportEndDate option. Today would age balances at the run date instead.
  const xml = await query(qbxmlRequest('AgingReport', requestId,
    `<AgingReportType>APAgingSummary</AgingReportType><ReportPeriod><ToReportDate>${asOf}</ToReportDate></ReportPeriod>` +
    '<ReportAgingAsOf>ReportEndDate</ReportAgingAsOf>'));
  try { return parseReport(qbxmlResponse(xml, 'AgingReport', requestId), asOf, names); }
  catch { throw readerError('QBD_AP_REPORT_INCOMPLETE'); }
}
