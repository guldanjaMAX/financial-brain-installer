/** Coalesce native Messages revisions before splitting or posting a batch. */
import { createHash } from "node:crypto";

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const describe = envelope => ({
  count: Number.isSafeInteger(envelope.metadata?.message_count) ? envelope.metadata.message_count : 0,
  length: String(envelope.content || "").length,
  tie: hash(envelope),
  evidence: hash([envelope.content, envelope.metadata?.thread_id]),
});
const compare = (a, b) => a.count - b.count || a.length - b.length ||
  (a.tie < b.tie ? -1 : a.tie > b.tie ? 1 : 0);

/**
 * A GUID is the session identity, not a row position or a joined chat handle.
 * Keep the most complete version (message count, then body length). A stable
 * byte-derived tie break makes the choice independent of window merge order.
 * `seen` contains only descriptors, never retained message bodies. Callers
 * must abandon it on a failed send, just as they abandon the in-memory page.
 */
export function dedupeImessageEnvelopes(envelopes, { seen = new Map() } = {}) {
  const selected = new Map(), conflicts = new Set();
  const invalid = [];
  let duplicates = 0;
  for (const envelope of envelopes) {
    // Match receipt identity comparison exactly; no one-sided normalization.
    const id = String(envelope?.source_id || "");
    if (!id) { invalid.push(envelope); continue; }
    const next = describe(envelope);
    const previous = selected.get(id)?.description ?? seen.get(id);
    if (previous) {
      duplicates++;
      if (previous.evidence !== next.evidence) conflicts.add(id);
      if (compare(next, previous) <= 0) continue;
    }
    selected.set(id, { envelope, description: next });
  }
  for (const [id, value] of selected) seen.set(id, value.description);
  return { envelopes: [...selected.values()].map(value => value.envelope).concat(invalid), conflicts, duplicates };
}
