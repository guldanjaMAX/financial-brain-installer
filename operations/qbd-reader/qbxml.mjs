import { child, parseXML } from './xml.mjs';

export function readerError(code) {
  return Object.assign(new Error(code), { code });
}

export const qbxmlRequest = (type, requestId, body = '', attributes = '') =>
  `<?xml version="1.0"?><?qbxml version="13.0"?><QBXML><QBXMLMsgsRq onError="stopOnError">` +
  `<${type}QueryRq requestID="${requestId}"${attributes}>${body}</${type}QueryRq></QBXMLMsgsRq></QBXML>`;

export function qbxmlResponse(xml, type, requestId) {
  try {
    const root = parseXML(xml);
    const messages = child(root, 'QBXMLMsgsRs');
    const reply = child(messages, `${type}QueryRs`);
    if (root.qname !== 'QBXML' || root.uri || root.children.length !== 1 || messages.qname !== 'QBXMLMsgsRs' ||
        messages.uri || messages.children.length !== 1 || reply.qname !== `${type}QueryRs` || reply.uri ||
        reply.attrs.requestID !== String(requestId)) throw new Error();
    return reply;
  } catch { throw readerError('QBD_RESPONSE_UNCORRELATED'); }
}

export const success = reply => reply.attrs.statusCode === '0' && reply.attrs.statusSeverity === 'Info';
