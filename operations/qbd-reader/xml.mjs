// Bounded, non-validating XML 1.0 subset. No DTDs, entities, external resources or I/O.
export const escapeXML = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const validChar = n => n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0xD7FF) || (n >= 0xE000 && n <= 0xFFFD) || (n >= 0x10000 && n <= 0x10FFFF);
function decode(s) {
  return s.replace(/&([^;]*);|&/g, (all, ref) => {
    const literals = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(literals, ref)) return literals[ref];
    if (!/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(ref ?? '')) throw Error('XML_ENTITY');
    const n = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    if (!validChar(n)) throw Error('XML_CHARACTER');
    return String.fromCodePoint(n);
  });
}
export function parseXML(xml) {
  if (typeof xml !== 'string' || new TextEncoder().encode(xml).length > 2_000_000) throw Error('XML_SIZE');
  for (const c of xml) if (!validChar(c.codePointAt(0))) throw Error('XML_CHARACTER');
  const document = { children: [], ns: {}, text: '' }, stack = [document];
  let pos = 0, count = 0;
  while (pos < xml.length) {
    const parent = stack.at(-1);
    if (xml[pos] !== '<') {
      const end = xml.indexOf('<', pos), next = end < 0 ? xml.length : end;
      const value = xml.slice(pos, next);
      if (value.includes(']]>')) throw Error('XML_TEXT');
      if (stack.length === 1 && value.trim()) throw Error('XML_OUTSIDE_ROOT');
      parent.text += decode(value); pos = next; continue;
    }
    if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4);
      if (end < 0 || xml.slice(pos + 4, end).includes('--')) throw Error('XML_COMMENT');
      pos = end + 3; continue;
    }
    if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9);
      if (end < 0 || stack.length === 1) throw Error('XML_CDATA');
      parent.text += xml.slice(pos + 9, end); pos = end + 3; continue;
    }
    if (xml.startsWith('<?', pos)) {
      const end = xml.indexOf('?>', pos + 2);
      if (end < 0 || stack.length !== 1) throw Error('XML_PI');
      pos = end + 2; continue;
    }
    if (xml.startsWith('<!', pos)) throw Error('XML_DTD_FORBIDDEN');
    const match = /^<(\/)?([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(xml.slice(pos));
    if (!match) throw Error('XML_TAG');
    const [, closing, qname] = match;
    let tail = match[3]; pos += match[0].length;
    if (closing) {
      if (tail.trim() || stack.length < 2 || parent.qname !== qname) throw Error('XML_CLOSE');
      stack.pop(); continue;
    }
    const self = /\/\s*$/.test(tail);
    if (self) tail = tail.replace(/\/\s*$/, '');
    const attrs = Object.create(null), ns = { ...parent.ns };
    while (tail.trim()) {
      const a = /^\s+([A-Za-z_][\w.:-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(tail);
      if (!a || Object.hasOwn(attrs, a[1])) throw Error('XML_ATTRIBUTE');
      attrs[a[1]] = decode(a[3] ?? a[4]); tail = tail.slice(a[0].length);
    }
    for (const [key,value] of Object.entries(attrs)) {
      if (key === 'xmlns') ns[''] = value;
      else if (key.startsWith('xmlns:')) ns[key.slice(6)] = value;
    }
    const parts = qname.split(':');
    if (parts.length > 2 || (parts.length === 2 && !ns[parts[0]])) throw Error('XML_NAMESPACE');
    const node = { name: parts.at(-1), qname, uri: ns[parts.length === 2 ? parts[0] : ''] ?? '', attrs, text: '', children: [], ns };
    parent.children.push(node);
    if (++count > 50_000 || stack.length > 64) throw Error('XML_COMPLEXITY');
    if (!self) stack.push(node);
  }
  if (stack.length !== 1 || document.children.length !== 1) throw Error('XML_ROOT');
  return document.children[0];
}
export function child(node, name) {
  const matches = node.children.filter(c => c.name === name);
  if (matches.length !== 1) throw Error('XML_EXPECTED_ELEMENT');
  return matches[0];
}
export function jsonTree(node) {
  return { name: node.name, attributes: { ...node.attrs }, text: node.text, children: node.children.map(jsonTree) };
}
