import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  recoveryExportTables, RECOVERY_AGGREGATE_SQL, V048_RECOVERY_DURABLE_TABLES,
  recoveryBoundarySeedResetSql, verifyRecoverySqlArtifact,
} from '../operations/cloudflare-recovery-adapter.mjs';

const directory = new URL('../migrations/d1/', import.meta.url);
const filename = '0073_commit_boundary.sql';
const tables = ['write_barrier', 'commit_receipts'];
const migration = () => readFileSync(new URL(filename, directory), 'utf8');

test('recovery keeps the previous schema and frozen campaign unchanged', () => {
  const previous = recoveryExportTables([{ version: 72 }]);
  assert.ok(previous.includes('documents'));
  assert.ok(previous.includes('owner_removals'));
  for (const table of tables) {
    assert.ok(!previous.includes(table));
    assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes(table));
  }
  assert.equal(recoveryBoundarySeedResetSql([{ version: 72 }]), '');
});

test('new schema exports both boundary tables through the actual selector', () => {
  const selected = recoveryExportTables([{ version: 73 }]);
  assert.ok(selected.includes('documents'), 'nonempty export plan reached');
  for (const table of tables) assert.ok(selected.includes(table), table);
});

test('recovery excludes Google cloud consent and refresh leases', () => {
  for (const version of [74, 75]) {
    const selected = recoveryExportTables([{ version }]);
    for (const table of tables) assert.ok(selected.includes(table), table);
    for (const table of ['google_cloud_connections', 'google_cloud_refresh_leases']) {
      assert.ok(!selected.includes(table), `schema ${version} exports ${table}`);
    }
  }
});

test('every SQL boundary resumes without reopening a pause or losing receipts', () => {
  const statements = migration().split(';').map(s => s.trim()).filter(Boolean);
  assert.ok(statements.length >= 4);
  for (let stop = 0; stop <= statements.length; stop++) {
    const db = new DatabaseSync(':memory:');
    try {
      for (const statement of statements.slice(0, stop)) db.exec(statement);
      const gateExists = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='write_barrier'").get().n;
      if (gateExists) db.exec("INSERT OR REPLACE INTO write_barrier VALUES(1,'paused',23,'update','2026-11-27T00:00:00Z')");
      for (const statement of statements) db.exec(statement);
      const gate = db.prepare('SELECT state,epoch FROM write_barrier').get();
      assert.equal(gate.state, gateExists ? 'paused' : 'open');
      assert.equal(gate.epoch, gateExists ? 23 : 1);
      db.exec("INSERT INTO commit_receipts VALUES('opaque-key','opaque-identity',4,'opaque-revision')");
      for (const statement of statements) db.exec(statement);
      assert.equal(db.prepare('SELECT count(*) n FROM commit_receipts').get().n, 1);
      assert.deepEqual(db.prepare('SELECT state,epoch FROM write_barrier').get(), gate);
    } finally { db.close(); }
  }
});

test('schema 72 keeps its original migration followed by exact append-only cloud successors', () => {
  const files = readdirSync(directory).filter(f => /^\d{4}_.+\.sql$/.test(f)).sort();
  assert.deepEqual(files.slice(-4), ['0072_gmail_saved_proof_witness.sql', filename,
    '0074_google_cloud_consent.sql', '0075_google_cloud_refresh.sql']);
  assert.equal(files.length, 75);
});

test('aggregate remains queryable on the older schema without boundary tables', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of readdirSync(directory).filter(f => /^\d{4}_.+\.sql$/.test(f) && f < filename).sort()) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
    const row = db.prepare(RECOVERY_AGGREGATE_SQL).get();
    assert.equal(row.documents, '0', 'actual aggregate query reached');
    for (const table of tables) assert.equal(row[table], '0');
  } finally { db.close(); }
});

test('restored pause, epoch and replay receipts survive source-independent SQL roundtrip', () => {
  const source = new DatabaseSync(':memory:');
  const target = new DatabaseSync(':memory:');
  try {
    source.exec(migration());
    target.exec(migration());
    source.exec("UPDATE write_barrier SET state='paused',epoch=23,reason='update'");
    source.exec("INSERT INTO commit_receipts VALUES('opaque-key','opaque-identity',4,'opaque-revision')");
    target.exec(recoveryBoundarySeedResetSql([{ version: 73 }]));
    const selected = recoveryExportTables([{ version: 73 }]);
    let copied = 0;
    for (const table of tables) {
      assert.ok(selected.includes(table));
      for (const row of source.prepare(`SELECT * FROM ${table}`).all()) {
        const values = Object.values(row);
        target.prepare(`INSERT INTO ${table} VALUES(${values.map(() => '?').join(',')})`).run(...values);
        copied++;
      }
      assert.deepEqual(target.prepare(`SELECT * FROM ${table}`).all(), source.prepare(`SELECT * FROM ${table}`).all());
    }
    assert.equal(copied, 2, 'nonempty selected rows reached both restore decisions');
  } finally { source.close(); target.close(); }
});

test('actual recovery verifier accepts seeded schema plus restored boundary data', async t => {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'boundary-recovery-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const files = readdirSync(directory).filter(f => /^\d{4}_.+\.sql$/.test(f)).sort();
  const migrations = files.map(file => ({ version: Number(file.slice(0, 4)),
    name: file.slice(0, -4), sql: readFileSync(new URL(file, directory), 'utf8') }));
  const receipts = migrations.map(({ version, name, sql }) =>
    `INSERT INTO schema_migrations VALUES(${version},'${name}','2026-11-27T00:00:00Z','${createHash('sha256').update(sql).digest('hex').slice(0,16)}');`).join('\n');
  const restored = "INSERT INTO write_barrier VALUES(1,'paused',23,'update','2026-11-27T00:00:00Z');\n" +
    "INSERT INTO commit_receipts VALUES('opaque-key','opaque-identity',4,'opaque-revision');\n";
  const path = join(scratch, 'artifact.sql');
  writeFileSync(path, migrations.map(m => m.sql).join('\n') + '\n' +
    recoveryBoundarySeedResetSql(migrations) + restored + receipts, { mode: 0o600 });
  const snapshot = await verifyRecoverySqlArtifact(null, { temporaryDirectory: scratch,
    coverageTables: tables, consumeParts: consume => consume(path) });
  assert.deepEqual(snapshot.tables, tables.map(table => ({ table, rows: 1 })),
    'real verifier reached both restored rows and the exact schema inventory');
});
