import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cmdLoad, planLoad } from '../brain.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { planDailyRefresh } from '../operations/daily-refresh-plan.mjs';

test('the owner daily loader skips stale company evidence, ingests the peer, and retries after restart', { skip: process.platform !== 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'qbd-daily-'));
  const folders = ['books_a', 'books_b'].map(source => ({ source, path: join(home, source), feed: true }));
  for (const folder of folders) mkdirSync(folder.path);
  const manifest = { client: { slug: 'example' }, brain: { domain: 'example.invalid' }, corpora: { upload: { enabled: true, folders } },
    operations: { daily_refresh: { enabled: true, timezone: 'UTC', sources: { upload: { state: 'selected' } } },
      quickbooks_desktop_reader: { enabled: true, artifact_path: join(home, 'reader.exe'), artifact_sha256: 'a'.repeat(64),
        companies: folders.map(({ path, source }, index) => ({ companyId: `company-${index}`, sourceId: source, folder: path,
          companyFile: join(home, `synthetic-${index}.qbw`), companyName: 'Synthetic Books', legalName: `Synthetic Entity ${index}` })) } } };
  const file = join(home, 'manifest.json');
  writeFileSync(file, JSON.stringify(manifest));
  const pathFor = source => join(folders.find(folder => folder.source === source).path, 'quickbooks-vendor-closing.md');
  const prior = '# QuickBooks company ID company-0 · source books_a\nEarlier report\n';
  writeFileSync(pathFor('books_a'), prior);
  const calls = [], imported = new Map();
  let retry = false, rebind = false;
  const controls = {
    async openSession(mapping) {
      calls.push(`begin:${mapping.sourceId}`);
      if (mapping.sourceId === 'books_a' && !retry) throw Object.assign(Error(), { code: 'SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION' });
      return {
        async query() {
          return `<QBXML><QBXMLMsgsRs><CompanyQueryRs requestID="1" statusCode="0" statusSeverity="Info"><CompanyRet><CompanyName>${mapping.companyName}</CompanyName><LegalCompanyName>${mapping.legalName}</LegalCompanyName></CompanyRet></CompanyQueryRs></QBXMLMsgsRs></QBXML>`;
        },
        async close() { calls.push(`end:${mapping.sourceId}`); },
      };
    },
    async readClosing(_query, asOf) {
      assert.equal(asOf, '2026-12-04');
      return { asOf, basis: 'Accrual', total: '10.00', totalRow: 2, title: 'A/P Aging Summary',
        vendors: [{ id: 'V-1', name: 'Synthetic Vendor', amount: '10.00', row: 1 }] };
    },
  };
  const run = () => runDailyRefreshCli(file, {
    home, silent: true, platform: 'win32', principal: 'sid:S-1-0-0', ensureBrainDirectoryAccess() {},
    now: () => new Date('2026-12-05T02:00:00Z'), appendObservation() {},
    acquireLock: () => ({ assertOwned() {}, release() {} }), readUpdateTransaction: () => null,
    turnStore: { read: () => null, write() {} }, readFreshness: async () => ({}), writeReceipt() {}, writeFailureLog() {},
    buildPlan: (m, manifestPath) => planDailyRefresh({ m, manifestPath, platform: 'win32', principal: 'sid:S-1-0-0', localTimezone: 'UTC', planLoadFn: planLoad }),
    quickBooksReader: controls,
    brainModule: { cmdLoad: (manifestPath, options) => {
      if (!(options.quickBooksCaptureResults instanceof Map)) return { status: 'failed' };
      if (rebind) {
        const changed = structuredClone(manifest);
        changed.corpora.upload.folders.reverse();
        writeFileSync(file, JSON.stringify(changed));
      }
      return cmdLoad(manifestPath, { ...options, log() {}, commands: {
        ingestLocal(_m, _path, flags) {
          calls.push(`ingest:${flags.source}`);
          if (existsSync(pathFor(flags.source))) imported.set(flags.source, readFileSync(pathFor(flags.source), 'utf8'));
          return { documents_sent: 1, documents_accepted: 1 };
        },
      } });
    } },
  });
  await run();
  assert.deepEqual(calls, ['begin:books_a', 'begin:books_b', 'end:books_b', 'ingest:books_b']);
  assert.equal(readFileSync(pathFor('books_a'), 'utf8'), prior);
  assert.equal(imported.has('books_a'), false);
  assert.match(imported.get('books_b'), /Synthetic Entity 1/);
  retry = true;
  calls.length = 0;
  await run();
  assert.deepEqual(calls, ['begin:books_a', 'end:books_a', 'begin:books_b', 'end:books_b', 'ingest:books_a', 'ingest:books_b']);
  assert.match(imported.get('books_a'), /Synthetic Entity 0/);
  rebind = true;
  calls.length = 0;
  const changed = await run();
  assert.equal(changed.sources[0].status, 'failed');
  assert.deepEqual(calls, ['begin:books_a', 'end:books_a', 'begin:books_b', 'end:books_b']);
});
