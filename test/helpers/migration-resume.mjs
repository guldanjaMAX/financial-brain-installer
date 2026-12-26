import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdMigrate } from "../../brain.mjs";
import { MIGRATION_RESUME_TESTS } from "../../scripts/run-test-chain.mjs";
import { adapterFor, migrationCommandFixture } from "./migration-command.mjs";

// A synthetic crash after an ADD COLUMN looks like a slow Cloudflare apply, so
// cmdMigrate polls before resuming. Run that poll on a virtual clock: the real
// 30-second interval made the resume loop take minutes.
const virtualMigrationClock = () => {
  let clock = 0;
  return { now: () => clock, sleep: async (milliseconds) => { clock += milliseconds; } };
};

const DIR = fileURLToPath(new URL("../../migrations/d1/", import.meta.url));
const LATEST_SCHEMA = Math.max(
  ...readdirSync(DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).map((f) => Number(f.slice(0, 4))),
);

// Record only successful writes from a real, uninterrupted schema-9 upgrade.
// A receipt is a safe checkpoint: all column claims for that file are closed.
// Rebuild that exact prefix in fresh in-memory SQLite, never a partial file.
// The file being interrupted, its receipt, and the entire resume through the
// final seeds still use cmdMigrate and real durable intents on every iteration.
export async function checkMigrationResumes(url) {
  const part = MIGRATION_RESUME_TESTS.indexOf(`test/${basename(fileURLToPath(url))}`);
  assert.ok(part >= 0, "unregistered migration restart part");
  const { manifestPath, makeCommandLegacy, freshIntentDirectory, cleanup } = migrationCommandFixture();
  const migrate = (candidate, intents, fault) => cmdMigrate(manifestPath, {
    silent: true,
    resolveAccount: async () => ({ id: "fixture-account" }),
    d1Query: adapterFor(candidate, fault),
    migrationIntentDirectory: intents,
    vectorDrainQuiesced: true,
    migrationPoll: virtualMigrationClock(),
  });

  try {
    const writes = [];
    const probe = makeCommandLegacy();
    const probeIntents = freshIntentDirectory();
    let prefix = 0;
    try {
      await migrate(probe, probeIntents, {
        mutations: 0,
        onMutation(sql, params) {
          writes.push({ sql, params, prefix });
          if (/^\s*INSERT INTO schema_migrations\b/i.test(sql)) {
            assert.equal(readdirSync(probeIntents).length, 0, "receipt with unresolved intent");
            prefix = writes.length;
          }
        },
      });
    } finally {
      probe.close();
    }

    // Interleave early (long suffix) and late (short suffix) interruptions.
    // Every one-based write ordinal belongs to exactly one registered part.
    const stride = MIGRATION_RESUME_TESTS.length;
    let completed = 0;
    for (let index = part; index < writes.length; index += stride) {
      const faultAfter = index + 1;
      const candidate = makeCommandLegacy();
      const iterationIntents = freshIntentDirectory();
      try {
        const { prefix } = writes[index];
        const replayed = { mutations: 0 };
        const replay = adapterFor(candidate, replayed);
        for (let i = 0; i < prefix; i++) {
          const { sql, params } = writes[i];
          await replay(null, null, sql, params);
        }
        assert.equal(replayed.mutations, prefix);
        const fault = {
          after: faultAfter - prefix, mutations: 0,
          onMutation(sql) {
            assert.equal(sql, writes[prefix + this.mutations - 1].sql, "write diverged from the clean upgrade");
          },
        };
        await assert.rejects(migrate(candidate, iterationIntents, fault),
          { message: `synthetic committed migration crash ${fault.after}` },
          `fault ${faultAfter} did not interrupt`);
        assert.ok(fault.mutations > 0);
        assert.equal(replayed.mutations + fault.mutations, faultAfter);

        let interveningGeneration = null;
        const generationTrigger = candidate.prepare(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name='vector_outbox_generation_ai'",
        ).get();
        if (generationTrigger) {
          candidate.prepare(
            `INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at)
             VALUES ('intervening#0', 'intervening#0', 'upsert', 9999)`,
          ).run();
          interveningGeneration = candidate.prepare(
            "SELECT generation FROM vector_outbox WHERE chunk_uid='intervening#0'",
          ).get().generation;
        }

        await migrate(candidate, iterationIntents);
        const state = candidate.prepare(
          `SELECT schema_version, outbox_generation,
                  vector_drain_lease_owner owner,
                  vector_drain_lease_expires_at expires,
                  vector_projection_mutation_id mutation_id,
                  vector_projection_submitted_at mutation_submitted_at
           FROM install_state WHERE id=1`,
        ).get();
        const queue = candidate.prepare(
          `SELECT generation, attempts, last_error, submitted_mutation_id, submitted_at
             FROM vector_outbox WHERE chunk_uid='command-legacy#0'`,
        ).get();
        const receipts = candidate.prepare(
          "SELECT version,checksum FROM schema_migrations WHERE version IN (10,11,12,13) ORDER BY version",
        ).all();
        const interveningAfter = interveningGeneration === null ? null : candidate.prepare(
          "SELECT generation FROM vector_outbox WHERE chunk_uid='intervening#0'",
        ).get().generation;
        const objects = new Set(candidate.prepare("SELECT name FROM sqlite_master").all().map((row) => row.name));
        if (!(receipts.length === 4 && state.schema_version === LATEST_SCHEMA &&
              state.outbox_generation >= queue.generation && state.owner === null && state.expires === null &&
              state.mutation_id === null && state.mutation_submitted_at === null &&
              queue.submitted_mutation_id === null && queue.submitted_at === null &&
              queue.generation > 0 && queue.attempts === 4 && queue.last_error === "keep retry" &&
              (interveningGeneration === null || interveningAfter === interveningGeneration) &&
              objects.has("idx_vector_outbox_generation") &&
              objects.has("vector_outbox_generation_ai") && objects.has("vector_outbox_generation_au"))) {
          throw new Error(`fault ${faultAfter}: ${JSON.stringify({ state, queue, receipts, interveningGeneration, interveningAfter })}`);
        }
        completed++;
      } catch (error) {
        console.error(`FAIL  cmdMigrate resumes after every committed SQL, receipt, and seed boundary  fault ${faultAfter}`);
        throw error;
      } finally {
        candidate.close();
      }
    }
    assert.ok(completed > 0, "empty restart part");
    assert.equal(completed, Math.ceil((writes.length - part) / stride));
    console.log(`Restart part ${part + 1}/${stride}: ${completed} of ${writes.length} boundaries`);
    console.log("PASS  cmdMigrate resumes after every committed SQL, receipt, and seed boundary");
  } finally {
    cleanup();
  }
}
