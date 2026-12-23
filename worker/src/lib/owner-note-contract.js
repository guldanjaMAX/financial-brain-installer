/** Fixed identity and public provenance for conversational owner notes. */
import { ownerMoneyDay } from "./money-format.js";

export const OWNER_NOTES_SOURCE = "owner-notes";
export const OWNER_NOTES_KIND = "owner-notes";
export const OWNER_NOTES_ROUTE = "/api/admin/brain/owner-notes";
const OWNER_NOTE_SAVED = "owner_note:saved";

/**
 * The owner's calendar day on which a note was saved. A note has no fact date
 * unless its own words give one, so this never becomes its document date. It
 * tells two live notes about the same thing apart: the later one usually holds.
 */
export function ownerNoteObservation(source, savedAt, timeZone) {
  if (String(source || "") !== OWNER_NOTES_SOURCE || !Number.isFinite(savedAt) || savedAt <= 0) return null;
  return { ts: ownerMoneyDay(savedAt, timeZone)?.day || new Date(savedAt).toISOString().slice(0, 10),
    date_reliable: true, date_source: OWNER_NOTE_SAVED };
}

/** "saved 2026-12-22" for an owner note, otherwise an empty string. */
export const ownerNoteSavedLabel = (row) => row?.record_observation?.date_source === OWNER_NOTE_SAVED
  ? "saved " + row.record_observation.ts : "";

const CHANNELS = Object.freeze({
  local_mcp: Object.freeze({
    written_by: "owner_assistant",
    agent_profile: "owner-assistant",
    label: "Owner assistant on this computer",
  }),
  remote_mcp: Object.freeze({
    written_by: "connector",
    agent_profile: "structured-contributor",
    label: "Approved remote Brain connector",
  }),
});

export function ownerNoteWriteProvenance(channel) {
  const fixed = CHANNELS[String(channel || "")];
  if (!fixed) return null;
  return {
    written_by: fixed.written_by,
    agent_profile: fixed.agent_profile,
    recorded_via: String(channel),
  };
}
function parsedMetadata(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Return only the closed, non-content provenance contract. */
export function publicOwnerNoteProvenance(source, metadata) {
  if (String(source || "") !== OWNER_NOTES_SOURCE) return null;
  const value = parsedMetadata(metadata);
  const channel = String(value?.recorded_via || "");
  const fixed = CHANNELS[channel];
  if (!fixed || value?.written_by !== fixed.written_by ||
      value?.agent_profile !== fixed.agent_profile) return null;
  return {
    type: "conversational_owner_note",
    channel,
    actor: fixed.written_by,
    agent_profile: fixed.agent_profile,
    label: fixed.label,
  };
}
