import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readVendorClosing } from '../operations/qbd-reader/vendor-closing.mjs';

const response = (type, id, contents, attrs = '') => `<QBXML><QBXMLMsgsRs><${type}QueryRs requestID="${id}" statusCode="0" statusSeverity="Info" ${attrs}>${contents}</${type}QueryRs></QBXMLMsgsRs></QBXML>`;
const vendor = (id, name) => `<VendorRet><ListID>${id}</ListID><Name>${name}</Name></VendorRet>`;
const report = (amount = '68.75') => `<ReportRet><ReportTitle>A/P Aging Summary</ReportTitle><ReportSubtitle>As of November 30, 2026</ReportSubtitle><ReportBasis>Accrual</ReportBasis><NumRows>3</NumRows><NumColumns>1</NumColumns><ColDesc colID="7" dataType="AMTTYPE"><ColTitle titleRow="1" value="TOTAL"/></ColDesc><ReportData><DataRow rowNumber="1"><RowData rowType="vendor" value="Alpha"/><ColData colID="7" value="75.00"/></DataRow><DataRow rowNumber="2"><RowData rowType="vendor" value="Beta"/><ColData colID="7" value="-6.25"/></DataRow><TotalRow rowNumber="3"><ColData colID="7" value="${amount}"/></TotalRow></ReportData></ReportRet>`;

function fake({ brokenPage = false, rawReport = report() } = {}) {
  const requests = [];
  return { requests, query: async xml => {
    requests.push(xml);
    const id = /requestID="(\d+)"/.exec(xml)[1];
    if (xml.includes('iterator="Start"')) return response('Vendor', id, vendor('A-1', 'Alpha'), 'iteratorID="iter" iteratorRemainingCount="1"');
    if (xml.includes('iterator="Continue"')) {
      assert.match(xml, /iteratorID="iter"/);
      return response('Vendor', id, vendor('B-2', 'Beta'), `iteratorID="${brokenPage ? 'other' : 'iter'}" iteratorRemainingCount="0"`);
    }
    assert.match(xml, /<AgingReportType>APAgingSummary<\/AgingReportType>/);
    assert.match(xml, /<ToReportDate>2026-11-30<\/ToReportDate>/);
    assert.match(xml, /<ReportAgingAsOf>ReportEndDate<\/ReportAgingAsOf>/);
    return response('AgingReport', id, rawReport);
  } };
}

test('complete vendor walk agrees exactly with the independent synthetic AP reference', async () => {
  // Alpha: 10 opening + 100 bill - 35 paid; a voided 50 bill adds nothing.
  // Beta: an unapplied 6.25 vendor credit; a December payment is outside the close.
  const f = fake();
  const result = await readVendorClosing(f.query, '2026-11-30');
  const expected = readFileSync(new URL('./fixtures/qbd-independent-ap.csv', import.meta.url), 'utf8').trim().split(/\r?\n/);
  assert.equal(expected[0], `As of,${result.asOf}`);
  assert.deepEqual(result.vendors.map(({ name, amount }) => `${name},${amount}`), expected.slice(2, -1));
  assert.deepEqual(result.vendors.map(({ id }) => id), ['A-1', 'B-2']);
  assert.equal(expected.at(-1), `Report total,${result.total}`);
  assert.equal(f.requests.length, 3);
});

test('an incomplete vendor walk reaches continuation and never requests or releases the AP report', async () => {
  const f = fake({ brokenPage: true });
  await assert.rejects(readVendorClosing(f.query, '2026-11-30'), { code: 'QBD_VENDOR_ITERATOR_INCOMPLETE' });
  assert.equal(f.requests.length, 2);
});

test('a mismatched report close, missing amount, or non-reconciling total releases no figures', async () => {
  for (const rawReport of [report().replace('November 30', 'November 29'), report().replace('value="75.00"', 'value=""'), report('68.74')]) {
    const f = fake({ rawReport });
    await assert.rejects(readVendorClosing(f.query, '2026-11-30'), { code: 'QBD_AP_REPORT_INCOMPLETE' });
    assert.equal(f.requests.length, 3);
  }
});

test('a complete vendor list does not turn a vendor without a closing row into a zero balance', async () => {
  const f = fake({ rawReport: report('75.00')
    .replace('<NumRows>3</NumRows>', '<NumRows>2</NumRows>')
    .replace(/<DataRow rowNumber="2">.*?<\/DataRow>/, '').replace('TotalRow rowNumber="3"', 'TotalRow rowNumber="2"') });
  const result = await readVendorClosing(f.query, '2026-11-30');
  assert.equal(f.requests.length, 3);
  assert.deepEqual(result.vendors.map(({ id }) => id), ['A-1']);
  assert.equal(result.total, '75.00');
});
