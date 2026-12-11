import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { cmdIngestLocal, cmdLoad } from '../brain.mjs';
import * as ingest from '../ingest/run.mjs';

for (const resident of [0, 1]) test(`upload preview shows a measured cloud wait beside ${resident} resident original(s)`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T12:00:00Z') });
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'load-cloud-copy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'OneDrive-synthetic'); fs.mkdirSync(folder);
  fs.writeFileSync(join(folder, 'waiting.txt'), 'Synthetic cloud placeholder bytes must not be read.');
  if (resident) fs.writeFileSync(join(folder, 'resident.txt'), 'The synthetic project has a documented schedule, a reviewed budget, and a recorded delivery date.');
  const manifestPath = join(root, 'manifest.json');
  const manifest = { client: { slug: 'fixture' }, brain: { domain: 'brain.example.invalid' },
    corpora: { upload: { enabled: true, folders: [{ path: folder, source: 'synthetic-upload', feed: true }] } },
    safety: { credential_scanner: { enabled: true } } };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  const decisions = [], preparations = [], lines = []; let local;
  t.mock.method(console, 'log', () => {});
  const result = await cmdLoad(manifestPath, { lifecycleLockHeld: true, flags: { only: 'upload', 'dry-run': true },
    log: line => lines.push(line), commands: { ingestLocal: async (m, path, flags) => {
      local = await cmdIngestLocal(m, path, flags, { sourceIngestLockOptions: { home: root },
        ingestLib: async () => ({ ...ingest,
          walk: (path, options) => ingest.walk(path, { ...options, cloudMetadata: { platform: 'darwin',
            readMetadata(path) { decisions.push(basename(path)); return { flags: basename(path) === 'waiting.txt' ? 0x40000000 : 0 }; } } }),
          prepare: async (file, options) => { preparations.push(file.rel); return ingest.prepare(file, options); },
        }),
      }); return local;
    } },
  });
  assert.ok(decisions.includes('waiting.txt'), 'the real walker inspected the cloud placeholder');
  assert.equal(local.waiting_for_cloud, 1); assert.equal(local.would_send, resident);
  assert.equal(preparations.some(path => path.includes('waiting')), false, 'placeholder bytes never entered extraction');
  assert.equal(result.dryRun, true); assert.equal(result.loaded, 1, 'the actual load report rendered this selected source');
  assert.match(lines.join('\n'), /1 file\(s\).*waiting for cloud download/i);
  assert.match(lines.join('\n'), /Make them available offline/i);
});

test('a completed local read reports measured waiting files in its actual load report', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'load-cloud-completed-copy-')));
  try {
    const manifestPath = join(root, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ client: { slug: 'fixture' },
      corpora: { upload: { enabled: true, folders: [{ path: root, source: 'synthetic-upload' }] } } }));
    const lines = []; let reads = 0, error;
    try { await cmdLoad(manifestPath, { lifecycleLockHeld: true, flags: { only: 'upload' }, log: line => lines.push(line),
      commands: { ingestLocal: () => { reads++; return { created: 0, updated: 0, unchanged: 0, complete: false,
        waiting_for_cloud: 2, cloud_waiting: { files: 2, folders: 1, metadata_unavailable: false, bounded: false } }; } },
    }); } catch (caught) { error = caught; }
    assert.equal(reads, 1, 'the selected load producer and completion decision were reached');
    assert.ok(error, 'waiting originals cannot become a complete refresh');
    assert.match(lines.join('\n'), /2 file\(s\).*1 folder\(s\).*waiting for cloud download/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
