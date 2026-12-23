// One made-up mail in the two forms that Gmail can send: the whole mail as it
// travelled (raw) and the list of its parts (structured). Nobody has seen yet
// whether Google leaves a text in the parts as it was sent or turns it into
// UTF-8 first, so there is a structured form for each.
const url = bytes => Buffer.from(bytes).toString('base64url');

export const mailHeaders = (subject = 'Synthetic orchard report') => [
  ['From', 'Synthetic Sender <sender@example.invalid>'],
  ['To', '"Reader, One" <one@example.invalid>, two@example.invalid'],
  ['Date', 'Mon, 14 Dec 2026 10:00:00 -0700'],
  ['Subject', subject],
];

/** A text part. `bytes` is what was sent, `text` is what it says. */
export const textPart = (text, charset, { bytes = Buffer.from(text), type = 'text/plain', params = '', ...rest } = {}) =>
  ({ type, params: (charset ? `; charset="${charset}"` : '') + params, bytes, text, ...rest });
export const filePart = (name, type = 'application/pdf') => ({ type, name, bytes: Buffer.from('synthetic'), disposition: 'attachment' });
/** A mail inside the mail, which Google can open itself and list without an address. */
export const mailPart = (name, inside) => ({ type: 'message/rfc822', ...(name ? { name, disposition: 'attachment' } : {}), inside,
  bytes: Buffer.from(mailForms(inside, mailHeaders('Synthetic older mail')).raw, 'base64url') });
export const multipart = (kind, ...parts) => ({ type: 'multipart/' + kind, parts });

export function mailForms(mail, headers = mailHeaders()) {
  let edges = 0;
  const own = (part, edge) => [
    ['Content-Type', part.type + (edge ? `; boundary="${edge}"` : part.params ?? '')],
    ...(part.disposition ? [['Content-Disposition', part.disposition + (part.name ? `; filename="${part.name}"` : '')]] : []),
    ...(edge ? [] : [['Content-Transfer-Encoding', 'base64']]),
  ];
  const lines = rows => rows.map(([name, value]) => `${name}: ${value}\r\n`).join('') + '\r\n';
  const whole = (part, top = []) => {
    const edge = part.parts && 'synthetic-' + ++edges;
    return lines([...top, ...own(part, edge)]) + (edge
      ? part.parts.map(child => `--${edge}\r\n${whole(child)}\r\n`).join('') + `--${edge}--\r\n`
      : part.bytes.toString('base64').replace(/.{76}/g, '$&\r\n') + '\r\n');
  };
  const parts = (part, utf8, top = [], path = '1') => {
    const bytes = utf8 && part.text !== undefined ? Buffer.from(part.text) : part.bytes;
    const inside = part.parts ?? (part.inside && [part.inside]);
    return { mimeType: part.type, filename: part.name ?? '',
      headers: [...top, ...own(part, part.parts && 'synthetic')].map(([name, value]) => ({ name, value })),
      body: inside ? { size: 0 } : { size: bytes.length, ...(part.name ? { attachmentId: 'file-' + path.replaceAll('.', '-') } : { data: url(bytes) }) },
      ...(inside ? { parts: inside.map((child, i) => parts(child, utf8, part.inside ? mailHeaders('Synthetic older mail') : [], `${path}.${i + 1}`)) } : {}) };
  };
  return { raw: url(whole(mail, headers)), sent: parts(mail, false, headers), utf8: parts(mail, true, headers) };
}
