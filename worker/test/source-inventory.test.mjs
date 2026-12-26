import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { splitStatements } from "../../brain.mjs";
import worker from "../src/index.js";
import { mintSessionCookie } from "../src/lib/sessions.js";
import {
  normalizeIngestEnvelopeProvenance,
  provenanceAssessmentMarker,
} from "../src/lib/provenance-receipt.js";
import { freshnessReport, searchKeyword, sourceInventory, sourceRecoveryCandidates } from "../src/lib/store-d1.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, "..", "..", "migrations", "d1");
const ORIGIN = "https://brain.invalid";
const OWNER_CREDENTIAL = "fixture-owner-source-inventory";
const SCOPED_CREDENTIAL = "fixture-scoped-source-inventory";

test('source status counts visible stored records even when the connector receipt is wrong', async t => {
  const db = migratedDb();
  t.after(() => db.close());
  const { env } = d1Env(db);
  const now = '2026-09-12T12:00:00.000Z';
  const source = db.prepare(`INSERT INTO sources(name,kind,status,created_at,document_count) VALUES (?,?,?,?,?)`);
  source.run('gmail', 'gmail', 'error', now, 0);
  source.run('drive', 'drive', 'error', now, 9);
  source.run('calendar', 'calendar', 'ready', now, 0);
  const doc = db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,deleted_at)
    VALUES (?,'gmail',?,'Synthetic email',0,'fixture',?)`);
  doc.run('gmail:kept', 'kept', null);
  doc.run('gmail:metadata', 'metadata', null);
  doc.run('gmail:removed', 'removed', 1);
  const chunk = db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,source,text) VALUES (?,?,0,'gmail','Synthetic juniper message')`);
  chunk.run('gmail:kept:0', 'gmail:kept');
  const found = await searchKeyword(env, 'juniper', { limit: 5 });
  assert.deepEqual(found.map(row => row.doc_uid), ['gmail:kept']);

  const report = await freshnessReport(env, { now: Date.parse(now) });
  const bySource = Object.fromEntries(report.sources.map(row => [row.name, row]));
  assert.equal(bySource.gmail.state, 'broken');
  assert.equal(bySource.gmail.documents, 2);
  assert.equal(bySource.gmail.documents_with_searchable_text, 1);
  assert.match(bySource.gmail.reason, /2 stored records.*1 has text available to search/);
  assert.equal(bySource.drive.documents, 0);
  assert.match(bySource.drive.reason, /No records are stored/);
  assert.equal(bySource.calendar.documents, 0);
  assert.match(bySource.calendar.reason, /No records are stored/);
});

const SAFE_GMAIL_FAILURE = Object.freeze({
  version: 1,
  operation_class: "gmail_message_read",
  http_status: 400,
  provider_reason: "failed_precondition",
  checkpoint_readback: "verified",
  checkpoint_done: 55,
  checkpoint_skipped: 3,
  cursor_preservation: "absent_preserved",
});

function migratedDb(label = "fixture", { throughMigration = Infinity } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql") && Number(name.slice(0, 4)) <= throughMigration)
    .sort()) {
    const sql = readFileSync(join(MIGRATIONS, file), "utf8");
    for (const statement of splitStatements(sql)) db.exec(statement);
  }
  db.prepare(
    `INSERT INTO install_state (id,client_slug,product_version,installed_at)
     VALUES (1,?,'0.0.0-test','2026-01-01T00:00:00.000Z')`,
  ).run(label);
  for (const [credential, grant] of [[OWNER_CREDENTIAL, null], [SCOPED_CREDENTIAL, "g_scoped"]]) {
    db.prepare(
      `INSERT INTO owner_passkeys
         (credential_id,public_key_jwk,alg,sign_count,nickname,created_at,grant_id)
       VALUES (?,'{}',-7,0,'Fixture device',?,?)`,
    ).run(credential, Date.parse("2026-09-01T00:00:00.000Z"), grant);
  }
  db.prepare(
    `INSERT INTO grants
       (grant_id,display_name,capabilities,created_at,created_by,scope_include,scope_exclude)
     VALUES ('g_scoped','Scoped fixture','["administer"]',?,'owner','{"all":true}','[]')`,
  ).run(Date.parse("2026-09-01T00:00:00.000Z"));
  return db;
}

async function addInventoryFixture(db, prefix = "", { includeFailureEvidence = true } = {}) {
  const source = (name) => `${prefix}${name}`;
  db.prepare(
    `INSERT INTO sources
       (name,kind,status,created_at,last_ingest_at,document_count,
        sync_cursor,cursor_updated_at,scope,
        expected_refresh_seconds,last_complete_sweep_at,stale_reason,zone)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    source("alpha"), "drive", "ready", "2026-08-01T00:00:00.000Z",
    "2026-09-09T00:00:00.000Z", 2,
    "private-cursor-123", "2026-09-09T00:01:00.000Z",
    JSON.stringify({ root_folder_ids: ["private-root-one", "private-root-two"], private_label: "secret scope label" }),
    86400, "2026-09-09T00:00:00.000Z", null, "books",
  );
  db.prepare(
    `INSERT INTO sources
       (name,kind,status,created_at,last_ingest_at,document_count,
        expected_refresh_seconds,last_complete_sweep_at,stale_reason,zone)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    source("beta"), "gmail", "error", "2026-08-02T00:00:00.000Z",
    "2026-09-01T00:00:00.000Z", 2, 86400, null, "AUTH_EXPIRED", null,
  );

  const insertDocument = db.prepare(
    `INSERT INTO documents
       (doc_uid,source,source_id,title,uri,document_date,date_source,date_reliable,
        client,category,ingested_at,content_hash,meta,text_source,text_reliable,
        provenance_receipt_version,provenance_receipt_status,
        provenance_receipt_reason,provenance_receipt_digest)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const provenance = async (sourceType, sourceId, textSource, textReliable, metadata = {}) => {
    const envelope = normalizeIngestEnvelopeProvenance({
      source_type: sourceType,
      source_id: sourceId,
      content: "fixture",
      text_source: textSource,
      text_reliable: textReliable,
      metadata,
    });
    return {
      meta: JSON.stringify(envelope.metadata),
      marker: await provenanceAssessmentMarker(envelope),
    };
  };
  const alphaOneRoot = `${source("alpha")}:one`;
  const alphaOne = await provenance(source("alpha"), "one", "native", true, {
    evidence_lineage: { version: 1, kind: "source_record", root_ids: [alphaOneRoot] },
  });
  const alphaTwoRoot = `${source("alpha")}:two`;
  const alphaTwo = await provenance(source("alpha"), "two", "ocr_partial", false, {
    family_of: alphaTwoRoot,
    evidence_lineage: { version: 1, kind: "source_record", root_ids: [alphaTwoRoot] },
  });
  const betaOne = await provenance(source("beta"), "one", "ocr", false);
  insertDocument.run(
    `${source("alpha")}:one`, source("alpha"), "one", "Invented alpha one", null,
    Date.parse("2026-08-01T00:00:00.000Z"), "fixture", 1, null, null,
    Date.parse("2026-09-09T00:00:00.000Z"), "hash-alpha-one",
    alphaOne.meta,
    "native", 1,
    alphaOne.marker.provenance_receipt_version,
    alphaOne.marker.provenance_receipt_status,
    alphaOne.marker.provenance_receipt_reason,
    alphaOne.marker.provenance_receipt_digest,
  );
  insertDocument.run(
    `${source("alpha")}:two`, source("alpha"), "two", "Invented alpha two", null,
    Date.parse("2026-08-02T00:00:00.000Z"), "fixture", 1, null, null,
    Date.parse("2026-09-09T00:00:00.000Z"), "hash-alpha-two",
    alphaTwo.meta, "ocr_partial", 0,
    alphaTwo.marker.provenance_receipt_version,
    alphaTwo.marker.provenance_receipt_status,
    alphaTwo.marker.provenance_receipt_reason,
    alphaTwo.marker.provenance_receipt_digest,
  );
  insertDocument.run(
    `${source("beta")}:one`, source("beta"), "one", "Invented beta", null,
    Date.parse("2026-08-03T00:00:00.000Z"), "fixture", 1, null, null,
    Date.parse("2026-09-01T00:00:00.000Z"), "hash-beta-one", betaOne.meta, "ocr", 0,
    betaOne.marker.provenance_receipt_version,
    betaOne.marker.provenance_receipt_status,
    betaOne.marker.provenance_receipt_reason,
    betaOne.marker.provenance_receipt_digest,
  );
  insertDocument.run(
    `${source("orphan")}:one`, source("orphan"), "one", "Invented orphan", null,
    Date.parse("2026-08-04T00:00:00.000Z"), "fixture", 1, null, null,
    Date.parse("2026-09-01T00:00:00.000Z"), "hash-orphan-one",
    JSON.stringify({
      family_of: `${source("orphan")}:one`,
      evidence_lineage: { version: 99, kind: "source_record", root_ids: [] },
    }), "native", 1, null, null, null, null,
  );

  const insertChunk = db.prepare(
    `INSERT INTO chunks (chunk_uid,doc_uid,chunk_ix,text,source,title,document_date,client,category)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  insertChunk.run(`${source("alpha")}:one#0`, `${source("alpha")}:one`, 0, "fixture alpha", source("alpha"), "Alpha", 1, null, null);
  insertChunk.run(`${source("beta")}:one#0`, `${source("beta")}:one`, 0, "fixture beta", source("beta"), "Beta", 1, null, null);
  insertChunk.run(`${source("orphan")}:one#0`, `${source("orphan")}:one`, 0, "fixture orphan", source("orphan"), "Orphan", 1, null, null);

  db.prepare(
    `INSERT INTO sync_runs
       (run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
        docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
        confirmed_from,confirmed_through,target_from,target_through,
        proposed_deletes,delete_action,refusal_reason,error)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    `${source("alpha")}-run`, source("alpha"), "sweep",
    Date.parse("2026-09-09T00:00:00.000Z"), Date.parse("2026-09-09T00:01:00.000Z"),
    1, 2, 1, 0, 1, 0, 0, 1,
    "2020-01-01T00:00:00.000Z", "2026-09-09T00:00:00.000Z",
    "2020-01-01T00:00:00.000Z", "2026-09-09T00:00:00.000Z",
    0, "applied", null, null,
  );
  const betaRunValues = [
    `${source("beta")}-run`, source("beta"), "incremental",
    Date.parse("2026-09-01T00:00:00.000Z"), Date.parse("2026-09-01T00:01:00.000Z"),
    0, 1, 0, 0, 0, 0, 1, 1, 0, null, null,
    "private provider failure for secret-account@example.invalid",
  ];
  if (includeFailureEvidence) {
    db.prepare(
      `INSERT INTO sync_runs
         (run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
          docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
          proposed_deletes,delete_action,refusal_reason,error,failure_evidence)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(...betaRunValues, JSON.stringify(SAFE_GMAIL_FAILURE));
  } else {
    db.prepare(
      `INSERT INTO sync_runs
         (run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
          docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
          proposed_deletes,delete_action,refusal_reason,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(...betaRunValues);
  }
}

function d1Env(db, label = "fixture") {
  const seen = { prepared: [], runs: 0, batches: 0 };
  const env = {
    STORAGE: "d1",
    ADMIN_KEY: "test-admin-key",
    RAG_PROXY_KEY: "test-proxy-key",
    SESSION_SIGNING_KEY: "test-session-signing-key-0123456789",
    BRAIN_NAME: label,
    DB: {
      prepare(sql) {
        seen.prepared.push(sql);
        const shape = (parameters = []) => ({
          bind: (...next) => shape(next),
          all: async () => ({ results: db.prepare(sql).all(...parameters) }),
          first: async () => db.prepare(sql).get(...parameters) ?? null,
          run: async () => {
            seen.runs++;
            throw new Error("source inventory must never execute a write statement");
          },
        });
        return shape();
      },
      async batch() {
        seen.batches++;
        throw new Error("source inventory must never execute a write batch");
      },
    },
  };
  return { env, seen };
}

test("source recovery pages summaries beyond 250 source groups", async () => {
  const db = migratedDb("many-source-groups");
  const insert = db.prepare(
    `INSERT INTO documents
       (doc_uid,source,source_id,title,ingested_at,content_hash)
     VALUES (?,?,?,?,?,?)`,
  );
  for (let index = 0; index < 260; index++) {
    const source = `source_${String(index).padStart(3, "0")}`;
    insert.run(
      `${source}:record`, source, "record", `Synthetic ${index}`,
      Date.parse("2026-09-01T00:00:00.000Z"), `hash-${index}`,
    );
  }
  const { env, seen } = d1Env(db, "many-source-groups");
  const first = await sourceRecoveryCandidates(env, { limit: 1 });
  assert.equal(first.total, 260);
  assert.equal(first.summary.candidate_source_groups, 260);
  assert.equal(first.summary.source_groups_returned, 250);
  assert.equal(first.summary.source_groups_truncated, true);
  assert.equal(first.summary.source_groups_cursor, "source_249");
  assert.deepEqual(
    first.summary.source_groups.map((group) => group.source_id),
    Array.from({ length: 250 }, (_, index) => `source_${String(index).padStart(3, "0")}`),
  );

  const second = await sourceRecoveryCandidates(env, {
    afterSourceId: first.summary.source_groups_cursor,
    limit: 1,
  });
  assert.equal(second.total, 260);
  assert.equal(second.summary.candidate_source_groups, 260);
  assert.equal(second.summary.source_groups_returned, 10);
  assert.equal(second.summary.source_groups_truncated, false);
  assert.equal(second.summary.source_groups_cursor, null);
  assert.deepEqual(
    second.summary.source_groups.map((group) => group.source_id),
    Array.from({ length: 10 }, (_, index) => `source_${index + 250}`),
  );

  const pastEnd = await sourceRecoveryCandidates(env, {
    afterRowId: 9_999_999,
    afterSourceId: "zzzzzz",
    limit: 1,
  });
  assert.equal(pastEnd.rows.length, 0);
  assert.equal(pastEnd.summary.source_groups_returned, 0);
  assert.equal(pastEnd.total, first.total,
    "an empty page must not collapse the snapshot-wide candidate total");
  assert.equal(pastEnd.summary.candidate_source_groups, first.summary.candidate_source_groups,
    "an empty source-group page must not collapse the snapshot-wide group total");
  assert.deepEqual(pastEnd.summary.reason_counts, first.summary.reason_counts,
    "an empty page must preserve the snapshot-wide reason totals");

  const firstResponse = await call(env, post(
    { mode: "recovery", limit: 1 },
    { "X-Admin-Key": "test-admin-key" },
  ));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const firstReceipt = await firstResponse.json();
  assert.equal(firstReceipt.recovery_plan_summary.source_groups_truncated, true);
  assert.equal(firstReceipt.recovery_plan_summary.source_groups_cursor, "source_249");
  const secondResponse = await call(env, post(
    {
      mode: "recovery",
      limit: 1,
      source_group_cursor: firstReceipt.recovery_plan_summary.source_groups_cursor,
    },
    { "X-Admin-Key": "test-admin-key" },
  ));
  assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
  const secondReceipt = await secondResponse.json();
  assert.equal(secondReceipt.recovery_plan_summary.source_groups_returned, 10);
  assert.equal(secondReceipt.recovery_plan_summary.source_groups_truncated, false);
  assert.equal(secondReceipt.recovery_plan_summary.source_groups_cursor, null);
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
  db.close();
});

const post = (body = {}, headers = {}) => new Request(`${ORIGIN}/api/admin/brain/sources`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

const call = (env, request) => worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} });

function cursorWithVersion(value, version) {
  const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  return Buffer.from(JSON.stringify({ ...decoded, v: version }), "utf8").toString("base64url");
}

async function ownerHeaders(env, credential = OWNER_CREDENTIAL, grantId = null) {
  const cookie = await mintSessionCookie(env, 1, { credentialId: credential, grantId });
  return { Cookie: cookie.split(";")[0], "X-Brain-App": "1" };
}

test("source inventory auth is owner-only and private", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env } = d1Env(db);

  const anonymous = await call(env, post());
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("cache-control") || "", /private.*no-store/);

  const proxy = await call(env, post({}, { "X-Admin-Key": "test-proxy-key" }));
  assert.equal(proxy.status, 401, "the retrieval proxy key is not owner authority");

  const admin = await call(env, post({}, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(admin.status, 200, await admin.clone().text());

  const owner = await call(env, post({}, await ownerHeaders(env)));
  assert.equal(owner.status, 200, await owner.clone().text());

  const ownerNoCsrf = await call(env, post({}, {
    Cookie: (await ownerHeaders(env)).Cookie,
  }));
  assert.equal(ownerNoCsrf.status, 401, "an owner cookie still needs the companion app header");

  const scoped = await call(env, post({}, await ownerHeaders(env, SCOPED_CREDENTIAL, "g_scoped")));
  assert.equal(scoped.status, 403, "even an administer-capable scoped passkey is not the owner");
  assert.equal((await scoped.json()).code, "owner_required");

  const queryCredential = await call(env, post({}, {}));
  assert.equal(queryCredential.status, 401, "a key cannot move into a URL or body");

  const wrongMethod = await call(env, new Request(`${ORIGIN}/api/admin/brain/sources`, {
    headers: { "X-Admin-Key": "test-admin-key" },
  }));
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get("cache-control") || "", /private.*no-store/);
});

test("source inventory pages are complete, stable, supported, and read-only", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  const changesBefore = db.prepare("SELECT total_changes() AS n").get().n;
  const passkeysBefore = db.prepare("SELECT COUNT(*) AS n FROM owner_passkeys").get().n;
  const eventsBefore = db.prepare("SELECT COUNT(*) AS n FROM source_events").get().n;

  const firstResponse = await call(env, post({ limit: 1 }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(firstResponse.status, 200, await firstResponse.clone().text());
  const first = await firstResponse.json();
  assert.equal(first.contract_version, 3);
  assert.equal(first.total, 3);
  assert.equal(first.returned, 1);
  assert.equal(first.truncated, true);
  assert.equal(first.complete, false);
  assert.ok(first.cursor);
  assert.equal(first.snapshot.total, 3);
  assert.equal(first.snapshot.as_of, first.as_of);
  assert.equal(first.sources[0].source_id, "alpha");
  assert.equal(first.recovery_plan_summary.status, "review_needed");
  assert.equal(first.recovery_plan_summary.candidate_documents, 3);
  assert.equal(first.recovery_plan_summary.candidate_source_groups, 3);
  assert.equal(first.recovery_plan_summary.source_groups_returned, 3);
  assert.equal(first.recovery_plan_summary.source_groups_truncated, false);
  assert.equal(first.recovery_plan_summary.priority, "high");
  assert.deepEqual(
    first.recovery_plan_summary.source_groups.map((group) => group.source_id),
    ["alpha", "beta", "orphan"],
  );
  assert.equal(first.recovery_plan_summary.reason_counts.no_stored_chunks, 1);
  assert.equal(first.recovery_plan_summary.reason_counts.provenance_receipt_unassessed, 1);
  assert.equal(first.recovery_plan_summary.reason_counts.derivation_lineage_missing, 2);
  assert.equal(first.recovery_plan_summary.reason_counts.lineage_contract_unrecognized, 0);
  assert.equal(first.sources[0].zone, "books");
  assert.deepEqual(first.sources[0].connector, {
    kind: "drive",
    provider: "google",
    provider_identity_status: "supported",
  });
  assert.deepEqual(first.sources[0].configuration.scope, {
    status: "supported",
    masked: true,
    format: "json_object",
    recorded_fields: ["root_folder_ids"],
    configured_root_count: 2,
  });
  assert.deepEqual(first.sources[0].configuration.cursor, {
    status: "present",
    masked: true,
    updated_at: "2026-09-09T00:01:00.000Z",
  });
  assert.deepEqual(first.sources[0].storage, {
    physical_documents: 2,
    logical_documents: 2,
    chunks: 1,
    readable_documents: 1,
    unreadable_documents: 1,
    basis: "document rows are attributed by a validated family_of or part_of receipt when present, otherwise by doc_uid; readable means at least one nonblank stored chunk",
  });
  assert.equal(first.sources[0].readability.status, "partial");
  assert.equal(first.sources[0].readability.empty_documents, 1);
  assert.equal(first.sources[0].readability.scan_only_documents, null);
  assert.equal(first.sources[0].readability.scan_only_status, "unavailable");
  assert.equal(first.sources[0].readability.likely_ocr_candidates, 0);
  assert.equal(first.sources[0].readability.ocr_retry_candidates, 1);
  assert.equal(first.sources[0].readability.ocr_partial_documents, 1);
  assert.equal(first.sources[0].provenance.status, "complete");
  assert.deepEqual(first.sources[0].provenance.missing_subfields, []);
  assert.equal(first.sources[0].provenance.lineage.recognized_contract_documents, 2);
  assert.equal(first.sources[0].provenance.lineage.family_marker_documents, 1);
  assert.equal(first.sources[0].recovery_plan.candidate_documents, 1);
  assert.equal(first.sources[0].receipt.reported_logical_documents, 2);
  assert.equal(first.sources[0].receipt.logical_matches_reported, true);
  assert.equal(first.sources[0].receipt.first_ingest_observed_at, "2026-09-09T00:00:00.000Z");
  assert.deepEqual(first.sources[0].receipt.first_ingest_evidence, ["stored_document", "sync_run"]);
  assert.equal(first.sources[0].receipt.last_successful_run_at, "2026-09-09T00:01:00.000Z");
  assert.equal(first.sources[0].receipt.complete_history_through, "2026-09-09T00:00:00.000Z");
  assert.equal(first.sources[0].receipt.latest_run.outcome, "completed");
  assert.equal(first.sources[0].receipt.latest_run.metrics_version, 1);
  assert.equal(first.sources[0].receipt.latest_run.docs_refused, 0);
  assert.equal(first.sources[0].receipt.latest_run.docs_failed, 0);
  assert.equal(first.sources[0].last_failure, null);
  assert.equal(first.sources[0].freshness.coverage.history.state, "complete");
  assert.deepEqual(first.sources[0].freshness.coverage.confirmed_range, {
    from: "2020-01-01T00:00:00.000Z",
    through: "2026-09-09T00:00:00.000Z",
  });
  assert.deepEqual(first.sources[0].freshness.coverage.counts, {
    seen: 2,
    accepted: 2,
    refused: 0,
    failed: 0,
  });

  const secondResponse = await call(env, post({ limit: 1, cursor: first.cursor }, { "X-Admin-Key": "test-admin-key" }));
  const second = await secondResponse.json();
  assert.equal(secondResponse.status, 200, JSON.stringify(second));
  assert.equal(second.sources[0].source_id, "beta");
  assert.equal(second.sources[0].receipt.logical_matches_reported, false);
  assert.equal(second.sources[0].provenance.status, "partial");
  assert.deepEqual(second.sources[0].provenance.missing_subfields, ["derivation_lineage"]);
  assert.equal(second.sources[0].freshness.state, "broken");
  assert.deepEqual(second.sources[0].last_failure, SAFE_GMAIL_FAILURE);
  assert.doesNotMatch(
    JSON.stringify({ first, second }),
    /secret-account|private provider failure|private-cursor|private-root|secret scope label/i,
  );
  assert.equal(second.snapshot.id, first.snapshot.id);
  assert.equal(second.as_of, first.as_of);

  const thirdResponse = await call(env, post({ limit: 1, cursor: second.cursor }, { "X-Admin-Key": "test-admin-key" }));
  const third = await thirdResponse.json();
  assert.equal(thirdResponse.status, 200, JSON.stringify(third));
  assert.equal(third.sources[0].source_id, "orphan");
  assert.equal(third.sources[0].registered, false);
  assert.equal(third.sources[0].receipt, null);
  assert.equal(third.sources[0].connector.provider, null);
  assert.equal(third.sources[0].configuration.status, "unavailable");
  assert.equal(third.sources[0].freshness.state, "unregistered");
  assert.equal(third.sources[0].last_failure, null);
  assert.equal(third.truncated, false);
  assert.equal(third.cursor, null);
  assert.equal(third.complete, true);

  for (const page of [first, second, third]) {
    assert.equal(page.limitations.entity_year_coverage, "not_available");
    for (const row of page.sources) {
      for (const forbidden of ["entity", "entity_slug", "year", "tax_year", "admin_key", "token", "secret", "credential"]) {
        assert.equal(forbidden in row, false, `source rows must not invent or expose ${forbidden}`);
      }
    }
  }

  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changesBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM owner_passkeys").get().n, passkeysBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_events").get().n, eventsBefore);
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
  assert.ok(seen.prepared.every((sql) => !/^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i.test(sql)));
});

test("source inventory counts only the current mapped custom-source document", async () => {
  const db = migratedDb("custom-current");
  db.prepare(
    `INSERT INTO sources (name,kind,status,created_at,last_ingest_at,document_count)
     VALUES ('custom-source','custom_api','ready','2026-09-24T00:00:00.000Z','2026-09-24T00:00:00.000Z',1)`,
  ).run();
  const jobHash = "a".repeat(64);
  const insertJob = db.prepare(
    `INSERT INTO custom_api_jobs
       (job_id,source,fetched_at,status,next_slice,total_slices,job_hash,response_hashes_json,stats_json,created_at,verified_at)
     VALUES (?,?,?,?,0,0,?,'{}','{}',?,?)`,
  );
  insertJob.run("job-current", "custom-source", "2026-09-24T00:00:00.000Z", "verified", jobHash,
    "2026-09-24T00:00:00.000Z", "2026-09-24T00:00:00.000Z");
  insertJob.run("job-staged", "custom-source", "2026-09-25T00:00:00.000Z", "staged", jobHash,
    "2026-09-25T00:00:00.000Z", null);
  db.prepare(
    "INSERT INTO custom_api_current_jobs (source,job_id,promoted_at) VALUES ('custom-source','job-current','2026-09-24T00:00:00.000Z')",
  ).run();
  db.prepare(
    "INSERT INTO custom_api_document_versions (source,job_id,logical_source_id,document_source_id) VALUES ('custom-source','job-current','logical','current')",
  ).run();
  const insertDocument = db.prepare(
    `INSERT INTO documents (doc_uid,source,source_id,title,content_hash,ingested_at,meta,text_source,text_reliable)
     VALUES (?1,'custom-source',?2,?2,?3,?4,?5,'native',1)`,
  );
  const insertChunk = db.prepare(
    "INSERT INTO chunks (chunk_uid,doc_uid,chunk_ix,text,source) VALUES (?1,?2,0,'fixture','custom-source')",
  );
  for (const [id, jobId] of [["current", "job-current"], ["staged", "job-staged"], ["superseded", "job-old"]]) {
    insertDocument.run(`custom-source:${id}`, id, `hash-${id}`, Date.parse("2026-09-24T00:00:00.000Z"), JSON.stringify({
      connector: "custom_api",
      custom_api_job_id: jobId,
      custom_api_source_id: "logical",
    }));
    insertChunk.run(`custom-source:${id}#0`, `custom-source:${id}`);
  }
  const { env, seen } = d1Env(db, "custom-current");
  const inventory = await sourceInventory(env, { now: Date.parse("2026-09-24T01:00:00.000Z") });
  const custom = inventory.rows.find((row) => row.source_id === "custom-source");
  assert.ok(custom, "the custom source reached the inventory rollup decision point");
  assert.deepEqual(custom.storage, {
    physical_documents: 1,
    logical_documents: 1,
    chunks: 1,
    readable_documents: 1,
    unreadable_documents: 0,
    basis: "document rows are attributed by a validated family_of or part_of receipt when present, otherwise by doc_uid; readable means at least one nonblank stored chunk",
  });
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
});

test("latest run truth keeps bounded ingest success separate from whole-source completeness", async () => {
  const db = migratedDb("run-truth");
  const privateSentinel = "SYNTHETIC_PRIVATE_OLD_RUN /private/source/path secret-account@example.invalid";
  const lastComplete = "2026-09-07T00:01:00.000Z";
  const latestFinished = "2026-09-09T00:01:00.000Z";
  const cases = [
    {
      source: "bounded_clean", kind: "upload", lane: "manual", walkComplete: 0, refused: 0, failed: 0,
      outcome: "partial", lastSuccessful: latestFinished, completeThrough: lastComplete,
      history: "needs_attention",
    },
    {
      source: "refused_gap", kind: "gmail", lane: "sweep", walkComplete: 1, refused: 1, failed: 0,
      outcome: "partial", lastSuccessful: latestFinished, completeThrough: lastComplete,
      history: "needs_attention",
    },
    {
      source: "failed_gap", kind: "drive", lane: "sweep", walkComplete: 1, refused: 0, failed: 1,
      outcome: "failed", lastSuccessful: lastComplete, completeThrough: lastComplete,
      history: "needs_attention",
    },
    {
      source: "incremental_clean", kind: "drive", lane: "incremental", walkComplete: 1, refused: 0, failed: 0,
      outcome: "completed", lastSuccessful: latestFinished, completeThrough: lastComplete,
      history: "complete",
    },
    {
      source: "full_clean", kind: "drive", lane: "sweep", walkComplete: 1, refused: 0, failed: 0,
      outcome: "completed", lastSuccessful: latestFinished, completeThrough: latestFinished,
      history: "complete", confirmedFrom: "2020-01-01T00:00:00.000Z", confirmedThrough: latestFinished,
    },
  ];
  const insertSource = db.prepare(
    `INSERT INTO sources
       (name,kind,status,created_at,last_ingest_at,document_count,last_complete_sweep_at)
     VALUES (?,?,'ready','2026-09-01T00:00:00.000Z',?,0,?)`,
  );
  const insertRun = db.prepare(
    `INSERT INTO sync_runs
       (run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
        docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,
        confirmed_from,confirmed_through,error)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );

  for (const shape of cases) {
    insertSource.run(shape.source, shape.kind, latestFinished, shape.completeThrough);
    insertRun.run(
      `${shape.source}-private-old-failure`, shape.source, "sweep",
      Date.parse("2026-09-06T00:00:00.000Z"), Date.parse("2026-09-06T00:01:00.000Z"),
      0, 0, 0, 0, 0, 0, 0, 1, null, null, privateSentinel,
    );
    insertRun.run(
      `${shape.source}-clean`, shape.source, "sweep",
      Date.parse("2026-09-07T00:00:00.000Z"), Date.parse(lastComplete),
      1, 2, 1, 0, 1, 0, 0, 1,
      "2020-01-01T00:00:00.000Z", lastComplete, null,
    );
    insertRun.run(
      `${shape.source}-latest`, shape.source, shape.lane,
      Date.parse("2026-09-09T00:00:00.000Z"), Date.parse(latestFinished),
      shape.walkComplete, 3, 1, 0, 1, shape.refused, shape.failed, 1,
      shape.confirmedFrom || null, shape.confirmedThrough || null, null,
    );
  }

  const { env, seen } = d1Env(db, "run-truth");
  const changesBefore = db.prepare("SELECT total_changes() AS n").get().n;
  const response = await call(env, post({ limit: 10 }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(response.status, 200, await response.clone().text());
  const inventory = await response.json();
  assert.deepEqual(
    inventory.sources.map((source) => source.source_id),
    ["bounded_clean", "failed_gap", "full_clean", "incremental_clean", "refused_gap"],
  );

  for (const shape of cases) {
    const source = inventory.sources.find((candidate) => candidate.source_id === shape.source);
    assert.equal(source.receipt.latest_run.outcome, shape.outcome, shape.source);
    assert.equal(source.receipt.last_successful_run_at, shape.lastSuccessful, shape.source);
    assert.equal(source.receipt.complete_history_through, shape.completeThrough, shape.source);
    assert.equal(source.freshness.coverage.history.state, shape.history, shape.source);
    assert.deepEqual(source.freshness.coverage.confirmed_range, {
      from: shape.confirmedFrom || null,
      through: shape.confirmedThrough || null,
    }, shape.source);
    assert.equal(source.receipt.latest_run.docs_refused, shape.refused, shape.source);
    assert.equal(source.receipt.latest_run.docs_failed, shape.failed, shape.source);
  }
  assert.equal(
    inventory.sources.find((source) => source.source_id === "bounded_clean")
      .freshness.coverage.counts.seen,
    null,
    "a bounded successful ingest must not expose its counters as a measured whole-source walk",
  );
  assert.doesNotMatch(
    JSON.stringify(inventory),
    /SYNTHETIC_PRIVATE_OLD_RUN|private\/source\/path|secret-account/i,
  );
  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changesBefore);
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
});

test("source inventory suppresses stored Gmail failure evidence that fails the closed privacy contract", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const privateSentinel = "SYNTHETIC_PRIVATE_PROVIDER_MESSAGE /private/message-id cursor-value secret";
  db.prepare("UPDATE sync_runs SET failure_evidence=? WHERE source='beta'").run(JSON.stringify({
    ...SAFE_GMAIL_FAILURE,
    provider_message: privateSentinel,
  }));
  const { env } = d1Env(db);
  const response = await call(env, post({ limit: 10 }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(response.status, 200, await response.clone().text());
  const inventory = await response.json();
  const beta = inventory.sources.find((source) => source.source_id === "beta");
  assert.equal(beta.last_failure, null);
  assert.doesNotMatch(JSON.stringify(inventory), /SYNTHETIC_PRIVATE_PROVIDER_MESSAGE|message-id|cursor-value|secret/i);
});

test("source inventory reads schema 39 with unknown failure evidence and rethrows non-schema failures", async () => {
  const db = migratedDb("schema39", { throughMigration: 39 });
  await addInventoryFixture(db, "", { includeFailureEvidence: false });
  const { env, seen } = d1Env(db, "schema39");
  const response = await call(env, post({ limit: 10 }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(response.status, 200, await response.clone().text());
  const inventory = await response.json();
  assert.equal(inventory.contract_version, 3);
  const beta = inventory.sources.find((source) => source.source_id === "beta");
  assert.equal(beta.last_failure, null);
  assert.equal(beta.receipt.latest_run.metrics_version, 1);
  assert.equal(beta.receipt.latest_run.docs_failed, 1);
  assert.ok(seen.prepared.some((sql) => /NULL AS failure_evidence/.test(sql)));
  assert.doesNotMatch(JSON.stringify(inventory), /private provider failure|secret-account/i);

  let attempts = 0;
  await assert.rejects(
    sourceInventory({
      DB: {
        prepare() {
          attempts++;
          throw new Error("D1 transport timeout");
        },
      },
    }),
    /D1 transport timeout/,
  );
  assert.equal(attempts, 1, "non-schema failures must not enter the compatibility retry");
});

test("source recovery preview is exhaustive through stable opaque pages and performs no repair", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  const changesBefore = db.prepare("SELECT total_changes() AS n").get().n;

  const pages = [];
  let cursor = null;
  do {
    const response = await call(env, post({
      mode: "recovery",
      limit: 1,
      ...(cursor ? { cursor } : {}),
    }, { "X-Admin-Key": "test-admin-key" }));
    assert.equal(response.status, 200, await response.clone().text());
    const page = await response.json();
    pages.push(page);
    cursor = page.cursor;
  } while (cursor);

  assert.equal(pages.length, 3);
  assert.ok(pages.every((page) => page.total === 3));
  assert.ok(pages.every((page) => page.returned === 1));
  assert.ok(pages.slice(0, -1).every((page) => page.truncated && !page.complete));
  assert.equal(pages.at(-1).truncated, false);
  assert.equal(pages.at(-1).complete, true);
  assert.equal(pages.at(-1).cursor, null);
  assert.ok(pages.every((page) => page.snapshot.id === pages[0].snapshot.id));
  assert.ok(pages.every((page) => page.as_of === pages[0].as_of));
  assert.ok(pages.every((page) => page.recovery_plan_summary.candidate_documents === 3));
  assert.ok(pages.every((page) => page.recovery_plan_summary.candidate_pages_at_requested_size === 3));
  assert.ok(pages.every((page) => page.recovery_plan_summary.source_groups.length === 3));
  assert.ok(pages.every((page) => page.recovery_plan_summary.source_groups_truncated === false));
  assert.deepEqual(
    pages[0].recovery_plan_summary.source_groups.map((group) => group.source_id),
    ["alpha", "beta", "orphan"],
  );

  const candidates = pages.flatMap((page) => page.candidates);
  assert.deepEqual(candidates.map((candidate) => candidate.source_id), ["alpha", "beta", "orphan"]);
  assert.ok(candidates.every((candidate) => /^hmac-sha256:[a-f0-9]{64}$/.test(candidate.record_id)));
  assert.ok(candidates.every((candidate) => candidate.locator.value === candidate.record_id));
  assert.ok(candidates.every((candidate) => candidate.locator.reversible === false));
  assert.equal(candidates[0].text.content_state, "empty");
  assert.equal(candidates[0].text.extraction_method, "ocr_partial");
  assert.equal(candidates[0].ocr.retry_candidate, true);
  assert.equal(candidates[0].ocr.partial_review, true);
  assert.deepEqual(candidates[0].provenance.missing_subfields, []);
  assert.deepEqual(candidates[1].provenance.missing_subfields, ["derivation_lineage"]);
  assert.deepEqual(candidates[2].provenance.missing_subfields, [
    "validated_provenance_receipt",
    "source_record_id",
    "extraction_method",
    "text_reliability",
    "derivation_lineage",
  ]);
  assert.deepEqual(candidates[2].reasons, [
    "provenance_receipt_unassessed",
    "extraction_method_missing",
    "text_reliability_missing",
    "source_record_id_missing",
    "derivation_lineage_missing",
  ]);
  assert.equal(candidates[1].plan.mode, "preview_only");

  const filteredResponse = await call(env, post({
    mode: "recovery",
    source: "alpha",
    limit: 10,
  }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(filteredResponse.status, 200, await filteredResponse.clone().text());
  const filtered = await filteredResponse.json();
  assert.equal(filtered.source_filter, "alpha");
  assert.equal(filtered.total, 1);
  assert.deepEqual(filtered.candidates.map((candidate) => candidate.source_id), ["alpha"]);

  const serialized = JSON.stringify({ pages, filtered });
  assert.doesNotMatch(
    serialized,
    /Invented alpha|Invented beta|Invented orphan|alpha:two|private-cursor|private-root|secret-account|private provider failure/i,
  );
  for (const forbidden of ["title", "uri", "doc_uid", "raw_source_id", "provider_record_id"]) {
    assert.equal(serialized.includes(`\"${forbidden}\"`), false, `${forbidden} must not cross the recovery boundary`);
  }

  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changesBefore);
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
});

test("source inventory refuses mixed snapshots and owner selection", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env } = d1Env(db);
  const first = await (await call(env, post({ limit: 1 }, { "X-Admin-Key": "test-admin-key" }))).json();

  const oldContractResponse = await call(env, post({
    limit: 1,
    cursor: cursorWithVersion(first.cursor, 2),
  }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(oldContractResponse.status, 400);
  assert.match(await oldContractResponse.text(), /cursor is not valid/);

  db.prepare(
    `INSERT INTO sources (name,kind,status,created_at,document_count)
     VALUES ('gamma','upload','pending','2026-09-10T00:00:00.000Z',0)`,
  ).run();
  const changedResponse = await call(env, post({ limit: 1, cursor: first.cursor }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(changedResponse.status, 409);
  assert.equal((await changedResponse.json()).code, "source_inventory_changed");

  const recoveryFirst = await (await call(env, post({
    mode: "recovery",
    limit: 1,
  }, { "X-Admin-Key": "test-admin-key" }))).json();
  db.prepare(
    `UPDATE documents
        SET text_source=CASE doc_uid
          WHEN 'alpha:two' THEN 'ocr'
          WHEN 'beta:one' THEN 'ocr_partial'
          ELSE text_source
        END
      WHERE doc_uid IN ('alpha:two','beta:one')`,
  ).run();
  const changedRecovery = await call(env, post({
    mode: "recovery",
    limit: 1,
    cursor: recoveryFirst.cursor,
  }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(changedRecovery.status, 409);
  assert.equal((await changedRecovery.json()).code, "source_inventory_changed");

  const ownerSelector = await call(env, post({ owner_id: "somebody-else" }, { "X-Admin-Key": "test-admin-key" }));
  assert.equal(ownerSelector.status, 400, "the caller cannot select another owner or database");
  assert.doesNotMatch(await ownerSelector.text(), /alpha|beta|orphan|gamma/);

  const otherDb = migratedDb("other-owner");
  otherDb.prepare(
    `INSERT INTO sources (name,kind,status,created_at,document_count)
     VALUES ('zeta','upload','pending','2026-09-10T00:00:00.000Z',0)`,
  ).run();
  const { env: otherEnv } = d1Env(otherDb, "other-owner");
  const other = await (await call(otherEnv, post({}, { "X-Admin-Key": "test-admin-key" }))).json();
  assert.deepEqual(other.sources.map((row) => row.source_id), ["zeta"]);
  assert.doesNotMatch(JSON.stringify(other), /alpha|beta|orphan|gamma/);
});

/**
 * Replace the store boundary with one that refuses the source statements.
 *
 * Only the two whole-corpus statements fail; the marker read and every other
 * prepare still works, so the route reaches the same catch it reaches in the
 * field instead of failing earlier for an unrelated reason.
 */
function refusingEnv(db, error) {
  const { env } = d1Env(db);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB = {
    prepare(sql) {
      if (/live_documents AS MATERIALIZED/.test(sql)) throw error;
      return prepare(sql);
    },
    async batch() { throw new Error("source inventory must never execute a write batch"); },
  };
  return env;
}

/** Collect the route's own warnings instead of letting them reach the runner. */
async function withCapturedWarnings(run) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try { return { value: await run(), warnings }; } finally { console.warn = original; }
}

test("a refused inventory names its cause without carrying the statement or the corpus", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const failure = new RangeError(
    "D1_ERROR: query exceeded the memory limit while reading 'SELECT d.meta FROM documents'"
    + " for \"SYNTHETIC_PRIVATE_DOCUMENT secret-account@example.invalid\"\nstack frame omitted",
  );
  failure.code = "d1_resource_exhausted";

  const { value: [inventory, recovery], warnings } = await withCapturedWarnings(async () => {
    const env = refusingEnv(db, failure);
    return [
      await call(env, post({ limit: 1 }, { "X-Admin-Key": "test-admin-key" })),
      await call(env, post({ mode: "recovery", limit: 1 }, { "X-Admin-Key": "test-admin-key" })),
    ];
  });

  assert.equal(inventory.status, 503);
  const inventoryBody = await inventory.json();
  assert.equal(inventoryBody.code, "source_inventory_unavailable");
  assert.equal(inventoryBody.detail.error_class, "RangeError");
  assert.equal(inventoryBody.detail.failure_code, "d1_resource_exhausted");
  assert.equal(inventoryBody.detail.redacted, true);
  assert.match(inventoryBody.detail.reason, /query exceeded the memory limit/);
  assert.ok(inventoryBody.detail.reason.length <= 160);

  assert.equal(recovery.status, 503);
  const recoveryBody = await recovery.json();
  assert.equal(recoveryBody.code, "source_inventory_unavailable");
  assert.equal(recoveryBody.detail.error_class, "RangeError");

  const serialized = JSON.stringify({ inventoryBody, recoveryBody });
  for (const forbidden of [
    "SELECT", "documents", "d.meta", "SYNTHETIC_PRIVATE_DOCUMENT", "secret-account", "stack frame",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `the detail must not carry ${forbidden}`);
  }
  assert.equal(warnings.length, 2, "each refusal is recorded once for the owner's logs");
  for (const warning of warnings) {
    assert.match(warning, /^\[source-inventory\] .* refused: RangeError \(d1_resource_exhausted\): /);
    assert.doesNotMatch(warning, /SELECT|SYNTHETIC_PRIVATE_DOCUMENT|secret-account/);
  }
});

test("the too-large and changed refusals keep their codes while gaining a detail", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);

  const oversized = new Error("source inventory exceeds the safe row limit");
  oversized.code = "source_inventory_too_large";
  const { value: tooLarge } = await withCapturedWarnings(
    () => call(refusingEnv(db, oversized), post({}, { "X-Admin-Key": "test-admin-key" })),
  );
  assert.equal(tooLarge.status, 503);
  const tooLargeBody = await tooLarge.json();
  assert.equal(tooLargeBody.code, "source_inventory_too_large");
  assert.equal(tooLargeBody.detail.failure_code, "source_inventory_too_large");

  const changed = new Error("source recovery inventory changed during the read");
  changed.code = "source_recovery_changed";
  const { value: changedResponse } = await withCapturedWarnings(
    () => call(refusingEnv(db, changed), post({
      mode: "recovery",
      limit: 1,
    }, { "X-Admin-Key": "test-admin-key" })),
  );
  assert.equal(changedResponse.status, 409);
  const changedBody = await changedResponse.json();
  assert.equal(changedBody.code, "source_inventory_changed");
  assert.equal(changedBody.detail.failure_code, "source_recovery_changed");

  const { value: anonymous } = await withCapturedWarnings(
    () => call(refusingEnv(db, oversized), post()),
  );
  assert.equal(anonymous.status, 401, "a refused statement never reaches an unauthorized caller");
  assert.equal("detail" in await anonymous.json(), false);
});

test("an unnamed store failure still returns a usable, bounded detail", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const failure = new Error(`${"private-".repeat(60)}detail`);
  failure.name = "not a valid class";
  failure.code = "NOT_A_VALID_CODE";
  const { value: response } = await withCapturedWarnings(
    () => call(refusingEnv(db, failure), post({}, { "X-Admin-Key": "test-admin-key" })),
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.detail.error_class, "Error", "an unusable class falls back to the generic one");
  assert.equal(body.detail.failure_code, null, "an unusable code is dropped rather than echoed");
  assert.equal(body.detail.reason.length, 160, "the reason is truncated, not omitted");

  const empty = new Error("");
  const { value: emptyResponse } = await withCapturedWarnings(
    () => call(refusingEnv(db, empty), post({}, { "X-Admin-Key": "test-admin-key" })),
  );
  assert.equal((await emptyResponse.json()).detail.reason, null);
});

// Exercise the real receipt route, SQLite rollup, daily status, and public count.
test("mixed accepted and refused refresh advances success while failures and missing history remain distinct", async () => {
  const { sourceFreshnessCounts, freshnessReport } = await import("../src/lib/store-d1.js");
  const { dailyFreshnessRows, localReceiptCoverage } = await import("../../brain.mjs");
  const refusedFiles = Array.from({ length: 228 }, (_, index) => ({
    path: `unsupported-${String(index).padStart(3, "0")}.blob`, reason: "unsupported format",
  }));
  const measured = localReceiptCoverage({ created: 9, updated: 22, refused: 0 }, refusedFiles);
  assert.equal(measured.docsRefused, 228, "the real local receipt classifier reached every invented file");
  const excluded = localReceiptCoverage({}, Array.from({ length: 3 }, (_, index) => ({
    path: `excluded-${index}.txt`, adjudication: "source_policy", coverage_gap: false,
  })));
  assert.equal(excluded.adjudicatedSkips, 3);
  assert.equal(excluded.coverageGaps, 0, "policy decisions retain their deletion-safety classification");
  const now = Date.parse("2026-10-07T12:00:00.000Z");
  const before = "2026-10-06T12:00:00.000Z";
  const after = "2026-10-07T11:00:00.000Z";
  for (const shape of [
    { name: "clean", refused: 0, failed: 0, outcome: "completed", advances: true },
    { name: "unsupported", refused: measured.docsRefused, failed: 0, outcome: "partial", advances: true },
    { name: "policy-excluded", refused: excluded.docsRefused, failed: 0, outcome: "partial", advances: true },
    { name: "transient", refused: 228, failed: 1, outcome: "failed", advances: false },
  ]) {
    const db = migratedDb("freshness-fixture");
    const { env, seen } = d1Env(db);
    // Only this route test supplies writes; ordinary inventory tests stay read-only.
    env.DB.prepare = (sql) => {
      const shape = (args = []) => ({
        bind: (...values) => shape(values),
        all: async () => ({ results: db.prepare(sql).all(...args) }),
        first: async () => db.prepare(sql).get(...args) ?? null,
        run: async () => { seen.runs++; return db.prepare(sql).run(...args); },
      });
      return shape();
    };
    env.DB.batch = async (statements) => { seen.batches++; return Promise.all(statements.map((s) => s.run())); };
    const send = async (run_id, completed_at, refused, failed) => {
      const response = await call(env, new Request(`${ORIGIN}/api/admin/brain/source-receipt`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": "test-admin-key" },
        body: JSON.stringify({ source: "folder", kind: "upload", status: "ready", run_id,
          started_at: completed_at, completed_at, walk_complete: true, complete_sweep: true,
          files_seen: 31 + refused + failed, docs_added: 9, docs_updated: 22,
          docs_unchanged: 0, docs_refused: refused, docs_failed: failed }),
      }));
      assert.equal(response.status, 200);
    };
    await send("prior", before, 0, 0);
    db.prepare("UPDATE sources SET expected_refresh_seconds=86400 WHERE name='folder'").run();
    await send("latest", after, shape.refused, shape.failed);
    assert.ok(seen.batches >= 2 && seen.runs > 0, "both receipt decisions reached durable writes");
    const inventory = await sourceInventory(env, { now });
    assert.equal(inventory.rows.length, 1);
    const source = inventory.rows[0];
    assert.equal(source.receipt.latest_run.outcome, shape.outcome, shape.name);
    assert.equal(source.receipt.last_successful_run_at, shape.advances ? after : before, shape.name);
    assert.equal(source.receipt.latest_run.docs_refused, shape.refused);
    assert.equal(source.receipt.complete_history_through, shape.refused ? before : after);
    const counts = await sourceFreshnessCounts(env, { now });
    assert.equal(counts.total, 1);
    assert.equal(counts.stale, shape.advances ? 0 : 1, shape.name);
    const detailed = await freshnessReport(env, { now });
    assert.equal(detailed.sources[0].state, shape.advances ? "ok" : "broken");
    const [daily] = dailyFreshnessRows({ sources: [{ key: "folder", source_names: ["folder"] }] },
      { sources: [{ ...source, name: "folder" }] });
    assert.equal(daily.last_run_outcome, shape.outcome);
    assert.equal(daily.docs_refused, shape.refused);
    assert.equal(daily.current_state, shape.advances ? "ok" : "broken");
    db.close();
  }
  const [missing] = dailyFreshnessRows({ sources: [{ key: "folder" }] }, { sources: [] });
  assert.equal(missing.last_run_outcome, "missing_history");
  assert.equal(missing.current_state, "unknown");
});

for (const arm of [
  {name:'accepted-control', added:1, refused:2, failed:0, advances:true},
  {name:'verified-unchanged-control', added:0, unchanged:3, refused:0, failed:0, advances:true},
  {name:'all-refused', added:0, refused:3, failed:0, advances:false},
  {name:'empty-measured', added:0, refused:0, failed:0, advances:false},
  {name:'real-failure-control', added:1, refused:0, failed:1, advances:false},
]) {
  test(`BOUNDARY freshness ${arm.name}`, async () => {
    const db=migratedDb('boundary-fixture');
    try {
      const {env,seen}=d1Env(db);
      env.DB.prepare=(sql)=>{
        const bound=(args=[])=>({bind:(...values)=>bound(values),
          all:async()=>({results:db.prepare(sql).all(...args)}),
          first:async()=>db.prepare(sql).get(...args)??null,
          run:async()=>{seen.runs++;return db.prepare(sql).run(...args);}});
        return bound();
      };
      env.DB.batch=async(statements)=>{seen.batches++;return Promise.all(statements.map(s=>s.run()));};
      const before='2026-10-06T12:00:00.000Z';
      const after='2026-10-07T11:00:00.000Z';
      for (const [id,at,counts] of [['prior',before,{added:1,refused:0,failed:0}],['latest',after,arm]]) {
        const response=await call(env,new Request(`${ORIGIN}/api/admin/brain/source-receipt`,{
          method:'POST',headers:{'Content-Type':'application/json','X-Admin-Key':env.ADMIN_KEY},
          body:JSON.stringify({source:'folder',kind:'upload',status:'ready',run_id:id,
            started_at:at,completed_at:at,walk_complete:true,complete_sweep:true,
            files_seen:counts.added+(counts.unchanged||0)+counts.refused+counts.failed,
            docs_added:counts.added,docs_updated:0,docs_unchanged:counts.unchanged||0,
            docs_refused:counts.refused,docs_failed:counts.failed})}));
        assert.equal(response.status,200);
      }
      assert.equal(seen.batches,2,'both decisions reached the real receipt writes');
      assert.ok(seen.runs>0);
      const inventory=await sourceInventory(env,{now:Date.parse('2026-10-07T12:00:00.000Z')});
      assert.equal(inventory.rows.length,1);
      const source = inventory.rows[0];
      const receipt=source.receipt;
      console.log(JSON.stringify({probe:arm.name,batches:seen.batches,outcome:receipt.latest_run.outcome,advanced:receipt.last_successful_run_at===after}));
      assert.equal(receipt.last_successful_run_at,arm.advances?after:before,
        'zero accepted/unchanged documents must not advance success');
      const quietFolder = arm.name === 'empty-measured';
      assert.equal(receipt.last_ingest_receipt_at, arm.advances || quietFolder ? after : before,
        'a completed quiet folder advances its check, while accepted-work history stays unchanged');
      assert.equal(receipt.last_check_at, arm.advances || quietFolder ? after : before);
      assert.equal(receipt.latest_run.outcome, arm.failed ? 'failed' : arm.advances
        ? (arm.refused ? 'partial' : 'completed') : arm.refused ? 'refused' : 'empty');
      assert.equal(receipt.latest_run.docs_added, arm.added);
      assert.equal(receipt.latest_run.docs_unchanged, arm.unchanged || 0);
      if (!arm.advances) {
        assert.equal(source.freshness.coverage.history.state, quietFolder ? 'complete' : 'needs_attention',
          'a quiet check preserves the prior complete sweep without creating a new one');
        assert.equal(source.freshness.coverage.counts.accepted, arm.added + (arm.unchanged || 0));
      }
      assert.equal(receipt.complete_history_through, arm.advances && !arm.refused ? after : before);
      const { sourceFreshnessCounts, freshnessReport } = await import('../src/lib/store-d1.js');
      const { dailyFreshnessRows } = await import('../../brain.mjs');
      db.prepare("UPDATE sources SET expected_refresh_seconds=86400 WHERE name='folder'").run();
      const counts = await sourceFreshnessCounts(env, { now: Date.parse('2026-10-07T12:00:00.000Z') });
      assert.equal(counts.total, 1, 'public freshness reached the registered source');
      assert.equal(counts.stale, arm.advances || quietFolder ? 0 : 1);
      const detail = await freshnessReport(env, { now: Date.parse('2026-10-07T12:00:00.000Z') });
      assert.equal(detail.sources[0].state, arm.failed ? 'broken' : arm.advances || quietFolder ? 'ok' : 'review');
      const daily = dailyFreshnessRows({ sources: [{ key: 'folder' }] },
        { sources: [source], as_of: '2026-10-07T12:00:00.000Z' });
      assert.equal(daily.length, 1);
      assert.equal(daily[0].last_run_outcome, quietFolder ? 'no_change' : receipt.latest_run.outcome);
      assert.equal(daily[0].current_state, arm.failed ? 'broken' : quietFolder ? 'checked' : arm.advances ? 'manual' : 'review');
    } finally {db.close();}
  });
}

test("bounded inventory transport reaches indexed pages and matches the complete control", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  const response = await call(env, post({ mode: "bounded", limit: 2 }, { "X-Admin-Key": env.ADMIN_KEY }));
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.kind, "source_inventory_scan");
  assert.equal(page.scan.scanned, 2);
  assert.equal(page.truncated, true);
  assert.ok(seen.prepared.some((sql) => sql.includes("inventory_document_page AS MATERIALIZED")), "bounded decision reached");
  assert.equal(seen.runs, 0);
  db.close();
});

test("bounded transport and CLI preserve exact family counts across pages and detect mutation", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const { sourceInventorySlice } = await import("../src/lib/store-d1.js");
  const db = migratedDb();
  await addInventoryFixture(db);
  // An assessed family member on a later page must not count a second family.
  db.exec(`INSERT INTO documents (doc_uid,source,source_id,title,ingested_at,content_hash,meta,
    text_source,text_reliable,provenance_receipt_version,provenance_receipt_status,
    provenance_receipt_reason,provenance_receipt_digest)
    SELECT 'alpha:two#part2',source,source_id||'#part2',title,ingested_at,content_hash,meta,text_source,
    text_reliable,provenance_receipt_version,provenance_receipt_status,provenance_receipt_reason,
    provenance_receipt_digest FROM documents WHERE doc_uid='alpha:two'`);
  const { env } = d1Env(db);
  let reached = 0; const progress = [];
  const request = async (body) => { reached++; return call(env, post({ ...body, limit: 2 }, { "X-Admin-Key": env.ADMIN_KEY })); };
  const result = await collectSourceInventoryPages(request, { bounded: true, onProgress: (p) => progress.push(p) });
  const control = await sourceInventorySlice(env, { now: Date.parse(result.as_of), documentPage: { after: 0, limit: 5000 } });
  assert.deepEqual(result.sources, control.rows);
  assert.equal(result.sources.find((row) => row.name === "alpha").storage.logical_documents, 2);
  assert.equal(result.sources.find((row) => row.name === "alpha").storage.physical_documents, 3);
  assert.equal(reached, 3, "every work page reached the real Worker");
  assert.equal(progress.at(-1).scanned, 5);
  assert.doesNotMatch(JSON.stringify(result), /hmac-sha256|alpha:two|part2/);
  const first = await (await request({ mode: "bounded" })).json();
  db.exec("UPDATE documents SET text_reliable=0 WHERE doc_uid='alpha:one'");
  const changed = await request({ mode: "bounded", cursor: first.cursor });
  assert.equal(changed.status, 409, "same-count mutation refuses the next page");
  assert.equal(reached, 5, "mutation decision reached after the green control");
  db.close();
});

test("large fake D1 rejects whole-corpus JSON work but executes indexed bounded pages", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const { sourceInventorySql } = await import("../src/lib/store-d1.js");
  const db = migratedDb();
  db.exec(`INSERT INTO sources (name,kind,status,created_at) VALUES ('archive','drive','ready','2026-01-01');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200001)
    INSERT INTO documents (doc_uid,source,source_id,title,ingested_at,content_hash,meta)
      SELECT 'archive:'||i,'archive',CAST(i AS TEXT),'Synthetic',1,'fixture','{}' FROM n`);
  const { env, seen } = d1Env(db);
  const prepare = env.DB.prepare;
  let decision = 0, rejected = 0, bounded = 0;
  env.DB.prepare = (sql) => {
    if (sql.includes("live_documents AS MATERIALIZED")) {
      decision++;
      if (!sql.includes("inventory_document_page AS MATERIALIZED")) {
        rejected++;
        throw new Error("D1_ERROR: D1 DB exceeded its CPU time limit and was reset");
      }
      bounded++;
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(10001, 0, 5000, 0, 0);
      assert.ok(plan.some((row) => /SEARCH documents USING INTEGER PRIMARY KEY \(rowid>\?\)/.test(row.detail)), "document range uses the rowid B-tree");
      assert.ok(plan.some((row) => /SEARCH chunks USING INDEX idx_chunks_doc/.test(row.detail)), "chunks use document index seeks");
    }
    return prepare(sql);
  };
  assert.throws(() => env.DB.prepare(sourceInventorySql()), /CPU time limit/);
  assert.equal(rejected, 1, "whole-corpus mutation reached CPU refusal");
  let requests = 0;
  const result = await collectSourceInventoryPages(async (body) => {
    requests++;
    return call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY }));
  }, { bounded: true });
  assert.equal(result.sources[0].storage.physical_documents, 200001);
  assert.equal(result.sources[0].storage.logical_documents, 200001);
  assert.equal(requests, 41);
  assert.equal(bounded, 41);
  assert.equal(decision, 42, "control and every page reached the CPU decision");
  assert.equal(seen.runs, 0);
  assert.equal(seen.batches, 0);
  db.close();
});

test("daily freshness reads receipts without visiting corpus rows", async () => {
  const db = migratedDb();
  await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  const prepare = env.DB.prepare; const documentBounds = [];
  env.DB.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes("live_documents AS MATERIALIZED")) return statement;
    return { ...statement, bind: (...args) => {
      documentBounds.push(args[2]); return statement.bind(...args);
    } };
  };
  const response = await call(env, post({ mode: "freshness" }, { "X-Admin-Key": env.ADMIN_KEY }));
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.kind, "source_freshness");
  assert.ok(receipt.sources.every(row => row.source_id === row.name && typeof row.registered === "boolean" &&
    Object.hasOwn(row.receipt, "registered_at") && Object.hasOwn(row, "connector")),
  "the actual read-only route retained registry identity evidence");
  assert.equal(receipt.sources.length, 2, "both registered source decisions reached");
  assert.equal(receipt.sources.find((row) => row.name === "alpha").receipt.latest_run.outcome, "completed");
  assert.equal(receipt.sources.find((row) => row.name === "beta").receipt.latest_run.outcome, "failed");
  assert.deepEqual(receipt.sources.find(row => row.name === "beta").last_failure, SAFE_GMAIL_FAILURE);
  assert.ok(seen.prepared.some((sql) => /inventory_document_page AS MATERIALIZED/.test(sql)), "bounded reader reached");
  assert.ok(receipt.sources.every((row) => !('storage' in row)), "receipt-only mode cannot misrepresent zero storage");
  assert.deepEqual(documentBounds, [0], "the actual SQL bind visits zero corpus rows");
  assert.equal(seen.runs, 0);
  db.close();
});

test("update compares registry identity carried by the real freshness route", async t => {
  const { captureUpdateSelfcheck, compareUpdateSelfcheck, sourceSelfcheckRows } =
    await import("../../operations/update-selfcheck.mjs");
  const db = migratedDb();
  t.after(() => db.close());
  await addInventoryFixture(db);
  const { env } = d1Env(db);
  const snapshot = async () => {
    const response = await call(env, post({ mode: "freshness" }, { "X-Admin-Key": env.ADMIN_KEY }));
    assert.equal(response.status, 200);
    const body = await response.json();
    return captureUpdateSelfcheck({
      bank: () => [], secrets: () => [], sources: () => sourceSelfcheckRows(body, () => null),
      daily: () => ({ present: false }), claude: () => ({ present: false }),
    });
  };
  const original = await snapshot();
  const cases = [
    ["connector kind", "kind", "local"],
    ["new registration", "created_at", "2026-01-02T00:00:00Z"],
  ];
  let seed = 0x78074658;
  while (cases.length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const [[label, column, value]] = cases.splice(seed % cases.length, 1);
    await t.test(label, async () => {
      assert.equal(compareUpdateSelfcheck(original, await snapshot()).status, "passed");
      db.exec("SAVEPOINT synthetic_source_change");
      try {
        db.prepare(`UPDATE sources SET ${column} = ? WHERE name = 'alpha'`).run(value);
        const after = await snapshot();
        assert.equal(after.sources.value.length, original.sources.value.length);
        assert.equal(after.sources.value.filter(row => row.ok).length, 1, "the completed run reached identity comparison");
        const report = compareUpdateSelfcheck(original, after);
        assert.equal(report.checks.find(row => row.category === "sources").code, "UPDATE_SELFCHECK_SOURCES_CHANGED");
        assert.doesNotMatch(JSON.stringify(report), /alpha|beta/);
      } finally {
        db.exec("ROLLBACK TO synthetic_source_change; RELEASE synthetic_source_change");
      }
    });
  }
});

test("bounded inventory shrinks dense pages and refuses a receipt-only mutation", async () => {
  const { sourceInventoryScanPage } = await import("../src/lib/source-inventory-scan.js");
  const db = migratedDb(); await addInventoryFixture(db);
  const { env } = d1Env(db); const prepare = env.DB.prepare;
  let limits = [];
  env.DB.prepare = (sql) => {
    if (sql.includes("LIMIT 50001")) return { bind: (_after, limit) => ({ first: async () => {
      limits.push(limit); return { n: limit > 2 ? 50001 : 2 };
    } }) };
    return prepare(sql);
  };
  const page = await sourceInventoryScanPage(env, { limit: 4, now: Date.parse("2026-10-01T00:00:00Z") });
  assert.deepEqual(limits, [4, 2], "the chunk budget decision reduced the page");
  assert.equal(page.scan.scanned, 2);
  assert.equal(page.scan.limit, 2);
  const before = db.prepare("SELECT source_original_retrieval_generation AS n FROM install_state").get().n;
  db.exec("UPDATE sync_runs SET docs_added=7 WHERE source='alpha'");
  assert.equal(db.prepare("SELECT source_original_retrieval_generation AS n FROM install_state").get().n, before,
    "this mutation must exercise the receipt fence independently of the document fence");
  await assert.rejects(() => sourceInventoryScanPage(env, { after: page.scan.through, snapshot: page.snapshot }),
    { code: "source_inventory_changed" });
  assert.equal(limits.length, 2, "changed receipt refused before another document scan");
  db.close();
});

// Frozen base handler exercises the actual old request parser during updates.
async function baseInventoryHandler() {
  const source = readFileSync(join(HERE, "fixtures/source-inventory-v3-api.txt"), "utf8")
    .replace(/from "\.\/([^"\n]+)"/g, (_, name) => `from "${new URL(`../src/lib/${name}`, import.meta.url).href}"`);
  return (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).handleSourceInventoryApi;
}

test("R1 new collector negotiates with the real base Worker parser", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const handler = await baseInventoryHandler();
  const db = migratedDb(); await addInventoryFixture(db);
  const { env } = d1Env(db); const requests = [];
  const request = (body) => { requests.push(body); return handler(env, post(body, { "X-Admin-Key": env.ADMIN_KEY })); };
  const control = await collectSourceInventoryPages(request);
  assert.equal(control.total, 3);
  requests.length = 0;
  const actual = await collectSourceInventoryPages(request, { bounded: true });
  assert.deepEqual(actual.sources, control.sources);
  assert.deepEqual(requests, [{ mode: "bounded", limit: 5000 }, { limit: 250 }], "unsupported mode decision reached exactly once");
  db.close();
});

test("R2 historical receipts are work pages, never a lifetime inventory limit", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const db = migratedDb(); await addInventoryFixture(db);
  const { env, seen } = d1Env(db); let requests = 0;
  const request = (body) => { requests++; return call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY })); };
  const control = await collectSourceInventoryPages(request, { bounded: true });
  assert.equal(control.sources.find(r => r.name === "alpha").receipt.latest_run.outcome, "completed");
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<65537)
    INSERT INTO source_events (source_name,event,at) SELECT 'alpha','schedule','2026-09-01' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<65537)
    INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at,error)
      SELECT 'old-'||i,'alpha','manual',i,i,'synthetic failure' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<65537)
    INSERT INTO custom_api_jobs (job_id,source,fetched_at,status,next_slice,total_slices,job_hash,response_hashes_json,stats_json,created_at,verified_at)
      SELECT 'job-'||i,'archive','2026-01-01','verified',0,0,printf('%064d',0),'{}','{}','2026-01-01','2026-01-01' FROM n`);
  requests = 0;
  const actual = await collectSourceInventoryPages(request, { bounded: true });
  assert.equal(actual.sources.find(r => r.name === "alpha").receipt.last_successful_run_at,
    control.sources.find(r => r.name === "alpha").receipt.last_successful_run_at);
  assert.ok(requests > 1, "historical receipts reached continuation decisions");
  assert.equal(seen.runs + seen.batches, 0, "paging history is read-only");
  db.close();
});

test("R3 bounded mode preserves the schema-44 small inventory compatibility path", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const db = migratedDb("schema44", { throughMigration: 44 }); await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  const request = body => call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY }));
  const control = await collectSourceInventoryPages(request);
  assert.equal(control.total, 3);
  const actual = await collectSourceInventoryPages(request, { bounded: true });
  assert.deepEqual(actual.sources, control.sources);
  assert.ok(seen.prepared.some(sql => sql.includes("source_original_retrieval_generation")), "missing-fence decision reached");
  const freshness = await request({ mode: "freshness" });
  assert.equal(freshness.status, 200);
  assert.equal((await freshness.json()).sources.length, 2);
  db.close();
});

test("R4 legacy inventory refuses excess work before the per-request D1 quota", async () => {
  const db = migratedDb(); await addInventoryFixture(db);
  const { env } = d1Env(db); const prepare = env.DB.prepare;
  let statements = 0, quotaRefusals = 0;
  env.DB.prepare = sql => {
    if (++statements > 1000) { quotaRefusals++; throw new Error("D1 request query quota exceeded"); }
    return prepare(sql);
  };
  const control = await call(env, post({}, { "X-Admin-Key": env.ADMIN_KEY }));
  assert.equal(control.status, 200);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<315001)
    INSERT INTO documents (doc_uid,source,source_id,title,ingested_at,content_hash,deleted_at)
      SELECT 'archive:'||i,'archive',CAST(i AS TEXT),'Synthetic',1,'fixture',1 FROM n`);
  statements = 0;
  const response = await call(env, post({}, { "X-Admin-Key": env.ADMIN_KEY }));
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.code, "source_inventory_upgrade_required");
  assert.ok(statements > 0 && statements < 100, "legacy work decision reached within one bounded page");
  assert.equal(quotaRefusals, 0);
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  let requests = 0, peak = 0;
  const bounded = await collectSourceInventoryPages(async body => {
    statements = 0; requests++;
    const response = await call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY }));
    peak = Math.max(peak, statements);
    return response;
  }, { bounded: true });
  assert.equal(bounded.sources.find(row => row.name === "alpha").storage.physical_documents, 2);
  assert.equal(requests, 64, "the same large corpus completes over separate bounded requests");
  assert.ok(peak < 30); assert.equal(quotaRefusals, 0);
  db.close();
});


test("R1 negotiation never downgrades an auth, outage, snapshot, or generic request failure", async () => {
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const statuses = [400, 401, 403, 409, 503];
  for (const status of statuses) {
    let reached = 0;
    await assert.rejects(() => collectSourceInventoryPages(async () => {
      reached++;
      return Response.json({ error: "unavailable" }, { status });
    }, { bounded: true }));
    assert.equal(reached, 1, "failed response reached the downgrade decision without a fallback request");
  }
});

test("R1 mixed-version daily run executes eligible work with unknown freshness", async () => {
  const { readSourceFreshness } = await import("../../brain.mjs");
  const { runDailyRefresh } = await import("../../operations/daily-refresh-run.mjs");
  const base = await baseInventoryHandler();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "daily-inventory-")));
  const manifest = join(root, "brain.manifest.json");
  const keyFile = join(root, "admin-key");
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "brain.invalid" } }));
  writeFileSync(keyFile, "test-admin-key", { mode: 0o600 });
  try {
    const outcomes = [];
    for (const oldWorker of [false, true]) {
      const db = migratedDb(); await addInventoryFixture(db);
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
        INSERT INTO source_events (source_name,event,at) SELECT 'alpha','schedule','2026-09-01' FROM n`);
      const { env } = d1Env(db);
      let requests = 0, legs = 0, locks = 0;
      const result = await runDailyRefresh({
        plan: { ready: true, enabled: true, identity: { id: "fixture" }, max_runtime_minutes: 45,
          sources: [
            { key: "alpha", class: "machine-pull", owner: "daily-task", status: "ready", run_key: "drive", source_names: ["alpha"] },
            { key: "held", class: "machine-pull", owner: "daily-task", status: "skipped", run_key: "held" },
          ] },
        acquireLock: () => ({ assertOwned: () => { locks++; return true; }, release: () => {} }),
        readFreshness: async () => {
          const inventory = await readSourceFreshness(manifest, {
            resolveAdminKey: () => readFileSync(keyFile, "utf8"),
            fetchImpl: async (url, init) => {
              requests++;
              return (oldWorker ? base : (env, request) => call(env, request))(env, new Request(url, init));
            },
          });
          return Object.fromEntries(inventory.sources.map(row => [row.name, { last_successful_run_at: row.receipt.last_successful_run_at }]));
        },
        runSource: async source => {
          legs++; assert.equal(source.key, "alpha");
          db.exec("UPDATE sync_runs SET finished_at=finished_at+60000 WHERE source='alpha'");
          return { status: "complete" };
        },
        writeReceipt: () => {}, now: () => new Date("2026-10-01T00:00:00Z"),
      });
      assert.equal(legs, 1); assert.equal(requests, oldWorker ? 2 : 4); assert.ok(locks > 0);
      const imported = result.sources.find(row => row.source === "alpha");
      assert.equal(result.sources.find(row => row.source === "held").status, "skipped");
      assert.equal(imported.freshness_advanced, !oldWorker);
      if (oldWorker) assert.equal(imported.reason_code, "source_inventory_unavailable");
      outcomes.push(imported.status);
      db.close();
    }
    assert.deepEqual(outcomes, ["complete", "unavailable"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const count of [2, 5001]) {
  for (const evidence of ["accepted", "first accepted", "provider no-change", "unproven empty", "prior success only"]) {
    test(`receipt-page last check: ${count} runs, ${evidence}`, async t => {
      const { sourceFreshnessPage } = await import("../src/lib/source-inventory-scan.js");
      const { createInventoryAccumulator } = await import("../src/lib/source-inventory-merge.js");
      const { dailyFreshnessRows } = await import("../../brain.mjs");
      const db = migratedDb("paged-check");
      t.after(() => db.close());
      const before = Date.parse("2026-10-01T00:00:00.000Z");
      const now = Date.parse("2026-10-02T00:00:00.000Z");
      const priorAccepted = ["accepted", "provider no-change", "prior success only"].includes(evidence);
      const latestAccepted = ["accepted", "first accepted"].includes(evidence);
      const providerComplete = evidence === "provider no-change";
      db.exec("INSERT INTO sources (name,kind,status,created_at) VALUES ('calendar','calendar','ready','2026-01-01')");
      db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?1)
        INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,
          files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,provider_check_complete)
        SELECT 'run-'||i,'calendar','manual',?2-?1+i,CASE WHEN i=?1 THEN ?3 ELSE ?2 END,1,1,
          CASE WHEN i=?1 THEN ?4 ELSE ?5 END,CASE WHEN i=?1 THEN ?4 ELSE ?5 END,
          0,0,0,0,CASE WHEN i=?1 THEN ?6 ELSE 0 END FROM n`)
        .run(count, before, now, Number(latestAccepted), Number(priorAccepted), Number(providerComplete));
      assert.equal(db.prepare("SELECT rowid FROM sync_runs WHERE run_id=?").get(`run-${count}`).rowid, count,
        "the newest run is physically beyond the first page in the large fixture");
      const { env, seen } = d1Env(db);
      const accumulator = createInventoryAccumulator();
      const scanned = [];
      const pageChecks = [];
      let page;
      do {
        page = await sourceFreshnessPage(env, { now, ...(page ? {
          after: page.scan.through, eventsAfter: page.receiptThrough.events,
          runsAfter: page.receiptThrough.runs, snapshot: page.snapshot,
        } : {}) });
        assert.equal(page.rows.length, 1, "each real reader page reached the registered source");
        assert.equal(page.rows[0].receipt.latest_run.provider_check_complete, providerComplete,
          "paging preserves the latest provider completion proof");
        scanned.push(page.scan.receipts.runs);
        pageChecks.push(page.rows[0].receipt.last_check_at);
        accumulator.add({ sources: page.rows, families: page.families, retirements: page.retirements });
        assert.ok(scanned.length <= 2, "the receipt continuation terminates");
      } while (!page.complete);
      assert.deepEqual(scanned, count === 2 ? [2] : [5000, 1], "both receipt-page decisions were reached");
      assert.equal(seen.prepared.filter(sql => sql.includes("source_events_rollup AS")).length, scanned.length);
      assert.equal(seen.runs, 0, "reached inventory reads never request writes");
      assert.equal(seen.batches, 0);
      const iso = value => value === null ? null : new Date(value).toISOString();
      const ingestAt = iso(latestAccepted ? now : priorAccepted ? before : null);
      const checkAt = providerComplete ? iso(now) : ingestAt;
      if (count > 5000) {
        assert.deepEqual(pageChecks, [providerComplete ? iso(now) : priorAccepted ? iso(before) : null,
          providerComplete || latestAccepted ? iso(now) : null], "page-local proof differs from aggregate proof");
      }
      const rows = accumulator.finish();
      assert.equal(rows[0].receipt.last_successful_run_at, ingestAt, "ingest evidence still merges independently");
      const projected = dailyFreshnessRows({ sources: [{ key: "calendar", owner: "daily-task" }] }, {
        as_of: iso(now), sources: rows,
      })[0];
      assert.equal(projected.last_successful_run_at, ingestAt);
      assert.equal(projected.last_check_at, checkAt, "owner last check includes every receipt page");
      assert.equal(rows[0].receipt.last_check_at, checkAt, "inventory and owner status agree, including null proof");
    });
  }
}

for (const throughMigration of [53, 54]) {
  test(`paged inventory retains all cursor binds through schema ${throughMigration} provider-check compatibility`, async t => {
    const { sourceInventorySlice } = await import("../src/lib/store-d1.js");
    const db = migratedDb("paged-proof", { throughMigration });
    t.after(() => db.close());
    const before = Date.parse("2026-10-01T00:00:00.000Z");
    const now = Date.parse("2026-10-02T00:00:00.000Z");
    db.exec(`INSERT INTO sources (name,kind,status,created_at) VALUES ('calendar','calendar','ready','2026-01-01');
      INSERT INTO documents (doc_uid,source,source_id,title,ingested_at,content_hash)
        VALUES ('calendar:first','calendar','first','Synthetic first',1,'first'),
               ('calendar:second','calendar','second','Synthetic second',2,'second');
      INSERT INTO source_events (source_name,event,at) VALUES
        ('calendar','retired','2026-10-01'),('calendar','unretired','2026-10-02')`);
    const insert = db.prepare(`INSERT INTO sync_runs
      (run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,files_seen,
       docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed)
      VALUES (?,'calendar','manual',?,?,1,1,?,?,0,0,0,0)`);
    insert.run("prior", before, before, 1, 1);
    insert.run("quiet", now, now, 0, 0);
    if (throughMigration === 54) db.exec("UPDATE sync_runs SET provider_check_complete=1 WHERE run_id='quiet'");
    const { env, seen } = d1Env(db);
    const result = await sourceInventorySlice(env, {
      now, maxRows: 10, documentPage: { after: 1, limit: 1 }, receiptPage: { events: 1, runs: 1 },
    });
    assert.equal(result.rows.length, 1, "a registered source reached the bounded inventory reader");
    const row = result.rows[0];
    assert.equal(row.storage.physical_documents, 1, "the nonzero document cursor and limit were retained");
    assert.equal(row.receipt.last_successful_run_at, null, "the prior success lies before the run-page cursor");
    assert.equal(row.receipt.latest_run.outcome, "empty");
    assert.equal(row.receipt.latest_run.provider_check_complete, throughMigration === 54);
    assert.equal(row.receipt.last_check_at, throughMigration === 54 ? new Date(now).toISOString() : null);
    assert.deepEqual(result.retirements, [["calendar", 2, null]], "the paged unretirement decision remains intact");
    const attempts = seen.prepared.filter(sql => sql.includes("source_events_rollup AS"));
    assert.equal(attempts.length, throughMigration === 53 ? 2 : 1, "only the missing column triggers one retry");
    assert.ok(attempts.every(sql => sql.includes("inventory_event_page AS MATERIALIZED") &&
      sql.includes("inventory_run_page AS MATERIALIZED")), "every attempt retains bounded receipt pages");
    assert.equal(attempts.some(sql => sql.includes("0 AS provider_check_complete")), throughMigration === 53);
    assert.equal(seen.runs + seen.batches, 0, "the reached inventory path remains read-only");
  });
}

test("R2 receipt pages preserve successful history and retirement while bounding SQL work", async () => {
  const { collectBoundedInventory } = await import("../../operations/source-inventory-pages.mjs");
  const db = migratedDb(); await addInventoryFixture(db);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12001)
    INSERT INTO source_events (source_name,event,at) SELECT 'alpha','schedule','2026-09-01' FROM n;
    INSERT INTO source_events (source_name,event,at) VALUES ('beta','retired','2026-09-04');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12001)
    INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at,error)
      SELECT 'recent-failure-'||i,'alpha','manual',2000000000000+i,2000000000000+i,'fixture failure' FROM n`);
  const { env } = d1Env(db); const prepare = env.DB.prepare;
  let pages = 0, cpuDecisions = 0, cpuRefusals = 0, queryCount = 0, peakQueries = 0;
  env.DB.prepare = sql => {
    peakQueries = Math.max(peakQueries, ++queryCount);
    if (sql.includes("source_events_rollup AS")) {
      cpuDecisions++;
      if (!sql.includes("inventory_event_page AS MATERIALIZED") || !sql.includes("inventory_run_page AS MATERIALIZED")) {
        cpuRefusals++; throw new Error("D1_ERROR: receipt history exceeded its CPU time limit");
      }
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(10001, 0, 0, 0, 0);
      assert.ok(plan.some(row => /SEARCH source_events USING INTEGER PRIMARY KEY/.test(row.detail)));
      assert.ok(plan.some(row => /SEARCH sync_runs USING INTEGER PRIMARY KEY/.test(row.detail)));
      assert.ok(plan.some(row => /SEARCH sync_runs USING (?:COVERING )?INDEX idx_sync_runs_source/.test(row.detail)));
    }
    return prepare(sql);
  };
  const request = body => { pages++; queryCount = 0; return call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY })); };
  const { sourceInventorySql } = await import("../src/lib/store-d1.js");
  assert.throws(() => env.DB.prepare(sourceInventorySql({ bounded: true })), /CPU time limit/);
  assert.equal(cpuRefusals, 1, "the whole-history mutation reached the CPU decision");
  const first = await (await request({ mode: "freshness" })).json();
  assert.equal(first.kind, "source_freshness_scan");
  const result = await collectBoundedInventory(first, request, { now: () => 0 });
  assert.equal(result.kind, "source_freshness");
  assert.equal(result.sources.find(row => row.name === "alpha").receipt.latest_run.outcome, "failed");
  assert.equal(result.sources.find(row => row.name === "alpha").receipt.last_successful_run_at, "2026-09-09T00:01:00.000Z");
  assert.equal(result.sources.find(row => row.name === "beta").freshness.state, "manual");
  assert.equal(pages, 3); assert.equal(cpuDecisions, 4); assert.ok(peakQueries < 30);
  assert.ok(result.sources.every(row => !("storage" in row)));
  db.close();
});


test("R2 retired source coverage agrees with the complete compatibility reader", async () => {
  const { sourceInventorySlice } = await import("../src/lib/store-d1.js");
  const { collectSourceInventoryPages } = await import("../../brain.mjs");
  const db = migratedDb(); await addInventoryFixture(db);
  db.exec("INSERT INTO source_events (source_name,event,at) VALUES ('alpha','retired','2026-09-10')");
  const { env } = d1Env(db); let requests = 0;
  const result = await collectSourceInventoryPages(body => {
    requests++; return call(env, post({ ...body, limit: 2 }, { "X-Admin-Key": env.ADMIN_KEY }));
  }, { bounded: true });
  const control = await sourceInventorySlice(env, { now: Date.parse(result.as_of) });
  assert.equal(requests, 3, "retirement merged after all physical pages");
  assert.equal(result.sources[0].freshness.state, "manual");
  assert.deepEqual(result.sources, control.rows);
  db.close();
});


// Setup's last check reads this list while the first load still writes. A record
// that arrives inside the FIRST page makes the Worker itself refuse that page.
for (const arm of ["one record arrives", "records keep arriving", "nothing arrives"]) {
  test(`the owner's command and the first page of a list: ${arm}`, async t => {
    const { cmdSources } = await import("../../brain.mjs");
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "source-list-changed-")));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const manifest = join(home, "brain.manifest.json");
    writeFileSync(manifest, JSON.stringify({ brain: { domain: "brain.invalid" } }));
    const db = migratedDb(); await addInventoryFixture(db);
    t.after(() => db.close());
    const { env } = d1Env(db), prepare = env.DB.prepare;
    let arrived = 0;
    env.DB.prepare = sql => {
      // This statement runs between the two marks that fence one page.
      if (sql.includes("LIMIT 50001") && (arm === "records keep arriving" || (arm === "one record arrives" && !arrived))) {
        db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash)
          VALUES (?,'alpha',?,'Synthetic arrival',1,'arrival')`).run(`alpha:arrival-${++arrived}`, `arrival-${arrived}`);
      }
      return prepare(sql);
    };
    const answers = [], waits = [];
    const outcome = await cmdSources(manifest, { flags: { json: true }, silent: true, resolveAdminKey: () => env.ADMIN_KEY,
      sourceInventorySleep: async ms => { waits.push(ms); },
      fetchImpl: async (url, init) => {
        const response = await call(env, post(init.body, { "X-Admin-Key": env.ADMIN_KEY }));
        answers.push(response.ok ? "list" : (await response.clone().json()).code);
        return response;
      },
    }).then(value => ({ value }), error => ({ error }));
    if (arm === "records keep arriving") {
      assert.deepEqual(answers, Array(4).fill("source_inventory_changed"));
      assert.deepEqual(waits, [250, 500, 1000]);
      const { code, diagnostic } = outcome.error.payload.error;
      assert.equal(code, "source_inventory_changed");
      assert.equal(diagnostic.failure_class, "changed");
      assert.equal(diagnostic.retry_exhausted, true);
      return;
    }
    assert.ifError(outcome.error);
    assert.deepEqual(answers, arm === "nothing arrives" ? ["list"] : ["source_inventory_changed", "list"]);
    assert.deepEqual(waits, arm === "nothing arrives" ? [] : [250]);
    assert.equal(outcome.value.complete, true);
    assert.equal(arrived, arm === "nothing arrives" ? 0 : 1);
  });
}

test("R2 event append fences a historical run completion between work pages", async () => {
  const outcomes = [];
  for (const mutate of [false, true]) {
    const db = migratedDb(); await addInventoryFixture(db);
    const { env, seen } = d1Env(db);
    const first = await (await call(env, post({ mode: "bounded", limit: 2 }, { "X-Admin-Key": env.ADMIN_KEY }))).json();
    assert.equal(first.complete, false);
    if (mutate) db.exec(`UPDATE sync_runs SET finished_at=finished_at+60000 WHERE source='beta';
      INSERT INTO source_events (source_name,event,at) VALUES ('beta','ingest','2026-09-11')`);
    const scansBefore = seen.prepared.filter(sql => sql.includes("inventory_document_page AS MATERIALIZED")).length;
    const response = await call(env, post({ mode: "bounded", limit: 2, cursor: first.cursor }, { "X-Admin-Key": env.ADMIN_KEY }));
    outcomes.push(response.status);
    if (mutate) {
      assert.equal((await response.json()).code, "source_inventory_changed");
      assert.equal(seen.prepared.filter(sql => sql.includes("inventory_document_page AS MATERIALIZED")).length, scansBefore,
        "changed high-water mark refused continuation before another document scan");
    }
    assert.ok(scansBefore > 0, "both arms reached and accepted their first work page");
    db.close();
  }
  assert.deepEqual(outcomes, [200, 409]);
});

test("R2 latest-run ordering bounds an equal-start group independently of history age", async () => {
  const db = migratedDb(); await addInventoryFixture(db);
  const { env, seen } = d1Env(db);
  db.exec(`INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at,error)
    VALUES ('tied-a','alpha','manual',2000000000000,2000000000001,NULL),
           ('tied-z','alpha','manual',2000000000000,2000000000001,'fixture failure')`);
  const control = await call(env, post({ mode: "freshness" }, { "X-Admin-Key": env.ADMIN_KEY }));
  assert.equal(control.status, 200);
  assert.equal((await control.json()).sources.find(row => row.name === "alpha").receipt.latest_run.outcome, "failed");
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5001)
    INSERT INTO sync_runs (run_id,source,lane,started_at) SELECT 'tie-'||i,'alpha','manual',2000000000000 FROM n`);
  const refused = await call(env, post({ mode: "freshness" }, { "X-Admin-Key": env.ADMIN_KEY }));
  assert.equal(refused.status, 503);
  assert.ok(seen.prepared.filter(sql => sql.includes("LIMIT 5001)) AS candidates")).length >= 3,
    "control and overflow reached the bounded tied-head query");
  db.close();
});

test("R2 forgotten-source history cannot grow the retirement accumulator", async () => {
  const db = migratedDb(); await addInventoryFixture(db);
  db.exec("INSERT INTO source_events (source_name,event,at) VALUES ('forgotten','retired','2026-09-10'),('alpha','retired','2026-09-11')");
  const { env } = d1Env(db);
  const response = await call(env, post({ mode: "bounded" }, { "X-Admin-Key": env.ADMIN_KEY }));
  const page = await response.json();
  assert.equal(response.status, 200);
  assert.ok(page.retirements.some(entry => entry[0] === "alpha"), "registered retirement decision reached");
  assert.ok(page.retirements.every(entry => page.sources.some(row => row.registered && row.name === entry[0])),
    "discarded source history is irrelevant to the current registry");
  db.close();
});

test("inventory crypto failures do not identify the operation in either response or log", async t => {
  const db = migratedDb();
  t.after(() => db.close());
  await addInventoryFixture(db);
  const { env } = d1Env(db);
  for (const [method, failure] of [
    ["importKey", new DOMException("private import detail", "DataError")],
    ["sign", new Error("private signing detail")],
  ]) {
    const broken = t.mock.method(crypto.subtle, method, async () => { throw failure; });
    const { value, warnings } = await withCapturedWarnings(() => call(env,
      post({ mode: "recovery", limit: 1 }, { "X-Admin-Key": env.ADMIN_KEY })));
    assert.ok(broken.mock.callCount() > 0);
    broken.mock.restore();
    assert.equal(value.status, 503);
    assert.deepEqual((await value.json()).detail,
      { error_class: "Error", failure_code: null, reason: null, redacted: true });
    assert.deepEqual(warnings, ["[source-inventory] recovery refused: Error"]);
  }
});

test("inventory suppresses raw exception names even across the store boundary", async () => {
  const db = migratedDb();
  try {
    await addInventoryFixture(db);
    for (const name of ["OperationError", "InvalidAccessError", "NotSupportedError", "DataError",
      "TypeError", "QuotaExceededError", "TypeMismatchError", "SyntaxError"]) {
      const failure = Object.assign(new Error("Decryption failed"), { name, code: "private_code" });
      const { value, warnings } = await withCapturedWarnings(() =>
        call(refusingEnv(db, failure), post({}, { "X-Admin-Key": "test-admin-key" })));
      assert.equal(value.status, 503);
      assert.deepEqual(warnings, ["[source-inventory] inventory refused: Error"]);
      assert.deepEqual((await value.json()).detail,
        { error_class: "Error", failure_code: null, reason: null, redacted: true });
    }
  } finally { db.close(); }
});

test("legacy inventory keeps a rejected scan marker out of the response and warning", async t => {
  const db = migratedDb();
  t.after(() => db.close());
  await addInventoryFixture(db);
  const { env } = d1Env(db);
  const digest = t.mock.method(crypto.subtle, "digest", async () => {
    throw new Error("private scan marker detail");
  });
  const { value, warnings } = await withCapturedWarnings(() =>
    call(env, post({}, { "X-Admin-Key": env.ADMIN_KEY })));
  assert.equal(digest.mock.callCount(), 1);
  assert.equal(value.status, 503);
  assert.deepEqual((await value.json()).detail,
    { error_class: "Error", failure_code: null, reason: null, redacted: true });
  assert.deepEqual(warnings, ["[source-inventory] inventory refused: Error"]);
});

test("receipt pages tolerate document changes but reject changed load evidence", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  for (const change of ["document", "run", "registry"]) {
    const db = migratedDb();
    t.after(() => db.close());
    await addInventoryFixture(db);
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
      INSERT INTO source_events(source_name,event,at) SELECT 'alpha','ingest','2026-09-11' FROM n`);
    const { env, seen } = d1Env(db);
    const request = body => call(env, post(body, { "X-Admin-Key": env.ADMIN_KEY }));
    const first = await (await request({ mode: "freshness" })).json();
    assert.equal(first.kind, "source_freshness_scan");
    assert.equal(first.scan.scanned, 0);
    assert.ok(first.cursor);
    const before = db.prepare("SELECT source_original_retrieval_generation AS n FROM install_state").get().n;
    if (change === "document") {
      db.exec("UPDATE documents SET title='Changed' WHERE doc_uid='alpha:one'");
      assert.ok(db.prepare("SELECT source_original_retrieval_generation AS n FROM install_state").get().n > before);
    } else if (change === "run") {
      db.exec("UPDATE sync_runs SET finished_at=finished_at+1 WHERE source='alpha'");
    } else {
      db.exec("UPDATE sources SET status='error' WHERE name='alpha'");
    }
    const response = await request({ mode: "freshness", cursor: first.cursor });
    assert.equal(response.status, change === "document" ? 200 : 409, change);
    if (response.ok) {
      const page = await response.json();
      assert.equal(page.complete, true);
      assert.equal(page.scan.scanned, 0);
      assert.equal(page.snapshot, first.snapshot);
    } else assert.equal((await response.json()).code, "source_inventory_changed");
    assert.equal(seen.runs + seen.batches, 0);
  }
});

test("load receipts across pages keep later proof and reject a changed registration", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const { readFinishedBrain } = await import("../../brain.mjs");
  const db = migratedDb();
  const root = mkdtempSync(join(tmpdir(), "receipt-pages-"));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const path = join(root, "brain.manifest.json");
  writeFileSync(path, JSON.stringify({ brain: { domain: "brain.invalid" }, corpora: {
    gmail: { enabled: true }, bank_feed: { not_wanted: true },
  } }));
  db.exec(`INSERT INTO sources(name,kind,status,created_at) VALUES ('gmail','gmail','error','2026-01-01');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,error)
      SELECT 'failed-'||i,'gmail','manual',1789000000000+i,1789000000000+i,'INGEST_FAILED' FROM n;
    INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,metrics_version,docs_added)
      VALUES ('earlier','gmail','manual',1788000000000,1788000000010,1,1)`);
  const { env } = d1Env(db);
  for (const mode of ["ok", "changed", "wrong identity", "missing row"]) {
    const pages = [];
    const result = await readFinishedBrain(path, { finishedBrainReaders: {
      daily: () => ({ plan: { enabled: true, ready: true }, schedule: { installed: true, enabled: true,
        verified: true, plan_matches_registered_definition: true, registered_node_usable: true, registered_runner_usable: true } }),
      claude: () => ({ reachable: true }),
    }, finishedBrainSourceOptions: { resolveAdminKey: () => env.ADMIN_KEY, fetchImpl: async (url, init) => {
      const payload = JSON.parse(init.body);
      pages.push([payload.mode, !!payload.cursor]);
      if (payload.cursor && mode === "changed") return Response.json({}, { status: 409 });
      const response = await call(env, post(payload, { "X-Admin-Key": env.ADMIN_KEY }));
      if (!response.ok) return response;
      const page = await response.json();
      if (payload.cursor && mode === "wrong identity") page.sources[0].name = "other";
      if (payload.cursor && mode === "missing row") page.sources = [];
      return Response.json(page);
    } } });
    assert.deepEqual(pages, [["freshness", false], ["freshness", true]]);
    assert.equal(result.finished, mode === "ok", mode);
    if (!result.finished) assert.deepEqual(result.missing.map(row => row.code), ["sources_unchecked"]);
  }
});
