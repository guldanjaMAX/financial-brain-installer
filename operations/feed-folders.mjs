import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  posix as posixPath,
  win32 as win32Path,
} from "node:path";

import { retiredFolderLocationVariant } from "./folder-retirement.mjs";
import { REPORT_SOURCE_PREFIX, validateReportCompanyMap } from "./client-map.mjs";

export const MAX_FEED_FOLDERS = 6;
export const DEFAULT_FEED_FOLDERS = Object.freeze([
  Object.freeze({ name: "Client files", source: "client_files" }),
  Object.freeze({ name: "Transcripts", source: "transcripts" }),
]);

const nativeRealpath = realpathSync.native || realpathSync;

function feedFs(overrides = {}) {
  return {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    realpathNative: nativeRealpath,
    rmdirSync,
    statSync,
    ...overrides,
  };
}

function platformPath(platform) {
  return platform === "win32" ? win32Path : posixPath;
}

function normalizedPath(value, platform, pathApi = platformPath(platform), cwd = process.cwd()) {
  const raw = String(value || "");
  const absolute = pathApi.isAbsolute(raw) ? raw : pathApi.resolve(cwd, raw);
  const native = pathApi.normalize(absolute);
  const nativeRoot = pathApi.parse(native).root;
  let output = native.replace(/\\/gu, "/");
  const root = nativeRoot.replace(/\\/gu, "/");
  while (output.length > root.length && output.endsWith("/")) output = output.slice(0, -1);
  if (platform === "darwin" || platform === "win32") output = output.toLowerCase();
  return output;
}

function sameOrInside(child, parent) {
  if (!child || !parent) return false;
  if (child === parent) return true;
  return child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

function overlaps(left, right) {
  return sameOrInside(left, right) || sameOrInside(right, left);
}

function effectiveUploadFolderValues(corpus) {
  const declared = corpus?.folders ?? corpus?.paths ?? (corpus?.path ? [corpus.path] : []);
  if (!Array.isArray(declared)) throw new Error("corpora.upload.folders must be an array");
  return declared;
}

/** The loader's complete compatibility shape, shared by validation and mutation. */
export function uploadFolderEntriesOf(corpus) {
  return effectiveUploadFolderValues(corpus).map((entry) => {
    if (typeof entry === "string") return { path: entry, source: null, feed: false };
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("each corpora.upload.folders entry must be a path or an object");
    }
    return {
      path: entry.path, source: entry.source || null, feed: entry.feed === true,
      ...(entry.report_company !== undefined ? { report_company: entry.report_company } : {}),
    };
  });
}

function uploadFolderEntries(manifest) {
  return uploadFolderEntriesOf(manifest?.corpora?.upload);
}

function safeCanonicalPath(path, io, platform, pathApi, cwd = process.cwd()) {
  try {
    return normalizedPath(io.realpathNative(path), platform, pathApi, cwd);
  } catch {
    return normalizedPath(path, platform, pathApi, cwd);
  }
}

export function comparableFeedPath(path, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = options.pathApi || platformPath(platform);
  const io = feedFs(options.fs);
  if (typeof options.realpathNative === "function") io.realpathNative = options.realpathNative;
  return safeCanonicalPath(path, io, platform, pathApi, options.cwd || process.cwd());
}

export function feedPathSameOrInside(child, parent, options = {}) {
  return sameOrInside(comparableFeedPath(child, options), comparableFeedPath(parent, options));
}

export function feedPathsOverlap(left, right, options = {}) {
  return overlaps(comparableFeedPath(left, options), comparableFeedPath(right, options));
}

function isFilesystemRoot(path, platform, pathApi) {
  const native = pathApi.normalize(String(path));
  return normalizedPath(native, platform, pathApi) ===
    normalizedPath(pathApi.parse(native).root, platform, pathApi);
}

function inspectNamedPathComponents(path, io, platform, pathApi, { allowMissing = false } = {}) {
  const raw = String(path);
  const parsed = pathApi.parse(raw);
  const root = parsed.root;
  const tail = raw.slice(root.length);
  const parts = tail.split(platform === "win32" ? /[\\/]+/u : /\/+/u);
  let current = root;
  for (const component of parts.filter(Boolean)) {
    current = pathApi.join(current, component);
    let state;
    try {
      state = io.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        if (allowMissing) return;
        continue;
      }
      throw error;
    }
    if (state.isSymbolicLink?.()) {
      throw new Error("a symbolic link or reparse point cannot be a Brain feed");
    }
  }
}

function configuredNonUploadSources(manifest) {
  const sources = new Set();
  const local = manifest?.corpora?.local_folder;
  if (local && typeof local === "object" && !Array.isArray(local) &&
      (local.enabled === true || local.path || local.source || local.retired_at)) {
    sources.add(String(local.source || local.retired_source || "documents"));
  }
  const defaultNames = {
    calendar: "calendar",
    gmail: "gmail",
    google_drive: "drive",
    imessage: "imessage",
    iphone_backup: "iphone-backup",
    whatsapp: "whatsapp",
    zoom: "zoom",
  };
  for (const [key, corpus] of Object.entries(manifest?.corpora || {})) {
    if (["upload", "local_folder"].includes(key) || corpus?.enabled !== true) continue;
    sources.add(String(corpus.source || defaultNames[key] || key));
  }
  return sources;
}

export function reportCompanyMap(manifest, options = {}) {
  const watched = manifest?.corpora?.local_folder;
  const pathsOverlap = (left, right) => feedPathsOverlap(left, right, options);
  const map = validateReportCompanyMap(manifest?.corpora?.upload, uploadFolderEntries(manifest), {
    ...options, conflictsWithRoot: pathsOverlap, otherSources: [...configuredNonUploadSources(manifest)],
  });
  if (map && watched?.path && pathsOverlap(watched.path, map.root)) {
    throw new Error("the watched folder overlaps the dedicated QuickBooks report parent");
  }
  return map;
}

/** Only the approved parent and leaf are listed. The upload walker reads the files. */
export function inspectReportFolder(reportRoot, companyPath, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = options.pathApi || platformPath(platform);
  const io = feedFs(options.fs);
  for (const path of [reportRoot, companyPath]) {
    inspectNamedPathComponents(path, io, platform, pathApi);
    let canonical;
    try {
      if (!io.lstatSync(path).isDirectory()) throw new Error("not a directory");
      canonical = io.realpathNative(path);
    } catch {
      throw new Error("the approved QuickBooks report folder could not be read safely");
    }
    if (normalizedPath(path, platform, pathApi) !== normalizedPath(canonical, platform, pathApi)) {
      throw new Error("a linked or redirected path cannot be an approved QuickBooks report folder");
    }
    const cloudReason = cloudManagedReason(canonical, platform);
    if (cloudReason) throw new Error(cloudReason);
  }

  let parentEntries;
  let companyEntries;
  try {
    parentEntries = io.readdirSync(reportRoot, { withFileTypes: true });
    companyEntries = io.readdirSync(companyPath, { withFileTypes: true });
  } catch {
    throw new Error("the approved QuickBooks report directory could not be read");
  }
  if (parentEntries.some((entry) => !entry.isDirectory())) {
    throw new Error("the QuickBooks report parent contains a loose file or link");
  }
  if (companyEntries.some((entry) => !entry.isFile() || /\.qb[wbm](?:\.|$)/iu.test(entry.name))) {
    throw new Error("the company report folder must contain only loose report files, without links, subfolders, or QuickBooks working copies or backups");
  }
}

function cloudManagedReason(path, platform) {
  const normalized = String(path || "").replace(/\\/gu, "/").toLowerCase();
  if (platform === "darwin") {
    const roots = [
      "/library/mobile documents",
      "/library/cloudstorage",
      "/library/application support/clouddocs",
      "/library/fileprovider",
      "/library/containers/com.apple.clouddocs",
    ];
    if (roots.some((root) => normalized.includes(`${root}/`) || normalized.endsWith(root)) ||
        /\/(?:icloud drive)(?:\/|$)/u.test(normalized)) {
      return "iCloud, CloudDocs, Mobile Documents, and File Provider roots cannot be Brain feeds";
    }
  }
  if (platform === "win32" &&
      /\/(?:onedrive(?: - [^/]+)?|icloud ?drive|cloudstorage)(?:\/|$)/u.test(normalized)) {
    return "cloud-synced File Provider roots cannot be Brain feeds";
  }
  return null;
}

function retiredUploadRoots(manifest) {
  const upload = manifest?.corpora?.upload;
  if (!upload || typeof upload !== "object" || Array.isArray(upload) ||
      typeof upload.retired_at !== "string" || !upload.retired_at.trim()) return [];
  try {
    return uploadFolderEntries(manifest).map((entry) => entry.path).filter(Boolean);
  } catch {
    return [];
  }
}

function feedDecision(callback, path, source, outcome, reason = null) {
  callback?.(Object.freeze({ path: String(path), source: String(source), outcome, reason }));
}

/** Remove one declared feed without inspecting its files or changing upload policy. */
export function prepareFeedRemoval(manifest, source, options = {}) {
  const refuse = (message) => {
    feedDecision(options.onDecision, "", source, "refused", message);
    throw new Error(`${message}. Nothing changed.`);
  };
  let folders;
  try {
    folders = uploadFolderEntries(manifest);
  } catch (error) {
    return refuse(String(error?.message || error));
  }
  const matches = folders.flatMap((entry, index) => entry.feed && entry.source === source ? [index] : []);
  if (!matches.length) return refuse(`No feed has source ${source}`);
  if (matches.length !== 1) {
    return refuse(`More than one feed has source ${source} (entries ${matches.map((index) => index + 1).join(", ")})`);
  }
  const index = matches[0];
  const intended = JSON.parse(JSON.stringify(manifest));
  // Upload also carries manual roots and exclusion policy. Even the final
  // feed removal changes only the selected array entry, never that policy.
  intended.corpora.upload.folders = effectiveUploadFolderValues(manifest.corpora.upload)
    .filter((_, entryIndex) => entryIndex !== index);
  feedDecision(options.onDecision, folders[index].path, source, "accepted");
  return Object.freeze({ changed: true, path: folders[index].path, source, manifest: intended });
}

/**
 * Validate one owner-selected landing folder without reading any file below it.
 * The returned path is the canonical directory identity persisted in the
 * manifest. Every refusal happens before a manifest or directory write.
 */
export function prepareFeedAddition(manifest, requestedPath, source, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = options.pathApi || platformPath(platform);
  const io = feedFs(options.fs);
  const notify = options.onDecision;
  const rawPath = typeof requestedPath === "string" ? requestedPath.trim() : "";
  const sourceName = typeof source === "string" ? source.trim() : "";
  const refuse = (message) => {
    feedDecision(notify, rawPath, sourceName, "refused", message);
    throw new Error(`${message}. Nothing changed.`);
  };

  if (!rawPath || !pathApi.isAbsolute(rawPath)) {
    return refuse("a feed path must be absolute");
  }
  if (isFilesystemRoot(rawPath, platform, pathApi)) {
    return refuse("a filesystem root cannot be a Brain feed");
  }
  const cloudReason = cloudManagedReason(rawPath, platform);
  if (cloudReason && !options.chosenLocationOnly) return refuse(cloudReason);

  let folders;
  let map;
  try {
    folders = uploadFolderEntries(manifest);
    map = reportCompanyMap(manifest, options);
  } catch (error) {
    return refuse(String(error?.message || error));
  }
  if (map && (sourceName.startsWith(REPORT_SOURCE_PREFIX) || feedPathsOverlap(rawPath, map.root, options))) {
    return refuse("QuickBooks report folders and source IDs require an explicit manifest company mapping");
  }
  const lexical = normalizedPath(rawPath, platform, pathApi);
  const local = manifest?.corpora?.local_folder;
  if (local && typeof local === "object" && !Array.isArray(local) &&
      typeof local.retired_at === "string" && local.retired_at.trim()) {
    for (const retiredPath of [local.retired_path, local.retired_identity?.realpath, local.path]) {
      if (retiredPath && overlaps(lexical, normalizedPath(retiredPath, platform, pathApi))) {
        return refuse("the selected path overlaps a retired watched folder");
      }
    }
  }
  for (const retiredPath of retiredUploadRoots(manifest)) {
    if (overlaps(lexical, normalizedPath(retiredPath, platform, pathApi))) {
      return refuse("the selected path overlaps a retired feed root");
    }
  }

  // Declared paths remain safety boundaries even when temporarily absent. A
  // missing drive must not make its parent eligible as a different feed.
  for (const existing of folders) {
    if (!existing.path) continue;
    const declared = safeCanonicalPath(existing.path, io, platform, pathApi);
    if (lexical === normalizedPath(existing.path, platform, pathApi) &&
        (existing.source || "upload") === sourceName && (existing.feed || options.chosenLocationOnly)) {
      // Still inspect the live root below. An idempotent rerun must not bless a
      // directory that was replaced by a link since the first declaration.
      continue;
    }
    if (overlaps(lexical, declared)) {
      return refuse("the selected path is a parent or child of another declared feed");
    }
  }

  try {
    inspectNamedPathComponents(rawPath, io, platform, pathApi, { allowMissing: options.allowMissing === true });
  } catch (error) {
    return refuse(String(error?.message || error));
  }
  const exists = io.existsSync(rawPath);
  if (!exists && !options.allowMissing) return refuse("the selected feed folder does not exist");
  let canonical = rawPath;
  if (exists) {
    let named;
    try {
      named = io.lstatSync(rawPath);
    } catch {
      return refuse("the selected feed folder could not be inspected safely");
    }
    if (named.isSymbolicLink?.()) return refuse("a symbolic link or reparse point cannot be a Brain feed");
    if (!named.isDirectory?.()) return refuse("the selected feed path is not a folder");
    try {
      canonical = io.realpathNative(rawPath);
    } catch {
      return refuse("the selected feed folder could not be resolved safely");
    }
    const resolvedCloudReason = cloudManagedReason(canonical, platform);
    if (resolvedCloudReason && !options.chosenLocationOnly) return refuse(resolvedCloudReason);
    if (local && typeof local === "object" && !Array.isArray(local) &&
        typeof local.retired_at === "string" && local.retired_at.trim()) {
      const variant = retiredFolderLocationVariant(local, canonical, {
        platform,
        path: pathApi,
        fs: io,
      });
      if (variant) return refuse("the selected path overlaps a retired watched folder");
    }
  }

  // Physical chosen folders use the residency-aware walker and a bound root.
  // Reuse the path, retirement and report-boundary checks above without
  // granting cloud paths to ordinary landing feeds.
  if (options.chosenLocationOnly) return { path: canonical };
  const canonicalNormalized = normalizedPath(canonical, platform, pathApi);
  const exact = folders.find((entry) => entry.path &&
    safeCanonicalPath(entry.path, io, platform, pathApi) === canonicalNormalized);
  if (exact) {
    if (exact.source === sourceName && exact.feed) {
      feedDecision(notify, canonical, sourceName, "accepted", "already-declared");
      return Object.freeze({ changed: false, path: canonical, source: sourceName, manifest });
    }
    return refuse("the selected path is already declared with different feed settings");
  }
  if (folders.some((existing) => String(existing.source || "upload") === sourceName)) {
    return refuse(`source ${sourceName} is already assigned to another folder`);
  }
  if (configuredNonUploadSources(manifest).has(sourceName)) {
    return refuse(`source ${sourceName} is reserved by another configured source`);
  }
  for (const existing of folders) {
    if (!existing.path) continue;
    if (overlaps(canonicalNormalized, safeCanonicalPath(existing.path, io, platform, pathApi))) {
      return refuse("the selected path is a parent or child of another declared feed");
    }
  }
  if (folders.filter((folder) => folder.feed && folder.report_company === undefined).length >= MAX_FEED_FOLDERS) {
    return refuse(`this Brain already has the maximum of ${MAX_FEED_FOLDERS} feeds`);
  }

  const intended = JSON.parse(JSON.stringify(manifest));
  if (!intended.corpora || typeof intended.corpora !== "object" || Array.isArray(intended.corpora)) {
    intended.corpora = {};
  }
  const previousUpload = intended.corpora.upload;
  if (!previousUpload || typeof previousUpload !== "object" || Array.isArray(previousUpload)) {
    intended.corpora.upload = {};
  }
  const priorFolderValues = effectiveUploadFolderValues(previousUpload)
    .map((entry) => JSON.parse(JSON.stringify(entry)));
  intended.corpora.upload.enabled = true;
  intended.corpora.upload.folders = [
    ...priorFolderValues,
    { path: canonical, source: sourceName, feed: true },
  ];
  delete intended.corpora.upload.path;
  delete intended.corpora.upload.paths;
  feedDecision(notify, canonical, sourceName, "accepted", "add");
  return Object.freeze({ changed: true, path: canonical, source: sourceName, manifest: intended });
}

/** Create only the missing empty directories for the explicit default-feeds action. */
export function createDefaultFeedDirectories(options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = options.pathApi || platformPath(platform);
  const io = feedFs(options.fs);
  const home = options.home || homedir();
  const parent = pathApi.join(home, "Brain Feeds");
  const targets = DEFAULT_FEED_FOLDERS.map((feed) => ({
    ...feed,
    path: pathApi.join(parent, feed.name),
  }));
  const allowNonEmpty = new Set([...(options.allowNonEmpty || [])].map(String));
  const nonEmptyIsAllowed = (path) => {
    if (allowNonEmpty.has(String(path))) return true;
    try { return allowNonEmpty.has(String(io.realpathNative(path))); } catch { return false; }
  };
  const created = [];
  const rollback = () => {
    for (const path of [...created].reverse()) {
      try { io.rmdirSync(path); } catch { /* preserve the primary failure */ }
    }
  };
  try {
    for (const path of [parent, ...targets.map((target) => target.path)]) {
      inspectNamedPathComponents(path, io, platform, pathApi, { allowMissing: true });
    }
    if (io.existsSync(parent)) {
      const parentState = io.lstatSync(parent);
      if (parentState.isSymbolicLink?.() || !parentState.isDirectory?.()) {
        throw new Error("the Brain Feeds parent is not one safe local folder");
      }
      const allowedNames = new Set(DEFAULT_FEED_FOLDERS.map((feed) => feed.name));
      const unexpected = io.readdirSync(parent).filter((name) => !allowedNames.has(String(name)));
      if (unexpected.length) {
        throw new Error("the existing Brain Feeds parent contains other material; nothing was changed");
      }
    }
    for (const path of [parent, ...targets.map((target) => target.path)]) {
      if (io.existsSync(path)) {
        const state = io.lstatSync(path);
        if (state.isSymbolicLink?.()) {
          throw new Error("a symbolic link or reparse point cannot be used for Brain Feeds");
        }
        if (!state.isDirectory?.()) throw new Error("a Brain Feeds path exists but is not a folder");
        if (path !== parent && !nonEmptyIsAllowed(path) && io.readdirSync(path).length) {
          throw new Error("an existing landing folder is not empty; nothing was changed");
        }
        continue;
      }
      io.mkdirSync(path);
      created.push(path);
    }
    return Object.freeze({ parent, targets: Object.freeze(targets), created: Object.freeze(created), rollback });
  } catch (error) {
    rollback();
    throw error;
  }
}

/** Counts only regular files and never returns a name from inside the feed. */
export function inspectFeedFolder(entry, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = options.pathApi || platformPath(platform);
  const io = feedFs(options.fs);
  const path = String(entry?.path || "");
  const source = String(entry?.source || "");
  if (!path || !io.existsSync(path)) {
    return Object.freeze({ path, source, exists: false, fileCount: 0, newestFileTime: null, readable: false });
  }
  if (entry.report_company !== undefined) {
    try {
      inspectReportFolder(options.reportRoot, path, options);
    } catch {
      return Object.freeze({ path, source, exists: true, fileCount: null, newestFileTime: null, readable: false });
    }
  }
  let root;
  try {
    root = io.lstatSync(path);
  } catch {
    return Object.freeze({ path, source, exists: true, fileCount: null, newestFileTime: null, readable: false });
  }
  if (root.isSymbolicLink?.() || !root.isDirectory?.()) {
    return Object.freeze({ path, source, exists: true, fileCount: null, newestFileTime: null, readable: false });
  }
  let fileCount = 0;
  let newestMs = null;
  let readable = true;
  const visit = (directory) => {
    let entries;
    try {
      entries = io.readdirSync(directory, { withFileTypes: true });
    } catch {
      readable = false;
      return;
    }
    for (const child of entries) {
      const full = pathApi.join(directory, child.name);
      if (child.isSymbolicLink?.()) continue;
      if (child.isDirectory?.()) {
        if (entry.report_company === undefined) visit(full);
      } else if (child.isFile?.()) {
        fileCount += 1;
        try {
          const state = io.statSync(full);
          const time = Number(state.mtimeMs ?? state.mtime?.getTime?.());
          if (Number.isFinite(time) && (newestMs === null || time > newestMs)) newestMs = time;
        } catch {
          readable = false;
        }
      }
    }
  };
  visit(path);
  return Object.freeze({
    path,
    source,
    exists: true,
    fileCount,
    newestFileTime: newestMs === null ? null : new Date(newestMs).toISOString(),
    readable,
  });
}

export function declaredFeeds(manifest) {
  return uploadFolderEntries(manifest).filter((entry) => entry.feed === true);
}
