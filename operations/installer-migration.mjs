import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { INSTALLER_ATTEMPTS_MIGRATION, readMigrationLedger } from './migration-ledger.mjs';

const normalize = value => value.replace(/\bIF NOT EXISTS\s+/gi,'').replace(/\s+/g,' ').trim().replace(/;$/,'');
export async function ensureInstallerMigration({accountId,databaseId,query,migrations,now=()=>new Date().toISOString()}) {
  // Sealed recovery runtimes import the CLI and carry only the product migrations.
  const sql = readFileSync(new URL('../migrations/installer/0001_attempts.sql', import.meta.url), 'utf8');
  if (createHash('sha256').update(sql).digest('hex').slice(0,16) !== INSTALLER_ATTEMPTS_MIGRATION.checksum)
    throw new Error('The installer schema does not match its reviewed migration.');
  const ledger = await readMigrationLedger({accountId,databaseId,query,migrations});
  if (ledger.pending.length || ledger.checksumMismatches.length)
    throw new Error('The product ledger must be complete before the installer schema.');
  const readTable = async () => {
    const result = await query(accountId,databaseId,
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'installer_auth_attempts'");
    if (!Array.isArray(result?.results) || result.results.length>1)
      throw new Error('The installer schema could not be read.');
    if (result.results.length && normalize(result.results[0].sql) !== normalize(sql))
      throw new Error('The existing installer schema does not match the reviewed migration.');
    return result.results.length===1;
  };
  if (!await readTable()) {
    if (ledger.installerMigration) throw new Error('The recorded installer schema is missing.');
    await query(accountId,databaseId,sql);
    if (!await readTable()) throw new Error('The installer schema creation could not be verified.');
  }
  if (!ledger.installerMigration) {
    await query(accountId,databaseId,
      "INSERT INTO schema_migrations (version,name,applied_at,checksum) SELECT -1,'installer_0001_attempts',?,? WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version=-1)",
      [now(),INSTALLER_ATTEMPTS_MIGRATION.checksum]);
  }
  const verified = await readMigrationLedger({accountId,databaseId,query,migrations});
  if (!verified.installerMigration || verified.installerMigration.version !== -1 ||
      verified.checksumMismatches.length || verified.pending.length)
    throw new Error('The installer schema receipt could not be verified.');
}
