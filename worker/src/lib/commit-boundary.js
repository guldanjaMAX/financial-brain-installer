import { COMMIT_FAMILIES } from "./commit-families.js";

export const MAX_WRITER_DEADLINE_MS = 600_000;
const WRITE_CLASSES = new Set(["record", "authority", "ephemeral", "projection"]);
const writers = new WeakMap();
const preparedWrites = new WeakMap();

export class WritePaused extends Error {
  name = "WritePaused";
}

export class StaleEpoch extends Error {
  name = "StaleEpoch";
}

export class DeadlinePassed extends Error {
  name = "DeadlinePassed";
}

export class IdempotencyConflict extends Error {
  name = "IdempotencyConflict";
}

export class RevisionConflict extends Error {
  name = "RevisionConflict";
}

const deploymentPaused = env => env.VECTOR_DRAIN_MODE === "paused-for-upgrade";

// Keep quoted tokens intact when checking for statement separators and keywords.
function sqlTokens(sql) {
  if (typeof sql !== "string") throw new TypeError("SQL must be a string");
  const tokens = sql.match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|\w+|[^\s]/g) ?? [];
  const statement = tokens.filter(token => !token.startsWith("--") && !token.startsWith("/*"));
  if (statement.at(-1) === ";") statement.pop();
  if (statement.includes(";")) throw new TypeError("Expected one SQL statement");
  return statement.map(token => token.toLowerCase());
}

export function reader(env) {
  return Object.freeze({
    prepare(sql) {
      const tokens = sqlTokens(sql);
      if (!["select", "with", "values"].includes(tokens[0]) ||
          tokens.some((token, index) =>
            /^(?:insert|update|delete|pragma|attach|detach|load_extension)$/.test(token) ||
            (token === "replace" && tokens[index + 1] !== "("))) {
        throw new TypeError("Expected read-only SQL");
      }
      function wrap(statement) {
        return Object.freeze({
          bind: (...args) => wrap(statement.bind(...args)),
          first: (...args) => statement.first(...args),
          all: () => statement.all(),
          raw: (...args) => statement.raw(...args),
        });
      }
      return wrap(env.DB.prepare(sql));
    },
  });
}

// Prepared writes are inert until committed. Keep gate and receipt mutations
// out of payloads so only the control plane can change the epoch.
export function prepare(sql) {
  const tokens = sqlTokens(sql);
  if (!["insert", "update", "delete", "replace", "with"].includes(tokens[0]) ||
      tokens.some(token => /^(?:write_barrier|commit_receipts)$/.test(token.replace(/^["'`\[]|["'`\]]$/g, "")))) {
    throw new TypeError("Expected a payload statement");
  }
  function bind(...args) {
    const statement = Object.freeze({ bind });
    preparedWrites.set(statement, { sql, args });
    return statement;
  }
  return bind();
}

export async function openWriter(env, { family, startedAt = Date.now(), writeClass }) {
  if (!COMMIT_FAMILIES.includes(family)) throw new TypeError("Unknown or reserved commit family");
  if (writeClass !== undefined && !WRITE_CLASSES.has(writeClass)) throw new TypeError("Invalid write class");
  if (!Number.isSafeInteger(startedAt)) throw new TypeError("Invalid writer start");
  const deploymentPausedBeforeRead = deploymentPaused(env);
  if (deploymentPausedBeforeRead && writeClass !== "ephemeral") throw new WritePaused();
  const gate = await env.DB.prepare(
    "SELECT state, epoch, unixepoch('subsec') AS now_seconds FROM write_barrier WHERE id=1",
  ).first();
  // An ephemeral request admitted during a pause must still drop if the pause clears before commit.
  const pausedAtOpen = deploymentPausedBeforeRead || deploymentPaused(env) || gate?.state !== "open";
  if (!Number.isSafeInteger(gate?.epoch) || (pausedAtOpen && writeClass !== "ephemeral")) {
    throw new WritePaused();
  }
  if (!Number.isFinite(gate.now_seconds)) throw new DeadlinePassed();
  const deadline = Math.min(startedAt, Math.floor(gate.now_seconds * 1000)) + MAX_WRITER_DEADLINE_MS;
  const writer = Object.freeze({ epoch: gate.epoch, deadline });
  writers.set(writer, { env, db: env.DB, family, writeClass, pausedAtOpen });
  return writer;
}

async function digest(parts) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    value => value.toString(16).padStart(2, "0")).join("");
}

// Refresh replay identity includes the actual prepared SQL and bound values,
// rather than trusting an adapter's claimed content hash. This inspection is
// read-only and leaves the existing commit path unchanged.
export async function preparedPayloadDigest(statements) {
  if (!Array.isArray(statements) || !statements.length || statements.length > 100) throw new TypeError("Invalid prepared payload");
  let bytes = 0;
  const count = size => {
    bytes += size;
    if (bytes > 8 * 1024 * 1024) throw new TypeError("Prepared payload exceeds its byte budget");
  };
  function capture(value) {
    if (value === null) return { bound: null, canonical: ["null"] };
    if (typeof value === "string") { count(new TextEncoder().encode(value).length); return { bound: value, canonical: ["text", value] }; }
    if (typeof value === "number" && Number.isFinite(value)) return { bound: value, canonical: ["number", value] };
    if (typeof value === "boolean") return { bound: value, canonical: ["boolean", value] };
    let data;
    if (value instanceof ArrayBuffer) data = new Uint8Array(value);
    else if (ArrayBuffer.isView(value)) data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (Array.isArray(value) && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
      count(value.length); const copy = [...value]; return { bound: copy, canonical: ["blob", copy] };
    }
    if (!data) throw new TypeError("Unsupported prepared binding");
    count(data.byteLength);
    const copy = data.slice();
    return { bound: value instanceof ArrayBuffer ? copy.buffer : copy, canonical: ["blob", Array.from(copy)] };
  }
  const entries = statements.map(statement => {
    const entry = preparedWrites.get(statement);
    if (!entry) throw new TypeError("Expected a statement prepared by the boundary");
    if (sqlTokens(entry.sql).some(token => /^(?:refresh_sources|refresh_items|refresh_run_lock|refresh_commit_guard)$/.test(
      token.replace(/^["`\[]|["`\]]$/g, "")))) throw new TypeError("Refresh payload cannot change ownership");
    count(new TextEncoder().encode(entry.sql).length);
    const captured = entry.args.map(capture);
    // Sealed bindings live only in the boundary's WeakMap. Neither a reused
    // provider buffer nor the adapter can change them after hashing.
    entry.args = captured.map(value => value.bound);
    return [entry.sql, captured.map(value => value.canonical)];
  });
  return digest(entries);
}

const nonempty = value => typeof value === "string" && value.length > 0;

export async function commit(env, writer, {
  writeClass, identity, revision, idempotencyKey, statements, debt = [], tombstone = [],
}) {
  const custody = writers.get(writer);
  if (!custody || custody.env !== env || custody.db !== env.DB) {
    throw new TypeError("Expected a writer opened for this environment");
  }
  if (!WRITE_CLASSES.has(writeClass) || (custody.writeClass !== undefined && custody.writeClass !== writeClass) ||
      !nonempty(identity?.kind) || !nonempty(identity?.id) ||
      !nonempty(revision?.id) || !Number.isSafeInteger(revision.order) ||
      !nonempty(idempotencyKey) || !Array.isArray(statements)) {
    throw new TypeError("Invalid commit unit");
  }
  const payload = [...statements, ...[tombstone].flat(), ...[debt].flat()].map(statement => {
    const entry = preparedWrites.get(statement);
    if (!entry) throw new TypeError("Expected a statement prepared by the boundary");
    const prepared = env.DB.prepare(entry.sql);
    return entry.args.length ? prepared.bind(...entry.args) : prepared;
  });
  const [key, identityKey, revisionKey] = await Promise.all([
    digest([custody.family, idempotencyKey]),
    digest([custody.family, identity.kind, identity.id]),
    digest([custody.family, identity.kind, identity.id, revision.id, revision.order]),
  ]);

  // An invalid JSON path aborts SQLite's transaction. Per-batch tags let us
  // recognize the guard's refusal without rerunning its predicates after a race.
  const tag = crypto.randomUUID();
  const paused = `paused-${tag}`;
  const stale = `epoch-${tag}`;
  const expired = `deadline-${tag}`;
  const replayed = `replay-${tag}`;
  const keyConflict = `key-conflict-${tag}`;
  const revisionConflict = `revision-conflict-${tag}`;
  const superseded = `revision-${tag}`;
  const guard = env.DB.prepare(
    `SELECT CASE
       WHEN ? OR NOT EXISTS (SELECT 1 FROM write_barrier WHERE id=1 AND state='open')
         THEN json_extract('{}', ?)
       WHEN NOT EXISTS (SELECT 1 FROM write_barrier WHERE id=1 AND epoch=?)
         THEN json_extract('{}', ?)
       WHEN COALESCE(unixepoch('subsec') >= ?, 1)
         THEN json_extract('{}', ?)
       WHEN EXISTS (SELECT 1 FROM commit_receipts WHERE idempotency_key=? AND revision_key=?)
         THEN json_extract('{}', ?)
       WHEN EXISTS (SELECT 1 FROM commit_receipts WHERE idempotency_key=?)
         THEN json_extract('{}', ?)
       WHEN EXISTS (SELECT 1 FROM commit_receipts WHERE identity_key=? AND revision_order>?)
         THEN json_extract('{}', ?)
       WHEN EXISTS (SELECT 1 FROM commit_receipts WHERE identity_key=? AND revision_order=? AND revision_key<>?)
         THEN json_extract('{}', ?)
       ELSE 1 END AS commit_boundary_guard`,
  ).bind(Number(custody.pausedAtOpen || deploymentPaused(env)), paused, writer.epoch, stale, writer.deadline / 1000,
    expired, key, revisionKey, replayed, key, keyConflict, identityKey, revision.order, superseded,
    identityKey, revision.order, revisionKey, revisionConflict);
  const receipt = env.DB.prepare(
    `INSERT INTO commit_receipts (idempotency_key, identity_key, revision_order, revision_key) VALUES (?, ?, ?, ?)
     RETURNING idempotency_key`,
  ).bind(key, identityKey, revision.order, revisionKey);

  try {
    const results = await env.DB.batch([guard, ...payload, receipt]);
    if (results?.[0]?.results?.[0]?.commit_boundary_guard !== 1 ||
        results?.length !== payload.length + 2 ||
        results.at(-1)?.results?.[0]?.idempotency_key !== key) {
      throw new Error("Commit batch could not be verified");
    }
    return { outcome: "committed", results: results.slice(1, -1) };
  } catch (error) {
    const rejected = marker => [error?.message, error?.cause?.message]
      .some(message => typeof message === "string" && (
        message.includes(`bad JSON path: '${marker}'`) || message.includes(`JSON path error near '${marker}'`)
      ));
    if (rejected(replayed)) return { outcome: "replayed", results: [] };
    if (rejected(keyConflict)) throw new IdempotencyConflict();
    if (rejected(revisionConflict)) throw new RevisionConflict();
    // Pause drops use the existing no-write outcome in the frozen interface.
    if (rejected(superseded) || (writeClass === "ephemeral" && rejected(paused))) {
      return { outcome: "superseded", results: [] };
    }
    if (rejected(paused)) throw new WritePaused();
    if (rejected(stale)) throw new StaleEpoch();
    if (rejected(expired)) throw new DeadlinePassed();
    throw error;
  }
}
