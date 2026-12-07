import { child } from './xml.mjs';
import { qbxmlRequest, qbxmlResponse, readerError, success } from './qbxml.mjs';

async function verifyCompany(session, company) {
  const xml = await session.query(qbxmlRequest('Company', 1));
  try {
    const response = qbxmlResponse(xml, 'Company', 1);
    const identity = child(response, 'CompanyRet');
    if (!success(response) || response.children.length !== 1 ||
        child(identity, 'CompanyName').text !== company.companyName ||
        child(identity, 'LegalCompanyName').text !== company.legalName) throw new Error();
  } catch { throw readerError('QBD_COMPANY_IDENTITY_MISMATCH'); }
}

const staleCodes = new Set([
  'SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION', 'QBD_READER_ALREADY_RUNNING', 'QBD_DEADLINE',
  'QBD_COMPANY_FILE_MISMATCH', 'QBD_COMPANY_IDENTITY_MISMATCH', 'QBD_VENDOR_ITERATOR_INCOMPLETE',
  'QBD_AP_REPORT_INCOMPLETE', 'QBD_READER_NOT_APPROVED', 'QBD_READER_FAILED',
]);

// An attempt is disposable. After restart every mapping is eligible again, with
// installed evidence replaced only by a complete, independently bound capture.
export async function runCompanyQueue(companies, { asOf, now = () => new Date(), assertOwned = () => {} },
  { openSession, readClosing, publish }) {
  const results = new Map();
  for (const company of companies) {
    try {
      assertOwned();
      const session = await openSession(company);
      let closing;
      try {
        await verifyCompany(session, company);
        closing = await readClosing(xml => { assertOwned(); return session.query(xml); }, asOf);
      } finally {
        await session.close();
      }
      assertOwned();
      const digest = await publish(company, { closing, capturedAt: now().toISOString() });
      results.set(company.sourceId, { status: 'captured', ...(typeof digest === 'string' ? { digest } : {}) });
    } catch (error) {
      const code = staleCodes.has(error?.code) ? error.code : 'QBD_CAPTURE_INCOMPLETE';
      results.set(company.sourceId, { status: 'stale', retry: true, code });
    }
  }
  return results;
}
