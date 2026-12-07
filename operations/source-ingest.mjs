// Client-PC transport for prepared QuickBooks Desktop report envelopes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closingDate } from './qbd-reader/vendor-closing.mjs';
import {
  parseSourceIngest, scopedIngestEnvelopes, readSourceIngestBody,
  SOURCE_INGEST_ROUTE, SOURCE_INGEST_MAX_BODY_BYTES,
} from '../worker/src/lib/source-ingest.js';

const grantFormat = /^[A-Za-z0-9_-]{43}$/;
const reportPath = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const accepted = ['created', 'updated', 'unchanged'];
const maxConfigBytes = 8192;

function sourceConfig(config) {
  const binding = parseSourceIngest(config?.binding);
  const origin = typeof config?.brainOrigin === 'string' && URL.canParse(config.brainOrigin)
    ? new URL(config.brainOrigin) : null;
  if (!binding || !binding.source_id_prefix.endsWith('/report/') ||
      !origin || origin.protocol !== 'https:' || origin.origin !== config.brainOrigin ||
      typeof config.credentialTarget !== 'string' || !/^[A-Za-z0-9/_-]{1,160}$/.test(config.credentialTarget)) {
    throw new Error('SOURCE_INGEST_CONFIG_INVALID');
  }
  return { binding, origin: origin.origin, credentialTarget: config.credentialTarget };
}

function revisionId(doc) {
  const canonical = JSON.stringify(doc, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return doc.source_id + '/sha256-' + createHash('sha256').update(canonical).digest('hex');
}

/**
 * Validate a prepared {docs} batch against the approved company/source map and
 * assign deterministic document IDs to the exact revisions. This is local and
 * side-effect-free. Report metadata and row/page locations remain intact.
 */
export function prepareSourceReports(batch, binding) {
  const checked = scopedIngestEnvelopes(batch, binding);
  if (checked.status) throw new Error(checked.status === 413 ? 'SOURCE_INGEST_LIMIT' : 'SOURCE_INGEST_REPORT_INVALID');
  const docs = [];
  const reportIds = new Set();
  for (const doc of batch.docs) {
    const relativeId = doc.source_id.slice(binding.source_id_prefix.length);
    if (!reportPath.test(relativeId) || reportIds.has(doc.source_id) || !doc.content.trim()) {
      throw new Error('SOURCE_INGEST_REPORT_INVALID');
    }
    reportIds.add(doc.source_id);
    const source_id = revisionId(doc);
    if (source_id.length > 512) throw new Error('SOURCE_INGEST_LIMIT');
    docs.push({ ...doc, source_id });
  }
  const body = JSON.stringify({ docs });
  if (Buffer.byteLength(body) > SOURCE_INGEST_MAX_BODY_BYTES) throw new Error('SOURCE_INGEST_LIMIT');
  return { body, docs };
}

/** Project the finalized reader file into ordinary, unreconciled report evidence. */
export function capturedVendorReportBatch(content, binding) {
  const scope = parseSourceIngest(binding);
  const firstLine = typeof content === 'string' ? content.split('\n', 1)[0] : '';
  const asOf = typeof content === 'string'
    ? /^A\/P Aging Summary, as of (\d{4}-\d\d-\d\d)\. /mu.exec(content)?.[1] : null;
  if (!scope || scope.source_id_prefix !== `${scope.entity_slug}/report/` ||
      firstLine !== `# QuickBooks company ID ${scope.entity_slug} · source ${scope.source_type}` || !closingDate(asOf)) {
    throw new Error('SOURCE_INGEST_REPORT_INVALID');
  }
  return { docs: [{
    source_type: scope.source_type, source_id: `${scope.source_id_prefix}ap-aging/${asOf}`,
    title: 'QuickBooks Desktop A/P Aging Summary', content,
    text_source: 'native', text_reliable: false, date_reliable: false,
    metadata: { client_name: scope.client_label, entity_slug: scope.entity_slug,
      qbd_report_company_id: scope.entity_slug, qbd_report_as_of: asOf },
  }] };
}

function confirmedReceipt(receipt, docs) {
  const rows = receipt?.results;
  if (receipt?.total !== docs.length || receipt.failed !== 0 || receipt.refused !== 0 ||
      !Array.isArray(rows) || rows.length !== docs.length) throw new Error('SOURCE_INGEST_RECEIPT_UNCONFIRMED');

  const counts = { created: 0, updated: 0, unchanged: 0 };
  const results = docs.map((doc, index) => {
    const row = rows[index];
    const doc_uid = `${doc.source_type}:${doc.source_id}`;
    if (row?.source_type !== doc.source_type || row.source_id !== doc.source_id ||
        row.doc_uid !== doc_uid || !accepted.includes(row.status)) {
      throw new Error('SOURCE_INGEST_RECEIPT_UNCONFIRMED');
    }
    counts[row.status]++;
    return { doc_uid, status: row.status };
  });
  if (accepted.some(status => receipt[status] !== counts[status])) {
    throw new Error('SOURCE_INGEST_RECEIPT_UNCONFIRMED');
  }
  return { ...counts, total: docs.length, results };
}

/**
 * Send one bounded report batch using injected credential and HTTPS transport.
 * The caller may repeat the same batch after an unconfirmed delivery. No
 * credential, raw response or exception from the host leaves this function.
 */
export async function sendSourceReports(batch, config, { getCredential, transport } = {}) {
  const { binding, origin, credentialTarget } = sourceConfig(config);
  const { body, docs } = prepareSourceReports(batch, binding);
  if (typeof getCredential !== 'function' || typeof transport !== 'function') {
    throw new Error('SOURCE_INGEST_TRANSPORT_REQUIRED');
  }
  let credential;
  try {
    credential = await getCredential(credentialTarget);
  } catch {
    throw new Error('SOURCE_INGEST_CREDENTIAL_UNAVAILABLE');
  }
  if (typeof credential !== 'string' || !grantFormat.test(credential)) {
    throw new Error('SOURCE_INGEST_CREDENTIAL_UNAVAILABLE');
  }
  let response;
  try {
    response = await transport(origin + SOURCE_INGEST_ROUTE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': credential },
      body, redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error('SOURCE_INGEST_DELIVERY_UNCONFIRMED');
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if ([401, 403].includes(response.status)) throw new Error('SOURCE_INGEST_DENIED');
    if (response.status === 413) throw new Error('SOURCE_INGEST_LIMIT');
    throw new Error('SOURCE_INGEST_DELIVERY_UNCONFIRMED');
  }
  const { body: receipt } = await readSourceIngestBody(response);
  return confirmedReceipt(receipt, docs);
}

async function readLocalText(path, limit) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('SOURCE_INGEST_INPUT_INVALID');
    // Bound the read independently of stat in case another process appends.
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error('SOURCE_INGEST_INPUT_INVALID');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await file.close();
  }
}

function readWindowsGrant(target) {
  const { SystemRoot, WINDIR, TEMP, TMP } = process.env;
  const helper = fileURLToPath(new URL('./qbd-reader/read-upload-grant.ps1', import.meta.url));
  const shell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', helper], {
    input: target, encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 4096,
    env: { SystemRoot, WINDIR, TEMP, TMP },
  });
  if (result.error || result.status !== 0) throw new Error('SOURCE_INGEST_CREDENTIAL_UNAVAILABLE');
  return result.stdout;
}

const usage = 'SOURCE_INGEST_USAGE: node operations/source-ingest.mjs <config.json> <report-batch.json> | <config.json> --capture <reader-report.md>';

async function main([configPath, input, capturePath, ...extra]) {
  const capture = input === '--capture';
  if (process.platform !== 'win32' || !configPath || !input || capture !== Boolean(capturePath) || extra.length) {
    throw new Error(usage);
  }
  const config = JSON.parse(await readLocalText(configPath, maxConfigBytes));
  const contents = await readLocalText(capture ? capturePath : input, SOURCE_INGEST_MAX_BODY_BYTES);
  const batch = capture ? capturedVendorReportBatch(contents, config?.binding) : JSON.parse(contents);
  const { created, updated, unchanged, total } = await sendSourceReports(batch, config, {
    getCredential: readWindowsGrant, transport: globalThis.fetch,
  });
  console.log(`SOURCE_INGEST_CONFIRMED total=${total} created=${created} updated=${updated} unchanged=${unchanged}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    const code = error?.message === usage || /^SOURCE_INGEST_[A-Z_]+$/.test(error?.message)
      ? error.message : 'SOURCE_INGEST_INPUT_INVALID';
    console.error(code);
    process.exitCode = 1;
  });
}
