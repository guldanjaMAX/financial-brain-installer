import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, posix } from "node:path";
import { withManifestSettingsLock } from "./manifest-settings-lock.mjs";
import { writeManifestAtomically } from "./folder-retirement.mjs";
import { photoMime, PHOTOS_OFF_LINE } from "../worker/src/lib/folder-photo-format.js";
import * as google from "../connectors/google-drive.mjs";

const usage = "Use brain folder load <manifest> with one folder name, Drive ID, or absolute path.";
const stop = message => { throw new Error(message); };
const safeLabel = value => typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f]/u.test(value);
const sameParts = (a, b) => a.length === b.length && a.every((part, index) => part === b[index]);

function selector(argv, home) {
  const [flag, value] = argv;
  if (argv.length !== 2 || !safeLabel(value)) stop(usage);
  if (flag === "--name") return { name: value };
  if (flag === "--drive-id" && /^[\w-]+$/u.test(value)) return { id: value };
  if (flag !== "--path") stop(usage);
  const path = value.startsWith("~/") ? home + value.slice(1) : value;
  const mounts = posix.join(home, "Library/CloudStorage") + "/";
  if (!path.startsWith(mounts + "GoogleDrive-")) return { path };
  const [mount, area, ...folders] = path.slice(mounts.length).replace(/\/+$/u, "").split("/");
  if (!["My Drive", "Shared drives"].includes(area) || folders.some(part => !part || part === "." || part === "..")) {
    stop("Choose a folder inside My Drive or Shared drives.");
  }
  if (area === "Shared drives" && !folders.length) stop("Choose a single shared drive or a folder inside it.");
  return { mountAccount: mount.slice("GoogleDrive-".length), area, folders,
    ...(folders.length ? {name: folders.at(-1)} : {id: "root"}) };
}

// Re-read candidate ancestry through the same granted token. Never resolve a
// desktop path by basename alone, follow a shortcut, or promote an excluded
// ancestor into a new root. An incomplete listing fails before settings change.
export async function resolveDriveFolder(selection, getToken, policy, drive = google) {
  if (selection.mountAccount !== undefined) {
    const about = await drive.api(getToken, "/about", {search:{fields:"user(emailAddress)"}});
    if (!about.user?.emailAddress || about.user.emailAddress.toLowerCase() !== selection.mountAccount.toLowerCase()) {
      stop("This Drive for desktop folder belongs to a different or unverified Google account.");
    }
  }
  const root = await drive.getFileMetadata(getToken, "root");
  if (!root?.id || root.trashed || root.mimeType !== google.FOLDER_MIME) stop("Google Drive could not verify My Drive.");
  const cache = new Map([[root.id, root]]);
  const get = async id => {
    if (!cache.has(id)) cache.set(id, await drive.getFileMetadata(getToken, id));
    const folder = cache.get(id);
    if (folder?.id !== id) stop("Google Drive could not verify a folder's identity.");
    return folder;
  };
  const candidates = [];
  if (selection.id) candidates.push(await get(selection.id === "root" ? root.id : selection.id));
  else {
    const literal = selection.name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const query = `trashed = false and mimeType = '${google.FOLDER_MIME}' and name = '${literal}'`;
    for await (const row of drive.listFiles(getToken, {query})) {
      if (row?.id && row.name === selection.name) candidates.push(await get(row.id));
    }
  }
  const matches = new Map();
  for (const leaf of candidates) {
    if (selection.name && leaf.name !== selection.name) continue;
    const chain = [], seen = new Set();
    let item = leaf;
    while (item) {
      if (seen.has(item.id) || seen.size > 100) stop("Google Drive could not verify the folder hierarchy.");
      if (item.trashed || item.mimeType !== google.FOLDER_MIME || !safeLabel(item.name)) break;
      seen.add(item.id);
      chain.unshift(item);
      if (item.id === root.id || item.id === leaf.driveId || !item.parents?.length) break;
      if (!Array.isArray(item.parents) || item.parents.length !== 1) stop("Google Drive returned an ambiguous folder hierarchy.");
      item = await get(item.parents[0]);
    }
    if (!chain.length || chain[0] !== item || google.excludedDriveAncestry(chain, policy)) continue;
    const myDrive = chain[0].id === root.id;
    const shared = Boolean(leaf.driveId && chain[0].id === leaf.driveId);
    const area = myDrive ? "My Drive" : shared ? "Shared drives" : "Shared with me";
    const names = (myDrive ? chain.slice(1) : chain).map(folder => folder.name);
    if (selection.area && (selection.area !== area || !sameParts(selection.folders, names))) continue;
    matches.set(leaf.id,{id:leaf.id, path:[area,...names].join(" / ")});
  }
  const ordered = [...matches.values()].sort((a,b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
  const pathCounts = new Map();
  for (const {path} of ordered) pathCounts.set(path,(pathCounts.get(path) || 0)+1);
  return ordered.map(match => {
    if (pathCounts.get(match.path) === 1) return match;
    const modified = cache.get(match.id)?.modifiedTime;
    return {...match, open_url:"https://drive.google.com/drive/folders/"+encodeURIComponent(match.id),
      ...(typeof modified === "string" && Number.isFinite(Date.parse(modified)) ? {modified_at:new Date(modified).toISOString()} : {})};
  });
}

export function folderLoadCounts() {
  const items = new Map();
  return {
    accepted(id, kind) { items.set(id, {kind}); },
    skipped(id, code, name) {
      if (code === "photos_off") return items.set(id,{off:true});
      const type = photoMime(extname(String(name || "")).toLowerCase())?.slice(6).toUpperCase();
      const ext = extname(String(name || "")).slice(1).toUpperCase();
      const reasons = { photo_ocr_off:"scan reader off", photo_page_limit:"over scan page limit", photo_too_large:"photo over 40 MiB", photo_unreadable:"unreadable photo",
        download_limit:"file too large", quality_refused:"unreadable text", source_policy:"excluded", credential_refused:"private credentials",
        owner_removed:"previously removed", cloud_file_waiting:"waiting for download", unread_input_held:"waiting for another read" };
      const why = type && code === "photo_unreadable" ? "unreadable "+type :
        type && code === "photo_page_limit" ? type+" over scan page limit" : reasons[code] ||
        (["unsupported_extension","unsupported_format","non_text_media","unsupported_tiff","unsupported_heic"].includes(code) && /^[A-Z0-9]{1,12}$/.test(ext)
          ? ext : String(code || "unreadable file").replace(/_/g," "));
      items.set(id,{why});
    },
    line() {
      let loaded = 0, scans = 0, photos = 0, aside = 0, leftOut = 0;
      const reasons = new Map();
      for (const item of items.values()) {
        if (item.off) leftOut++;
        else if (item.why) { aside++; reasons.set(item.why,(reasons.get(item.why) || 0)+1); }
        else { loaded++; if (["ocr","photo"].includes(item.kind)) scans++; if (item.kind === "photo") photos++; }
      }
      const detail = [...reasons].sort(([a],[b]) => a.localeCompare(b)).map(([key,n]) => n+" "+key).join(", ");
      return `Loaded ${loaded}, read by scan reader ${scans}, photos ${photos}, set aside ${aside}${detail ? " ("+detail+")" : ""}.` +
        (leftOut ? ` ${leftOut} left out on purpose. ${PHOTOS_OFF_LINE}` : "");
    },
  };
}

function dailyCovers(status, target) {
  const source = status?.plan?.sources?.find(row => row.key === target.key);
  if (!source || source.status !== "ready" || !source.source_names?.includes(target.source)) return false;
  // The daily planner assigns this owner only after native legacy readback.
  if (source.owner === "existing-local-scheduler") return true;
  const s = status.schedule;
  return source.owner === "daily-task" && status.plan.ready === true && s?.installed && s.enabled && s.verified &&
    s.plan_matches_registered_definition === true && s.registered_node_usable === true &&
    s.registered_runner_usable === true && !s.needs_refresh;
}

export async function loadFolder(manifestPath, argv, deps) {
  const choice = selector(argv, deps.home ?? homedir());
  const bytes = readFileSync(manifestPath);
  const manifest = JSON.parse(bytes);
  let target;
  if (choice.path) {
    target = deps.localTarget(manifest, choice.path);
  } else {
    if (manifest.operations?.cloud_google_enabled === true) {
      const owner = await deps.driveOwner(manifest);
      if (owner?.code !== "unmanaged") return {status:"partial", line:folderLoadCounts().line() +
        " Cloud refresh manages this Drive folder list. Daily coverage for the requested folder is unverified."};
    }
    const config = manifest.corpora?.google_drive ?? {};
    const roots = config.root_folder_ids ?? [];
    if (!Array.isArray(roots)) stop("The saved Drive folder list could not be read.");
    // Validate exclusion files even when this is the first selected root.
    const updated = structuredClone(manifest);
    updated.corpora ??= {};
    const next = updated.corpora.google_drive = {...config,enabled:true,root_folder_ids:[...roots]};
    const policy = deps.drivePolicy({...updated,corpora:{...updated.corpora,
      google_drive:{...next,root_folder_ids:roots.length ? roots : ["root"]}}}, manifestPath);
    const matches = await resolveDriveFolder(choice, deps.getToken(), policy, deps.drive);
    if (!matches.length) stop("No matching folder was found in the connected Drive scope.");
    if (matches.length > 1) return {status:"choose", matches};
    const id = matches[0].id;
    if (!roots.includes(id)) next.root_folder_ids.push(id);
    target = {manifest:updated,key:"google_drive",source:"drive",id};
  }
  const selections = target.manifest.operations?.daily_refresh?.sources;
  if (selections && !Object.hasOwn(selections,target.key)) {
    const existing = await deps.existingOwners(target.manifest);
    if (!existing.includes(target.key)) selections[target.key] = {state:"selected"};
  }
  await deps.sourceLock({manifestPath,sourceName:target.source}, async lease => {
    lease.assertOwned();
    if (!readFileSync(manifestPath).equals(bytes)) stop("Folder settings changed. Retry this folder load.");
    if (JSON.stringify(target.manifest) !== JSON.stringify(manifest)) {
      withManifestSettingsLock(manifestPath, () => writeManifestAtomically(manifestPath, target.manifest, {
        expectedOriginalBytes:bytes,backupTag:"folder-load",includeMilliseconds:true,operationLabel:"folder load",
      }));
    }
  });
  let scheduled = false;
  try {
    const prior = await deps.daily("status");
    scheduled = dailyCovers(prior, target);
    const row = prior.plan?.sources?.find(s => s.key === target.key);
    if (!scheduled && row?.owner === "daily-task" && row.status === "ready") {
      await deps.daily("on");
      scheduled = dailyCovers(await deps.daily("status"), target);
    }
  } catch { /* The scoped initial load can still complete. */ }
  const counts = folderLoadCounts();
  const daily = scheduled ? "Daily refresh will check for new files." : "Daily refresh for this folder is unverified.";
  let complete = false, hold = "";
  try {
    const result = await deps.ingest(JSON.parse(readFileSync(manifestPath)), target, counts);
    complete = (result?.folder_check_complete ?? result?.complete) === true;
    if (!complete) hold = " The folder check is incomplete.";
  } catch (error) {
    if (error.code === "storage_full" || error.code === "storage_wait") throw error;
    hold = error.llm_cap_exceeded ? " " + error.message : " The folder load stopped before completion.";
  }
  return { status: complete && scheduled ? "complete" : "partial", line: counts.line() + hold + " " + daily };
}
