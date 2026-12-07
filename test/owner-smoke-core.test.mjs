import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runRestartSafeMigrationStatements, splitStatements } from '../brain.mjs';
import { replay, sha } from '../eval/fast-loop/money-replay.mjs';
import { scoreRun, SCORING_IDENTITY } from '../eval/fast-loop/money-score.mjs';
import { BASE_CASES } from './fixtures/fastloop-money/input.mjs';

// Structural field cohorts, without any owner's rows or credentials. This
// proves schema forward compatibility; native installation remains host proof.
for (const shape of [70, 72, 73, 75]) test(`stored documents survive the real migration runner from schema ${shape}`, async () => {
  const dir = new URL('../migrations/d1/', import.meta.url);
  const migrations = readdirSync(dir).filter(name => /^\d+_.*\.sql$/.test(name)).sort()
    .map(name => ({ version: Number(name.split('_')[0]), sql: readFileSync(new URL(name, dir), 'utf8') }));
  const db = new DatabaseSync(':memory:');
  let dispatched = 0;
  const query = sql => {
    dispatched++;
    if (/^PRAGMA table_info/i.test(sql.trim())) return { results: db.prepare(sql).all() };
    db.exec(sql); return { results: [] };
  };
  try {
    for (const migration of migrations.filter(m => m.version <= shape))
      await runRestartSafeMigrationStatements(splitStatements(migration.sql), query);
    db.prepare("INSERT INTO install_state (id,client_slug,product_version,schema_version,gate_version,installed_at,ring) VALUES (1,?,?,?,?,?,?)")
      .run('synthetic', '0.3.0', shape, 0, '2026-12-01T00:00:00Z', 'stable');
    db.prepare("INSERT INTO documents (doc_uid,source,source_id,title,ingested_at,content_hash) VALUES (?,?,?,?,?,?)")
      .run('upload:synthetic', 'upload', 'synthetic', 'Synthetic document', 1_798_905_600_000, 'synthetic-hash');
    const before = dispatched;
    const tail = migrations.filter(m => m.version > shape);
    assert.ok(tail.length > 0, 'this cohort reaches an actual upgrade');
    for (const migration of tail) await runRestartSafeMigrationStatements(splitStatements(migration.sql), query);
    assert.ok(dispatched > before, 'the real statement decision point was reached');
    assert.equal(db.prepare("SELECT count(*) AS n FROM documents WHERE doc_uid='upload:synthetic'").get().n, 1);
    assert.equal(migrations.at(-1).version >= 88, true);
  } finally { db.close(); }
});

test('the owner money witness scores actual balances and spending with independent frozen keys', () => {
  const cases = BASE_CASES.filter(c => ['M01', 'M05'].includes(c.id));
  const run = replay({ cases });
  run.scoring_identity = SCORING_IDENTITY;
  run.observation_digest = sha(run.observations);
  const result = scoreRun(run, cases);
  assert.equal(result.complete, 2);
  assert.equal(result.invalid, 0);
  assert.ok(run.observations.every(o => o.trace.sql.some(row => row.row_count > 0)), 'both real readers reached nonempty evidence');
  assert.deepEqual(result.scores.map(row => row.verdict), ['correct', 'correct']);
});
