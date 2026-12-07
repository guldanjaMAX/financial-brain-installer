export const MONTHLY_REPORT_ANSWER = 'quickbooks_desktop_monthly_report';
export const MONTHLY_REPORT_CITATION_PATH = '/api/owner/monthly-report/';
export const MONTHLY_REPORT_REFERENCE = /^([a-f0-9]{64})\/([a-z_]+)\/([a-f0-9]{64})\/(0|[1-9]\d{0,3})$/u;

export function isMonthlyReportQuestion(question) {
  return /\bquickbooks desktop reports\b/iu.test(question);
}

export function monthlyReportPresentation({ result, records, limits, check, citations = [] }) {
  return { mode: 'think', answer: [result, `Records and period. ${records}`, `Missing or duplicate evidence. ${limits}`,
    'Assumptions and estimates. None.', `How to check. ${check}`].join('\n'),
  citations, results: [], answer_contract: { version: 1, kind: MONTHLY_REPORT_ANSWER } };
}

export function monthlyReportUnavailable() {
  return monthlyReportPresentation({ result: 'No amount is established for this question.',
    records: 'The requested report and period could not be read.',
    limits: 'The saved report set could not be checked. Its impact on net income is unknown.',
    check: 'Open the owner Brain and ask for this company’s closed month again.' });
}
export const REPORT_SOURCE_PREFIX = 'qbd-report-';
