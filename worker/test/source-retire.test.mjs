import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";
import {
  coverageGapReport,
  freshnessReport,
  sourceFreshnessSql,
  sourceInventory,
} from "../src/lib/store-d1.js";

const ADMIN = { "X-Admin-Key": "fixture-admin-key" };
const NOW = Date.parse("2026-10-05T12:00:00.000Z");

async function json(response) {
  return { status: response.status, body: await response.json() };
}

async function register(fixture, source, kind = "upload") {
  const result = await json(await fixture.post(
    "/api/admin/brain/source-register", { source, kind }, ADMIN,
  ));
  assert.equal(result.status, 200);
  return result.body;
}

async function receipt(fixture, source, status, extra = {}) {
  const result = await json(await fixture.post(
    "/api/admin/brain/source-receipt",
    { source, status, kind: extra.kind || "upload", issue_code: "INGEST_FAILED", ...extra },
    ADMIN,
  ));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function ingest(fixture, source, count) {
  for (let i = 0; i < count; i++) {
    const result = await json(await fixture.post("/api/admin/brain/ingest", {
      source_type: source,
      source_id: `record-${i + 1}`,
      title: `Invented record ${i + 1}`,
      content: `Invented planning content ${i + 1}.`,
    }, ADMIN));
    assert.ok(result.status === 200 || result.status === 201, JSON.stringify(result.body));
  }
}

function rowsFor(value, source) {
  return value.filter((row) => row.source === source || row.name === source || row.source_id === source);
}

async function reports(fixture) {
  const [coverage, freshness, inventory] = await Promise.all([
    coverageGapReport(fixture.env, { now: NOW }),
    freshnessReport(fixture.env, { now: NOW }),
    sourceInventory(fixture.env, { now: NOW }),
  ]);
  return { coverage, freshness, inventory };
}

function assertBrokenUpload(report) {
  const broken = report.coverage.gaps.find((gap) => gap.source === "upload" && gap.type === "sync_broken");
  assert.ok(broken, "the control must reach the sync_broken decision");
  assert.match(broken.detail, /The latest update did not finish/);
  assert.match(broken.remedy, /Re-run the whole folder/);
}

async function buildBrokenFixture() {
  const fixture = await createProductFixture();
  await register(fixture, "upload");
  await ingest(fixture, "upload", 7);
  await receipt(fixture, "upload", "error", { completed_at: "2026-09-20T12:00:00.000Z" });

  await register(fixture, "archive-2026");
  await receipt(fixture, "archive-2026", "ready", {
    completed_at: "2026-10-05T10:00:00.000Z",
  });
  await register(fixture, "planning-notes");
  await receipt(fixture, "planning-notes", "error", {
    completed_at: "2026-10-04T10:00:00.000Z",
  });
  return fixture;
}

test("retiring a broken upload keeps its records and removes only its actionable warnings", async () => {
  const fixture = await buildBrokenFixture();
  try {
    const before = await reports(fixture);
    assertBrokenUpload(before);
    const otherBefore = {
      coverage: before.coverage.gaps.filter((row) => row.source !== "upload"),
      freshness: before.freshness.sources.filter((row) => row.name !== "upload"),
      inventory: before.inventory.rows.filter((row) => row.source_id !== "upload"),
    };
    const sourceBefore = fixture.first("SELECT * FROM sources WHERE name='upload'");
    const docsBefore = fixture.rows("SELECT * FROM documents WHERE source='upload' ORDER BY doc_uid");
    const chunksBefore = fixture.rows(
      "SELECT c.* FROM chunks c JOIN documents d ON d.doc_uid=c.doc_uid WHERE d.source='upload' ORDER BY c.id",
    );
    const changesBefore = fixture.first("SELECT total_changes() AS n").n;

    const retired = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "upload", retired: true }, ADMIN,
    ));
    assert.equal(retired.status, 200);
    assert.equal(retired.body.changed, true);
    assert.equal(retired.body.documents, 7);
    assert.match(retired.body.retired_at, /^2026-|^20\d\d-/);
    assert.equal(fixture.first("SELECT total_changes() AS n").n - changesBefore, 1);

    const after = await reports(fixture);
    assert.equal(
      after.coverage.gaps.some((gap) => gap.source === "upload" && [
        "sync_broken", "sync_review", "sync_in_progress", "never_synced",
        "coverage_stale", "refresh_unscheduled",
      ].includes(gap.type)),
      false,
    );
    const history = after.coverage.gaps.filter(
      (gap) => gap.source === "upload" && gap.type === "history_unproven",
    );
    assert.equal(history.length, 1);
    assert.equal(history[0].remedy, "No action needed.");
    assert.doesNotMatch(`${history[0].detail} ${history[0].remedy}`, /brain |--|retry|re-?run|ingest|drain|update|reconnect|sync/i);
    assert.equal(after.freshness.sources.find((row) => row.name === "upload").state, "manual");
    assert.equal(after.inventory.rows.find((row) => row.source_id === "upload").freshness.state, "manual");
    assert.deepEqual({ ...fixture.first("SELECT * FROM sources WHERE name='upload'") }, { ...sourceBefore });
    assert.deepEqual(fixture.rows("SELECT * FROM documents WHERE source='upload' ORDER BY doc_uid"), docsBefore);
    assert.deepEqual(fixture.rows(
      "SELECT c.* FROM chunks c JOIN documents d ON d.doc_uid=c.doc_uid WHERE d.source='upload' ORDER BY c.id",
    ), chunksBefore);
    assert.deepEqual(after.coverage.gaps.filter((row) => row.source !== "upload"), otherBefore.coverage);
    assert.deepEqual(after.freshness.sources.filter((row) => row.name !== "upload"), otherBefore.freshness);
    assert.deepEqual(after.inventory.rows.filter((row) => row.source_id !== "upload"), otherBefore.inventory);

    const noOpBefore = fixture.first("SELECT total_changes() AS n").n;
    const noOp = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "upload", retired: true }, ADMIN,
    ));
    assert.equal(noOp.status, 200);
    assert.equal(noOp.body.changed, false);
    assert.equal(fixture.first("SELECT total_changes() AS n").n, noOpBefore);

    await receipt(fixture, "upload", "error", { completed_at: "2026-10-05T12:01:00.000Z" });
    assertBrokenUpload(await reports(fixture));

    await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "upload", retired: true }, ADMIN,
    ));
    const unretired = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "upload", retired: false }, ADMIN,
    ));
    assert.equal(unretired.status, 200);
    assert.equal(unretired.body.changed, true);
    assertBrokenUpload(await reports(fixture));
  } finally {
    fixture.close();
  }
});

test("refresh-never does not retire, while an owner upload clears broken state but keeps its command remedy", async () => {
  const fixture = await buildBrokenFixture();
  try {
    const expectation = await fixture.post(
      "/api/admin/brain/source-expectation",
      { source: "upload", expected_refresh_seconds: null },
      ADMIN,
    );
    assert.equal(expectation.status, 200);
    assertBrokenUpload(await reports(fixture));

    seedOwnedEntity(fixture, "team-photos", "Team Photos");
    const owner = await fixture.ownerHeaders();
    const uploaded = await json(await fixture.post("/api/owner/uploads", {
      request_id: "source-retire-owner-upload",
      document_id: "planning-note",
      entity_slug: "team-photos",
      media_type: "text/plain",
      file_name: "planning-note.txt",
      envelope: {
        title: "Planning note",
        content: "Invented planning content.",
        metadata: { channel: "owner_workspace" },
      },
    }, owner));
    assert.ok(uploaded.status === 200 || uploaded.status === 201, JSON.stringify(uploaded.body));
    const after = await reports(fixture);
    assert.equal(after.coverage.gaps.some((gap) => gap.source === "upload" && gap.type === "sync_broken"), false);
    const history = after.coverage.gaps.find((gap) => gap.source === "upload" && gap.type === "history_unproven");
    assert.ok(history, "owner upload reaches the history_unproven decision");
    assert.match(history.remedy, /Re-run the whole folder/);
    assert.equal(after.inventory.rows.find((row) => row.source_id === "upload").storage.logical_documents, 8);
  } finally {
    fixture.close();
  }
});

test("a retired source with a proven complete sweep has no coverage gap", async () => {
  const fixture = await createProductFixture();
  try {
    await register(fixture, "archive-2026");
    await receipt(fixture, "archive-2026", "ready", {
      run_id: "complete-sweep", lane: "sweep", walk_complete: true,
      complete_sweep: true, docs_added: 1, docs_refused: 0, docs_failed: 0,
      completed_at: "2026-10-05T10:00:00.000Z",
    });
    const retired = await fixture.post(
      "/api/admin/brain/source-retire", { source: "archive-2026", retired: true }, ADMIN,
    );
    assert.equal(retired.status, 200, await retired.text());
    const coverage = await coverageGapReport(fixture.env, { now: NOW });
    assert.deepEqual(rowsFor(coverage.gaps, "archive-2026"), []);
  } finally {
    fixture.close();
  }
});

test("source retirement refusals are closed, reached, and write-free", async () => {
  const fixture = await createProductFixture();
  try {
    await register(fixture, "archive-2026", "drive");
    await register(fixture, "upload");
    await register(fixture, "planning-notes");
    await receipt(fixture, "planning-notes", "error", {
      issue_code: "SAFETY_REVIEW_REQUIRED",
      completed_at: "2026-10-05T09:00:00.000Z",
    });
    await receipt(fixture, "upload", "indexing", {
      run_id: "open-run", started_at: "2026-10-05T10:00:00.000Z",
    });

    for (const body of [
      { source: "upload" },
      { source: "upload", retired: "yes" },
      { source: "upload", retired: true, extra: true },
    ]) {
      const before = fixture.first("SELECT total_changes() AS n").n;
      const response = await json(await fixture.post("/api/admin/brain/source-retire", body, ADMIN));
      assert.equal(response.status, 400);
      assert.equal(response.body.code, "invalid_request", "the closed-body decision must be reached");
      assert.equal(fixture.first("SELECT total_changes() AS n").n, before);
    }

    for (const [source, status, code] of [
      ["team-photos", 404, "source_not_registered"],
      ["archive-2026", 409, "source_kind_not_retirable"],
      ["upload", 409, "source_indexing"],
      ["planning-notes", 409, "source_review_pending"],
    ]) {
      const before = fixture.first("SELECT total_changes() AS n").n;
      const response = await json(await fixture.post(
        "/api/admin/brain/source-retire", { source, retired: true }, ADMIN,
      ));
      assert.equal(response.status, status);
      assert.equal(response.body.code, code, "the named refusal decision must be reached");
      assert.equal(typeof response.body.error, "string");
      assert.equal(fixture.first("SELECT total_changes() AS n").n, before);
    }

    const pausedBefore = fixture.first("SELECT total_changes() AS n").n;
    fixture.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
    const paused = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "archive-2026", retired: true }, ADMIN,
    ));
    assert.equal(paused.status, 503);
    assert.equal(paused.body.paused, true);
    assert.equal(Object.hasOwn(paused.body, "code"), false);
    assert.equal(fixture.first("SELECT total_changes() AS n").n, pausedBefore);
  } finally {
    fixture.close();
  }
});

test("the retirement write atomically refuses a sync opened after its initial read", async () => {
  const control = await createProductFixture();
  try {
    await register(control, "archive-2026");
    const sqlBefore = control.seen.sql.length;
    const retired = await json(await control.post(
      "/api/admin/brain/source-retire", { source: "archive-2026", retired: true }, ADMIN,
    ));
    assert.equal(retired.status, 200);
    assert.equal(retired.body.changed, true, "the no-open-sync control reaches the guarded write");
    const controlWriteIndex = control.seen.sql.findIndex((sql, index) => index >= sqlBefore &&
      /INSERT INTO source_events/.test(sql) && /NOT EXISTS\s*\(\s*SELECT 1 FROM sync_runs/is.test(sql));
    const controlWrite = control.seen.sql[controlWriteIndex];
    assert.ok(controlWrite, "the control must execute the atomic open-sync guard");
    const controlWritePlan = control.rows(
      `EXPLAIN QUERY PLAN ${controlWrite}`,
      ...control.seen.binds[controlWriteIndex],
    );
    assert.equal(
      controlWritePlan.some((row) => /USE TEMP B-TREE/i.test(String(row.detail || ""))),
      false,
      controlWritePlan.map((row) => String(row.detail || "")).join("\n"),
    );
  } finally {
    control.close();
  }

  const raced = await createProductFixture();
  try {
    await register(raced, "archive-2026");
    const originalBatch = raced.env.DB.batch;
    const callLog = [];
    raced.env.DB.batch = async (statements) => {
      callLog.push(statements.map((statement) => statement.sql));
      raced.raw(
        `INSERT INTO sync_runs (run_id,source,lane,started_at)
         VALUES ('race-open-run','archive-2026','sweep','2026-10-05T12:00:00.000Z')`,
      );
      return originalBatch(statements);
    };

    const changesBefore = raced.first("SELECT total_changes() AS n").n;
    const response = await json(await raced.post(
      "/api/admin/brain/source-retire", { source: "archive-2026", retired: true }, ADMIN,
    ));
    assert.equal(response.status, 409);
    assert.equal(response.body.code, "source_indexing");
    assert.equal(callLog.length, 1, "the race must reach the retirement batch exactly once");
    assert.ok(callLog[0].some((sql) =>
      /INSERT INTO source_events/.test(sql) && /NOT EXISTS\s*\(\s*SELECT 1 FROM sync_runs/is.test(sql)),
    "the refused race must reach the guarded write rather than pass vacuously");
    assert.equal(
      raced.first("SELECT COUNT(*) AS n FROM source_events WHERE source_name='archive-2026' AND event='retired'").n,
      0,
    );
    assert.equal(
      raced.first("SELECT total_changes() AS n").n - changesBefore,
      1,
      "only the injected open-run mutation may commit",
    );
  } finally {
    raced.close();
  }
});

test("only the unrestricted owner key can reach source retirement", async () => {
  const fixture = await createProductFixture();
  try {
    await register(fixture, "team-photos");
    const addGrant = (id, token, capabilities) => {
      fixture.raw(
        `INSERT INTO grants
           (grant_id,display_name,capabilities,created_at,created_by,scope_include,scope_exclude)
         VALUES (?,?,?,?,?,'{"zones":["planning"]}','[]')`,
        id, "Fixture grant", JSON.stringify(capabilities), NOW, "owner",
      );
      fixture.raw(
        "INSERT INTO grant_credentials (token_hash,grant_id,created_at) VALUES (?,?,?)",
        createHash("sha256").update(token).digest("hex"), id, NOW,
      );
    };
    addGrant("grant-file", "fixture-file-token", ["file"]);
    addGrant("grant-admin", "fixture-admin-token", ["administer"]);

    const before = fixture.first("SELECT total_changes() AS n").n;
    const ordinary = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "team-photos", retired: true },
      { "X-Admin-Key": "fixture-file-token" },
    ));
    assert.equal(ordinary.status, 401);
    assert.deepEqual(ordinary.body, { error: "unauthorized" });
    assert.equal(fixture.first("SELECT total_changes() AS n").n, before);

    const scoped = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "team-photos", retired: true },
      { "X-Admin-Key": "fixture-admin-token" },
    ));
    assert.equal(scoped.status, 403);
    assert.equal(scoped.body.code, "owner_key_required", "the scoped administer grant reached the route branch");
    assert.equal(fixture.first("SELECT total_changes() AS n").n, before);

    const owner = await json(await fixture.post(
      "/api/admin/brain/source-retire", { source: "team-photos", retired: true }, ADMIN,
    ));
    assert.equal(owner.status, 200);
    assert.equal(owner.body.changed, true, "the owner-key control reached and changed the same decision point");
  } finally {
    fixture.close();
  }
});

test("retirement queries preserve insertion order without sorting multi-source event history", async () => {
  const fixture = await createProductFixture();
  try {
    await register(fixture, "archive-2026");
    await register(fixture, "archive-2025");
    const insertEvent = fixture.sqlite.prepare(
      "INSERT INTO source_events (source_name,event,at,detail) VALUES (?,?,?,?)",
    );
    fixture.sqlite.exec("BEGIN");
    try {
      for (let index = 0; index < 2_000; index++) {
        insertEvent.run(
          index % 2 === 0 ? "archive-2026" : "archive-2025",
          index % 3 === 0 ? "error" : "ingest",
          `2026-09-${String(30 - (index % 30)).padStart(2, "0")}T12:00:00.000Z`,
          `invented-event-${index}`,
        );
      }
      insertEvent.run("archive-2026", "retired", "2001-01-01T00:00:00.000Z", "invented-latest-a");
      insertEvent.run("archive-2025", "unretired", "2001-01-01T00:00:00.000Z", "invented-latest-b");
      fixture.sqlite.exec("COMMIT");
    } catch (error) {
      fixture.sqlite.exec("ROLLBACK");
      throw error;
    }

    const stateRows = fixture.rows(sourceFreshnessSql({ ordered: true }));
    assert.equal(
      stateRows.find((row) => row.name === "archive-2026").retired_at,
      "2001-01-01T00:00:00.000Z",
      "the latest inserted event wins even when its timestamp is oldest",
    );
    assert.equal(stateRows.find((row) => row.name === "archive-2025").retired_at, null);

    const plan = fixture.rows(`EXPLAIN QUERY PLAN ${sourceFreshnessSql()}`);
    const eventSteps = plan.map((row) => String(row.detail || "")).filter((detail) => /source_events/.test(detail));
    assert.ok(eventSteps.length > 0, "the retirement lookup must reach source_events");
    assert.ok(eventSteps.some((detail) => /SEARCH .* USING INDEX idx_source_events_source/.test(detail)), eventSteps.join("\n"));
    assert.equal(eventSteps.some((detail) => /SCAN .*source_events/.test(detail)), false, eventSteps.join("\n"));
    assert.equal(
      plan.some((row) => /USE TEMP B-TREE/i.test(String(row.detail || ""))),
      false,
      plan.map((row) => String(row.detail || "")).join("\n"),
    );

    const inventory = await sourceInventory(fixture.env, { now: NOW });
    assert.equal(inventory.rows.find(row => row.name === "archive-2026").freshness.state, "manual");
    assert.doesNotMatch(String(inventory.rows.find(row => row.name === "archive-2025").freshness.reason), /retired by the owner/);
    const inventoryRetirementSql = fixture.seen.sql.find(sql =>
      /WITH events AS MATERIALIZED/.test(sql) && /retired_at/.test(sql));
    assert.ok(inventoryRetirementSql, "the inventory retirement companion read must run");
    assert.match(inventoryRetirementSql, /WHERE id > \?1 ORDER BY id LIMIT 5000/,
      "grouping and insertion-order comparison operate only on a bounded event page");
    const inventoryPlan = fixture.rows(`EXPLAIN QUERY PLAN ${inventoryRetirementSql}`, 0);
    const inventoryEventSteps = inventoryPlan.map(row => String(row.detail || ""))
      .filter(detail => /source_events/.test(detail));
    assert.ok(inventoryEventSteps.some(detail =>
      /SEARCH source_events USING INTEGER PRIMARY KEY/.test(detail)), inventoryEventSteps.join("\n"));
    assert.equal(inventoryEventSteps.some(detail => /SCAN .*source_events/.test(detail)), false);
    // The old whole-history companion needed no grouping. The replacement
    // groups only the materialized 5,000-event page, never the history table.
    assert.ok(inventoryPlan.some(row => /MATERIALIZE events/.test(row.detail)));
  } finally {
    fixture.close();
  }
});

test("files dropped into the app are complete history; an unread photo or a loaded folder is not", async () => {
  const fixture = await createProductFixture();
  try {
    seedOwnedEntity(fixture, "team-photos", "Team Photos");
    const owner = await fixture.ownerHeaders();
    const drop = async (name) => {
      const uploaded = await json(await fixture.post("/api/owner/uploads", {
        request_id: `dropped-${name}`, document_id: name, entity_slug: "team-photos",
        media_type: "text/plain", file_name: `${name}.txt`,
        envelope: { title: name, content: `Invented planning content of ${name}.` },
      }, owner));
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    };
    const unproven = async () => (await reports(fixture)).coverage.gaps
      .some((gap) => gap.source === "upload" && gap.type === "history_unproven");
    const remove = (title) => fixture.raw("UPDATE documents SET deleted_at=1 WHERE source='upload' AND title=?", title);

    await drop("planning-note");
    assert.equal(await unproven(), false, "the dropped file is all this source ever held");
    const gated = async allowedSources => {
      const start = fixture.seen.sql.length;
      const result = await coverageGapReport(fixture.env, { now: NOW, allowedSources });
      assert.equal(result.unavailable, false);
      const calls = fixture.seen.sql.slice(start);
      const inventory = calls.find(sql => sql.includes("document_source_inventory"));
      assert.ok(inventory, "reached materialized source inventory");
      assert.doesNotMatch(inventory, /FROM documents\b/i);
      return calls.filter(sql => sql.includes("FROM documents own_doc"));
    };
    assert.equal((await gated(["drive"])).length, 0, "another source cannot trigger upload inspection");
    const checks = await gated(["upload"]);
    assert.equal(checks.length, 1, "only the eligible upload is checked");
    assert.match(checks[0], /own_doc.source=s.name/);
    const asked = await json(await fixture.post("/api/rag/unified", { q: "an unrelated question" }, ADMIN));
    assert.equal(asked.status, 200);
    assert.equal((asked.body.gaps || []).some((gap) => gap.source === "upload"), false, "a later search is not marked incomplete");

    const reader = fixture.env.AI.run;
    fixture.env.AI.run = async () => { throw new Error("no photo reading today"); };
    const photo = await json(await fixture.post("/api/admin/brain/owner-save", {
      kind: "photo", media_type: "image/png", title: "Invented receipt",
      content_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    }, ADMIN));
    fixture.env.AI.run = reader;
    assert.equal(photo.body.saved, true, JSON.stringify(photo.body));
    assert.equal(photo.body.extraction.method, "pending", "the photo is kept but not read");
    assert.equal(await unproven(), true, "words that were never read are still missing");
    await drop("second-note");
    assert.equal(await unproven(), true, "a later file does not hide the unread photo");
    remove("Invented receipt");
    assert.equal(await unproven(), false);

    // A folder is loaded under the same name by default.
    await ingest(fixture, "upload", 1);
    assert.equal(await unproven(), true, "a loaded record belongs to a history nobody has proven");
    remove("Invented record 1");
    assert.equal(await unproven(), false);
    await receipt(fixture, "upload", "ready", {
      run_id: "half-a-folder", lane: "sweep", walk_complete: false, completed_at: "2026-10-05T11:00:00.000Z",
    });
    assert.equal(await unproven(), true, "a folder that was not walked to its end stays unproven");
  } finally {
    fixture.close();
  }
});
