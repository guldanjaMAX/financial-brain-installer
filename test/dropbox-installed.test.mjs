import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { cmdLoad, cmdIngestProvider } from '../brain.mjs';
import { windowsFileChildEnvironment } from '../operations/current-user-file.mjs';
import { canonicalSourceIngestStatePath } from '../operations/source-ingest-lock.mjs';
import { runDailyRefreshCli } from '../operations/daily-refresh-run.mjs';
import { dailyRefreshIdentity } from '../operations/daily-refresh-plan.mjs';
import { providerNoChangeCheckAt, parseProviderWithheldReason } from '../worker/src/lib/source-receipt.js';
import { coverageGapReport, sourceInventory } from '../worker/src/lib/store-d1.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { providerEnvelope, providerSyncResult } from '../connectors/provider-sync.mjs';
import { normalizeProviderResult } from '../connectors/provider-runtime.mjs';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { syncDropbox } from '../connectors/dropbox.mjs';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const text = 'The scheduled project review is December 15. The plan records the approved delivery milestone.';

test('daily Dropbox reports a saved budget stop, a provider failure, and verified completion', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dropbox-daily-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const f = await createProductFixture();
  t.after(() => f.close());
  const path = join(home, 'manifest.json');
  const statePath = join(home, 'provider-state.json');
  const manifest = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: { enabled: true, source: 'files' } } };
  const principal = process.platform === 'win32' ? 'sid:S-1-0-0' : 'uid:501';
  const identity = dailyRefreshIdentity(manifest, principal);
  writeFileSync(path, JSON.stringify(manifest));
  writeFileSync(statePath, '{}');
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  let clock = NOW, window = 0, listings = 0;
  const total = 25;
  const delivered = [], lines = [], failures = [], health = [];
  const inventory = async () => Object.fromEntries((await sourceInventory(f.env, { now: clock })).rows
    .map(row => [row.source_id, { ...row.receipt, kind: row.kind }]));
  const provider = {
    // A repeated provider 401 checks the durable renewal fence too. Keep that
    // fallback on this fixture's file store, never the Mac credential store.
    storage: { backend: "file", platform: "linux", home },
    ingestNowMs: () => clock,
    withSourceIngestLock: async (_scope, task) => task({ assertOwned() {} }),
    oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
      loadProviderSyncState: state, saveProviderSyncState: (_p, _s, next) => writeFileSync(statePath, JSON.stringify(next)) },
    resolveAdminKey: () => f.env.ADMIN_KEY,
    resolveBaseUrl: () => 'https://fixture.invalid',
    fetchImpl: async url => {
      if (url.endsWith('/users/get_current_account')) return Response.json({ root_info: {
        '.tag': 'user', root_namespace_id: '100', home_namespace_id: '100',
      } });
      if (url.includes('/list_folder')) {
        listings++;
        return Response.json({ cursor: 'terminal', has_more: false, entries: Array.from({ length: total }, (_, i) => ({
          '.tag': 'file', name: `item-${i}.txt`, path_lower: `/item-${i}.txt`, rev: `r${i}`, size: text.length,
        })) });
      }
      return window === 2 ? Response.json({}, { status: 401 }) : new Response(text);
    },
    requestIngestBatch: async ({ docs }) => {
      const response = await f.post('/api/admin/brain/ingest/batch', { docs }, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(response.status, 200);
      delivered.push(...docs.map(doc => doc.source_id));
      if (window === 1) clock = NOW + 56_000;
      return { results: (await response.json()).results };
    },
    postSourceReceipt: async (_base, _key, receipt) => {
      const response = await f.post('/api/admin/brain/source-receipt', receipt, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(response.status, 200);
      return response.json();
    },
    listStoredSourceFamilies: async () => new Set(),
  };
  const run = async () => {
    clock = NOW + window++ * 86_400_000;
    lines.length = 0;
    const result = await runDailyRefreshCli(path, {
      home, principal, brainModule: {}, now: () => new Date(clock), log: line => lines.push(line),
      buildPlan: async () => ({ identity, manifest_path: path, ready: true, enabled: true,
        max_runtime_minutes: 1, sources: [{ key: 'dropbox', run_key: 'dropbox', source_names: ['files'],
          class: 'machine-pull', owner: 'daily-task', status: 'ready' }] }),
      inspectSchedule: async () => ({ installed: true, enabled: true, plan_matches_registered_definition: true,
        registered_node_usable: true, registered_runner_usable: true }),
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      readFreshness: inventory, writeReceipt() {}, writeFailureLog: failure => failures.push(failure),
      reportHealth: report => health.push(report.result),
      runSource: (_source, lease) => cmdLoad(path, {
        flags: { only: 'dropbox' }, lifecycleLockHeld: true, allowPartialRefresh: true,
        ingestDeadlineAt: lease.deadlineAt, assertOwned: lease.assertOwned,
        probes: { dropbox: () => ({ connected: true }) },
        commands: { ingestProvider: (m, p, flags, options) => cmdIngestProvider(m, p, flags, { ...options, ...provider }) },
      }),
    });
    return { result, summary: lines.join('\n'), source: (await inventory()).files, failureCount: failures.length };
  };

  const first = await run();
  assert.equal(state().dropbox_checkpoint.progress.files_done, 20);
  assert.equal(state().cursor, null);
  const failed = await run();
  assert.equal(failed.result.sources[0].status, 'failed');
  assert.match(failed.summary, /Needs you: Dropbox/);
  assert.equal(failed.source.latest_run.outcome, 'failed');
  assert.equal(failed.failureCount, 1);
  assert.equal(state().dropbox_checkpoint.progress.files_done, 20);
  const complete = await run();
  assert.equal(complete.result.status, 'complete');
  assert.equal(complete.result.sources[0].check_verified, true);
  assert.match(complete.summary, /OK: Dropbox is up to date/);
  assert.equal(state().cursor, 'terminal');
  assert.equal(listings, 1);
  assert.equal(delivered.length, total);
  assert.equal(new Set(delivered).size, total);
  assert.deepEqual(health, ['partial', 'failed', 'complete']);
  assert.equal(first.result.sources[0].status, 'deferred');
  assert.equal(first.result.sources[0].check_verified, false);
  assert.equal(first.result.sources[0].retry_policy, 'next_scheduled_daily_run');
  assert.equal(first.failureCount, 0);
  assert.match(first.summary, /Catching up: Dropbox: Still loading\. 20 of 25 files loaded\. It will continue automatically at the next run\./);
  assert.equal(first.source.status, 'ready');
  assert.equal(first.source.latest_run.outcome, 'partial');
  assert.equal(first.source.last_successful_run_at, null);
  assert.equal(first.source.last_check_at, null);
});

function assertPrivateCheckpoint(journal, { walOpen = false } = {}) {
  if (process.platform !== 'win32') {
    assert.equal(statSync(journal).mode & 0o777, 0o600);
    return;
  }
  const env = { ...windowsFileChildEnvironment(), DROPBOX_TEST_JOURNAL: journal,
    DROPBOX_TEST_WAL_OPEN: walOpen ? '1' : '0' };
  const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probe = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $journal = $env:DROPBOX_TEST_JOURNAL
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $flags = [Security.AccessControl.InheritanceFlags] 'ContainerInherit, ObjectInherit'
    $directory = Split-Path -Parent $journal
    $paths = @($journal, $directory)
    if ($env:DROPBOX_TEST_WAL_OPEN -eq '1') { $paths += "$journal-wal", "$journal-shm" }
    foreach ($path in $paths) {
      $acl = Get-Acl -LiteralPath $path
      $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or
          $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { exit 1 }
      if ($path -eq $directory -and (!$acl.AreAccessRulesProtected -or
          $rules[0].InheritanceFlags -ne $flags -or $rules[0].PropagationFlags -ne 'None')) { exit 1 }
    }
  `], { env, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.equal(probe.status, 0, 'Dropbox checkpoint files and inheritable directory ACL allow only the current user');
}

test('real Dropbox load registry forwards the daily execution options', async t => {
  t.mock.method(console,'log',() => {});
  const root = mkdtempSync(join(process.env.HOME, 'dropbox-dispatch-'));
  const path = join(root, 'manifest.json');
  writeFileSync(path, JSON.stringify({ client: { slug: 'fixture' }, corpora: { dropbox: { enabled: true } } }));
  let dispatches = 0, forwarded;
  const options = { lifecycleLockHeld: true, flags: { only: 'dropbox' }, log() {}, ingestDeadlineAt: NOW + 1234,
    probes: { dropbox: () => ({ connected: true }) }, commands: { ingestProvider: async (...args) => {
      dispatches++; forwarded = args[3]; throw new Error('synthetic dispatch stop');
    } } };
  await assert.rejects(cmdLoad(path, options));
  assert.equal(dispatches, 1, 'the real provider dispatch was reached');
  assert.equal(forwarded, options);
});

for (const pathRoot of [{ '.tag': 'home' }, { '.tag': 'root', root: '123' }, { '.tag': 'namespace_id', namespace_id: '456' }]) {
  test(`installed Dropbox command resumes acknowledged batches with ${pathRoot['.tag']} manifest selection`, async t => {
    const output=[];
    t.mock.method(console,'log',line => output.push(line));
    const root = mkdtempSync(join(process.env.HOME, 'dropbox-installed-'));
    const path = join(root, 'manifest.json');
    const manifest = { brain: { domain: 'fixture.invalid' }, corpora: { dropbox: {
      enabled: true, source: 'files', root_path: '', path_root: pathRoot,
    } } };
    writeFileSync(path, JSON.stringify(manifest));
    const journal = join(dirname(canonicalSourceIngestStatePath({ manifestPath: path, sourceName: 'files' })),
      '._brain-ingest', '.brain-ingest-files.json.dropbox.sqlite');
    let clock = NOW, state = {}, lists = 0, bodies = 0, writes = 0, locks = 0;
    const receipts = [], delivered = [];
    const options = { ingestDeadlineAt: NOW + 6000, ingestNowMs: () => clock,
      withSourceIngestLock: async (_input, task) => { locks++; return task({ assertOwned() {} }); },
      oauth: { providerAccessToken: async () => ({ accessToken: 'synthetic', connection: {} }),
        loadProviderSyncState: () => structuredClone(state), saveProviderSyncState: (_p, _s, next) => { state = structuredClone(next); } },
      resolveAdminKey: () => 'synthetic', resolveBaseUrl: () => 'https://fixture.invalid',
      fetchImpl: async (url, init) => {
        assert.equal(new Headers(init.headers).get('Dropbox-API-Path-Root'), JSON.stringify(pathRoot));
        if (url.includes('files/list_folder')) {
          lists++;
          return new Response(JSON.stringify({ cursor: 'end', has_more: false, entries: Array.from({ length: 25 }, (_, i) => ({
            '.tag': 'file', name: `file-${i}.txt`, path_lower: `/file-${i}.txt`, rev: `r${i}`, size: text.length,
          })) }));
        }
        bodies++;
        return new Response(text);
      }, requestIngestBatch: async ({ docs }) => {
        writes++; delivered.push(...docs.map(d => d.source_id));
        if (writes === 1) {
          if (process.platform === 'win32') assertPrivateCheckpoint(journal, { walOpen: true });
          clock += 2000;
        }
        return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'updated' })) };
      }, listStoredSourceFamilies: async () => new Set(),
      applyDriveRemovals: async () => assert.fail('no removals expected'),
      postSourceReceipt: async (_b, _k, receipt) => {
        receipts.push(receipt); return { ...receipt,dropbox_coverage_version:1 };
      },
    };
    const first = await cmdIngestProvider(manifest, path, { from: 'dropbox' }, options);
    assert.ok(locks >= 2 && lists === 1 && writes === 1, 'leases, provider reads and delivery reached');
    assert.equal(first.cursor_advanced, false);
    assert.ok(state.dropbox_checkpoint, 'accepted batch checkpoint persisted');
    assert.equal(state.dropbox_checkpoint.progress.files_done, 20);
    assert.equal(delivered.length, 20);
    assertPrivateCheckpoint(journal);
    clock = NOW + 86_400_000;
    const second = await cmdIngestProvider(manifest, path, { from: 'dropbox' }, { ...options, ingestDeadlineAt: clock + 60_000 });
    assert.equal(second.cursor_advanced, true);
    assert.equal(state.cursor, 'end');
    assert.equal(lists, 1, 'saved pending page resumes without relisting');
    assert.equal(bodies, 25, 'acknowledged file bodies were not downloaded again');
    assert.equal(new Set(delivered).size, 25);
    assert.ok(receipts.some(r => r.walk_complete === false));
    assert.ok(receipts.some(r => r.provider_check_complete === true));
    assert.ok(output.some(line => /first load: 20 .* files so far/.test(line)));
    assert.ok(output.some(line => /no provider cursor was advanced/.test(line)));
    assert.ok(output.some(line => /terminal provider cursor was saved/.test(line)));
  });
}

test('manifest schema and template declare the exact Dropbox path-root choices', () => {
  const schema = JSON.parse(readFileSync(new URL('../manifest.schema.json', import.meta.url)));
  const block = schema.properties.corpora.properties.dropbox.properties.path_root;
  assert.ok(block?.oneOf, 'path-root choices are part of the shipped manifest contract');
  assert.deepEqual(block.oneOf.map(choice => choice.properties['.tag'].const), ['auto', 'home', 'root', 'namespace_id']);
  const template = JSON.parse(readFileSync(new URL('../templates/brain.manifest.json', import.meta.url)));
  assert.deepEqual(template.corpora.dropbox.path_root, { '.tag': 'auto' });
});

test('Dropbox quiet freshness requires a saved terminal provider boundary', () => {
  const run = { status: 'ready', outcome: 'empty', metrics_version: 1, walk_complete: true,
    provider_check_complete: true, files_seen: 0, docs_added: 0, docs_updated: 0,
    docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    started_at: new Date(NOW).toISOString(), finished_at: new Date(NOW + 1000).toISOString() };
  assert.equal(providerNoChangeCheckAt('dropbox', run), run.finished_at);
  assert.equal(providerNoChangeCheckAt('dropbox', { ...run, provider_check_complete: false }), null);
  assert.equal(providerNoChangeCheckAt('dropbox', { ...run, docs_failed: 1 }), null);
  assert.equal(providerNoChangeCheckAt('dropbox', { ...run, docs_refused: 1 }), null);
});

test('durable Dropbox omissions survive a quiet check and an unrelated complete receipt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 5000 });
  const f = await createProductFixture();
  t.after(() => f.close());
  const post = async (route, body) => {
    const response = await f.post(route, body, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const receipt = { source: 'files', kind: 'dropbox', status: 'ready',
    files_seen: 1, docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    walk_complete: true, provider_check_complete: true, complete_sweep: true };
  await post('/api/admin/brain/source-receipt', { ...receipt, run_id: 'old',
    started_at: new Date(NOW - 86_400_000).toISOString(), completed_at: new Date(NOW - 86_400_000).toISOString() });
  const doc = (id, content, metadata = {}, reliable = true) => normalizeProviderResult('files', {
    documents: [providerEnvelope('dropbox', id, { title: 'Synthetic project plan', content,
      metadata, textReliable: reliable, textSource: reliable ? 'native' : 'unknown' })],
    deletions: [], outcome: { kind: 'completed' },
  }).documents[0];
  const batch = await post('/api/admin/brain/ingest/batch', { docs: [
    doc('path:/plan.txt#part1of2', text, { part_of: 'path:/plan.txt', part: 1, part_count: 2 }),
    doc('path:/plan.txt#part2of2', text, { part_of: 'path:/plan.txt', part: 2, part_count: 2 }),
    doc('path:/plan.txt', 'Dropbox file plan.txt was not read. No facts from this revision are available.',
      { dropbox_coverage_gap: 'file_too_large', revision: 'new' }, false),
  ] });
  assert.equal(batch.results.length, 3, 'real old multipart and unreadable revision ingest reached');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM documents').n, 3);
  for (let turn = 0; turn < 3; turn++) {
    await post('/api/admin/brain/source-receipt', { ...receipt, run_id: `check${turn}`,
      started_at: new Date(NOW + turn * 1000).toISOString(), completed_at: new Date(NOW + turn * 1000 + 1).toISOString(),
      docs_added: 0, files_seen: 0, complete_sweep: turn === 2,
      ...(turn === 0 ? { docs_refused: 1, refusal_reason: 'Dropbox files were not read.' } : {}),
    });
    const coverage = await coverageGapReport(f.env, { now: NOW + 5000, allowedSources: ['files'] });
    assert.equal(coverage.unavailable, false);
    assert.ok(coverage.gaps.some(g => g.source === 'files' && g.type === 'history_unproven' && /Dropbox/.test(g.detail)),
      'saved gap remains missing evidence after quiet and newer complete receipts');
    const answer = await post('/api/rag/think', { q: 'When is the scheduled project review?' });
    assert.ok(answer.answer?.trim());
    assert.notEqual(answer.refused, true);
    assert.notEqual(answer.confidence.band, 'High', 'retained old multipart figure cannot score High');
    assert.match(answer.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.match(answer.answer, /Dropbox|not (?:been )?read|unread|omission/i);
    assert.doesNotMatch(answer.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\bconfidence[^\n]*\d+%/i);
    if (turn === 1) {
      const inventory = await sourceInventory(f.env, { now: NOW + 5000 });
      const source = inventory.rows.find(row => row.source_id === 'files');
      assert.equal(source.receipt.last_check_at, new Date(NOW + 1001).toISOString(), 'quiet check is fresh independently of missing contents');
    }
  }
  const settled = f.sqlite.prepare('UPDATE documents SET deleted_at=? WHERE source=? AND source_id=?')
    .run(NOW + 4000, 'files', 'path:/plan.txt');
  assert.equal(Number(settled.changes), 1, 'the exact gap record became non-live in the real store');
  const settledCoverage = await coverageGapReport(f.env, { now: NOW + 5000, allowedSources: ['files'] });
  assert.equal(settledCoverage.unavailable, false);
  assert.ok(!settledCoverage.gaps.some(g => g.reason_code === 'dropbox_unread_files'), 'non-live gap records cannot count as current unread files');
});

test('a quiet Dropbox check cannot erase withheld evidence that has no saved file body', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 5000 });
  const f = await createProductFixture();
  t.after(() => f.close());
  const receipt = { source: 'files', kind: 'dropbox', status: 'ready', files_seen: 0,
    docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    walk_complete: true, provider_check_complete: true, complete_sweep: false };
  let posted = 0;
  for (const [i, overrides] of [
    { complete_sweep: true, files_seen: 1, docs_added: 1 },
    { files_seen: 1, docs_refused: 1, refusal_reason: 'provider_withheld_v1:{"credential_detected":1}' },
    {},
  ].entries()) {
    const response = await f.post('/api/admin/brain/source-receipt', { ...receipt, ...overrides, run_id: `held${i}`,
      started_at: new Date(NOW + i * 1000).toISOString(), completed_at: new Date(NOW + i * 1000 + 1).toISOString(),
    }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200); posted++;
  }
  assert.equal(posted, 3, 'old sweep, omission, and quiet receipt were all committed');
  assert.equal(f.first('SELECT COUNT(*) AS n FROM sync_runs WHERE docs_refused=1').n, 1);
  const coverage = await coverageGapReport(f.env, { now: NOW + 5000, allowedSources: ['files'] });
  assert.equal(coverage.unavailable, false);
  assert.ok(coverage.gaps.some(g => g.source === 'files' && g.type === 'history_unproven' && /Dropbox/.test(g.detail)));
});

test('real quiet Dropbox receipts prove a current folder while named unread revisions stay missing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const f = await createProductFixture();
  t.after(() => f.close());
  const root = mkdtempSync(join(process.env.HOME, 'dropbox-quiet-'));
  let clock = NOW, state = {}, writes = 0, receipts = 0, lists = 0;
  const pages = [
    { cursor: 'first', has_more: false, entries: [
      { '.tag': 'file', path_lower: '/plan.txt', name: 'plan.txt', rev: 'r1', size: text.length },
      { '.tag': 'file', path_lower: '/image.png', name: 'image.png', rev: 'r2', size: 50 },
    ] }, { cursor: 'quiet', has_more: false, entries: [] },
  ];
  const post = async (route, body) => {
    const response = await f.post(route, body, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const run = runId => runProviderConnector({ provider: 'dropbox', source: 'files', runId,
    configurationFingerprint: 'fixture', checkpointPath: join(root,'checkpoint.sqlite'),
    nowMs: () => clock, now: () => new Date(clock), deadlineAt: clock + 60_000,
    resolveAccess: async () => ({ accessToken: 'synthetic' }),
    loadState: () => structuredClone(state), saveState: next => { state = structuredClone(next); },
    sync: args => syncDropbox({ ...args, fetchImpl: async url => {
      if (url.includes('files/list_folder')) { lists++; return new Response(JSON.stringify(pages.shift())); }
      return new Response(text);
    } }),
    postReceipt: async (_b,_k,body) => { receipts++; return post('/api/admin/brain/source-receipt',body); },
    sendBatch: async ({ docs }) => { writes++; return post('/api/admin/brain/ingest/batch',{ docs }); },
    listStoredFamilies: async () => new Set(), removeDocuments: async () => assert.fail('no removals expected'),
  });
  assert.equal((await run('first')).refresh_succeeded, true);
  clock += 86_400_000;
  assert.equal((await run('quiet')).refresh_succeeded, true);
  assert.equal(lists,2); assert.ok(writes > 0 && receipts === 4, 'real read, delivery, and quiet receipt decisions reached');
  const inventory = await sourceInventory(f.env,{ now:clock });
  const source = inventory.rows.find(row => row.source_id === 'files');
  assert.equal(source.receipt.latest_run.docs_refused,1);
  assert.equal(source.receipt.last_check_at,new Date(clock).toISOString(), 'a saved terminal quiet window proves current folder checking');
  assert.ok(source.freshness.coverage.history, 'the real source history assessment is present');
  assert.notEqual(source.freshness.coverage.history.state, 'complete');
  assert.equal(source.receipt.latest_run.docs_withheld,1);
  assert.deepEqual(source.receipt.latest_run.withheld_reasons,{ dropbox_file_unsupported_file_type:1 });
  const reason = f.first('SELECT refusal_reason FROM sync_runs WHERE run_id=?','quiet').refusal_reason;
  assert.ok(parseProviderWithheldReason(reason,'dropbox',1),'the exact Dropbox cause map is valid');
  assert.equal(parseProviderWithheldReason(reason,'slack',1),null,'Dropbox causes grant no other provider freshness');
  assert.equal(parseProviderWithheldReason(reason,'dropbox',2),null,'a mismatched missing-file total grants no freshness');
  const coverage = await coverageGapReport(f.env,{ now:clock,allowedSources:['files'] });
  assert.ok(coverage.gaps.some(g => g.reason_code === 'dropbox_unread_files'));
});

for (const reasons of [{ unknown:1 }, { unsupported_file_type:2 }]) {
  test(`invalid Dropbox missing-file causes stop before cursor custody: ${Object.keys(reasons)[0]}`, async () => {
    let reads=0, saves=0, closed=0, receipts=0;
    let failure;
    try { await runProviderConnector({ provider:'dropbox',source:'files',runId:'invalid_fixture',now:() => new Date(NOW),
      resolveAccess:async () => ({ accessToken:'synthetic' }),
      sync:async () => { reads++; return { ...providerSyncResult({ provider:'dropbox',documents:[],deletions:[],
        proposedCursor:'next' }),dropbox_streamed:true,coverage_gap_count:1,coverage_gap_reasons:reasons,
        close_checkpoint:() => { closed++; } }; },
      saveState:() => { saves++; }, postReceipt:async () => { receipts++; },
      sendBatch:async ({ docs }) => ({ results:docs.map(doc => ({ source_id:doc.source_id,status:'updated' })) }),
    }); } catch (error) { failure=error; }
    assert.equal(reads,1,'the actual provider result decision was reached');
    assert.ok(receipts > 0); assert.equal(closed,1);
    assert.equal(saves,0,'invalid causes cannot advance the cursor');
    assert.equal(failure?.code,'invalid_provider_deferred_coverage');
  });
}

for (const ack of [undefined,{ dropbox_coverage_version:0 },{ dropbox_coverage_version:2 }]) {
  test(`whole Dropbox loading requires the Worker's exact coverage contract: ${ack?.dropbox_coverage_version ?? 'missing'}`, async () => {
    let accesses=0, reads=0, saves=0;
    const statuses=[];
    let failure;
    try { await runProviderConnector({ provider:'dropbox',source:'files',runId:'contract_fixture',
      checkpointPath:'unused.sqlite',now:() => new Date(NOW),
      postReceipt:async (_b,_k,receipt) => { statuses.push(receipt.status); return ack; },
      resolveAccess:async () => { accesses++; return { accessToken:'synthetic' }; },
      sync:async () => { reads++; throw new Error('synthetic provider reached'); },
      saveState:() => { saves++; },
    }); } catch (error) { failure=error; }
    assert.deepEqual(statuses,['indexing','error'],'the real receipt capability decision and failed close were reached');
    assert.equal(accesses,0,'no provider credentials before coverage support is proved');
    assert.equal(reads,0); assert.equal(saves,0);
    assert.equal(failure?.code,'provider_coverage_contract_required');
  });
}
