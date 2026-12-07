import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openReaderSession } from '../operations/qbd-reader/broker.mjs';
import { runCompanyQueue } from '../operations/qbd-reader/company-queue.mjs';
import { inspectQuickBooksDesktopHelper } from '../operations/quickbooks-desktop-signed.mjs';

const companies = [
  { companyId: 'a', sourceId: 'books_a', companyFile: 'C:\\Books\\a.qbw', companyName: 'Same Company', legalName: 'Alpha LLC' },
  { companyId: 'b', sourceId: 'books_b', companyFile: 'C:\\Books\\b.qbw', companyName: 'Same Company', legalName: 'Beta LLC' },
];
const options = { asOf: '2026-11-30', now: () => new Date('2026-12-05T14:00:00Z') };

test('busy file, wrong identity, and retry isolate company sessions and destinations', async () => {
  for (const failure of ['busy', 'wrong']) {
    let active = false, identities = 0, reads = 0, retry = false;
    const calls = [], outputs = new Map();
    const dependencies = {
      async openSession(mapping) {
        assert.equal(active, false);
        calls.push(`begin:${mapping.companyFile}`);
        if (mapping.companyId === 'a' && failure === 'busy' && !retry) {
          throw Object.assign(Error(), { code: 'SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION' });
        }
        active = true;
        return {
          async query(xml) {
            assert.match(xml, /CompanyQueryRq/);
            identities++;
            const legal = mapping.companyId === 'a' && !retry ? 'Beta LLC' : mapping.legalName;
            return `<QBXML><QBXMLMsgsRs><CompanyQueryRs requestID="1" statusCode="0" statusSeverity="Info"><CompanyRet><CompanyName>${mapping.companyName}</CompanyName><LegalCompanyName>${legal}</LegalCompanyName></CompanyRet></CompanyQueryRs></QBXMLMsgsRs></QBXML>`;
          },
          async close() { assert.equal(active, true); active = false; calls.push(`end:${mapping.companyId}`); },
        };
      },
      async readClosing() { assert.equal(active, true); reads++; return { total: '12.00' }; },
      async publish(mapping, capture) { assert.equal(active, false); outputs.set(mapping.sourceId, capture); },
    };
    const first = await runCompanyQueue(companies, options, dependencies);
    assert.equal(first.get('books_a').status, 'stale');
    assert.equal(first.get('books_a').retry, true);
    assert.equal(first.get('books_b').status, 'captured');
    assert.deepEqual([...outputs.keys()], ['books_b']);
    assert.equal(reads, 1);
    assert.equal(identities, failure === 'wrong' ? 2 : 1);
    assert.deepEqual(calls, [`begin:${companies[0].companyFile}`, ...(failure === 'wrong' ? ['end:a'] : []), `begin:${companies[1].companyFile}`, 'end:b']);
    retry = true;
    const second = await runCompanyQueue(companies, options, dependencies);
    assert.equal(second.get('books_a').status, 'captured');
    assert.deepEqual([...outputs.keys()].sort(), ['books_a', 'books_b']);
    assert.equal(reads, 3);
  }
});

test('broker paths are source-specific, old reader handshakes cannot query, and cleanup must succeed', async () => {
  const spool = mkdtempSync(join(tmpdir(), 'qbd-broker-'));
  const fake = fileURLToPath(new URL('./fixtures/qbd-reader-broker.mjs', import.meta.url));
  const approved = inspectQuickBooksDesktopHelper({ path: fake, sha256: createHash('sha256').update(readFileSync(fake)).digest('hex') });
  assert.equal(approved.ok, true);
  let launched = 0;
  const open = mode => openReaderSession({ companyFile: join(spool, 'synthetic.qbw'), sourceId: 'books_b' }, {
    approved, spool, deadlineAt: Date.now() + 10_000,
    spawn(path, args, options) {
      launched++;
      assert.equal(path, fake);
      assert.match(args[3].slice(spool.length + 1), /^books_b-/);
      assert.equal(args.includes('--allow-proof-write'), false);
      return spawn(process.execPath, [path, mode, ...args], options);
    },
  });
  await assert.rejects(open('old'), { code: 'QBD_READER_FAILED' });
  for (const mode of ['okay', 'cleanup-failed']) {
    const session = await open(mode);
    assert.equal(await session.query('<synthetic-read/>'), '<synthetic-response/>');
    if (mode === 'okay') await session.close();
    else await assert.rejects(session.close(), { code: 'QBD_READER_FAILED' });
    assert.deepEqual(readdirSync(spool), []);
  }
  assert.equal(launched, 3);
});
