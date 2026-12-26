import { canExtract, extract, extensionOf } from './gmail-shared/extract.mjs';
import { utf16Encoding, isLikelyBinary } from './quality.js';
import { withFirstPartySourceProvenance } from './provenance-receipt.js';
import { sanitizeEnvelope, maskMailEnvelope, maskMailLinks, sanitizeSensitiveLinks, scanEnvelope as scanEnvelopeSecrets } from './secret-scan.js';

export const GMAIL_ATTACHMENT_POLICY_VERSION = 1;
export const EMAIL_ATTACHMENT_LIMITS = Object.freeze({ fileBytes: 8 * 1024 * 1024,
  files: 12 });
const types = new Map([
  ['.xlsx', new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])],
  ['.xlsm', new Set(['application/vnd.ms-excel.sheet.macroenabled.12'])],
  ['.csv', new Set(['text/csv', 'application/csv', 'text/plain'])],
  ['.pdf', new Set(['application/pdf'])],
  ['.docx', new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])],
  ['.txt', new Set(['text/plain'])],
  ['.text', new Set(['text/plain'])],
  ['.md', new Set(['text/plain','text/markdown'])],
]);
const generic = new Set(['application/octet-stream', 'binary/octet-stream', '']);
const office = new Set(['.docx', '.pptx', '.xlsx', '.xlsm']);
const extraTypes = new Map([
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.xls', 'application/vnd.ms-excel'], ['.mbox','application/mbox'], ['.eml','message/rfc822'],
]);
function formatGap(ext, mime) {
  // The portable registry is the provider text registry. The additional
  // binary and archive registrations live in formats.mjs on the laptop.
  if (!canExtract(ext) && !types.has(ext) && !extraTypes.has(ext)) return 'unsupported';
  if (generic.has(mime) || types.get(ext)?.has(mime) || extraTypes.get(ext) === mime) return null;
  if (ext === '.csv' && mime === 'application/vnd.ms-excel') return null;
  if (ext === '.xls' && mime === 'application/excel') return null;
  if (!office.has(ext) && !['.pdf','.xls'].includes(ext) &&
      (/^text\//.test(mime) || /^application\/(?:[a-z0-9.-]+\+)?(?:json|xml|yaml|rtf|x-subrip|x-ofx|x-qfx|x-mbox)$/.test(mime))) return null;
  return 'type_mismatch';
}
const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
const clean = value => String(value || '').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 512);
const CFB = [0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1];
const starts = (bytes, signature) => signature.every((value,index)=>bytes[index]===value);
const ascii = value => [...value].map(x=>x.charCodeAt(0));
export function attachmentIsExcluded(part) {
  const mime=String(part.mimeType??'').toLowerCase();
  return /^application\/(?:x-)?(?:pkcs7-signature|pgp-signature)$/.test(mime)||
    // An explicit attachment can have a Content-ID as well as a filename.
    ((part.disposition==='inline'||part.related||(part.contentId&&part.disposition!=='attachment'))&&/^image\//.test(mime));
}
export function attachmentPreflightStatus(part) {
  if(attachmentIsExcluded(part))return 'inline_excluded';
  if(part.missingStatus)return part.missingStatus;
  if(part.size>EMAIL_ATTACHMENT_LIMITS.fileBytes)return 'file_limit';
  const ext=extensionOf(clean(part.filename||'unnamed attachment'));
  const mime=String(part.mimeType||'').toLowerCase();
  return formatGap(ext, mime);
}
export const EMAIL_ATTACHMENT_COPY = Object.freeze({
  file_limit: 'The attachment exceeds the 8 MiB file limit; its contents are missing.',
  unsupported: 'This attachment format is not read by Gmail; its contents are missing.',
  type_mismatch: 'The attachment extension, MIME type or file signature disagree; its contents are missing.',
  encrypted: 'The attachment is encrypted or password protected; an unlocked copy is needed.',
  scan_only: 'The attachment has no text layer; its contents are missing until OCR is available.',
  unreadable: 'The attachment could not be read; a readable copy is needed.',
  text_limit: 'The attachment exceeds the bounded extracted-text delivery limit; its contents are missing.',
  fetch_missing: 'The attachment bytes were unavailable; a readable copy is needed.',
  incomplete: 'Some attachment content is incomplete or unverified; omitted values are unknown.',
  credential_withheld: 'The attachment was withheld by the credential safety check; a safe copy is needed.',
  extracted: 'The attachment text was read. This report does not import or reconcile ledger transactions.',
});

/** Transient MIME bytes enter the existing folder parsers. Only scanned text
 * and provenance leave this function; neither bytes nor parser errors enter
 * checkpoints, logs, receipts or storage. Files are parsed serially. */
export async function extractEmailAttachments(parts, { sourceName, messageId, sender, sentAt, receivedAt, uri }, { reader = extract } = {}) {
  const outcomes = [];
  for (const part of parts) {
    if (!/^1(?:\.\d+)*$/.test(part.mimePartPath || '')) throw new Error('Attachment MIME identity is unavailable');
    const bytes = part.content instanceof Uint8Array ? part.content : new Uint8Array(part.content || new ArrayBuffer(0));
    const mime = String(part.mimeType || '').toLowerCase();
    const filename = clean(part.filename || 'unnamed attachment');
    const ext = extensionOf(filename);
    const base = { policy_version: GMAIL_ATTACHMENT_POLICY_VERSION,
      parent_message_id: messageId, parent_uri: uri, mime_part_path: part.mimePartPath,
      sender: clean(sender), sent_at: sentAt, received_at: receivedAt,
      filename, mime_type: mime, size: part.declaredSize ?? bytes.length, sha256: await digest(bytes) };
    let status, got;
    if (attachmentIsExcluded(part)) status = 'inline_excluded';
    else if (part.missingStatus) status = part.missingStatus;
    else {
      if (bytes.length > EMAIL_ATTACHMENT_LIMITS.fileBytes) status = 'file_limit';
      else if (formatGap(ext, mime)) status = formatGap(ext, mime);
      // Encrypted OOXML uses an OLE compound wrapper instead of ZIP.
      else if (office.has(ext) && starts(bytes, CFB)) status = 'encrypted';
      else if (!bytes.length ||
          (ext === '.xls' && !starts(bytes, CFB) && ![0x09,0x3c].includes(bytes[0])) ||
          (office.has(ext) && !starts(bytes, [0x50,0x4b,0x03,0x04])) ||
          (ext === '.pdf' && !starts(bytes, ascii('%PDF-'))) ||
          (['.csv', '.txt', '.text', '.md'].includes(ext) && (isLikelyBinary(bytes) || /^(?:PK\x03\x04|%PDF-|<html|<!doctype)/i.test(
            new TextDecoder(utf16Encoding(bytes) || 'utf-8').decode(bytes.subarray(0, 128)).trim())))) status = 'type_mismatch';
      else {
        got = await reader(bytes, filename, { pageLabels: ext === '.pdf', attachmentLocations: true, preserveNumericValues: true });
        if(got.text?.includes('\ufffd'))got={...got,incomplete:true,
          note:[got.note,'Some text bytes could not be decoded; affected characters, values and currency labels are unconfirmed.'].filter(Boolean).join('; ')};
        status = got.code==='attachment_text_limit' ? 'text_limit'
          :got.observation?.state === 'password_protected' ? 'encrypted'
          : got.observation?.state === 'scan_only_ocr_needed' ? 'scan_only'
          : !got.text?.trim() ? 'unreadable' : got.incomplete ? 'incomplete' : 'extracted';
      }
    }
    if (status === 'inline_excluded') {
      outcomes.push({ status, mime_part_path: part.mimePartPath });
      continue;
    }
    if (got?.locations?.length > 1000) {
      status = 'incomplete';
      got = { ...got, note: [got.note, 'Sheet or page locators beyond the first 1000 are missing.'].filter(Boolean).join('; ') };
    }
    const title = `attachment ${filename} in email from ${base.sender || 'unknown sender'} on ${(sentAt || receivedAt || '').slice(0, 10) || 'unknown date'}`;
    const intro = `${title}\n${EMAIL_ATTACHMENT_COPY[status]}${got?.note ? `\nReading note: ${got.note}` : ''}${got?.text ? '\n\n' : ''}`;
    const attachment = { ...base, status, ...(got?.locations ? { locations: got.locations.slice(0, 1000).map(location => ({
      ...location, start: location.start + intro.length, end: location.end + intro.length,
    })) } : {}) };
    let envelope = withFirstPartySourceProvenance({
      source_type: sourceName, source_id: `${messageId}#mime${part.mimePartPath}`,
      title, content: intro + (got?.text || ''),
      uri, occurred_at: receivedAt, date_source: receivedAt ? 'gmail_internal' : 'none', date_reliable: !!receivedAt,
      metadata: { category: sourceName, extracted_as: 'gmail_attachment', attachment,
        family_of: `${sourceName}:${messageId}`,
        // A delivered copy shares both its message's evidence and the byte
        // root of renamed/replied copies. A copy cannot independently
        // corroborate its delivery body or another copy in this mailbox.
        // Physical removal remains scoped to this message via family_of.
        evidence_lineage: { version: 1, kind: 'derived_record', root_ids: [
          `${sourceName}:attachment-sha256:${base.sha256}`, `${sourceName}:${messageId}`,
        ] } },
    }, { textSource: 'native', textReliable: status === 'extracted' });
    // Scan the COMPLETE original provenance and text before sanitization,
    // splitting or any durable outcome. Never let a filename hide a secret.
    const original = { ...envelope, uncut: [String(part.filename || ''), String(sender || '')] };
    const prepared = maskMailEnvelope(original);
    if (scanEnvelopeSecrets(prepared).shouldRefuse) {
      status = 'credential_withheld';
      envelope = withFirstPartySourceProvenance({
        source_type: sourceName, source_id: envelope.source_id, title: 'Email attachment withheld for credential safety',
        content: EMAIL_ATTACHMENT_COPY[status], uri, occurred_at: receivedAt,
        date_source: receivedAt ? 'gmail_internal' : 'none', date_reliable: !!receivedAt,
        metadata: { family_of: `${sourceName}:${messageId}`, extracted_as: 'gmail_attachment',
          attachment: { policy_version: GMAIL_ATTACHMENT_POLICY_VERSION, parent_message_id: messageId,
            mime_part_path: part.mimePartPath, status } },
      }, { textSource: 'native', textReliable: false });
    }
    delete prepared.uncut;
    const safe = sanitizeEnvelope(status === 'credential_withheld' ? envelope : prepared);
    if (Array.isArray(envelope.metadata?.attachment?.locations) && safe.content !== envelope.content) {
      // Capability URLs can shrink during sanitization. Rebase the parser's
      // offsets using disjoint sections, after the complete original scan.
      // Generated section boundaries contain whitespace, so no URL crosses
      // them. Verify that invariant before retaining any locator.
      const cleanSegment = text => sanitizeSensitiveLinks(maskMailLinks(text));
      let cursor = 0, offset = 0;
      const segments = [];
      const locations = envelope.metadata.attachment.locations.map((location, index) => {
        const gap = cleanSegment(envelope.content.slice(cursor, location.start));
        const text = cleanSegment(envelope.content.slice(location.start, location.end));
        segments.push(gap, text);
        const start = offset + gap.length;
        offset = start + text.length;
        cursor = location.end;
        return { ...safe.metadata.attachment.locations[index], start, end: offset };
      });
      segments.push(cleanSegment(envelope.content.slice(cursor)));
      if (segments.join('') !== safe.content) throw new Error('Attachment citation sanitization is not confirmed');
      safe.metadata.attachment.locations = locations;
    }
    outcomes.push({ status, mime_part_path: part.mimePartPath, envelope: safe });
  }
  return outcomes;
}
