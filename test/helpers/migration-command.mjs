import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { splitStatements } from "../../brain.mjs";

const DIR = fileURLToPath(new URL("../../migrations/d1/", import.meta.url));
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();

export function migrationCommandFixture() {
  const sandbox = mkdtempSync(join(tmpdir(), "brain-migrate-restart-"));
  const manifestPath = join(sandbox, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    client: { slug: "restart-fixture" },
    brain: { version: "0.1.14", ring: "test" },
    infrastructure: { cloudflare: {
      account_id: "fixture-account",
      d1_database_id: "fixture-database",
      storage: "d1",
    } },
    safety: { credential_scanner: { gate_version: 0 } },
  }));

  const makeCommandLegacy = () => {
    const candidate = new DatabaseSync(":memory:");
    for (const file of files.filter((name) => name < "0010_")) {
      const sql = readFileSync(join(DIR, file), "utf8");
      for (const statement of splitStatements(sql)) candidate.exec(statement);
      candidate.prepare(
        `INSERT INTO schema_migrations (version,name,applied_at,checksum)
         VALUES (?,?,?,?)`,
      ).run(
        Number.parseInt(file.split("_")[0], 10),
        file.replace(/\.sql$/, ""),
        "2026-01-01T00:00:00Z",
        createHash("sha256").update(sql).digest("hex").slice(0, 16),
      );
    }
    candidate.exec(
      `INSERT INTO install_state
         (id, client_slug, product_version, schema_version, gate_version, installed_at, ring)
       VALUES (1, 'restart-fixture', '0.1.14', 9, 0, '2026-01-01T00:00:00Z', 'test');
       INSERT INTO vector_outbox (chunk_uid, vector_id, op, queued_at, attempts, last_error)
       VALUES ('command-legacy#0', 'command-legacy#0', 'upsert', 1234, 4, 'keep retry');`,
    );
    return candidate;
  };

  // A crash and its resume share a directory. Separate cases (and concurrent
  // test processes) must never find each other's pending ADD COLUMN claims.
  const freshIntentDirectory = () => mkdtempSync(join(sandbox, "intents-"));
  return {
    manifestPath, makeCommandLegacy, freshIntentDirectory,
    cleanup: () => rmSync(sandbox, { recursive: true, force: true }),
  };
}

export const adapterFor = (candidate, fault = { after: null, mutations: 0 }) =>
  async (_account, _database, sql, params = []) => {
    const text = String(sql).trim();
    if (/^(?:SELECT|PRAGMA)\b/i.test(text)) {
      return { results: candidate.prepare(sql).all(...params) };
    }
    let result = null;
    if (params.length) result = candidate.prepare(sql).run(...params);
    else candidate.exec(sql);
    fault.mutations++;
    fault.onMutation?.(sql, params);
    if (fault.after === fault.mutations) {
      throw new Error(`synthetic committed migration crash ${fault.after}`);
    }
    return { results: [], meta: { changes: Number(result?.changes || 0) } };
  };
