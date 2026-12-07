import { jsonResponse, privateNoStore } from './core.js';
import { moneyMinorText } from './money-format.js';
import { monthlyReportPeriod } from './monthly-report-pack.js';
import { reconcileMonthlyPack } from './monthly-report-reconcile.js';
import { readMonthlyAnswerPacks, readMonthlyPackByDigest } from './monthly-report-store.js';
import { ownerMessagePage } from './owner-page-style.js';
import { markerSafe } from './document-answer-reading.js';
import { MONTHLY_REPORT_CITATION_PATH, MONTHLY_REPORT_REFERENCE, monthlyReportPresentation } from './monthly-report-contract.js';

const selector = /^what was (?:the )?net income for ([a-z0-9][a-z0-9_-]{0,63}) in (20\d\d-(?:0[1-9]|1[0-2])) on (?:an? )?(cash|accrual) basis from quickbooks desktop reports\??$/iu;
const questionExample = 'What was net income for [company ID] in [YYYY-MM] on an accrual basis from QuickBooks Desktop reports?';

function locationText(location) {
  if (location.page) return `page ${location.page}, line ${location.line}`;
  return location.sheet ? `sheet ${location.sheet}, cell ${location.cell}` : `cell ${location.cell}`;
}

function citationForRow(pack, member, rowIndex, original, origin, cite) {
  const cell = original.locations[rowIndex][0];
  const ref = `${pack.digest}/${member.kind}/${original.contentHash}/${rowIndex}`;
  return { ...cite({ n: 1, source: pack.company.source, source_kind: 'upload', title: member.title,
    ts: member.end, ref, date_source: 'printed_report_period', date_reliable: true, text_source: 'native', text_reliable: true }),
    location: cell, href: `${origin}${MONTHLY_REPORT_CITATION_PATH}${ref}` };
}

export async function answerMonthlyReport(env, question, { authorized, filters, origin, now, cite }) {
  const match = selector.exec(question);
  const [, selected, month, method] = match || [];
  const companyId = selected;
  const basis = method?.toLowerCase();
  const period = month && monthlyReportPeriod(month);
  const request = match ? `Requested ${period.start} through ${period.end}, ${basis} basis.` : 'A closed month and company are needed for this report answer.';
  const empty = (limits, check = `Use the company ID and closed month. ${questionExample}`) => monthlyReportPresentation({
    result: 'No amount is established for this question.', records: request, limits, check,
  });
  if (!authorized) return empty('The reviewed report pack is available in the signed-in owner Brain.', 'Open the owner Brain and ask for the closed month there.');
  if (!match) return empty(/\b(?:today|current|right now)\b/iu.test(question)
    ? 'This report reading covers monthly net income. A current balance requires a fresh balance observation.'
    : 'The requested figure is outside this monthly net income reading.');
  if (Date.parse(`${period.end}T23:59:59.999Z`) >= now) return empty('This month has not closed as of the requested reading.');
  if (Object.keys(filters).some(key => !['source', 'entity_slug'].includes(key)) ||
      (filters.entity_slug && filters.entity_slug !== companyId)) {
    return empty('The selected scope and the question do not identify the same unfiltered report set.');
  }
  let packs;
  try { packs = await readMonthlyAnswerPacks(env, { companyId, month, basis, source: filters.source }); }
  catch { return empty('The saved report set could not be checked. Its impact on net income is unknown.'); }
  if (!packs.length) return empty('A reviewed, unfiltered pack for this company, month and basis is missing. Its impact on net income is unknown.',
    'Check the company ID, close date and basis in QuickBooks, then ask the installer to load the matching reports.');
  if (packs.length !== 1) return empty('More than one saved currency or unit scope matches. A single result is unverified.',
    'Ask the installer to confirm which pack scope is authoritative for this close.');

  const pack = packs[0];
  const reconciliation = reconcileMonthlyPack(pack, { now });
  const { selected: minor, monthly, findings, duplicateCopies, assessment } = reconciliation;
  const citations = [];
  if (monthly) {
    const rowIndex = monthly.rows.findIndex(row => row.label === 'Net Income');
    for (const original of [monthly.originals[0], monthly.originals.find(file => file.format === 'pdf')].filter(Boolean)) {
      const citation = citationForRow(pack, monthly, rowIndex, original, origin,
        shape => cite({ ...shape, n: citations.length + 1 }));
      citations.push(citation);
    }
  }
  const complete = assessment.percent === 100;
  const value = minor === null ? null : `${pack.currency} ${moneyMinorText(minor, pack.currency)}`;
  const result = value === null ? 'No amount is established for this question.'
    : `${complete ? 'Net income was' : 'The saved monthly profit and loss shows'} ${value} [1].`;
  const retained = citations.length ? ` Monthly Profit and Loss revision ${pack.revision}, exported ${monthly.originals[0].exportedAt.slice(0, 10)} UTC · ${markerSafe(locationText(citations[0].location))} [1].` : '';
  const copies = duplicateCopies ? ` ${duplicateCopies} duplicate ${duplicateCopies === 1 ? 'copy was' : 'copies were'} checked without adding their values again.` : '';
  const gapText = findings.length ? `${findings.map(row => row.detail).join(' ')} The effect of the unresolved checks on the amount is unknown.`
    : 'The source totals and close checks agree.';
  return monthlyReportPresentation({ result, records: `${markerSafe(pack.company.name)}, ${period.start} through ${period.end}, ${basis} basis, ${pack.currency}.${retained}`,
    limits: gapText + copies, citations, check: citations.length
      ? `Open source ${citations.length === 2 ? '[1] or its PDF reference [2]' : '[1]'} and compare Net Income in QuickBooks for the same dates, basis and filters.`
      : 'Export the monthly Profit and Loss from the same company and basis, then compare its Net Income line.' });
}

export async function monthlyReportCitationResponse(env, url) {
  const match = MONTHLY_REPORT_REFERENCE.exec(url.pathname.slice(MONTHLY_REPORT_CITATION_PATH.length));
  if (!match) return privateNoStore(jsonResponse({ error: 'Report location unavailable.' }, 404));
  const [, digest, kind, contentHash, rowNumber] = match;
  let pack;
  try { pack = await readMonthlyPackByDigest(env, digest); }
  catch { return privateNoStore(jsonResponse({ error: 'The saved report could not be read.' }, 503)); }
  const member = pack?.reports.find(report => report.kind === kind);
  const original = member?.originals.find(file => file.contentHash === contentHash);
  const row = member?.rows[Number(rowNumber)];
  const place = original?.locations[Number(rowNumber)]?.[0];
  if (!place || !row) return privateNoStore(jsonResponse({ error: 'Report location unavailable.' }, 404));
  const headers = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (url.searchParams.get('download') === '1') {
    const name = original.name.replace(/[^A-Za-z0-9._-]/gu, '_');
    return privateNoStore(new Response(Uint8Array.from(atob(original.bytes), char => char.charCodeAt(0)), {
      headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` },
    }));
  }
  const value = row.values[0]?.display ?? 'No value printed';
  const label = `${row.label} · ${value}`;
  const lines = [pack.company.name, `${member.start ? `${member.start} through ` : 'As of '}${member.end}`,
    `${pack.basis} basis · ${pack.currency} · ${pack.scale} units · revision ${pack.revision}`,
    `${original.name} · ${locationText(place)}`];
  return privateNoStore(new Response(ownerMessagePage({ title: member.title,
    line: [...lines, label].join(' · '), action: { href: '?download=1', label: 'Download the original report' } }), {
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" },
  }));
}
