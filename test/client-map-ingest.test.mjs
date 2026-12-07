import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as XLSX from "@e965/xlsx";
import { cmdIngestLocal, planLoad } from "../brain.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { localReportOptions } from "./fixtures/qbd-report-child.mjs";

const BOOK = "Profit and Loss\nDecember 2025\nOrdinary revenue and expenses\nNet income,125.00\n";

async function fixture(t, count = 2) {
  const root = realpathSync.native(mkdtempSync(join(process.env.TEMP || tmpdir(), "qbd-report-load-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reportRoot = join(root, "reports");
  mkdirSync(reportRoot);
  const folders = Array.from({ length: count }, (_, index) => {
    const company_id = `synthetic-${index + 1}`;
    const path = join(reportRoot, company_id);
    mkdirSync(path);
    return {
      path, feed: true, source: `qbd-report-${company_id}`,
      report_company: {
        company_id, client_id: index < 3 ? "synthetic-shared-client" : `synthetic-parent-${index + 1}`,
        printed_company: `Synthetic Company ${index + 1}`,
        category: index < 30 ? "client" : index < 35 ? "firm" : "personal",
      },
    };
  });
  const manifestPath = join(root, "manifest.json");
  const manifest = { brain: { domain: "fixture.invalid" }, corpora: {
    upload: { enabled: true, report_root: reportRoot, folders },
  } };
  const save = () => writeFileSync(manifestPath, JSON.stringify(manifest));
  save();

  const store = await createProductFixture({ env: { INGEST_VERSION: { id: "synthetic-runtime" } } });
  store.raw("INSERT INTO source_original_id_key_state (tenant_id, signing_salt) VALUES ('primary', ?)", "a".repeat(64));
  const checks = [];
  const decisions = [];
  const receipts = [];
  const batches = [];
  const offline = new Set([
    "/api/admin/brain/ingest/batch",
    "/api/admin/brain/ingest-removal-plan",
    "/api/admin/brain/source-families",
    "/api/admin/brain/source-receipt",
  ]);
  const fetchBefore = globalThis.fetch;
  const transport = { interruptSource: null };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, "https://fixture.invalid");
    assert.ok(offline.has(url.pathname), url.pathname);
    const body = await request.clone().json();
    if (url.pathname.endsWith("/ingest-removal-plan")) assert.equal(body.action, "preview");
    if (url.pathname.endsWith("/source-receipt")) receipts.push(body);
    if (url.pathname.endsWith("/ingest/batch")) batches.push(body.docs);
    const response = await store.worker.fetch(request, store.env, {
      waitUntil(promise) { store.waitUntil.push(Promise.resolve(promise)); },
      passThroughOnException() {},
    });
    if (body.docs?.[0]?.source_type === transport.interruptSource) {
      assert.equal(response.status, 200, await response.clone().text());
      transport.interruptSource = null;
      return new Response("synthetic interruption after storage", { status: 400 });
    }
    return response;
  };
  t.after(async () => {
    globalThis.fetch = fetchBefore;
    await Promise.all(store.waitUntil);
    store.close();
  });
  const run = ({ path, source, "dry-run": dryRun }, extra = {}) => cmdIngestLocal(
    JSON.parse(readFileSync(manifestPath, "utf8")), manifestPath,
    { path, ...(source ? { source } : {}), ...(dryRun ? { "dry-run": true } : {}) },
    {
      ...localReportOptions,
      onFeedIngestDecision: (decision) => decisions.push(decision),
      onReportIdentityDecision: (check) => checks.push(check),
      ...extra,
    },
  );
  return { root, reportRoot, folders, manifest, manifestPath, save, store, checks, decisions, receipts, batches, transport, run };
}

function csv(folder, company = folder.report_company.printed_company, name = "P&L.csv") {
  writeFileSync(join(folder.path, name), `${company}\n${BOOK}`);
}

function resumeInNewProcess(t, manifestPath, folder) {
  const env = Object.fromEntries(["PATH", "SystemRoot", "HOME", "USERPROFILE", "TEMP", "TMP"]
    .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  const child = fork(new URL("./fixtures/qbd-report-child.mjs", import.meta.url),
    [manifestPath, folder.path], {
      env: { ...env, BRAIN_NO_WRANGLER_LOGIN: "1" },
      execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  return new Promise((resolve, reject) => {
    let result;
    child.on("error", reject);
    child.on("message", async (message) => {
      if (message.kind === "result") { result = message.value; return; }
      try {
        assert.equal(message.kind, "request");
        const response = await fetch(message.url, message.init);
        child.send({ id: message.id, status: response.status,
          headers: [...response.headers], body: await response.text() });
      } catch (error) {
        reject(error);
        child.kill();
      }
    });
    child.on("exit", (code) => {
      if (code !== 0 || !result) reject(new Error(`the replay process exited ${code} without a receipt`));
      else resolve(result);
    });
  });
}

test("40 company folders reach SQLite through normal ingestion, then resume without duplicate documents", async (t) => {
  const f = await fixture(t, 40);
  for (const entry of f.folders) csv(entry);
  const last = f.folders.at(-1);
  f.transport.interruptSource = last.source;
  const [upload] = await planLoad({
    m: f.manifest, manifestPath: f.manifestPath, flags: { only: "upload" },
    commands: { ingestLocal: (_manifest, _path, flags) => f.run(flags) },
  });
  for (const leg of upload.legs.slice(0, -1)) assert.equal((await leg.run()).created, 1);
  await assert.rejects(upload.legs.at(-1).run(), /synthetic interruption after storage/);
  assert.equal(f.batches.length, 40);
  assert.equal(f.checks.filter((check) => check.outcome === "matched").length, 40);
  assert.equal((await resumeInNewProcess(t, f.manifestPath, last)).unchanged, 1);
  assert.equal(f.batches.length, 41);
  for (const entry of f.folders) assert.equal((await f.run(entry)).unchanged, 1);
  assert.equal(f.batches.length, 41, "unchanged documents do not need another send");
  const documents = f.store.rows("SELECT source, doc_uid, meta FROM documents ORDER BY source");
  assert.equal(f.store.first("SELECT COUNT(*) AS count FROM sources").count, 40);
  assert.equal(documents.length, 40);
  const expected = new Map(f.folders.map((entry) => [entry.source, entry.report_company]));
  for (const row of documents) {
    assert.equal(row.doc_uid, `${row.source}:P&L.csv`);
    assert.equal(JSON.parse(row.meta).qbd_report_company_id, expected.get(row.source).company_id);
    assert.match(f.store.first("SELECT text FROM chunks WHERE doc_uid = ?", row.doc_uid).text,
      new RegExp(`${expected.get(row.source).printed_company}\\n`));
  }
});

test("printed identity controls storage, including names in other rows and other sheets", async (t) => {
  const f = await fixture(t);
  const [allowed, wrong] = f.folders;
  csv(allowed);
  csv(wrong, allowed.report_company.printed_company, `${wrong.report_company.printed_company}.csv`);
  writeFileSync(join(wrong.path, "headerless.csv"),
    `Profit and Loss\n${wrong.report_company.printed_company}\n${BOOK}`);
  const workbook = XLSX.utils.book_new();
  for (const entry of f.folders) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      [entry.report_company.printed_company], ["Profit and Loss"], ["Ordinary revenue and expenses"],
      ["Net income", 125],
    ]), entry.report_company.company_id);
  }
  writeFileSync(join(allowed.path, "mixed.xlsx"), XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
  const single = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(single, workbook.Sheets[allowed.report_company.company_id], "Profit and Loss");
  writeFileSync(join(allowed.path, "approved.xlsx"), XLSX.write(single, { type: "buffer", bookType: "xlsx" }));
  const allowedRun = await f.run(allowed).catch((error) => error);
  assert.match(allowedRun.message || "", /1 file.*failed/i);
  await assert.rejects(f.run(wrong), /2 files.*failed/i);
  assert.equal(f.checks.filter((check) => check.outcome === "matched").length, 2);
  assert.equal(f.checks.filter((check) => check.outcome === "mismatch").length, 2);
  assert.equal(f.checks.filter((check) => check.outcome === "unverified").length, 1);
  const documents = f.store.rows("SELECT source, doc_uid FROM documents ORDER BY doc_uid");
  assert.deepEqual(documents.map((row) => [row.source, row.doc_uid]), [
    [allowed.source, `${allowed.source}:P&L.csv`],
    [allowed.source, `${allowed.source}:approved.xlsx`],
  ]);
  assert.ok(f.receipts.some((report) => report.source === wrong.source && report.docs_failed === 2));
  assert.ok(f.batches.flat().every((doc) => doc.metadata.qbd_report_company_id === allowed.report_company.company_id));
  const checkpoint = join(f.root, `.brain-ingest-${wrong.source}.json`);
  const saved = readFileSync(checkpoint);
  const receipts = f.receipts.length;
  await assert.rejects(f.run({ ...wrong, "dry-run": true }), /2 files failed, so this preview is incomplete/);
  assert.deepEqual(readFileSync(checkpoint), saved);
  assert.equal(f.receipts.length, receipts);
});

test("unknown paths, loose parent files, linked roots and inaccessible folders cannot route", async (t) => {
  const f = await fixture(t);
  const [control, candidate] = f.folders;
  csv(control);
  assert.equal((await f.run({ path: control.path })).created, 1);
  const unknown = join(f.reportRoot, "unknown");
  mkdirSync(unknown);
  await assert.rejects(f.run({ path: unknown }), /approved QuickBooks company mapping/);
  assert.equal(f.decisions.at(-1).outcome, "refused");
  assert.match(f.decisions.at(-1).reason, /company mapping/);

  const loose = join(f.reportRoot, "loose.csv");
  writeFileSync(loose, BOOK);
  await assert.rejects(f.run(candidate), /loose file/i);
  rmSync(loose);
  const inaccessible = () => {
    const error = new Error("synthetic denied directory");
    error.code = "EACCES";
    throw error;
  };
  await assert.rejects(f.run(candidate, { feedFs: { readdirSync: inaccessible } }), /could not be read/i);

  const copy = join(candidate.path, "ambiguous.QBW.bak");
  writeFileSync(copy, "synthetic placeholder");
  await assert.rejects(f.run(candidate), /working copies or backups/);
  rmSync(copy);
  rmdirSync(candidate.path);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, candidate.path, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.run(candidate), /symbolic link|junction|reparse|redirected/i);
  assert.deepEqual(f.store.rows("SELECT source FROM documents").map((row) => row.source), [control.source]);
  assert.equal(f.checks.length, 1);
});

test("a saved binding resists remapping and first enrollment preserves existing unbound documents", async (t) => {
  const f = await fixture(t);
  const [approved, existing] = f.folders;
  csv(approved);
  assert.equal((await f.run(approved)).created, 1);
  approved.report_company.printed_company = "Synthetic replacement";
  f.save();
  csv(approved);
  await assert.rejects(f.run(approved), /saved QuickBooks company binding differs/);

  const oldDocument = {
    source_type: existing.source, source_id: "historical.csv",
    title: "Synthetic earlier mixed source", content: "Older synthetic evidence from more than one company.",
  };
  const old = await f.store.post("/api/admin/brain/ingest/batch", { docs: [oldDocument] },
    { "X-Admin-Key": f.store.env.ADMIN_KEY });
  assert.equal(old.status, 200);
  assert.equal((await old.json()).results[0].status, "created");
  csv(existing);
  await assert.rejects(f.run(existing), /already has unbound records/);
  assert.equal(f.checks.length, 1);
  assert.equal(f.batches.length, 1);
  const rows = f.store.rows("SELECT source_id, meta FROM documents ORDER BY source_id");
  assert.deepEqual(rows.map((row) => row.source_id), ["P&L.csv", "historical.csv"]);
  assert.equal(JSON.parse(rows[0].meta).qbd_report_company_id, approved.report_company.company_id);
  assert.equal(JSON.parse(rows[1].meta || "{}").qbd_report_company_id, undefined);
});
