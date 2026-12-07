import { createHash } from 'node:crypto';
import { readCsvRows, extensionOf } from '../ingest/extract.mjs';
import { pdfPassIsolated, readReportSheet } from '../ingest/formats.mjs';
import { readApprovedLocalFile, walk } from '../ingest/run.mjs';
import { REPORT_SOURCE_PREFIX } from './client-map.mjs';
import { declaredFeeds, inspectReportFolder, reportCompanyMap } from './feed-folders.mjs';
import { MONTHLY_REPORT_KINDS, REPORT_PACK_MAX_FILE_BYTES, REPORT_PACK_ROUTE, MonthlyPackError,
  monthlyPackSelection, normalizeMonthlyPack } from '../worker/src/lib/monthly-report-pack.js';
import { SOURCE_INGEST_MAX_BODY_BYTES } from '../worker/src/lib/source-ingest.js';

async function readPdfReport(bytes) {
  // Native text only. A missing page or an ambiguous layout cannot serve as the
  // independent check, even if the ordinary document ingest can index some text.
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || !/%%EOF\s*$/u.test(bytes.subarray(-64).toString('latin1'))) {
    throw new Error('incomplete PDF container');
  }
  const result = await pdfPassIsolated(bytes, { withPageText: true, maxOutputBytes: 1_000_000 });
  if (!Array.isArray(result.pages) || !result.pages.length || result.pages.length !== result.totalPages ||
      result.pages.some(page => typeof page !== 'string' || !page.trim())) throw new Error('native PDF text missing');
  const grid = [], pages = [];
  for (const [index, page] of result.pages.entries()) {
    for (const [line, text] of page.split('\n').entries()) {
      if (!text.trim()) continue;
      grid.push(text.trim().split(' | '));
      pages.push({ page: index + 1, line: line + 1 });
    }
  }
  return { grid, pages };
}

export async function prepareMonthlyPack(input, { now = new Date().toISOString() } = {}) {
  const selected = monthlyPackSelection(input);
  if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > 21) throw new MonthlyPackError('report_files_invalid');
  const files = [];
  for (const { name, kind, bytes: supplied } of input.files) {
    const format = extensionOf(name).slice(1);
    if (typeof name !== 'string' || !MONTHLY_REPORT_KINDS.includes(kind) || !(supplied instanceof Uint8Array) ||
        !supplied.byteLength || supplied.byteLength > REPORT_PACK_MAX_FILE_BYTES || !['csv', 'xlsx', 'pdf'].includes(format)) {
      throw new MonthlyPackError('report_file_invalid');
    }
    const bytes = Buffer.from(supplied);
    let parsed;
    try {
      if (format === 'csv') parsed = { grid: readCsvRows(bytes) };
      else if (format === 'xlsx') {
        const { sheet, rows } = readReportSheet(bytes);
        parsed = { sheet, grid: rows };
      } else parsed = await readPdfReport(bytes);
    } catch (error) {
      if (error?.fatal === true) throw error;
      throw new MonthlyPackError('report_extraction_incomplete');
    }
    files.push({ kind, name, format, ...parsed, bytes: bytes.toString('base64'),
      contentHash: createHash('sha256').update(bytes).digest('hex') });
  }
  const submission = { ...selected, company: { ...selected.company, name: input.company.name },
    revision: input.revision, notApplicable: input.notApplicable ?? [], reviewed: input.reviewed ?? null, files };
  await normalizeMonthlyPack(submission, { now });
  return submission;
}

export async function ingestMonthlyReportFeed({ manifest, descriptor, privatePrefixes, exclude, cloudMetadata, now, deliver, dryRun }) {
  const { company } = monthlyPackSelection(descriptor);
  const feeds = declaredFeeds(manifest).filter(entry => entry.source === company.source);
  if (feeds.length !== 1 || !Array.isArray(descriptor.files) || descriptor.files.length > 21 ||
      descriptor.files.some(file => !file || typeof file.name !== 'string' || !file.name || /[/\\]/u.test(file.name))) {
    throw new MonthlyPackError('report_feed_binding_invalid');
  }
  const map = reportCompanyMap(manifest);
  const mappedCompany = map?.companies.find(entry => entry.report_company.company_id === company.id);
  if (company.source.startsWith(REPORT_SOURCE_PREFIX) || feeds[0].report_company || mappedCompany) {
    const approved = feeds[0].report_company;
    if (mappedCompany?.source !== company.source || !approved || approved.printed_company !== descriptor.company.name) {
      throw new MonthlyPackError('report_feed_binding_invalid');
    }
    inspectReportFolder(map.root, feeds[0].path);
  }
  const scanned = walk(feeds[0].path, { feedMode: true, maxBytes: REPORT_PACK_MAX_FILE_BYTES,
    maxEntries: 2000, privatePrefixes, exclude, cloudMetadata });
  if (!scanned.complete || scanned.bounded) throw new MonthlyPackError('report_feed_incomplete');
  const approved = new Map(scanned.files.map(file => [file.rel, file]));
  const files = descriptor.files.map(({ name, kind }) => {
    const file = approved.get(name);
    if (!file) throw new MonthlyPackError('report_file_not_available');
    return { name, kind, bytes: readApprovedLocalFile(file, { maxBytes: REPORT_PACK_MAX_FILE_BYTES }) };
  });
  const submission = await prepareMonthlyPack({ ...descriptor, files }, { now });
  const body = JSON.stringify(submission);
  if (Buffer.byteLength(body) > SOURCE_INGEST_MAX_BODY_BYTES) throw new MonthlyPackError('report_pack_too_large');
  if (dryRun) return { status: 'preview', revision: submission.revision,
    originals: submission.files.map(({ kind, name, contentHash }) => ({ kind, name, contentHash })) };
  const expected = await normalizeMonthlyPack(submission, { now });
  const receipt = await deliver(REPORT_PACK_ROUTE, body);
  if (receipt?.digest !== expected.digest || receipt?.revision !== expected.revision) {
    throw new MonthlyPackError('report_receipt_unverified');
  }
  return receipt;
}
