// Syntax only. Removal authority additionally requires matching stored MIME
// provenance in structuralFamilyMember; an id prefix alone proves nothing.
export function emailAttachmentPart(uid, base) {
  if (typeof uid !== 'string' || !uid.startsWith(base)) return null;
  const match = /^#mime(1(?:\.[1-9][0-9]*)*)(?:#part([1-9][0-9]*)of([1-9][0-9]*))?$/.exec(uid.slice(base.length));
  if (!match) return null;
  const part = match[2] === undefined ? null : Number(match[2]);
  const count = match[3] === undefined ? null : Number(match[3]);
  if (part !== null && (!Number.isSafeInteger(part) || !Number.isSafeInteger(count) || part > count)) return null;
  return { path: match[1], part, count };
}

export function emailAttachmentParent(uid) {
  const index = String(uid).indexOf('#mime');
  if (index < 1) return null;
  const base = uid.slice(0, index);
  return emailAttachmentPart(uid, base) ? base : null;
}

// Parts of a mail that no person sent as a file. The type that travels with the
// part says so. Its name, its size and the words around it are never asked.
/** What a mail program writes about a mail: it came back, is late, was opened, or was called spam. */
export const MAIL_REPORT_TYPES = Object.freeze(['message/delivery-status', 'message/disposition-notification', 'message/feedback-report',
  'message/tracking-status', 'message/global-delivery-status', 'message/global-disposition-notification', 'message/global-headers',
  'text/rfc822-headers', 'application/tlsrpt+gzip', 'application/tlsrpt+json']);
/** The mail that came back stands beside its report, in the same group of parts. Alone, a person sent it along. */
export const RETURNED_MAIL_TYPES = Object.freeze(['message/rfc822', 'message/global']);
/** An invitation and the answer to one. */
export const CALENDAR_TYPES = Object.freeze(['text/calendar', 'application/ics']);

/** The MIME paths of the reports and calendar entries among the parts of one mail. */
export function machineMadeParts(parts) {
  const is = (part, ...types) => types.flat().includes(String(part.mimeType ?? '').toLowerCase());
  const path = part => String(part.mimePartPath), group = part => path(part).replace(/\d+$/, '');
  const reports = new Set(parts.filter(part => is(part, MAIL_REPORT_TYPES)).map(group));
  return new Set(parts.filter(part => is(part, MAIL_REPORT_TYPES, CALENDAR_TYPES) || is(part, RETURNED_MAIL_TYPES) && reports.has(group(part))).map(path));
}
