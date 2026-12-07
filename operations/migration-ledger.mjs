const LEDGER_SELECT =
  "SELECT version, checksum, name, applied_at FROM schema_migrations ORDER BY version";

// Setup 0.4.36 used product slot 73 for this one installer-only table.
// Pin the shipped SQL's SHA-256 prefix, exactly as loadMigrations records it.
// Negative keys belong to the installer; positive keys remain product history.
export const INSTALLER_ATTEMPTS_MIGRATION = Object.freeze({
  version: -1,
  name: "installer_0001_attempts",
  checksum: "7de7b01371711747",
});

// ACCJOIN could record 0095 after creating an optional index. That exact
// receipt and the marker are equivalent for forward updates. Verified
// recovery still needs the historical SQL to reproduce an indexed backup.
export function legacyAnswerSelfcheckMigration(migration, appliedChecksum) {
  if (migration.version !== 95 || migration.name !== "0095_answer_selfcheck_newest" ||
      migration.checksum !== "1c11caea347f1440" || appliedChecksum !== "12c8854557fec522") return null;
  return {
    ...migration,
    checksum: appliedChecksum,
    sql: `-- Match the exact newest-citation lookup, including the fallback date and ties.
-- The lookup shares D1 with the independent money check on the first request.
CREATE INDEX IF NOT EXISTS idx_documents_answer_selfcheck_newest
  ON documents (coalesce(document_date,ingested_at) DESC, ingested_at DESC, doc_uid)
  WHERE deleted_at IS NULL AND source IN ('gmail','drive');
`,
  };
}

function isInstallerAttemptsRow(row, legacy = false) {
  return Number(row?.version) === (legacy ? 73 : INSTALLER_ATTEMPTS_MIGRATION.version) &&
    row?.name === (legacy ? "0073_installer_attempts" : INSTALLER_ATTEMPTS_MIGRATION.name) &&
    row?.checksum === INSTALLER_ATTEMPTS_MIGRATION.checksum;
}

// SAVEBUILD recorded the same triggers with SQLite's implicit FOR EACH ROW.
// Recognize only the exact published and current receipts. Recovery replays
// the original bytes when a verified backup records the SAVEBUILD receipt.
export function legacyProductMigration(migration, appliedChecksum) {
  const legacy = legacyAnswerSelfcheckMigration(migration, appliedChecksum);
  if (legacy) return legacy;
  if (migration.version !== 96 || migration.name !== "0096_connector_save_consent" ||
      migration.checksum !== "2557fb90580dc715" || appliedChecksum !== "364d43fe6a6edece") return null;
  return {
    ...migration,
    checksum: appliedChecksum,
    sql: migration.sql.replaceAll("\nFOR EACH ROW\n", "\n"),
  };
}

export class MigrationLedgerReadError extends Error {
  constructor(message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "MigrationLedgerReadError";
  }
}

export class MigrationLedgerValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MigrationLedgerValidationError";
  }
}

function fourDigits(version) {
  return String(version).padStart(4, "0");
}

function sealedMigrationMap(migrations) {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw new MigrationLedgerValidationError("the sealed migration inventory is empty");
  }
  const byVersion = new Map();
  let prior = null;
  for (const migration of migrations) {
    const version = Number(migration?.version);
    if (!Number.isSafeInteger(version) || version <= 0 ||
        typeof migration?.name !== "string" || !migration.name ||
        typeof migration?.checksum !== "string" || !migration.checksum) {
      throw new MigrationLedgerValidationError("the sealed migration inventory is malformed");
    }
    if (byVersion.has(version)) {
      throw new MigrationLedgerValidationError(`the sealed migration inventory repeats ${fourDigits(version)}`);
    }
    if (prior !== null && version !== prior + 1) {
      throw new MigrationLedgerValidationError(
        `the sealed migration inventory has a gap at ${fourDigits(prior + 1)}`,
      );
    }
    byVersion.set(version, migration);
    prior = version;
  }
  return byVersion;
}

/**
 * Prove that the durable ledger is an exact prefix of the sealed files.
 * Checksum drift is returned rather than thrown so repair can describe it;
 * every structural ambiguity fails closed for update, migrate, and repair.
 */
export function validateMigrationLedger(migrations, rows) {
  const sealed = sealedMigrationMap(migrations);
  if (!Array.isArray(rows)) {
    throw new MigrationLedgerValidationError("the migration ledger response is malformed");
  }

  const applied = [];
  const seen = new Set();
  let installerMigration = null;
  for (const row of rows) {
    if (isInstallerAttemptsRow(row) || isInstallerAttemptsRow(row, true)) {
      if (installerMigration) {
        throw new MigrationLedgerValidationError("the migration ledger repeats the installer migration");
      }
      installerMigration = row;
      continue;
    }
    const version = Number(row?.version);
    if (!Number.isSafeInteger(version) || version <= 0 ||
        typeof row?.name !== "string" || typeof row?.checksum !== "string") {
      throw new MigrationLedgerValidationError("the migration ledger contains a malformed row");
    }
    if (seen.has(version)) {
      throw new MigrationLedgerValidationError(`the migration ledger repeats row ${fourDigits(version)}`);
    }
    const migration = sealed.get(version);
    if (!migration) {
      throw new MigrationLedgerValidationError(
        `the migration ledger contains unknown migration row ${fourDigits(version)}`,
      );
    }
    if (row.name !== migration.name) {
      throw new MigrationLedgerValidationError(
        `the migration ledger name for ${fourDigits(version)} does not match the sealed file ${migration.name}`,
      );
    }
    seen.add(version);
    applied.push(row);
  }

  applied.sort((left, right) => Number(left.version) - Number(right.version));
  for (let index = 0; index < applied.length; index += 1) {
    const expected = migrations[index]?.version;
    if (Number(applied[index].version) !== Number(expected)) {
      throw new MigrationLedgerValidationError(
        `the migration ledger has a gap at ${fourDigits(expected)}`,
      );
    }
  }

  const checksumMismatches = applied.flatMap((row) => {
    const migration = sealed.get(Number(row.version));
    return row.checksum === migration.checksum || legacyProductMigration(migration, row.checksum)
      ? [] : [{ migration, row }];
  });
  const pending = migrations.filter((migration) => !seen.has(Number(migration.version)));
  return Object.freeze({
    applied: Object.freeze(applied),
    pending: Object.freeze(pending),
    checksumMismatches: Object.freeze(checksumMismatches),
    maxAppliedVersion: applied.length ? Number(applied.at(-1).version) : 0,
    maxLocalVersion: Math.max(...migrations.map((migration) => Number(migration.version))),
    installerMigration,
  });
}

/** One atomic compare-and-swap: a crash cannot lose the old receipt or leave
 * two receipts. Validate the entire ledger and checksum drift before calling.
 * Readback, rather than a provider changes count, proves the move completed. */
export async function rehomeInstallerAttemptsMigration({ ledger, accountId, databaseId, query, migrations }) {
  if (!isInstallerAttemptsRow(ledger.installerMigration, true)) return ledger;
  if (ledger.checksumMismatches.length) {
    throw new MigrationLedgerValidationError("the migration ledger has checksum drift");
  }
  const target = INSTALLER_ATTEMPTS_MIGRATION;
  await query(accountId, databaseId,
    "UPDATE schema_migrations SET version = ?, name = ? WHERE version = ? AND name = ? AND checksum = ?",
    [target.version, target.name, 73, "0073_installer_attempts", target.checksum]);
  const verified = await readMigrationLedger({ accountId, databaseId, query, migrations });
  if (!isInstallerAttemptsRow(verified.installerMigration) || verified.checksumMismatches.length) {
    throw new MigrationLedgerValidationError("the installer migration receipt move could not be verified");
  }
  return verified;
}

export async function readMigrationLedger({ accountId, databaseId, query, migrations }) {
  let response;
  try {
    response = await query(accountId, databaseId, LEDGER_SELECT);
  } catch (error) {
    if (/no such table:\s*schema_migrations/iu.test(String(error?.message || error))) {
      return validateMigrationLedger(migrations, []);
    }
    throw new MigrationLedgerReadError("the migration ledger could not be read", { cause: error });
  }
  if (!response || !Array.isArray(response.results)) {
    throw new MigrationLedgerReadError("the migration ledger returned an unreadable response");
  }
  return validateMigrationLedger(migrations, response.results);
}

export function formatPendingMigrations(pending) {
  if (!Array.isArray(pending) || pending.length === 0) return "pending: none (0)";
  const versions = pending.map((migration) => Number(migration.version));
  const first = fourDigits(versions[0]);
  const last = fourDigits(versions.at(-1));
  return `pending: ${first}${first === last ? "" : `-${last}`} (${versions.length})`;
}
