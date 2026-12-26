import { createHash } from "node:crypto";

// The local checkpoint binds acknowledgments to the exact outgoing revision.
// Re-reading Google is safe even if event ordering or payloads have changed.
export async function sendCalendarWindows({
  envelopes, deletions, scope, checkpoint, readStored, saveCheckpoint, sendWindow, loadedBefore = false, fullRead = false,
  pauseAtDeadline = false,
}) {
  const savedItems = checkpoint.scope === scope && Array.isArray(checkpoint.items) ? checkpoint.items : [];
  const items = new Map(savedItems.filter(Array.isArray));
  // A reviewed cancellation can remove an earlier acknowledged revision
  // while the old Google token is still held.
  const cachedItems = items.size;
  for (const { source_id } of deletions) items.delete(calendarDeliveryDigest(source_id));
  if (items.size !== cachedItems) saveCheckpoint({ scope, items: [...items] });

  const sent = { created: 0, updated: 0, unchanged: 0, resumed_skipped: 0, refused: [], errors: [], total: envelopes.length };
  const windowSize = 25;
  const candidates = envelopes.map((envelope) => ({
    envelope,
    key: calendarDeliveryDigest(envelope.source_id),
    revision: envelope.metadata.calendar_revision,
  }));
  const acknowledged = candidates.filter(({ key, revision }) =>
    items.get(key)?.revision === revision && ["accepted", "unconfirmed"].includes(items.get(key)?.code));
  // A full read of a calendar that was loaded before (new words, or a sync token
  // Google gave up) starts without a checkpoint. Ask in bulk which events are
  // stored exactly like this, so it sends the changed ones and not every event.
  const bulk = loadedBefore && (fullRead || candidates.length > windowSize);
  const prior = new Set(acknowledged);
  const paged = bulk && fullRead && candidates.length > 50;
  // A long full read can exhaust the day on checks alone. Deliver each page
  // immediately, starting with recent edits. Google does not promise an order.
  const updated = item => Date.parse(item.envelope.metadata.updated) || 0;
  let work = paged ? candidates.reverse().sort((a, b) => updated(b) - updated(a)) : candidates;
  const pageSize = paged ? 50 : work.length;
  let cut, verified = new Map();
  try {
    for (let start = 0; start < work.length; start += pageSize) {
      const page = work.slice(start, start + pageSize);
      const asked = bulk ? page : acknowledged;
      const proof = asked.length ? await readStored(asked.map(({ envelope }) => envelope)) : { stored: new Set() };
      // A restore, a write or a changed chunk size invalidates earlier checks.
      if (paged && proof.cut !== cut) {
        cut = proof.cut;
        verified.clear();
        if (start === 0 && cut && checkpoint.scope === scope && checkpoint.checked?.cut === cut &&
            Array.isArray(checkpoint.checked.items)) {
          const saved = new Map(checkpoint.checked.items.filter(Array.isArray));
          work = work.filter(({ key, revision }, index) => {
            if (index < pageSize || saved.get(key) !== revision) return true;
            verified.set(key, revision);
            sent.unchanged++;
            return false;
          });
        }
      }
      const pending = [];
      for (const item of page) {
        if (!proof.stored.has(item.envelope.source_id)) pending.push(item);
        else {
          if (cut) verified.set(item.key, item.revision);
          if (prior.has(item)) sent.resumed_skipped++;
          else sent.unchanged++;
        }
      }
      await deliver(pending, { windowSize, sendWindow, items, scope, saveCheckpoint, sent });
    }
  } catch (error) {
    if (cut && verified.size && error?.code !== "source_ingest_lock_lost") {
      saveCheckpoint({ scope, items: [...items], checked: { cut, items: [...verified] } });
    }
    if (pauseAtDeadline && error?.reason === "requestDeadline") return { ...sent, paused: true };
    throw error;
  }
  return sent;
}

async function deliver(pending, { windowSize, sendWindow, items, scope, saveCheckpoint, sent }) {
  for (let offset = 0; offset < pending.length; offset += windowSize) {
    const window = pending.slice(offset, offset + windowSize);
    let result;
    try {
      result = await sendWindow(window.map(({ envelope }) => envelope));
    } catch (error) {
      if (error.reason !== "requestDeadline") throw error;
      // Even a lost reply may have committed. Require exact database proof
      // on resume, without crediting the interrupted window as accepted.
      for (const { key, revision } of window) items.set(key, { revision, code: "unconfirmed" });
      saveCheckpoint({ scope, items: [...items] });
      throw error;
    }
    const failures = new Map([
      ...result.errors.map(({ source_id }) => [source_id, "INGEST_FAILED"]),
      ...result.refused.map(({ source_id }) => [source_id, "INPUT_REFUSED"]),
    ]);
    // A malformed batch result must leave the whole window eligible for
    // replay. Failure records never count as delivery acknowledgments.
    const accepted = [result.created, result.updated, result.unchanged];
    if (accepted.some((count) => !Number.isSafeInteger(count) || count < 0) ||
        result.created + result.updated + result.unchanged + failures.size !== window.length ||
        result.errors.length + result.refused.length !== failures.size ||
        window.filter(({ envelope }) => failures.has(envelope.source_id)).length !== failures.size) {
      throw new Error("Calendar delivery window did not account for every event");
    }
    for (const { envelope, key, revision } of window) {
      const code = failures.get(envelope.source_id);
      items.set(key, code ? { code } : { revision, code: "accepted" });
    }
    saveCheckpoint({ scope, items: [...items] });
    sent.created += result.created;
    sent.updated += result.updated;
    sent.unchanged += result.unchanged;
    sent.refused.push(...result.refused);
    sent.errors.push(...result.errors);
  }
}

export const calendarDeliveryDigest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// The checksum an event is saved with and compared with on a full read. It leaves out an
// EMPTY `owner_declined`: 0.4.80 saved its events without that field, and an event that did
// not change must keep the checksum it was saved with, or the first load after the update
// sends every event again. The empty field itself still travels; it clears an older "no".
export function calendarRevision(envelope) {
  if (envelope?.metadata?.owner_declined !== null) return calendarDeliveryDigest(envelope);
  const { owner_declined: _empty, ...metadata } = envelope.metadata;
  return calendarDeliveryDigest({ ...envelope, metadata });
}
