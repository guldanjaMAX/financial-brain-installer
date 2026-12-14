export type BrainSettingsStatus = {
  ocr_enabled?: unknown;
  daily?: { age_hours?: unknown; result?: unknown } | null;
  drive?: { folder_selections?: unknown; last_ingest_at?: unknown; multiple_sources?: unknown } | null;
};

const results = new Map([
  ["complete", "complete"], ["partial", "partial"], ["deferred", "deferred"],
  ["failed", "failed"], ["definition_obsolete", "schedule needs updating"],
]);

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Validate each field independently. An incomplete receipt can still carry
// a confirmed OCR policy, and a last load proves nothing about the schedule.
export function brainSettingsText(status?: BrainSettingsStatus | null) {
  const enabled = status?.ocr_enabled;
  const age = status?.daily?.age_hours;
  const result = typeof status?.daily?.result === "string" ? results.get(status.daily.result) : undefined;
  const drive = status?.drive;
  const folders = drive?.folder_selections;
  const stamp = drive?.last_ingest_at;
  const time = typeof stamp === "string" ? Date.parse(stamp) : NaN;
  const loaded = Number.isFinite(time) && new Date(time).toISOString() === stamp
    ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null;
  return {
    ocr: typeof enabled === "boolean" ? enabled ? "On" : "Off" : "Unconfirmed",
    daily: count(age) && result
      ? `Last reported run ${age === 0 ? "less than an hour ago" : `${age} hour${age === 1 ? "" : "s"} ago`} · ${result}.`
      : "Last run unavailable.",
    folders: !count(folders) ? "Folder count unavailable" : drive?.multiple_sources === true
      ? `${folders} folder selections across Drive sources`
      : `${folders} ${folders === 1 ? "folder" : "folders"} selected`,
    loaded: loaded ? `Last recorded load ${loaded}.` : "Last load unavailable.",
  };
}
