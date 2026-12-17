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
