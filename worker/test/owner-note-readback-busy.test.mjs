import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { validateLesson, renderLesson } from '../src/lib/remember-contract.js';
import { withFirstPartySourceProvenance } from '../src/lib/provenance-receipt.js';
import { OWNER_NOTES_ROUTE, OWNER_NOTES_SOURCE } from '../src/lib/owner-note-contract.js';

async function note() {
  const checked = await validateLesson({ title: 'Synthetic long owner preference',
    body: 'The owner directly requests a concise written recap. '.repeat(400).slice(0, 20_000),
    confidence: 'verified', verification: 'Direct synthetic owner request.' }, {
    source_type: OWNER_NOTES_SOURCE, written_by: 'owner_assistant',
    agent_profile: 'owner-assistant', recorded_via: 'local_mcp' });
  assert.equal(checked.ok, true);
  const value = checked.value;
  return withFirstPartySourceProvenance({ source_type: OWNER_NOTES_SOURCE,
    source_id: value.source_id, title: value.title, content: renderLesson(value),
    metadata: { category: 'lesson', written_by: 'owner_assistant',
      agent_profile: 'owner-assistant', recorded_via: 'local_mcp',
      confidence: value.confidence, verification: value.verification,
      evidence_lineage: { version: 1, kind: 'agent_derived', root_ids: [] } } },
    { textSource: 'native', textReliable: true });
}

for (const stage of ['document', 'source']) {
  for (const failure of ['once', 'persistent', 'unclassified', 'mismatch', 'busy-then-mismatch', 'none']) {
    test(`owner note ${stage} readback: ${failure}`, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T12:00:00Z') });
      const f = await createProductFixture(); t.after(() => f.close());
      const originalPrepare = f.env.DB.prepare;
      let reached = 0;
      const target = stage === 'document'
        ? /SELECT doc_uid, source, source_id, title, content_hash, text_source, text_reliable, meta/
        : /SELECT name,kind,status,last_ingest_at,last_complete_sweep_at,document_count,zone/;
      f.env.DB.prepare = sql => {
        function wrap(statement) {
          return { ...statement, bind: (...args) => wrap(statement.bind(...args)), first: async () => {
            if (!target.test(sql)) return statement.first();
            reached++;
            // Assert durable storage before faulting, so a non-write cannot pass.
            const saved = f.first('SELECT content_hash FROM documents WHERE source=?', OWNER_NOTES_SOURCE);
            assert.match(saved?.content_hash || '', /^[a-f0-9]{64}$/);
            assert.ok(f.first('SELECT COUNT(*) AS n FROM chunks WHERE doc_uid LIKE ?', OWNER_NOTES_SOURCE + ':%').n > 1);
            if (failure === 'persistent' || ['once', 'busy-then-mismatch'].includes(failure) && reached === 1) {
              throw Object.assign(new Error('D1_ERROR: database is locked'), { code: 'SQLITE_BUSY' });
            }
            if (failure === 'unclassified') throw new Error('Synthetic unrelated database failure');
            const row = await statement.first();
            if (['mismatch', 'busy-then-mismatch'].includes(failure)) return stage === 'document'
              ? { ...row, content_hash: '0'.repeat(64) } : { ...row, document_count: 999 };
            return row;
          } };
        }
        return wrap(originalPrepare(sql));
      };
      const response = await f.post(OWNER_NOTES_ROUTE, await note(), { 'X-Admin-Key': f.env.ADMIN_KEY });
      const result = await response.json();
      assert.ok(reached > 0, 'the exact post-write readback decision was reached');
      assert.equal(f.first('SELECT COUNT(*) AS n FROM documents WHERE source=?', OWNER_NOTES_SOURCE).n, 1);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store, max-age=0');
      if (failure === 'once' || failure === 'none') {
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.equal(result.confirmed, true);
        assert.equal(reached, failure === 'once' ? 2 : 1);
        assert.equal(f.first("SELECT COUNT(*) AS n FROM source_events WHERE source_name=? AND event='ingest'", OWNER_NOTES_SOURCE).n, 1,
          'read retry never repeats receipt or document writes');
      } else {
        assert.equal(response.status, 500);
        assert.equal(result.confirmed, false);
        assert.equal(reached, ['persistent', 'busy-then-mismatch'].includes(failure) ? 2 : 1);
      }
      assert.doesNotMatch(JSON.stringify(result), /SQLITE_BUSY|Synthetic unrelated|database is locked/);
    });
  }
}
