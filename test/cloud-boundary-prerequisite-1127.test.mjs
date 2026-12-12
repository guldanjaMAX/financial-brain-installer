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
const auditTables = ['security_audit_head', 'security_audit_events', 'security_audit_checkpoints', 'security_audit_spool_deliveries'];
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

test('audit history starts at schema 81 and its append claim never enters recovery', () => {
  const current = recoveryExportTables([{ version: 81 }]);
  assert.ok(current.includes('documents'), 'nonempty actual export plan reached');
  for (const table of auditTables) {
    assert.ok(current.includes(table), table);
    for (const version of [75, 76, 77, 78, 79, 80]) {
      assert.ok(!recoveryExportTables([{ version }]).includes(table), `schema ${version}: ${table}`);
    }
    assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes(table));
  }
  assert.ok(!current.includes('security_audit_append_guard'));
  assert.doesNotMatch(recoveryBoundarySeedResetSql([{ version: 80 }]), /security_audit/);
  assert.match(recoveryBoundarySeedResetSql([{ version: 81 }]), /DELETE FROM "security_audit_head"/);
});

test('recovery excludes live cloud consent, grants and refresh leases', () => {
  for (const version of [74, 75, 76, 77, 78, 79, 80, 81, 82, 83]) {
    const selected = recoveryExportTables([{ version }]);
    for (const table of tables) assert.ok(selected.includes(table), table);
    for (const table of ['google_cloud_connections', 'google_cloud_refresh_leases',
      'connector_consent_intents', 'connector_grants', 'connector_code_grants', 'connector_token_grants', 'oauth_consents', 'oauth_refresh_families', 'oauth_refresh_tokens']) {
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
  assert.deepEqual(files.slice(71), ['0072_gmail_saved_proof_witness.sql', filename,
    '0074_google_cloud_consent.sql', '0075_google_cloud_refresh.sql', '0076_connector_consent.sql', '0077_connector_renewal.sql', '0078_connector_client_identity.sql', '0079_mcp_call_receipts.sql', '0080_connector_disclosure.sql', '0081_security_audit.sql', '0082_owner_mail_outbox.sql', '0083_connector_limits.sql', '0084_passkey_recovery.sql', '0085_refresh_runner.sql', '0086_source_ingest.sql', '0087_fin_transactions_posted_on_index.sql', '0088_owner_reports.sql', '0089_plaid_transfer_evidence.sql', '0090_monthly_report_packs.sql', '0091_source_progress.sql', '0092_provider_signin.sql', '0093_bank_balance_checks.sql', '0094_drive_account_identity.sql', '0095_answer_selfcheck_newest.sql', '0096_connector_save_consent.sql', '0097_answer_selfcheck_citation_index.sql', '0098_plaid_refresh_owner.sql', '0099_microsoft_cloud.sql', '0100_cloud_sync_status.sql', '0101_history_load.sql', '0102_conversation_summaries.sql', '0103_conversation_summaries_on_request.sql', '0104_owner_saved_images.sql', '0105_feed_replaces_import.sql', '0106_folder_photo_originals.sql']);
  assert.equal(files.length, 106);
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
  const evidenceTable = 'fin_plaid_transaction_evidence';
  const reportsTable = 'owner_report_versions';
  const desktopTable = 'qbd_monthly_report_revisions';
  const exportTables = recoveryExportTables(migrations);
  assert.ok(!exportTables.includes('drive_folder_work'), 'grant-bound folder work is recreated empty');
  assert.ok(exportTables.indexOf('fin_transactions') < exportTables.indexOf(evidenceTable));
  assert.ok(exportTables.indexOf('sources') < exportTables.indexOf(desktopTable));
  const through = version => recoveryExportTables(migrations.filter(migration => migration.version <= version));
  assert.ok(!through(87).includes(reportsTable));
  assert.ok(through(88).includes(reportsTable));
  assert.ok(!through(88).includes(evidenceTable));
  assert.ok(through(89).includes(evidenceTable));
  assert.ok(!through(89).includes(desktopTable));
  assert.ok(through(90).includes(desktopTable));
  assert.ok(!through(101).includes('conversation_summaries'));
  assert.deepEqual(exportTables.slice(-4), ['conversation_summary_policy', 'conversation_summaries', 'owner_saved_images','folder_photo_originals']);
  assert.ok(!through(103).includes('owner_saved_images'), 'schema-103 export decision reached');
  assert.ok(through(104).includes('owner_saved_images'));
  assert.ok(!through(104).includes('folder_photo_originals'));
  assert.ok(!through(105).includes('folder_photo_originals'));
  assert.ok(through(106).includes('folder_photo_originals'));
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const digest=createHash('sha256').update(Buffer.from(png,'base64')).digest('hex');
  const receipts = migrations.map(({ version, name, sql }) =>
    `INSERT INTO schema_migrations VALUES(${version},'${name}','2026-11-27T00:00:00Z','${createHash('sha256').update(sql).digest('hex').slice(0,16)}');`).join('\n');
  const restored = "INSERT INTO folder_photo_originals VALUES ('drive:fixture','" + digest + "','image/png',0,'" + png + "');\n" +
    "INSERT INTO write_barrier VALUES(1,'paused',23,'update','2026-11-27T00:00:00Z');\n" +
    "INSERT INTO commit_receipts VALUES('opaque-key','opaque-identity',4,'opaque-revision');\n" +
    "INSERT INTO fin_transactions (id,txn_uid,account_slug,posted_on,amount_minor,direction,provenance,source_feed,source_provider,basis_state,recorded_at) " +
    "VALUES (1,'fixture-transfer','fixture-account','2026-11-27',2500,'inflow','feed','bank-feed:fixture','plaid','confirmed','2026-11-27');\n" +
    "INSERT INTO fin_plaid_transaction_evidence VALUES (1,'{\"payment_channel\":\"online\"}');\n" +
    "INSERT INTO conversation_summary_policy VALUES ('primary',0,2,'2026-11-27T00:00:00Z');\n" +
    "INSERT INTO conversation_summaries VALUES ('primary','fixture-chat','2026-11-27T00:00:00Z',0," +
    "'local_mcp','Fixture chat','2026-11-27','{\"title\":\"Fixture chat\"}','unverified');\n";
  const path = join(scratch, 'artifact.sql');
  writeFileSync(path, migrations.map(m => m.sql).join('\n') + '\n' +
    recoveryBoundarySeedResetSql(migrations) + restored + receipts, { mode: 0o600 });
  const coverageTables = [...tables, evidenceTable, 'conversation_summary_policy', 'conversation_summaries','folder_photo_originals'];
  const snapshot = await verifyRecoverySqlArtifact(null, { temporaryDirectory: scratch,
    coverageTables, consumeParts: consume => consume(path) });
  assert.deepEqual(snapshot.tables, coverageTables.map(table => ({ table, rows: 1 })),
    'real verifier reached restored rows and the exact schema inventory');
});
