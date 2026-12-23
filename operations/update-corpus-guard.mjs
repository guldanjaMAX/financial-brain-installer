import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { upgradeSelfcheckCheckpoint } from "./upgrade-bookmark.mjs";

// A monotonic, database-bound witness survives failed updates AND successful
// ones. Never replace it with today's zero: retrying would erase loss evidence.
// Reuse the bookmark writer's private, exclusive-create, fsync/readback custody.
function corpusCheckpoint({ accountId, databaseId }, options = {}) {
  const binding = createHash("sha256").update(JSON.stringify([accountId, databaseId])).digest("hex");
  const { home = homedir(), ...settings } = options;
  const checkpoint = upgradeSelfcheckCheckpoint(binding, {
    home, directory: join(home, ".brain", "update-corpus"), ...settings,
  });
  return { binding, checkpoint };
}

function readCorpusWitness({ binding, checkpoint }) {
  let previous;
  try {
    previous = checkpoint.read();
    if (previous !== null && (previous?.schema_version !== 1 || previous.binding !== binding || previous.had_documents !== true)) {
      throw new Error("invalid corpus witness");
    }
  } catch {
    throw new Error("The prior document inventory could not be verified. Keep the recovery checkpoint and retry the update after checking its private receipt.");
  }
  return previous;
}

// The owner may have removed every source. Removing one writes a "forget" record
// in the same step. Only when each saved import has a later one is empty correct.
async function emptiedOnPurpose({ accountId, databaseId, queryDatabase }) {
  try {
    const { results } = await queryDatabase(accountId, databaseId,
      `SELECT EXISTS(SELECT 1 FROM source_events AS saved WHERE saved.event = 'ingest' AND saved.documents > 0
                AND NOT EXISTS(SELECT 1 FROM source_events AS gone WHERE gone.source_name = saved.source_name
                  AND gone.event = 'forget' AND gone.id > saved.id)) AS unexplained`);
    return Array.isArray(results) && results.length === 1 && results[0].unexplained === 0;
  } catch { return false; }
}

export async function rememberUpdateCorpus(context, options = {}) {
  const { accountId, databaseId, schemaVersion, queryDatabase, pauseInstalled = false } = context;
  const custody = corpusCheckpoint(context, options);
  const { binding, checkpoint } = custody;
  const previous = readCorpusWitness(custody);
  let hasDocuments = false, hadDocuments = previous?.had_documents === true, sourceRemoved = false;
  // Corpus and source history were introduced by migrations 0004 and 0003.
  // Earlier installs cannot have a corpus in this database layout.
  if (schemaVersion >= 4) {
    let row;
    try {
      // Current presence is already positive historical evidence. CASE is
      // lazy in SQLite, so populated Brains never scan a large event history.
      const receipt = await queryDatabase(accountId, databaseId,
        `SELECT has_documents,
                CASE WHEN has_documents = 1 THEN 1
                     ELSE EXISTS(SELECT 1 FROM source_events WHERE event = 'ingest' AND documents > 0 LIMIT 1)
                END AS had_documents,
                CASE WHEN has_documents = 1 THEN 0
                     ELSE EXISTS(SELECT 1 FROM source_events WHERE event = 'forget' LIMIT 1)
                END AS source_removed
           FROM (SELECT EXISTS(SELECT 1 FROM documents LIMIT 1) AS has_documents)`);
      row = Array.isArray(receipt?.results) && receipt.results.length === 1 ? receipt.results[0] : null;
      if (![0, 1].includes(row?.has_documents) || ![0, 1].includes(row?.had_documents)) throw new Error("invalid corpus receipt");
    } catch {
      throw new Error("The document inventory and its ingest history could not be read. " +
        (pauseInstalled ? "The Worker remains paused; " : "Nothing was changed by this update; ") +
        "keep any existing recovery checkpoint and retry when the database is readable.");
    }
    hasDocuments = row.has_documents === 1;
    hadDocuments ||= hasDocuments || row.had_documents === 1;
    // A local witness alone cannot prove which sources had documents.
    // If the ingest history went missing, an unrelated removal proves nothing.
    sourceRemoved = row.had_documents === 1 && row.source_removed === 1;
  }
  if (hadDocuments && !previous) {
    try {
      checkpoint.claim({ schema_version: 1, binding, had_documents: true });
    } catch {
      throw new Error("The prior document inventory could not be saved and verified. " +
        (pauseInstalled ? "The Worker remains paused; no migration was started; " : "No deployment or migration was started; ") +
        "keep the recovery checkpoint.");
    }
  }
  if (hadDocuments && !hasDocuments) {
    if (sourceRemoved && await emptiedOnPurpose(context)) return false;
    throw new Error("This Brain previously had documents but now reports none. Possible data loss; keep the recovery checkpoint and investigate before loading more documents.");
  }
  return hadDocuments;
}

// Only the confirmed rollback path calls this, after restore and projection
// invalidation have both read back. A deliberate restore may return to before
// the first ingest; today's history then belongs to that restored snapshot.
// Ordinary update failures never retire this positive loss evidence.
export function clearRestoredUpdateCorpus(context, options = {}) {
  const custody = corpusCheckpoint(context, options);
  const previous = readCorpusWitness(custody);
  if (previous) custody.checkpoint.clear(previous);
}
