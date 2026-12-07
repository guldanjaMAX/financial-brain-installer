import test from 'node:test';
import assert from 'node:assert/strict';
import { RECOVERY_DURABLE_TABLES } from '../operations/cloudflare-recovery-adapter.mjs';
import { V048_D1_DELETION_STATE_FTS_SHADOW_TABLES } from '../operations/v048-d1-deletion-state-contract.mjs';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

const harness = await sourceModuleHarness(new URL('../operations/cloudflare-recovery-adapter.mjs', import.meta.url));
test('deletion proof includes every current table, including excluded live authority', () => {
  const { result: adapter } = harness({}, '({ tables: V048_D1_DELETION_STATE_EXPORT_TABLES, normalize: normalizeV048D1DeletionStateInventory })');
  const tables = [...RECOVERY_DURABLE_TABLES, ...V048_D1_DELETION_STATE_FTS_SHADOW_TABLES];
  assert.deepEqual([...adapter.tables].sort(), tables.sort(), 'proof must cover authority even when restore omits it');
  const rows = [...tables, 'chunks_fts'].sort().map(name => ({ name }));
  assert.deepEqual([...adapter.normalize(rows)], rows.map(row => row.name), 'complete inventory reaches the actual comparison');
  for (const table of ['connector_grants', 'mcp_call_receipts', 'security_audit_events', 'owner_mail_outbox',
    'connector_limit_state', 'owner_recovery_commits', 'refresh_sources', 'refresh_commit_guard', 'drive_folder_work']) {
    const incomplete = rows.filter(row => row.name !== table);
    assert.equal(incomplete.length, rows.length - 1, 'exactly one real table was removed');
    assert.throws(() => adapter.normalize(incomplete), error => error.code === 'RECOVERY_D1_DELETION_STATE_INVALID');
  }
  assert.throws(() => adapter.normalize([...rows, { name: 'unexpected_table' }].sort((a, b) => a.name.localeCompare(b.name))),
    error => error.code === 'RECOVERY_D1_DELETION_STATE_INVALID');
});
