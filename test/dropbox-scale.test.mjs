import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { syncDropbox } from '../connectors/dropbox.mjs';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { scanPdf } from './fixtures/scan-pdf.mjs';

const anchor = Date.parse('2026-12-06T12:00:00Z');
const text = 'The project plan records the approved schedule and the next reviewed delivery milestone.';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const file = (i, extra = {}) => ({ '.tag': 'file', path_lower: `/selected/item-${i}.txt`,
  path_display: `/Selected/item-${i}.txt`, name: `item-${i}.txt`, rev: `r${i}`, size: text.length, ...extra });
const page = (entries, cursor, has_more = false) => ({ entries, cursor, has_more });
function harness(t, pages, overrides = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'dropbox-scale-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const h = { state: {}, delivered: [], lists: [], downloads: [], receipts: [], saves: [], now: anchor, removed: 0 };
  h.fetch = async (url, init) => {
    if (url.includes('files/list_folder')) {
      h.lists.push({ body: JSON.parse(init.body), headers: init.headers });
      assert.ok(pages.length, 'unexpected listing');
      return json(pages.shift());
    }
    h.downloads.push(JSON.parse(init.headers['Dropbox-API-Arg']).path);
    return new Response(text);
  };
  h.run = (extra = {}) => runProviderConnector({
    provider: 'dropbox', source: 'files', configurationFingerprint: 'fixture',
    checkpointPath: join(folder, 'checkpoint.sqlite'), deadlineAt: anchor + 60_000,
    deadlineReserveMs: 1_000,
    now: () => new Date(h.now), nowMs: () => h.now,
    runId: 'sync_fixture', resolveAccess: async () => ({ accessToken: 'synthetic' }),
    loadState: () => structuredClone(h.state),
    saveState: state => { h.state = structuredClone(state); h.saves.push(structuredClone(state)); },
    sync: args => syncDropbox({ ...args, rootPath: '/selected', fetchImpl: h.fetch }),
    sendBatch: async ({ docs }) => {
      h.delivered.push(...docs.map(doc => structuredClone(doc)));
      return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'updated' })) };
    },
    postReceipt: async (_b, _k, receipt) => {
      h.receipts.push(receipt);
      return { ...receipt, dropbox_coverage_version: 1 };
    },
    listStoredFamilies: async () => new Set(),
    removeDocuments: async () => { h.removed++; },
    ...overrides, ...extra,
  });
  return h;
}

test('page bodies are delivered and checkpointed before another page is read', async t => {
  const h = harness(t, [page([file(1)], 'p1', true), page([file(2)], 'p2')]);
  const fetchPage = h.fetch;
  h.fetch = async (url, init) => {
    if (url.endsWith('/continue')) {
      assert.equal(h.delivered.length, 1, 'first page was delivered');
      assert.ok(h.saves.some(s => s.dropbox_checkpoint), 'first page has a durable checkpoint');
    }
    return fetchPage(url, init);
  };
  const r = await h.run();
  assert.equal(h.lists.length, 2);
  assert.equal(r.tally.updated, 2);
  assert.equal(h.state.cursor, 'p2');
  assert.equal(r.refresh_succeeded, true);
});

test('an interrupted batch resumes the saved page without rereading delivered files', async t => {
  const h = harness(t, [page(Array.from({ length: 45 }, (_, i) => file(i)), 'p1', true), page([file(45)], 'p2')]);
  let batches = 0;
  await assert.rejects(h.run({ sendBatch: async ({ docs }) => {
    batches++;
    if (batches === 2) throw new Error('injected delivery interruption');
    h.delivered.push(...docs);
    return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'created' })) };
  } }), /injected delivery interruption/);
  assert.equal(batches, 2, 'delivery interruption reached');
  assert.ok(h.state.dropbox_checkpoint, 'accepted first batch checkpoint survived');
  const alreadyRead = new Set(h.delivered.map(doc => doc.metadata.revision));
  h.downloads.length = 0;
  const r = await h.run();
  assert.equal(r.refresh_succeeded, true);
  assert.equal(h.lists.length, 2, 'saved pending page was not fetched again');
  assert.ok(h.downloads.every(rev => !alreadyRead.has(rev.slice(4))));
  assert.equal(new Set(h.delivered.map(doc => doc.source_id)).size, 46);
});

test('daily deadline stops inside a page, reports cumulative first-load progress, then continues', async t => {
  const h = harness(t, [page(Array.from({ length: 10 }, (_, i) => file(i)), 'end')]);
  const fetchFile = h.fetch;
  h.fetch = async (url, init) => {
    const response = await fetchFile(url, init);
    if (url.includes('/download')) h.now += 1_000;
    return response;
  };
  const first = await h.run({ deadlineAt: anchor + 3_500, expectedFiles: 10 });
  assert.ok(h.downloads.length > 0, 'file decision point reached');
  assert.ok(h.downloads.length < 10, 'daily run stopped before exhausting the folder');
  assert.ok(h.now < anchor + 3_500, 'stopped inside the daily budget');
  assert.equal(first.walk_complete, false);
  assert.equal(first.refresh_succeeded, false);
  assert.match(first.outcome.reason, /first load: [1-9] of about 10 files so far/);
  assert.equal(h.state.cursor ?? null, null, 'terminal cursor is not claimed');
  h.now += 86_400_000;
  const second = await h.run({ deadlineAt: h.now + 60_000, expectedFiles: 10 });
  assert.equal(second.refresh_succeeded, true);
  assert.equal(h.lists.length, 1);
  assert.equal(h.downloads.length, 10);
});

test('problem files become named, unreliable coverage records and do not block a current folder', async t => {
  const scanned = scanPdf();
  const h = harness(t, [page([file(1), file('large', { size: 9 * 1024 * 1024 }),
    file('scan', { name: 'scan.pdf', size: scanned.length }), file('image', { name: 'image.png' }), file('cad', { name: 'drawing.dwg' })], 'end')]);
  const fetchFile = h.fetch;
  h.fetch = (url, init) => url.includes('/download') && JSON.parse(init.headers['Dropbox-API-Arg']).path === 'rev:rscan'
    ? (h.downloads.push('rev:rscan'), Promise.resolve(new Response(scanned))) : fetchFile(url, init);
  const r = await h.run({ deadlineAt: anchor + 180_000 });
  assert.equal(h.lists.length, 1);
  assert.equal(r.refresh_succeeded, true);
  assert.equal(r.outcome.kind, 'partial');
  assert.equal(h.state.cursor, 'end');
  const gaps = h.delivered.filter(doc => doc.metadata.dropbox_coverage_gap);
  assert.equal(gaps.length, 4);
  assert.equal(new Set(gaps.map(doc => doc.metadata.path)).size, 4);
  assert.ok(gaps.every(doc => doc.text_reliable === false && doc.text_source === 'unknown' && /was not read/.test(doc.content)));
  assert.equal(h.receipts.at(-1).status, 'ready');
  assert.equal(h.receipts.at(-1).complete_sweep, false, 'current never claims full document coverage');
});

test('an unreadable new revision replaces stale text under the same file identity', async t => {
  const h = harness(t, [page([file(1)], 'first'), page([file(1, { rev: 'new', size: 9 * 1024 * 1024 })], 'second')]);
  await h.run();
  const r = await h.run();
  assert.equal(h.delivered.length, 2);
  assert.equal(h.delivered[1].source_id, h.delivered[0].source_id);
  assert.equal(h.delivered[1].metadata.revision, 'new');
  assert.equal(h.delivered[1].text_reliable, false);
  assert.equal(r.coverage_gap_count, 1);
  assert.equal(r.refresh_succeeded, true);
});

test('selected team namespace roots listing, continuation, and revision downloads', async t => {
  const h = harness(t, [page([file(1)], 'p1', true), page([file(2)], 'end')]);
  const headers = [];
  const fetchPage = h.fetch;
  h.fetch = (url, init) => { headers.push(init.headers); return fetchPage(url, init); };
  const r = await h.run({ sync: args => syncDropbox({ ...args, rootPath: '/selected',
    pathRoot: { '.tag': 'namespace_id', namespace_id: '123456' }, fetchImpl: h.fetch }) });
  assert.equal(r.refresh_succeeded, true);
  assert.equal(headers.length, 4);
  for (const header of headers) assert.deepEqual(JSON.parse(header['Dropbox-API-Path-Root']), { '.tag': 'namespace_id', namespace_id: '123456' });
  assert.equal(h.lists[0].body.path, '/selected');
});

test('an unacknowledged file keeps its batch pending and is retried', async t => {
  const h = harness(t, [page([file(1)], 'end')]);
  let sends = 0;
  await assert.rejects(h.run({ sendBatch: async () => { sends++; return { results: [] }; } }), error => error.code === 'invalid_ingest_receipt');
  assert.equal(sends, 1);
  assert.equal(h.state.cursor ?? null, null);
  const r = await h.run();
  assert.equal(h.downloads.length, 2);
  assert.equal(h.lists.length, 1);
  assert.equal(r.refresh_succeeded, true);
});

test('a final removal review remains exact and keeps the terminal cursor withheld', async t => {
  const h = harness(t, [page([file(1)], 'end')], { listStoredFamilies: async () => new Set(['files:path:/selected/old.txt']) });
  let plan;
  await assert.rejects(h.run({ reviewRemovals: async value => { plan = value;
    throw Object.assign(new Error('review required'), { code: 'provider_removal_review_required' }); } }), error => error.code === 'provider_removal_review_required');
  assert.deepEqual(plan.uids, ['files:path:/selected/old.txt']);
  assert.equal(h.removed, 0);
  assert.equal(h.state.cursor ?? null, null);
  assert.equal(h.delivered.length, 1);
});

test('snapshot deduplication preserves explicit removal evidence before inferred absence', async t => {
  const h = harness(t, []);
  let plan;
  await assert.rejects(h.run({ provider: 'microsoft',
    listStoredFamilies: async () => new Set(['files:outlook:message:old']),
    sync: async () => ({ provider: 'microsoft', documents: [], warnings: [],
      deletions: [{ source_id: 'outlook:message:old', removal_cause: 'explicit_deletion' }],
      outcome: { kind: 'completed' }, proposed_cursor: 'end', cursor_can_advance: true,
      deletion_authority: 'authoritative', authoritative_snapshot: true, snapshot_source_ids: [],
    }),
    reviewRemovals: async value => { plan = value;
      throw Object.assign(new Error('review required'), { code: 'provider_removal_review_required' }); },
  }), e => e.code === 'provider_removal_review_required');
  assert.deepEqual(plan.uids, ['files:outlook:message:old'], 'nonempty exact review decision reached');
  assert.equal(plan.targetCauses['files:outlook:message:old'], 'explicit_deletion');
  assert.equal(h.removed, 0);
  assert.equal(h.state.cursor ?? null, null);
});

test('a failed checkpoint save prevents the next provider page from being read', async t => {
  const h = harness(t, [page([file(1)], 'p1', true), page([file(2)], 'end')]);
  let saves = 0;
  await assert.rejects(h.run({ saveState: state => {
    saves++;
    if (saves === 3) throw new Error('injected checkpoint failure');
    h.state = structuredClone(state);
  } }), /injected checkpoint failure/);
  assert.equal(saves, 3, 'accepted-batch checkpoint saver reached');
  assert.equal(h.lists.length, 1);
  assert.equal(h.delivered.length, 1);
  const r = await h.run();
  assert.equal(r.refresh_succeeded, true);
  assert.equal(h.downloads.length, 2, 'durably accepted file need not be read again');
});

test('a lease lost during delivery never acknowledges that batch in the journal', async t => {
  const h = harness(t, [page([file(1)], 'end')]);
  let owned = true, sends = 0;
  await assert.rejects(h.run({ assertOwned: () => { if (!owned) throw Object.assign(new Error('lease lost'), { code: 'source_ingest_lock_lost' }); },
    sendBatch: async ({ docs }) => { sends++; owned = false;
      return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'created' })) }; } }), e => e.code === 'source_ingest_lock_lost');
  assert.equal(sends, 1);
  assert.equal(h.state.cursor ?? null, null);
  const r = await h.run();
  assert.equal(h.downloads.length, 2, 'unacknowledged revision is replayed');
  assert.equal(h.lists.length, 1);
  assert.equal(r.refresh_succeeded, true);
});

test('provider rate failures are retried from the saved batch, never recorded as problem files', async t => {
  const h = harness(t, [page(Array.from({ length: 21 }, (_, i) => file(i)), 'end')]);
  const fetchFile = h.fetch;
  let failed = false;
  h.fetch = async (url, init) => {
    if (url.includes('/download') && JSON.parse(init.headers['Dropbox-API-Arg']).path === 'rev:r20' && !failed) {
      failed = true;
      return new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
    }
    return fetchFile(url, init);
  };
  await assert.rejects(h.run(), e => e.code === 'deadline_exceeded' && e.cause?.status === 429 && e.outcome.retryable === true);
  assert.equal(failed, true);
  assert.equal(h.delivered.length, 20);
  assert.equal(h.state.cursor ?? null, null);
  const r = await h.run();
  assert.equal(r.refresh_succeeded, true);
  assert.equal(h.lists.length, 1);
  assert.equal(h.downloads.length, 21);
  assert.equal(r.coverage_gap_count, 0);
});

test('a slow PDF download cannot start a parser that no longer fits the daily budget', async t => {
  const scanned = scanPdf();
  const h = harness(t, [page([file('scan', { name: 'scan.pdf', size: scanned.length })], 'end')]);
  const fetchFile = h.fetch;
  h.fetch = async (url, init) => {
    if (url.includes('/download')) {
      h.downloads.push('rev:rscan');
      h.now += 20_000;
      return new Response(scanned);
    }
    return fetchFile(url, init);
  };
  const original = childProcess.spawn;
  let parses = 0, result;
  childProcess.spawn = () => { parses++; throw new Error('unexpected PDF parser launch'); };
  syncBuiltinESMExports();
  try { result = await h.run({ deadlineAt: anchor + 130_000 }); }
  finally { childProcess.spawn = original; syncBuiltinESMExports(); }
  assert.equal(h.downloads.length, 1, 'download admission was reached');
  assert.equal(parses, 0, 'parser remains pending for a day with enough budget');
  assert.equal(result.walk_complete, false);
  assert.equal(h.state.cursor ?? null, null);
  const next = await h.run({ deadlineAt: h.now + 180_000 });
  assert.equal(next.refresh_succeeded, true);
  assert.equal(h.lists.length, 1);
});

test('a known oversized PDF needs no parser allowance to record its named gap', async t => {
  const h = harness(t, [page([file('oversize', { name: 'oversize.pdf', size: 9 * 1024 * 1024 })], 'end')]);
  const r = await h.run({ deadlineAt: anchor + 5_000 });
  assert.equal(h.lists.length, 1, 'metadata size decision reached');
  assert.equal(r.refresh_succeeded, true);
  assert.equal(h.downloads.length, 0);
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].metadata.dropbox_coverage_gap, 'file_too_large');
});

test('the real receipt and owner-answer paths keep mixed-folder coverage incomplete without refusing', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: anchor });
  const { createProductFixture } = await import('../worker/test/product-contract-fixture.mjs');
  const { coverageGapReport } = await import('../worker/src/lib/store-d1.js');
  const f = await createProductFixture();
  t.after(() => f.close());
  let receipts = 0, writes = 0;
  const postReceipt = async (_b, _k, receipt) => {
    receipts++;
    const response = await f.post('/api/admin/brain/source-receipt', receipt, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.dropbox_coverage_version, 1, 'the real Worker proves Dropbox omission coverage');
    return body;
  };
  await postReceipt(null, null, { source: 'files', kind: 'dropbox', status: 'ready', run_id: 'prior_sweep',
    started_at: new Date(anchor - 86_400_000).toISOString(), completed_at: new Date(anchor - 86_400_000).toISOString(),
    files_seen: 1, docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    walk_complete: true, complete_sweep: true });
  const h = harness(t, [page([file(1), file('image', { name: 'image.png' })], 'end'), page([], 'quiet')], {
    postReceipt, sendBatch: async ({ docs }) => {
      writes++;
      const response = await f.post('/api/admin/brain/ingest/batch', { docs }, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(response.status, 200, await response.clone().text());
      return { results: (await response.json()).results };
    },
  });
  const r = await h.run();
  assert.equal(r.refresh_succeeded, true);
  assert.ok(writes > 0 && receipts >= 3, 'real delivery and receipt decisions reached');
  const run = f.first('SELECT docs_added,docs_refused,walk_complete FROM sync_runs WHERE run_id=?', 'sync_fixture');
  assert.equal(run.docs_added, 1, 'a gap record is not counted as read source text');
  assert.equal(run.docs_refused, 1, 'known missing source text survives into durable coverage');
  assert.equal(run.walk_complete, 1);
  const gap = f.first('SELECT meta FROM documents WHERE source_id=?', 'path:/selected/item-image.txt');
  assert.equal(JSON.parse(gap.meta).dropbox_coverage_gap, 'unsupported_file_type');
  for (let turn = 0; turn < 2; turn++) {
    const report = await coverageGapReport(f.env, { now: anchor + 1_000, allowedSources: ['files'] });
    assert.ok(report.gaps.some(g => g.source === 'files' && g.type === 'history_unproven'));
    const response = await f.post('/api/rag/think', { q: 'When is the scheduled project review?' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.ok(answer.answer?.trim());
    assert.notEqual(answer.refused, true);
    assert.notEqual(answer.confidence.band, 'High');
    assert.match(answer.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.doesNotMatch(answer.answer, /Confidence:|\b(?:High|Medium|Low) confidence\b|\bconfidence[^\n]*\d+%/i);
    if (!turn) await h.run({ runId: 'sync_quiet' });
  }
});

// The full fixture can exceed ten minutes on Windows even with WAL.
// Leave room for the full fixture while keeping its memory checks identical.
const memoryProbeTimeout = process.platform === 'win32' ? 1_200_000 : 590_000;
test('92,900 readable files deliver with a fixed text-memory ceiling', { timeout: memoryProbeTimeout + 10_000 }, async t => {
  if (process.env.BRAIN_DROPBOX_MEMORY_PROBE !== '1') {
    const env = { ...process.env, BRAIN_DROPBOX_MEMORY_PROBE: '1' };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--max-old-space-size=128', '--test',
      '--test-name-pattern=92,900 readable files', 'test/dropbox-scale.test.mjs'], {
      env, encoding: 'utf8', timeout: memoryProbeTimeout,
    });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /"files":92900/, 'complete account reached the memory probe');
    t.diagnostic(child.stdout.trim());
    return;
  }
  const h = harness(t, []);
  const total = 92_900;
  const content = Array.from({ length: 1100 }, (_, i) => `Reviewed milestone ${i}: materials, schedule, delivery and obligations have recorded source evidence.`).join('\n');
  let listed = 0, delivered = 0, peak = 0, maxBatch = 0;
  h.fetch = async (url, init) => {
    if (url.includes('files/list_folder')) {
      if (listed) assert.ok(delivered > 0, 'delivery began before account enumeration finished');
      const start = listed, end = Math.min(total, start + 2000); listed = end;
      return json(page(Array.from({ length: end - start }, (_, i) => file(start + i, { size: content.length })), `p${end}`, end < total));
    }
    return new Response(content);
  };
  const r = await h.run({ deadlineAt: Infinity, expectedFiles: total,
    listStoredFamilies: async () => {
      const families = new Set();
      for (let i = 0; i < total; i++) families.add(`files:path:/selected/item-${i}.txt`);
      return families;
    },
    sendBatch: async ({ docs }) => {
    delivered += docs.length;
    maxBatch = Math.max(maxBatch, docs.reduce((sum, doc) => sum + Buffer.byteLength(doc.content), 0));
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    assert.ok(peak < 192 * 1024 * 1024, 'live heap remains below 192 MiB');
    return { results: docs.map(doc => ({ source_id: doc.source_id, status: 'created' })) };
  } });
  assert.equal(listed, total);
  assert.equal(delivered, total);
  assert.equal(r.refresh_succeeded, true);
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  assert.ok(peak < 192 * 1024 * 1024, 'final stored-family reconciliation stays below the same memory ceiling');
  assert.ok(maxBatch <= 900_000);
  t.diagnostic(JSON.stringify({ files: total, sourceTextBytes: content.length * total, peakHeapBytes: peak, largestDeliveryTextBytes: maxBatch }));
});
