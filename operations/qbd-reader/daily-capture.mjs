import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath, readFile, rename, unlink } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { QBD_CAPTURE_FILENAME, REPORT_SOURCE_PREFIX } from '../client-map.mjs';
import { declaredFeeds, feedPathsOverlap, inspectReportFolder, reportCompanyMap, uploadFolderEntriesOf } from '../feed-folders.mjs';
import { approveReader, openReaderSession } from './broker.mjs';
import { runCompanyQueue } from './company-queue.mjs';
import { readerError } from './qbxml.mjs';
import { closingDate, readVendorClosing } from './vendor-closing.mjs';

const id = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const name = value => typeof value === 'string' && value.length <= 200 && value.trim().length > 0 && !/[\x00-\x1f]/.test(value);
const explicitPath = value => typeof value === 'string' && /^(?:[A-Za-z]:\\|\\\\[^?.\\][^\\]*\\[^\\]+\\)/.test(value) &&
  !/[\x00-\x1f"<>|?*]/.test(value) && !value.split('\\').some(part => part === '.' || part === '..');
const windowsPath = value => win32.normalize(value).replace(/\\+$/, '').toLowerCase();
const configurationError = () => readerError('QBD_READER_MAP_INVALID');

function mappedCompanies(manifest, config, approvedSources) {
  const feeds = declaredFeeds(manifest);
  const uploads = uploadFolderEntriesOf(manifest.corpora?.upload);
  const reportMap = reportCompanyMap(manifest, { platform: 'win32' });
  const companies = config.companies;
  const seen = { companies: new Set(), sources: new Set(), files: new Set() };
  if (!Array.isArray(companies) || !companies.length || !explicitPath(config.artifact_path) ||
      typeof config.artifact_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(config.artifact_sha256)) throw configurationError();
  for (const company of companies) {
    if (!company || typeof company.companyId !== 'string' || !id.test(company.companyId) ||
        typeof company.sourceId !== 'string' || !id.test(company.sourceId) ||
        !name(company.companyName) || !name(company.legalName) || !explicitPath(company.folder) ||
        !explicitPath(company.companyFile) || !/\.qbw$/i.test(company.companyFile)) throw configurationError();
    const file = windowsPath(company.companyFile);
    const feed = feeds.find(entry => entry.source === company.sourceId);
    const mapped = feed?.report_company;
    const mappedId = reportMap?.companies.some(entry => entry.report_company.company_id === company.companyId);
    if ((mapped || mappedId || company.sourceId.startsWith(REPORT_SOURCE_PREFIX)) &&
        (!mapped || mapped.company_id !== company.companyId || mapped.printed_company !== company.companyName ||
         feedPathsOverlap(reportMap.root, company.companyFile, { platform: 'win32' }))) throw configurationError();
    if (!approvedSources.includes(company.sourceId) || !feed || feed.path !== company.folder ||
        uploads.filter(entry => entry.source === company.sourceId).length !== 1 ||
        uploads.some(entry => entry.source !== company.sourceId && feedPathsOverlap(entry.path, company.folder, { platform: 'win32' })) ||
        uploads.some(entry => feedPathsOverlap(entry.path, company.companyFile, { platform: 'win32' })) ||
        seen.companies.has(company.companyId) || seen.sources.has(company.sourceId) || seen.files.has(file)) throw configurationError();
    seen.companies.add(company.companyId);
    seen.sources.add(company.sourceId);
    seen.files.add(file);
  }
  return companies;
}

function closedDay(clock, timezone) {
  const local = new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeZone: timezone }).formatToParts(clock);
  const parts = Object.fromEntries(local.map(part => [part.type, part.value]));
  const day = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

async function writeReport(company, { closing, capturedAt }) {
  const folder = await realpath(company.folder);
  if (windowsPath(folder) !== windowsPath(company.folder) || !(await lstat(company.folder)).isDirectory()) throw configurationError();
  const destination = join(folder, QBD_CAPTURE_FILENAME);
  const identity = `QuickBooks company ID ${company.companyId} · source ${company.sourceId}`;
  try {
    const prior = await lstat(destination);
    if (!prior.isFile() || prior.nlink !== 1 || prior.size > 4_000_000 ||
        !(await readFile(destination, 'utf8')).startsWith(`# ${identity}\n`)) throw configurationError();
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lines = [`# ${identity}`, '', `Company ${JSON.stringify(company.companyName)} (${JSON.stringify(company.legalName)})`,
    `${closing.title}, as of ${closing.asOf}. ${closing.basis ? `Basis ${closing.basis}.` : 'The report did not supply a basis.'} Captured ${capturedAt}.`,
    'QuickBooks-reported balances in the report’s display units. Compare with the independent A/P report before relying on them.',
    'Vendors without a returned balance row have no amount established by this report.', '',
    ...closing.vendors.map(row => `- Report row ${row.row}: ${JSON.stringify(row.name)} (${JSON.stringify(row.id)}) ${row.amount}`),
    '', `Report total, row ${closing.totalRow}: ${closing.total}`, ''];
  const contents = lines.join('\n');
  const temporary = join(folder, `.quickbooks-vendor-closing-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx');
  try {
    try { await handle.writeFile(contents, 'utf8'); }
    finally { await handle.close(); }
    await rename(temporary, destination);
  } catch (error) { await unlink(temporary); throw error; }
  if (await readFile(destination, 'utf8') !== contents) throw readerError('QBD_CAPTURE_INCOMPLETE');
  return createHash('sha256').update(contents).digest('hex');
}

export async function captureDailyQuickBooks(manifest, { sourceNames, timezone, privateSpool, deadlineAt, assertOwned, now = () => new Date() },
  { openSession, readClosing = readVendorClosing, publish = writeReport } = {}) {
  const config = manifest.operations.quickbooks_desktop_reader;
  const companies = mappedCompanies(manifest, config, sourceNames);
  const lastDay = closedDay(now(), timezone);
  const asOf = config.as_of ?? lastDay;
  if (!closingDate(asOf) || asOf > lastDay) throw configurationError();
  let approval;
  const start = openSession ?? (async company => {
    if (!privateSpool?.path) throw readerError('QBD_READER_NOT_APPROVED');
    const spool = await lstat(privateSpool.path, { bigint: true });
    if (!spool.isDirectory() || spool.dev !== privateSpool.dev || spool.ino !== privateSpool.ino ||
        spool.birthtimeNs !== privateSpool.birthtimeNs) throw readerError('QBD_READER_NOT_APPROVED');
    const actual = await realpath(company.companyFile);
    const file = await lstat(company.companyFile);
    if (!file.isFile() || file.nlink !== 1 || windowsPath(actual) !== windowsPath(company.companyFile))
      throw readerError('QBD_COMPANY_FILE_MISMATCH');
    approval ??= Promise.resolve().then(() => approveReader({ path: config.artifact_path, sha256: config.artifact_sha256 }));
    const approved = await approval;
    return openReaderSession(company, { approved, spool: privateSpool.path, deadlineAt });
  });
  return runCompanyQueue(companies, { asOf, now, assertOwned }, {
    openSession: start, readClosing,
    publish: (company, evidence) => {
      if (company.sourceId.startsWith(REPORT_SOURCE_PREFIX)) {
        inspectReportFolder(manifest.corpora.upload.report_root, company.folder);
      }
      return publish(company, evidence);
    },
  });
}
