/** One event conversion shared by local Graph and the Worker. No I/O. */
import { buildEnvelope as buildGoogleCalendarEnvelope, normalizeConfig as normalizeGoogleCalendarConfig } from './google-calendar-event.js';
import { restampFirstPartySourceProvenance } from './provenance-receipt.js';
import { microsoftLocalTimeZone, microsoftEventTime } from './microsoft-time.js';

/** Stands in the note of a laptop load that asked what became of every event
 * that left the calendar's window. Older versions did not ask. */
export const OUTLOOK_GONE_READ = 'events that left the Outlook calendar were looked up';

function graphCalendarPerson(value) {
  const address = value?.emailAddress;
  if (!address?.address && !address?.name) return null;
  return {
    email: address.address || null,
    displayName: address.name || null,
  };
}

function graphCalendarTime(value, allDay) {
  if (!value?.dateTime) return null;
  return allDay
    ? { date: String(value.dateTime).slice(0, 10), timeZone: value.timeZone || null }
    : { dateTime: String(value.dateTime), timeZone: value.timeZone || null };
}

const OWN_RESPONSE = { declined: "declined", tentativelyAccepted: "tentative", notResponded: "needsAction" };

function googleShapedGraphEvent(event, ownerTimeZone, addOnly) {
  // D2: the configured mailbox zone wins over the organizer's event origin.
  const zone = microsoftLocalTimeZone(ownerTimeZone, event?.originalStartTimeZone);
  const time = slot => event?.isAllDay === true ? graphCalendarTime(slot, true) : microsoftEventTime(slot, zone);
  const organizer = graphCalendarPerson(event?.organizer);
  const attendees = (event?.attendees || []).map((attendee) => {
    const person = graphCalendarPerson(attendee);
    if (!person) return null;
    return {
      ...person,
      resource: attendee?.type === "resource",
      responseStatus: attendee?.status?.response || "needsAction",
    };
  }).filter(Boolean);
  const joinUrl = event?.onlineMeeting?.joinUrl || null;
  const provider = event?.onlineMeetingProvider;
  const solution = provider === "teamsForBusiness" ? "Microsoft Teams" : provider || null;
  return {
    id: event?.id || null,
    status: event?.isCancelled && !addOnly ? "cancelled" : event?.showAs === "tentative" ? "tentative" : "confirmed",
    transparency: event?.showAs === "free" ? "transparent" : null,
    showAs: event?.showAs || null,
    ownerResponse: OWN_RESPONSE[event?.responseStatus?.response] || null,
    summary: event?.subject || "",
    description: event?.body?.content || event?.bodyPreview || "",
    start: time(event?.start),
    end: time(event?.end),
    organizer,
    attendees,
    location: event?.location?.displayName || null,
    conferenceData: joinUrl || solution ? {
      entryPoints: joinUrl ? [{ entryPointType: "video", uri: joinUrl }] : [],
      conferenceSolution: solution ? { name: solution } : null,
    } : null,
    htmlLink: event?.webLink || null,
    updated: event?.lastModifiedDateTime || null,
    iCalUID: event?.iCalUId || null,
    recurringEventId: event?.seriesMasterId || null,
    originalStartTime: event?.originalStart ? graphCalendarTime({
      dateTime: event.originalStart,
      timeZone: event?.start?.timeZone || null,
    }, event?.isAllDay === true) : null,
    eventType: "default",
  };
}

export function outlookCalendarInstruction(event, ownerTimeZone, { addOnly = true, sourceType = "microsoft" } = {}) {
  const eventId = event?.id ? String(event.id) : null;
  if (!eventId) return { kind: "skip" };
  const sourceId = `outlook:event:${eventId}`;
  const shaped = googleShapedGraphEvent(event, ownerTimeZone, addOnly);
  const config = normalizeGoogleCalendarConfig({
    calendars: [{ id: "outlook", key: "outlook", label: "Outlook Calendar" }],
  });
  const instruction = buildGoogleCalendarEnvelope(shaped, {
    calendar: config.calendars[0],
    config,
  });
  if (instruction.kind === "delete") {
    return { kind: "delete", event_id: eventId, source_id: sourceId, removal_cause: instruction.removal_cause };
  }
  if (instruction.kind !== "upsert") return { ...instruction, event_id: eventId, source_id: sourceId };
  const envelope = instruction.envelope;
  return {
    kind: "upsert",
    event_id: eventId,
    source_id: sourceId,
    envelope: restampFirstPartySourceProvenance({
      ...envelope,
      source_type: sourceType,
      source_id: sourceId,
      source_subtype: "outlook_calendar",
      title: envelope.title.replace(/ \u2014 /g, " - "),
      ...(event?.isCancelled && addOnly ? { content: `Status: Cancelled in Outlook. This meeting is not upcoming.\n${envelope.content}` } : {}),
      metadata: {
        ...envelope.metadata,
        workload: "outlook_calendar",
        status: event?.isCancelled ? "cancelled" : "confirmed",
        owner_declined: event?.responseStatus?.response === "declined" || null,
        microsoft_event_id: eventId,
        microsoft_original_start_time_zone: event?.originalStartTimeZone || null,
        microsoft_original_end_time_zone: event?.originalEndTimeZone || null,
      },
    }, { sourceType, textSource: "native", textReliable: true }),
  };
}
