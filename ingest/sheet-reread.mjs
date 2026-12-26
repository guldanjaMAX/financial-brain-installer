import { extensionOf } from "./extract.mjs";

export const SHEET_READER = "column-names-1";
const SHEETS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls"]);
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const PER_DAY = 10;
const RESTORE = "sheet_reader_changed";

// Snapshot only old acceptances. A new source starts empty, and accepting a
// changed file through normal ingestion also retires its pending second read.
// Keep the real version and proof intact until the replacement is accepted.
export function readSheetsAgain(state, { now, sheetOf = key => ({ name: key }) }) {
  if (state.sheet_reader !== SHEET_READER) {
    const pending = {};
    for (const [key, version] of Object.entries(state.done || {})) {
      if (!version) continue;
      const file = sheetOf(key, version);
      if (file && (file.mimeType === GOOGLE_SHEET || SHEETS.has(extensionOf(file.name)))) pending[key] = true;
    }
    state.sheet_rechecks = pending;
    state.sheet_reader = SHEET_READER;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  return key => {
    if (state.sheet_rechecks?.[key] !== true || state.unread_inputs?.items?.[key] ||
        state.skipped?.[key] || state.ingest_pending_families?.[key]) return false;
    if (!state.sheet_budget || day > state.sheet_budget.day) state.sheet_budget = { day, used: 0 };
    if (state.sheet_budget.used >= PER_DAY) return false;
    state.sheet_budget.used++;
    return true;
  };
}

export const restoringSheet = (state, key) => state.drive_restore_pending?.[key]?.reason === RESTORE;
export function finishSheet(state, key) {
  delete state.sheet_rechecks?.[key];
  if (restoringSheet(state, key)) delete state.drive_restore_pending[key];
}

// Let the ordinary recovery path check current metadata, scope, owner removals,
// and the stored family. A carry-over must not create ten more slots on restart.
export function queueDriveSheets(state, source, now, validId) {
  const prefix = source + ":";
  const take = readSheetsAgain(state, { now, sheetOf(key, version) {
    if (!key.startsWith(prefix) || !validId(key.slice(prefix.length))) return;
    try {
      const fields = JSON.parse(version);
      if (Array.isArray(fields)) return { name: fields[2], mimeType: fields[3] };
    } catch { /* Opaque versions provide no evidence of file type. */ }
  } });
  const restores = state.drive_restore_pending ||= {};
  const carried = Object.keys(restores).filter(key => restoringSheet(state, key)).length;
  const day = new Date(now).toISOString().slice(0, 10);
  if (carried && (!state.sheet_budget || day > state.sheet_budget.day)) state.sheet_budget = { day, used: carried };
  let room = PER_DAY - carried;
  for (const key of Object.keys(state.sheet_rechecks || {})) {
    if (room <= 0) break;
    const id = key.slice(prefix.length);
    if (!key.startsWith(prefix) || !validId(id) || !state.done[key] || restores[key] ||
        state.drive_failures?.[key] || state.drive_pending_removals?.[key] || !take(key)) continue;
    restores[key] = { id, reason: RESTORE };
    delete state.sheet_rechecks[key];
    room--;
  }
}

// Folder walks already extract before comparing the saved byte hash. Prove
// the common unchanged case during that read instead of uploading it again.
// Both readers used the same labels for a simple first-row header above a
// number. Every sheet in a workbook must qualify, with no missing cells.
export function sameSheetLayout() {
  let seen = false, same = true;
  return {
    observe(names, from, rows) {
      seen = true;
      same &&= from === 1 && names?.length > 0 &&
        names.every(name => /^[A-Za-z][A-Za-z0-9 _./()-]{0,79}$/.test(name)) &&
        rows.slice(0, 25).some(row => row.some((cell, i) => i < names.length && !/^(yes|no|true|false)$/i.test(names[i]) && /^[+-]?\d+(?:\.\d+)?$/.test(String(cell).trim()))) &&
        rows.every(row => row.length === names.length && Array.from(row).every(cell => String(cell ?? "").trim()));
    },
    unchanged: () => seen && same,
  };
}
