import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdIngest, cmdIngestLocal, cmdLoad, planLoad, postSourceRegistration } from '../brain.mjs';
import { QBD_CAPTURE_FILENAME } from '../operations/client-map.mjs';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { capturedVendorReportBatch, sendSourceReports } from '../operations/source-ingest.mjs';
import { hashToken } from '../worker/src/lib/grants.js';
import { reconcileMonthlyPack } from '../worker/src/lib/monthly-report-reconcile.js';
import { readMonthlyPack } from '../worker/src/lib/monthly-report-store.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { fullPack } from './fixtures/monthly-pack.mjs';
import { localReportOptions } from './fixtures/qbd-report-child.mjs';

const clock = '2026-12-05T12:00:00.000Z';
const close = '2026-11-30';
const first = { id: 'synthetic-a', source: 'qbd-report-synthetic-a', name: 'Cool Systems' };
const peer = { id: 'synthetic-b', source: 'qbd-report-synthetic-b', name: 'Cool Heating Systems' };

function sdkSession(mapping, calls) {
  const company = `<CompanyRet><CompanyName>${mapping.companyName}</CompanyName><LegalCompanyName>${mapping.legalName}</LegalCompanyName></CompanyRet>`;
  const vendor = '<VendorRet><ListID>V-1</ListID><Name>Synthetic Vendor</Name></VendorRet>';
  const aging = '<ReportRet><ReportTitle>A/P Aging Summary</ReportTitle><ReportSubtitle>As of November 30, 2026</ReportSubtitle>' +
    '<ReportBasis>Accrual</ReportBasis><NumRows>2</NumRows><NumColumns>1</NumColumns>' +
    '<ColDesc colID="1" dataType="AMTTYPE"><ColTitle titleRow="1" value="TOTAL"/></ColDesc>' +
    '<ReportData><DataRow rowNumber="1"><RowData rowType="vendor" value="Synthetic Vendor"/><ColData colID="1" value="50.00"/></DataRow>' +
    '<TotalRow rowNumber="2"><ColData colID="1" value="50.00"/></TotalRow></ReportData></ReportRet>';
  return {
    async query(xml) {
      const [, kind, request] = /<(Company|Vendor|AgingReport)QueryRq requestID="(\d+)"/u.exec(xml);
      calls.push([mapping.sourceId, kind]);
      if (kind === 'AgingReport') assert.ok(xml.includes(`<ToReportDate>${close}</ToReportDate>`));
      const iterator = kind === 'Vendor' ? ' iteratorID="synthetic" iteratorRemainingCount="0"' : '';
      return `<QBXML><QBXMLMsgsRs><${kind}QueryRs requestID="${request}" statusCode="0" statusSeverity="Info"${iterator}>` +
        `${{ Company: company, Vendor: vendor, AgingReport: aging }[kind]}</${kind}QueryRs></QBXMLMsgsRs></QBXML>`;
    },
    async close() { calls.push([mapping.sourceId, 'EndSession']); },
  };
}

test('mapped Windows capture, scoped delivery and reviewed export yield one company’s cited close and correction', {
  skip: process.platform !== 'win32',
}, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'qbd-combined-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(Date, 'now', () => Date.parse(clock));
  const local = await createProductFixture({ env: { INGEST_VERSION: { id: 'synthetic-runtime' } } });
  const remote = await createProductFixture();
  t.after(async () => { await Promise.all([...local.waitUntil, ...remote.waitUntil]); local.close(); remote.close(); });
  local.raw("INSERT INTO source_original_id_key_state (tenant_id, signing_salt) VALUES ('primary', ?)", 'a'.repeat(64));
  const request = (db, input, init) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).origin, 'https://fixture.invalid');
    return db.worker.fetch(req, db.env, { waitUntil(p) { db.waitUntil.push(Promise.resolve(p)); } });
  };
  t.mock.method(globalThis, 'fetch', (input, init) => request(local, input, init));

  const reportRoot = join(home, 'reports');
  const folders = [first, peer].map(company => {
    const path = join(reportRoot, company.id);
    mkdirSync(path, { recursive: true });
    return { path, source: company.source, feed: true, report_company: { company_id: company.id,
      client_id: company.id, category: 'client', printed_company: company.name } };
  });
  const companies = [first, peer].map((company, index) => ({
    companyId: company.id, sourceId: company.source, folder: folders[index].path,
    companyFile: join(home, `${company.id}.qbw`), companyName: company.name, legalName: `${company.name} LLC`,
  }));
  const manifest = {
    client: { slug: 'synthetic' }, brain: { domain: 'fixture.invalid' },
    corpora: { upload: { enabled: true, report_root: reportRoot, folders } },
    operations: { daily_refresh: { enabled: true, timezone: 'UTC', sources: { upload: { state: 'selected' } } },
      quickbooks_desktop_reader: { enabled: true, artifact_path: join(home, 'reader.exe'), artifact_sha256: 'a'.repeat(64),
        as_of: close, companies } },
  };
  const manifestPath = join(home, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  for (const source of [first.source, peer.source]) {
    const registered = await postSourceRegistration('https://fixture.invalid', remote.env.ADMIN_KEY, { source, kind: 'upload' },
      (input, init) => request(remote, input, init));
    assert.equal(registered.registered, true);
  }

  const packFor = (company, overrides = {}) => fullPack({ ...company, ...overrides });
  const pack = packFor(first);
  function stagePack(input, folder) {
    for (const file of input.files) writeFileSync(join(folder.path, file.name), file.bytes);
    const { now, amount, files, exportedAt, ...fields } = input;
    const descriptor = join(home, `${folder.source}.json`);
    writeFileSync(descriptor, JSON.stringify({ ...fields, files: files.map(({ name, kind }) => ({ name, kind })) }));
    return descriptor;
  }
  const importPack = (descriptor, dry = false) => cmdIngest(manifestPath, {
    flags: { from: 'quickbooks-desktop-reports', pack: descriptor, ...(dry ? { 'dry-run': true } : {}) },
    cloudMetadata: { platform: 'linux' }, lifecycleLockHeld: true, now: clock, resolveAdminKey: () => remote.env.ADMIN_KEY,
    resolveBaseUrl: () => 'https://fixture.invalid', fetchImpl: (input, init) => request(remote, input, init),
  });
  const descriptor = stagePack(pack, folders[0]);
  assert.equal((await importPack(descriptor, true)).status, 'preview');

  let busy = true;
  const calls = [], checks = [];
  const refresh = () => runDailyRefreshCli(manifestPath, {
    home, silent: true, platform: 'win32', principal: 'sid:S-1-0-0', ensureBrainDirectoryAccess() {},
    now: () => new Date(clock), appendObservation() {}, acquireLock: () => ({ assertOwned() {}, release() {} }),
    readUpdateTransaction: () => null, turnStore: { read: () => null, write() {} }, readFreshness: async () => ({}),
    writeReceipt() {}, writeFailureLog() {},
    buildPlan: (m, path) => planDailyRefresh({ m, manifestPath: path, platform: 'win32', principal: 'sid:S-1-0-0',
      localTimezone: 'UTC', planLoadFn: planLoad }),
    quickBooksReader: { openSession: async mapping => {
      calls.push([mapping.sourceId, 'BeginSession']);
      if (mapping.sourceId === first.source && busy) {
        throw Object.assign(new Error(), { code: 'SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION' });
      }
      return sdkSession(mapping, calls);
    } },
    brainModule: { cmdLoad: (path, options) => cmdLoad(path, { ...options, log() {}, commands: {
      ingestLocal: (m, p, flags, capture) => cmdIngestLocal(m, p, flags, {
        ...localReportOptions, ...capture, resolveAdminKey: () => local.env.ADMIN_KEY,
        onReportIdentityDecision: decision => checks.push(decision),
      }),
    } }) },
  });

  await refresh();
  assert.deepEqual(local.rows('SELECT source FROM documents').map(row => row.source), [peer.source]);
  assert.equal(calls.some(([source, step]) => source === first.source && step === 'Company'), false);
  busy = false;
  await refresh();
  assert.ok(calls.some(([source, step]) => source === first.source && step === 'AgingReport'));
  assert.ok(calls.some(([source, step]) => source === first.source && step === 'EndSession'));
  assert.ok(checks.some(({ companyId, outcome }) => companyId === first.id && outcome === 'matched'));
  const landed = local.first('SELECT source, meta FROM documents WHERE source=?', first.source);
  assert.equal(JSON.parse(landed.meta).qbd_report_company_id, first.id);
  assert.equal(local.first('SELECT count(*) AS n FROM documents WHERE source=?', first.source).n, 1);
  const captureText = readFileSync(join(folders[0].path, QBD_CAPTURE_FILENAME), 'utf8');
  assert.match(captureText, /Report total, row 2: 50\.00/u);
  assert.match(local.first('SELECT text FROM chunks WHERE doc_uid=?', `${first.source}:${QBD_CAPTURE_FILENAME}`).text,
    /Report total, row 2: 50\.00/u);

  const binding = { source_type: first.source, source_id_prefix: `${first.id}/report/`, client_label: first.name, entity_slug: first.id };
  const grant = 'synthetic-cross-build-fixture'.padEnd(43, '-');
  remote.raw(`INSERT INTO grants(grant_id,display_name,capabilities,expires_at,created_at,created_by,source_ingest)
    VALUES ('synthetic-cross-build','Synthetic Sender','["source_ingest"]',?,?,'owner',?)`,
    Date.parse(clock) + 10_000, Date.parse(clock), JSON.stringify(binding));
  remote.raw("INSERT INTO grant_credentials(token_hash,grant_id,created_at) VALUES (?, 'synthetic-cross-build', ?)",
    await hashToken(grant), Date.parse(clock));
  const batch = capturedVendorReportBatch(captureText, binding);
  const transfer = (scope = binding, envelope = batch) => sendSourceReports(envelope,
    { brainOrigin: 'https://fixture.invalid', credentialTarget: 'synthetic-reference', binding: scope }, {
    getCredential: async () => grant, transport: (input, init) => request(remote, input, init),
  });
  assert.equal((await transfer()).created, 1);
  assert.equal((await transfer()).unchanged, 1);
  remote.seen.sql.length = 0;
  const crossedScope = { ...binding, source_type: peer.source };
  assert.throws(() => capturedVendorReportBatch(captureText, crossedScope), { message: 'SOURCE_INGEST_REPORT_INVALID' });
  await assert.rejects(transfer(crossedScope, { docs: [{ ...batch.docs[0], source_type: peer.source }] }),
    { message: 'SOURCE_INGEST_DENIED' });
  assert.ok(remote.seen.sql.some(sql => /FROM grant_credentials/u.test(sql)));
  assert.equal(remote.first('SELECT count(*) AS n FROM documents WHERE source=?', peer.source).n, 0);

  assert.equal((await importPack(descriptor)).revision, 1);
  const wrong = packFor(peer, { amount: '26.00' });
  assert.equal((await importPack(stagePack(wrong, folders[1]))).status, 'accepted');
  const peerBytes = { ...pack, files: wrong.files };
  await assert.rejects(importPack(stagePack(peerBytes, folders[0]), true), /printed_company_mismatch/u);
  const crossed = { ...packFor(first), company: { id: first.id, source: first.source, name: peer.name } };
  await assert.rejects(importPack(stagePack(crossed, folders[0])), /report_feed_binding_invalid/u);
  const session = await remote.ownerHeaders();
  async function ask(id, source) {
    const q = `What was net income for ${id} in 2026-11 on an accrual basis from QuickBooks Desktop reports?`;
    const response = await remote.post('/api/rag/think', { q, ...(source ? { source } : {}) }, session);
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.answer.trim().split('\n').length, 5);
    for (const label of ['Records and period', 'Missing or duplicate evidence', 'Assumptions and estimates', 'How to check']) {
      assert.ok(answer.answer.includes(label), label);
    }
    return answer;
  }
  const before = await ask(first.id);
  assert.match(before.answer, /^Net income was USD 25\.00/u);
  assert.doesNotMatch(before.answer, /Cool Heating Systems|26\.00/u);
  const peerAnswer = await ask(peer.id);
  assert.match(peerAnswer.answer, /^Net income was USD 26\.00/u);
  assert.match(peerAnswer.answer, /Cool Heating Systems/u);
  const wrongSource = await ask(first.id, peer.source);
  assert.match(wrongSource.answer, /^No amount is established/u);
  assert.doesNotMatch(wrongSource.answer, /\b0\.00\b/u);
  assert.deepEqual(wrongSource.citations, []);
  const reconciled = reconcileMonthlyPack(await readMonthlyPack(remote.env, pack), { now: Date.parse(clock) });
  assert.equal(reconciled.assessment.percent, 100);
  assert.equal(before.citations[0].location.cell, 'B15');
  assert.deepEqual(before.citations[1].location, { page: 1, line: 15 });

  const corrected = packFor(first, { amount: '26.00', revision: 2, exportedAt: '2026-12-03T15:00:00.000Z' });
  const correctionPath = stagePack(corrected, folders[0]);
  assert.equal((await importPack(correctionPath)).status, 'accepted');
  assert.equal((await importPack(correctionPath)).status, 'replayed');
  const after = await ask(first.id);
  assert.match(after.answer, /^Net income was USD 26\.00/u);
  assert.notEqual(after.citations[0].href, before.citations[0].href);
  for (const [answer, amount, input] of [[before, '25.00', pack], [after, '26.00', corrected]]) {
    const page = await remote.worker.fetch(new Request(answer.citations[0].href, { headers: session }), remote.env, {});
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp(`Net Income · ${amount.replace('.', '\\.')}`, 'u'));
    const pdf = await remote.worker.fetch(new Request(`${answer.citations[1].href}?download=1`, { headers: session }), remote.env, {});
    assert.equal(pdf.status, 200);
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), input.files[1].bytes);
  }
});
