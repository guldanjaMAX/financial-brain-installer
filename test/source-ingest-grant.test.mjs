import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceIngestGrantFromFlags } from '../operations/source-ingest-grant.mjs';

const flags = { source: 'report_fixture', 'id-prefix': 'company-a/', 'client-label': 'Synthetic Client', entity: 'synthetic-entity' };
test('CLI grant flags build exactly the binding the server enforces, without normalization', () => {
  assert.deepEqual(sourceIngestGrantFromFlags(flags, ['source_ingest'], { expiresAt: 2000, now: 1000 }), {
    source_type: 'report_fixture', source_id_prefix: 'company-a/', client_label: 'Synthetic Client', entity_slug: 'synthetic-entity',
  });
  assert.equal(sourceIngestGrantFromFlags({}, ['file'], { now: 1000 }), null);
  for (const bad of [{ ...flags, source: ' report_fixture' }, { ...flags, 'id-prefix': 'company-a' }, { ...flags, entity: '' }]) {
    assert.throws(() => sourceIngestGrantFromFlags(bad, ['source_ingest'], { expiresAt: 2000, now: 1000 }));
  }
  assert.throws(() => sourceIngestGrantFromFlags(flags, ['source_ingest', 'ask'], { expiresAt: 2000, now: 1000 }));
  assert.throws(() => sourceIngestGrantFromFlags(flags, ['source_ingest'], { expiresAt: null, now: 1000 }));
  assert.throws(() => sourceIngestGrantFromFlags(flags, ['file'], { expiresAt: 2000, now: 1000 }));
});
