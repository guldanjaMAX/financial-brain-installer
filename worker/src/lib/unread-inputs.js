// Content-free wire contract. Exact file identities stay in private local state.
export const UNREAD_REASONS = Object.freeze(['scan', 'too_large', 'unsupported', 'timeout', 'extraction_failed', 'partial', 'attachment', 'unavailable', 'password_protected']);
const LABELS = ['scans', 'too large', 'unsupported', 'timed out', 'extraction failed', 'partly read', 'emails with unread attachments', 'original unavailable', 'password protected'];
const PREFIX = 'unread_inputs_v1:';
const count = n => Number.isSafeInteger(n) && n >= 0;
export function normalizeUnreadSummary(value) {
  if (!value || Object.keys(value).sort().join(',') !== 'count,reasons,retrying,review,version' || value.version !== 1 ||
      !count(value.count) || !count(value.retrying) || !count(value.review) || value.retrying + value.review !== value.count ||
      !value.reasons || Array.isArray(value.reasons) || Object.keys(value.reasons).some(k => !UNREAD_REASONS.includes(k))) return null;
  const reasons = Object.fromEntries(UNREAD_REASONS.filter(k => Object.hasOwn(value.reasons,k)).map(k => [k,value.reasons[k]]));
  if (Object.values(reasons).some(n => !count(n) || !n) || Object.values(reasons).reduce((a,b)=>a+b,0) !== value.count) return null;
  return {version:1,count:value.count,reasons,retrying:value.retrying,review:value.review};
}
export function unreadInputsReason(value, previous = null) {
  const s = normalizeUnreadSummary(value);
  if (!s) throw new TypeError('invalid unread input summary');
  if (!s.count) return previous;
  // The companion is an existing closed omission record, never arbitrary prose.
  if (previous && !/^(?:local_cloud_waiting_v1:|provider_withheld_v1:)/u.test(previous)) previous = null;
  const encoded = PREFIX + JSON.stringify({counts:UNREAD_REASONS.map(k=>s.reasons[k] || 0),retrying:s.retrying,review:s.review,previous});
  if (encoded.length > 500) throw new TypeError('unread summary exceeds receipt bound');
  return encoded;
}
export function parseUnreadInputs(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX) || value.length > 500) return null;
  try {
    const v = JSON.parse(value.slice(PREFIX.length));
    if (!Array.isArray(v.counts) || v.counts.length !== UNREAD_REASONS.length) return null;
    const s = normalizeUnreadSummary({version:1,count:v.counts.reduce((a,b)=>a+b,0),reasons:Object.fromEntries(UNREAD_REASONS.filter((k,i)=>v.counts[i]!==0).map(k=>[k,v.counts[UNREAD_REASONS.indexOf(k)]])),retrying:v.retrying,review:v.review});
    return s && s.count && unreadInputsReason(s,v.previous) === value ? s : null;
  } catch { return null; }
}
export function unreadInputsPrevious(value) {
  return parseUnreadInputs(value) ? JSON.parse(value.slice(PREFIX.length)).previous : value;
}
export function unreadInputsFields(value) {
  const unread_inputs = parseUnreadInputs(value);
  return unread_inputs ? {unread_inputs} : {};
}
export function unreadInputsOwnerCopy(value) {
  const s = normalizeUnreadSummary(value);
  if (!s?.count) return null;
  const detail = UNREAD_REASONS.filter(k=>s.reasons[k]).map(k=>`${s.reasons[k]} ${LABELS[UNREAD_REASONS.indexOf(k)]}`).join(', ');
  return `${s.count} file${s.count === 1 ? '' : 's'} could not be fully read: ${detail}.`;
}
/** For Gmail. Its load counts emails and the page counts attachments, so a number here would be a second one. */
export const SOME_ATTACHMENTS_UNREAD = 'Some email attachments could not be read.';
export function gmailUnreadOwnerCopy(value) {
  const s = normalizeUnreadSummary(value), { attachment = 0, ...reasons } = s?.reasons ?? {};
  if (!attachment) return unreadInputsOwnerCopy(value);
  return [unreadInputsOwnerCopy({ ...s, count: s.count - attachment, reasons, review: s.review - attachment }), SOME_ATTACHMENTS_UNREAD].filter(Boolean).join(' ');
}
export function unreadInputsRemedy(value) {
  const s = normalizeUnreadSummary(value);
  if (!s?.count) return null;
  return [s.reasons.scan || s.reasons.partial ? 'Review a bounded OCR batch under the existing approval and spending limits.' : null,
    s.reasons.attachment ? 'Save the email attachments in a selected folder or Drive source, then load that source.' : null,
    s.reasons.too_large ? 'Supply smaller readable copies of the large originals.' : null,
    s.retrying ? `${s.retrying} file(s) have bounded retries pending.` : null,
    s.review ? 'Unchanged files awaiting review stay queued until a readable original or approved recovery is available.' : null].filter(Boolean).join(' ');
}
