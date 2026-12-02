import { calendarDeliveryDigest } from "../connectors/calendar-delivery.mjs";

/** Calendar events can change. Retain only revision-bound safety omissions;
 * a later clean edit or confirmed cancellation settles the exact event. */
export function selectCalendarSafety({ envelopes, previous = {}, refusalOf }) {
  if (!previous || typeof previous !== "object" || Array.isArray(previous) ||
      Object.entries(previous).some(([key, value]) => !/^[a-f0-9]{64}$/u.test(key) ||
        value?.reason_code !== "credential_detected" || !/^[a-f0-9]{64}$/u.test(value.revision || ""))) {
    throw new Error("the saved Calendar safety omissions are invalid");
  }
  const holds = { ...previous }, readable = [];
  let withheld = 0;
  for (const envelope of envelopes) {
    if (refusalOf(envelope)) {
      holds[calendarDeliveryDigest(envelope.source_id)] = {
        reason_code: "credential_detected", revision: envelope.metadata.calendar_revision,
      };
      withheld++;
    } else readable.push(envelope);
  }
  return { holds, envelopes: readable, withheld };
}

export function settleCalendarSafety(selection, sent, cancellations = []) {
  const holds = { ...selection.holds };
  const failed = new Set([...sent.errors, ...sent.refused].map(item => item.source_id));
  for (const envelope of selection.envelopes) {
    if (!failed.has(envelope.source_id)) delete holds[calendarDeliveryDigest(envelope.source_id)];
  }
  for (const item of cancellations) delete holds[calendarDeliveryDigest(item.source_id)];
  return holds;
}
