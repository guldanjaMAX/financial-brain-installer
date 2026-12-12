/**
 * Restart and append-only acceptance for the product-gap migrations.
 *
 * This is intentionally real SQLite. A mocked D1 object cannot prove that a
 * half-applied migration resumes, that triggers exist, or that evidence rows
 * physically refuse mutation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { loadProduct } from "./product-contract-fixture.mjs";

const ROOT = process.env.PRODUCT_CONTRACT_ROOT;

function schemaSignature(db) {
  return db.prepare(
    `SELECT type, name, tbl_name, sql
       FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%'
      ORDER BY type, name`,
  ).all();
}

async function migrationContext() {
  const product = await loadProduct(ROOT);
  const dir = join(product.productRoot, "migrations", "d1");
  const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  const statements = new Map(files.map((name) => [
    name,
    product.splitStatements(readFileSync(join(dir, name), "utf8")),
  ]));
  return { ...product, files, statements };
}

function freshBefore(context, target) {
  const db = new DatabaseSync(":memory:");
  for (const name of context.files) {
    if (name === target) break;
    for (const sql of context.statements.get(name)) db.exec(sql);
  }
  return db;
}

function apply(db, statements) {
  for (const sql of statements) db.exec(sql);
}

function queryFor(db) {
  return async (sql) => {
    if (/^\s*(?:PRAGMA\s+table_info|SELECT)\b/i.test(sql)) {
      return { results: db.prepare(sql).all() };
    }
    db.exec(sql);
    return { results: [] };
  };
}

function addedColumn(statement) {
  const match = String(statement).match(
    /^\s*ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)/i,
  );
  return match ? { table: match[1], column: match[2], type: match[3].toUpperCase() } : null;
}

test("owner and security migrations resume after every statement boundary", async () => {
  const context = await migrationContext();
  const targets = (process.env.PRODUCT_CONTRACT_MIGRATIONS || [
    "0021_owner_workspace.sql",
    "0022_document_access_passkey_observability.sql",
    "0094_drive_account_identity.sql",
    "0095_answer_selfcheck_newest.sql",
    "0096_connector_save_consent.sql",
    "0097_answer_selfcheck_citation_index.sql",
    "0098_plaid_refresh_owner.sql",
    "0099_microsoft_cloud.sql",
    "0100_cloud_sync_status.sql",
    "0101_history_load.sql",
    "0104_owner_saved_images.sql",
    "0106_folder_photo_originals.sql",
  ].join(",")).split(",").map((name) => name.trim()).filter(Boolean);

  for (const target of targets) {
    assert.ok(context.statements.has(target), `${target} must be present in the integrated candidate`);
    const statements = context.statements.get(target);
    assert.ok(statements.length > 0, `${target} must not be empty`);
    const run = (db, options) => context.runRestartSafeMigrationStatements(statements, queryFor(db), {
      migrationName: target.slice(0, -4), ...options,
    });

    const clean = freshBefore(context, target);
    await run(clean);
    const expected = schemaSignature(clean);

    for (let boundary = 0; boundary < statements.length; boundary++) {
      const interrupted = freshBefore(context, target);
      await assert.rejects(
        run(interrupted, {
          afterStatement: ({ index }) => {
            if (index === boundary) throw new Error(`synthetic crash after ${index}`);
          },
        }),
        /synthetic crash/,
      );
      await assert.doesNotReject(
        run(interrupted),
        `${target} must restart after committed statement ${boundary + 1}/${statements.length}`,
      );
      assert.deepEqual(
        schemaSignature(interrupted),
        expected,
        `${target} restart at statement ${boundary + 1} must converge to the clean schema`,
      );
      interrupted.close();
    }

    // The runner inspects column additions and the 0096 scope replacements.
    // Other statements still have to be intrinsically idempotent.
    for (const statement of statements.filter((sql) => !addedColumn(sql) &&
      !/^ALTER TABLE (connector_consent_intents|connector_grants) DROP COLUMN scope$/.test(sql))) {
      assert.doesNotThrow(() => clean.exec(statement), `${target} unguarded statement must replay safely`);
    }
    assert.deepEqual(schemaSignature(clean), expected);
    clean.close();

    for (const descriptor of statements.map(addedColumn).filter(Boolean)) {
      const incompatible = freshBefore(context, target);
      const replacement = statements.indexOf(`ALTER TABLE ${descriptor.table} DROP COLUMN ${descriptor.column}`);
      // For a replacement, inject an incompatible column after the old scope
      // and its trigger have been removed, as in a partially applied migration.
      if (replacement > 0) apply(incompatible, statements.slice(replacement - 1, replacement + 1));
      incompatible.exec(
        `ALTER TABLE ${descriptor.table} ADD COLUMN ${descriptor.column} ${descriptor.type === "INTEGER" ? "TEXT" : "INTEGER"}`,
      );
      await assert.rejects(
        run(incompatible),
        /incompatible schema/,
        `${target} must hard-stop when ${descriptor.table}.${descriptor.column} already has the wrong contract`,
      );
      incompatible.close();
    }
  }
});

test("owner activity and approvals are physically append-only", async (t) => {
  const context = await migrationContext();
  if (!context.statements.has("0021_owner_workspace.sql")) {
    t.skip("focused security-migration run does not contain backend migration 0021");
    return;
  }
  const db = freshBefore(context, "0021_owner_workspace.sql");
  apply(db, context.statements.get("0021_owner_workspace.sql"));

  db.prepare(
    `INSERT INTO owner_activity_events
       (event_id, tenant_id, request_id, event_type, entity_slug, subject_kind,
        subject_id, display_label, occurred_at)
     VALUES (?, 'primary', ?, 'upload_completed', 'mesa-coffee', 'document', ?, ?, ?)`,
  ).run("evt-fixture", "req-fixture", "upload:fixture", "Fixture upload", "2026-08-29T00:00:00Z");
  db.prepare(
    `INSERT INTO owner_approvals
       (approval_id, tenant_id, request_id, approval_type, entity_slug,
        subject_uid, selected_claim_uid, resolution, note, recorded_at)
     VALUES (?, 'primary', ?, 'exception_resolution', 'mesa-coffee', ?, NULL, ?, NULL, ?)`,
  ).run("approval-fixture", "req-approval", "exception-fixture", "owner supplied", "2026-08-29T00:00:00Z");

  for (const [table, timestampColumn] of [
    ["owner_activity_events", "occurred_at"],
    ["owner_approvals", "recorded_at"],
  ]) {
    assert.throws(
      () => db.exec(`UPDATE ${table} SET ${timestampColumn} = '2026-08-30T00:00:00Z'`),
      /append-only/,
      `${table} must refuse UPDATE`,
    );
    assert.throws(
      () => db.exec(`DELETE FROM ${table}`),
      /append-only/,
      `${table} must refuse DELETE`,
    );
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 1);
  }
  db.close();
});
