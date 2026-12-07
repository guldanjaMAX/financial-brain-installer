/** Dropbox cursor sync with bounded file-body download and extraction. */

import {
  createPaginationGuard, ProviderSyncError, providerEnvelope, providerJson, providerSyncResult, providerBytes,
} from "./provider-sync.mjs";
import { downloadProviderFile, extractProviderFile, PROVIDER_FILE_MAX_BYTES } from "./provider-file.mjs";
import { canExtract } from "../ingest/extract.mjs";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { restrictWindowsDirectoryToCurrentUser } from "../operations/current-user-file.mjs";

const API = "https://api.dropboxapi.com/2";
import { dropboxPathRootHeaders } from "./dropbox-root.mjs";

const CONTENT = "https://content.dropboxapi.com/2";

const GAP_REASONS = Object.freeze({
  not_downloadable: "Dropbox does not offer a downloadable body",
  file_too_large: "the file exceeds the safe download size",
  unsupported_file_type: "this file type has no installed text reader",
  unreadable_file: "no readable text was extracted (a scan may need OCR)",
  incomplete_extraction: "the reader could not extract the whole file",
  low_quality_text: "the extracted text was not readable",
  extracted_text_too_large: "the extracted text exceeds the safe size",
});

const pathOf = entry => String(entry?.path_lower || entry?.path_display || "").toLowerCase();
function validatePage(data) {
  if (!Array.isArray(data?.entries) || data.entries.length > 2000 || typeof data.has_more !== "boolean" ||
      typeof data.cursor !== "string" || !data.cursor) {
    throw new ProviderSyncError("dropbox", "Dropbox returned an incomplete inventory", { code: "invalid_inventory", kind: "retryable" });
  }
  for (const entry of data.entries) {
    if (!pathOf(entry).startsWith("/") || !["file", "folder", "deleted"].includes(entry?.[".tag"])) {
      throw new ProviderSyncError("dropbox", "Dropbox returned an invalid inventory entry", { code: "invalid_inventory", kind: "retryable" });
    }
  }
}

// Keep the inventory on disk, not in the credential record or an account-sized
// array. Text never enters the journal. A pending page and per-batch accepted
// bits survive process death; an unacknowledged body is downloaded again.
async function syncDropboxBatches({ accessToken, fetchImpl, cursor, rootPath, pathRoot, headers,
  checkpointPath, onBatch, onCheckpoint, deadlineAt = Infinity, nowMs = Date.now,
  deadlineReserveMs = 5_000, expectedFiles = null, resumeCheckpoint = null, resetCheckpoint = false, assertOwned = null }) {
  if (!checkpointPath || typeof onCheckpoint !== "function") throw new TypeError("Dropbox batching needs a private checkpoint path and saver");
  const { DatabaseSync } = await import("node:sqlite");
  const directory = dirname(checkpointPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new TypeError("Dropbox checkpoint directory must be a real directory");
  const info = lstatSync(checkpointPath, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.isSymbolicLink())) throw new TypeError("Dropbox checkpoint must be a regular private file");
  if (resumeCheckpoint && !info) throw new ProviderSyncError("dropbox", "the saved Dropbox inventory journal is missing; explicitly reset before restarting", { code: "checkpoint_missing", kind: "retryable" });
  // The database and SQLite sidecars must inherit the private directory's ACL.
  if (process.platform === "win32") {
    restrictWindowsDirectoryToCurrentUser(directory, { username: userInfo().username, label: "the Dropbox checkpoint directory" });
  }
  const db = new DatabaseSync(checkpointPath);
  try {
    if (process.platform !== "win32") chmodSync(checkpointPath, 0o600);
    // Avoid rewriting and deleting a rollback journal for every acknowledged
    // batch on Windows. FULL still syncs each commit before progress is saved.
    const journalMode = process.platform === "win32" ? "WAL" : "DELETE";
    db.exec(`PRAGMA journal_mode=${journalMode}; PRAGMA cache_size=-2048; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS inventory (path TEXT PRIMARY KEY, tag TEXT NOT NULL, entry TEXT NOT NULL,
        seq INTEGER NOT NULL, pending INTEGER NOT NULL, gap TEXT);
      CREATE INDEX IF NOT EXISTS pending_inventory ON inventory(pending, seq);
      CREATE TABLE IF NOT EXISTS removals (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pages (cursor TEXT PRIMARY KEY);`);
  } catch (error) {
    db.close();
    throw error;
  }
  const statements = new Map();
  const statement = sql => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  const get = key => { const row = statement("SELECT value FROM meta WHERE key=?").get(key); return row ? JSON.parse(row.value) : null; };
  const put = (key, value) => statement("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, JSON.stringify(value));
  const binding = createHash("sha256").update(JSON.stringify({ rootPath, pathRoot: pathRoot ?? null })).digest("hex");
  const transaction = fn => { db.exec("BEGIN IMMEDIATE"); try { fn(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; } };
  const progress = () => {
    const counts = get("counts") || { done: 0, total: 0, gaps: 0 };
    return { first_load: get("first_load"), files_done: counts.done, files_known: counts.total,
      coverage_gaps: counts.gaps, expected_files: Number.isSafeInteger(expectedFiles) && expectedFiles >= counts.total ? expectedFiles : null };
  };
  let savedProgress = false;
  const checkpoint = async (advanced = true) => {
    assertOwned?.();
    await onCheckpoint({ version: 1, binding, progress: progress() });
    savedProgress ||= advanced;
  };
  const controller = new AbortController();
  const budgetError = () => Object.assign(new Error("Dropbox daily runtime budget reached"), { code: "dropbox_budget_reached" });
  const checkBudget = (reserve = deadlineReserveMs) => {
    assertOwned?.();
    if (controller.signal.aborted || nowMs() + reserve >= deadlineAt) throw budgetError();
  };
  // The outer deadline also covers response bodies, which the shared provider
  // header timeout alone cannot bound. Pass cancellation through to real fetch.
  const bounded = async task => {
    checkBudget(0);
    if (!Number.isFinite(deadlineAt)) return task();
    let handle, abort;
    const expired = new Promise((_, reject) => {
      abort = () => reject(budgetError());
      controller.signal.addEventListener("abort", abort, { once: true });
      handle = setTimeout(() => { controller.abort(); reject(budgetError()); }, Math.max(1, deadlineAt - nowMs()));
    });
    try { return await Promise.race([Promise.resolve().then(task), expired]); }
    finally { clearTimeout(handle); controller.signal.removeEventListener("abort", abort); }
  };
  const boundedFetch = (url, init) => fetchImpl(url, { ...init,
    signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
  const documents = [], acceptedPaths = [];
  let bufferedBytes = 0;
  const flush = async () => {
    if (!documents.length) return;
    await bounded(() => onBatch(documents, { signal: controller.signal }));
    assertOwned?.();
    transaction(() => {
      const mark = statement("UPDATE inventory SET pending=0, gap=? WHERE path=?");
      const counts = get("counts");
      for (const item of acceptedPaths) { mark.run(item.gap, item.path); counts.done++; if (item.gap) counts.gaps++; }
      put("counts", counts);
    });
    documents.length = 0; acceptedPaths.length = 0; bufferedBytes = 0;
    await checkpoint();
    // Fast cached/injected reads can otherwise keep an entire walk in one
    // microtask turn, retaining completed stream/abort resources until its end.
    await new Promise(resolve => setImmediate(resolve));
  };
  let stopped = false;
  try {
    if (resumeCheckpoint && (resumeCheckpoint.binding !== binding || get("binding") !== binding || get("base_cursor") !== cursor)) {
      throw new TypeError("Dropbox checkpoint belongs to another path root or cursor");
    }
    if (resetCheckpoint || get("binding") !== binding || (get("base_cursor") !== cursor && !resumeCheckpoint &&
        !(get("finished") && cursor === get("next_cursor")))) {
      transaction(() => {
        db.exec("DELETE FROM inventory; DELETE FROM removals; DELETE FROM pages; DELETE FROM meta;");
        put("binding", binding); put("base_cursor", cursor); put("cursor", cursor);
        put("first_load", !cursor); put("pending_page", false); put("finished", false); put("seq", 0);
        put("counts", { done: 0, total: 0, gaps: 0 });
      });
    } else if (!resumeCheckpoint && get("finished") && cursor === get("next_cursor")) {
      transaction(() => {
        db.exec("DELETE FROM removals; DELETE FROM pages;");
        put("base_cursor", cursor); put("cursor", cursor); put("first_load", false);
        put("pending_page", false); put("finished", false);
      });
    }
    await checkpoint(false);
    while (!get("finished")) {
      checkBudget();
      if (!get("pending_page")) {
        const current = get("cursor");
        const marker = current || "__first__";
        if (statement("SELECT 1 FROM pages WHERE cursor=?").get(marker)) {
          throw new ProviderSyncError("dropbox", "Dropbox repeated a pagination cursor", { code: "pagination_loop", kind: "retryable" });
        }
        let data;
        try {
          ({ data } = await bounded(() => providerJson("dropbox", `${API}/files/list_folder${current ? "/continue" : ""}`, {
            accessToken, fetchImpl: boundedFetch, method: "POST", headers,
            body: current ? { cursor: current } : { path: rootPath, recursive: true, include_deleted: true,
              include_non_downloadable_files: true, limit: 2000 },
          })));
        } catch (error) {
          if (current && error instanceof ProviderSyncError && error.status === 409 && error.code === "reset") {
            throw new ProviderSyncError("dropbox", "the saved Dropbox cursor expired; explicitly reset and review removals. Dropbox error: reset.", { code: "cursor_expired", kind: "retryable", status: 409, cause: error });
          }
          throw error;
        }
        validatePage(data);
        if (data.has_more && (data.cursor === current || statement("SELECT 1 FROM pages WHERE cursor=?").get(data.cursor))) {
          throw new ProviderSyncError("dropbox", "Dropbox repeated a pagination cursor", { code: "pagination_loop", kind: "retryable" });
        }
        assertOwned?.();
        transaction(() => {
          statement("INSERT INTO pages VALUES (?)").run(marker);
          let seq = get("seq");
          const counts = get("counts");
          const upsert = statement("INSERT OR REPLACE INTO inventory VALUES (?, ?, ?, ?, ?, NULL)");
          const descendants = statement("UPDATE inventory SET tag='deleted', pending=0, gap=NULL WHERE path>=? AND path<?");
          const prior = statement("SELECT tag, pending, gap FROM inventory WHERE path=?");
          const children = statement("SELECT COUNT(*) AS total, COALESCE(SUM(pending=0),0) AS done, COALESCE(SUM(gap IS NOT NULL),0) AS gaps FROM inventory WHERE path>=? AND path<? AND tag='file'");
          for (const entry of data.entries) {
            const path = pathOf(entry), tag = entry[".tag"];
            if (tag === "deleted" || tag === "file") {
              statement("INSERT OR IGNORE INTO removals VALUES (?)").run(path);
              const removed = children.get(`${path}/`, `${path}0`);
              counts.total -= removed.total; counts.done -= removed.done; counts.gaps -= removed.gaps;
              descendants.run(`${path}/`, `${path}0`);
            }
            const old = prior.get(path);
            if (old?.tag === "file") { counts.total--; if (!old.pending) counts.done--; if (old.gap) counts.gaps--; }
            if (tag === "file") counts.total++;
            upsert.run(path, tag, JSON.stringify(entry), ++seq, tag === "file" ? 1 : 0);
          }
          put("counts", counts);
          put("seq", seq); put("next_cursor", data.cursor); put("has_more", data.has_more); put("pending_page", true);
        });
        await checkpoint();
      }
      // LIMIT bounds metadata too. Do not keep a statement iterator alive while
      // acknowledging batches or writing the journal.
      while (true) {
        const pending = statement("SELECT path, entry FROM inventory WHERE pending=1 ORDER BY seq LIMIT 20").all();
        if (!pending.length) break;
        for (const row of pending) {
          const entry = JSON.parse(row.entry), path = row.path, name = entry.name || path;
          // PDF's isolated parser can use 120 seconds. Admit it only while
          // that bound and the delivery reserve still fit today's allowance.
          let code = entry.is_downloadable === false ? "not_downloadable"
            : Number(entry.size) > PROVIDER_FILE_MAX_BYTES ? "file_too_large"
            : !canExtract(name) ? "unsupported_file_type" : null;
          const extractionReserve = !code && /\.pdf$/i.test(name) ? 120_000 + Math.max(2_000, deadlineReserveMs) : deadlineReserveMs;
          checkBudget(extractionReserve);
          let extracted;
          if (!code) {
            const downloadPath = entry.rev ? `rev:${entry.rev}` : entry.id || entry.path_lower || entry.path_display;
            const arg = JSON.stringify({ path: downloadPath }).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
            try {
              const { data } = await bounded(() => providerBytes("dropbox", `${CONTENT}/files/download`, {
                accessToken, fetchImpl: boundedFetch, method: "POST", maxResponseBytes: PROVIDER_FILE_MAX_BYTES,
                headers: { ...headers, "Dropbox-API-Arg": arg },
              }));
              // Download time is not parser time. Re-admit the isolated parser
              // after bytes arrive so its child cannot outlive today's budget.
              checkBudget(/\.pdf$/i.test(name) ? extractionReserve : 0);
              extracted = await bounded(() => extractProviderFile(data, name, { provider: "dropbox" }));
              if (!extracted.ok) code = extracted.code;
            } catch (error) {
              if (!(error instanceof ProviderSyncError) || error.code !== "response_too_large") throw error;
              code = "file_too_large";
            }
          }
          if (code && !Object.hasOwn(GAP_REASONS, code)) throw new TypeError("unknown Dropbox extraction gap");
          const document = providerEnvelope("dropbox", `path:${path}`, {
            title: code ? `Dropbox file not read: ${name}` : name,
            content: code ? `Dropbox file ${entry.path_display || path} was not read: ${GAP_REASONS[code]}. No facts or figures from this revision are available. This record describes a coverage gap, not the file contents.` : extracted.content,
            occurredAt: entry.server_modified || null, uri: `dropbox:${entry.path_display || path}`,
            metadata: { path, provider_id: entry.id || null, revision: entry.rev || null,
              provider_content_hash: entry.content_hash || null, size: Number(entry.size || 0),
              ...(code ? { dropbox_coverage_gap: code } : extracted.provenance) },
            textSource: code ? "unknown" : extracted.provenance.text_source,
            textReliable: code ? false : extracted.provenance.text_reliable,
          });
          // Keep source identity byte-for-byte even for a legal trailing space.
          document.source_id = `path:${path}`;
          const bytes = Buffer.byteLength(document.content, "utf8");
          if (documents.length && (documents.length >= 20 || bufferedBytes + bytes > 512 * 1024)) await flush();
          documents.push(document); acceptedPaths.push({ path, gap: code }); bufferedBytes += bytes;
        }
        await flush();
      }
      await flush();
      transaction(() => {
        put("cursor", get("next_cursor")); put("pending_page", false); put("finished", !get("has_more"));
      });
      await checkpoint();
    }
  } catch (error) {
    if (error.code !== "dropbox_budget_reached") { db.close(); throw error; }
    stopped = true;
    // Already extracted bodies may still fit the reserved delivery interval.
    // If delivery itself expires no accepted bit is set; replay stays safe.
    try { await flush(); } catch (flushError) { if (flushError.code !== "dropbox_budget_reached") { db.close(); throw flushError; } }
  }
  const counts = progress();
  const gapReasons = Object.fromEntries(statement("SELECT gap,COUNT(*) AS count FROM inventory WHERE tag='file' AND gap IS NOT NULL GROUP BY gap")
    .all().map(row => [row.gap, row.count]));
  const estimate = counts.expected_files ? ` of about ${counts.expected_files}` : ` of an as-yet-unknown total (at least ${counts.files_known} listed)`;
  const description = `${counts.first_load ? "first load" : "Dropbox refresh"}: ${counts.files_done}${estimate} files so far; ${counts.coverage_gaps} named coverage gaps`;
  const complete = !stopped && get("finished");
  const hasSource = id => typeof id === "string" && id.startsWith("path:/") && Boolean(statement("SELECT 1 FROM inventory WHERE path=? AND tag='file'").get(id.slice(5)));
  const hasRemoval = id => typeof id === "string" && id.startsWith("path:/") && Boolean(statement("SELECT 1 FROM removals WHERE path=?").get(id.slice(5)));
  const removals = complete ? statement("SELECT r.path FROM removals r LEFT JOIN inventory i ON i.path=r.path WHERE i.tag IS NULL OR i.tag!='file'")
    .all().map(row => ({ source_type: "dropbox", source_id: `path:${row.path}` })) : [];
  const result = providerSyncResult({ provider: "dropbox", documents: [], deletions: removals,
    proposedCursor: complete ? get("next_cursor") : null, complete, walkComplete: complete,
    reason: stopped ? description : null });
  return { ...result, dropbox_streamed: true, progress: counts, progress_detail: description,
    ...(stopped && savedProgress ? { budget_continuation: {
      ...(counts.first_load && counts.coverage_gaps === 0 ? {
        files_loaded: counts.files_done,
        ...(get("has_more") === false ? { files_total: counts.files_known } : {}),
      } : {}),
    } } : {}),
    coverage_incomplete: counts.coverage_gaps > 0, coverage_gap_count: counts.coverage_gaps,
    coverage_gap_reasons: gapReasons,
    provider_check_complete: complete, authoritative_snapshot: complete && get("first_load"),
    snapshot_has_source_id: hasSource, replacement_source_ids: [],
    dropbox_has_removals: complete && Boolean(statement("SELECT 1 FROM removals LIMIT 1").get()), removal_has_source_id: hasRemoval,
    warnings: counts.coverage_gaps ? [`${counts.coverage_gaps} Dropbox files were not read; each has a named coverage record.`] : [],
    close_checkpoint: () => db.close() };
}

function resultWithSafePartialCursor(options, cursorSafe, extras = {}) {
  const result = providerSyncResult(options);
  return Object.freeze({
    ...result,
    ...extras,
    cursor_can_advance: Boolean(result.cursor_can_advance && cursorSafe && options.proposedCursor),
  });
}

export async function syncDropbox({
  accessToken,
  fetchImpl = fetch,
  cursor = null,
  rootPath = "",
  pathRoot = null,
  onBatch = null,
  ...batchOptions
} = {}) {
  if (!accessToken) throw new TypeError("Dropbox accessToken is required");
  const headers = dropboxPathRootHeaders(pathRoot);
  if (typeof onBatch === "function") return syncDropboxBatches({ accessToken, fetchImpl, cursor, rootPath, pathRoot,
    headers, onBatch, ...batchOptions });
  const entriesByPath = new Map();
  const removedPaths = new Set();
  const observationOrder = new Map();
  const invalidatedAt = new Map();
  let sequence = 0;
  const documents = [];
  const deletions = [];
  const snapshotSourceIds = [];
  const gapCounts = new Map();
  const guard = createPaginationGuard("dropbox");
  const authoritativeSnapshot = !cursor;
  let current = cursor;
  let hasMore = true;
  while (hasMore) {
    const marker = current || "__first__";
    guard.visit(marker);
    const method = current ? "files/list_folder/continue" : "files/list_folder";
    let data;
    try {
      ({ data } = await providerJson("dropbox", `${API}/${method}`, {
        accessToken,
        fetchImpl,
        headers,
        method: "POST",
        body: current
          ? { cursor: current }
          : { path: rootPath, recursive: true, include_deleted: true, include_non_downloadable_files: true },
      }));
    } catch (error) {
      if (current && error instanceof ProviderSyncError && error.status === 409 && error.code === "reset") {
        throw new ProviderSyncError("dropbox", "the saved Dropbox cursor expired; run an explicit reset so the full inventory can be reconciled. Dropbox error: reset.", {
          kind: "retryable", status: 409, code: "cursor_expired", cause: error,
        });
      }
      throw error;
    }
    // A cursor window is an ordered change log, not a unique file listing.
    // Reduce it before downloading so a repeated path cannot produce duplicate
    // delivery identities or both a live document and its tombstone.
    if (!Array.isArray(data.entries) || typeof data.has_more !== "boolean") {
      throw new ProviderSyncError("dropbox", "Dropbox returned an incomplete inventory", {
        kind: "retryable", code: "invalid_inventory",
      });
    }
    for (const entry of data.entries) {
      const path = String(entry?.path_lower || entry?.path_display || "").toLowerCase();
      const tag = entry?.[".tag"];
      if (!path.startsWith("/") || !["file", "folder", "deleted"].includes(tag)) {
        throw new ProviderSyncError("dropbox", "Dropbox returned an invalid inventory entry", {
          kind: "retryable", code: "invalid_inventory",
        });
      }
      if (tag === "deleted" || tag === "file") {
        // File replacement also invalidates any old folder descendants.
        removedPaths.add(path);
        invalidatedAt.set(path, sequence + 1);
      }
      entriesByPath.set(path, entry);
      observationOrder.set(path, ++sequence);
    }
    if (!data.cursor) {
      throw new ProviderSyncError("dropbox", "Dropbox did not return a terminal cursor", {
        kind: "retryable", code: "missing_cursor",
      });
    }
    current = data.cursor;
    hasMore = data.has_more === true;
  }

  // The runtime expands these paths only against authenticated stored families
  // and excludes the final live inventory. It still requires exact removal review.
  for (const path of removedPaths) {
    deletions.push({ source_type: "dropbox", source_id: `path:${path}` });
  }
  for (const [path, entry] of entriesByPath) {
    if (entry[".tag"] !== "file") continue;
    // Ancestor ordering avoids a quadratic scan over all prior files for each
    // observation in a large folder. A later parent deletion wins.
    let ancestor = path.slice(0, path.lastIndexOf("/"));
    let invalidated = false;
    while (ancestor) {
      if ((invalidatedAt.get(ancestor) || 0) > observationOrder.get(path)) { invalidated = true; break; }
      ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
    }
    if (invalidated) continue;
    const sourceId = `path:${path}`;
    snapshotSourceIds.push(sourceId);
    const name = entry.name || path;
    let code = entry.is_downloadable === false ? "not_downloadable"
      : Number(entry.size) > PROVIDER_FILE_MAX_BYTES ? "file_too_large"
      : !canExtract(name) ? "unsupported_file_type" : null;
    let extracted;
    if (!code) {
      // A revision path binds the downloaded bytes to the listed metadata,
      // even if the file changes while this window is being read.
      const downloadPath = entry.rev ? `rev:${entry.rev}` : entry.id || entry.path_lower || entry.path_display;
      const arg = JSON.stringify({ path: downloadPath }).replace(/[\u007f-\uffff]/g,
        character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
      try {
        extracted = await downloadProviderFile({
          provider: "dropbox", url: `${CONTENT}/files/download`, accessToken, fetchImpl,
          name, method: "POST", headers: { ...headers, "Dropbox-API-Arg": arg },
        });
        if (!extracted.ok) code = extracted.code;
      } catch (error) {
        // A dishonest/missing size field still meets the streaming byte bound.
        // Auth, transport and rate failures must remain retryable failures.
        if (!(error instanceof ProviderSyncError) || error.code !== "response_too_large") throw error;
        code = "file_too_large";
      }
    }
    if (code) {
      gapCounts.set(code, (gapCounts.get(code) || 0) + 1);
      continue;
    }
    documents.push(providerEnvelope("dropbox", sourceId, {
      title: name, content: extracted.content, occurredAt: entry.server_modified || null,
      uri: `dropbox:${entry.path_display || path}`,
      metadata: {
        path, provider_id: entry.id || null, revision: entry.rev || null,
        provider_content_hash: entry.content_hash || null, size: Number(entry.size || 0),
        ...extracted.provenance,
      },
      textSource: extracted.provenance.text_source, textReliable: extracted.provenance.text_reliable,
    }));
  }
  // Exact live identities are retained; their old descendants may still need
  // removal. Carry those replacement paths separately to avoid a live conflict.
  const liveIds = new Set(snapshotSourceIds);
  const replacementPaths = deletions.filter(item => liveIds.has(item.source_id)).map(item => item.source_id);
  const finalDeletions = deletions.filter(item => !liveIds.has(item.source_id));

  const warnings = [];
  for (const [code, count] of gapCounts) {
    warnings.push(`${count} Dropbox file(s) were inventoried but not indexed because of ${code}.`);
  }
  return resultWithSafePartialCursor({
    provider: "dropbox", documents, deletions: finalDeletions, warnings,
    proposedCursor: current,
    deletionAuthority: "authoritative",
    complete: warnings.length === 0,
  }, true, {
    authoritative_snapshot: authoritativeSnapshot,
    snapshot_source_ids: snapshotSourceIds,
    replacement_source_ids: replacementPaths,
  });
}
