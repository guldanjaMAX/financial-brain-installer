// A real Windows Documents folder holds junctions (My Music, My Pictures,
// My Videos). One unsupported file beside them used to fail every daily run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdIngestLocal, cmdLoad, credentialScannerFingerprint } from '../brain.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';
import { projectSourceFreshness } from '../worker/src/lib/source-inventory-merge.js';
import * as ingest from '../ingest/run.mjs';
import { ingestPlanStore } from './helpers/ingest-plan-store.mjs';
globalThis.fetch = () => assert.fail('unmocked network');

const LINKS = ['My Music', 'My Pictures', 'My Videos'];
const cases = {
  'links beside an unsupported file': { files: ['Old notes.zzz'], expect: 'complete' },
  'links beside 28 unsupported files': { files: Array.from({ length: 28 }, (_, i) => 'Old notes ' + i + '.zzz'), expect: 'complete' },
  'links alone keep their earlier result': { files: [], expect: 'partial' },
  'a failed read still records an error and leaves the day open': { files: ['Old notes.zzz', 'broken.pdf'], expect: 'partial' },
  'a file still held from under a link still fails': { files: ['Old notes.zzz'], held: 'documents:My Music/old.txt', expect: 'failed' },
};
for (const [name, { files, held, expect }] of Object.entries(cases)) {
  test('folder daily in Documents, ' + name, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T12:00:00.000Z') });
    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
    const { default: worker } = await import('../worker/src/index.js');
    const { sourceInventory } = await import('../worker/src/lib/store-d1.js');
    const store = ingestPlanStore();
    t.after(() => store.db.close());
    const env = { ...store.env, ADMIN_KEY: 'fixture-only', SESSION_SIGNING_KEY: 'fixture-session' };
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'daily-documents-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'Documents'), manifest = join(root, 'brain.manifest.json');
    mkdirSync(path);
    writeFileSync(join(path, 'Office supplies.txt'), 'Synthetic office supplies receipt, total 12.10 dollars, paid by card. '.repeat(3));
    for (const file of files) writeFileSync(join(path, file), 'synthetic bytes');
    for (const link of LINKS) {
      mkdirSync(join(root, link));
      writeFileSync(join(root, link, 'never-read.txt'), 'Synthetic file outside the walk.');
      if (process.platform !== 'win32') symlinkSync(join(root, link), join(path, link), 'dir');
    }
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        foreach ($name in 'My Music', 'My Pictures', 'My Videos') {
          $link = New-Item -ItemType Junction -Path (Join-Path Documents $name) -Target (Join-Path $PWD $name)
          if ($link.LinkType -ne 'Junction') { throw 'Expected a junction' }
          $link.Attributes = $link.Attributes -bor [IO.FileAttributes]::Hidden
          if (!((Get-Item -Force -LiteralPath $link.FullName).Attributes -band [IO.FileAttributes]::Hidden)) { throw 'Expected hidden link' }
        }`], { cwd: root, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() } });
    }
    for (const link of LINKS) assert.ok(lstatSync(join(path, link)).isSymbolicLink());
    writeFileSync(manifest, JSON.stringify({ brain: { domain: 'fixture.invalid' }, client: { slug: 'fixture' },
      safety: { ocr: { enabled: false } }, corpora: { local_folder: { enabled: true, path, source: 'documents' } } }));
    const state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint() };
    const posted = [];
    const options = {
      withSourceIngestLock: async (_opts, run) => run({ assertOwned() {} }),
      // The folder walk and the text reader are the real ones.
      ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state),
        saveState: (_path, next) => Object.assign(state, structuredClone(next)),
        prepare: (file, opts) => file.rel === 'broken.pdf'
          ? { skip: { path: file.rel, reason: 'Synthetic damaged file', code: 'extraction_failed' } } : ingest.prepare(file, opts) }),
      resolveBaseUrl: async () => 'https://fixture.invalid', resolveAdminKey: () => env.ADMIN_KEY,
      postSourceReceipt: async (_base, _key, body) => {
        posted.push(body);
        const response = await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/source-receipt', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY }, body: JSON.stringify(body),
        }), env, { waitUntil() {} });
        assert.equal(response.status, 200);
        return response.json();
      },
      listStoredSourceFamilies: async () => held ? new Set([held]) : store.uids(),
      removalPlanRequest: store.request, removalPlanRuntime: () => 'fixture-runtime', reportBacklog: async () => {},
      sendBatches: async ({ groups, onResult }) => {
        for (const item of groups.flat()) onResult(item, { status: 'created' });
        return { created: groups.flat().length, updated: 0, unchanged: 0, refused: 0, failed: 0 };
      },
    };
    const plan = { ready: true, enabled: true, identity: { id: 'fixture' }, manifest_path: manifest,
      sources: [{ key: 'local_folder', source_names: ['documents'], run_key: 'local_folder', class: 'machine-pull', owner: 'daily-task', status: 'ready' }] };
    for (let day = 0; day < (held ? 1 : 2); day++) {
      const result = await runDailyRefresh({ plan, home: root, now: () => new Date(), scheduledInvocation: true,
        acquireLock: () => ({ assertOwned() {}, release() {} }),
        runSource: () => cmdLoad(manifest, { flags: { only: 'local_folder' }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
          commands: { ingestLocal: (m, p, flags) => cmdIngestLocal(m, p, flags, options) } }),
        readFreshness: async () => {
          const [row] = projectSourceFreshness((await sourceInventory(env, { now: Date.now() })).rows);
          return row ? { documents: { ...row.receipt, kind: row.kind, state: row.freshness.state } } : {};
        },
        writeReceipt() {}, writeFailureLog() {} });
      const receipt = posted.at(-1);
      assert.deepEqual(Object.keys(state.done), ['Office supplies.txt']);
      assert.equal(result.status, expect, JSON.stringify(result.sources[0]));
      // Every omission stays counted, and none is ever called a full sweep.
      assert.equal(receipt.docs_refused + receipt.docs_failed, LINKS.length + files.length);
      assert.equal(receipt.complete_sweep, false);
      if (files.includes('broken.pdf')) {
        assert.equal(receipt.status, 'error');
        assert.equal(receipt.docs_failed, 1);
        assert.equal(result.sources[0].issue_code, 'EXTRACTION_FAILED');
        assert.equal(result.sources[0].check_verified, false);
      }
      assert.doesNotMatch(JSON.stringify(posted), /My Music|Old notes/);
      if (expect === 'complete') {
        assert.deepEqual(result.sources[0].withheld_reasons, { local_file_unsupported: files.length, local_file_excluded: LINKS.length });
        if (files.length === 1) {
          assert.equal(state.last_check_omissions['Old notes.zzz'], 'local_file_unsupported');
          assert.equal(state.last_check_omissions['My Music'], 'local_file_excluded');
        } else {
          assert.equal(Object.keys(state.last_check_omissions).length, 25);
          assert.equal(state.last_check_omissions_more, 6);
          assert.equal(receipt.docs_refused, 31);
        }
      } else assert.equal(receipt.provider_check_complete, undefined);
      t.mock.timers.tick(86400000);
    }
  });
}
